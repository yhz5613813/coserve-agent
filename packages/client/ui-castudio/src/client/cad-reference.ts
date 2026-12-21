import type { ReferenceInsert, SessionInput, TokenSpan, UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CadPart, CadProject } from './cad-controller.ts'
import { partFolder } from './part-choice.ts'
import { findPartMarker, isPartSlug, readPartReference, type CadPartReference } from '../part-marker.ts'

/** Stable owner key retained by native draft reference nodes. */
export const CAD_REFERENCE_SOURCE = 'castudio-selection'

interface CadSelection {
  meshId: string
  name: string
  file: string
  isDemo: boolean
  /** Part the viewer showed when the user picked; `file` is relative to it. Absent from pages that predate parts. */
  part?: string
  triangle?: number
  cadFace?: { id: string; index?: number }
  [key: string]: unknown
}

interface CadReference {
  projectId: string
  /** Part the message targets, fixed when the reference is created. */
  part?: string
  label: string
  selection: CadSelection
}

function isSelection(value: unknown): value is CadSelection {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return typeof item.meshId === 'string' && typeof item.name === 'string'
    && typeof item.file === 'string' && typeof item.isDemo === 'boolean'
    && (item.part === undefined || isPartSlug(item.part))
    && (item.triangle === undefined || Number.isInteger(item.triangle))
    && (item.cadFace === undefined || (typeof item.cadFace === 'object' && item.cadFace !== null
      && 'id' in item.cadFace && typeof item.cadFace.id === 'string'))
}

export function readReference(ref: string): CadReference | undefined {
  let value: unknown
  try { value = JSON.parse(ref) } catch (_error) { return undefined /* A stale or malformed persisted reference is not a CAD selection. */ }
  if (typeof value !== 'object' || value === null) return undefined
  const item = value as Record<string, unknown>
  return typeof item.projectId === 'string' && typeof item.label === 'string' && isSelection(item.selection)
    && (item.part === undefined || isPartSlug(item.part))
    ? { projectId: item.projectId, ...(item.part === undefined ? {} : { part: item.part }), label: item.label, selection: item.selection }
    : undefined
}

/**
 * Turn a viewport selection into a self-contained native reference, preserved across draft reloads.
 * @param projectId - owning CAD project.
 * @param selection - iframe selection payload; its optional `part` slug is stored in the reference so a
 * submitted message names the part it was picked in, whichever part the viewer shows by then.
 * @param labels - localized face and triangle labels.
 * @returns the native chip, or undefined for an invalid selection message.
 */
export function cadReference(
  projectId: string, selection: unknown, labels: { face: string; triangle: string },
): ReferenceInsert | undefined {
  if (!isSelection(selection)) return undefined
  // The viewer numbers STEP faces by `index`; `id` is an opaque hash-qualified key that only older pages lack an index for.
  const face = selection.cadFace && (Number.isInteger(selection.cadFace.index) ? selection.cadFace.index : selection.cadFace.id)
  const detail = selection.cadFace ? `${labels.face} ${face}`
    : selection.triangle !== undefined ? `${labels.triangle} ${selection.triangle}` : ''
  const label = detail ? `${selection.name} · ${detail}` : selection.name
  return {
    source: CAD_REFERENCE_SOURCE, ref: JSON.stringify({ projectId, part: selection.part, label, selection }),
    label, appearance: 'file', clipboardText: `@${label}`,
  }
}

function sameSelection(left: CadReference, right: CadReference): boolean {
  if (left.selection.pinId || right.selection.pinId)
    return left.projectId === right.projectId && left.selection.pinId === right.selection.pinId
  return left.projectId === right.projectId && left.part === right.part && left.selection.file === right.selection.file
    && left.selection.partId === right.selection.partId && left.selection.revision === right.selection.revision
    && JSON.stringify(left.selection.feature) === JSON.stringify(right.selection.feature)
    && left.selection.meshId === right.selection.meshId && left.selection.cadFace?.id === right.selection.cadFace?.id
    && left.selection.triangle === right.selection.triangle
}

/**
 * Add one reference without replacing selected prose or duplicating an already attached component.
 * @param input - native session input facade.
 * @param reference - validated CAD reference.
 * @param span - native editor insertion position and revision.
 * @returns whether this selection is attached.
 */
