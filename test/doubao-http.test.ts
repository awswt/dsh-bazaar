import assert from 'node:assert/strict'
import test from 'node:test'

import { createDoubaoHttp } from '../dist/providers/doubao/http.js'

/**
 * aily 的重复 key 编码。
 *
 * `recommendation_types` 是 `?a=1&a=2`；用 `URLSearchParams.set` 或 `String(array)`
 * 会变成 `personal_agent,agent_squad`，上游回 130002 `recommendation type is invalid`。
 * 这条用例钉住「数组必须逐项 append」，并带反向控制：单值仍然只出现一次。
 */

test('ailyGet 把数组 query 编成重复 key，而不是逗号拼接（反向控制：单值只出现一次）', async () => {
  const captured: string[] = []
  const http = createDoubaoHttp({
    allowHosts: ['aily.doubao.com'],
    cookieProvider: async () => ({
      ok: true,
      cookieHeaderFor: () => 'sessionid=test',
    }),
    fetchImpl: async (url) => {
      captured.push(String(url))
      return new Response('{"code":0,"data":{}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  const result = await http.ailyGet('/play/api/v1/runtime_templates', {
    svcMethod: 'AilyCanvasService_ListRuntimeTemplates',
    query: {
      page_size: 10,
      recommendation_types: ['personal_agent', 'agent_squad'],
      source_type: 'default',
    },
  })
  assert.equal(result.ok, true)
  assert.equal(captured.length, 1)

  const firstUrl = captured[0]
  assert.ok(firstUrl !== undefined)
  const params = new URL(firstUrl).searchParams
  assert.deepEqual(params.getAll('recommendation_types'), ['personal_agent', 'agent_squad'])
  assert.equal(params.get('recommendation_types'), 'personal_agent')
  assert.equal(params.getAll('page_size').length, 1)
  assert.equal(firstUrl.includes('personal_agent%2Cagent_squad'), false)
})

test('ailyGet 的单值 query 仍然只出现一次（反向控制：证明上一条不是靠重复编码蒙混）', async () => {
  let captured = ''
  const http = createDoubaoHttp({
    allowHosts: ['aily.doubao.com'],
    cookieProvider: async () => ({ ok: true, cookieHeaderFor: () => 'sessionid=test' }),
    fetchImpl: async (url) => {
      captured = String(url)
      return new Response('{"code":0,"data":{}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  await http.ailyGet('/play/api/v1/runtime_templates', {
    svcMethod: 'X',
    query: { recommendation_types: 'personal_agent' },
  })
  const params = new URL(captured).searchParams
  assert.deepEqual(params.getAll('recommendation_types'), ['personal_agent'])
})
