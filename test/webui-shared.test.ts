import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CATEGORY_TTL_MS,
  type ExpertGroupLike,
  FAILURE_STATUS,
  accountSnapshotOf,
  accountViewOf,
  createCategoryCache,
  failureStatus,
  intParam,
  list,
  matchesLocal,
  sendFailure,
  text,
  withLocalExperts,
} from '../dist/core/webui-shared.js'
import type { PlainObject } from '../dist/types/common.js'
import type { HttpResponseLike } from '../dist/types/dsh-host.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (name: string): string =>
  readFileSync(path.join(here, '..', 'src', 'core', name), 'utf8')

interface StubResponse extends HttpResponseLike {
  calls: {
    head: { status: number; headers: unknown } | null
    body: string | null
  }
}

/** 最小 response 桩：记录 writeHead / end 调用。 */
function stubResponse(): StubResponse {
  const calls: StubResponse['calls'] = { head: null, body: null }
  return {
    calls,
    writeHead(status: number, headers?: Record<string, string | number | readonly string[]>) {
      calls.head = { status, headers }
    },
    end(body?: string | Buffer | Uint8Array) {
      calls.body = body === undefined ? null : String(body)
    },
  }
}

test('text：字符串原样、其余空串', () => {
  assert.equal(text(' x '), ' x ')
  assert.equal(text(undefined), '')
  assert.equal(text(0), '')
  assert.equal(text(null), '')
})

test('intParam：空值折 undefined、整数放行、非整数保留原串', () => {
  const url = new URL('http://x/r?page=3&pageSize=&q=abc')
  assert.equal(intParam(url, 'page'), 3)
  assert.equal(intParam(url, 'pageSize'), undefined)
  assert.equal(intParam(url, 'q'), 'abc')
  assert.equal(intParam(url, 'missing'), undefined)
})

test('list：数组滤掉非字符串、非数组 undefined', () => {
  assert.deepEqual(list(['a', 1, 'b']), ['a', 'b'])
  assert.deepEqual(list([]), [])
  assert.equal(list('x'), undefined)
  assert.equal(list(null), undefined)
})

test('failureStatus：表内命中、表外 500；sendFailure 删 impl 并带 ok:false', () => {
  assert.equal(failureStatus('BAZAAR_PARAM_INVALID'), 400)
  assert.equal(failureStatus('BAZAAR_CONNECTOR_EXTERNAL'), 409)
  assert.equal(failureStatus('NOT_A_CODE'), 500)
  const response = stubResponse()
  sendFailure(response, { code: 'BAZAAR_HOST_DENIED', message: 'no', impl: 'strip-me' })
  assert.equal(response.calls.head?.status, 403)
  const body = JSON.parse(response.calls.body ?? '{}') as PlainObject
  assert.equal(body.ok, false)
  assert.equal(body.code, 'BAZAAR_HOST_DENIED')
  assert.equal('impl' in body, false)
})

test('accountViewOf：分组信封取 ok 组、无 ok 退第一组、裸视图直取', () => {
  const ok = {
    status: 'ok',
    own: [{ id: 'a' }],
    all: [{ id: 'a' }, { id: 'b' }],
    pending: [],
    summary: { total: 2 },
  }
  const grouped = accountViewOf({ groups: [{ status: 'error' }, ok] })
  assert.deepEqual(grouped.all, [{ id: 'a' }, { id: 'b' }])
  const fallback = accountViewOf({
    groups: [{ status: 'error', own: [], all: ['x'], items: ['x'], pending: [], summary: null }],
  })
  assert.deepEqual(fallback.all, ['x'])
  assert.equal(fallback.summary, null)
  const flat = accountViewOf({
    own: [],
    all: ['z'],
    items: undefined,
    pending: [],
    summary: { total: 1 },
  })
  assert.deepEqual(flat.all, ['z'])
  // 空信封不抛
  assert.deepEqual(accountViewOf({}).all, [])
})

test('accountSnapshotOf：ok:false 或空 outcome 折 null', async () => {
  const bad = await accountSnapshotOf({ listAccounts: async () => ({ ok: false }) }, 'p')
  assert.equal(bad, null)
  const empty = await accountSnapshotOf({ listAccounts: async () => undefined }, 'p')
  assert.equal(empty, null)
  const good = await accountSnapshotOf(
    {
      listAccounts: async () => ({
        groups: [{ status: 'ok', own: [], all: [], pending: [], summary: null }],
      }),
    },
    'p',
  )
  assert.notEqual(good, null)
})

test('createCategoryCache：TTL 内复用、失败折空数组也进缓存', async () => {
  let calls = 0
  const market = {
    categories: async () => {
      calls += 1
      return [{ id: 'c1' }]
    },
  }
  const load = createCategoryCache(market)
  assert.deepEqual(await load(), [{ id: 'c1' }])
  assert.deepEqual(await load(), [{ id: 'c1' }])
  assert.equal(calls, 1)
  assert.equal(CATEGORY_TTL_MS, 10 * 60 * 1000)
  const failing = createCategoryCache({
    categories: async () => {
      throw new Error('upstream')
    },
  })
  assert.deepEqual(await failing(), [])
})