export function attachCadReference(input: SessionInput, reference: ReferenceInsert, span: TokenSpan): boolean {
  const selected = readReference(reference.ref)
  if (!selected) return false
  const duplicate = input.state.getSnapshot().occurrences.some((item) => {
    if (item.source !== CAD_REFERENCE_SOURCE) return false
    const existing = readReference(item.ref)
    return existing !== undefined && sameSelection(existing, selected)
  })
  return duplicate || input.insertReference(reference, { ...span, start: span.end })
}

/** Native submit-time codec; reference payloads are logged through the ordinary DSH message path. */
export const cadReferenceSource: InputTriggerSource = {
  name: CAD_REFERENCE_SOURCE, trigger: '@', showGroupTitle: false,
  candidates: async () => [], onPick: () => undefined,
  codec: {
    clipboardText: ref => `@${readReference(ref)?.label ?? ''}`,
    async serialize(ref, signal) {
      signal.throwIfAborted()
      const selection = readReference(ref)
      if (!selection) throw new Error('Invalid CAD selection reference')
      delete selection.selection.pinId
      return `<cad-selection>${JSON.stringify(selection).replaceAll('<', '\\u003c')}</cad-selection>`
    },
  },
}

/** Stable owner key of the part chip a new conversation starts with. */
export const CAD_PART_SOURCE = 'castudio-part'

/**
 * Turn a chosen part into the native chip a new conversation's first message carries.
 * @param projectId - root project id.
 * @param part - chosen part slug.
 * @param name - part display name.
 * @param folder - workspace-relative folder of the part.
 * @returns the native chip.
 */
export function cadPartReference(projectId: string, part: string, name: string, folder: string): ReferenceInsert {
  const reference: CadPartReference = { projectId, part, name, folder }
  return { source: CAD_PART_SOURCE, ref: JSON.stringify(reference), label: name, appearance: 'folder', clipboardText: `@${name}` }
}


declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap {
    /** A CAD reference already serialized into an ordinary user message. */
    'cad-selection': { label: string; file: string }
    /** The CAD part a sent message continues. */
    'cad-part': { name: string; folder: string }
    'cad-reference': Pin
  }
}

type Pin = CadPartReference & { partId: string; revision: string | null }
type Choice = Pin & { sessionId: SessionId; expectedVersion?: number | null }

export function choice(sessionId: SessionId, projectId: string, part: CadPart): Choice {
  if (!part.partId) throw new Error('Missing CAD part identity')
  return {
    sessionId, projectId, partId: part.partId, part: part.slug, name: part.name,
    folder: partFolder(part.slug), revision: part.currentRevision ?? null,
  }
}

/** Replace only a leading target. Each native chip occupies one detect character. */
export function stagePart(input: SessionInput, pin: Choice, readOnlyLabel?: string): boolean {
  const { occurrences, draftRev } = input.state.getSnapshot()
  const target = occurrences.find(item => item.source === CAD_PART_SOURCE)
  if (target && target.offset !== 0 && !readOnlyLabel) return false
  const end = target?.offset === 0 ? 1 : 0
  return input.insertReference({
    ...cadPartReference(pin.projectId, pin.part, pin.name, pin.folder),
    ...(readOnlyLabel && { source: 'castudio-reference', label: readOnlyLabel + ' · ' + pin.name }),
    ref: JSON.stringify(pin),
  }, { start: readOnlyLabel ? end : 0, end, draftRev })
}

/**
 * Remove the read-only reference chip of one part from the draft.
 * @param remove - replaces a captured span with plain text in the session's input; empty text drops the chip.
 * @returns whether a chip was found and removed.
 */
export function unstageReference(input: SessionInput, remove: (span: TokenSpan) => boolean, projectId: string, part: string): boolean {
  const { occurrences, draftRev } = input.state.getSnapshot()
  const chip = occurrences.find(item => {
    const ref = item.source === 'castudio-reference' ? readPartReference(item.ref) : undefined
    return ref?.projectId === projectId && ref.part === part
  })
  return !!chip && remove({ start: chip.offset, end: chip.offset + 1, draftRev })
}

