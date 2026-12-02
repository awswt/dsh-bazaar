/**
 * `scripts/release.mjs` 的回归测试。
 *
 * 背景（真踩过的坑）：Windows 上 git 把 `warning: … LF will be replaced by CRLF` 与
 * `Everything up-to-date` 写到 **stderr**，脚本用 `stdio: 'inherit'` 透传后，
 * 外层 PowerShell 把这些 stderr 记成 NativeCommandError，于是
 * `node scripts/release.mjs` 退出码变成 1——三次"发布成功却报 exit 1"。
 * 这里直接对退出码与两路输出下断言，而不是靠人眼判断"看着像成功"。
 */
import assert from 'node:assert/strict'
import { execFile, type spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  bumpVersion,
  parseArgs,
  renderNotes,
  formatNotes,
  run,
  githubToken,
  credentialManagerToken,
  passwordOf,
  pickPackedEntry,
  parsePackJson,
  withVersion,
} from '../scripts/release.mjs'
import { tapPassCount } from '../scripts/spawn-util.mjs'

const execFileAsync = promisify(execFile)
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const scriptPath = path.join(root, 'scripts', 'release.mjs')

test("run() forwards a child's stdout but never its stderr", async () => {
  // 真回归：用一个子进程写 stderr 模拟 git 的 CRLF 警告，走**不 capture** 的那条路径
  // （正是它曾经把警告透传给 PowerShell）。断言：警告出现在 stdout，本进程 stderr 为空。
  const harness = `
    const { run } = await import(${JSON.stringify(new URL('../scripts/release.mjs', import.meta.url).href)})
    run(process.execPath, ['-e', ${JSON.stringify("process.stdout.write('visible\\n'); process.stderr.write('warning: LF will be replaced by CRLF\\n')")}])
  `
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', harness],
    { cwd: root },
  )
  assert.match(stdout, /visible/)
  assert.match(stdout, /warning: LF will be replaced by CRLF/)
  // 这一条是核心：子进程的 stderr 不得出现在我们的 stderr 上。
  assert.equal(stderr, '')
})

test('run() keeps a captured call quiet so callers can parse the output', () => {
  const stdout = run(
    process.execPath,
    [
      '-e',
      "process.stdout.write('visible\\n'); process.stderr.write('warning: LF will be replaced by CRLF\\n')",
    ],
    { capture: true },
  )
  assert.equal(stdout, 'visible\n')
})

test('run() turns a non-zero child into a readable error instead of a silent return', () => {
  assert.throws(
    () =>
      run(
        process.execPath,
        ['-e', "process.stderr.write('ERR_PNPM_FETCH_404 nope\\n'); process.exit(3)"],
        { capture: true },
      ),
    (error: unknown) => {
      // 报错要带命令、退出码、以及子进程真正说的话——否则又回到"截出一段临时路径当原因"。
      assert.ok(error instanceof Error, 'run() 抛出的必须是 Error')
      assert.match(error.message, /failed \(exit 3\)/)
      assert.match(error.message, /ERR_PNPM_FETCH_404/)
      assert.doesNotMatch(error.message, /undefined/)
      return true
    },
  )
})

test('the script exits 0 on a dry run even with a child process that writes to stderr', async () => {
  // --dry-run 不碰 git，但这条断言守的是"脚本自己不能因为输出被误判而失败"。
  const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, '--dry-run'], {
    cwd: root,
  })
  assert.match(stdout, /^release \d+\.\d+\.\d+ -> \d+\.\d+\.\d+ \(patch\), \d+ test files$/m)
  assert.match(stdout, /dry run:/)
  assert.equal(stderr, '')
})

test('withVersion rewrites the anchor, tolerates an already-current version, and refuses a manifest without one', () => {
  // 首版 v0.0.1 是「重置到 0.0.1 + 发布 0.0.1」一次做完：替换结果与原串相同并不代表锚点丢了。
  const raw = JSON.stringify({ name: 'dsh-bazaar', version: '0.0.1' }, null, 2)
  assert.equal(withVersion(raw, '0.0.1'), raw)
  assert.match(withVersion(raw, '0.0.2'), /"version": "0\.0\.2"/)
  // 反向控制：没有 version 字段必须报错，绝不静默产出一个没改版本的发布。
  assert.throws(
    () => withVersion(JSON.stringify({ name: 'dsh-bazaar' }), '0.0.1'),
    /could not locate/,
  )
})

