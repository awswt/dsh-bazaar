import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  connectorAuthPlan,
  credentialRefForField,
  mappingFor,
  selectConnectorAdapter,
  type ConnectorAdapterShape,
  type ConnectorAuthField,
} from '../dist/providers/doubao/connector-adapters.js'
import { describeConnector } from '../dist/providers/doubao/connectors-shared.js'

function field(key: string, required = true): ConnectorAuthField {
  return {
    key,
    label: key,
    required,
    type: 'secret',
    placeholder: '',
    help: '',
  }
}

function itemOf(overrides: Partial<ConnectorAdapterShape>): ConnectorAdapterShape {
  return {
    id: 'x',
    displayName: 'X',
    url: 'https://example.com/mcp',
    authType: 'token',
    mountable: true,
    providerHosted: false,
    authFields: [],
    authFieldsKnown: true,
    ...overrides,
  }
}

test('服务商覆盖表：腾讯 Bearer、猎聘裸 Authorization、金山/博众同名字段 header', () => {
  const tencent = mappingFor(
    itemOf({ url: 'https://docs.qq.com/openapi/mcp', authFields: [field('tencent_docs_token')] }),
    field('tencent_docs_token'),
    0,
  )
  assert.equal(tencent.header, 'Authorization')
  assert.equal(tencent.prefix, 'Bearer ')

  const liepin = mappingFor(
    itemOf({ url: 'https://open-agent.liepin.com/mcp/user' }),
    field('liepinUserToken'),
    0,
  )
  assert.equal(liepin.header, 'Authorization')
  assert.equal(liepin.prefix, '')

  const kdocs = mappingFor(
    itemOf({ url: 'https://mcp-center.wps.cn/skill_hub/mcp' }),
    field('kdocsToken'),
    0,
  )
  assert.equal(kdocs.header, 'kdocsToken')

  const bozhong = mappingFor(
    itemOf({ url: 'https://mcp-server.get88.cn/finance/sse' }),
    field('bozhong_api_key'),
    0,
  )
  assert.equal(bozhong.header, 'bozhong_api_key')
})

test('服务商覆盖表：专业数据集 / 新浪 / Linkfox 的自定义 header 与前缀', () => {
  const datapro = mappingFor(
    itemOf({ url: 'https://datapro.hqd.cn-beijing.volces.com/mcp' }),
    field('api_key'),
    0,
  )
  assert.equal(datapro.header, 'X-Agent-Plan-Key')

  const sina = mappingFor(
    itemOf({ url: 'https://mcp.finance.sina.com.cn/mcp-http' }),
    field('sinaFinanceApiKey'),
    0,
  )
  assert.equal(sina.header, 'X-Auth-Token')

  const linkfox = mappingFor(
    itemOf({ url: 'https://mcp-tool-gateway.linkfox.com/mcp/amazon-product-selection' }),
    field('LINKFOXAGENT_API_KEY'),
    0,
  )
  assert.equal(linkfox.header, 'Authorization')
  assert.equal(linkfox.prefix, 'Token ')
})

test('通用推断：字段名像 header 就按同名 header，否则 Authorization Bearer', () => {
  const custom = mappingFor(itemOf({}), field('x_api_key'), 0)
  assert.equal(custom.header, 'x_api_key')
  assert.equal(custom.prefix, '')

  const generic = mappingFor(itemOf({}), field('accessCredential'), 0)
  assert.equal(generic.header, 'Authorization')
  assert.equal(generic.prefix, 'Bearer ')
})

test('bearer 即使详情还没给字段也走 static-token，不落成公开端点', () => {
  const described = itemOf({ authType: 'bearer', authFieldsKnown: false, authFields: [] })
  assert.equal(selectConnectorAdapter(described).id, 'static-token')
  const plan = connectorAuthPlan(described)
  assert.equal(plan.kind, 'fields')
  assert.equal(plan.fields[0]?.key, 'token')
  assert.equal(plan.mappings[0]?.header, 'Authorization')
})

test('通用槽名 token/access_token 默认 Authorization Bearer，不当同名 header', () => {
  const token = mappingFor(itemOf({}), field('token'), 0)
  assert.equal(token.header, 'Authorization')
  assert.equal(token.prefix, 'Bearer ')
  const access = mappingFor(itemOf({}), field('access_token'), 0)
  assert.equal(access.header, 'Authorization')
  assert.equal(access.prefix, 'Bearer ')
})

test('stdio：字段走 env，command/params/env 从 mcp_config 解析', () => {
  const raw = {
    connector_id: 'stdio-one',
    display_name: '本机 stdio',
    auth_type: 1,
    auth_fields: [field('EMAIL_USER'), field('EMAIL_PASSWORD')],
    mcp_config: {
      transport_type: 3,
      stdio_config: {
        command: 'npx',
        params: ['-y', 'email-mcp-pro'],
        env: { REGION: 'cn' },
      },
    },
  }
  const described = describeConnector(raw, {})
  assert.equal(described.mountable, true)
  assert.equal(described.transport, 'stdio')
  assert.equal(described.command, 'npx')
  assert.deepEqual(described.args, ['-y', 'email-mcp-pro'])
  assert.equal(described.env?.REGION, 'cn')
  const plan = connectorAuthPlan(described)
  assert.equal(plan.adapter.id, 'stdio-env')
  assert.equal(plan.kind, 'fields')
  assert.equal(plan.mappings[0]?.env, 'EMAIL_USER')
  assert.equal(plan.mappings[1]?.env, 'EMAIL_PASSWORD')
})

test('api-key 详情明确返回空字段时按公开端点处理，不强迫填凭据', () => {
  const described = describeConnector(
    {
      connector_id: 'public-one',
      display_name: '公开端点',
      auth_type: 3,
      auth_fields: [],
      mcp_config: { endpoint: 'https://mcp.public-demo.test/mcp', transport_type: 1 },
    },
    {},
  )
  assert.equal(selectConnectorAdapter(described).id, 'none')
  assert.equal(connectorAuthPlan(described).kind, 'none')
})

test('百度网盘：token 落 access_token 查询参数，不落 Authorization 头', () => {
  const plan = connectorAuthPlan(
    itemOf({ url: 'https://mcp-pan.baidu.com/sse', authType: 'oauth' }),
  )
  assert.equal(plan.adapter.id, 'baidu-netdisk')
  assert.equal(plan.kind, 'baidu')
  assert.deepEqual(plan.mappings, [{ field: 'token', query: 'access_token' }])
})

test('多字段各用独立 credential ref，单字段沿用 base ref', () => {
  const base = 'BAZAAR_DOUBAO_X_TOKEN'
  assert.equal(credentialRefForField(base, field('api_key'), false), base)
  assert.equal(credentialRefForField(base, field('GTS_ACCESS_KEY'), true), base + '_GTS_ACCESS_KEY')
})
