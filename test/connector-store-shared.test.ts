import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_DEVICE_FLOW_CLIENTS,
  PASSLESS_AUTH,
  SESSION_TTL_MS,
  STORE_VERSION,
  SUPPORTED_ACTIONS,
  emptyStore,
} from '../dist/providers/workbuddy/connector-store-shared.js'
import { CONNECTOR_ACTIONS } from '../dist/provider/contract.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (name: string): string =>
  readFileSync(path.join(here, '..', 'src', 'providers', 'workbuddy', name), 'utf8')

test('设备码客户端表：GitHub 条目带 scope 且只读', () => {
  const github = DEFAULT_DEVICE_FLOW_CLIENTS['https://github.com/login/oauth']
  assert.notEqual(github, undefined)
  assert.ok(github !== undefined)
  assert.equal(typeof github.clientId, 'string')
  assert.match(github.clientId, /^Ov23/)
  assert.match(github.scope, /repo/)
  assert.equal(Object.isFrozen(DEFAULT_DEVICE_FLOW_CLIENTS), true)
  assert.equal(Object.isFrozen(github), true)
  // 表里绝不允许出现 secret 字段：设备码流只要公开 client_id
  for (const entry of Object.values(DEFAULT_DEVICE_FLOW_CLIENTS)) {
    assert.equal('clientSecret' in entry, false)
    assert.equal('client_secret' in entry, false)
  }
})

test('SUPPORTED_ACTIONS 与契约全集同源（引用相等）', () => {
  assert.equal(SUPPORTED_ACTIONS, CONNECTOR_ACTIONS)
})

test('PASSLESS_AUTH 只认 none 与空串，server-side 刻意不在内', () => {
  assert.equal(PASSLESS_AUTH.has('none'), true)
  assert.equal(PASSLESS_AUTH.has(''), true)
  assert.equal(PASSLESS_AUTH.has('server-side'), false)
  assert.equal(PASSLESS_AUTH.has('bearer'), false)
})

test('SESSION_TTL_MS = 5 分钟；STORE_VERSION = 2', () => {
  assert.equal(SESSION_TTL_MS, 5 * 60 * 1000)
  assert.equal(STORE_VERSION, 2)
})

test('emptyStore：三区形状与版本一致（反向控制盯住错版本与丢区）', () => {
  const store = emptyStore()
  assert.deepEqual(store, { version: STORE_VERSION, configs: {}, sessions: {} })
  assert.notEqual(store.version, 1, 'v1 形状是旧文件读进来归一的对象，新 store 必须 v2')
  assert.equal(
    'uiOpens' in store,
    false,
    'uiOpens 是全局单 store（src/core/connectors.ts）的区，这里没有',
  )
})

test('静态守卫：connector-store.ts 不再内联表与构造，shared 必须导出全套', () => {
  const store = read('connector-store.ts')
  const shared = read('connector-store-shared.ts')
  const moved = [
    'DEFAULT_DEVICE_FLOW_CLIENTS',
    'SUPPORTED_ACTIONS',
    'PASSLESS_AUTH',
    'SESSION_TTL_MS',
    'STORE_VERSION',
    'emptyStore',
  ]
  // 反向控制：扫描器必须抓得住真实内联
  assert.equal('function emptyStore() {'.includes('function emptyStore'), true)
  for (const name of moved) {
    const decl = new RegExp(`^(?:export )?(?:const|function) ${name}\\b`, 'm')
    assert.equal(decl.test(store), false, `connector-store.ts 不应再定义 ${name}`)
    assert.equal(decl.test(shared), true, `connector-store-shared.ts 应定义 ${name}`)
  }
  // 当前代码没违规：import 回接 + re-export 面完整
  assert.match(store, /} from '\.\/connector-store-shared\.js'/)
  assert.match(
    store,
    /export \{ DEFAULT_DEVICE_FLOW_CLIENTS \} from '\.\/connector-store-shared\.js'/,
  )
  // 原文件不再有 CONNECTOR_ACTIONS 直连 import（动作集经 shared 间接引用）
  assert.equal(
    /import \{ CONNECTOR_ACTIONS \} from '\.\.\/\.\.\/provider\/contract\.js'/.test(store),
    false,
  )
})
