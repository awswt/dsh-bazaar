/**
 * 百度网盘的本机 OAuth（豆包连接器落到 DSH 的唯一一条真实路径）。
 *
 * 为什么需要它：豆包连接器的 OAuth 回调固定在 `api.doubao-dev.com`，授权码与
 * token 都由豆包服务端收走。豆包的 `get_detail` 只下发 `mcp_config.endpoint`，
 * 不下发任何凭据；直接 `Authorization: Bearer` 空挂载会得到 `tools=0`。
 *
 * 百度网盘官方 MCP 文档给个人体验提供了一枚公开的 OAuth 应用，并明确要求
 * `response_type=token` + `redirect_uri=oob`：授权完成后百度跳到 OOB 结果页，用户
 * 从地址栏复制 `access_token`。**不能用 loopback**——该应用没有登记
 * `127.0.0.1`，实测会直接报 `redirect_uri_mismatch`。
 *
 * 因此这里不再假装能在本机收回调，而是：
 * 1. 生成官方 OOB 授权链接；
 * 2. 接受用户粘贴的「完整回调 URL」或裸 token，提取 `access_token`；
 * 3. token 由连接器写入宿主凭据库，再以 `Authorization: Bearer` 挂载 SSE。
 *
 * 这条路径与百度官方 README 一致；provider 侧（豆包）的 `auth_status` 只说明
 * 豆包云端授权过，不能替代本机凭据。
 */

const BAIDU_CLIENT_ID = 'QHOuRXiepJBMjtk0esLhrPoNlQyYd0mF'
const AUTHORIZE_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/authorize'
const SCOPE = 'basic,netdisk'

/**
 * 只有百度网盘 MCP 的端点才走这条 OAuth。
 *
 * 不按 host 硬编码成「所有 baidu.com」：`mcp-pan.baidu.com` 是百度网盘 MCP 的
 * 专用入口，别的百度连接器（例如百度优选）有各自的鉴权方式，不能误用这枚
 * 网盘 scope 的 token。
 */
export function isBaiduNetdiskEndpoint(rawUrl: unknown): boolean {
  const value = String(rawUrl ?? '')
  if (value === '') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname.toLowerCase() === 'mcp-pan.baidu.com'
  } catch {
    return false
  }
}

/** 百度官方 README 的「个人用户（限时体验）」授权链接。 */
export function buildBaiduAuthorizeUrl(): string {
  const authorize = new URL(AUTHORIZE_ENDPOINT)
  authorize.searchParams.set('response_type', 'token')
  authorize.searchParams.set('client_id', BAIDU_CLIENT_ID)
  authorize.searchParams.set('redirect_uri', 'oob')
  authorize.searchParams.set('scope', SCOPE)
  authorize.searchParams.set('display', 'page')
  return authorize.toString()
}

/**
 * 从用户粘贴的内容里取 access_token。
 *
 * 百度 OOB 结果页把 token 放在跳转 URL 的 fragment（`#access_token=...`）里；
 * 用户可能复制整条 URL，也可能只复制 token 本身。两种都接受，但拒绝空白、
 * 控制字符和超长内容，避免把整段 HTML 当令牌写进凭据库。
 */
export function parseBaiduAccessToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (value === '' || value.length > 8192) return null
  if (/[\u0000-\u001f\u007f]/.test(value)) return null

  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      const hash = new URLSearchParams(url.hash.replace(/^#/, ''))
      const query = new URLSearchParams(url.search)
      const token = hash.get('access_token') ?? query.get('access_token') ?? ''
      return validToken(token)
    } catch {
      return null
    }
  }
  return validToken(value)
}

function validToken(value: string): string | null {
  const token = value.trim()
  if (token === '' || token.length > 4096) return null
  if (/\s/.test(token)) return null
  return token
}
