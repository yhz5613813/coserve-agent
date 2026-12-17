import { lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { zipSync } from 'fflate'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import type { SkillInstallSource } from '../src/index.ts'
import { archive, folder, skillMd, startManager, tempHome } from './fixtures.ts'

const posixOnly = it.skipIf(process.platform === 'win32')

function rawArchive(bytes: Uint8Array): SkillInstallSource {
  return { kind: 'archive', fileName: 'raw.zip', data: Buffer.from(bytes).toString('base64') }
}

/** Overwrite the uncompressed size of the only central-directory entry. */
function withDeclaredSize(zip: Uint8Array, size: number): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  for (let offset = zip.byteLength - 22; offset >= 0; offset--) {
    if (view.getUint32(offset, true) === 0x02014b50) {
      view.setUint32(offset + 24, size, true)
      return zip
    }
  }
  throw new Error('central directory entry not found')
}

describe('skillManager Remote surface', () => {
  it('marks list, install, and remove as Remote methods on the skillManager namespace', async () => {
    const { manager } = await startManager()
    expect(remoteMethods(manager).map(marker => marker.method).sort()).toEqual(['installSkill', 'listSkills', 'removeSkill'])
  })
})

describe('install', () => {
  it('installs an archive with SKILL.md at its root under the frontmatter name and announces it', async () => {
    const { manager, root, changes } = await startManager()
    const result = await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('pdf-tools'), 'scripts/run.py': 'print(1)\n' }, 'whatever.zip') })
    const bytes = skillMd('pdf-tools').length + 'print(1)\n'.length
    expect(result).toEqual({ ok: true, name: 'pdf-tools', description: 'Describes pdf-tools.', files: 2, bytes, replaced: false })
    expect(await readFile(join(root, 'pdf-tools', 'scripts', 'run.py'), 'utf8')).toBe('print(1)\n')
    expect(changes).toEqual([{ entry: 'pdf-tools', change: 'installed' }])
    expect((await readdir(root)).filter(name => name.startsWith('.'))).toEqual([])
    expect(((await stat(join(root, 'pdf-tools', 'scripts', 'run.py'))).mode & 0o111)).toBe(0)
  })

  it('strips one GitHub-style top-level directory and ignores macOS and Windows residue', async () => {
    const { manager, root } = await startManager()
    const result = await manager.installSkill({ source: archive({
      'repo-main/SKILL.md': skillMd('git-helper'),
      'repo-main/ref/a.txt': 'A',
      'repo-main/.DS_Store': 'x',
      '__MACOSX/repo-main/._SKILL.md': 'x',
      'repo-main/ref/Thumbs.db': 'x',
    }) })
    expect(result).toMatchObject({ ok: true, name: 'git-helper', files: 2 })
    expect((await readdir(join(root, 'git-helper'))).sort()).toEqual(['SKILL.md', 'ref'])
    expect(await readdir(join(root, 'git-helper', 'ref'))).toEqual(['a.txt'])
  })

  it('reads a backslash in an archive entry name as a folder separator, as Windows PowerShell 5.1 writes it', async () => {
    const { manager, root } = await startManager()
    const result = await manager.installSkill({ source: archive({
      'page-added\\': '',
      'page-added\\SKILL.md': skillMd('page-added'),
      'page-added\\ref\\a.txt': 'A',
    }) })
    expect(result).toMatchObject({ ok: true, name: 'page-added', files: 2 })
    expect(await readFile(join(root, 'page-added', 'ref', 'a.txt'), 'utf8')).toBe('A')
  })

  it('still rejects an archive entry whose backslash path escapes, names a drive, or repeats another entry', async () => {
    const { manager, home } = await startManager()
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('slip'), '..\\outside.txt': 'x' }) }))
      .toMatchObject({ ok: false, code: 'UNSAFE_PATH', message: 'path "../outside.txt" has a ".." segment' })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('drive'), 'C:\\x.txt': 'x' }) }))
      .toMatchObject({ ok: false, code: 'UNSAFE_PATH' })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('twice'), 'ref/a.txt': '1', 'ref\\a.txt': '2' }) }))
      .toEqual({ ok: false, code: 'UNSAFE_PATH', message: 'path "ref/a.txt" appears more than once, ignoring letter case' })
    expect(await readdir(home)).toEqual([])
  })

  it('installs a folder upload whose paths start with the chosen folder name', async () => {
    const { manager, root } = await startManager()
    const result = await manager.installSkill({ source: folder({ 'My Folder/SKILL.md': skillMd('folder-skill'), 'My Folder/ref/x.txt': 'x' }) })
    expect(result).toMatchObject({ ok: true, name: 'folder-skill', files: 2, bytes: skillMd('folder-skill').length + 1 })
    expect(await readFile(join(root, 'folder-skill', 'ref', 'x.txt'), 'utf8')).toBe('x')
  })

  it('names what was found when SKILL.md is missing', async () => {
    const { manager, root } = await startManager()
    expect(await manager.installSkill({ source: archive({ 'a/SKILL.md': skillMd('a'), 'b/SKILL.md': skillMd('b'), 'notes.txt': 'n' }) })).toEqual({
      ok: false, code: 'NO_SKILL_MD', found: ['a/', 'b/', 'notes.txt'],
      message: 'no SKILL.md at the top level or in a single top-level folder; found a/, b/, notes.txt',
    })
    expect(await manager.installSkill({ source: folder({ 'skills/one/SKILL.md': skillMd('one'), 'skills/readme.md': 'r' }) }))
      .toMatchObject({ ok: false, code: 'NO_SKILL_MD', found: ['skills/one/', 'skills/readme.md'] })
    expect(await manager.installSkill({ source: archive({ 'skill.md': skillMd('lower') }) })).toMatchObject({ code: 'NO_SKILL_MD', found: ['skill.md'] })
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects SKILL.md frontmatter the registry would ignore, with the exact reason', async () => {
    const { manager } = await startManager()
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': '---\nname: no-description\n---\nBody\n' }) })).toEqual({
      ok: false, code: 'INVALID_FRONTMATTER', message: 'SKILL.md: frontmatter requires name and description',
    })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': 'No frontmatter\n' }) })).toMatchObject({ code: 'INVALID_FRONTMATTER', message: 'SKILL.md: missing YAML frontmatter' })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': '---\nname: x\ndescription: [unclosed\n---\n' }) })).toMatchObject({ code: 'INVALID_FRONTMATTER' })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('Bad Name') }) })).toEqual({
      ok: false, code: 'INVALID_NAME', message: 'SKILL.md: invalid skill name "Bad Name"',
    })
  })

  it.each([
    ['../evil.txt', 'has a ".." segment'],
    ['a/../../evil.txt', 'has a ".." segment'],
    ['./SKILL.md', 'has a "." segment'],
    ['/etc/passwd', 'is absolute'],
    ['a\\b.txt', 'contains a backslash'],
    ['C:/x.txt', 'contains a colon or drive letter'],
    ['a//b.txt', 'has an empty segment'],
    ['dir/x\u0001.txt', 'contains a control character'],
    ['dir/what?.txt', 'contains a character Windows file names cannot hold'],
    ['a<b>.txt', 'contains a character Windows file names cannot hold'],
    ['CON', 'uses the reserved Windows device name "CON"'],
    ['dir/nul.txt', 'uses the reserved Windows device name "nul.txt"'],
    ['LPT9.md', 'uses the reserved Windows device name "LPT9.md"'],
    ['dir./x.txt', 'has segment "dir." ending in a dot or space'],
    ['x.txt ', 'has segment "x.txt " ending in a dot or space'],
    [`${'d/'.repeat(100)}x`, 'is longer than 200 characters'],
  ])('rejects the unsafe path %j before writing', async (path, reason) => {
    const { manager, home } = await startManager()
    const result = await manager.installSkill({ source: folder({ 'SKILL.md': skillMd('safe'), [path]: 'x' }) })
    expect(result).toMatchObject({ ok: false, code: 'UNSAFE_PATH' })
    expect(result.ok ? '' : result.message).toContain(reason)
    expect(await readdir(home)).toEqual([])
  })

  it('rejects a zip-slip entry without writing outside the root', async () => {
    const { manager, home } = await startManager()
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('slip'), '../../outside.txt': 'x' }) })).toMatchObject({ code: 'UNSAFE_PATH' })
    expect(await readdir(home)).toEqual([])
    await expect(lstat(join(home, '..', 'outside.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects paths that differ only by letter case', async () => {
    const { manager } = await startManager()
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': skillMd('dup'), 'a.txt': '1', 'A.TXT': '2' }) }))
      .toEqual({ ok: false, code: 'UNSAFE_PATH', message: 'path "A.TXT" appears more than once, ignoring letter case' })
  })

  it('rejects names that differ only by Unicode normalization and paths used as both a file and a folder', async () => {
    const { manager, home } = await startManager()
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': skillMd('clash'), 'café.txt': '1', 'café.txt': '2' }) }))
      .toEqual({ ok: false, code: 'UNSAFE_PATH', message: 'path "café.txt" appears more than once, ignoring letter case' })
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': skillMd('clash'), 'a': '1', 'a/b.txt': '2' }) }))
      .toEqual({ ok: false, code: 'UNSAFE_PATH', message: 'path "a/b.txt" is used as both a file and a folder' })
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': skillMd('clash'), 'a/b.txt': '2', 'a': '1' }) }))
      .toEqual({ ok: false, code: 'UNSAFE_PATH', message: 'path "a" is used as both a file and a folder' })
    expect(await manager.installSkill({ source: folder({ 'top': '1', 'top/SKILL.md': skillMd('clash') }) }))
      .toMatchObject({ code: 'UNSAFE_PATH' })
    expect(await readdir(home)).toEqual([])
  })

  it('applies the file-count, per-file, total, and archive limits at their exact values', async () => {
    const { manager } = await startManager({ maxFiles: 2, maxFileBytes: 70, maxTotalBytes: 100, maxArchiveBytes: 400 })
    const md = skillMd('lim', 'd', 'b')
    expect(md.length).toBe(36)
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': md, 'x': 'x'.repeat(64) }) })).toMatchObject({ ok: true, bytes: 100 })
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': md, 'x': 'x', 'y': 'y' }) }))
      .toEqual({ ok: false, code: 'TOO_MANY_FILES', message: 'the upload holds more than 2 files' })
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': md, 'x': 'x'.repeat(71) }) }))
      .toEqual({ ok: false, code: 'TOO_LARGE', message: 'file "x" exceeds 70 bytes' })
    expect(await manager.installSkill({ source: folder({ 'SKILL.md': md, 'x': 'x'.repeat(65) }) }))
      .toEqual({ ok: false, code: 'TOO_LARGE', message: 'the files exceed 100 bytes in total' })
    expect(await manager.installSkill({ source: rawArchive(new Uint8Array(401)) }))
      .toEqual({ ok: false, code: 'TOO_LARGE', message: 'archive "raw.zip" exceeds 400 bytes' })
  })

  it('rejects a compression bomb by its declared size before inflating it', async () => {
    const { manager } = await startManager({ maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 })
    const bomb = zipSync({ 'SKILL.md': new TextEncoder().encode(skillMd('bomb')), 'zeros.bin': new Uint8Array(64 * 1024 * 1024) })
    expect(bomb.byteLength).toBeLessThan(1024 * 1024)
    expect(await manager.installSkill({ source: rawArchive(bomb) }))
      .toEqual({ ok: false, code: 'TOO_LARGE', message: 'file "zeros.bin" exceeds 1048576 bytes' })
  })

  it('rejects an entry whose inflated bytes exceed or fall short of its declared size', async () => {
    const { manager, root } = await startManager({ maxFileBytes: 4096, maxTotalBytes: 4096 })
    const text = skillMd('liar', 'd', 'x'.repeat(2000))
    // Inflation stops at the admitted 100 bytes; the checksum exposes the rest of the stream.
    const understated = withDeclaredSize(zipSync({ 'SKILL.md': new TextEncoder().encode(text) }), 100)
    expect(await manager.installSkill({ source: rawArchive(understated) }))
      .toEqual({ ok: false, code: 'INVALID_ARCHIVE', message: 'archive "raw.zip" entry "SKILL.md" fails its CRC-32 check' })
    const overstated = withDeclaredSize(zipSync({ 'SKILL.md': new TextEncoder().encode(text) }), 3000)
    expect(await manager.installSkill({ source: rawArchive(overstated) }))
      .toEqual({ ok: false, code: 'INVALID_ARCHIVE', message: 'archive "raw.zip" entry "SKILL.md" does not match its declared size' })
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports empty uploads, unreadable archives, and invalid base64', async () => {
    const { manager } = await startManager()
    expect(await manager.installSkill({ source: archive({ 'dir/': new Uint8Array(0), '.DS_Store': 'x' }) })).toEqual({ ok: false, code: 'EMPTY', message: 'the upload holds no files' })
    expect(await manager.installSkill({ source: folder({}) })).toMatchObject({ code: 'EMPTY' })
    expect(await manager.installSkill({ source: rawArchive(new TextEncoder().encode('not a zip at all')) })).toMatchObject({ code: 'INVALID_ARCHIVE' })
    expect(await manager.installSkill({ source: { kind: 'archive', fileName: 'x.zip', data: 'abc' } })).toEqual({ ok: false, code: 'INVALID_ENCODING', message: 'archive "x.zip" is not base64' })
    expect(await manager.installSkill({ source: { kind: 'files', files: [{ path: 'SKILL.md', data: '@@@@' }] } }))
      .toEqual({ ok: false, code: 'INVALID_ENCODING', message: 'file "SKILL.md" is not base64' })
  })

  it('refuses an existing name unless replacement is requested, then replaces the whole directory', async () => {
    const { manager, root, changes } = await startManager()
    await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('same', 'Old.'), 'old.txt': 'old' }) })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('same', 'New.') }) }))
      .toEqual({ ok: false, code: 'EXISTS', message: 'a skill named "same" is already installed', name: 'same' })
    expect(await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('same', 'New.'), 'new.txt': 'new' }), replace: true }))
      .toMatchObject({ ok: true, description: 'New.', replaced: true })
    expect((await readdir(join(root, 'same'))).sort()).toEqual(['SKILL.md', 'new.txt'])
    expect((await readdir(root)).sort()).toEqual(['same'])
    expect(changes.map(change => change.change)).toEqual(['installed', 'replaced'])
  })

  it('runs concurrent installs of one name one after another', async () => {
    const { manager } = await startManager()
    const source = archive({ 'SKILL.md': skillMd('race') })
    const results = await Promise.all([manager.installSkill({ source }), manager.installSkill({ source })])
    expect(results.map(result => result.ok ? 'ok' : result.code)).toEqual(['ok', 'EXISTS'])
  })
})

