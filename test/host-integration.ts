import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../dist/index.js'
import type { HostContext } from '../dist/types/dsh-host.js'
import { tempDir } from './temp.ts'

const dataDir = await tempDir('oh-host-')
const sections: Array<{ name: string }> = []
const providers: Array<{ name: string }> = []
const commands: Array<{ name: string }> = []
const listeners = new Map<string, (...args: unknown[]) => unknown>()
let fiberDisposed = 0

function makeScopedContext() {
  return {
    systemPrompt: {
      section(section: { name: string }) {
        sections.push(section)
        return () => {
          const index = sections.indexOf(section)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
    skills: {
      registerProvider(create: (control: { invalidate: () => void }) => { name: string }) {
        const control = { invalidate() {} }
        providers.push(create(control))
        return () => {
          providers.pop()
        }
      },
    },
  }
}

const globalSkills = [
  {
    name: 'xlsx',
    description: 'Spreadsheet work',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'filesystem',
  },
  {
    name: 'docx',
    description: 'Document work',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'filesystem',
  },
]

const agent = {
  id: 'sess-integration',
  session: { header: { cwd: process.cwd() } },
  ctx: {
    async plugin(plugin: unknown, config: unknown) {
      const scoped = makeScopedContext()
      ;(plugin as (s: unknown, c: unknown) => void)(scoped, config)
      return {
        async dispose() {
          fiberDisposed += 1
          sections.splice(0, sections.length)
          providers.splice(0, providers.length)
        },
      }
    },
  },
}

interface RegisteredTool {
  name: string
  execute: (args: Record<string, unknown>, exec: { agent: typeof agent }) => Promise<string>
}

interface IntegrationContext extends HostContext {
  registeredTool?: RegisteredTool
}

const ctx: IntegrationContext = {
  tools: {
    register(definition: unknown) {
      ctx.registeredTool = definition as RegisteredTool
    },
  },
  agents: {
    get(id: string) {
      return id === agent.id ? agent : undefined
    },
    list() {
      return [agent]
    },
  },
  systemPrompt: {
    section(section: unknown) {
      sections.push(section as { name: string })
      return () => {}
    },
  },
  skills: {
    async list() {
      return globalSkills
    },
    async snapshot() {
      return { skills: globalSkills, complete: true }
    },
    async get(name: string) {
      return globalSkills.find((skill) => skill.name === name)
    },
    registerProvider(create: unknown) {
      const control = { invalidate() {} }
      providers.push((create as (c: { invalidate: () => void }) => { name: string })(control))
      return () => {}
    },
  },
  get<T = unknown>(name: string): T | undefined {
    if (name === 'commands') {
      return {
        register(definition: { name: string }) {
          commands.push(definition)
        },
      } as T
    }
    return undefined
  },
  on(event: string, listener: (...args: unknown[]) => unknown) {
    listeners.set(event, listener)
  },
  effect(callback: () => unknown) {
    callback()
  },
  logger: {
    warn() {},
    info() {},
  },
}

apply(ctx, {
  dataDir,
  authMode: 'auto',
  localRoots: [
    path.join(os.homedir(), '.workbuddy', 'plugins', 'marketplaces', 'experts', 'plugins'),
  ],
  marketBaseUrl: 'https://acc-1258344699.cos.accelerate.myqcloud.com/workbuddy/expert-marketplace',
})

assert.equal(typeof ctx.registeredTool?.execute, 'function', 'tool must be registered')
assert.equal(commands.length, 1, 'command must be registered')
assert.equal(commands[0]?.name, 'bazaar')

const tool = ctx.registeredTool!
const connector = JSON.parse(await tool.execute({ action: 'connector' }, { agent })) as Record<
  string,
  unknown
>
assert.equal(connector.action, 'connector')
assert.equal(connector.subaction, 'list')
assert.equal(typeof connector.catalogTotal, 'number')
assert.equal(typeof connector.connectedCount, 'number')
assert.equal(JSON.stringify(connector).includes('accessToken'), false)

const selected = JSON.parse(
  await tool.execute(
    { action: 'expert', expertId: 'ai-agent-engineer', provider: 'workbuddy' },
    { agent },
  ),
) as { applied: boolean; expert: { id: string; displayName: string } }
assert.equal(selected.applied, true)
assert.equal(selected.expert.id, 'ai-agent-engineer')
assert.equal(typeof selected.expert.displayName, 'string')
assert.equal(selected.expert.displayName, '程枢')
assert.equal(
  sections.some((section) => section.name.startsWith('bazaar:expert:')),
  true,
)
assert.equal(
  providers.some((provider) => provider.name.startsWith('bazaar-expert-')),
  true,
)

const skills = JSON.parse(await tool.execute({ action: 'skills' }, { agent })) as {
  global: Array<{ name: string }>
  expert: Array<{ name: string }>
}
assert.equal(skills.global.length, 2)
assert.equal(
  skills.expert.some((skill) => skill.name === 'agent-craft'),
  true,
)

const marketView = JSON.parse(
  await tool.execute({ action: 'market', query: '逆向' }, { agent }),
) as {
  source: string
  marketTotal: number
  publicTotal?: number
  localTotal?: number
  matched?: number
  portalAvailable?: boolean
  warning?: string
  items: Array<{
    id: string
    profession?: string
    installed?: boolean
    plugin?: string
    source?: string
  }>
}
if (marketView.source === 'portal') {
  assert.equal(marketView.marketTotal >= 10000, true)
  const reverseItem = marketView.items.find((item) => item.id === 'ex_QvM298ih8T8g')
  assert.equal(reverseItem?.profession, '软件逆向分析工程师')
  assert.equal(
    reverseItem?.installed,
    true,
    JSON.stringify({
      plugin: reverseItem?.plugin,
      localTotal: marketView.localTotal,
      sample: marketView.items
        .slice(0, 3)
        .map((item) => [item.id, item.plugin, item.source, item.installed]),
    }),
  )
} else {
  assert.equal(marketView.source, 'cos')
  assert.equal(typeof marketView.marketTotal, 'number')
  assert.equal(Array.isArray(marketView.items), true)
  assert.equal(marketView.items.length > 0, true, '快照也必须能列出专家，空列表说明回落路径断了')
  if (marketView.portalAvailable === true) {
    assert.equal(typeof marketView.warning, 'string', '门户可用但实时取数失败时必须带 warning')
  }
}

const reverse = JSON.parse(
  await tool.execute(
    { action: 'expert', expertId: 'rea-reverse-engineer', provider: 'workbuddy' },
    { agent },
  ),
) as {
  applied: boolean
  expert: { id: string; displayName: string }
  skills: { expertNames: string[] }
}
assert.equal(reverse.applied, true)
assert.equal(reverse.expert.id, 'rea-reverse-engineer')
assert.equal(reverse.expert.displayName, 'REA 逆向功能分析专家')
assert.equal(reverse.skills.expertNames.includes('rea-analysis'), true)

const cleared = JSON.parse(await tool.execute({ action: 'off' }, { agent })) as {
  applied: boolean
  expert: unknown
}
assert.equal(cleared.applied, false)
assert.equal(cleared.expert, null)
assert.equal(fiberDisposed >= 1, true)
assert.equal(sections.length, 0)
assert.equal(providers.length, 0)

console.log(
  JSON.stringify(
    {
      ok: true,
      tool: tool.name,
      command: commands[0]?.name,
      connector: {
        installed: connector.installed,
        accounts: connector.accountCount,
        usable: connector.usableAccountCount,
      },
      selectedExpert: selected.expert.id,
      selectedSkills: skills.expert.map((skill) => skill.name),
      market: {
        source: marketView.source,
        publicTotal: marketView.publicTotal,
        localTotal: marketView.localTotal,
        matched: marketView.matched,
        portalAvailable: marketView.portalAvailable,
      },
      reverseExpert: reverse.expert.displayName,
      cleared: cleared.applied === false,
      fiberDisposed,
    },
    null,
    2,
  ),
)
