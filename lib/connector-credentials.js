/**
 * 连接器令牌的写入通道（`docs/connector-market.md` §7）。
 *
 * 为什么单独一层：MCP 条目里**只**写 `Bearer ${credential:REF}` 模板，真值放在宿主
 * 的 credentials 服务里。这样做换来的两件事，都不是「更干净」这种风格问题：
 *
 *   1. 令牌不进 `cordis.patch.yml`。那份文件会被用户、被备份工具、被 git 看见；
 *      一个写进去的 bearer token 就是一份泄漏面。
 *   2. 刷新令牌不需要改配置、不需要重启。`dsh-mcp-client` 在
 *      `credentials/reference-updated` 上重解析自己引用的 ref 并重连
 *      （`D:/tmp-asar/mcpc__connection.ts:278`），所以「换了个 token」对它来说
 *      和「配置没变」是同一件事。
 *
 * 命名规则与 `lib/provider/paths.js` 的 `credentialNameFor` 同族：
 * `BAZAAR_<PROVIDER>_<CONNECTOR>_TOKEN`，全大写、连字符转下划线。
 * ref 必须是 POSIX 环境变量名（`/^[A-Za-z_][A-Za-z0-9_]*$/`）——这是宿主契约，
 * 不是本插件挑的。
 */

import { CODES, fail, ok } from './provider/errors.js'

/** 宿主 credentials 服务的 ref 语法。写错一个字符，`resolve` 就永远拿不到值。 */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * 令牌长度上限。8000 出头是常见 OAuth access token 的天花板，
 * 再长基本是「把整个响应体塞进来了」这种 bug，而不是令牌。
 */
const MAX_TOKEN_BYTES = 8192

/**
 * 一眼假的值：空、序列化残渣、未替换的模板、带控制字符。
 *
 * 这些形状都来自真实事故：把 `[object Object]` 当 token 存进去，连通一次都不报错，
 * 只是每次 401；把 `${credential:...}` 原样存进去，等于自己引用自己。
 */