export function partSource(target: boolean, project: (id: SessionId) => CadProject | undefined,
  parts: (id: string) => Promise<CadPart[]>, bind: (pin: Choice) => Promise<void>,
  labels: { section: string; empty: string; stale: string; readOnly?: string }): InputTriggerSource {
  const name = target ? CAD_PART_SOURCE : 'castudio-reference'
  return {
    name, trigger: '@', order: -10, showGroupTitle: false,
    async candidates({ sessionId }, { query, signal, quoted }) {
      if (target) return []
      const root = project(sessionId)
      if (!root || quoted) return []
      const rows = await parts(root.id)
      signal.throwIfAborted()
      if (project(sessionId)?.id !== root.id) return []
      return rows.filter(p => p.partId && [p.slug, p.name].some(s => s.toLowerCase().includes(query.toLowerCase())))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .map(p => ({ name: p.name, section: labels.section, icon: 'folder' as const,
          description: partFolder(p.slug) + ' · ' + (p.currentRevision ?? labels.empty),
          value: JSON.stringify(choice(sessionId, root.id, p)) }))
    },
    onPick({ candidate, session }) {
      if (!candidate.value || target) return
      const pin: Choice = JSON.parse(candidate.value)
      if (pin.sessionId !== session.sessionId || project(session.sessionId)?.id !== pin.projectId) return
      const label = labels.readOnly ? labels.readOnly + ' · ' + pin.name : pin.name
      return { insert: { source: name, ref: candidate.value, label, appearance: 'folder', clipboardText: '@' + pin.name } }
    },
    codec: {
      clipboardText: ref => '@' + (readPartReference(ref)?.name ?? ''),
      async serialize(ref, signal, session) {
        signal.throwIfAborted()
        const pin: Choice = JSON.parse(ref)
        if (!session || session.sessionId !== pin.sessionId || !pin.partId || project(pin.sessionId)?.id !== pin.projectId)
          throw new Error(labels.stale)
        const row = (await parts(pin.projectId)).find(p => p.partId === pin.partId && p.slug === pin.part)
        signal.throwIfAborted()
        if (!row || project(pin.sessionId)?.id !== pin.projectId) throw new Error(labels.stale)
        const current = choice(pin.sessionId, pin.projectId, row)
        if (target) {
          if (current.revision !== pin.revision) throw new Error(labels.stale)
          await bind(pin.expectedVersion === undefined ? current : { ...current, expectedVersion: pin.expectedVersion })
        }
        const tag = target ? 'cad-part' : 'cad-reference'
        return '<' + tag + '>' + JSON.stringify(current).replaceAll('<', '\\u003c') + '</' + tag + '>'
      },
    },
  }
}

export const pinRule: UserTextRule<'cad-reference'> = {
  id: 'cad-reference', order: 5,
  match(text, from) {
    const pattern = /<cad-reference>(.*?)<\/cad-reference>/gs
    pattern.lastIndex = from
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      if (!readPartReference(m[1] ?? '')) continue
      const data: Pin = JSON.parse(m[1] ?? '')
      if (typeof data.partId === 'string' && (typeof data.revision === 'string' || data.revision === null))
        return { id: 'cad-reference', start: m.index, end: m.index + m[0].length, data }
    }
    return undefined
  },
}

/** Show a sent part marker as its chip while the logged text keeps the complete reference. */
export const cadPartRule: UserTextRule<'cad-part'> = {
  id: 'cad-part', order: 5,
  match(text, from) {
    const marker = findPartMarker(text, from)
    return marker && { id: 'cad-part', start: marker.start, end: marker.end, data: { name: marker.reference.name, folder: marker.reference.folder } }
  },
}

/** Keep sent selections compact while the durable message retains the complete geometry context. */
export const cadReferenceRule: UserTextRule<'cad-selection'> = {
  id: 'cad-selection', order: 5,
  match(text, from) {
    const pattern = /<cad-selection>(.*?)<\/cad-selection>/gs
    pattern.lastIndex = from
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const value = readReference(match[1] ?? '')
      if (value) return { id: 'cad-selection', start: match.index, end: match.index + match[0].length,
        data: { label: value.label, file: value.selection.file } }
    }
    return undefined
  },
}
