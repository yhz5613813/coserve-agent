/** Stage the bundled CAStudio service that packaged Desktop builds ship as resources/castudio. */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { desktopTargetPlatform, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { packagingStep } from './packaging-step.mjs'
import { resolveNpmRegistry } from './desktop-release-environment.mjs'
import { checkCAStudioService } from './castudio-service-check.mjs'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')
const BUILD_PATHS = resolveDesktopTargetBuildPaths()
const STAGED = BUILD_PATHS.castudio
const SOURCE = process.env.COSERVE_CASTUDIO_SOURCE_DIR ?? resolve(REPOSITORY_ROOT, 'castudio')
const NODE = join(BUILD_PATHS.electron, process.platform === 'win32' ? 'electron.exe' : 'Electron.app/Contents/MacOS/Electron')

/** Files the staged service reads at runtime; everything else stays in the source checkout. */
const STAGED_ENTRIES = ['server', 'shared', 'resources', 'dist', 'src/scene/vendor', 'src/scene/changes.ts', 'src/scene/requirements.ts', 'src/scene/measurements.ts', 'package.json', 'package-lock.json'] as const

// Studio resolves the writer relative to server/experimental-catpart.ts.
// The internal build uses the project's pinned files. The CATIA plugin stays external.
const CATPART_REVISION = '08ee0785dff2818c22aef735969b19c8c355eb3d'
// Approved internal source ZIP, including REVISION, LICENSE and PROVENANCE.txt.
const CATPART_SUBSET_SHA256 = '64be40c92b270705e27e56378b87dc2d6d267990a696cfcc1b8e6199e160e33d'
const CATPART_SCRIPTS = [
  'experimental-catpart.py',
  'b33_datums.py', 'b33_datums_design.py', 'b33_datums_layout.py', 'b33_datums_part.py', 'b33_datums_reader.py',
  'independent_brep.py', 'independent_closed_solid.py', 'independent_design.py', 'independent_model.py', 'independent_placement.py',
  'independent_extended.py', 'independent_face_solid.py', 'independent_fillet.py', 'independent_intersection_solid.py',
  'independent_native_reference.py', 'independent_outline.py', 'independent_outline_source.py',
  'independent_rect.py', 'independent_shaft.py',
  'independent_pockets.py', 'independent_preview.py', 'independent_round.py', 'independent_step.py', 'independent_step_solid.py', 'independent_step_topology.py',
  'independent_upper.py', 'independent_writer.py', 'independent_relations.py', 'independent_relations_design.py',
  'independent_relations_writer.py', 'independent_revision.py',
  'independent_solid_edits.py', // The panel uses solid_names when publishing linked dimensions.
  // Static planes, cylinders and full-domain Bézier/B-spline faces.
  'independent_sheet_geometry.py', 'independent_sheet_part.py', 'independent_sheet_source.py',
  'independent_spline_basis.py', 'independent_spline_carrier.py', 'independent_spline_design.py',
  'independent_spline_revision.py', 'independent_spline_stream.py', 'independent_spline_relations.py',
] as const

export function stageCatpartScripts(source: string, staged: string): void {
  const scripts = join(source, 'scripts')
  if (!lstatSync(scripts).isDirectory()) throw new Error(`Expected a regular scripts directory: ${scripts}`)
  for (const name of CATPART_SCRIPTS) {
    const file = join(scripts, name)
    if (!lstatSync(file).isFile()) throw new Error(`Expected a regular CATPart script: ${file}`)
    copyFileSync(file, join(staged, 'scripts', name))
  }
}

// Import closure of the pinned writer. A checkout can also contain unrelated research scripts.
const INTERNAL_CATPART_MODULES = {
  catre: [
    '__init__', 'advanced', 'api', 'archive', 'assembly', 'axis_constraints', 'block_check',
    'body_modes', 'bore56', 'centered', 'centering', 'cgm_check', 'cgm_circle', 'cgm_pad',
    'check_document', 'check_k1', 'circle_check', 'construct', 'container', 'counterbore',
    'curved_display', 'design', 'display', 'display_mesh', 'document', 'edge_ref', 'face_support',
    'fillet', 'fillet_geom', 'fillet_spec', 'foundation', 'graph', 'hole_fields', 'hole_links',
    'hole_spec', 'incidence', 'indexed', 'k1', 'k13', 'k18', 'k19', 'k4', 'k5', 'k59_edit',
    'k59_measure', 'lineage', 'links', 'mixed_geometry', 'model', 'mounting', 'mounting_io', 'pocket',
    'position', 'position20', 'position68', 'preview', 'product', 'profile_guard', 'properties', 'q2',
    'r21_trial', 'radius', 'regenerate', 'results', 'scope', 'sections', 'sketch_dimension',
    'sketch_plane', 'spec_stream', 'thread65', 'through63', 'z1',
  ],
  tools: [
    'bore56', 'bridge49', 'di54', 'guard76', 'hole58', 'k13', 'k14', 'k15', 'k16', 'k18', 'k19', 'k511',
    'k59', 'key80', 'lineage70', 'mixed55', 'pocket73', 'rebind81', 'replay59', 'replay63', 'replay64',
    'roster48', 'solver77', 'table61', 'update57',
  ],
}

/** Select the in-tree subset only for internal builds. Keep explicit checkouts supported. */
export function internalCatpartSource(source: string, env: NodeJS.ProcessEnv): string | undefined {
  const release = env.DSH_PACKAGING_PRESET !== undefined || env.DSH_DESKTOP_UNSIGNED === '0' ||
    env.DSH_DESKTOP_AUTO_UPDATE_ENV?.trim() === 'production'
  if (release &&
    (env.COSERVE_INTERNAL_CATPART === '1' || env.COSERVE_INTERNAL_CATPART_DIR !== undefined)) {
    throw new Error('Internal CATPart sources cannot be used with desktop release presets, signed builds or production updates')
  }
  if (env.COSERVE_INTERNAL_CATPART_DIR !== undefined) return env.COSERVE_INTERNAL_CATPART_DIR
  if (env.COSERVE_INTERNAL_CATPART === '1') return resolve(source, 'resources', 'catpart', CATPART_REVISION)
  return undefined
}

/** Copy only the reviewed internal Python subset and its upstream notices. */
function stageInternalCatpart(source: string, resources: string): void {
  if (!isAbsolute(source) || !lstatSync(source).isDirectory()) throw new Error('Expected an absolute internal CATPart directory')
  const files = ['REVISION', 'LICENSE', 'PROVENANCE.txt']
  for (const [directory, modules] of Object.entries(INTERNAL_CATPART_MODULES)) {
    const path = join(source, directory)
    if (!lstatSync(path).isDirectory()) throw new Error(`Expected a regular directory: ${path}`)
    for (const name of modules) files.push(directory + '/' + name + '.py')
  }
  // Sort POSIX paths. Frame each raw payload with its name and decimal byte length.
  const digest = createHash('sha256')
  const contents = new Map<string, Buffer>()
  for (const file of files.sort()) {
    if (!lstatSync(join(source, file)).isFile()) throw new Error(`Expected a regular internal CATPart file: ${file}`)
    const bytes = readFileSync(join(source, file))
    digest.update(file + '\0' + bytes.length + '\0').update(bytes)
    contents.set(file, bytes)
  }
  if (digest.digest('hex') !== CATPART_SUBSET_SHA256) {
    throw new Error(`Unapproved internal CATPart source or notices for ${CATPART_REVISION}`)
  }
  // The pinned upstream file also contains an unrelated template editor.
  // Six modules import its dimension reader. Ship only that reader and its
  // helpers, after checking the original source and licence byte for byte.
  const trial = 'catre/r21_trial.py'
  const original = contents.get(trial)!.toString('utf8')
  const start = original.indexOf('def require(')
  const end = original.indexOf('def anchors(')
  if (start < 0 || end <= start) throw new Error('Unexpected CATPart dimension reader')
  contents.set(trial, Buffer.from([
    '"""Modified by CoServe. Readback only, extracted from MLYengineering/catre r21_trial.py (Apache-2.0)."""',
    'from .construct import Block',
    'from .graph import decode',
    'from .block_check import line_points',
    '',
    original.slice(start, end).trimEnd(),
    '',
  ].join('\n')))
  const provenance = contents.get('PROVENANCE.txt')!.toString('utf8')
  contents.set('PROVENANCE.txt', Buffer.from(provenance.replace(
    'All Python files are unmodified Git blobs at the matching upstream paths.',
    'CoServe retained only the dimension reader in catre/r21_trial.py. Other Python files are unmodified upstream blobs.',
  )))
  const target = join(resources, 'catpart', CATPART_REVISION)
  for (const directory of ['catre', 'tools']) mkdirSync(join(target, directory), { recursive: true })
  for (const [file, bytes] of contents) writeFileSync(join(target, file), bytes, { flag: 'wx' })
}

function npmCli(): string {
  const candidate = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (!existsSync(candidate)) throw new Error(`desktop castudio: npm CLI not found beside ${process.execPath}`)
  return candidate
}

function npmEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // A dependency may ship a shrinkwrap pinned to another mirror; the staged runtime must still
  // resolve every tarball from the configured registry, so replace lockfile hosts outright.
  const env: NodeJS.ProcessEnv = {
    ...environment, npm_config_registry: resolveNpmRegistry(environment),
    npm_config_replace_registry_host: 'always',
  }
  const nodeBin = dirname(process.execPath)
  const pathKey = Object.keys(env).find(name => name.toLowerCase() === 'path') ?? 'PATH'
  env[pathKey] = `${nodeBin}${delimiter}${env[pathKey] ?? ''}`
  return env
}

