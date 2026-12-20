/** Shared fixtures for skill-manager specs: temp homes, ZIP builders, and a started manager. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { zipSync, type Zippable } from 'fflate'
import SkillManager, { type Config, type SkillInstallSource, type SkillManagerChange } from '../src/index.ts'

const homes: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

/** Default limits used by specs that do not exercise a limit. */
export const LIMITS = { maxFiles: 500, maxTotalBytes: 16 * 1024 * 1024, maxFileBytes: 8 * 1024 * 1024, maxArchiveBytes: 16 * 1024 * 1024 }

/**
 * Create a temporary harness home removed after the spec.
 * @returns the home directory.
 */
export async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-skill-manager-'))
  homes.push(home)
  return home
}

/**
 * Start a manager over a fresh home.
 * @param limits - limit overrides.
 * @returns the manager, its home and root, and the change events it emitted.
 */
export async function startManager(
  limits: Partial<Config> = {},
): Promise<{ manager: SkillManager; home: string; root: string; changes: SkillManagerChange[] }> {
  const home = await tempHome()
  const ctx = new Context()
  contexts.push(ctx)
  const changes: SkillManagerChange[] = []
  ctx.on('skill-manager/changed', (change) => { changes.push(change) })
  await ctx.plugin(SkillManager, { ...LIMITS, ...limits, coserveHome: home })
  const manager = ctx.get('skillManager')
  if (manager === undefined) throw new Error('skillManager service missing')
  return { manager, home, root: join(home, 'skills'), changes }
}

/**
 * Render a SKILL.md document.
 * @param name - frontmatter name.
 * @param description - frontmatter description.
 * @param body - Markdown body.
 * @returns the document text.
 */
export function skillMd(name: string, description = `Describes ${name}.`, body = `Body of ${name}.`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

/**
 * Build an archive upload from text files.
 * @param files - relative paths and their text, or raw bytes.
 * @param fileName - archive display name.
 * @returns the archive source.
 */
export function archive(files: Record<string, string | Uint8Array>, fileName = 'skill.zip'): SkillInstallSource {
  const zippable: Zippable = {}
  for (const [path, content] of Object.entries(files)) zippable[path] = typeof content === 'string' ? new TextEncoder().encode(content) : content
  return { kind: 'archive', fileName, data: Buffer.from(zipSync(zippable)).toString('base64') }
}

/**
 * Build a folder upload from text files.
 * @param files - relative paths and their text.
 * @returns the files source.
 */
export function folder(files: Record<string, string>): SkillInstallSource {
  return { kind: 'files', files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text).toString('base64') })) }
}
