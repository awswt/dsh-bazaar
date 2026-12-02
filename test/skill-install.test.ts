import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { zipSync, strToU8 } from 'fflate'
import { tempDir } from './temp.ts'

import {
  installSkill,
  listInstalledSkills,
  parseSkillFrontmatter,
  projectRootOf,
  skillSlug,
  uninstallSkill,
  withInstallLock,
  type InstallLockOutcome,
  type SkillError,
  type SkillFetchLike,
  type SkillPortalLike,
} from '../dist/core/skill-install.js'
import type { PlainObject } from '../dist/types/common.js'

const CDN_HOST = 'cdn.example.com'
const DOWNLOAD_URL = `https://${CDN_HOST}/skills/word-docx-v1.0.0.zip`

async function workspace(): Promise<string> {
  return tempDir('bz-skill-')
}

/** A market zip: one outer folder holding SKILL.md plus caller extras. */
function packageBytes(files: Record<string, string> = {}): Uint8Array {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, text] of Object.entries(files)) entries[name] = strToU8(text)
  return zipSync(entries)
}

const SKILL_MD = [
  '---',
  'name: word-docx',
  'display_name: Word 文档处理',
  'description: 创建、读取与编辑 DOCX',
  'version: 1.0.0',
  '---',
  '',
  '# Word 文档处理',
  '',
].join('\n')

function fakeFetch(bytes: Uint8Array): SkillFetchLike & { calls: string[] } {
  const calls: string[] = []
  const impl: SkillFetchLike & { calls: string[] } = Object.assign(
    async (url: string) => {
      calls.push(url)
      return {
        ok: true,
        status: 200,
        headers: { get: () => String(bytes.byteLength) },
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      }
    },
    { calls },
  )
  return impl
}

function fakePortal(
  skill: PlainObject,
  extra: { signed?: PlainObject } = {},
): SkillPortalLike & { posts: Array<{ route: string; body: PlainObject }> } {
  const posts: Array<{ route: string; body: PlainObject }> = []
  return {
    posts,
    async post(route, body) {
      posts.push({ route, body })
      if (route.endsWith('/skill/get-by-ids'))
        return { success: true, data: { total_count: 1, skills: [skill] } }
      if (route.endsWith('/skill/download-url')) return { success: true, data: extra.signed ?? {} }
      throw new Error(`unexpected portal route: ${route}`)
    },
  }
}

test('skillSlug prefers the market name and sanitises the id fallback', () => {
  assert.equal(skillSlug({ name: 'word-docx', skill_id: 'skill_1' }), 'word-docx')
  assert.equal(
    skillSlug({ name: '  ', skill_id: 'skill_2095070772061040640' }),
    'skill_2095070772061040640',
  )
  assert.equal(skillSlug({ name: 'bad name!', skill_id: 'skill:1/2' }), 'skill-1-2')
  assert.throws(() => skillSlug({}), /no usable name or id/)
})

test('parseSkillFrontmatter reads the four scalars a catalog needs', () => {
  const meta = parseSkillFrontmatter(SKILL_MD)
  assert.deepEqual(meta, {
    name: 'word-docx',
    description: '创建、读取与编辑 DOCX',
    version: '1.0.0',
    displayName: 'Word 文档处理',
  })
  assert.deepEqual(parseSkillFrontmatter('# no frontmatter'), {
    name: null,
    description: null,
    version: null,
    displayName: null,
  })
  assert.equal(parseSkillFrontmatter('---\r\nname: "quoted"\r\n---\r\n').name, 'quoted')
})

test('listInstalledSkills returns an empty list for a workspace with no skills dir', async () => {
  const root = await workspace()
  assert.deepEqual(await listInstalledSkills(root), [])
  // 空 workspace 会回退到 process.cwd()，那里可能真的有技能，所以只断言形状。
  assert.ok(Array.isArray(await listInstalledSkills('')))
})