describe('list', () => {
  it('lists an absent root as empty', async () => {
    const { manager, root } = await startManager()
    expect(await manager.listSkills()).toEqual({ root, skills: [] })
  })

  it('lists valid and invalid entries the way discovery reads them and skips dot entries and other files', async () => {
    const { manager, root } = await startManager()
    await mkdir(join(root, '.system', 'hidden'), { recursive: true })
    await writeFile(join(root, '.system', 'hidden', 'SKILL.md'), skillMd('hidden'))
    await mkdir(join(root, 'good', 'ref'), { recursive: true })
    await writeFile(join(root, 'good', 'SKILL.md'), skillMd('good-name', 'Good.'))
    await writeFile(join(root, 'good', 'ref', 'a.txt'), 'abc')
    await mkdir(join(root, 'no-skill'))
    await mkdir(join(root, 'broken'))
    await writeFile(join(root, 'broken', 'SKILL.md'), '---\nname: Broken\ndescription: d\n---\n')
    await writeFile(join(root, 'flat.md'), skillMd('flat'))
    await writeFile(join(root, 'notes.txt'), 'ignored')
    const listed = await manager.listSkills()
    expect(listed.skills).toEqual([
      { entry: 'broken', name: 'broken', description: '', path: join(root, 'broken', 'SKILL.md'), valid: false, error: 'SKILL.md: invalid skill name "Broken"', bytes: 36, files: 1 },
      { entry: 'flat.md', name: 'flat', description: 'Describes flat.', path: join(root, 'flat.md'), valid: true, bytes: skillMd('flat').length, files: 1 },
      { entry: 'good', name: 'good-name', description: 'Good.', path: join(root, 'good', 'SKILL.md'), valid: true, bytes: skillMd('good-name', 'Good.').length + 3, files: 2 },
      { entry: 'no-skill', name: 'no-skill', description: '', path: join(root, 'no-skill', 'SKILL.md'), valid: false, error: 'SKILL.md not found', bytes: 0, files: 0 },
    ])
  })

  posixOnly('follows a symbolic link entry but not links inside a skill, and lists a broken link as invalid', async () => {
    const { manager, root } = await startManager()
    const outside = await tempHome()
    await mkdir(join(outside, 'linked'), { recursive: true })
    await writeFile(join(outside, 'linked', 'SKILL.md'), skillMd('linked'))
    await mkdir(root, { recursive: true })
    await symlink(join(outside, 'linked'), join(root, 'linked'))
    await symlink(outside, join(outside, 'linked', 'loop'))
    await symlink(join(outside, 'missing'), join(root, 'dangling'))
    const listed = await manager.listSkills()
    expect(listed.skills.map(({ entry, valid, files }) => ({ entry, valid, files }))).toEqual([
      { entry: 'dangling', valid: false, files: 0 },
      { entry: 'linked', valid: true, files: 1 },
    ])
    expect(listed.skills[0]?.error).toMatch(/^cannot follow symbolic link: /)
  })
})

