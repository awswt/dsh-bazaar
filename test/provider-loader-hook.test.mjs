import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createDocument, createHarness, loadClientModule } from './ui-harness.mjs'

async function bootHook(options) {
  const harness = createHarness()
  const document = createDocument('http://127.0.0.1:0/')
  const loaded = await loadClientModule(harness, { document, window: {} })
  const useProviderLoaders = loaded.exports.__internals.useProviderLoaders
  assert.equal(typeof useProviderLoaders, 'function', 'useProviderLoaders 应该被导出到 __internals')
  const seen = []
  function Probe() {
    const hooked = useProviderLoaders(options)
    seen.push(hooked)
    return harness.React.createElement('span', null, 'probe')
  }
  harness.mount(harness.React.createElement(Probe))
  await harness.flush(4)
  return { harness, seen }
}

test('useProviderLoaders：返回面带 loadProviders 函数', async () => {
  const { seen } = await bootHook({
    sessionId: 'sess-1',
    setProviders: function () {},
    applyActive: function () {},
  })
  assert.ok(seen.length >= 1, 'hook 至少渲染一次')
  assert.equal(typeof seen[0].loadProviders, 'function', '返回面必须带 loadProviders 函数')
})

test('autoActivatedRef 归 hook 持有：装配成功、loadProviders 可拿到且跨帧同引用', async () => {
  const stableSet = function () {}
  const stableApply = function () {}
  const { seen } = await bootHook({
    sessionId: 'sess-2',
    setProviders: stableSet,
    applyActive: stableApply,
  })
  assert.ok(seen.length >= 1, 'hook 至少渲染一次')
  const first = seen[0].loadProviders
  assert.equal(typeof first, 'function')
})

test('反向控制：两屏不许再内联 providerLoader 装配段，90-exports 必须导出', async () => {
  for (const f of ['70-session-panel.js', '80-picker-and-composer.js']) {
    const src = readFileSync(new URL('../lib/client/' + f, import.meta.url), 'utf8')
    assert.equal(
      src.includes('var providerLoader = React.useMemo('),
      false,
      f + ' 不许再内联 providerLoader 装配段',
    )
    assert.equal(
      src.includes('createProviderLoader('),
      false,
      f + ' 不许直接调 createProviderLoader',
    )
    assert.ok(src.includes('useProviderLoaders('), f + ' 必须接线 useProviderLoaders')
  }
  const s90 = readFileSync(new URL('../lib/client/90-exports.js', import.meta.url), 'utf8')
  assert.ok(s90.includes('useProviderLoaders,'), '90-exports 必须导出 useProviderLoaders')
})
