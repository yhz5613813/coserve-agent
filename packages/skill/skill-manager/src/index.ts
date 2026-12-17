/**
 * User skill management over the `skillManager` Remote: list, install from a
 * ZIP archive or folder upload, and remove skills under `<coserveHome>/skills`,
 * the user root that `@deepseek-ai/dsh-skill-filesystem` scans. The skill
 * registry learns of every change through that provider's watcher.
 * @module @deepseek-ai/dsh-skill-manager
 */

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type Schema from '@deepseek-ai/schemastery'
import { resolveCoserveHome } from '@deepseek-ai/dsh-home-paths'
import { isSkillName, parseSkillDocument, type SkillDocument } from '@deepseek-ai/dsh-skill'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
// Typert-generated ./typert and ./remote artifacts import Zod at runtime.
import type {} from 'zod'
import { readUpload, type UploadLimits } from './upload.ts'
import type {
  ManagedSkill, SkillInstallRequest, SkillInstallResult, SkillList, SkillManagerErrorCode, SkillManagerFailure,
  SkillRemoveResult,
} from './types.ts'

export type * from './types.ts'

const MiB = 1024 * 1024

/** Skill manager configuration. */
export interface Config extends UploadLimits {
  /** DeepSeek Harness home; defaults to `$COSERVE_HOME` or `~/.coserve`, as in `dsh-skill-filesystem`. */
  coserveHome?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** User skill management under `<coserveHome>/skills`. */
    skillManager: SkillManager
  }
}