test('bumpVersion walks patch, minor and major without inventing a prerelease', () => {
  assert.equal(bumpVersion('0.6.14', 'patch'), '0.6.15')
  assert.equal(bumpVersion('0.6.14', 'minor'), '0.7.0')
  assert.equal(bumpVersion('0.6.14', 'major'), '1.0.0')
  // 带 prerelease 的版本被视作同一条线：bump 后清掉后缀，避免 0.6.0-rc.1 → 0.6.0-rc.2 这种永远发不出去的循环。
  assert.equal(bumpVersion('0.6.0-rc.1', 'patch'), '0.6.1')
  assert.equal(bumpVersion('1.2.3-rc.4', 'patch'), '1.2.4')
  assert.throws(() => bumpVersion('not-a-version', 'patch'), /not a semver version/)
})

test('parseArgs defaults to a patch release that pushes', () => {
  // artifacts 默认 true：用户明确要求"推 git 时要构建 release 版本，而不是只打 tag"。
  // `version: null` 表示"按 bump 推算"；`--version X.Y.Z` 显式指定时不走 bump。
  assert.deepEqual(parseArgs([]), {
    bump: 'patch',
    version: null,
    dryRun: false,
    push: true,
    artifacts: true,
    github: true,
    message: null,
    what: [],
  })
  assert.deepEqual(parseArgs(['--minor', '--dry-run', '--no-push', '-m', 'feat: x']), {
    bump: 'minor',
    version: null,
    dryRun: true,
    push: false,
    artifacts: true,
    github: true,
    message: 'feat: x',
    what: [],
  })
  assert.equal(parseArgs(['--no-artifacts']).artifacts, false)
  // 用户要求每次提交都发 GitHub Release；--no-github 是显式逃生口，默认必须开。
  assert.equal(parseArgs(['--no-github']).github, false)
  assert.equal(parseArgs([]).github, true)
  assert.throws(() => parseArgs(['--nope']), /unknown argument: --nope/)
})

test('parseArgs collects repeated --what lines for the release log', () => {
  // 用户要求"每次提交在 docs/releases 记录新增功能与修复"：提交说明只有一句话，
  // 版本日志得能把改动逐条列出来，所以 --what 允许重复。
  const options = parseArgs(['-w', '新增：设置页登录入口', '--what', '修复：面板里的 Object 占位'])
  assert.deepEqual(options.what, ['新增：设置页登录入口', '修复：面板里的 Object 占位'])
  assert.equal(options.message, null)
  assert.throws(() => parseArgs(['--what']), /--what needs a line of text/)
})

