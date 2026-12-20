/**
 * Upload decoding and validation shared by both upload kinds: every path is
 * checked and every limit applied before content is decoded or inflated, and
 * the result is exactly one skill named by its `SKILL.md` frontmatter.
 * @module @deepseek-ai/dsh-skill-manager/upload
 */

import { Buffer } from 'node:buffer'
import { crc32 } from 'node:zlib'
import { unzipSync } from 'fflate'
import { parseSkillDocument } from '@deepseek-ai/dsh-skill'
import type { SkillInstallSource, SkillManagerErrorCode, SkillManagerFailure } from './types.ts'

/** Longest accepted relative path; keeps installed paths inside Windows' classic path length. */
const MAX_PATH_LENGTH = 200
/** Top-level names reported in a `NO_SKILL_MD` failure. */
const MAX_FOUND_NAMES = 20
const SKILL_FILE = 'SKILL.md'
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u
const WINDOWS_INVALID_CHARACTER = /[<>"|?*]/u

/** Upload limits, all in files or decoded bytes. */
export interface UploadLimits {
  /** Most files one skill may hold. */
  readonly maxFiles: number
  /** Most decoded bytes across all files. */
  readonly maxTotalBytes: number
  /** Most decoded bytes of one file. */
  readonly maxFileBytes: number
  /** Most bytes of one ZIP archive. */
  readonly maxArchiveBytes: number
}

/** A validated skill ready to be written: paths are relative to the skill directory. */
export interface UploadedSkill {
  /** Frontmatter name; the installation directory name. */
  readonly name: string
  readonly description: string
  /** File contents by `/`-separated relative path. */
  readonly files: ReadonlyMap<string, Uint8Array>
  /** Total decoded bytes. */
  readonly bytes: number
}

/** Carries a failure out of fflate's synchronous filter callback. */
class UploadRejected extends Error {
  constructor(readonly failure: SkillManagerFailure) {
    super(failure.message)
  }
}

function failure(code: SkillManagerErrorCode, message: string): SkillManagerFailure {
  return { ok: false, code, message }
}

/**
 * Decode, check, and locate one uploaded skill.
 * @param source - the archive or folder files as received from the wire.
 * @param limits - file count and byte limits.
 * @returns the skill's name, description, and files, or the first expected user error.
 */
export function readUpload(source: SkillInstallSource, limits: UploadLimits): { ok: true; skill: UploadedSkill } | SkillManagerFailure {
  let files: Map<string, Uint8Array>
  try {
    files = source.kind === 'archive' ? readArchive(source.fileName, source.data, limits) : readFiles(source.files, limits)
  } catch (error) {
    if (error instanceof UploadRejected) return error.failure
    throw error
  }
  return locateSkill(files)
}

/** Admission of upload entries in arrival order: ignores platform residue, rejects unsafe paths, and applies limits. */
class Admission {
  /** Admitted file paths and the folders they imply, folded the way case-insensitive and normalizing file systems compare names. */
  private readonly seen = new Set<string>()
  private readonly folders = new Set<string>()
  private files = 0
  private bytes = 0

  constructor(private readonly limits: UploadLimits) {}

  /**
   * Admit one entry before its content is decoded or inflated.
   * @param path - the entry's relative path.
   * @param size - the entry's declared decoded size.
   * @returns whether the entry is kept; ignored entries return false.
   * @throws {UploadRejected} for an unsafe path, a duplicate, or an exceeded limit.
   */
  admit(path: string, size: number): boolean {
    if (isIgnored(path)) return false
    const unsafe = unsafePathReason(path)
    if (unsafe !== undefined) throw new UploadRejected(failure('UNSAFE_PATH', `path "${printable(path)}" ${unsafe}`))
    const key = path.normalize('NFC').toLowerCase()
    if (this.seen.has(key)) throw new UploadRejected(failure('UNSAFE_PATH', `path "${path}" appears more than once, ignoring letter case`))
    const parents = key.split('/').slice(0, -1).map((_segment, index, segments) => segments.slice(0, index + 1).join('/'))
    if (this.folders.has(key) || parents.some(parent => this.seen.has(parent))) {
      throw new UploadRejected(failure('UNSAFE_PATH', `path "${path}" is used as both a file and a folder`))
    }
    this.seen.add(key)
    for (const parent of parents) this.folders.add(parent)
    if (++this.files > this.limits.maxFiles) {
      throw new UploadRejected(failure('TOO_MANY_FILES', `the upload holds more than ${String(this.limits.maxFiles)} files`))
    }
    if (size > this.limits.maxFileBytes) {
      throw new UploadRejected(failure('TOO_LARGE', `file "${path}" exceeds ${String(this.limits.maxFileBytes)} bytes`))
    }
    this.bytes += size
    if (this.bytes > this.limits.maxTotalBytes) {
      throw new UploadRejected(failure('TOO_LARGE', `the files exceed ${String(this.limits.maxTotalBytes)} bytes in total`))
    }
    return true
  }
}

function readArchive(fileName: string, data: string, limits: UploadLimits): Map<string, Uint8Array> {
  const size = decodedSize(data)
  if (size === undefined) throw new UploadRejected(failure('INVALID_ENCODING', `archive "${fileName}" is not base64`))
  if (size > limits.maxArchiveBytes) {
    throw new UploadRejected(failure('TOO_LARGE', `archive "${fileName}" exceeds ${String(limits.maxArchiveBytes)} bytes`))
  }
  const bytes = decode(data, `archive "${fileName}"`)
  const admission = new Admission(limits)
  const declared = new Map<string, { readonly path: string; readonly size: number; readonly index: number }>()
  let index = 0
  let entries
  try {
    entries = unzipSync(bytes, {
      // fflate calls the filter once per central-directory record, in directory order.
      filter: (entry) => {
        const position = index++
        // Windows PowerShell 5.1 `Compress-Archive` separates folders with a backslash, which Windows extractors read as `/`.
        const path = entry.name.replaceAll('\\', '/')
        // Directory entries carry no content; their paths are implied by the files below them.
        if (path.endsWith('/')) return false
        if (!admission.admit(path, entry.originalSize)) return false
        declared.set(entry.name, { path, size: entry.originalSize, index: position })
        return true
      },
    })
  } catch (error) {
    if (error instanceof UploadRejected) throw error
    throw new UploadRejected(failure('INVALID_ARCHIVE', `archive "${fileName}" is not a readable ZIP file: ${String(error)}`))
  }
  const checksums = centralDirectoryChecksums(bytes)
  const files = new Map<string, Uint8Array>()
  // fflate inflates each entry into a buffer of its declared size, so no entry exceeds the admitted bytes; a stream
  // longer than declared is cut off there and fails the checksum, and a shorter one fails the size comparison.
  for (const [name, content] of Object.entries(entries)) {
    const expected = declared.get(name)
    if (content.byteLength !== expected?.size) {
      throw new UploadRejected(failure('INVALID_ARCHIVE', `archive "${fileName}" entry "${name}" does not match its declared size`))
    }
    if (crc32(content) !== checksums[expected.index]) {
      throw new UploadRejected(failure('INVALID_ARCHIVE', `archive "${fileName}" entry "${name}" fails its CRC-32 check`))
    }
    files.set(expected.path, content)
  }
  return files
}

/**
 * Read each central-directory record's CRC-32 in directory order, following the record layout fflate's
 * `unzipSync` reads, including ZIP64 end records. Call only after `unzipSync` accepted the archive.
 */
function centralDirectoryChecksums(zip: Uint8Array): number[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  let end = zip.byteLength - 22
  while (view.getUint32(end, true) !== 0x06054b50) end--
  let count = view.getUint16(end + 10, true)
  let offset = view.getUint32(end + 16, true)
  if (offset === 0xffffffff || count === 0xffff) {
    const zip64End = view.getUint32(end - 12, true)
    if (view.getUint32(zip64End, true) === 0x06064b50) {
      count = view.getUint32(zip64End + 32, true)
      offset = view.getUint32(zip64End + 48, true)
    }
  }
  const checksums: number[] = []
  for (let record = 0; record < count; record++) {
    checksums.push(view.getUint32(offset + 16, true))
    offset += 46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true)
  }
  return checksums
}