function failure(code: SkillManagerErrorCode, message: string): SkillManagerFailure {
  return { ok: false, code, message }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Owner of the user skill root; one install or removal runs at a time. Remote method names carry the
 * `Skill` suffix because the Client namespace service already owns `install` and `remove` members.
 */
export class SkillManager extends TypertRemoteService {
  static Config: Schema<Config> = z.object({
    coserveHome: z.string(),
    maxFiles: z.natural().min(1).default(500),
    maxTotalBytes: z.natural().min(1).default(16 * MiB),
    maxFileBytes: z.natural().min(1).default(8 * MiB),
    maxArchiveBytes: z.natural().min(1).default(16 * MiB),
  })

  /** Absolute path of the user skill root. */
  readonly root: string
  /** Staging and trash directories beside the root: skill discovery never scans them, and renames stay on one volume. */
  private readonly staging: string
  private readonly limits: UploadLimits
  private queue: Promise<void> = Promise.resolve()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'skillManager')
    this.root = join(resolveCoserveHome(config.coserveHome), 'skills')
    this.staging = join(dirname(this.root), '.skill-staging')
    this.limits = {
      maxFiles: config.maxFiles,
      maxTotalBytes: config.maxTotalBytes,
      maxFileBytes: config.maxFileBytes,
      maxArchiveBytes: config.maxArchiveBytes,
    }
  }

  /**
   * List the direct children of the user skill root that skill discovery reads:
   * directories, and flat `.md` files, including symbolic links to either.
   * Dot-prefixed children, such as `.system`, are skipped. Invalid entries are
   * listed with the reason.
   * @returns the root path and its entries sorted by name; an absent root lists none.
   */
  @Remote
  async listSkills(): Promise<SkillList> {
    let dirents: Dirent[]
    try {
      dirents = await readdir(this.root, { withFileTypes: true })
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { root: this.root, skills: [] }
      throw error
    }
    const skills: ManagedSkill[] = []
    for (const dirent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (dirent.name.startsWith('.')) continue
      const skill = await this.inspect(dirent)
      if (skill !== undefined) skills.push(skill)
    }
    return { root: this.root, skills }
  }

  /**
   * Install one skill from an uploaded ZIP archive or folder. The upload must hold
   * `SKILL.md` at its root or under its single top-level directory, which is
   * stripped; the frontmatter `name` names the installation directory. Files are
   * staged in a fresh directory beside the root and renamed into place; a
   * replacement moves the old directory aside first and restores it if the
   * rename fails.
   * @param request - the upload and whether an installed skill of the same name may be replaced.
   * @returns the installed skill, or an expected user error with nothing written.
   */
  @Remote
  async installSkill(request: SkillInstallRequest): Promise<SkillInstallResult> {
    return await this.serial(async () => {
      const upload = readUpload(request.source, this.limits)
      if (!upload.ok) return upload
      const { name, description, files, bytes } = upload.skill
      const target = join(this.root, name)
      const existing = await lstatOrUndefined(target)
      if (existing !== undefined && request.replace !== true) return { ...failure('EXISTS', `a skill named "${name}" is already installed`), name }
      await mkdir(this.root, { recursive: true })
      await mkdir(this.staging, { recursive: true })
      const stage = await mkdtemp(join(this.staging, 'install-'))
      try {
        for (const [path, content] of files) {
          await mkdir(dirname(join(stage, path)), { recursive: true })
          await writeFile(join(stage, path), content, { flag: 'wx' })
        }
        if (existing === undefined) await rename(stage, target)
        else await this.swap(stage, target)
      } catch (error) {
        await rm(stage, { recursive: true, force: true })
        throw error
      }
      this.ctx.emit('skill-manager/changed', { entry: name, change: existing === undefined ? 'installed' : 'replaced' })
      return { ok: true, name, description, files: files.size, bytes, replaced: existing !== undefined }
    })
  }

  /**
   * Remove one direct child of the user skill root: a skill directory, a flat
   * `<name>.md` file, or a symbolic link, which is unlinked without touching its
   * target. The entry is renamed aside first, then deleted without following
   * symbolic links.
   * @param entry - a skill name, or a skill name with a `.md` suffix for a flat skill.
   * @returns success, `UNSAFE_PATH` for a name outside the skill-name rule, or `NOT_FOUND`.
   */
  @Remote
  async removeSkill(entry: string): Promise<SkillRemoveResult> {
    return await this.serial(async () => {
      const flat = entry.endsWith('.md')
      if (!isSkillName(flat ? entry.slice(0, -3) : entry)) return failure('UNSAFE_PATH', `"${entry}" is not a skill entry name`)
      const target = join(this.root, entry)
      const info = await lstatOrUndefined(target)
      if (info === undefined || !(info.isSymbolicLink() || (flat ? info.isFile() : info.isDirectory()))) {
        return failure('NOT_FOUND', `no skill entry "${entry}" under ${this.root}`)
      }
      const trash = await this.trashPath()
      await rename(target, trash)
      await this.discard(trash)
      this.ctx.emit('skill-manager/changed', { entry, change: 'removed' })
      return { ok: true }
    })
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation)
    // Each caller receives its own outcome; the queue only orders the next operation after it.
    this.queue = run.then(() => undefined, (_error: unknown) => undefined)
    return run
  }

  private async trashPath(): Promise<string> {
    await mkdir(this.staging, { recursive: true })
    return join(this.staging, `trash-${randomUUID()}`)
  }

  private async swap(stage: string, target: string): Promise<void> {
    const trash = await this.trashPath()
    await rename(target, trash)
    try {
      await rename(stage, target)
    } catch (error) {
      await rename(trash, target)
      throw error
    }
    await this.discard(trash)
  }

  /** Delete a renamed-aside entry after its operation committed; a failure leaves an unscanned directory beside the root and is logged. */
  private async discard(trash: string): Promise<void> {
    try {
      await rm(trash, { recursive: true, force: true })
    } catch (error) {
      this.ctx.logger.warn(`skill-manager: could not delete ${trash}; delete it manually: ${String(error)}`)
    }
  }

  private async inspect(dirent: Dirent): Promise<ManagedSkill | undefined> {
    const path = join(this.root, dirent.name)
    const flat = dirent.name.endsWith('.md')
    let kind: 'directory' | 'file' | undefined = dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : undefined
    let linkError: string | undefined
    if (dirent.isSymbolicLink()) {
      try {
        const target = await stat(path)
        kind = target.isDirectory() ? 'directory' : target.isFile() ? 'file' : undefined
      } catch (error) {
        kind = flat ? 'file' : 'directory'
        linkError = `cannot follow symbolic link: ${String(error)}`
      }
    }
    if (kind === undefined || (kind === 'file' && !flat)) return undefined
    const skillPath = kind === 'directory' ? join(path, 'SKILL.md') : path
    let counted = { bytes: 0, files: 0 }
    let read: { readonly skill: SkillDocument } | { readonly error: string } = { error: linkError ?? '' }
    if (linkError === undefined) {
      try {
        counted = await countFiles(path, kind)
        const document = parseSkillDocument(await readFile(skillPath, 'utf8'))
        read = document.ok ? { skill: document.skill } : { error: `${basename(skillPath)}: ${document.message}` }
      } catch (error) {
        read = { error: errorCode(error) === 'ENOENT' ? `${basename(skillPath)} not found` : `cannot read ${dirent.name}: ${String(error)}` }
      }
    }
    const base = { entry: dirent.name, path: skillPath, ...counted }
    return 'skill' in read
      ? { ...base, name: read.skill.name, description: read.skill.description, valid: true }
      : { ...base, name: flat ? dirent.name.slice(0, -3) : dirent.name, description: '', valid: false, error: read.error }
  }
}

/** Count regular files and their bytes, descending real directories only; symbolic links below the entry are skipped. */
async function countFiles(path: string, kind: 'directory' | 'file'): Promise<{ bytes: number; files: number }> {
  if (kind === 'file') return { bytes: (await stat(path)).size, files: 1 }
  let bytes = 0
  let files = 0
  const pending = [path]
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    for (const child of await readdir(directory, { withFileTypes: true })) {
      const childPath = join(directory, child.name)
      if (child.isDirectory()) pending.push(childPath)
      else if (child.isFile()) {
        bytes += (await lstat(childPath)).size
        files += 1
      }
    }
  }
  return { bytes, files }
}

export default SkillManager