describe('remove', () => {
  it('removes a skill directory or a flat file and announces it', async () => {
    const { manager, root, changes } = await startManager()
    await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('gone') }) })
    await writeFile(join(root, 'flat.md'), skillMd('flat'))
    expect(await manager.removeSkill('gone')).toEqual({ ok: true })
    expect(await manager.removeSkill('flat.md')).toEqual({ ok: true })
    expect(await readdir(root)).toEqual([])
    expect(changes.slice(1)).toEqual([{ entry: 'gone', change: 'removed' }, { entry: 'flat.md', change: 'removed' }])
  })

  it.each(['../x', 'a/b', 'Bad Name', '.system', '', 'x.txt'])('refuses the non-skill name %j', async (entry) => {
    const { manager } = await startManager()
    expect(await manager.removeSkill(entry)).toEqual({ ok: false, code: 'UNSAFE_PATH', message: `"${entry}" is not a skill entry name` })
  })

  it('reports a missing entry or one of the wrong kind as not found', async () => {
    const { manager, root } = await startManager()
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'plain'), 'not a directory')
    await mkdir(join(root, 'dir.md'))
    expect(await manager.removeSkill('missing')).toEqual({ ok: false, code: 'NOT_FOUND', message: `no skill entry "missing" under ${root}` })
    expect(await manager.removeSkill('plain')).toMatchObject({ code: 'NOT_FOUND' })
    expect(await manager.removeSkill('dir.md')).toMatchObject({ code: 'NOT_FOUND' })
  })

  posixOnly('never follows symbolic links while deleting', async () => {
    const { manager, root } = await startManager()
    const outside = await tempHome()
    await writeFile(join(outside, 'keep.txt'), 'keep')
    await manager.installSkill({ source: archive({ 'SKILL.md': skillMd('with-link') }) })
    await symlink(outside, join(root, 'with-link', 'outside'))
    await mkdir(join(outside, 'target'))
    await writeFile(join(outside, 'target', 'SKILL.md'), skillMd('target'))
    await symlink(join(outside, 'target'), join(root, 'linked'))
    expect(await manager.removeSkill('with-link')).toEqual({ ok: true })
    expect(await manager.removeSkill('linked')).toEqual({ ok: true })
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('keep')
    expect(await readFile(join(outside, 'target', 'SKILL.md'), 'utf8')).toBe(skillMd('target'))
    expect(await readdir(root)).toEqual([])
  })
})