function readFiles(uploaded: readonly { readonly path: string; readonly data: string }[], limits: UploadLimits): Map<string, Uint8Array> {
  const admission = new Admission(limits)
  const files = new Map<string, Uint8Array>()
  for (const file of uploaded) {
    const size = decodedSize(file.data)
    if (size === undefined) throw new UploadRejected(failure('INVALID_ENCODING', `file "${printable(file.path)}" is not base64`))
    if (admission.admit(file.path, size)) files.set(file.path, decode(file.data, `file "${file.path}"`))
  }
  return files
}

/** Decoded length of canonical padded base64, or undefined when the length cannot be base64. */
function decodedSize(data: string): number | undefined {
  if (data.length % 4 !== 0) return undefined
  return data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
}

/** Decode canonical base64; Node's decoder skips invalid characters, so the round trip rejects them. */
function decode(data: string, subject: string): Uint8Array {
  const bytes = Buffer.from(data, 'base64')
  if (bytes.toString('base64') !== data) throw new UploadRejected(failure('INVALID_ENCODING', `${subject} is not base64`))
  return bytes
}

/** macOS archive metadata and Finder or Explorer residue, skipped before validation. */
function isIgnored(path: string): boolean {
  const segments = path.split('/')
  const base = segments.at(-1)
  return segments[0] === '__MACOSX' || base === '.DS_Store' || base === 'Thumbs.db'
}

