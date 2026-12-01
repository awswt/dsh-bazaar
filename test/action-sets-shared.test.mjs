/**
 * 连接器 / 账号动作集只有契约层一份（`lib/provider/contract.js`）。
 *
 * 此前这张表在四处各写一遍，内容互不相同：「动作面」这件事没有一个能对账的定义。
 * - `lib/providers/workbuddy/connector-store.js`：12 项（含 `refresh`）
 * - `lib/providers/doubao/connectors.js`：11 项（少 `remove`，另有 UNSUPPORTED_ACTIONS）
 * - `lib/actions.js`：10 项（**缺 `refresh`**）
 * - `lib/index.js` 的 schema 说明：还把已废弃的 `repair` / `unbind` 列为可用动作
 *
 * 分歧的用户后果不是文案差别：`refresh` 在 provider 侧已实现（令牌快过期时的唯一低成本
 * 出路），工具层却不认，模型一调就得到 `unknown connectorAction: refresh`——看起来像
 * 「这家库不支持刷新」，实际是工具层漏了一项。这类差异在单点上永远看不出问题，因为
 * 每一处自己都是自洽的。
 *
 * 这里钉三件事：契约层是唯一声明处；各库的支持集由契约派生（差异只能表达成拒绝表）；
 * 工具面与给模型看的帮助文本同源，不是手写第二份。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { ACCOUNT_ACTIONS, CONNECTOR_ACTIONS } from '../lib/provider/contract.js'

const read = (relative) => readFileSync(new URL('../' + relative, import.meta.url), 'utf8')

/** 从源码里切出某个常量数组的字面量元素，用来证明「没人再手写一份」。 */
function literalsOf(source, name) {
  const start = source.indexOf('const ' + name + ' = [')
  if (start === -1) return null
  const from = source.indexOf('[', start)
  const to = source.indexOf(']', from)
  return source
    .slice(from + 1, to)
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter((item) => item !== '')
}

test('契约层是动作集的唯一声明处：十二个连接器动作 + 六个账号动作', () => {
  assert.deepEqual(CONNECTOR_ACTIONS, [
    'list',
    'state',
    'authorize',
    'poll',
    'cancel',
    'copy-config',
    'remove',
    'connect',
    'disconnect',
    'enable',
    'disable',
    'refresh',
  ])
  assert.deepEqual(ACCOUNT_ACTIONS, ['list', 'login', 'poll', 'cancel', 'refresh', 'remove'])
  // 冻结：动作集是 apiVersion 1 的公开面，运行期被某处 push 一项就等于悄悄改了契约。
  assert.equal(Object.isFrozen(CONNECTOR_ACTIONS), true)
  assert.equal(Object.isFrozen(ACCOUNT_ACTIONS), true)
})

test('refresh 与 remove 都在契约里——工具层漏掉 refresh 正是这次要修的事', () => {
  // 反向控制：这两个动作的存在性不是「顺手补一句」，它们各自对应一条真实出路。
  assert.ok(CONNECTOR_ACTIONS.includes('refresh'), 'refresh 必须在契约全集里')
  assert.ok(CONNECTOR_ACTIONS.includes('remove'), 'remove 必须在契约全集里')
  // 反向控制：拿历史上那张工具层清单（缺 refresh）跑同一判据，必须判缺。
  const legacyToolList = ['state', 'authorize', 'poll', 'cancel', 'copy-config', 'remove']
  const missing = CONNECTOR_ACTIONS.filter((action) => legacyToolList.includes(action) === false)
  assert.deepEqual(missing, ['list', 'connect', 'disconnect', 'enable', 'disable', 'refresh'])
})

