/**
 * provider 级连接器授权库的顶层常量与纯函数（从 connector-store.js 拆出的只读段）。
 *
 * 这里只放「不依赖工厂闭包」的表与构造：内置设备码客户端表、契约动作集引用、
 * 免鉴权模式集合、会话 TTL、落盘版本与空 store 构造。授权流程本体（OAuth /
 * 设备码 / 轮询）与全部依赖注入仍留在 `connector-store.js` 的
 * `createConnectorStore()` 工厂里；本文件不含任何 `options` 闭包。
 */

import { CONNECTOR_ACTIONS } from '../../provider/contract.js'

/**
 * 内置公开设备码客户端表（仅含公开 `client_id`，绝不含 `client_secret`）。
 * GitHub 授权服务器元数据未提供 DCR（`registration_endpoint: null`），但显式支持
 * RFC 8628 设备码流（`urn:ietf:params:oauth:grant-type:device_code`），因此无需回调 URI。
 * 宿主配置 `githubClientId` / `oauthClients` 可覆盖此处条目。
 */
export const DEFAULT_DEVICE_FLOW_CLIENTS = Object.freeze({
  'https://github.com/login/oauth': Object.freeze({
    clientId: 'Ov23liuua8dnqjsOi8jb',
    scope: 'repo read:org read:user user:email gist notifications',
  }),
})

/**
 * 动作集来自契约（`lib/provider/contract.js` 的 `CONNECTOR_ACTIONS`），本文件不再自带一份。
 *
 * 此前这里与 doubao 侧、工具层、帮助文本各写一遍，内容互不相同：工具层那张缺 `refresh`，
 * 于是 provider 支持的动作在工具面调不到；帮助文本里还留着已废弃的 `repair`/`unbind`。
 * WorkBuddy 侧实现全部十二个，所以直接引用全集；少实现的库在自己那侧列拒绝表。
 */
export const SUPPORTED_ACTIONS = CONNECTOR_ACTIONS

/**
 * 不需要任何凭据就能直连的鉴权模式。
 *
 * `server-side` 刻意**不在**这里：它到底靠什么鉴权没验证过
 * （`docs/connector-market.md` §8.4），按「未知」处理比按「免鉴权」放行安全——
 * 后者会把一条本该要令牌的连接挂上去，然后每次调用都 401。
 */
export const PASSLESS_AUTH = new Set(['none', ''])

/** 授权会话有效期：超时后 poll 明确判过期，不无限挂起。 */
export const SESSION_TTL_MS = 5 * 60 * 1000

/**
 * 落盘版本。
 *
 * 1 → 2 只加字段不删：v2 的每条记录多了 `serverName / url / transport / authMode /
 * credentialRef / lastReason`。读到 v1 文件时按 v2 形状归一（缺的字段留空），
 * 下一次写入才升级——迁移不需要单独一步，也不会因为读到旧文件而丢授权。
 */
export const STORE_VERSION = 2

export function emptyStore() {
  return { version: STORE_VERSION, configs: {}, sessions: {} }
}