/**
 * Why a relative upload path is unsafe to write on any supported platform.
 * @param path - the `/`-separated relative path.
 * @returns the reason, or undefined for a safe path.
 */
export function unsafePathReason(path: string): string | undefined {
  if (path.length > MAX_PATH_LENGTH) return `is longer than ${String(MAX_PATH_LENGTH)} characters`
  if (CONTROL_CHARACTER.test(path)) return 'contains a control character'
  if (path.includes('\\')) return 'contains a backslash'
  if (path.includes(':')) return 'contains a colon or drive letter'
  if (WINDOWS_INVALID_CHARACTER.test(path)) return 'contains a character Windows file names cannot hold'
  if (path.startsWith('/')) return 'is absolute'
  for (const segment of path.split('/')) {
    if (segment === '') return 'has an empty segment'
    if (segment === '.' || segment === '..') return `has a "${segment}" segment`
    if (segment.endsWith('.') || segment.endsWith(' ')) return `has segment "${segment}" ending in a dot or space`
    if (RESERVED_WINDOWS_NAME.test(segment)) return `uses the reserved Windows device name "${segment}"`
  }
  return undefined
}

function printable(path: string): string {
  return path.replace(/[\u0000-\u001f\u007f]/gu, '?').slice(0, MAX_PATH_LENGTH)
}

function locateSkill(files: Map<string, Uint8Array>): { ok: true; skill: UploadedSkill } | SkillManagerFailure {
  if (files.size === 0) return failure('EMPTY', 'the upload holds no files')
  let prefix = ''
  if (!files.has(SKILL_FILE)) {
    const tops = new Set([...files.keys()].map(path => path.split('/')[0]))
    const [top] = tops
    if (tops.size === 1 && files.has(`${String(top)}/${SKILL_FILE}`)) prefix = `${String(top)}/`
    else {
      // A single top-level folder without SKILL.md reports its children, where the user will look next.
      const level = tops.size === 1 && [...files.keys()].every(path => path.includes('/')) ? 1 : 0
      const found = [...new Set([...files.keys()].map((path) => {
        const segments = path.split('/')
        return segments.slice(0, level + 1).join('/') + (segments.length > level + 1 ? '/' : '')
      }))].sort().slice(0, MAX_FOUND_NAMES)
      return { ...failure('NO_SKILL_MD', `no ${SKILL_FILE} at the top level or in a single top-level folder; found ${found.join(', ')}`), found }
    }
  }
  const document = parseSkillDocument(new TextDecoder().decode(files.get(`${prefix}${SKILL_FILE}`)))
  if (!document.ok) {
    return failure(document.problem === 'invalid-name' ? 'INVALID_NAME' : 'INVALID_FRONTMATTER', `${SKILL_FILE}: ${document.message}`)
  }
  const skillFiles = new Map<string, Uint8Array>()
  let bytes = 0
  for (const [path, content] of files) {
    skillFiles.set(path.slice(prefix.length), content)
    bytes += content.byteLength
  }
  return { ok: true, skill: { name: document.skill.name, description: document.skill.description, files: skillFiles, bytes } }
}
