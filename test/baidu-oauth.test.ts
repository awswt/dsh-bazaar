import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildBaiduAuthorizeUrl,
  isBaiduNetdiskEndpoint,
  parseBaiduAccessToken,
} from '../dist/providers/doubao/baidu-oauth.js'

test('只认百度网盘 MCP 专用端点，不把其它 baidu host 当成网盘', () => {
  assert.equal(isBaiduNetdiskEndpoint('https://mcp-pan.baidu.com/sse'), true)
  assert.equal(isBaiduNetdiskEndpoint('https://mcp-pan.baidu.com/sse?x=1'), true)
  assert.equal(isBaiduNetdiskEndpoint('https://mcp-youxuan.baidu.com/mcp/sse'), false)
  assert.equal(isBaiduNetdiskEndpoint('http://mcp-pan.baidu.com/sse'), false)
  assert.equal(isBaiduNetdiskEndpoint(''), false)
  assert.equal(isBaiduNetdiskEndpoint(undefined), false)
})

test('百度授权链接走官方 OOB：redirect_uri=oob，不带 loopback', () => {
  const authorize = new URL(buildBaiduAuthorizeUrl())
  assert.equal(authorize.origin, 'https://openapi.baidu.com')
  assert.equal(authorize.pathname, '/oauth/2.0/authorize')
  assert.equal(authorize.searchParams.get('response_type'), 'token')
  assert.equal(authorize.searchParams.get('client_id'), 'QHOuRXiepJBMjtk0esLhrPoNlQyYd0mF')
  assert.equal(authorize.searchParams.get('redirect_uri'), 'oob')
  assert.equal(authorize.searchParams.get('scope'), 'basic,netdisk')
})

test('OOB 结果支持整条回调 URL（fragment/query）或裸 token', () => {
  const fragment =
    'https://openapi.baidu.com/oauth/2.0/login_success#access_token=baidu-token-1&expires_in=3600'
  assert.equal(parseBaiduAccessToken(fragment), 'baidu-token-1')
  assert.equal(
    parseBaiduAccessToken('https://example.com/cb?access_token=baidu-token-2&expires_in=1'),
    'baidu-token-2',
  )
  assert.equal(parseBaiduAccessToken('  baidu-token-3  '), 'baidu-token-3')
  assert.equal(parseBaiduAccessToken(''), null)
  assert.equal(parseBaiduAccessToken('token with spaces'), null)
  assert.equal(parseBaiduAccessToken('https://example.com/no-token'), null)
})
