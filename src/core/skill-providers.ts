/**
 * Session-scoped skill providers.
 *
 * Two kinds of provider are installed through `agent.ctx`, both agent-scoped:
 *
 *   bazaar-expert-<providerId>-<gen>   rank 200   skills shipped by that library's expert
 *   bazaar-filter-<gen>               rank 1000  shadows every global skill and flips
 *                                                invocation flags for the session selection
 *
 * The generation suffix lets a switch mount the new child plugin before the old
 * one is disposed, so a failed switch leaves the previous persona intact. The
 * provider id is part of the expert provider name because one session can hold
 * one expert per library at the same time; the global filter stays single
 * because the global scope is not per library.
 *
 * The native `dsh-tool-skill` consumer reads the catalog with `scope: agent`,
 * so every provider here is visible to that agent only. No global skill file is
 * touched and no `skill` tool is shadowed.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { parseSkillFrontmatter } from './skill-install.js'

const EXPERT_RANK = 200
const MARKET_RANK = 250
const FILTER_RANK = 1000
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export interface SkillInvocationPolicy {
  modelInvocable: boolean
  userInvocable: boolean
}

const HIDDEN: Readonly<SkillInvocationPolicy> = Object.freeze({
  modelInvocable: false,
  userInvocable: false,
})

export interface ExpertSkillItem {
  name: string
  description: string
  whenToUse?: string
  content?: string
  path?: string
  root?: string
  invocation?: SkillInvocationPolicy
}

export interface MarketSkillRef {
  slug: string
  providerId: string
  name: string
  displayName?: string
  description?: string
  root: string
}

export interface SkillPartition {
  expertNames?: string[]
  globalMode?: 'all' | 'selected'
  globalNames?: string[]
}

export interface GlobalSkillSelection {
  globalMode: 'all' | 'selected'
  globalNames?: string[]
  expertNames?: string[]
}

export interface SkillProviderControl {
  invalidate: () => void
}

export interface SkillCandidateLocator {
  name: string
}

export interface SkillCandidate {
  name: string
  description?: string
  whenToUse?: string
  invocation?: Readonly<SkillInvocationPolicy>
  source?: string
  provider?: string
  namespace?: string
  path?: string
  resourceBase?: { kind: 'directory'; path: string | undefined }
  rank: number
  locator: SkillCandidateLocator
  [key: string]: unknown
}

export interface SkillDetail {
  name: string
  description?: string
  whenToUse?: string
  content?: string
  path?: string
  resourceBase?: { kind: 'directory'; path: string | undefined }
  invocation?: Readonly<SkillInvocationPolicy>
  source?: string
  provider?: string
  namespace?: string
  [key: string]: unknown
}

export interface SkillProviderListOptions {
  cwd?: string
  signal?: AbortSignal
}

export interface SkillProviderListResult {
  candidates: SkillCandidate[]
  complete: boolean
}

export interface SkillProvider {
  name: string
  list: (options?: SkillProviderListOptions) => Promise<SkillProviderListResult>
  get: (
    candidate: SkillCandidateLocator,
    options?: SkillProviderListOptions,
  ) => Promise<SkillDetail | undefined>
}

export interface AgentSkillsRegistry {
  registerProvider: (factory: (control: SkillProviderControl) => SkillProvider) => unknown
}

export interface AgentSkillContext {
  skills: AgentSkillsRegistry
}

export interface GlobalSkillEntry {
  name: string
  description?: string
  invocation?: SkillInvocationPolicy
  [key: string]: unknown
}

export interface GlobalSkillSnapshot {
  skills: GlobalSkillEntry[]
  complete: boolean
}

export interface GlobalSkillsRegistry {
  snapshot?: (options: {
    cwd?: string
    signal?: AbortSignal
    scope?: undefined
  }) => Promise<GlobalSkillSnapshot>
  get?: (
    name: string,
    options: { cwd?: string; signal?: AbortSignal; scope?: undefined },
  ) => Promise<SkillDetail | undefined>
  [key: string]: unknown
}

function nameSet(names: unknown): Set<string> {
  return new Set(
    Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [],
  )
}

/**
 * Host skill catalog only accepts ASCII slug names (`lower-case-hyphen`).
 * Doubao's expert skills are Chinese display names, so we keep the original
 * name for the partition/enabled check (and UI) while exposing a stable slug
 * to the host provider catalog. Without this, selecting a Doubao expert makes
 * the whole turn fail with `invalid skill name`.
 */