test('listInstalledSkills reports on-disk skills and skips unusable directories', async () => {
  const root = await workspace()
  const skills = path.join(root, '.dsh', 'skills')
  await fs.mkdir(path.join(skills, 'word-docx'), { recursive: true })
  await fs.writeFile(path.join(skills, 'word-docx', 'SKILL.md'), SKILL_MD)
  await fs.mkdir(path.join(skills, 'no-manifest'), { recursive: true })
  await fs.mkdir(path.join(skills, '.staging-leftover'), { recursive: true })
  await fs.writeFile(path.join(skills, '.staging-leftover', 'SKILL.md'), SKILL_MD)

  const installed = await listInstalledSkills(root)
  assert.equal(installed.length, 1)
  assert.equal(installed[0]?.slug, 'word-docx')
  assert.equal(installed[0]?.displayName, 'Word 文档处理')
  assert.equal(installed[0]?.version, '1.0.0')
  assert.equal(installed[0]?.path, path.join(skills, 'word-docx'))
  assert.equal(typeof installed[0]?.updatedAt, 'number')
})

test('installSkill unpacks the package into <workspace>/.dsh/skills/<slug>', async () => {
  const root = await workspace()
  const bytes = packageBytes({
    'word-docx/SKILL.md': SKILL_MD,
    'word-docx/references/checklist.md': '- 标题层级\n',
  })
  const fetchImpl = fakeFetch(bytes)
  const portal = fakePortal({
    skill_id: 'skill_1',
    name: 'word-docx',
    version: '1.0.0',
    display_name_zh: 'Word 文档处理',
    description_zh: '市场描述',
    download_url: DOWNLOAD_URL,
  })

  const result = await installSkill({
    portal,
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl,
  })

  assert.equal(result.ok, true)
  assert.equal(result.installed.slug, 'word-docx')
  assert.equal(result.installed.path, path.join(root, '.dsh', 'skills', 'word-docx'))
  assert.equal(result.installed.displayName, 'Word 文档处理')
  assert.equal(result.installed.version, '1.0.0')
  assert.equal(result.installed.packagePrefix, 'word-docx')
  assert.deepEqual(result.files.sort(), ['SKILL.md', 'references/checklist.md'])
  assert.equal(result.packageBytes, bytes.byteLength)
  assert.deepEqual(fetchImpl.calls, [DOWNLOAD_URL])
  assert.equal(
    portal.posts.length,
    1,
    'a detail response carrying download_url needs no second round trip',
  )

  const onDisk = await fs.readFile(
    path.join(root, '.dsh', 'skills', 'word-docx', 'SKILL.md'),
    'utf8',
  )
  assert.match(onDisk, /^---\nname: word-docx/)
  const listing = await listInstalledSkills(root)
  assert.deepEqual(
    listing.map((skill) => skill.slug),
    ['word-docx'],
  )
})

test('installSkill signs a fresh download URL when the detail has none', async () => {
  const root = await workspace()
  const bytes = packageBytes({ 'word-docx/SKILL.md': SKILL_MD })
  const portal = fakePortal(
    { skill_id: 'skill_1', name: 'word-docx' },
    {
      signed: {
        download_url: DOWNLOAD_URL,
        filename: 'word-docx-v1.0.0.zip',
        expires_at: 1795355917,
      },
    },
  )

  const result = await installSkill({
    portal,
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(bytes),
  })

  assert.equal(portal.posts.length, 2)
  assert.deepEqual(portal.posts[1]?.body, { skill_id: 'skill_1' })
  assert.equal(result.installed.filename, 'word-docx-v1.0.0.zip')
  assert.equal(result.installed.expiresAt, 1795355917)
})

test('installSkill replaces an existing install so stale files never survive', async () => {
  const root = await workspace()
  await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(
      packageBytes({
        'word-docx/SKILL.md': SKILL_MD,
        'word-docx/stale.md': 'old\n',
      }),
    ),
  })
  const target = path.join(root, '.dsh', 'skills', 'word-docx')
  assert.equal(await fs.readFile(path.join(target, 'stale.md'), 'utf8'), 'old\n')

  await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(packageBytes({ 'word-docx/SKILL.md': SKILL_MD })),
  })
  await assert.rejects(fs.stat(path.join(target, 'stale.md')), /ENOENT/)
  assert.match(await fs.readFile(path.join(target, 'SKILL.md'), 'utf8'), /name: word-docx/)
})