test('各库的支持集由契约派生，不再自带字面量清单', () => {
  const store = read('lib/providers/workbuddy/connector-store.js')
  const shared = read('lib/providers/workbuddy/connector-store-shared.js')
  const doubao = read('lib/providers/doubao/connectors.js')
  const doubaoShared = read('lib/providers/doubao/connectors-shared.js')

  // workbuddy 实现全部十二个，直接引用全集。v1.2.73 起 `const SUPPORTED_ACTIONS =
  // CONNECTOR_ACTIONS` 搬进 connector-store-shared.js（只读切分），源码锚随实现搬家。
  assert.equal(literalsOf(store, 'SUPPORTED_ACTIONS'), null, 'workbuddy 侧不该再有动作字面量')
  assert.match(shared, /export const SUPPORTED_ACTIONS = CONNECTOR_ACTIONS/)
  // store 经具名 import 消费（import 块里单独一行 + 仍在工厂返回面使用）
  assert.match(store, /\n {2}SUPPORTED_ACTIONS,\n/)
  assert.match(store, /supportedActions: \(\) => SUPPORTED_ACTIONS\.slice\(\)/)

  // doubao 少实现 remove，差异只能表达成拒绝表 + 从全集派生。v1.2.74 起两张清单
  // 都搬进 connectors-shared.js（只读切分），源码锚随实现搬家。
  assert.equal(literalsOf(doubaoShared, 'SUPPORTED_ACTIONS'), null, 'doubao 侧不该再有动作字面量')
  assert.deepEqual(literalsOf(doubaoShared, 'UNSUPPORTED_ACTIONS'), ['remove'])
  assert.match(doubaoShared, /CONNECTOR_ACTIONS\.filter\(/)
  // connectors.js 侧不再有清单字面量，只剩具名 import（UNSATUPPORTED 例外：拒绝表仍被工厂体消费）
  assert.equal(literalsOf(doubao, 'SUPPORTED_ACTIONS'), null)

  // 账号动作只有 workbuddy 一家实现，同样引用契约。
  const workbuddy = read('lib/providers/workbuddy/index.js')
  assert.equal(literalsOf(workbuddy, 'SUPPORTED_ACCOUNT_ACTIONS'), null)
  assert.match(workbuddy, /const SUPPORTED_ACCOUNT_ACTIONS = ACCOUNT_ACTIONS/)
})

test('工具面与给模型看的帮助文本同源：refresh 可用，repair/unbind 只剩「已废弃」的说明', () => {
  const actions = read('lib/actions.js')
  const index = read('lib/index.js')

  // 工具层的支持集从契约派生，不再手写子集。
  assert.match(actions, /const SUPPORTED = CONNECTOR_ACTIONS\.filter\(/)
  assert.equal(literalsOf(actions, 'SUPPORTED'), null, 'actions.js 不该再有手写动作清单')

  // USAGE 帮助文本由契约拼出来，加了动作就自动出现在帮助里。prettier 会把长行折行，
  // 所以判据钉在「这段文本用的是契约常量」而不是某一种拼接排版。
  assert.match(actions, /connectorAction=' \+\s*CONNECTOR_ACTIONS\.join\('\|'\)/)
  assert.match(actions, /accountAction=' \+\s*ACCOUNT_ACTIONS\.join\('\|'\)/)
  // 反向控制：帮助文本里不许再出现手写的动作串（一旦某人回退成字面量就会命中）。
  assert.doesNotMatch(actions, /copy-config\|remove\|connect\|disconnect/)

  // 模型看的 schema 说明同样带 refresh；repair/unbind 只作为「已废弃」出现。
  assert.match(index, /connectorAction=' \+ CONNECTOR_ACTIONS\.join\('\|'\)/)
  assert.match(
    index,
    /'copy-config \| remove \| connect \| disconnect \| enable \| disable \| refresh\. '/,
  )
  assert.match(index, /are retired and refused with a reason/)
  // 反向控制：schema 里不许再把 repair 列成「可用」——判据是它必须与 retired 那句同段出现。
  const schemaStart = index.indexOf('connectorAction: {')
  const schemaBlock = index.slice(schemaStart, index.indexOf('connectorId: {', schemaStart))
  assert.match(schemaBlock, /retired/)
  assert.doesNotMatch(schemaBlock, /list \(default\) \| state \| connect \| repair \| avoid/)
})

test('反向控制：四处各自手写清单的旧形态会被同一套判据抓出来', () => {
  const legacy = [
    "const SUPPORTED_ACTIONS = [\n  'list',\n  'state',\n  'authorize',\n]",
    "const SUPPORTED_ACCOUNT_ACTIONS = ['list', 'login', 'poll']",
    "const SUPPORTED = [\n  'state',\n  'authorize',\n]",
  ]
  const caught = legacy.filter(
    (source) =>
      literalsOf(source, 'SUPPORTED_ACTIONS') !== null ||
      literalsOf(source, 'SUPPORTED_ACCOUNT_ACTIONS') !== null ||
      literalsOf(source, 'SUPPORTED') !== null,
  )
  assert.equal(caught.length, 3, '字面量清单必须被 literalsOf() 识别出来')
  // 反过来：从契约派生的写法不该被判成手写清单。
  assert.equal(literalsOf('const SUPPORTED_ACTIONS = CONNECTOR_ACTIONS', 'SUPPORTED_ACTIONS'), null)
})
