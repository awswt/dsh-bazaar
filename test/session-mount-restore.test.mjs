import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionManager } from '../lib/session.js'

test('重启后 mount 通过 provider 重新解析专家提示词与技能', async () => {
  let captured
  const manager = new SessionManager({
    ctx: { logger: { warn() {} }, skills: {} },
    config: { dataDir: '/unused' },
    getViews: () => ({
      async getExpert({ providerId, id }) {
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
    }),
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
      async plugin(_plugin, config) {
        captured = config
        return { async dispose() {} }
      },
    },
  }
  await manager.mount(agent, state)

  assert.equal(captured.experts.length, 1)
  assert.equal(captured.experts[0].providerId, 'doubao')
  assert.equal(captured.experts[0].prompt, '## 核心场景\n\n把思路变成演示稿。')
  assert.equal(captured.experts[0].expertSkills[0].name, '演示策划与故事线')
  assert.deepEqual(captured.experts[0].partition.expertNames, ['演示策划与故事线'])
})
