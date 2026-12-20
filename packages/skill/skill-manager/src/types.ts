/**
 * Wire types of the `skillManager` Remote and its change event.
 * @module @deepseek-ai/dsh-skill-manager/types
 */

/**
 * Expected user-error codes of the `skillManager` Remote:
 * - `NO_SKILL_MD`: no `SKILL.md` at the upload root or under its single top-level directory.
 * - `INVALID_FRONTMATTER`: `SKILL.md` lacks parseable frontmatter, `name`, `description`, or valid invocation fields.
 * - `INVALID_NAME`: the frontmatter `name` violates the skill-name rule.
 * - `UNSAFE_PATH`: an upload path or a removal name could escape or corrupt the skill directory.
 * - `TOO_LARGE`: the archive, one file, or all files exceed a byte limit.
 * - `TOO_MANY_FILES`: the upload holds more files than allowed.
 * - `EMPTY`: the upload holds no file after ignored entries.
 * - `INVALID_ARCHIVE`: the archive is not a readable ZIP file.
 * - `INVALID_ENCODING`: an uploaded `data` field is not canonical base64.
 * - `EXISTS`: a skill with the same name is installed and `replace` was not requested.
 * - `NOT_FOUND`: no removable entry has the requested name.
 */
export type SkillManagerErrorCode =
  | 'NO_SKILL_MD' | 'INVALID_FRONTMATTER' | 'INVALID_NAME' | 'UNSAFE_PATH' | 'TOO_LARGE' | 'TOO_MANY_FILES'
  | 'EMPTY' | 'INVALID_ARCHIVE' | 'INVALID_ENCODING' | 'EXISTS' | 'NOT_FOUND'

/** An expected user error; the operation changed nothing on disk. */
export interface SkillManagerFailure {
  readonly ok: false
  readonly code: SkillManagerErrorCode
  /** English diagnostic naming the exact reason, such as the offending path or frontmatter problem. */
  readonly message: string
  /** For `NO_SKILL_MD`: the top-level names found, directories ending in `/`. */
  readonly found?: readonly string[]
  /** For `EXISTS`: the installed skill's name. */
  readonly name?: string
}

/** One direct child of the user skill root. */
export interface ManagedSkill {
  /** Directory or file name under the root; the argument `remove` takes. */
  readonly entry: string
  /** Frontmatter name when valid; otherwise the entry name without a `.md` suffix. */
  readonly name: string
  /** Frontmatter description when valid; otherwise empty. */
  readonly description: string
  /** Absolute path of the skill's Markdown file (`<entry>/SKILL.md` or the flat file). */
  readonly path: string
  /** Whether the skill registry can load this entry. */
  readonly valid: boolean
  /** Why the entry is invalid; absent when `valid` is true. */
  readonly error?: string
  /** Total bytes of the regular files in the entry, symbolic links not followed below the entry. */
  readonly bytes: number
  /** Number of regular files in the entry. */
  readonly files: number
}

/** The user skill root and its entries, sorted by entry name. */
export interface SkillList {
  /** Absolute path of the user skill root. */
  readonly root: string
  readonly skills: readonly ManagedSkill[]
}

/** One uploaded file of a folder. */
export interface SkillUploadFile {
  /** Relative path with `/` separators, including the chosen folder's name as its first segment. */
  readonly path: string
  /** File content in base64. */
  readonly data: string
}

/** Upload content: one ZIP archive, or every file of a chosen folder. */
export type SkillInstallSource =
  | { readonly kind: 'archive'; readonly fileName: string; readonly data: string }
  | { readonly kind: 'files'; readonly files: readonly SkillUploadFile[] }

/** One installation request. */
export interface SkillInstallRequest {
  readonly source: SkillInstallSource
  /** Replace an installed skill with the same name instead of failing with `EXISTS`. */
  readonly replace?: boolean
}

/** A committed installation. */
export interface SkillInstalled {
  readonly ok: true
  /** Installed skill name, which is also its directory name under the root. */
  readonly name: string
  readonly description: string
  /** Number of files written. */
  readonly files: number
  /** Total bytes written. */
  readonly bytes: number
  /** Whether an installed skill with the same name was replaced. */
  readonly replaced: boolean
}

/** Result of `skillManager/installSkill`. */
export type SkillInstallResult = SkillInstalled | SkillManagerFailure

/** A committed removal. */
export interface SkillRemoved {
  readonly ok: true
}

/** Result of `skillManager/removeSkill`; failures carry only `NOT_FOUND` or `UNSAFE_PATH`. */
export type SkillRemoveResult = SkillRemoved | SkillManagerFailure

/** What a committed operation changed under the user skill root. */
export interface SkillManagerChange {
  /** The root entry that changed. */
  readonly entry: string
  readonly change: 'installed' | 'replaced' | 'removed'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * An install or removal committed under the user skill root. Edits made outside the manager announce nothing here.
     * @mode emit
     * @param change - the changed entry and the operation.
     */
    'skill-manager/changed'(change: SkillManagerChange): void
  }
}
