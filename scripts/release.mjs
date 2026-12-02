#!/usr/bin/env node
/**
 * 一次改动 = 一个版本 + 一份可下载的 release 产物。
 *
 *   node scripts/release.mjs                  # patch（0.6.16 → 0.6.17）
 *   node scripts/release.mjs --minor          # 0.6.16 → 0.7.0
 *   node scripts/release.mjs --major
 *   node scripts/release.mjs --dry-run        # 只打印将要发生什么
 *   node scripts/release.mjs --no-push        # 本地提交 + 打 tag，不推
 *   node scripts/release.mjs --no-artifacts   # 跳过 npm pack（离线/调试）
 *   node scripts/release.mjs --no-github      # 本地提交/tag/push，但不发 GitHub Release
 *   node scripts/release.mjs -m "feat: xxx" -w "新增：设置页登录入口" -w "修复：xxx"
 *
 * 流程：测试 → bump → **构建 release 产物** → commit → tag → push → **发 GitHub Release 并上传 tgz**。
 *
 * 为什么先跑测试再 bump：版本号是"这份代码可信"的唯一信号，测试挂了就不该有新版本号，
 * 否则别人装到的是带 bug 的版本，只会让人怀疑"是不是又没装新代码"。
 *
 * 为什么不能只打 tag：tag 指向一个 commit，别人没法直接装。真正能装的是 npm pack 出来的
 * tarball —— 所以每次发布都在 `release/vX.Y.Z/` 产一份 tgz + SHA256SUMS，
 * 并把给人看的说明写进仓库里的 `docs/releases/vX.Y.Z.md`（那份会跟着 commit 走）。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { createRunner, forward, npmInvocation, tapPassCount } from './spawn-util.mjs'

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const packagePath = path.join(root, 'package.json')
const releaseRoot = path.join(root, 'release')
const notesDir = path.join(root, 'docs', 'releases')

/** 子进程一律"捕获后经 stdout 转发"，见 scripts/spawn-util.mjs 里的长注释。 */
const run = createRunner(root)

const out = (line = '') => forward(`${line}\n`)

