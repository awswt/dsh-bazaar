// 豆包登录动作：起一个带调试端口的 Edge，让用户在里面完成豆包/飞书登录，
// 然后把它拿到的全量 cookie 收进本 provider 自己的 vault。
//
// 为什么必须这么做：伙伴（专家）市场在 `aily.doubao.com`，那是飞书 aPaaS 的
// play API，要求 `user_token` + `LARK_SUITE_ACCESS_TOKEN` 两个 cookie。这两个
// cookie 只在「浏览器里真的走过一次飞书 OAuth」之后才存在——豆包桌面端的
// cookie 库里没有，任何纯 HTTP 手段都换不到（试过 6 个换 token 的接口，全部
// 只回 Set-Cookie `bd_sso_hi3jfd`）。
//
// 所以登录是一次真实的浏览器交互：用户扫码/授权，我们把结果收下来。
//
// 三条纪律：
//
// 1. **不依赖别的插件**。不读 dsh-connect-doubao、不读别的 provider 的 vault。
//    起自己的浏览器、用自己的临时 profile、写自己的 vault。
//
// 2. **用临时 profile，不用用户的日常 profile**。日常 profile 被正在运行的
//    豆包/Edge 独占（实测 `WinError 32`），而且不该把用户的浏览数据卷进来。
//
// 3. **拿到 cookie 立刻关浏览器**。临时 profile 目录也删掉——里面是明文
//    cookie 库，留着没有意义只有风险。

import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { CODES, fail } from '../../provider/errors.js'
import { sleep } from '../../util.js'
import { hasAilyCredentials } from './auth.js'

/** 登录页：伙伴市场。打开它就会拉起 aily iframe，未授权时自动跳飞书 OAuth。 */
const LOGIN_URL = 'https://www.doubao.com/chat/skills/market/buddies'

/**
 * 轮询间隔与总超时。
 *
 * 用户扫码授权通常 20–60 秒，这里给 3 分钟。**不能给 5 分钟**：登录动作是同步等在这条
 * HTTP 请求里的，而 Node HTTP server 的默认 `requestTimeout` 正好也是 300000ms——两个
 * 5 分钟相等意味着「用户刚好在最后几秒完成授权」时，宿主会先掐断连接，前端只能看到
 * 一句「请求没有发出去或没有回应」，而不是我们精心写好的「已读到 N 条 cookie 但缺飞书
 * 凭据」。留出两分钟余量，超时解释权就还在我们自己手里。
 */
const POLL_INTERVAL_MS = 1500
const DEFAULT_TIMEOUT_MS = 3 * 60 * 1000

/** 候选浏览器路径（本机只有 Edge 也够用，Chrome 存在时优先用它）。 */
const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

/** 找一个空闲端口给调试端点用。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** 定位一个可用的浏览器可执行文件。 */
async function findBrowser() {
  if (
    typeof process.env.DOUBAO_LOGIN_BROWSER === 'string' &&
    process.env.DOUBAO_LOGIN_BROWSER !== ''
  ) {
    return process.env.DOUBAO_LOGIN_BROWSER
  }
  for (const candidate of BROWSER_CANDIDATES) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      continue
    }
  }
  return ''
}

/** 等调试端点起来。 */
async function waitForEndpoint(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/version', {
        signal: AbortSignal.timeout(1500),
      })
      if (response.ok) return await response.json()
    } catch {
      // 还没起来，继续等。
    }
    await sleep(300)
  }
  return null
}

/**
 * 一个极简 CDP 客户端：只用到 `Network.getAllCookies` 和 `Page.navigate`。
 *
 * 不用第三方库——仓库的依赖只有 fflate/tar/yaml，为了一次登录加一个 CDP
 * 客户端不合适；Node 22 自带全局 WebSocket，够用。
 */
function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    // 走 globalThis：Node 22 把它挂在全局上，但 eslint 的默认 globals 里没有
    // 这个浏览器名字，直接写裸标识符会被判 no-undef。
    const socket = new globalThis.WebSocket(wsUrl)
    const pending = new Map()
    let nextId = 1
    let closed = false

    const timer = setTimeout(() => {
      if (!closed) {
        closed = true
        try {
          socket.close()
        } catch {
          // 关不掉也无所谓，超时已经算失败。
        }
        reject(new Error('连接调试端点超时'))
      }
    }, 10000)

    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve({
        send(method, params) {
          return new Promise((resolveSend, rejectSend) => {
            const id = nextId
            nextId += 1
            pending.set(id, { resolve: resolveSend, reject: rejectSend })
            try {
              socket.send(JSON.stringify({ id, method, params: params ?? {} }))
            } catch (error) {
              pending.delete(id)
              rejectSend(error)
            }
          })
        },
        close() {
          if (closed) return
          closed = true
          try {
            socket.close()
          } catch {
            // 忽略关闭异常。
          }
        },
      })
    })

    socket.addEventListener('message', (event) => {
      let frame
      try {
        frame = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (frame === null || typeof frame !== 'object') return
      const entry = pending.get(frame.id)
      if (entry === undefined) return
      pending.delete(frame.id)
      if (frame.error !== undefined)
        entry.reject(new Error(String(frame.error?.message ?? 'CDP 错误')))
      else entry.resolve(frame.result)
    })

    socket.addEventListener('error', () => {
      clearTimeout(timer)
      if (!closed) {
        closed = true
        reject(new Error('连不上浏览器调试端点'))
      }
    })

    socket.addEventListener('close', () => {
      clearTimeout(timer)
      closed = true
      for (const entry of pending.values()) entry.reject(new Error('调试连接已断开'))
      pending.clear()
    })
  })
}