test('installSkill refuses a zip entry that escapes the skill directory', async () => {
  const root = await workspace()
  await assert.rejects(
    installSkill({
      portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
      skillId: 'skill_1',
      workspace: root,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(
        packageBytes({
          'pkg/SKILL.md': SKILL_MD,
          'pkg/../../escaped.txt': 'pwned\n',
        }),
      ),
    }),
    /escapes its directory/,
  )
  await assert.rejects(fs.stat(path.join(root, 'escaped.txt')), /ENOENT/)
  await assert.rejects(fs.stat(path.join(os.tmpdir(), 'escaped.txt')), /ENOENT/)
})

test('installSkill refuses absolute paths inside the package', async () => {
  const root = await workspace()
  await assert.rejects(
    installSkill({
      portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
      skillId: 'skill_1',
      workspace: root,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(packageBytes({ '/abs/SKILL.md': SKILL_MD })),
    }),
    /absolute path/,
  )
})

test('installSkill refuses a package without SKILL.md', async () => {
  const root = await workspace()
  await assert.rejects(
    installSkill({
      portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
      skillId: 'skill_1',
      workspace: root,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(packageBytes({ 'word-docx/README.md': 'no manifest\n' })),
    }),
    /no SKILL\.md/,
  )
  await assert.rejects(
    fs.stat(path.join(root, '.dsh')),
    /ENOENT/,
    'a rejected package leaves no directory behind',
  )
})

test('installSkill gates the signed download URL by host and scheme', async () => {
  const root = await workspace()
  const portal = fakePortal({
    skill_id: 'skill_1',
    name: 'word-docx',
    download_url: 'https://evil.example.net/skill.zip',
  })
  await assert.rejects(
    installSkill({
      portal,
      skillId: 'skill_1',
      workspace: root,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(packageBytes({})),
    }),
    /host is not allowed/,
  )
  await assert.rejects(
    installSkill({
      portal: fakePortal({
        skill_id: 'skill_1',
        name: 'word-docx',
        download_url: `http://${CDN_HOST}/skill.zip`,
      }),
      skillId: 'skill_1',
      workspace: root,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(packageBytes({})),
    }),
    /HTTPS is required/,
  )
})

test('installSkill rejects a not-a-zip payload with an actionable message', async () => {
  const root = await workspace()
  await assert.rejects(
    installSkill({
      portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
      skillId: 'skill_1',
      workspace: root,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(strToU8('<html>not a zip</html>')),
    }),
    /not a readable zip/,
  )
})

test('installSkill requires a skillId, a portal client and a workspace', async () => {
  await assert.rejects(installSkill({}), /skillId is required/)
  await assert.rejects(
    installSkill({ skillId: 'skill_1', workspace: os.tmpdir() }),
    /portal client is not configured/,
  )
  await assert.rejects(
    installSkill({ skillId: 'skill_1', portal: fakePortal({}) }),
    /workspace is required/,
  )
})

test('installSkill verifies the market fingerprint when it is a sha256', async () => {
  const root = await workspace()
  const bytes = packageBytes({ 'word-docx/SKILL.md': SKILL_MD })
  const good = createHash('sha256').update(bytes).digest('hex')

  const installed = await installSkill({
    portal: fakePortal({
      skill_id: 'skill_1',
      name: 'word-docx',
      download_url: DOWNLOAD_URL,
      fingerprint: good,
    }),
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(bytes),
  })
  assert.equal(installed.fingerprintChecked, true)

  const other = await workspace()
  await assert.rejects(
    installSkill({
      portal: fakePortal({
        skill_id: 'skill_1',
        name: 'word-docx',
        download_url: DOWNLOAD_URL,
        fingerprint: 'f'.repeat(64),
      }),
      skillId: 'skill_1',
      workspace: other,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(bytes),
    }),
    /integrity check/,
  )
  await assert.rejects(fs.stat(path.join(other, '.dsh')), /ENOENT/)

  // 非 sha256 形状的指纹（例如带算法前缀）不做强校验，但要如实报告"没校验"。
  const unchecked = await installSkill({
    portal: fakePortal({
      skill_id: 'skill_1',
      name: 'word-docx',
      download_url: DOWNLOAD_URL,
      fingerprint: 'sha256:abc',
    }),
    skillId: 'skill_1',
    workspace: await workspace(),
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(bytes),
  })
  assert.equal(unchecked.fingerprintChecked, false)
})

