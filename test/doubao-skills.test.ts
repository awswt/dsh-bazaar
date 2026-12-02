/**
 * 豆包技能域的用例。
 *
 * 这个域的设计是被三个实测结论逼出来的，用例就钉这三条：
 *
 * 1. **市场按「技能包」组织，可安装的是包里的技能。** 一个包 1~5 个技能，上游接口回的是
 *    包（`skill_packages[].skills[]`）。如果把包当条目返回，用户点「安装」会拿到一个
 *    `skill_package_id`，而安装接口要的是 `skill_id`——所以实现把包拍平，包信息降级成
 *    `packageId`/`packageName`。这里断言 2 个包（1 + 5 个技能）拍出 6 条。
 *
 * 2. **云端没有整包下载通道。** `get_download_link` 与 `batch_get_package_urls` 实测恒空，
 *    唯一正文来源是 `manage/get_detail` 的 `include_markdown:true`。所以安装分三级：
 *    本机 `.skills` 有就整包复制（含 references/scripts）、没有就只落 SKILL.md 并标
 *    `partial:true`、两者都无就报错。三条路径都要有用例，否则「partial 到底是真是假」
 *    无从判断。
 *
 * 3. **包轴没有分类维度。** 分类只存在于插件轴。`category` 参数必须报「不可用」而不是
 *    静默忽略——静默忽略会让用户以为筛过了，看到的是全量列表。
 */

import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { CODES } from '../dist/provider/errors.js'
import {
  createDoubaoSkills,
  describeSkill,
  listSkillCategories,
  type DoubaoSkillsHttp,
} from '../dist/providers/doubao/skills.js'
import type { PlainObject } from '../dist/types/common.js'
import { tempDir } from './temp.ts'

interface RawSkillFixture extends PlainObject {
  skill_id: string
  name: string
}

interface RawSkillPackageFixture extends PlainObject {
  skill_package_id?: string
  skills: RawSkillFixture[]
}

interface FakeHttpOptions {
  pages?: RawSkillPackageFixture[][]
  markdownFor?: (skill: RawSkillFixture) => string
  listFails?: boolean
}

interface FakeSkillsHttp extends DoubaoSkillsHttp {
  calls: Array<{ route: string; body: PlainObject | undefined }>
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.join(HERE, 'fixtures', 'doubao')

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as T
}

/**
 * 假上游：`store/list` 按 `pages` 逐页回包，`get_detail` 按 skill_id 回对应正文。
 * `markdownFor` 决定某个 skill 是否返回正文（用于造「云端也没有正文」的分支）。
 *
 * 翻页游标用的是上游真实的 `next_page_token` —— 这里刻意不放 `page_token`，
 * 谁把游标字段写回 `page_token`，分页用例就会只拿到第一页而失败。
 */
function fakeHttp(options: FakeHttpOptions = {}): FakeSkillsHttp {
  const calls: Array<{ route: string; body: PlainObject | undefined }> = []
  const all = readFixture<RawSkillPackageFixture[]>('skill-packages-sample.json')
  const pages = options.pages ?? [all]
  const markdownFor = options.markdownFor ?? (() => '---\nname: x\n---\n\n# 正文\n')
  return {
    calls,
    async post(route, body) {
      const record = body !== null && typeof body === 'object' ? (body as PlainObject) : undefined
      calls.push({ route, body: record })
      if (route.endsWith('/store/list')) {
        if (options.listFails === true) {
          return { ok: false, code: CODES.MARKET_AUTH_REQUIRED, message: '未登录' }
        }
        const query = record?.skill_packages_query as PlainObject | undefined
        const index = Number(query?.page_token ?? '') || 0
        const rows = pages[index] ?? []
        const hasMore = index + 1 < pages.length
        return {
          ok: true,
          data: {
            data: {
              skill_packages: {
                items: rows,
                has_more: hasMore,
                next_page_token: hasMore ? String(index + 1) : '',
              },
            },
          },
        }
      }
      if (route.endsWith('/store/list_featured_categories')) {
        return {
          ok: true,
          data: {
            data: {
              categories: readFixture<{ categories: unknown[] }>('skill-categories-sample.json')
                .categories,
            },
          },
        }
      }
      if (route.endsWith('/manage/get_detail')) {
        const id = String(record?.skill_id ?? '')
        const found = all
          .flatMap((pkg) => pkg.skills.map((skill) => ({ skill, pkg })))
          .find((entry) => String(entry.skill.skill_id) === id)
        if (found === undefined) {
          return { ok: false, code: CODES.MARKET_UNAVAILABLE, message: '上游没有这个技能' }
        }
        return {
          ok: true,
          data: { data: { skill: found.skill, skill_markdown: markdownFor(found.skill) } },
        }
      }
      return { ok: false, code: CODES.MARKET_UNAVAILABLE, message: '未预期的路由 ' + route }
    },
  }
}

