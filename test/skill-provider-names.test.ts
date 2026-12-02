import assert from 'node:assert/strict'
import test from 'node:test'
import {
  installExpertSkillProvider,
  type AgentSkillContext,
  type ExpertSkillItem,
  type SkillPartition,
  type SkillProvider,
} from '../dist/core/skill-providers.js'

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function harness(expertSkills: ExpertSkillItem[], partition: SkillPartition) {
  let provider: SkillProvider | undefined
  const ctx: AgentSkillContext = {
    skills: {
      registerProvider(create) {
        provider = create({ invalidate() {} })
      },
    },
  }
  const invalidate = installExpertSkillProvider(ctx, expertSkills, partition, 'doubao', '1')
  assert.ok(provider, 'provider should be registered')
  return { provider, invalidate }
}

test('豆包中文专家技能暴露为合法的 ASCII slug，且启用判定仍使用原名', async () => {
  const skills: ExpertSkillItem[] = [
    { name: '交付前复盘与完整性核对', description: '交付前核对。' },
    { name: '演示策划与故事线', description: '组织故事线。' },
    { name: 'already-valid', description: '保持原名。' },
  ]
  const { provider } = harness(skills, { expertNames: ['演示策划与故事线'] })
  const listed = await provider.list()
  assert.equal(listed.complete, true)
  assert.equal(listed.candidates.length, 3)
  for (const candidate of listed.candidates) {
    assert.match(candidate.name, SKILL_NAME, '候选名必须满足宿主技能名约束')
    assert.equal(candidate.locator.name, candidate.name)
  }
  assert.equal(new Set(listed.candidates.map((candidate) => candidate.name)).size, 3)
  assert.equal(listed.candidates[2]?.name, 'already-valid')

  const enabled = listed.candidates.find((candidate) => candidate.description === '组织故事线。')
  assert.ok(enabled !== undefined)
  assert.deepEqual(enabled.invocation, { modelInvocable: true, userInvocable: true })
  const disabled = listed.candidates.find((candidate) => candidate.description === '交付前核对。')
  assert.ok(disabled !== undefined)
  assert.equal(disabled.invocation?.modelInvocable, false)
  assert.equal(disabled.invocation?.userInvocable, false)

  const got = await provider.get({ name: enabled.name })
  assert.ok(got !== undefined)
  assert.equal(got.name, enabled.name)
  assert.equal(got.description, '组织故事线。')
  assert.equal(got.content, '组织故事线。')
})

test('未启用的中文技能通过安全名获取时返回 undefined', async () => {
  const { provider } = harness([{ name: '场景剧本库', description: '剧本库。' }], {
    expertNames: [],
  })
  const [candidate] = (await provider.list()).candidates
  assert.ok(candidate !== undefined)
  assert.equal(await provider.get({ name: candidate.name }), undefined)
})
