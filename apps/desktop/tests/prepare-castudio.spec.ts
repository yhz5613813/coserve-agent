import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { internalCatpartSource, stageCAStudioResources, stageCatpartScripts } from '../scripts/prepare-castudio.ts'

const source = resolve(import.meta.dirname, '../../../castudio')
let staged: string
beforeEach(() => {
  staged = mkdtempSync(join(tmpdir(), 'castudio-scripts-'))
  mkdirSync(join(staged, 'scripts'))
})
afterEach(() => rmSync(staged, { recursive: true, force: true }))

it('stages only the Studio solid and explicit surface modules beside the server', () => {
  stageCatpartScripts(source, staged)
  const expected = [
    'experimental-catpart',
    ...['datums', 'datums_design', 'datums_layout', 'datums_part', 'datums_reader'].map(name => 'b33_' + name),
    ...['brep', 'closed_solid', 'design', 'extended', 'face_solid', 'fillet', 'intersection_solid', 'model', 'native_reference', 'outline', 'outline_source', 'placement', 'pockets',
      'preview', 'rect', 'shaft', 'relations', 'relations_design',
      'relations_writer', 'revision', 'round', 'sheet_geometry', 'sheet_part', 'sheet_source', 'solid_edits',
      'spline_basis', 'spline_carrier', 'spline_design', 'spline_relations', 'spline_revision', 'spline_stream',
      'step', 'step_solid', 'step_topology', 'upper', 'writer'].map(name => 'independent_' + name),
  ].map(name => name + '.py').sort()
  expect(readdirSync(join(staged, 'scripts')).sort()).toEqual(expected)
  for (const name of expected) {
    expect(readFileSync(join(staged, 'scripts', name)).equals(readFileSync(join(source, 'scripts', name)))).toBe(true)
  }
})

it('includes transitive local imports of the panel writer, including function-local imports', () => {
  stageCatpartScripts(source, staged)
  const scripts = join(staged, 'scripts')
  const entry = 'experimental-catpart.py'
  // Only the CLI reads edited splines or regenerates sheets.
  const labOnly = new Set(['independent_spline_edits',
    'independent_spline_update', 'independent_spline_seams'])
  const required = new Set([entry])
  for (const file of required) {
    const code = readFileSync(join(scripts, file), 'utf8')
    for (const match of code.matchAll(/^\s*(?:from|import)\s+((?:b33_|independent_)\w+)/gm)) {
      const name = match[1]!
      if (file === entry && labOnly.has(name)) continue
      required.add(name + '.py')
    }
  }
  expect(readdirSync(scripts).sort()).toEqual([...required].sort())
})

it('rejects missing scripts and directory links into external trees', () => {
  const alternate = join(staged, 'alternate')
  mkdirSync(join(alternate, 'scripts'), { recursive: true })
  expect(() => stageCatpartScripts(alternate, staged)).toThrow(/experimental-catpart\.py/)
  symlinkSync(join(source, 'scripts'), join(alternate, 'scripts', 'experimental-catpart.py'), 'junction')
  expect(() => stageCatpartScripts(alternate, staged)).toThrow(/regular CATPart script/)
})

it('keeps the offline writer, its layout data and the external plugin out of ordinary builds', () => {
  const frontend = join(staged, 'dist')
  mkdirSync(frontend)
  const output = join(staged, 'app', 'resources', 'castudio')
  stageCAStudioResources(source, output, frontend, internalCatpartSource(source, {}))
  expect(existsSync(join(output, 'server', 'experimental-catpart.ts'))).toBe(true)
  expect(readdirSync(join(output, 'scripts')).sort()).toEqual(['install_native_plugin.py', 'setup-cad-env.mjs'])
  expect(existsSync(join(output, 'resources', 'catpart'))).toBe(false)
  expect(existsSync(join(output, 'bundled-plugins'))).toBe(false)
  const incomplete = join(staged, 'incomplete')
  mkdirSync(incomplete)
  writeFileSync(join(incomplete, 'catre'), 'not a source directory')
  expect(() => stageCAStudioResources(source, join(staged, 'internal'), frontend, incomplete)).toThrow(/regular directory/)
})

it.each([
  { DSH_PACKAGING_PRESET: 'test' },
  { DSH_PACKAGING_PRESET: 'production' },
  { DSH_DESKTOP_UNSIGNED: '0' },
  { DSH_DESKTOP_AUTO_UPDATE_ENV: 'production' },
])('excludes internal writer inputs from %j releases', env => {
  expect(internalCatpartSource(source, env)).toBeUndefined()
  expect(() => internalCatpartSource(source, { ...env, COSERVE_INTERNAL_CATPART: '1' })).toThrow(/release preset/)
  expect(() => internalCatpartSource(source, { ...env, COSERVE_INTERNAL_CATPART_DIR: source })).toThrow(/release preset/)
})

it('builds the independent writer from project resources for internal Desktop only', () => {
  const frontend = join(staged, 'dist')
  const output = join(staged, 'internal')
  mkdirSync(frontend)
  const bundle = internalCatpartSource(source, { COSERVE_INTERNAL_CATPART: '1' })!
  expect(internalCatpartSource(source, { COSERVE_INTERNAL_CATPART: '0' })).toBeUndefined()
  expect(internalCatpartSource(source, { COSERVE_INTERNAL_CATPART_DIR: bundle })).toBe(bundle)
  stageCAStudioResources(source, output, frontend, bundle)
  const revision = readFileSync(join(bundle, 'REVISION'), 'utf8').trim()
  const writer = join(output, 'resources', 'catpart', revision)
  for (const file of ['LICENSE', 'REVISION', 'catre/__init__.py']) {
    expect(readFileSync(join(writer, file))).toEqual(readFileSync(join(bundle, file)))
  }
  const notice = readFileSync(join(writer, 'PROVENANCE.txt'), 'utf8')
  expect(notice).toContain(revision)
  expect(notice).toContain('only the dimension reader')
  const reader = readFileSync(join(writer, 'catre/r21_trial.py'), 'utf8')
  expect([...reader.matchAll(/^def (\w+)\(/gm)].map(match => match[1])).toEqual(['require', 'node', 'dimensions'])
  expect(reader).not.toMatch(/catpart\.rewrite|template_required|plan_rewrite/)
  expect(existsSync(join(output, 'scripts', 'experimental-catpart.py'))).toBe(true)
  expect(existsSync(join(output, 'scripts', 'CATPART-SOURCES.txt'))).toBe(true)
  expect(existsSync(join(output, 'bundled-plugins'))).toBe(false)
})