/** 造一个装了「本机豆包客户端」的目录，里面有一个整包技能。 */
async function localSkillsWith(
  slug: string,
  files: Record<string, string> = { 'SKILL.md': '# 本地正文\n', 'references/a.md': 'ref' },
): Promise<string> {
  const dir = await tempDir('bz-doubao-local-skills-')
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, slug, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return dir
}

test('describeSkill 把包里的技能拍成契约条目，包信息降级成附加字段', () => {
  const packages = readFixture<RawSkillPackageFixture[]>('skill-packages-sample.json')
  const pkg = packages[0]
  assert.ok(pkg !== undefined)
  const rawSkill = pkg.skills[0]
  assert.ok(rawSkill !== undefined)
  const skill = describeSkill(rawSkill, pkg)
  // slug 在 name 字段，显示名在 display_name —— 两个不能混。
  assert.equal(skill.slug, 'wecom-operations')
  assert.equal(skill.displayName, '企业微信')
  assert.equal(skill.name, '企业微信')
  assert.equal(skill.id, '355295234818')
  assert.equal(skill.packageId, '355026433282')
  assert.equal(skill.packageName, '企业微信')
  assert.equal(skill.packageSkillCount, 1)
  assert.equal(skill.version, '1.0.7')
  assert.equal(skill.installCount, 733550)
  assert.equal(skill.source, 'doubao')
  // 包上的连接器随条目带出，界面才能显示「这个技能要连什么」。
  assert.equal(skill.connectors.length, 1)
  assert.equal(skill.connectors[0]?.id, '354809861378')
  // 企业微信连接器没有 mcp_config（走豆包侧 OAuth），所以 hasConfig 必须是 false：
  // 这里断言 true 会掩盖「没配置的连接器被当成能连」的误判。
  assert.equal(skill.connectors[0]?.hasConfig, false)
  assert.equal(skill.connectors[0]?.transport, 0)
})

test('displayName 缺失时回落到 slug，不留空（空会让 qualifiedName 变空串）', () => {
  const skill = describeSkill({ name: 'bare-skill', skill_id: '1' }, {})
  assert.equal(skill.displayName, 'bare-skill')
  assert.equal(skill.name, 'bare-skill')
  assert.equal(skill.packageId, '')
})

test('长描述被截断，不让单条把列表撑爆', () => {
  const skill = describeSkill(
    { name: 'x', skill_id: '1', display_description: 'a'.repeat(500) },
    {},
  )
  // summary 必须是字符串：truncate() 返回 { text, truncated }，漏掉 .text 会让 summary
  // 变成对象，列表渲染成 [object Object]，本地过滤也永远匹配不到。
  assert.equal(typeof skill.summary, 'string')
  assert.equal(skill.summary.length < 500, true)
  assert.match(skill.summary, /\[truncated at 220 characters\]$/)
})

