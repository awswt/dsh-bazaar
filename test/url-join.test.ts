import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { joinUrl } from '../dist/core/util.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

test('joinUrl：base 去尾斜杠、relative 去头斜杠，中间恰好一个 `/`', () => {
  assert.equal(joinUrl('https://host', 'x'), 'https://host/x')
  assert.equal(joinUrl('https://host/', 'x'), 'https://host/x')
  assert.equal(joinUrl('https://host', '/x'), 'https://host/x')
  assert.equal(joinUrl('https://host/', '/x'), 'https://host/x')
  assert.equal(joinUrl('https://host///', '///x'), 'https://host/x')
  assert.equal(joinUrl('https://host/p/', 'q/r'), 'https://host/p/q/r')
})

test('joinUrl：绝对地址原样返回，不再拼 base', () => {
  assert.equal(joinUrl('https://host', 'https://other/y'), 'https://other/y')
  assert.equal(joinUrl('https://host', 'HTTP://other/y'), 'HTTP://other/y')
  // 反向控制：拼一次 base 就会得到 `https://host/https://other/y`，那是个 404 而不是跳转。
  assert.notEqual('https://host' + '/' + 'https://other/y', 'https://other/y')
})

test('joinUrl：产物必须是能被 new URL 解析出期望 host 的绝对地址', () => {
  // 这条是真正要守的东西：拼出来的 URL 紧接着要过 assertAllowedUrl()，而白名单判的是
  // `new URL(url).host`。少一个斜杠（`https:/hostx`）会让 host 变成别的值——
  // 那正是「白名单被拼接产物绕过」的形态，而不是排版问题。
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['https://www.workbuddy.cn', '/portal/api/x'],
    ['https://www.workbuddy.cn/', '/bundles/a.tar.gz'],
    ['https://www.workbuddy.cn/portal', 'skills/list'],
  ]
  for (const [base, rel] of cases) {
    const url = new URL(joinUrl(base, rel))
    assert.equal(url.host, 'www.workbuddy.cn', `${base} + ${rel} 拼出的 host 变了`)
    assert.equal(url.protocol, 'https:')
  }
  // 反向控制：把分隔斜杠弄丢，host 就会被解析成 `www.workbuddy.cnportal` 之类的值。
  const broken = new URL('https:/www.workbuddy.cnportal/x')
  assert.notEqual(broken.host, 'www.workbuddy.cn')
})

test('仓库里不再有第二份 joinUrl 实现', () => {
  const targets = [
    'src/providers/workbuddy/market.ts',
    'src/providers/workbuddy/portal.ts',
    'src/providers/workbuddy/index.ts',
    'src/providers/workbuddy/connector-catalog.ts',
    'src/providers/workbuddy/connector-plugins.ts',
    'src/providers/doubao/http.ts',
  ]
  const offenders: string[] = []
  for (const rel of targets) {
    const lines = readFileSync(path.join(root, rel), 'utf8').split('\n')
    lines.forEach((line, index) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('*') || trimmed.startsWith('//')) return
      if (/^(?:function|const|let|var)\s+joinUrl\b/.test(trimmed)) {
        offenders.push(`${rel}:${index + 1} 本地又定义了一份 joinUrl`)
      }
    })
  }
  assert.deepEqual(
    offenders,
    [],
    `URL 拼接必须只有 src/core/util.ts 一处：\n${offenders.join('\n')}`,
  )

  // 反向控制的另一半：确认判据抓得住旧写法（portal.js 原本是 `function joinUrl(base, relative)`）。
  const probe = ['function joinUrl(base, relative) {', 'const joinUrl = (a, b) => a + b']
  const caught = probe.filter((line) => /^(?:function|const|let|var)\s+joinUrl\b/.test(line.trim()))
  assert.equal(caught.length, 2, '扫描器抓不到真违规，这条用例就是空转')
})