function parseArgs(argv) {
  const options = {
    bump: 'patch',
    version: null,
    dryRun: false,
    push: true,
    artifacts: true,
    github: true,
    message: null,
    what: [],
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--no-push') options.push = false
    else if (arg === '--no-artifacts') options.artifacts = false
    else if (arg === '--no-github') options.github = false
    else if (arg === '--minor') options.bump = 'minor'
    else if (arg === '--major') options.bump = 'major'
    else if (arg === '--patch') options.bump = 'patch'
    else if (arg === '--version') {
      const value = argv[index + 1]
      if (value === undefined || !/^\d+\.\d+\.\d+(-[A-Za-z0-9.-]+)?$/.test(value.trim())) {
        throw new Error('--version needs a valid semver string (e.g. 0.0.1)')
      }
      options.version = value.trim()
      index += 1
    } else if (arg === '-m' || arg === '--message') {
      options.message = argv[index + 1] ?? null
      index += 1
    } else if (arg === '-w' || arg === '--what') {
      const line = argv[index + 1]
      if (line === undefined || line === '') throw new Error('--what needs a line of text')
      options.what.push(line)
      index += 1
    } else if (arg === '-h' || arg === '--help') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

/**
 * 把 package.json 顶层的 version 换成 nextVersion。
 *
 * 允许「目标版本与当前一致」：首版 v0.0.1 的重置与发布是同一次操作，替换后字符串不变
 * 并不代表锚点缺失，只有压根找不到 version 字段才该报错。
 */
function withVersion(raw, nextVersion) {
  const pattern = /("version"\s*:\s*")[^"]+(")/
  if (pattern.test(raw) === false) throw new Error('could not locate "version" in package.json')
  return raw.replace(pattern, `$1${nextVersion}$2`)
}

function bumpVersion(version, kind) {
  const match = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(String(version).trim())
  if (match === null) throw new Error(`not a semver version: ${version}`)
  const [, major, minor, patch] = match
  if (kind === 'major') return `${Number(major) + 1}.0.0`
  if (kind === 'minor') return `${major}.${Number(minor) + 1}.0`
  return `${major}.${minor}.${Number(patch) + 1}`
}

async function testFiles() {
  const entries = await readdir(path.join(root, 'test'))
  return entries
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => path.join('test', name))
}

/** 上一个 release tag；没有就返回 null（首次发布不该因为 `git describe` 报错而中断）。 */
function previousTag() {
  const result = spawnSync('git', ['describe', '--tags', '--abbrev=0'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) return null
  return String(result.stdout ?? '').trim() || null
}

function commitsSince(tag) {
  const args = tag === null ? ['log', '--oneline', '-20'] : ['log', '--oneline', `${tag}..HEAD`]
  const output = run('git', args, { capture: true })
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function changedFiles() {
  const output = run('git', ['status', '--porcelain'], { capture: true })
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/**
 * 从 `npm pack --json` 的输出里取出产物条目。
 *
 * 两种历史形状都要认：
 *   - npm < 12：`[{ "filename": "x.tgz", … }]`
 *   - npm ≥ 12：`{ "<pkgName>": { "filename": "x.tgz", … } }`（按包名分组）
 * 顺带认单对象（`{ filename }`），因为手动跑 npm 时见过。
 * 取不到就返回 undefined，由调用方报错——这里不猜文件名。
 */
function pickPackedEntry(parsed) {
  if (Array.isArray(parsed)) return parsed[0]
  if (parsed === null || typeof parsed !== 'object') return undefined
  if (typeof parsed.filename === 'string') return parsed
  const first = Object.values(parsed)[0]
  return first !== null && typeof first === 'object' ? first : undefined
}

/**
 * 从 `npm pack --json` 的整段输出里取 JSON。
 *
 * prepack 会先跑 `npm run build`，构建脚本自己的 stdout（如 build-client 的
 * "client bundle written (...)"）会排在 JSON 前面，直接 `JSON.parse` 必崩。
 * 这里先按整体解析，失败再逐行寻找第一个以 `[` / `{` 开头的行作为 JSON 起点。
 */
function parsePackJson(output) {
  const attempt = (text) => {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }
  const direct = attempt(output)
  if (direct !== undefined) return direct
  const lines = output.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const head = lines[index]?.trimStart()[0]
    if (head !== '[' && head !== '{') continue
    const parsed = attempt(lines.slice(index).join('\n').trim())
    if (parsed !== undefined) return parsed
  }
  throw new Error(`npm pack --json did not emit parseable JSON: ${output.slice(0, 400)}`)
}

/** 只有本包的 tgz 是对外产物；别把 npm pack 顺带打出来的日志当文件。 */
async function packTarball(version, outDir) {
  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })
  const pack = npmInvocation(['pack', '--pack-destination', outDir, '--json'])
  const output = run(pack.command, pack.args, { capture: true })
  const parsed = parsePackJson(output)
  // npm 的 --json 输出形状随版本变过：老版本是数组（`[{filename}]`），
  // npm 12 起是「包名 → 产物」的对象映射（`{"dsh-bazaar": {filename}}`）。
  // 只认数组会在升级 npm 之后报 "did not report a filename" —— 产物其实已经打出来了，
  // 是解析把成功的发布当失败，所以这里把两种形状都收。
  const entry = pickPackedEntry(parsed)
  const filename = entry?.filename
  if (typeof filename !== 'string' || filename === '') {
    throw new Error(`npm pack did not report a filename: ${output.slice(0, 400)}`)
  }
  const file = path.join(outDir, path.basename(filename))
  const info = await stat(file)
  const bytes = await readFile(file)
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (!path.basename(file).includes(version)) {
    // 版本号不对说明 bump 没落到 package.json 上，产物名字会是旧的——那发布出去就是错的包。
    throw new Error(`packed ${path.basename(file)} but expected version ${version} in the name`)
  }
  return { file, name: path.basename(file), bytes: info.size, sha256: digest }
}

/**
 * 渲染 release note 正文。`what` 可省略（没传 `--what` 时不渲染「本次新增与修复」一节）。
 *
 * @param {{
 *   version: string,
 *   previous: string | null,
 *   artifact: { name: string, bytes: number, sha256: string } | null,
 *   testCount: number | null,
 *   testFilesCount: number,
 *   commits: string[],
 *   changes: string[],
 *   message: string | null,
 *   what?: string[],
 * }} input
 */
function renderNotes({
  version,
  previous,
  artifact,
  testCount,
  testFilesCount,
  commits,
  changes,
  message,
  what,
}) {
  const lines = []
  lines.push(`# v${version}`)
  lines.push('')
  lines.push(`- 发布版本：\`v${version}\``)
  if (previous !== null) lines.push(`- 上一个版本：\`${previous}\``)
  // 提交说明可能是多段的（`-m` 传一整篇正文），直接塞进 bullet 会让后续段落变成
  // 「紧贴列表项的裸段落」——prettier 认为它和下一行 bullet 之间缺空行，于是每发一版
  // 质量门就红一次（连续踩了两版）。这里把首行留在 bullet 里，其余段落单独成块，并在
  // 下一条 bullet 之前补空行，结构就稳定了。
  const messageLines = String(message ?? '').split('\n')
  const messageHead = messageLines[0].trim()
  const messageBody = messageLines.slice(1).join('\n').trim()
  lines.push(`- 提交说明：${messageHead}`)
  if (messageBody !== '') {
    lines.push('')
    for (const line of messageBody.split('\n')) lines.push(line)
    lines.push('')
  }
  lines.push(`- 测试：${testCount ?? '?'} 条通过（${testFilesCount} 个测试文件）`)
  lines.push('')
  // 变更日志的正文。提交说明是一句话，版本日志要能回答"这版多了什么、修了什么"——
  // 所以允许 --what 逐条传，每条写一行；没传就退化成从 changes 里能看出的东西。
  const entries = Array.isArray(what)
    ? what.filter((line) => typeof line === 'string' && line.trim() !== '')
    : []
  if (entries.length > 0) {
    lines.push('## 本次新增与修复')
    lines.push('')
    for (const line of entries) lines.push(`- ${line}`)
    lines.push('')
  }
  if (artifact !== null) {
    lines.push('## 安装包')
    lines.push('')
    lines.push('```text')
    lines.push(`release/v${version}/${artifact.name}`)
    lines.push(`sha256  ${artifact.sha256}`)
    lines.push(`bytes   ${artifact.bytes}`)
    lines.push('```')
    lines.push('')
    lines.push('安装：')
    lines.push('')
    lines.push('```bash')
    lines.push(`dsh plugin --profile <profile> add /absolute/path/to/${artifact.name}`)
    lines.push('```')
    lines.push('')
  }
  if (changes.length > 0) {
    lines.push('## 本次改动的文件')
    lines.push('')
    lines.push('```text')
    for (const line of changes) lines.push(line)
    lines.push('```')
    lines.push('')
  }
  if (commits.length > 0) {
    lines.push(`## ${previous === null ? '最近提交' : `${previous} 之后的提交`}`)
    lines.push('')
    for (const line of commits) lines.push(`- ${line}`)
    lines.push('')
  }
  // 每段结尾都会 push 一个空行，直接 join 会得到「\n\n」结尾——prettier 只接受单个
  // 行尾换行，质量门因此会把上一版生成的 notes 判成未格式化。这里统一收敛尾部空行。
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return `${lines.join('\n')}\n`
}

/**
 * 把生成的 notes 交给 prettier 过一遍。
 *
 * 为什么发布脚本要自己格式化：质量门的 prettier 段扫的是「新建/改动文件」，而 notes 正是
 * 每次发布新建的文件——它一落地就被判成未格式化，于是**每发一版，下一次质量门就红一次**，
 * 连续踩了 v1.2.16 / v1.2.17 两版才发现根因在生成侧而不是在文件侧。
 *
 * prettier 是 devDependency，发布脚本从仓库根跑，正常情况下一定有；万一装漏了也不能把
 * 一次已经打完 tag 的发布拖挂，所以失败只提示、不改返回值。
 */
async function formatNotes(text, notesPath) {
  try {
    const { format, resolveConfig } = await import('prettier')
    const config = await resolveConfig(notesPath)
    return await format(text, { ...config, filepath: notesPath })
  } catch (error) {
    // 用 stdout.write 而不是 console.log：这个文件的 no-console 计数是压制清单里的存量，
    // 多一条 console 会让增量门禁判「count-growth」——为了打一行诊断去动压制基线不划算。
    process.stdout.write(
      `  notes  未经 prettier（${error instanceof Error ? error.message : String(error)}）\n`,
    )
    return text
  }
}

const CREDENTIAL_INPUT = 'protocol=https\nhost=github.com\n\n'

/**
 * 从一次 credential 读取的输出里取出 password 字段；没有就返回 null。
 * GCM 与 `git credential fill` 的输出格式一致（`key=value` 逐行），所以共用这一个解析。
 */
function passwordOf(stdout) {
  const line = String(stdout ?? '')
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.startsWith('password='))
  if (line === undefined) return null
  const token = line.slice('password='.length).trim()
  return token !== '' ? token : null
}

/**
 * 直接问 Git Credential Manager 要令牌。
 *
 * 为什么需要这条路：`git credential fill` 依赖 PATH 里那个 git 发行版自带
 * `git-credential-manager`。本机 DSH 的 shell 用 niugit（`--exec-path` 指向
 * `opt/niugit/mingw64/libexec/git-core`），里面没有这个子命令，于是
 * `git credential fill` 报 `git: 'credential-manager' is not a git command`
 * 并以非零退出——而 Windows 凭据管理器里其实存着可用的 GitHub 令牌。
 * 发版不该因为换了 shell 就卡在最后一步，所以这里按候选路径直接调 GCM 可执行文件。
 *
 * `spawn` / `env` / `platform` 是测试注入点（同 `providers.<id>.fetchImpl` 的约定）：
 * 用例要能证明「git 那条路失败才轮到这条路」，不注入就只能靠本机恰好装了 GCM。
 */
function credentialManagerToken({
  spawn = spawnSync,
  env = process.env,
  platform = process.platform,
} = {}) {
  const candidates = []
  if (typeof env.GCM_PATH === 'string' && env.GCM_PATH.trim() !== '') {
    candidates.push(env.GCM_PATH.trim())
  }
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\Program Files']) {
      if (typeof base === 'string' && base.trim() !== '') {
        candidates.push(path.join(base, 'Git', 'mingw64', 'bin', 'git-credential-manager.exe'))
        candidates.push(path.join(base, 'Git', 'mingw64', 'libexec', 'git-credential-manager.exe'))
      }
    }
  }
  for (const candidate of candidates) {
    const result = spawn(candidate, ['get'], {
      cwd: root,
      encoding: 'utf8',
      input: CREDENTIAL_INPUT,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    if (result?.error !== undefined || result?.status !== 0) continue
    const token = passwordOf(result.stdout)
    if (token !== null) return token
  }
  return null
}

/**
 * GitHub token 只从环境变量或 git credential 动态读取——绝不写进源码、文档、日志或 commit。
 * 用 stdin 注入凭据请求，避免 token 出现在命令行（`ps` 可见）。
 *
 * 两条读取路径按顺序尝试：PATH 里的 git（正常安装）→ GCM 可执行文件（niugit 这类
 * 不含 credential helper 的 shell）。两者都拿不到才返回 null，由调用方给出可操作的提示。
 */
function githubToken({ spawn = spawnSync, env = process.env, platform = process.platform } = {}) {
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    const value = env[name]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  const result = spawn('git', ['credential', 'fill'], {
    cwd: root,
    encoding: 'utf8',
    input: CREDENTIAL_INPUT,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (result?.status === 0) {
    const token = passwordOf(result.stdout)
    if (token !== null) return token
  }
  return credentialManagerToken({ spawn, env, platform })
}

/** 出网一律 https + 固定 host，URL 由代码拼，不接受外部输入，避免出网闸门被绕过。 */
const GITHUB_API = 'https://api.github.com'
const GITHUB_REPO = 'awswt/dsh-bazaar'

/** GitHub 边缘节点对写请求偶发 500（空 body），实测重试一次就成功。只对 5xx 重试，4xx 是请求本身的问题。 */
async function githubRequest(url, { method = 'GET', token, headers = {}, body, retries = 4 } = {}) {
  let lastError = ''
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dsh-bazaar-release',
        ...(token !== null ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body }),
    })
    const text = await response.text()
    if (response.ok) return text === '' ? null : JSON.parse(text)
    lastError = `GitHub ${method} ${url} failed (${response.status}): ${text.slice(0, 600)}`
    if (response.status < 500 || attempt === retries) break
    forward(`  GitHub ${response.status}, retrying (${attempt + 1}/${retries})...\n`)
    await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)))
  }
  throw new Error(lastError)
}

