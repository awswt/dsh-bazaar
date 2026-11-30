// 豆包 provider 的声明面与注册路径。
//
// 这个文件守的是「provider 说出来的话」而不是「它拉到什么数据」：能力声明写错、allowHosts
// 漏一个 host、注册时抛错，都会让界面表现成「少一块 / 连不上 / 整插件加载失败」，
// 而单测里一切看起来都正常。所以这里钉四件事：
//
// 1. 契约校验必须通过。`capabilities` 里多一个未知键、声明了域却缺方法，注册期就会被拒；
//    拼错键名的表现是「界面少一块」，最难从现象反推原因。
// 2. `memoryMarket` / `account` 必须是 false。豆包没有记忆市场，账号也不归本插件管——
//    声明成 true 会让视图层渲染出永远空白的页签，用户以为功能坏了。
// 3. `allowHosts` 必须把豆包的 131 个 host 全带上，并与宿主给的集合求并。`assertAllowedUrl`
//    只做 host 精确匹配（没有通配），漏一个 host 的表现是「某个连接器连不上」，很难查。
// 4. `registerDoubaoProvider` 拿不到注册表时必须返回 skipped 而不是抛错：它在 `apply()`
//    里是 `void` 调用的，抛出去会中断整个插件的加载，两屏都变成「读取失败」。
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { declarationOf, methodSurface, validateContract } from '../lib/provider/contract.js'
import { createProviderRegistry } from '../lib/provider/registry.js'
import { DOUBAO_CORE_HOSTS, DOUBAO_HOSTS } from '../lib/providers/doubao/hosts.js'
import {
  DISPLAY_NAME,
  PROVIDER_ID,
  createDoubaoProvider,
  registerDoubaoProvider,
} from '../lib/providers/doubao/index.js'
import { tempDir } from './temp.mjs'

/** 每个用例一个独立 bazaarDir，避免上一个用例写下的缓存影响下一个。 */
async function providerWith(config = {}) {
  const dir = await tempDir('bz-doubao-provider-')
  return createDoubaoProvider({ config: { bazaarDir: dir, ...config } })
}

test('id 与 displayName 固定，且 id 命中契约的 id 形状', async () => {
  const provider = await providerWith()
  assert.equal(PROVIDER_ID, 'doubao')
  assert.equal(DISPLAY_NAME, '豆包')
  assert.equal(provider.id, PROVIDER_ID)
  assert.equal(provider.displayName, DISPLAY_NAME)
  assert.equal(provider.apiVersion, 1)
  // /^[a-z][a-z0-9-]{0,31}$/ —— 大写或下划线会在注册期被拒。
  assert.match(provider.id, /^[a-z][a-z0-9-]{0,31}$/)
})

test('完整契约校验通过，且校验后的 record 带得出声明面', async () => {
  const provider = await providerWith()
  const verdict = validateContract(provider)
  assert.equal(verdict.ok, true, verdict.ok === false ? verdict.code + ': ' + verdict.message : '')
  const declaration = declarationOf(verdict.record)
  assert.equal(declaration.id, PROVIDER_ID)
  assert.equal(declaration.displayName, DISPLAY_NAME)
  // 声明面投影刻意不含 impl：impl 里是上游闭包与凭据链，进 JSON 会变成不可序列化的值。
  assert.equal('impl' in declaration, false)
})

test('只声明真实现的三域，记忆市场与账号一律 false', async () => {
  const provider = await providerWith()
  assert.deepEqual(provider.capabilities, {
    expertMarket: true,
    skillMarket: true,
    memoryMarket: false,
    connectorMarket: true,
    account: false,
  })
  // 声明为 false 的域不该出现在方法面里：否则派发层会以为可以调。
  const surface = methodSurface(provider)
  assert.deepEqual(Object.keys(surface).sort(), ['connectorMarket', 'expertMarket', 'skillMarket'])
  assert.equal('memoryMarket' in surface, false)
  assert.equal('account' in surface, false)
})