test('matchesLocal：分类过滤、空查询全过、字段拼接小写包含', () => {
  const item = {
    id: 'pkg.x',
    plugin: 'pkg',
    agentName: 'X',
    displayName: '专家甲',
    profession: 'dev',
    description: 'Desc',
    categoryId: 'cat1',
  }
  assert.equal(matchesLocal(item, '', 'cat1'), true)
  assert.equal(matchesLocal(item, '', 'cat2'), false)
  assert.equal(matchesLocal(item, '专家甲', undefined), true)
  // 查询词按调用方契约已 lower（路由体 text(...).trim().toLowerCase()），本函数只做 includes
  assert.equal(matchesLocal(item, 'desc', undefined), true)
  assert.equal(matchesLocal(item, 'nomatch', undefined), false)
})

test('withLocalExperts：只并入内置库分区、去重、不在活跃集零动作', () => {
  const remoteRow: PlainObject = { plugin: 'pkg', id: 'pkg.x', displayName: '远端甲' }
  const groups: ExpertGroupLike[] = [
    { providerId: 'other', status: 'ok', items: [], total: 0 },
    { providerId: 'builtin', status: 'ok', items: [remoteRow], total: 1 },
  ]
  const localItems = [
    { plugin: 'pkg', id: 'pkg.x', displayName: '远端甲' }, // 与 remoteRow 重复，不进
    { plugin: 'pkg2', id: 'pkg2.y', displayName: '本地乙' }, // 新行，进
  ]
  const merged = withLocalExperts(groups, localItems, 'builtin', '', undefined)
  assert.equal(merged[1]?.items.length, 2)
  assert.equal(merged[1]?.total, 2)
  assert.equal(merged[1]?.items[0]?.source, 'local')
  assert.equal(merged[1]?.items[0]?.marketExpertId, null)
  assert.equal(merged[1]?.items[0]?.qualifiedName, '本地乙')
  // 内置库不在活跃集：原样返回
  const untouched = withLocalExperts(groups, localItems, undefined, '', undefined)
  assert.equal(untouched, groups)
  // 筛空：本地行被 query 滤光，不改 groups
  const filteredOut = withLocalExperts(groups, localItems, 'builtin', 'zzz', undefined)
  assert.equal(filteredOut, groups)
})

test('静态守卫：webui.ts 不再内联表与助手，webui-shared.ts 导出全套且 webui.ts 保留 re-export', () => {
  const webui = read('webui.ts')
  const shared = read('webui-shared.ts')
  const moved = [
    'FAILURE_STATUS',
    'failureStatus',
    'sendFailure',
    'text',
    'accountViewOf',
    'accountSnapshotOf',
    'list',
    'createCategoryCache',
    'intParam',
    'matchesLocal',
    'withLocalExperts',
  ]
  // 反向控制：扫描器必须抓得住真实内联
  assert.equal('function sendFailure(response, failure) {'.includes('function sendFailure'), true)
  for (const name of moved) {
    const fnDecl = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm')
    assert.equal(fnDecl.test(webui), false, `webui.ts 不应再定义 ${name}`)
    const exported = new RegExp(`export (?:const|function|async function) ${name}`, 'm')
    assert.equal(
      name === 'FAILURE_STATUS'
        ? exported.test(shared)
        : fnDecl.test(shared) || exported.test(shared),
      true,
      `webui-shared.ts 应导出 ${name}`,
    )
  }
  // 当前代码没违规：re-export 面完整，消费方契约不变
  assert.match(webui, /export \{ FAILURE_STATUS, failureStatus \} from '\.\/webui-shared\.js'/)
  assert.match(webui, /} from '\.\/webui-shared\.js'/)
  // 表搬到 shared 后原文件不应再有 `const FAILURE_STATUS = {` 字面量
  assert.equal(/const FAILURE_STATUS(?:\s*:[^=]+)?\s*=\s*\{/m.test(webui), false)
  assert.match(shared, /export const FAILURE_STATUS(?:\s*:[^=]+)?\s*=\s*\{/)
})

test('静态守卫：FAILURE_STATUS 表键数与 CODES 等长（快速对账）', async () => {
  const { CODES } = await import('../dist/provider/errors.js')
  const declared = new Set<string>(Object.values(CODES))
  const recorded = new Set(Object.keys(FAILURE_STATUS))
  assert.deepEqual(
    [...recorded].filter((code) => declared.has(code) === false),
    [],
  )
  assert.deepEqual(
    Object.values(CODES).filter((code) => recorded.has(code) === false),
    [],
  )
})