test('2 个包拍平成 6 个技能条目（1 + 5）', async () => {
  const domain = createDoubaoSkills({ http: fakeHttp() })
  const outcome = await domain.listSkills({ page: 1, pageSize: 24 })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.matchedTotal, 6)
  assert.equal(outcome.items.length, 6)
  // 每条都必须能直接拿去安装：id 是 skill_id，不是 package_id。
  for (const item of outcome.items) {
    assert.equal(item.id.length > 0, true)
    assert.notEqual(item.id, item.packageId)
  }
})

test('技能域契约：total 是当页条数，matchedTotal 才是全量', async () => {
  const domain = createDoubaoSkills({ http: fakeHttp() })
  const outcome = await domain.listSkills({ page: 1, pageSize: 2 })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.items.length, 2)
  assert.equal(outcome.total, 2)
  assert.equal(outcome.matchedTotal, 6)
  assert.equal(outcome.hasMore, true)

  const last = await domain.listSkills({ page: 3, pageSize: 2 })
  assert.equal(last.ok, true)
  if (!last.ok) return
  assert.equal(last.items.length, 2)
  assert.equal(last.hasMore, false)
})

test('多页技能包要翻完：游标读 next_page_token，漏读会只剩第一页', async () => {
  // 反向控制：上游只给 next_page_token、不给 page_token（与真实响应一致）。
  // 若把游标字段写回 page_token，第二页永远拿不到，下面 matchedTotal 会变成 1 而失败。
  const all = readFixture<RawSkillPackageFixture[]>('skill-packages-sample.json')
  const pkg0 = all[0]
  const pkg1 = all[1]
  assert.ok(pkg0 !== undefined && pkg1 !== undefined)
  const http = fakeHttp({ pages: [[pkg0], [pkg1]] })
  const domain = createDoubaoSkills({ http })

  const outcome = await domain.listSkills({ page: 1, pageSize: 24 })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.matchedTotal, 6, '两页都要被翻到：1 个技能 + 5 个技能')
  const packageIds = new Set(outcome.items.map((item) => item.packageId))
  assert.equal(packageIds.size, 2, '两个包都要出现')

  const pageCalls = http.calls.filter((call) => call.route.endsWith('/store/list'))
  assert.equal(pageCalls.length, 2, '两页要打两次上游，不是只打第一页')
  const secondQuery = pageCalls[1]?.body?.skill_packages_query as PlainObject | undefined
  assert.equal(secondQuery?.page_token, '1', '第二页要把上一页的 next_page_token 原样带回去')
})

test('query 在本地过滤 displayName/slug/summary/packageName', async () => {
  const domain = createDoubaoSkills({ http: fakeHttp() })
  const outcome = await domain.listSkills({ query: '企业微信', pageSize: 24 })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.matchedTotal >= 1, true)
  for (const item of outcome.items) {
    const hay = [item.displayName, item.slug, item.summary, item.packageName].join(' ')
    assert.equal(hay.includes('企业微信'), true)
  }
})

test('category 报不可用，而不是静默忽略（静默忽略会让人以为筛过了）', async () => {
  const domain = createDoubaoSkills({ http: fakeHttp() })
  const outcome = await domain.listSkills({ category: '办公提效' })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, CODES.PARAM_INVALID)
  const details = outcome.details as PlainObject | undefined
  assert.equal(details?.field ?? outcome.field, 'category')
  assert.match(outcome.message, /插件轴/)
})

test('未登录时原样透传 MARKET_AUTH_REQUIRED，不吞成空列表', async () => {
  const domain = createDoubaoSkills({ http: fakeHttp({ listFails: true }) })
  const outcome = await domain.listSkills({ page: 1 })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.code, CODES.MARKET_AUTH_REQUIRED)
})

test('缓存落盘后可被另一个实例复用', async () => {
  const cacheDir = await tempDir('bz-doubao-skill-cache-')
  const first = fakeHttp()
  await createDoubaoSkills({ http: first, paths: { cacheDir } }).listSkills({ page: 1 })
  const firstCalls = first.calls.length
  assert.equal(firstCalls >= 2, true)

  const second = fakeHttp()
  const outcome = await createDoubaoSkills({ http: second, paths: { cacheDir } }).listSkills({
    page: 1,
  })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.matchedTotal, 6)
  assert.equal(second.calls.length, 0)
})