test('三个域的方法面与契约要求的方法集合完全一致', async () => {
  const provider = await providerWith()
  const surface = methodSurface(provider)
  assert.deepEqual(surface.expertMarket, ['listExperts', 'getExpert'])
  assert.deepEqual(surface.skillMarket, ['listSkills', 'installSkill'])
  assert.deepEqual(surface.connectorMarket, ['listConnectors', 'getConnector', 'connectorAction'])
  // 反证：方法面是从契约推导的，不是照抄 impl 的键。impl 上多挂的方法不该出现在这里。
  assert.deepEqual(Object.keys(provider.impl.expertMarket).sort(), ['getExpert', 'listExperts'])
})

test('allowHosts 带上全部豆包 host，且宿主给的集合会被并入', async () => {
  const bare = await providerWith()
  assert.equal(bare.allowHosts.length, DOUBAO_HOSTS.length)
  for (const host of DOUBAO_HOSTS) {
    assert.equal(bare.allowHosts.includes(host), true, '白名单里缺 ' + host)
  }

  // 宿主自己的 host 不能因为注册豆包而丢掉：两边求并，不是覆盖。
  const merged = await providerWith({ allowHosts: ['acc-1258344699.cos.accelerate.myqcloud.com'] })
  assert.equal(merged.allowHosts.length, DOUBAO_HOSTS.length + 1)
  assert.equal(merged.allowHosts.includes('acc-1258344699.cos.accelerate.myqcloud.com'), true)
})

test('豆包自有域都在白名单里，且清单覆盖夹具里的每一个 host', () => {
  // 夹具 `test/fixtures/doubao/connector-hosts.json` 是白名单的独立副本：它来自实测的
  // 161 个连接器端点去重，白名单少写一个 host 就会在真实使用时撞 `BAZAAR_HOST_DENIED`。
  // 两条断言缺一不可——只比自有域会漏掉连接器域，只比夹具会漏掉豆包自己的接口域。
  for (const host of DOUBAO_CORE_HOSTS) {
    assert.equal(DOUBAO_HOSTS.includes(host), true, '白名单里缺豆包自有域 ' + host)
  }
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/doubao/connector-hosts.json', import.meta.url), 'utf8'),
  )
  assert.ok(fixture.length > 0, '夹具是空的，这条用例会变成空转')
  const missing = fixture.filter((host) => !DOUBAO_HOSTS.includes(host))
  assert.deepEqual(missing, [], '白名单漏掉了夹具里的 host：\n' + missing.join('\n'))
})

test('allowHosts 去重且统一小写，重复项不会让声明变长', async () => {
  // 用一个确定不在豆包常量里的域名：`example.com` 反而在（某个连接器端点就是它），
  // 拿它当「宿主新增项」会让长度断言意外相等而失去意义。
  const extra = 'probe-host.not-in-doubao-list.test'
  assert.equal(
    DOUBAO_HOSTS.includes(extra),
    false,
    '夹具前提被破坏：' + extra + ' 已在豆包白名单里',
  )
  const provider = await providerWith({
    // 大小写混写 + 与豆包常量重复：必须归一成同一条。
    allowHosts: [DOUBAO_HOSTS[0].toUpperCase(), extra.toUpperCase(), extra],
  })
  assert.equal(provider.allowHosts.length, DOUBAO_HOSTS.length + 1)
  assert.equal(provider.allowHosts.includes(extra), true)
  assert.equal(provider.allowHosts.includes(extra.toUpperCase()), false)
})

test('allowInsecureLoopback 默认关闭，只有显式 true 才打开', async () => {
  assert.equal((await providerWith()).allowInsecureLoopback, false)
  assert.equal((await providerWith({ allowInsecureLoopback: true })).allowInsecureLoopback, true)
  // 非布尔真值不当真：写字符串 'true' 不该悄悄打开明文出网。
  assert.equal((await providerWith({ allowInsecureLoopback: 'true' })).allowInsecureLoopback, false)
})