test('renderNotes always carries the version, the test count and the tarball digest', () => {
  // 发布说明是给人看的那份"release 信息"：装机命令、sha256、这一版改了什么，一条都不能少。
  const notes = renderNotes({
    version: '0.7.0',
    previous: 'v0.6.16',
    artifact: { name: 'dsh-bazaar-0.7.0.tgz', bytes: 1234, sha256: 'a'.repeat(64) },
    testCount: 213,
    testFilesCount: 17,
    commits: ['abc1234 feat: sign in without dsh-connect-workbuddy'],
    changes: ['M lib/wb-login.js'],
    message: 'chore(release): v0.7.0',
  })
  assert.match(notes, /^# v0\.7\.0$/m)
  assert.match(notes, /上一个版本：`v0\.6\.16`/)
  assert.match(notes, /测试：213 条通过（17 个测试文件）/)
  assert.match(notes, /release\/v0\.7\.0\/dsh-bazaar-0\.7\.0\.tgz/)
  assert.match(notes, new RegExp(`sha256  ${'a'.repeat(64)}`))
  assert.match(
    notes,
    /dsh plugin --profile <profile> add \/absolute\/path\/to\/dsh-bazaar-0\.7\.0\.tgz/,
  )
  assert.match(notes, /M lib\/wb-login\.js/)
  assert.match(notes, /abc1234 feat: sign in without dsh-connect-workbuddy/)
  // 没传 --what 时不该凭空造一节空的「本次改动」。
  assert.doesNotMatch(notes, /## 本次新增与修复/)
})

test('renderNotes lists each --what line under its own heading', () => {
  const notes = renderNotes({
    version: '0.9.0',
    previous: 'v0.8.1',
    artifact: null,
    testCount: 220,
    testFilesCount: 21,
    commits: [],
    changes: [],
    message: 'feat: x',
    what: ['新增：设置页登录入口', '修复：release 脚本不再吞子进程 stderr', '  '],
  })
  assert.match(
    notes,
    /## 本次新增与修复\n\n- 新增：设置页登录入口\n- 修复：release 脚本不再吞子进程 stderr\n/,
  )
  // 空白行被丢掉，不会变成一条空 bullet。
  assert.doesNotMatch(notes, /^- *$/m)
})

test('renderNotes 的输出本身就过 prettier：多段提交说明不会让下一轮质量门变红', async () => {
  // 真踩过两版：`-m` 传的是整篇正文时，首行之后会直接跟一段裸段落，prettier 认为
  // 「列表项后面紧跟段落、段落后面又紧跟列表项」缺空行，于是每次发布生成的 notes
  // 一落地就被判成未格式化——质量门红的是**上一次**发布留下的文件，排查方向完全错。
  // 这条用例把「生成即合规」钉住，而不是靠人记得发完补 prettier。
  const notes = renderNotes({
    version: '1.2.18',
    previous: 'v1.2.17',
    artifact: { name: 'dsh-bazaar-1.2.18.tgz', bytes: 1, sha256: 'a'.repeat(64) },
    testCount: 773,
    testFilesCount: 71,
    commits: ['abc1234 refactor: x'],
    changes: ['M lib/a.js'],
    message: 'refactor: 标题\n\n正文第一段说明为什么。\n第二行。\n\n第三段。',
    what: ['新增 X'],
  })
  // 首行留在 bullet 里，正文另起一段。
  assert.match(notes, /^- 提交说明：refactor: 标题$/m)
  assert.match(notes, /正文第一段说明为什么。/)
  const formatted = await formatNotes(notes, path.join(root, 'docs', 'releases', 'probe.md'))
  assert.equal(formatted, notes, '生成的 notes 必须是 prettier 的固定点')
  // 反向控制：把正文并回 bullet 的旧写法必须被判成不合规，否则这条用例是空转。
  const broken = notes.replace(
    '- 提交说明：refactor: 标题',
    '- 提交说明：refactor: 标题\n正文第一段说明为什么。',
  )
  assert.notEqual(
    await formatNotes(broken, path.join(root, 'docs', 'releases', 'probe.md')),
    broken,
  )
})

test('renderNotes degrades cleanly when there is no artifact and no previous tag', () => {
  const notes = renderNotes({
    version: '1.0.0',
    previous: null,
    artifact: null,
    testCount: null,
    testFilesCount: 1,
    commits: [],
    changes: [],
    message: 'chore(release): v1.0.0',
  })
  assert.match(notes, /测试：\? 条通过/)
  assert.doesNotMatch(notes, /## 安装包/)
  assert.doesNotMatch(notes, /上一个版本/)
  assert.match(notes, /## 最近提交|^$/m)
})

test('githubToken reads the token from the environment and prefers GITHUB_TOKEN', () => {
  // token 绝不写进源码/文档/日志：唯一可预期的注入点是环境变量。
  const savedGithub = process.env.GITHUB_TOKEN
  const savedGh = process.env.GH_TOKEN
  try {
    process.env.GH_TOKEN = 'gh-from-gh-token'
    process.env.GITHUB_TOKEN = 'gh-from-github-token'
    assert.equal(githubToken(), 'gh-from-github-token')
    delete process.env.GITHUB_TOKEN
    assert.equal(githubToken(), 'gh-from-gh-token')
  } finally {
    if (savedGithub === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = savedGithub
    if (savedGh === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = savedGh
  }
})

test('passwordOf parses credential output and refuses empty values', () => {
  assert.equal(
    passwordOf('protocol=https\nhost=github.com\nusername=awswt\npassword=gho_abc\n'),
    'gho_abc',
  )
  // 反向控制：没有 password 行、password 为空串，都必须判成「没拿到」，不能把空串当令牌发出去。
  assert.equal(passwordOf('protocol=https\nhost=github.com\n'), null)
  assert.equal(passwordOf('password=\n'), null)
  assert.equal(passwordOf(undefined), null)
})

interface FakeSpawnCall {
  command: string
  args: string[]
  options: { input?: string }
}

interface FakeSpawnResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

type FakeSpawn = (command: string, args: string[], options: { input?: string }) => FakeSpawnResult

/** 造一个假的 spawnSync：按命令前缀决定返回什么，并记录每次调用。 */
function fakeSpawn(byCommand: (command: string, args: string[]) => FakeSpawnResult | undefined): {
  spawn: typeof spawnSync
  calls: FakeSpawnCall[]
} {
  const calls: FakeSpawnCall[] = []
  const spawn: FakeSpawn = (command, args, options) => {
    calls.push({ command, args, options })
    const handler = byCommand(command, args)
    return handler === undefined ? { status: 1, stdout: '', stderr: '' } : handler
  }
  // 脚本按 `typeof spawnSync` 收参（含 Buffer / string 两套重载）；假件只模拟调用方真正
  // 用到的 string 编码分支，所以经 unknown 收窄到脚本声明的入参类型。
  return { spawn: spawn as unknown as typeof spawnSync, calls }
}

test('githubToken falls back to the credential-manager executable when git has no helper', () => {
  // 真回归：本机 shell 的 git 是 niugit，`git credential fill` 报
  // `git: 'credential-manager' is not a git command` 并以 1 退出，而 Windows
  // 凭据管理器里存着可用令牌——不兜底就会在发版最后一步硬失败。
  const { spawn, calls } = fakeSpawn((command) => {
    if (command === 'git')
      return { status: 1, stdout: '', stderr: "git: 'credential-manager' is not a git command" }
    return {
      status: 0,
      stdout: 'protocol=https\nhost=github.com\npassword=gho_from_gcm\n',
      stderr: '',
    }
  })
  const env = { ProgramFiles: 'C:\\FakeProgramFiles' }
  assert.equal(githubToken({ spawn, env, platform: 'win32' }), 'gho_from_gcm')
  // 两次调用：先 git，再 GCM；且 GCM 拿到的是 `get` 子命令与 stdin 注入的凭据请求。
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1]?.args, ['get'])
  assert.match(String(calls[1]?.options.input), /host=github\.com/)
  assert.match(calls[1]?.command ?? '', /git-credential-manager\.exe$/)
})

test('githubToken does not touch the credential-manager executable when git answers', () => {
  // 反向控制：上一条若只是「随便调一次就返回」，这条会失败——git 成功时不该再 spawn 第二个进程。
  const { spawn, calls } = fakeSpawn((command) =>
    command === 'git' ? { status: 0, stdout: 'password=gho_from_git\n', stderr: '' } : undefined,
  )
  assert.equal(githubToken({ spawn, env: {}, platform: 'win32' }), 'gho_from_git')
  assert.equal(calls.length, 1)
})

test('credentialManagerToken reports null when every candidate fails or throws', () => {
  // 候选路径全部失败（非零退出）与 spawn 本身抛错（ENOENT）都必须折成 null，不能抛穿。
  const failing = fakeSpawn(() => ({ status: 1, stdout: '', stderr: '' }))
  assert.equal(
    credentialManagerToken({
      spawn: failing.spawn,
      env: { GCM_PATH: 'C:\\nope\\gcm.exe' },
      platform: 'win32',
    }),
    null,
  )
  // win32 上候选不止 GCM_PATH：给的那个失败后还会试 Git 的标准安装位置，
  // 全部失败才返回 null——第一个必须是显式指定的那个。
  assert.equal(failing.calls.length, 3)
  assert.equal(failing.calls[0]?.command, 'C:\\nope\\gcm.exe')

  const throwing = fakeSpawn(() => ({
    error: new Error('ENOENT'),
    status: null,
    stdout: '',
    stderr: '',
  }))
  assert.equal(credentialManagerToken({ spawn: throwing.spawn, env: {}, platform: 'linux' }), null)
  // 非 Windows 且没给 GCM_PATH 时没有候选可试，不该 spawn 任何东西。
  assert.equal(throwing.calls.length, 0)
})

test('credentialManagerToken prefers GCM_PATH over the well-known install paths', () => {
  const { spawn, calls } = fakeSpawn(() => ({
    status: 0,
    stdout: 'password=gho_env_path\n',
    stderr: '',
  }))
  assert.equal(
    credentialManagerToken({
      spawn,
      env: { GCM_PATH: 'D:\\tools\\gcm.exe', ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
    }),
    'gho_env_path',
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.command, 'D:\\tools\\gcm.exe')
})

test('tapPassCount reads node:test output and refuses to guess', () => {
  assert.equal(tapPassCount('# tests 213\n# pass 213\n# fail 0\n'), 213)
  assert.equal(tapPassCount('not tap at all'), null)
  assert.equal(tapPassCount(undefined), null)
})

test('pickPackedEntry 认得 npm pack --json 的两种历史形状', () => {
  // npm < 12：数组。老版本一直这么打，不能因为升级 npm 就不认。
  assert.deepEqual(pickPackedEntry([{ filename: 'dsh-bazaar-1.2.7.tgz' }]), {
    filename: 'dsh-bazaar-1.2.7.tgz',
  })
  // npm ≥ 12：按包名分组的对象。这一形状不认的话，产物明明打出来了也会被报成失败。
  assert.deepEqual(
    pickPackedEntry({ 'dsh-bazaar': { filename: 'dsh-bazaar-1.2.7.tgz', size: 449254 } }),
    { filename: 'dsh-bazaar-1.2.7.tgz', size: 449254 },
  )
  // 单对象（手动跑 npm 时见过）。
  assert.deepEqual(pickPackedEntry({ filename: 'x.tgz' }), { filename: 'x.tgz' })
  // 认不出来就返回 undefined，让调用方报错——这里绝不猜一个文件名出来。
  assert.equal(pickPackedEntry([]), undefined)
  assert.equal(pickPackedEntry(null), undefined)
  assert.equal(pickPackedEntry('dsh-bazaar-1.2.7.tgz'), undefined)
  assert.equal(pickPackedEntry({ 'dsh-bazaar': 'nope' }), undefined)
})

test('parsePackJson 跳过 prepack 构建日志，仍能取到 npm pack 的 JSON', () => {
  // 真事故：prepack 先跑 build，build-client 的 stdout 排在 JSON 前面，直接 parse 必崩。
  const arrayShape = '[{"filename":"dsh-bazaar-0.0.1.tgz"}]'
  assert.deepEqual(
    parsePackJson(`client bundle written (38 modules, 272955 bytes)\n${arrayShape}`),
    [{ filename: 'dsh-bazaar-0.0.1.tgz' }],
  )
  const objectShape = '{"dsh-bazaar":{"filename":"dsh-bazaar-0.0.1.tgz"}}'
  assert.deepEqual(parsePackJson(`> dsh-bazaar@0.0.1 prepack\n> npm run build\n${objectShape}`), {
    'dsh-bazaar': { filename: 'dsh-bazaar-0.0.1.tgz' },
  })
  // 纯 JSON 仍走快速路径。
  assert.deepEqual(parsePackJson(arrayShape), [{ filename: 'dsh-bazaar-0.0.1.tgz' }])
  // 完全没有 JSON 时给出可诊断的错误，不猜文件名。
  assert.throws(
    () => parsePackJson('client bundle written (38 modules)'),
    /did not emit parseable JSON/,
  )
})