test('invalidate 必须连磁盘快照一起作废，否则读回旧数据还自称已失效', async () => {
  const cacheDir = await tempDir('bz-doubao-skill-invalidate-')
  const first = fakeHttp()
  await createDoubaoSkills({ http: first, paths: { cacheDir } }).listSkills({ page: 1 })
  const cacheFile = path.join(cacheDir, 'skills.json')
  assert.equal(existsSync(cacheFile), true, '前提：第一次拉取应当把快照落盘')

  const second = fakeHttp()
  const skills = createDoubaoSkills({ http: second, paths: { cacheDir } })
  skills.invalidate()
  // 删盘是 fire-and-forget（保持同步签名），给它一个 tick 落地
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.equal(existsSync(cacheFile), false, 'invalidate 之后磁盘快照必须不在了')

  const outcome = await skills.listSkills({ page: 1 })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.matchedTotal, 6)
  assert.equal(second.calls.length > 0, true, '缓存作废后必须重新打上游，而不是读回旧盘')
})

test('listSkillCategories 从 featured 分类里取 id/name', async () => {
  const items = await listSkillCategories(fakeHttp())
  assert.equal(items.length >= 1, true)
  const first = items[0]
  assert.ok(first !== undefined)
  assert.equal(first.id.length > 0, true)
  assert.equal(first.name.length > 0, true)
})

test('listSkillCategories 在上游失败时返空数组，不抛', async () => {
  const items = await listSkillCategories({
    async post() {
      return { ok: false, code: CODES.MARKET_UNAVAILABLE, message: 'x' }
    },
  })
  assert.deepEqual(items, [])
})

test('installSkill 缺 skillId 或 workspace 都报 PARAM_INVALID', async () => {
  const domain = createDoubaoSkills({ http: fakeHttp() })
  const noId = await domain.installSkill({ workspace: 'C:/tmp' })
  assert.equal(noId.ok, false)
  if (!noId.ok) {
    assert.equal(noId.code, CODES.PARAM_INVALID)
    const details = noId.details as PlainObject | undefined
    assert.equal(details?.field ?? noId.field, 'skillId')
  }

  const noWs = await domain.installSkill({ skillId: '355295234818' })
  assert.equal(noWs.ok, false)
  if (!noWs.ok) {
    assert.equal(noWs.code, CODES.PARAM_INVALID)
    const details = noWs.details as PlainObject | undefined
    assert.equal(details?.field ?? noWs.field, 'workspace')
  }
})

test('本机有整包时整包复制（含 references），partial 为 false', async () => {
  const localSkillsDir = await localSkillsWith('wecom-operations')
  const workspace = await tempDir('bz-doubao-ws-')
  const domain = createDoubaoSkills({ http: fakeHttp(), paths: { localSkillsDir } })

  const outcome = await domain.installSkill({ skillId: '355295234818', workspace })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.mode, 'local-copy')
  assert.equal(outcome.partial, false)
  assert.equal(outcome.slug, 'wecom-operations')
  // 整包意味着 references/ 也跟着落地了——这正是 markdown-only 缺的东西。
  assert.equal(existsSync(path.join(outcome.installedPath, 'references', 'a.md')), true)
  const meta = JSON.parse(
    await readFile(path.join(outcome.installedPath, '.bazaar-skill.json'), 'utf8'),
  ) as PlainObject
  assert.equal(meta.providerId, 'doubao')
  assert.equal(meta.mode, 'local-copy')
  assert.equal(meta.partial, false)
})