test('installSkill accepts a flat package with no outer folder', async () => {
  const root = await workspace()
  const result = await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(
      packageBytes({
        'SKILL.md': SKILL_MD,
        'references/checklist.md': '- 标题层级\n',
      }),
    ),
  })
  assert.equal(result.installed.packagePrefix, null)
  assert.deepEqual(result.files.sort(), ['SKILL.md', 'references/checklist.md'])
  assert.match(
    await fs.readFile(path.join(root, '.dsh', 'skills', 'docx', 'SKILL.md'), 'utf8'),
    /name: word-docx/,
  )
})

test('installSkill targets the git project root, which is what the loader scans', async () => {
  const repo = await workspace()
  await fs.mkdir(path.join(repo, '.git'), { recursive: true })
  const nested = path.join(repo, 'packages', 'app')
  await fs.mkdir(nested, { recursive: true })

  assert.equal(await projectRootOf(nested), repo)

  const result = await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: nested,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(packageBytes({ 'docx/SKILL.md': SKILL_MD })),
  })
  assert.equal(result.projectRoot, repo)
  assert.equal(result.installed.path, path.join(repo, '.dsh', 'skills', 'docx'))
  await assert.rejects(
    fs.stat(path.join(nested, '.dsh')),
    /ENOENT/,
    'never install into a directory the loader skips',
  )
  assert.deepEqual(
    (await listInstalledSkills(nested)).map((skill) => skill.slug),
    ['docx'],
  )
})

test('uninstallSkill removes only the slug directory and reports what it removed', async () => {
  const root = await workspace()
  await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: root,
    providerId: 'doubao',
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(packageBytes({ 'word-docx/SKILL.md': SKILL_MD })),
  })
  const target = path.join(root, '.dsh', 'skills', 'word-docx')
  assert.equal((await fs.stat(target)).isDirectory(), true)

  const result = await uninstallSkill({ workspace: root, slug: 'word-docx', providerId: 'doubao' })
  assert.equal(result.ok, true)
  assert.equal(result.removed, true)
  assert.equal(result.slug, 'word-docx')
  assert.equal(result.path, target)
  assert.equal(result.providerId, 'doubao')
  await assert.rejects(fs.stat(target), /ENOENT/, 'the slug directory itself must be gone')
  // 技能根目录留着：它是所有技能的落位，删掉它等于把别人的技能一起清了。
  assert.equal((await fs.stat(path.join(root, '.dsh', 'skills'))).isDirectory(), true)
})

test('uninstallSkill is idempotent for a slug that is not installed', async () => {
  const root = await workspace()
  const result = await uninstallSkill({
    workspace: root,
    slug: 'never-installed',
    providerId: 'doubao',
  })
  assert.equal(result.ok, true)
  assert.equal(result.removed, false, 'nothing to remove is a success, not an error')
})

test('uninstallSkill refuses a skill another provider installed', async () => {
  const root = await workspace()
  await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: root,
    providerId: 'workbuddy',
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(packageBytes({ 'word-docx/SKILL.md': SKILL_MD })),
  })
  const target = path.join(root, '.dsh', 'skills', 'word-docx')

  await assert.rejects(
    uninstallSkill({ workspace: root, slug: 'word-docx', providerId: 'doubao' }),
    (error: unknown) => {
      const skillError = error as SkillError
      assert.equal(skillError.code, 'BAZAAR_SKILL_NAME_CONFLICT')
      // 报错必须点名归属，否则用户不知道该去哪个库卸。
      assert.match(skillError.message, /workbuddy/)
      return true
    },
  )
  // 拒绝之后目录必须还在：归属判定不是「先删了再说」。
  assert.equal((await fs.stat(target)).isDirectory(), true)
})

