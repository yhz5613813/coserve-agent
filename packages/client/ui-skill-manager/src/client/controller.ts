/**
 * The Skills page's state over the `skillManager` Remote: the listed user
 * skills, and one upload at a time from file selection through the Host's
 * decision, including the replace confirmation for an existing name.
 */
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ClientRemote, SkillInstallSource, SkillList, SkillManagerErrorCode } from '@deepseek-ai/dsh-api-remotes/client'
import { prepareArchive, prepareFolder, type PreparedUpload } from './upload.ts'

/** The `skillManager` Remote namespace the controller calls. */
export type SkillManagerRemote = ClientRemote['skillManager']

/** A failure to show: a Host code, or `REQUEST_FAILED` when the call itself failed. */
export interface SkillManagerError {
  readonly code: SkillManagerErrorCode | 'REQUEST_FAILED'
  /** The Host's English diagnostic, shown as detail. */
  readonly message?: string
  /** For `NO_SKILL_MD`: the top-level names found. */
  readonly found?: readonly string[]
}

/** The listed skills: the last good list survives a failed or running refresh. */
export interface CatalogState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly list: SkillList | undefined
}

/**
 * The single upload: `reading` encodes the selection, `installing` waits for the Host,
 * `confirm` holds an upload whose name is installed until the user replaces or cancels.
 */
export type UploadState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'reading' | 'installing'; readonly files: number; readonly bytes: number }
  | { readonly phase: 'confirm'; readonly name: string; readonly files: number; readonly bytes: number }
  | { readonly phase: 'installed'; readonly name: string; readonly replaced: boolean }
  | { readonly phase: 'failed'; readonly error: SkillManagerError }

/** Everything the page renders from the controller. */
export interface SkillManagerSnapshot {
  readonly catalog: CatalogState
  readonly upload: UploadState
}

const IDLE: UploadState = { phase: 'idle' }

/** An encoded upload with the counts its progress notice shows. */
interface PendingUpload {
  readonly source: SkillInstallSource
  readonly files: number
  readonly bytes: number
}

/** Owner of the page state; one instance lives while the current Peer may list skills. */
export class SkillManagerController {
  private readonly store = createSnapshotStore<SkillManagerSnapshot>({ catalog: { status: 'loading', list: undefined }, upload: IDLE })
  /** The page's observable state. */
  readonly state: ObservableSnapshot<SkillManagerSnapshot> = this.store
  private pending: PendingUpload | undefined
  private loads = 0
  private disposed = false

  /** @param remote - the `skillManager` Remote namespace. */
  constructor(private readonly remote: SkillManagerRemote) {}

  /**
   * Read the skill list; a later call supersedes an earlier one still running.
   * @returns resolution once this read settled or was superseded.
   */
  async load(): Promise<void> {
    const load = ++this.loads
    this.patch({ catalog: { ...this.store.getSnapshot().catalog, status: 'loading' } })
    let list: SkillList | undefined
    try {
      const result = await this.remote.listSkills()
      if (result.ok) list = result.value
    } catch (_error: unknown) {
      // A rejected call leaves the list unread; the page offers the same retry as a Remote failure.
    }
    if (this.disposed || load !== this.loads) return
    const previous = this.store.getSnapshot().catalog.list
    this.patch({ catalog: list === undefined ? { status: 'error', list: previous } : { status: 'ready', list } })
  }

  /**
   * Upload every file of a chosen folder.
   * @param files - the folder input's files with their relative paths.
   * @returns resolution once the Host decided or the selection failed the location check.
   */
  async addFolder(files: readonly File[]): Promise<void> {
    await this.add(files.length, files.reduce((sum, file) => sum + file.size, 0), () => prepareFolder(files))
  }

  /**
   * Upload one chosen ZIP archive.
   * @param file - the archive file.
   * @returns resolution once the Host decided or the archive failed the location check.
   */
  async addArchive(file: File): Promise<void> {
    await this.add(1, file.size, () => prepareArchive(file))
  }

