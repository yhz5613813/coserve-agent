/**
 * Real composition: the skill registry, the filesystem provider over a temporary
 * harness home, the `skill` tool, and the skill manager boot from a cordis.yml
 * through the Loader. A skill installed through the manager reaches the catalog
 * through the provider's watcher alone and loads through the `skill` tool; its
 * removal takes it out of the catalog again.
 */

import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { provideWorkingDirectoryFixture, unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as SkillFileSystem from '@deepseek-ai/dsh-skill-filesystem'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SkillManager from '../src/index.ts'
import { archive, skillMd } from './fixtures.ts'

let home: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

async function boot(): Promise<{ ctx: Context; home: string }> {
  // Discovery reports real paths; macOS temp directories sit behind a /var symbolic link.
  home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-skill-manager-loader-')))
  const configPath = join(home, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-tool-executor-native'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-skill'",
    "- name: '@deepseek-ai/dsh-skill-filesystem'",
    '  config:',
    `    coserveHome: ${JSON.stringify(join(home, '.coserve'))}`,
    `    agentsHome: ${JSON.stringify(join(home, '.coserve-agents'))}`,
    '    watchStabilityThresholdMs: 20',
    '    watchPollIntervalMs: 20',
    "- name: '@deepseek-ai/dsh-tool-skill'",
    "- name: '@deepseek-ai/dsh-skill-manager'",
    '  config:',
    `    coserveHome: ${JSON.stringify(join(home, '.coserve'))}`,
    '',
  ].join('\n'))
  const ctx = context = new Context()
  provideWorkingDirectoryFixture(ctx, home)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-skill', SkillRegistry],
    ['@deepseek-ai/dsh-skill-filesystem', SkillFileSystem],
    ['@deepseek-ai/dsh-tool-skill', ToolSkill],
    ['@deepseek-ai/dsh-skill-manager', SkillManager],
  ])
  ctx.loader.internal = {
    version: 'v2',
    loadCache: new Map(),
    register() { throw new Error('unexpected register') },
    getOrCreateModuleJob() { throw new Error('unexpected module job') },
    resolveSync() { throw new Error('unexpected resolution') },
    load() { throw new Error('unexpected load') },
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`Unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  }
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  const inactive = [...ctx.loader.entries()].filter(entry => entry.fiber?.state !== FiberState.ACTIVE).map(entry => entry.options.name)
  expect(inactive).toEqual([])
  return { ctx, home }
}

function agentIn(cwd: string): Agent {
  const id = SessionId('skill-manager-composition')
  return {
    ctx: new Context(),
    id,
    options: {},
    session: Session.create(id, [], { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd, isSeeded: false }),
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => { throw new Error('unused') },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

async function catalogNames(ctx: Context): Promise<string[]> {
  return (await ctx.skills.list()).map(skill => skill.name)
}

describe('skill manager in a real Loader composition', () => {
  it('installs a skill the registry discovers and the skill tool loads, then removes it from the catalog', async () => {
    const { ctx, home } = await boot()
    const manager = ctx.get('skillManager')
    if (manager === undefined) throw new Error('skillManager service missing')
    expect(manager.root).toBe(join(home, '.coserve', 'skills'))
    expect(await catalogNames(ctx)).toEqual([])

    const installed = await manager.installSkill({ source: archive({ 'repo-main/SKILL.md': skillMd('composed-skill', 'Composed.', 'Composed body.') }) })
    expect(installed).toMatchObject({ ok: true, name: 'composed-skill' })
    await expect.poll(() => catalogNames(ctx), { timeout: 10_000 }).toEqual(['composed-skill'])
    expect(await ctx.skills.list()).toMatchObject([{ name: 'composed-skill', source: 'user-dsh', path: join(home, '.coserve', 'skills', 'composed-skill', 'SKILL.md') }])

    // The pipeline reads `ctx.tools`, which only a Context declaring the injection exposes.
    let toolsCtx!: Context
    await ctx.plugin(Object.assign((inner: Context) => { toolsCtx = inner }, { inject: ['tools'] }))
    const result = await executeToolFixture(toolsCtx, {
      signal: new AbortController().signal,
      callId: ToolCallId('load-composed'),
      name: 'skill',
      arguments: { name: 'composed-skill' },
      agent: agentIn(home),
    })
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('Composed body.')

    expect(await manager.removeSkill('composed-skill')).toEqual({ ok: true })
    await expect.poll(() => catalogNames(ctx), { timeout: 10_000 }).toEqual([])
  })
})