test('uninstallSkill refuses a slug that escapes the skills root', async () => {
  const root = await workspace()
  await assert.rejects(
    uninstallSkill({ workspace: root, slug: '../outside', providerId: 'doubao' }),
    /escapes|single directory name/,
  )
  await assert.rejects(uninstallSkill({ workspace: root, slug: '', providerId: 'doubao' }), /slug/)
})

test('withInstallLock serializes callers that share a lock key', async () => {
  const order: string[] = []
  const slow = withInstallLock('demo', async () => {
    order.push('a-start')
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    order.push('a-end')
    return 'a'
  })
  const fast = withInstallLock('demo', async () => {
    order.push('b-start')
    order.push('b-end')
    return 'b'
  })
  assert.deepEqual(await Promise.all([slow, fast]), ['a', 'b'])
  // B must not start before A finished, otherwise the two installs interleave.
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'])
})

test('withInstallLock keeps the queue alive after a rejection', async () => {
  await assert.rejects(
    withInstallLock('demo', async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  assert.equal(await withInstallLock('demo', async () => 'after'), 'after')
})

test('withInstallLock breaks a stale lock directory instead of hanging', async () => {
  const root = await workspace()
  const lockDir = path.join(root, '.lock-demo')
  await fs.mkdir(lockDir, { recursive: true })
  const old = new Date(Date.now() - 10 * 60 * 1000)
  await fs.utimes(lockDir, old, old)

  const value = await withInstallLock('demo', async () => 'ran', { lockDir, lockStaleMs: 1000 })
  assert.equal(value, 'ran')
  // 释放后锁目录必须消失，否则下一次安装会被自己的残骸挡住。
  await assert.rejects(fs.stat(lockDir), /ENOENT/)
})

test('withInstallLock refuses to wait forever on a live lock', async () => {
  const root = await workspace()
  const lockDir = path.join(root, '.lock-demo')
  await fs.mkdir(lockDir, { recursive: true })

  await assert.rejects(
    withInstallLock('demo', async () => 'never', {
      lockDir,
      lockTimeoutMs: 120,
      lockStaleMs: 600000,
    }),
    /another skill install is still running/,
  )
})

test('two concurrent installs of one skill leave a complete directory', async () => {
  const root = await workspace()
  const bytes = packageBytes({
    'word-docx/SKILL.md': SKILL_MD,
    'word-docx/references/checklist.md': '- 标题层级\n',
  })
  const build = () =>
    installSkill({
      portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
      skillId: 'skill_1',
      workspace: root,
      allowHosts: [CDN_HOST],
      fetchImpl: fakeFetch(bytes),
    })
  const [first, second] = await Promise.all([build(), build()])
  assert.equal(first.installed.path, second.installed.path)
  assert.deepEqual(
    (await listInstalledSkills(root)).map((skill) => skill.slug),
    ['word-docx'],
  )
  // 内容必须完整：并发只允许"后到者覆盖先到者"，不允许互相删掉文件。
  assert.deepEqual(first.files.sort(), ['SKILL.md', 'references/checklist.md'])
  assert.deepEqual(second.files.sort(), ['SKILL.md', 'references/checklist.md'])
  const skillsRootDir = path.join(root, '.dsh', 'skills')
  const left = (await fs.readdir(skillsRootDir)).filter((name) => name.startsWith('.'))
  assert.deepEqual(left, [], 'no .staging-* or .lock-* leftovers')
})

test('withInstallLock breaks a fresh lock only when force is asked for', async () => {
  const root = await workspace()
  const lockDir = path.join(root, '.lock-demo')
  await fs.mkdir(lockDir, { recursive: true })
  // 刚建的锁并不过期：默认必须等（这里给 120ms 就超时），force 才允许直接破。
  await assert.rejects(
    withInstallLock('demo', async () => 'never', {
      lockDir,
      lockTimeoutMs: 200,
      lockStaleMs: 600000,
    }),
    /another skill install is still running/,
  )
  let seen: InstallLockOutcome | null = null
  const value = await withInstallLock(
    'demo',
    async (lock) => {
      seen = lock
      return 'ran'
    },
    { lockDir, lockTimeoutMs: 200, lockStaleMs: 600000, force: true },
  )
  assert.equal(value, 'ran')
  assert.deepEqual(seen, { acquired: true, forced: true })
  await assert.rejects(fs.stat(lockDir), /ENOENT/)
})

test('a stale lock broken without force reports forced:false', async () => {
  const root = await workspace()
  const lockDir = path.join(root, '.lock-demo')
  await fs.mkdir(lockDir, { recursive: true })
  const old = new Date(Date.now() - 10 * 60 * 1000)
  await fs.utimes(lockDir, old, old)
  let seen: InstallLockOutcome | null = null
  await withInstallLock(
    'demo',
    async (lock) => {
      seen = lock
    },
    { lockDir, lockStaleMs: 1000 },
  )
  // 过期破锁是常规路径，不该被报成"强制"——否则面板会对每次都提示强制解除。
  assert.deepEqual(seen, { acquired: true, forced: false })
})

test('installSkill reports that it broke a leftover lock when force is used', async () => {
  const root = await workspace()
  const skillsRoot = path.join(root, '.dsh', 'skills')
  const lockDir = path.join(skillsRoot, '.lock-word-docx')
  await fs.mkdir(lockDir, { recursive: true })
  const bytes = packageBytes({ 'word-docx/SKILL.md': SKILL_MD })
  const plain = await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(bytes),
    lockTimeoutMs: 200,
    lockStaleMs: 600000,
  }).then(
    () => 'installed',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )
  assert.match(String(plain), /another skill install is still running/)

  const forced = await installSkill({
    portal: fakePortal({ skill_id: 'skill_1', name: 'word-docx', download_url: DOWNLOAD_URL }),
    skillId: 'skill_1',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(bytes),
    lockTimeoutMs: 200,
    lockStaleMs: 600000,
    force: true,
  })
  assert.equal(forced.forcedLock, true)
  assert.deepEqual(forced.files, ['SKILL.md'])
  await assert.rejects(fs.stat(lockDir), /ENOENT/)
})