const GARBAGE_VALUES = new Set([
  '',
  'undefined',
  'null',
  'NaN',
  '[object Object]',
  '[object object]',
])
const TEMPLATE_LEFTOVER = /\$\{/

/**
 * 控制字符判定。
 *
 * 不用 `/[\u0000-\u001f...]/` 正则：那条规则（`no-control-regex`）禁止在字面量里
 * 出现控制字符范围，而这里恰恰要拦的就是它们——加抑制注解等于把「我在检查什么」
 * 和「我压制了哪条规则」搅在一起。按码点逐字判断既绕开规则，也更好读。
 * @param {string} value 待检查的值。
 * @returns {boolean}
 */
function hasControlChar(value) {
  for (const char of value) {
    const code = char.codePointAt(0)
    if (code < 0x20 || code === 0x7f) return true
    if (code >= 0x80 && code <= 0x9f) return true
  }
  return false
}

/**
 * 把 provider / connector 标识折成一个合法的 credential ref。
 *
 * 只保留 `[A-Za-z0-9_]`，连字符与其它标点一律换成下划线：连接器 id 里常见
 * `qq-mail`、`bazaar.connector` 这种写法，直接拼进 ref 就是非法字符。
 * @param {string} providerId provider 标识，如 `workbuddy`。
 * @param {string} connectorId 连接器标识，如 `qq-mail`。
 * @returns {string} 形如 `BAZAAR_WORKBUDDY_QQ_MAIL_TOKEN` 的 ref。
 */
export function connectorCredentialRef(providerId, connectorId) {
  const slug = (value) =>
    String(value ?? '')
      .replace(/[^A-Za-z0-9_]/g, '_')
      .toUpperCase()
  const provider = slug(providerId)
  const connector = slug(connectorId)
  if (provider === '' || connector === '') {
    throw new Error('connectorCredentialRef 需要非空的 providerId 与 connectorId')
  }
  return `BAZAAR_${provider}_${connector}_TOKEN`
}

/**
 * 令牌形状守卫。返回 `null` 表示可用，否则返回一句能贴给用户看的原因。
 *
 * 只在**写入前**调用：从宿主读回来的值已经过它自己那一关，再拦一次只会把
 * 「宿主里存着一个奇怪但合法的令牌」误判成错误。
 * @param {unknown} value 待写入的令牌。
 * @returns {string|null} 不合格的原因，或 `null`。
 */
export function tokenProblem(value) {
  if (typeof value !== 'string') return '令牌必须是字符串'
  if (GARBAGE_VALUES.has(value)) return '令牌是空值或序列化残渣，不是真实凭据'
  if (value.length > MAX_TOKEN_BYTES) return `令牌超过 ${MAX_TOKEN_BYTES} 字节，拒绝写入`
  if (hasControlChar(value)) return '令牌含控制字符，多半是复制时带进了换行或转义'
  if (TEMPLATE_LEFTOVER.test(value)) return '令牌里还留着 ${…} 模板占位符，没有真正替换'
  return null
}

/**
 * 把 `ctx.get('credentials')` 包成一个「取不到就是 undefined」的投影。
 *
 * 支持直接传服务实例，或传无参解析函数 `() => service`：宿主 `credentials`
 * 服务常晚于本插件 `apply()` 就绪，且热重载后旧实例会失效，按调用实时解析
 * 才不会把启动瞬间的 `undefined` 锁死成永久不可用。
 *
 * 这里刻意不抛：宿主没装 credentials 服务时，连接器功能应该降级，而不是让
 * 整个插件加载失败。调用方靠 `available` 判断走哪条路。
 * @param {unknown} serviceOrGetter 宿主服务实例或解析函数。
 * @returns {object} 窄接口。
 */
export function createCredentialChannel(serviceOrGetter) {
  function resolveService() {
    let service
    try {
      service = typeof serviceOrGetter === 'function' ? serviceOrGetter() : serviceOrGetter
    } catch {
      return undefined
    }
    if (
      service === undefined ||
      service === null ||
      typeof service.set !== 'function' ||
      typeof service.unset !== 'function'
    ) {
      return undefined
    }
    return service
  }

  /**
   * 写一个令牌。空值走 `unset`——宿主的 `set` 明确拒绝空串，把「清空」混进
   * `set` 会在清空时抛错，而不是清空。
   * @param {string} ref credential ref。
   * @param {string|null|undefined} value 令牌；`null`/`undefined`/空串表示删除。
   * @returns {Promise<{ok: boolean, removed?: boolean, code?: string, message?: string}>}
   */
  async function write(ref, value) {
    const service = resolveService()
    if (service === undefined) {
      return fail(CODES.CREDENTIALS_MISSING, '宿主没有提供 credentials 服务，无法保存连接器令牌', {
        ref,
      })
    }
    if (typeof ref !== 'string' || REF_PATTERN.test(ref) === false) {
      return fail(CODES.PARAM_INVALID, '凭据名不合法：' + String(ref), { ref })
    }
    const blank = value === undefined || value === null || value === ''
    if (blank === true) {
      try {
        await service.unset(ref)
        return ok({ ref, removed: true })
      } catch (error) {
        return fail(CODES.CREDENTIAL_INVALID, messageOf(error), { ref })
      }
    }
    const problem = tokenProblem(value)
    if (problem !== null) {
      return fail(CODES.CREDENTIAL_INVALID, problem, { ref })
    }
    try {
      await service.set(ref, value)
      return ok({ ref, removed: false })
    } catch (error) {
      return fail(CODES.CREDENTIAL_INVALID, messageOf(error), { ref })
    }
  }

  /**
   * 读一个令牌的**存在性**，不返回值。面板只需要知道「填过没有」。
   * @param {string} ref credential ref。
   * @returns {Promise<{configured: boolean, source: string, writable: boolean}>}
   */
  async function describe(ref) {
    const service = resolveService()
    if (service === undefined || typeof service.describe !== 'function') {
      return { configured: false, source: 'unavailable', writable: false }
    }
    if (typeof ref !== 'string' || REF_PATTERN.test(ref) === false) {
      return { configured: false, source: 'invalid-ref', writable: false }
    }
    try {
      const info = await service.describe(ref)
      return {
        configured: info?.configured === true,
        source: typeof info?.source === 'string' ? info.source : 'unknown',
        writable: info?.writable === true,
      }
    } catch {
      return { configured: false, source: 'error', writable: false }
    }
  }

  /**
   * 读明文令牌——**只**用于「把它写进 MCP 条目的模板前做一次存在性校验」这种场景，
   * 绝不出现在列表或详情响应里。
   * @param {string} ref credential ref。
   * @returns {Promise<string|undefined>}
   */
  async function read(ref) {
    const service = resolveService()
    if (service === undefined || typeof service.resolve !== 'function') return undefined
    if (typeof ref !== 'string' || REF_PATTERN.test(ref) === false) return undefined
    try {
      const resolved = await service.resolve(ref)
      const value = resolved?.value
      return typeof value === 'string' && value !== '' ? value : undefined
    } catch {
      return undefined
    }
  }

  return {
    get available() {
      return resolveService() !== undefined
    },
    write,
    describe,
    read,
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