test('本机没有包时只落 SKILL.md，并明确标 partial', async () => {
  const emptyLocal = await tempDir('bz-doubao-nolocal-')
  const workspace = await tempDir('bz-doubao-ws-md-')
  const domain = createDoubaoSkills({
    http: fakeHttp({ markdownFor: () => '---\nname: wecom-operations\n---\n\n# 云端正文\n' }),
    paths: { localSkillsDir: emptyLocal },
  })

  const outcome = await domain.installSkill({ skillId: '355295234818', workspace })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.mode, 'markdown-only')
  assert.equal(outcome.partial, true)
  assert.equal(outcome.files, 1)
  const text = await readFile(path.join(outcome.installedPath, 'SKILL.md'), 'utf8')
  assert.match(text, /云端正文/)
  assert.match(outcome.message, /references/)
})

test('本机与云端都没有正文时报 MARKET_UNAVAILABLE，不落一个空目录', async () => {
  const emptyLocal = await tempDir('bz-doubao-nolocal2-')
  const workspace = await tempDir('bz-doubao-ws-none-')
  const domain = createDoubaoSkills({
    http: fakeHttp({ markdownFor: () => '' }),
    paths: { localSkillsDir: emptyLocal },
  })
  const outcome = await domain.installSkill({ skillId: '355295234818', workspace })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.code, CODES.MARKET_UNAVAILABLE)
  assert.equal(existsSync(path.join(workspace, '.dsh', 'skills', 'wecom-operations')), false)
})

test('已安装且非 force 时不覆盖，mode 报 existing', async () => {
  const localSkillsDir = await localSkillsWith('wecom-operations')
  const workspace = await tempDir('bz-doubao-ws-exist-')
  const domain = createDoubaoSkills({ http: fakeHttp(), paths: { localSkillsDir } })

  const first = await domain.installSkill({ skillId: '355295234818', workspace })
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.mode, 'local-copy')
  const second = await domain.installSkill({ skillId: '355295234818', workspace })
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.mode, 'existing')
  assert.match(second.message, /force/)
})

test('force:true 会重装（目录被重建，不是叠一层）', async () => {
  const localSkillsDir = await localSkillsWith('wecom-operations')
  const workspace = await tempDir('bz-doubao-ws-force-')
  const domain = createDoubaoSkills({ http: fakeHttp(), paths: { localSkillsDir } })
  const first = await domain.installSkill({ skillId: '355295234818', workspace })
  assert.equal(first.ok, true)
  if (!first.ok) return
  // 手工塞一个残留文件，重装后应当消失——证明是 rm 重建而不是合并复制。
  await writeFile(path.join(first.installedPath, 'stale.txt'), 'x', 'utf8')

  const second = await domain.installSkill({ skillId: '355295234818', workspace, force: true })
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.mode, 'local-copy')
  assert.equal(existsSync(path.join(second.installedPath, 'stale.txt')), false)
})

test('同一 slug 已被别家 provider 装过时报 SKILL_NAME_CONFLICT，不悄悄覆盖', async () => {
  const localSkillsDir = await localSkillsWith('wecom-operations')
  const workspace = await tempDir('bz-doubao-ws-conflict-')
  const target = path.join(workspace, '.dsh', 'skills', 'wecom-operations')
  await mkdir(target, { recursive: true })
  await writeFile(
    path.join(target, '.bazaar-skill.json'),
    JSON.stringify({ schemaVersion: 1, slug: 'wecom-operations', providerId: 'workbuddy' }),
    'utf8',
  )

  const domain = createDoubaoSkills({ http: fakeHttp(), paths: { localSkillsDir } })
  const outcome = await domain.installSkill({ skillId: '355295234818', workspace })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, CODES.SKILL_NAME_CONFLICT)
  const details = outcome.details as PlainObject | undefined
  assert.equal(details?.existingProviderId ?? outcome.existingProviderId, 'workbuddy')
})

test('http 缺少 post 时构造即报错', () => {
  assert.throws(
    () => createDoubaoSkills({ http: {} as unknown as DoubaoSkillsHttp }),
    /createDoubaoSkills 需要 http/,
  )
})