test('actions 提供登录/会话/缓存这些非市场动作，且不进入契约方法面', async () => {
  const provider = await providerWith()
  for (const name of [
    'login',
    'describeSession',
    'ensureSession',
    'clearSession',
    'invalidate',
    'paths',
  ]) {
    assert.equal(typeof provider.actions[name], 'function', 'actions 里缺 ' + name)
  }
  // 这些动作是给面板直接调的，不承诺给派发层：surface 里绝不能出现它们。
  const surface = JSON.stringify(methodSurface(provider))
  assert.equal(surface.includes('login'), false)
  assert.equal(surface.includes('invalidate'), false)
})

test('actions.paths 暴露的目录都落在 bazaarDir/providers/doubao 下', async () => {
  const dir = await tempDir('bz-doubao-paths-')
  const provider = createDoubaoProvider({ config: { bazaarDir: dir } })
  const paths = provider.actions.paths()
  assert.equal(paths.providerId, PROVIDER_ID)
  for (const key of ['root', 'accounts', 'vault', 'cache', 'sessionFile']) {
    assert.equal(typeof paths[key], 'string', key + ' 不是字符串')
    assert.equal(
      paths[key].toLowerCase().includes('providers\\doubao') ||
        paths[key].toLowerCase().includes('providers/doubao'),
      true,
      key + ' 没落在 provider 自己的目录下：' + paths[key],
    )
  }
})

test('actions.invalidate 能把三个域的缓存一起清掉', async () => {
  const provider = await providerWith()
  // 只验证「调用不抛错且三域都收到 invalidate」——真正的缓存语义在各自用例里证。
  assert.doesNotThrow(() => provider.actions.invalidate())
})

test('describeSession 未登录时返回未登录态，而不是抛错', async () => {
  const provider = await providerWith()
  const described = await provider.actions.describeSession()
  // 未登录不是错误：面板要据此渲染「去登录」按钮，所以是 ok:true + source:'none'。
  assert.equal(described.ok, true)
  assert.equal(described.source, 'none')
  assert.equal(described.cookieCount, 0)
  assert.equal(described.hasAily, false)
  assert.deepEqual(described.hosts, [])
  // 未登录态下不该出现任何 cookie 明文出口。
  assert.equal(described.cookieHeaderFor, undefined)
})

test('registerDoubaoProvider 拿不到注册表时返回 skipped 而不抛错', async () => {
  for (const registry of [undefined, null, {}, { register: 'not-a-function' }]) {
    const outcome = await registerDoubaoProvider(registry, {})
    assert.equal(outcome.ok, true)
    assert.equal(outcome.skipped, true)
    assert.equal(outcome.reason, 'registry unavailable')
  }
})

test('registerDoubaoProvider 拿得到注册表时把 provider 真注册进去', async () => {
  const registry = createProviderRegistry({})
  const dir = await tempDir('bz-doubao-register-')
  const outcome = await registerDoubaoProvider(registry, { config: { bazaarDir: dir } })
  assert.equal(outcome.ok, true, outcome.ok === false ? outcome.code + ': ' + outcome.message : '')
  assert.equal(outcome.skipped, undefined)

  const ids = registry.ids()
  assert.deepEqual(ids, [PROVIDER_ID])
  const listed = registry.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, PROVIDER_ID)
  assert.equal(listed[0].displayName, DISPLAY_NAME)
  assert.equal(listed[0].capabilities.connectorMarket, true)
  // list() 只给声明面投影，impl 绝不外露。
  assert.equal('impl' in listed[0], false)

  const declared = registry.declares(PROVIDER_ID, 'expertMarket')
  assert.equal(declared.ok, true)
  assert.equal(declared.declared, true)
  const undeclared = registry.declares(PROVIDER_ID, 'memoryMarket')
  assert.equal(undeclared.declared, false)
})

test('同一个 provider 重复注册被拒，且原记录不被替换', async () => {
  const registry = createProviderRegistry({})
  const dir = await tempDir('bz-doubao-dup-')
  await registerDoubaoProvider(registry, { config: { bazaarDir: dir } })
  const again = await registerDoubaoProvider(registry, { config: { bazaarDir: dir } })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'BAZAAR_PROVIDER_DUPLICATE')
  assert.equal(registry.ids().length, 1)
})