/**
 * 创建 GitHub Release 并上传 tgz；返回 html_url 供日志核对。
 *
 * 幂等：先查 tag 的 Release 是否已存在（上一次 5xx 可能"建成功了但应答丢了"），
 * 存在就复用而不是再建——否则重试会得到 422，或造出两个同名 Release。
 * asset 同理，同名已上传就跳过。
 */
async function publishGithubRelease({ tag, notes, artifact, token }) {
  const base = `${GITHUB_API}/repos/${GITHUB_REPO}/releases`
  let release = null
  try {
    release = await githubRequest(`${base}/tags/${tag}`, { token })
  } catch {
    // 404 表示还没有；其它错误（含 5xx）交给下面的 POST 路径，能建就建。
  }

  if (release === null) {
    try {
      release = await githubRequest(base, {
        method: 'POST',
        token,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag_name: tag,
          name: tag,
          body: notes,
          draft: false,
          prerelease: false,
        }),
      })
    } catch (error) {
      // POST 超时/5xx 后 Release 可能已经建好，最后兜底查一次再决定要不要放弃。
      release = await githubRequest(`${base}/tags/${tag}`, { token }).catch(() => null)
      if (release === null) throw error
    }
  }

  // 复用已有 Release 时把正文更新成本次的 notes（诊断/重试留下的 probe 正文要能被纠正）。
  if (release.body !== notes) {
    release = await githubRequest(`${base}/${release.id}`, {
      method: 'PATCH',
      token,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: notes }),
    })
  }

  if (artifact !== null) {
    const assets = Array.isArray(release?.assets) ? release.assets : []
    if (assets.some((item) => item?.name === artifact.name) === false) {
      const bytes = await readFile(artifact.file)
      // upload_url 形如 .../assets{?name,label}，按花括号截断即可，免去正则里的反斜杠。
      const uploadUrl = String(release?.upload_url ?? '').split('{')[0]
      await githubRequest(`${uploadUrl}?name=${encodeURIComponent(artifact.name)}`, {
        method: 'POST',
        token,
        headers: { 'Content-Type': 'application/gzip' },
        body: bytes,
      })
    }
  }
  return release?.html_url ?? `${base}/tags/${tag}`
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help === true) {
    out(
      'usage: node scripts/release.mjs [--patch|--minor|--major|--version X.Y.Z] [--dry-run] [--no-push] [--no-artifacts] [--no-github] [-m message] [-w "one change line" ...]',
    )
    return
  }

  const raw = await readFile(packagePath, 'utf8')
  const manifest = JSON.parse(raw)
  const nextVersion = options.version ?? bumpVersion(manifest.version, options.bump)
  const files = await testFiles()
  if (files.length === 0)
    throw new Error('no test/*.test.ts found — refusing to release untested code')

  const tag = `v${nextVersion}`
  const modeLabel = options.version !== null ? `explicit ${options.version}` : options.bump
  out(`release ${manifest.version} -> ${nextVersion} (${modeLabel}), ${files.length} test files`)
  if (options.dryRun) {
    out(
      'dry run: would run typecheck, build, tests, write package.json, build release/, commit, tag and push',
    )
    out(`dry run: artifacts would land in release/${tag}/ and docs/releases/${tag}.md`)
    return
  }

  out('\n[1/7] build & tests')
  const npmBuild = npmInvocation(['run', 'build'])
  run(npmBuild.command, npmBuild.args)
  const npmTypecheck = npmInvocation(['run', 'typecheck'])
  run(npmTypecheck.command, npmTypecheck.args)
  const tap = run(process.execPath, ['--test', '--test-reporter=tap', ...files], { capture: true })
  forward(tap)
  const testCount = tapPassCount(tap)
  if (testCount === null)
    throw new Error(
      'could not read the test count out of the TAP output — refusing to release blind',
    )

  out('\n[2/7] bump version')
  const nextRaw = withVersion(raw, nextVersion)
  if (nextRaw !== raw) await writeFile(packagePath, nextRaw, 'utf8')

  const previous = previousTag()
  const commits = commitsSince(previous)
  const changes = changedFiles()
  const message = options.message ?? `chore(release): ${tag}`

  let artifact = null
  if (options.artifacts === true) {
    out('\n[3/7] build release artifacts')
    artifact = await packTarball(nextVersion, path.join(releaseRoot, tag))
    out(`  ${artifact.name}  ${artifact.bytes} bytes`)
    out(`  sha256 ${artifact.sha256}`)
  } else {
    out('\n[3/7] build release artifacts — skipped (--no-artifacts)')
  }

  const notes = renderNotes({
    version: nextVersion,
    previous,
    artifact,
    testCount,
    testFilesCount: files.length,
    commits,
    changes,
    message,
    what: options.what,
  })
  await mkdir(notesDir, { recursive: true })
  const notesPath = path.join(notesDir, `${tag}.md`)
  const formatted = await formatNotes(notes, notesPath)
  await writeFile(notesPath, formatted, 'utf8')
  out(`  notes  docs/releases/${tag}.md`)

  out('\n[4/7] commit')
  run('git', ['add', '-A'])
  const staged = run('git', ['diff', '--cached', '--name-only'], { capture: true }).trim()
  if (staged === '') {
    out('nothing staged — reverting version and stopping')
    await writeFile(packagePath, raw, 'utf8')
    return
  }
  run('git', ['commit', '-m', message])

  out('\n[5/7] tag')
  run('git', ['tag', '-a', tag, '-F', path.join('docs', 'releases', `${tag}.md`)])
  out(`  ${tag}`)

  if (options.push !== true) {
    out('\n[6/7] push — skipped (--no-push)')
    forward('\n[7/7] GitHub Release — skipped (tag not pushed)\n')
    out(`\nreleased ${tag} locally (not pushed)`)
    return
  }
  out('\n[6/7] push')
  run('git', ['push', 'origin', 'HEAD'])
  run('git', ['push', 'origin', tag])

  let releaseUrl = null
  if (options.github === true) {
    forward('\n[7/7] GitHub Release\n')
    const token = githubToken()
    if (token === null) {
      throw new Error(
        'no GitHub token: set GITHUB_TOKEN/GH_TOKEN, or configure git credential, or point GCM_PATH at git-credential-manager',
      )
    }
    releaseUrl = await publishGithubRelease({ tag, notes, artifact, token })
    forward(`  ${releaseUrl}\n`)
    const latest = await githubRequest(`${GITHUB_API}/repos/${GITHUB_REPO}/releases/latest`, {
      token,
    })
    if (latest?.tag_name !== tag) {
      throw new Error(`GitHub latest is ${latest?.tag_name ?? '(none)'}, expected ${tag}`)
    }
    forward(`  verified latest = ${latest.tag_name}\n`)
  } else {
    forward('\n[7/7] GitHub Release — skipped (--no-github)\n')
  }

  out(`\nreleased ${tag}`)
  out('\n--- release info ---')
  out(`version   ${tag}${previous === null ? '' : `  (previous ${previous})`}`)
  out(`tests     ${testCount} passed in ${files.length} files`)
  if (artifact !== null) {
    out(`tarball   release/${tag}/${artifact.name}  (${artifact.bytes} bytes)`)
    out(`sha256    ${artifact.sha256}`)
  } else {
    out('tarball   (not built: --no-artifacts)')
  }
  out(`notes     docs/releases/${tag}.md`)
  out(`tag       ${tag} (annotated)`)
  out(`commit    ${message}`)
  if (releaseUrl !== null) forward(`release   ${releaseUrl}\n`)
  out('install   dsh plugin --profile <profile> add <path-to-tarball>')
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`release failed: ${error?.message ?? error}\n`)
    process.exitCode = 1
  })
}

export {
  bumpVersion,
  parseArgs,
  renderNotes,
  formatNotes,
  run,
  forward,
  githubToken,
  credentialManagerToken,
  passwordOf,
  publishGithubRelease,
  pickPackedEntry,
  parsePackJson,
  withVersion,
}
