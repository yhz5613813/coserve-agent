/**
 * Browser-side preparation of a skill upload: base64 encoding and the cheap
 * `SKILL.md` location check. The Host repeats every check and decides; this
 * check only answers early for a selection the Host would reject the same way.
 */
// The bare `fflate` entry resolves to its Node build in the Client bundle, whose
// top-level `require("module")` the module table cannot answer.
import { unzipSync } from 'fflate/browser'
import type { SkillInstallSource } from '@deepseek-ai/dsh-api-remotes/client'

/** Bytes per `btoa` call; a multiple of 3, so the encoded chunks concatenate without padding. */
const BASE64_CHUNK = 3 * 8192
/** Top-level names reported when no `SKILL.md` is found, as on the Host. */
const MAX_FOUND_NAMES = 20

/**
 * Encode bytes as canonical padded base64 in bounded chunks.
 * @param bytes - the content to encode.
 * @returns the base64 text.
 */
export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK))))
  }
  return parts.join('')
}

/** macOS archive metadata and Finder or Explorer residue, which the Host ignores. */
function isIgnored(path: string): boolean {
  const segments = path.split('/')
  const base = segments.at(-1)
  return segments[0] === '__MACOSX' || base === '.DS_Store' || base === 'Thumbs.db'
}

/**
 * Check that `SKILL.md` sits at the top level or under the single top-level folder, as the Host requires.
 * @param paths - every uploaded relative file path, directories excluded.
 * @returns `undefined` when found; otherwise the top-level names the Host would report, or `empty`.
 */
export function missingSkillFile(paths: readonly string[]): { readonly found: readonly string[] } | 'empty' | undefined {
  const files = paths.filter(path => !isIgnored(path))
  if (files.length === 0) return 'empty'
  if (files.includes('SKILL.md')) return undefined
  const tops = new Set(files.map(path => path.split('/')[0]))
  const [top] = tops
  if (tops.size === 1 && files.includes(`${String(top)}/SKILL.md`)) return undefined
  const level = tops.size === 1 && files.every(path => path.includes('/')) ? 1 : 0
  const found = [...new Set(files.map((path) => {
    const segments = path.split('/')
    return segments.slice(0, level + 1).join('/') + (segments.length > level + 1 ? '/' : '')
  }))].sort().slice(0, MAX_FOUND_NAMES)
  return { found }
}

/** A prepared upload with what it sends, or the reason it was not prepared. */
export type PreparedUpload =
  | { readonly ok: true; readonly source: SkillInstallSource }
  | { readonly ok: false; readonly code: 'NO_SKILL_MD'; readonly found: readonly string[] }
  | { readonly ok: false; readonly code: 'EMPTY' | 'INVALID_ARCHIVE' }

/**
 * Read every chosen folder file and encode it with its `webkitRelativePath`.
 * @param files - the folder input's files.
 * @returns the files source, or the location failure the Host would report.
 */
export async function prepareFolder(files: readonly File[]): Promise<PreparedUpload> {
  const missing = missingSkillFile(files.map(relativePath))
  if (missing === 'empty') return { ok: false, code: 'EMPTY' }
  if (missing !== undefined) return { ok: false, code: 'NO_SKILL_MD', found: missing.found }
  const encoded = []
  for (const file of files) encoded.push({ path: relativePath(file), data: toBase64(new Uint8Array(await file.arrayBuffer())) })
  return { ok: true, source: { kind: 'files', files: encoded } }
}

/**
 * Read one archive, list its entries without inflating them, and encode it.
 * @param file - the chosen `.zip` file.
 * @returns the archive source, or the failure the Host would report.
 */
export async function prepareArchive(file: File): Promise<PreparedUpload> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const paths: string[] = []
  try {
    // The Host reads a backslash in an entry name as `/`, as Windows PowerShell 5.1 `Compress-Archive` writes it.
    unzipSync(bytes, { filter: (entry) => { const path = entry.name.replaceAll('\\', '/'); if (!path.endsWith('/')) paths.push(path); return false } })
  } catch (_error: unknown) {
    // The Host reports the same archive as INVALID_ARCHIVE with its parser's reason.
    return { ok: false, code: 'INVALID_ARCHIVE' }
  }
  const missing = missingSkillFile(paths)
  if (missing === 'empty') return { ok: false, code: 'EMPTY' }
  if (missing !== undefined) return { ok: false, code: 'NO_SKILL_MD', found: missing.found }
  return { ok: true, source: { kind: 'archive', fileName: file.name, data: toBase64(bytes) } }
}

/** A folder input's relative path, or the bare name for a file chosen without a folder. */
function relativePath(file: File): string {
  return file.webkitRelativePath === '' ? file.name : file.webkitRelativePath
}