function run(command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: 'inherit', windowsHide: true })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`desktop castudio: ${command} ${args.join(' ')} exited with ${String(code)}`))
    })
  })
}

const npm = (args: readonly string[], cwd: string) => run(process.execPath, [npmCli(), ...args], { cwd, env: npmEnvironment(process.env) })

/**
 * npm installs every @esbuild platform package a lockfile records; the staged
 * bundle only ever runs on the selected target, so drop the other binaries.
 */
function pruneEsbuildPlatforms(nodeModules: string, keep: string): number {
  let removed = 0
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(directory, entry.name)
      if (entry.name === '@esbuild') {
        for (const platform of readdirSync(path)) {
          if (platform === keep) continue
          rmSync(join(path, platform), { recursive: true, force: true })
          removed += 1
        }
        continue
      }
      visit(path)
    }
  }
  visit(nodeModules)
  return removed
}

/** Vendored pip-installable package dirs the optional-env installer needs (`pip install --no-deps <dir>`). */
const PARAMETRIC_PACKAGES = ['castudio-runtime'] as const
const PARAMETRIC_PACKAGE_FILES = ['pyproject.toml', 'README.md', 'LICENSE'] as const
/** Vendored official cadflow wheel directory; the installer runs `pip install --no-deps <wheel>`. */
const CADFLOW_WHEEL_DIR = 'cadflow-wheel'

