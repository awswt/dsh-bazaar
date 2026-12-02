import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionManager } from '../dist/core/session.js'
import type { DomainViews } from '../dist/provider/domains.js'
import type { HostContext } from '../dist/types/dsh-host.js'

interface MountedConfig {
  experts: Array<{
    providerId: string
    prompt: string
    expertSkills: Array<{ name: string }>
    partition: { expertNames: string[] }
  }>
}

test('重启后 mount 通过 provider 重新解析专家提示词与技能', async () => {
  let captured: MountedConfig | undefined
  const manager = new SessionManager({
    ctx: { logger: { warn() {} }, skills: {} } as unknown as HostContext,
    config: { dataDir: '/unused' },
    getViews: () =>
      ({
        async getExpert({ providerId, id }: { providerId: string; id: string }) {
          assert.equal(providerId, 'doubao')
          assert.equal(id, 'ppt')
          return {
            ok: true,
            item: {
              id: 'ppt',
              displayName: 'PPT 制作专家',
              prompt: '## 核心场景\n\n把思路变成演示稿。',
              skills: [{ name: '演示策划与故事线', description: '组织故事线。' }],
            },
          }
        },
      }) as unknown as DomainViews,
  })
  const state = manager.defaultState('session-mount-restore')
  state.experts.doubao = {
    id: 'ppt',
    displayName: 'PPT 制作专家',
    root: '',
    promptChars: 24,
  }
  state.skills.doubao = {
    globalMode: 'all',
    globalNames: [],
    expertNames: ['演示策划与故事线'],
  }

  const agent = {
    id: 'session-mount-restore',
    ctx: {
      async plugin(_plugin: unknown, config: unknown) {
        captured = config as MountedConfig
        return { async dispose() {} }
      },
    },
  } as unknown as Parameters<SessionManager['mount']>[0]
  await manager.mount(agent, state)

  assert.ok(captured !== undefined)
  assert.equal(captured.experts.length, 1)
  assert.equal(captured.experts[0]?.providerId, 'doubao')
  assert.equal(captured.experts[0]?.prompt, '## 核心场景\n\n把思路变成演示稿。')
  assert.equal(captured.experts[0]?.expertSkills[0]?.name, '演示策划与故事线')
  assert.deepEqual(captured.experts[0]?.partition.expertNames, ['演示策划与故事线'])
})