  /**
   * Resend the upload waiting for confirmation with replacement allowed.
   * @returns resolution once the Host decided.
   */
  async confirmReplace(): Promise<void> {
    const pending = this.pending
    if (this.store.getSnapshot().upload.phase !== 'confirm' || pending === undefined) return
    await this.install(pending, true)
  }

  /** Clear a finished, failed, or unconfirmed upload; a running one is left alone. */
  dismissUpload(): void {
    const { phase } = this.store.getSnapshot().upload
    if (phase === 'reading' || phase === 'installing') return
    this.pending = undefined
    this.patch({ upload: IDLE })
  }

  /**
   * Remove one listed entry and read the list again.
   * @param entry - the entry name the list reported.
   * @returns `undefined` on success, otherwise the failure to show.
   */
  async remove(entry: string): Promise<SkillManagerError | undefined> {
    let error: SkillManagerError | undefined
    try {
      const result = await this.remote.removeSkill(entry)
      if (!result.ok) error = { code: 'REQUEST_FAILED', message: result.error.message }
      else if (!result.value.ok) error = { code: result.value.code, message: result.value.message }
    } catch (_error: unknown) {
      // A rejected call leaves the outcome unknown; the reread list shows what is installed.
      error = { code: 'REQUEST_FAILED' }
    }
    if (error?.code !== 'UNSAFE_PATH') void this.load()
    return error
  }

  /** Ignore results that settle after the page's access ended. */
  dispose(): void {
    this.disposed = true
  }

  private async add(files: number, bytes: number, prepare: () => Promise<PreparedUpload>): Promise<void> {
    const { phase } = this.store.getSnapshot().upload
    if (phase === 'reading' || phase === 'installing') return
    this.pending = undefined
    this.patch({ upload: { phase: 'reading', files, bytes } })
    let prepared: PreparedUpload
    try {
      prepared = await prepare()
    } catch (_error: unknown) {
      // A File that cannot be read (moved or permission revoked) never reached the Host.
      this.patch({ upload: { phase: 'failed', error: { code: 'REQUEST_FAILED' } } })
      return
    }
    if (this.disposed) return
    if (!prepared.ok) {
      this.patch({ upload: { phase: 'failed', error: prepared.code === 'NO_SKILL_MD' ? { code: prepared.code, found: prepared.found } : { code: prepared.code } } })
      return
    }
    await this.install({ source: prepared.source, files, bytes }, false)
  }

  private async install(upload: PendingUpload, replace: boolean): Promise<void> {
    this.patch({ upload: { phase: 'installing', files: upload.files, bytes: upload.bytes } })
    let next: UploadState
    try {
      const result = await this.remote.installSkill({ source: upload.source, ...replace ? { replace: true } : {} })
      if (!result.ok) next = { phase: 'failed', error: { code: 'REQUEST_FAILED', message: result.error.message } }
      else if (result.value.ok) next = { phase: 'installed', name: result.value.name, replaced: result.value.replaced }
      else if (result.value.code === 'EXISTS' && !replace) next = { phase: 'confirm', name: result.value.name ?? '', files: upload.files, bytes: upload.bytes }
      else next = { phase: 'failed', error: { code: result.value.code, message: result.value.message, ...result.value.found === undefined ? {} : { found: result.value.found } } }
    } catch (_error: unknown) {
      // A rejected call leaves the outcome unknown; the reread list below shows whether the skill landed.
      next = { phase: 'failed', error: { code: 'REQUEST_FAILED' } }
    }
    if (this.disposed) return
    this.pending = next.phase === 'confirm' ? upload : undefined
    this.patch({ upload: next })
    if (next.phase !== 'confirm') void this.load()
  }

  private patch(change: Partial<SkillManagerSnapshot>): void {
    this.store.set({ ...this.store.getSnapshot(), ...change })
  }
}