/**
 * Stage the vendored parametric-CAD inputs the optional-env installer needs
 * and drop the retired SimpleCADAPI tree and the superseded pure-Python
 * cadflow-py checkout. `castudio-runtime` is a real package dir (build residue
 * pruned, top-level names only so the real `castudio_runtime/build`
 * subpackage survives); `cadflow-wheel` ships as a flat `.whl` plus notices.
 */
function stageParametricPackages(stagedResources: string, sourceResources: string): void {
  rmSync(join(stagedResources, 'simplecadapi'), { recursive: true, force: true })
  rmSync(join(stagedResources, 'cadflow-py'), { recursive: true, force: true })
  const wheelDir = join(stagedResources, CADFLOW_WHEEL_DIR)
  const wheels = existsSync(wheelDir) ? readdirSync(wheelDir).filter(name => name.endsWith('.whl')) : []
  if (wheels.length !== 1) throw new Error(`desktop castudio: expected exactly one .whl under ${wheelDir}, found ${wheels.length}; staging aborted`)
  for (const name of PARAMETRIC_PACKAGES) {
    const staged = join(stagedResources, name)
    const source = join(sourceResources, name)
    for (const file of PARAMETRIC_PACKAGE_FILES) {
      if (!existsSync(join(source, file))) throw new Error(`desktop castudio: expected ${join(source, file)} for the ${name} install; staging aborted`)
    }
    for (const artifact of ['build', 'dist', '.eggs']) rmSync(join(staged, artifact), { recursive: true, force: true })
    for (const entry of readdirSync(staged)) {
      if (entry.endsWith('.egg-info')) rmSync(join(staged, entry), { recursive: true, force: true })
    }
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === '__pycache__') rmSync(path, { recursive: true, force: true })
          else visit(path)
        }
      }
    }
    visit(staged)
  }
}

/**
 * Copy service files into a new directory for full builds or offline overlays.
 * @param sourceRoot - CAStudio checkout with the first-party Python helpers.
 * @param staged - New resources/castudio directory, without node_modules.
 * @param dist - Built Studio frontend for this checkout.
 * @param internalCatpart - Explicitly selected internal-only licensed source subset.
 */