/** 从 CDP 的 cookie 形状转成我们内部的 cookie 形状。 */
function toInternalCookie(cookie) {
  return {
    host: String(cookie?.domain ?? ''),
    name: String(cookie?.name ?? ''),
    value: String(cookie?.value ?? ''),
    path: String(cookie?.path ?? '/'),
    // CDP 给的是秒；0 或 -1 表示会话 cookie。
    expiresAt: Number(cookie?.expires) > 0 ? Math.round(Number(cookie.expires) * 1000) : 0,
    httpOnly: cookie?.httpOnly === true,
    secure: cookie?.secure === true,
  }
}

/** 只要豆包/飞书相关域的 cookie，别把浏览器里所有站点的凭据收进来。 */
function isRelevantHost(host) {
  const lowered = host.toLowerCase()
  return (
    lowered.endsWith('doubao.com') ||
    lowered.endsWith('feishu.cn') ||
    lowered.endsWith('bytedance.com') ||
    lowered.endsWith('snssdk.com')
  )
}

/**
 * 执行一次登录：起浏览器 → 等用户授权 → 收 cookie → 关浏览器 → 清临时 profile。
 *
 * @param {{
 *   onProgress?: (stage: string, detail?: object) => void,
 *   timeoutMs?: number,
 *   browserPath?: string,
 *   logger?: {warn?: Function},
 * }} [options]
 * @returns {Promise<{ok: true, cookies: object[], accountHint: string} | {ok: false, code: string, message: string}>}
 */
export async function performDoubaoLogin(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(15000, options.timeoutMs)
    : DEFAULT_TIMEOUT_MS
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  const logger = options.logger ?? {}

  const browserPath =
    typeof options.browserPath === 'string' && options.browserPath !== ''
      ? options.browserPath
      : await findBrowser()
  if (browserPath === '') {
    return fail(
      CODES.PARAM_INVALID,
      '本机找不到可用的 Chrome/Edge，无法打开登录页。可用 DOUBAO_LOGIN_BROWSER 指定浏览器路径。',
      { candidates: BROWSER_CANDIDATES },
    )
  }

  const port = await freePort()
  const profileDir = path.join(
    os.tmpdir(),
    'doubao-login-' + process.pid + '-' + Date.now().toString(36),
  )

  let child
  let cdp
  try {
    onProgress('launching', { browserPath, port })
    child = spawn(
      browserPath,
      [
        '--remote-debugging-port=' + port,
        '--user-data-dir=' + profileDir,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate',
        LOGIN_URL,
      ],
      { detached: false, stdio: 'ignore', windowsHide: false },
    )

    const version = await waitForEndpoint(port, 20000)
    if (version === null) {
      return fail(CODES.MARKET_UNAVAILABLE, '浏览器调试端点没有起来，无法读取登录结果', { port })
    }
    onProgress('waiting-authorization', { browser: version.Browser ?? '' })

    // 找一个 page target 连上去。`/json/list` 里挑 type=page 的第一个。
    const listResponse = await fetch('http://127.0.0.1:' + port + '/json/list', {
      signal: AbortSignal.timeout(3000),
    })
    const targets = listResponse.ok ? await listResponse.json() : []
    const page = Array.isArray(targets)
      ? targets.find(
          (item) => item?.type === 'page' && typeof item?.webSocketDebuggerUrl === 'string',
        )
      : undefined
    if (page === undefined) {
      return fail(CODES.MARKET_UNAVAILABLE, '浏览器里没有可用的页面，无法读取登录结果', { port })
    }

    cdp = await connectCdp(page.webSocketDebuggerUrl)
    await cdp.send('Network.enable', {})
    await cdp.send('Page.enable', {})

    const deadline = Date.now() + timeoutMs
    let best = []
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS)
      let result
      try {
        result = await cdp.send('Network.getAllCookies', {})
      } catch (error) {
        logger.warn?.('[doubao] 读 cookie 失败：' + String(error?.message ?? error))
        continue
      }
      const raw = Array.isArray(result?.cookies) ? result.cookies : []
      const cookies = raw.map(toInternalCookie).filter((cookie) => isRelevantHost(cookie.host))
      if (cookies.length > best.length) {
        best = cookies
        onProgress('collecting', {
          cookieCount: cookies.length,
          hasAily: hasAilyCredentials(cookies),
        })
      }
      if (hasAilyCredentials(cookies)) {
        onProgress('authorized', { cookieCount: cookies.length })
        return { ok: true, cookies, accountHint: 'browser-login' }
      }
    }

    if (best.length > 0) {
      return fail(
        CODES.MARKET_AUTH_REQUIRED,
        '登录超时：读到了 ' +
          best.length +
          ' 条豆包 cookie，但没有拿到伙伴市场需要的飞书授权凭据。请在打开的浏览器里完成「飞书/豆包」授权后重试。',
        { cookieCount: best.length, hasAily: false },
      )
    }
    return fail(
      CODES.MARKET_AUTH_REQUIRED,
      '登录超时：没有读到任何豆包 cookie，请确认已在浏览器里完成登录。',
      {},
    )
  } finally {
    // 顺序很重要：先断开调试连接，再关浏览器，最后删临时 profile。
    try {
      cdp?.close()
    } catch {
      // 忽略。
    }
    try {
      child?.kill()
    } catch {
      // 忽略。
    }
    // 给浏览器一点时间释放 profile 目录里的文件句柄，否则 rm 会 EBUSY。
    await sleep(600)
    try {
      await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (error) {
      logger.warn?.('[doubao] 临时 profile 没删干净：' + String(error?.message ?? error))
    }
  }
}
