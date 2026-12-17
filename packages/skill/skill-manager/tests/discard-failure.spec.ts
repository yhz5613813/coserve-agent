import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { archive, skillMd, startManager } from './fixtures.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    // The renamed-aside copy cannot be deleted, as when another process holds one of its files open on Windows.
    rm: async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (path.includes('trash-')) throw Object.assign(new Error('EBUSY: simulated delete failure'), { code: 'EBUSY' })
      await actual.rm(path, options)
    },
  }
})

describe('a renamed-aside copy that cannot be deleted', () => {
  it('stays outside the scanned root, so a replaced skill remains the only skill of its name', async () => {
    const { manager, home, root } = await startManager()
    await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('keep', 'Original.') }) })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('keep', 'New.') }), replace: true })).toMatchObject({ ok: true, replaced: true })
    expect(await readdir(root)).toEqual(['keep'])
    expect(await readFile(join(root, 'keep', 'SKILL.md'), 'utf8')).toContain('New.')
    expect(await readdir(join(home, '.skill-staging'))).toHaveLength(1)
    expect(await manager.listSkills()).toMatchObject({ skills: [{ entry: 'keep', description: 'New.', valid: true }] })
  })

  it('stays outside the scanned root after a removal', async () => {
    const { manager, home, root } = await startManager()
    await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('gone') }) })
    expect(await manager.removeSkill('gone')).toEqual({ ok: true })
    expect(await readdir(root)).toEqual([])
    expect(await readdir(join(home, '.skill-staging'))).toHaveLength(1)
    expect(await manager.listSkills()).toEqual({ root, skills: [] })
  })
})