export function stageCAStudioResources(sourceRoot: string, staged: string, dist = join(sourceRoot, 'dist'), internalCatpart?: string): void {
  mkdirSync(dirname(staged), { recursive: true })
  mkdirSync(staged)
  for (const entry of STAGED_ENTRIES) {
    const source = entry === 'dist' ? dist : join(sourceRoot, entry)
    if (!existsSync(source)) throw new Error(`desktop castudio: expected ${source} after build; staging aborted`)
    cpSync(source, join(staged, entry), {
      recursive: true,
      filter: path => basename(path) !== '__pycache__' && !(entry === 'resources' && basename(path).toLowerCase() === 'catpart'),
    })
  }
  // The optional parametric-CAD env installer runs only on user request.
  mkdirSync(join(staged, 'scripts'))
  copyFileSync(join(sourceRoot, 'scripts', 'setup-cad-env.mjs'), join(staged, 'scripts', 'setup-cad-env.mjs'))
  copyFileSync(join(sourceRoot, 'scripts', 'install_native_plugin.py'), join(staged, 'scripts', 'install_native_plugin.py'))
  stageParametricPackages(join(staged, 'resources'), join(sourceRoot, 'resources'))
  // The offline writer includes observed V5 layout data. Ship the entire
  // implementation only with the explicitly selected internal subset.
  if (internalCatpart !== undefined) {
    stageInternalCatpart(internalCatpart, join(staged, 'resources'))
    stageCatpartScripts(sourceRoot, staged)
    copyFileSync(join(sourceRoot, 'scripts', 'CATPART-SOURCES.txt'), join(staged, 'scripts', 'CATPART-SOURCES.txt'))
  }
}

async function stageSource(): Promise<void> {
  process.stdout.write(`desktop castudio: registry ${resolveNpmRegistry(process.env)} (npm_config_registry=${process.env.npm_config_registry ?? ''}, replace=${process.env.npm_config_replace_registry_host ?? ''})\n`)
  if (!existsSync(join(SOURCE, 'package.json')) || !existsSync(join(SOURCE, 'server', 'index.ts'))) {
    throw new Error(`desktop castudio: CAStudio source ${SOURCE} is missing package.json or server/index.ts; set COSERVE_CASTUDIO_SOURCE_DIR`)
  }
  if (!existsSync(NODE)) throw new Error(`desktop castudio: prepared Electron runtime missing at ${NODE}; run prepare:runtime first`)
  // Command-line config outranks any inherited npm_config_* environment, so the staged install
  // always resolves from the registry this build selected, never from a mirror baked into the
  // environment or into a dependency's shrinkwrap.
  const registryArgs = [`--registry=${resolveNpmRegistry(process.env)}`, '--replace-registry-host=always'] as const
  if (!existsSync(join(SOURCE, 'node_modules'))) await npm(['ci', ...registryArgs], SOURCE)
  await npm(['run', 'build'], SOURCE)
  rmSync(STAGED, { recursive: true, force: true })
  stageCAStudioResources(SOURCE, STAGED, join(SOURCE, 'dist'), internalCatpartSource(SOURCE, process.env))
  await npm(['ci', '--omit=dev', ...registryArgs], STAGED)
  const lock = JSON.parse(readFileSync(join(STAGED, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: string }>
  }
  const tsxVersion = lock.packages?.['node_modules/tsx']?.version
  if (tsxVersion === undefined) throw new Error('desktop castudio: package-lock.json does not pin tsx')
  // `npm ci --omit=dev` leaves the omitted devDependencies as version-less nodes in npm's ideal
  // tree, so adding one more package re-resolves their peers (vite via @vitejs/plugin-react) and
  // fails with ERESOLVE. The staged tree is a runtime bundle, not a develop install: skipping peer
  // resolution installs exactly the pinned tsx without pulling that dev graph in for checking.
  await npm(['install', '--no-save', '--package-lock=false', '--no-audit', '--no-fund', '--legacy-peer-deps', ...registryArgs, `tsx@${tsxVersion}`], STAGED)
  const stagedTsx = JSON.parse(readFileSync(join(STAGED, 'node_modules', 'tsx', 'package.json'), 'utf8')) as { version?: string }
  if (stagedTsx.version !== tsxVersion) {
    throw new Error(`desktop castudio: staged tsx ${String(stagedTsx.version)} does not match locked ${tsxVersion}`)
  }
  const target = desktopTargetPlatform(resolveDesktopBuildTarget())
  const pruned = pruneEsbuildPlatforms(join(STAGED, 'node_modules'), `${target.platform}-${target.arch}`)
  if (pruned > 0) process.stdout.write(`desktop castudio: removed ${pruned} non-target @esbuild platform packages\n`)
}

async function main(): Promise<void> {
  const runDir = process.env.DSH_DESKTOP_PACKAGING_RUN_DIR
  await packagingStep(runDir, 'prepare:castudio', stageSource)
  await packagingStep(runDir, 'castudio:verify', () => checkCAStudioService({ serviceDirectory: STAGED, node: NODE }))
  process.stdout.write(`desktop castudio: staged ${STAGED} from ${SOURCE}\n`)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) await main()