function hostSkillName(name: unknown, index: number): string {
  const text = typeof name === 'string' ? name.trim() : ''
  if (SKILL_NAME.test(text)) return text
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (ascii !== '' && SKILL_NAME.test(ascii)) return ascii
  return 'expert-skill-' + String(index + 1)
}

function selectedSet(mode: unknown, names: unknown): Set<string> | undefined {
  if (mode !== 'selected') return undefined
  return nameSet(names)
}

/**
 * Publish one library's expert skills to this agent.
 *
 * Returns a callback that invalidates the provider catalog after a selection change.
 */
export function installExpertSkillProvider(
  ctx: AgentSkillContext,
  expertSkills: ExpertSkillItem[] | null | undefined,
  partition: SkillPartition | null | undefined,
  providerId: string,
  suffix = '0',
): () => void {
  if (!Array.isArray(expertSkills) || expertSkills.length === 0) return () => {}
  const providerName = `bazaar-expert-${providerId}-${suffix}`
  const namespace = `bazaar.expert.${providerId}`
  const entries = expertSkills.map((skill, index) => ({
    skill,
    name: hostSkillName(skill.name, index),
  }))
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  let invalidate = (): void => {}

  const provider: SkillProvider = {
    name: providerName,
    async list() {
      const enabled = nameSet(partition?.expertNames)
      return {
        candidates: entries.map((entry) => ({
          name: entry.name,
          description: entry.skill.description,
          whenToUse: entry.skill.whenToUse,
          invocation: enabled.has(entry.skill.name)
            ? (entry.skill.invocation ?? { modelInvocable: true, userInvocable: true })
            : HIDDEN,
          source: 'custom',
          provider: providerName,
          namespace,
          path: entry.skill.path,
          resourceBase: { kind: 'directory', path: entry.skill.root },
          rank: EXPERT_RANK,
          locator: { name: entry.name },
        })),
        complete: true,
      }
    },
    async get(candidate) {
      const entry = byName.get(candidate.name)
      if (entry === undefined) return undefined
      if (!nameSet(partition?.expertNames).has(entry.skill.name)) return undefined
      const skill = entry.skill
      return {
        name: entry.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        content:
          typeof skill.content === 'string' ? skill.content : String(skill.description ?? ''),
        path: skill.path,
        resourceBase: { kind: 'directory', path: skill.root },
        invocation: skill.invocation ?? { modelInvocable: true, userInvocable: true },
        source: 'custom',
        provider: providerName,
        namespace,
      }
    },
  }

  ctx.skills.registerProvider((control) => {
    invalidate = control.invalidate
    return provider
  })

  return () => invalidate()
}

/**
 * 把当前会话启用的市场技能注入到当前 agent 作用域内。
 *
 * 与全局 `.dsh/skills/` 目录解耦：文件缓存在插件私有目录，列表通过 thunk
 * 动态读取会话状态，启用/停用后调用返回的刷新器即可在下一回合生效，无需重启宿主。
 */
