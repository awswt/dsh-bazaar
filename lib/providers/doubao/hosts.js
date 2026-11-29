// 豆包 provider 的出网白名单。
//
// 为什么是一份硬编码清单：注册层的 `assertAllowedUrl()` 只做 host 精确匹配
// （`lib/auth.js` 里 `allowed.includes(host)`），没有通配、没有后缀匹配。豆包
// 的连接器市场把每家 MCP 服务放在各自的域名上，所以要连谁就得先点名谁。
//
// 这份清单来自实测：161 个连接器条目的 `mcp_config.endpoint` 去重后 125 个 host，
// 加上豆包自己的 6 个域（市场接口、CDN、静态资源）。豆包上新连接器时这里不会
// 自动变长——报错会直接说 host 不在白名单，补进本文件即可。
//
// 注意：`test/fixtures/doubao/connector-hosts.json` 是同一份数据的夹具副本，
// 只用于用例断言「清单没有漏掉夹具里的 host」，不进 npm 包（`files` 不含 test）。

/** 豆包自己的接口域与静态资源域。 */
export const DOUBAO_CORE_HOSTS = Object.freeze([
  'www.doubao.com',
  'aily.doubao.com',
  'accounts.doubao.com',
  'mcs.doubao.com',
  'lf-flow-web-cdn.doubao.com',
  'lf3-static.bytednsdoc.com',
])

/** 连接器市场里出现过的 MCP 服务域（含上面 6 个豆包自有域，去重后 131 个）。 */
export const DOUBAO_HOSTS = Object.freeze([
  'accounts.doubao.com',
  'agent.qcc.com',
  'agenttools.wolfram.com',
  'ai-editor.gubaike.com',
  'ai-hive.iclip.cn',
  'ai-tools.camscanner.com',
  'ai.todoist.net',
  'ai.zerone.com.cn',
  'aidaas.shuidi.cn',
  'aidata.shuidi.cn',
  'aily.doubao.com',
  'alphapai-idv.rabyte.cn',
  'api-mcp.51ifind.com',
  'api-ms-assist.huxiu.com',
  'api-open.uupt.com',
  'api.agent.qq.com',
  'api.agentkey.app',
  'api.cjbdi.com',
  'api.fazhi.law',
  'api.fieldshortcut.com',
  'api.gildata.com',
  'api.gitee.com',
  'api.githubcopilot.com',
  'api.kuaidi100.com',
  'api.textin.com',
  'api.tushare.pro',
  'api.vikingdb.cn-beijing.volces.com',
  'api.yonyoucloud.com',
  'apim-gateway.pkulaw.com',
  'app.midpage.ai',
  'aptsell-mcp.zhizhenzhihe.com',
  'bizveris.kuaicha365.com',
  'business-api.tiktok.com',
  'claw.youzan.com',
  'ct.ctrip.com',
  'data-api.investoday.net',
  'datamcp.qibook.com',
  'datapro.hqd.cn-beijing.volces.com',
  'ddy.iresearch.cn',
  'docs.qq.com',
  'doubao-mcp.bocha.cn',
  'example.com',
  'fundmcp.shzq.com',
  'gtmos.cn',
  'imiva.ecpro.com',
  'jinshuju.net',
  'lf-flow-web-cdn.doubao.com',
  'lf3-static.bytednsdoc.com',
  'life.douyin.com',
  'llmai.hibor.com.cn',
  'mcp-center.wps.cn',
  'mcp-on-edge.edgeone.app',
  'mcp-pan.baidu.com',
  'mcp-rpa.bazhuayu.com',
  'mcp-server-global.comein.cn',
  'mcp-server.get88.cn',
  'mcp-server.hihumbird.com',
  'mcp-tool-gateway.linkfox.com',
  'mcp-xrxs.xinrenxinshi.com',
  'mcp.api.etsycloud.com',
  'mcp.apify.com',
  'mcp.bazhuayu.com',
  'mcp.brightdata.com',
  'mcp.canva.cn',
  'mcp.chinaamc.com',
  'mcp.consensus.app',
  'mcp.deliver.ifeng.com',
  'mcp.dknowc.cn',
  'mcp.fastmoss.com',
  'mcp.fenbeitong.com',
  'mcp.finance.sina.com.cn',
  'mcp.financialdatasets.ai',
  'mcp.finchina.com',
  'mcp.gamma.app',
  'mcp.gateway.chuhaijiang.com',
  'mcp.gezhe.com',
  'mcp.handaas.com',
  'mcp.isjike.com',
  'mcp.itjuzi.com',
  'mcp.jiandaoyun.com',
  'mcp.lexiang-app.com',
  'mcp.linear.app',
  'mcp.linkly.ai',
  'mcp.mcd.cn',
  'mcp.mokahr.com',
  'mcp.morningstar.cn',
  'mcp.neon.tech',
  'mcp.notion.com',
  'mcp.qingflow.com',
  'mcp.qixin.com',
  'mcp.reportify.cn',
  'mcp.rollinggo.cn',
  'mcp.stripe.com',
  'mcp.tianyancha.com',
  'mcp.wenjuan.com',
  'mcp.wind.com.cn',
  'mcp.wkinfo.com.cn',
  'mcp.xiaoshouyi.com',
  'mcp.yideamobile.com',
  'mcp_xy.tradechina.com',
  'mcpali.dzh.com.cn',
  'mcpcn.coros.com',
  'mcphub.chanapp.chanjet.com',
  'mcs.doubao.com',
  'mxapi.eastmoney.com',
  'open-agent.liepin.com',
  'open.chineselaw.com',
  'open.fxiaoke.com',
  'open.oceanengine.com',
  'open.yscredit.com',
  'openapi-mcp.openapisearch.com',
  'openapi.gangtise.com',
  'openmcp.lingxing.com',
  'pcfmcp.carbonease.cn',
  'picsetai.cn',
  'pubmed.caseyjhand.com',
  'sc.efunds.com.cn',
  'service.flova.tv',
  'sge7ffogukvo15r3g7tmn.apigateway-cn-beijing.volceapi.com',
  'stargate-partner.yingmi.com',
  'super-ai-app.yunzhangfang.com',
  'txmcp.tdx.com.cn',
  'w.xiaoliebian.com',
  'www.doubao.com',
  'www.h3yun.com',
  'www.mossdo.com',
  'www.mozlen.com',
  'www.sellerspace.com',
  'www.showapi.com.cn',
  'xinghuo-develop.lingban.cn',
  'zqzxmcp.stockstar.com',
])

/**
 * 把豆包白名单并进调用方给的 allowHosts。
 *
 * 注册层派生 urlConfig 时只认 provider 声明里那一个数组，所以并入必须发生在
 * `createDoubaoProvider()` 组装声明的时候，而不是在 http 层临时拼——后者会让
 * 声明里的 allowHosts 与实际出网能力不一致，读声明的人看不出这个 provider 能连哪儿。
 *
 * @param {string[]|undefined} inherited 宿主配置里的 allowHosts（可能为空）
 * @returns {string[]} 去重后的小写 host 数组
 */
export function mergeAllowHosts(inherited) {
  const merged = new Set()
  const push = (value) => {
    if (typeof value !== 'string') return
    const host = value.trim().toLowerCase()
    if (host !== '') merged.add(host)
  }
  if (Array.isArray(inherited)) inherited.forEach(push)
  DOUBAO_HOSTS.forEach(push)
  return Array.from(merged)
}
