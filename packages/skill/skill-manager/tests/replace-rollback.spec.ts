import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { archive, skillMd, startManager } from './fixtures.ts'

const failingRename = vi.hoisted(() => ({ target: undefined as string | undefined }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      // Fail only the staged directory's move into place, after the old directory moved aside.
      if (failingRename.target !== undefined && to === failingRename.target && from.includes('install-')) {
        throw Object.assign(new Error('EPERM: simulated rename failure'), { code: 'EPERM' })
      }
      await actual.rename(from, to)
    },
  }
})

describe('replacement rollback', () => {
  it('restores the installed skill and removes the staging directory when the new directory cannot move into place', async () => {
    const { manager, root, changes } = await startManager()
    await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('keep', 'Original.'), 'old.txt': 'old' }) })
    failingRename.target = join(root, 'keep')
    await expect(manager.installSkill({ source: archive({ 'SKILL.md': skillMd('keep', 'New.') }), replace: true }))
      .rejects.toThrow('simulated rename failure')
    failingRename.target = undefined
    expect(await readdir(root)).toEqual(['keep'])
    expect(await readFile(join(root, 'keep', 'old.txt'), 'utf8')).toBe('old')
    expect(await manager.listSkills()).toMatchObject({ skills: [{ entry: 'keep', description: 'Original.', valid: true }] })
    expect(changes.map(change => change.change)).toEqual(['installed'])
  })
})