test('installSkill falls back to listSkills when called with a skill slug instead of market skill_id', async () => {
  const root = await workspace()
  const bytes = packageBytes({ 'word-docx/SKILL.md': SKILL_MD })
  const calls: Array<{ route: string; payload?: PlainObject; query?: string }> = []
  const portal: SkillPortalLike = {
    async post(route, payload) {
      calls.push({ route, payload })
      if (route === '/operation-platform/market/skill/get-by-ids') {
        const skillIds = Array.isArray(payload.skill_ids) ? (payload.skill_ids as string[]) : []
        const id = skillIds[0]
        if (id === 'skill_real_99') {
          return {
            code: 0,
            data: {
              skills: [
                { skill_id: 'skill_real_99', name: 'word-docx', download_url: DOWNLOAD_URL },
              ],
            },
          }
        }
        return { code: 0, data: { skills: [] } }
      }
      throw new Error(`unexpected route: ${route}`)
    },
    async listSkills({ query }) {
      calls.push({ route: 'listSkills', query })
      return {
        items: [{ id: 'skill_real_99', slug: 'word-docx', name: 'word-docx' }],
      }
    },
  }
  const installed = await installSkill({
    portal,
    providerId: 'workbuddy',
    skillId: 'word-docx',
    workspace: root,
    allowHosts: [CDN_HOST],
    fetchImpl: fakeFetch(bytes),
  })
  assert.equal(installed.installed.slug, 'word-docx')
  assert.equal(installed.installed.skillId, 'skill_real_99')
  assert.equal(
    calls.some((entry) => entry.route === 'listSkills' && entry.query === 'word-docx'),
    true,
  )
})