export function installMarketSkillProvider(
  ctx: AgentSkillContext,
  getSkills: () => readonly MarketSkillRef[],
  suffix = '0',
): () => void {
  const providerName = `bazaar-market-skills-${suffix}`
  const namespace = 'bazaar.market'
  let invalidate = (): void => {}

  const resolveEntries = (): Array<{ skill: MarketSkillRef; name: string }> => {
    const raw = getSkills()
    if (!Array.isArray(raw) || raw.length === 0) return []
    const used = new Set<string>()
    return raw.map((skill, index) => {
      const base = hostSkillName(skill.slug || skill.name, index)
      let unique = base
      if (used.has(unique)) {
        const providerPart = hostSkillName(skill.providerId, index)
        unique = `${base}-${providerPart}`
      }
      let seq = 2
      while (used.has(unique)) {
        unique = `${base}-${String(seq)}`
        seq += 1
      }
      used.add(unique)
      return { skill, name: unique }
    })
  }

  const readSkillFile = async (root: string): Promise<{ text: string; filePath: string }> => {
    const filePath = path.join(root, 'SKILL.md')
    try {
      const text = await fs.readFile(filePath, 'utf8')
      return { text, filePath }
    } catch {
      return { text: '', filePath }
    }
  }

  const provider: SkillProvider = {
    name: providerName,
    async list() {
      const entries = resolveEntries()
      const candidates: SkillCandidate[] = await Promise.all(
        entries.map(async (entry) => {
          const { text, filePath } = await readSkillFile(entry.skill.root)
          const meta = text === '' ? null : parseSkillFrontmatter(text)
          const description =
            (meta?.description ?? '').trim() !== ''
              ? (meta?.description ?? '')
              : (entry.skill.description ?? entry.skill.displayName ?? entry.skill.name)
          return {
            name: entry.name,
            description,
            invocation: { modelInvocable: true, userInvocable: true },
            source: 'custom',
            provider: providerName,
            namespace,
            path: filePath,
            resourceBase: { kind: 'directory', path: entry.skill.root },
            rank: MARKET_RANK,
            locator: { name: entry.name },
          }
        }),
      )
      return { candidates, complete: true }
    },
    async get(candidate) {
      const entries = resolveEntries()
      const hit = entries.find((entry) => entry.name === candidate.name)
      if (hit === undefined) return undefined
      const { text, filePath } = await readSkillFile(hit.skill.root)
      const meta = text === '' ? null : parseSkillFrontmatter(text)
      const description =
        (meta?.description ?? '').trim() !== ''
          ? (meta?.description ?? '')
          : (hit.skill.description ?? hit.skill.displayName ?? hit.skill.name)
      return {
        name: hit.name,
        description,
        content: text !== '' ? text : description,
        path: filePath,
        resourceBase: { kind: 'directory', path: hit.skill.root },
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'custom',
        provider: providerName,
        namespace,
      }
    },
  }

  ctx.skills.registerProvider((control) => {
    invalidate = control.invalidate
    return provider
  })

  return () => invalidate()
}

/**
 * Shadow every skill in the global catalog with an agent-local candidate.
 *
 * - selected skill   -> keep the original invocation policy
 * - unselected skill -> both invocation flags false, so neither the model
 *                       catalog nor the `/name` gesture can see it
 *
 * `scope: undefined` reads the global layer only and avoids recursing into
 * this provider. The selection is the union of every library's partition:
 * a session with two libraries is in `selected` mode as soon as either one
 * narrowed its scope.
 */
export function installGlobalSkillFilter(
  ctx: AgentSkillContext,
  globalSkills: GlobalSkillsRegistry | null | undefined,
  selection:
    GlobalSkillSelection | (() => GlobalSkillSelection | null | undefined) | null | undefined,
  suffix = '0',
): () => void {
  if (globalSkills === undefined || globalSkills === null) {
    throw new Error('bazaar: global skill registry is unavailable')
  }
  const providerName = `bazaar-filter-${suffix}`
  const selectionOf = typeof selection === 'function' ? selection : () => selection
  let invalidate = (): void => {}

  const provider: SkillProvider = {
    name: providerName,
    async list(options) {
      if (typeof globalSkills.snapshot !== 'function') {
        throw new Error('bazaar: global skill registry snapshot is unavailable')
      }
      const snapshot = await globalSkills.snapshot({
        cwd: options?.cwd,
        signal: options?.signal,
        scope: undefined,
      })
      const current = selectionOf()
      const enabled = selectedSet(current?.globalMode, current?.globalNames)
      return {
        candidates: snapshot.skills.map((skill) => ({
          ...skill,
          rank: FILTER_RANK,
          locator: { name: skill.name },
          invocation: enabled === undefined || enabled.has(skill.name) ? skill.invocation : HIDDEN,
        })),
        complete: snapshot.complete,
      }
    },
    async get(candidate, options) {
      const current = selectionOf()
      const enabled = selectedSet(current?.globalMode, current?.globalNames)
      if (enabled !== undefined && !enabled.has(candidate.name)) return undefined
      if (typeof globalSkills.get !== 'function') {
        throw new Error('bazaar: global skill registry get is unavailable')
      }
      return globalSkills.get(candidate.name, {
        cwd: options?.cwd,
        signal: options?.signal,
        scope: undefined,
      })
    },
  }

  ctx.skills.registerProvider((control) => {
    invalidate = control.invalidate
    return provider
  })

  return () => invalidate()
}
