import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SessionInputShell, type SessionInputDeps } from '@deepseek-ai/dsh-client-ui-conversation/src/client/input/facade.ts'
import type { DraftAttachmentId, InputTriggerController } from '@deepseek-ai/dsh-client-ui-conversation/src/client/contract/input.ts'
import { expect, it, onTestFinished, vi } from 'vitest'
import { draftPreview, hasEditTarget, attachCadReference, CAD_PART_SOURCE, cadPartReference, cadPartRule, partSource, choice, pinRule, cadReference, cadReferenceRule, cadReferenceSource, stagePart } from '../src/client/cad-reference.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSheetSubmission, reviewedPrompt } from '../src/client/ModelReview.tsx'
import { constraintSource } from '../src/client/constraint-source.ts'

const session = { sessionId: 's' as SessionId }
const project = { id: 'project-one', name: 'P', workspaceUrl: '', workspacePath: '/p' }
const lid = { id: 'p--lid', partId: 'unique', slug: 'lid', name: '<盖>', flags: [] }
const partLabels = { section: 'Parts', empty: 'Empty', stale: 'Invalid CAD part reference', staleRevision: 'Choose the latest revision' }
const cadPartSource = partSource(true, () => project, async () => [lid], async () => {}, partLabels)

it('mentions confirmed constraints without editing and rejects stale references', async () => {
  const part = { projectId: project.id, partId: lid.partId, name: '盖', rows: ['孔径 8 mm', '【参考】孔在中心'] }
  const source = constraintSource(async () => part)
  const signal = new AbortController().signal
  const search = (query: string) => source.candidates(session, { query, signal, drilled: false, position: 'inline' })
  expect(await search('约束')).toHaveLength(2)
  expect(await search('参考')).toMatchObject([{ name: '孔在中心', description: '参考 · 盖' }])
  const ref = (await search('孔径'))[0]!.value!
  const send = () => source.codec!.serialize(ref, signal, session)
  await expect(send()).resolves.toBe('@约束「孔径 8 mm」（零件「盖」）')
  part.partId = 'other'
  await expect(send()).rejects.toThrow('重新 @')
  part.partId = lid.partId
  part.rows[0] = '孔径 9 mm'
  await expect(send()).rejects.toThrow('重新 @')
})

const selection = { meshId: 'ring', name: '上端定位环', file: 'assembly.step', isDemo: false, bounds: [0, 0, 0, 10, 10, 5] }
const reference = () => cadReference('project-one', selection, { face: '面', triangle: '三角面' })!

function makeInput(sink = vi.fn<SessionInputDeps['defaultSink']>(async () => ({ kind: 'success' })), reviewPrompt: SessionInputDeps['reviewPrompt'] = () => undefined) {
  const ctx = new Context()
  const triggers: InputTriggerController = {
    launcher: createSnapshotStore<string | null>(null), lexicon: createSnapshotStore<ReadonlyMap<'/' | '@', readonly string[]>>(new Map()),
    track: () => {}, arbitrate: () => 'pass', onSpace: () => false,
    serializeReference: (source, ref, signal) => (
      (source === CAD_PART_SOURCE ? cadPartSource : cadReferenceSource).codec!.serialize(ref, signal, session)
    ),
    adjudicate: async () => undefined, resolveClaim: async () => undefined,
    openReference: () => false, toggleSource: () => {},
  }
  const shell = new SessionInputShell({ actx: ctx, inputTriggers: () => triggers, defaultSink: sink, reviewPrompt,
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token } })
  onTestFinished(() => { shell.dispose(); ctx.fiber.dispose() })
  return { shell, sink }
}

it('keeps prose and a compact native chip, deduplicates repeated picks, and sends complete CAD context', async () => {
  const { shell, sink } = makeInput()
  shell.setDraft('检查这个部件 ')
  const end = shell.snapshot.draft.length
  expect(attachCadReference(shell, reference(), { start: 0, end, draftRev: shell.snapshot.draftRev })).toBe(true)
  expect(shell.snapshot.draft).toBe('检查这个部件 @上端定位环 ')
  expect(shell.snapshot.occurrences).toMatchObject([{ appearance: 'file', label: '上端定位环' }])
  attachCadReference(shell, reference(), shell.actions.captureInsertion())
  expect(shell.snapshot.occurrences).toHaveLength(1)
  shell.submit()
  await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce())
  const text = sink.mock.calls[0]![0] as string
  expect(text).toContain('检查这个部件 <cad-selection>')
  expect(text).toContain('"bounds":[0,0,0,10,10,5]')
  const node = cadReferenceRule.match(text, 0, { read: () => undefined })
  expect(node).toMatchObject({ id: 'cad-selection', data: { label: '上端定位环', file: 'assembly.step' } })
  await vi.waitFor(() => expect(shell.snapshot.occurrences).toHaveLength(0))
})

it('preserves the reference on rejection and omits it after native draft removal', async () => {
  const sink = vi.fn<SessionInputDeps['defaultSink']>(async () => ({ kind: 'error', text: 'offline' }))
  const { shell } = makeInput(sink)
  attachCadReference(shell, reference(), shell.actions.captureInsertion())
  shell.submit()
  await vi.waitFor(() => expect(shell.snapshot.phase).toBe('plain'))
  expect(shell.snapshot.occurrences).toHaveLength(1)
  shell.setDraft('只保留这句')
  sink.mockResolvedValue({ kind: 'success' })
  shell.submit()
  await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(2))
  expect(sink.mock.calls[1]![0]).toBe('只保留这句')
})

it('keeps face identity distinct and restores the complete context from its persisted reference', async () => {
  const part = reference()
  const face = cadReference('project-one', { ...selection, cadFace: { id: 'F12' } }, { face: '面', triangle: '三角面' })!
  expect(face.label).toBe('上端定位环 · 面 F12')
  const numbered = cadReference('project-one', { ...selection, cadFace: { id: 'step:ab12:mesh:0:face:1', index: 1 } }, { face: '面', triangle: '三角面' })!
  expect(numbered.label).toBe('上端定位环 · 面 1')
  const { shell } = makeInput()
  attachCadReference(shell, part, shell.actions.captureInsertion())
  attachCadReference(shell, face, shell.actions.captureInsertion())
  expect(shell.snapshot.occurrences).toHaveLength(2)
  const persisted = JSON.parse(JSON.stringify(shell.draftSnapshot)) as typeof shell.draftSnapshot
  const serialized = await cadReferenceSource.codec!.serialize(persisted.references[1]!.ref, new AbortController().signal)
  expect(serialized).toContain('"cadFace":{"id":"F12"}')
  expect(cadReference('project-one', null, { face: '面', triangle: '三角面' })).toBeUndefined()
  expect(cadReferenceRule.match('<cad-selection>bad</cad-selection>', 0, { read: () => undefined })).toBeUndefined()
})

const labels = { face: '面', triangle: '三角面' }

it('quotes feature evidence and a bounded sample of the face set without losing the original draft', async () => {
  const faces = Array.from({ length: 400 }, (_, face) => ({ mesh: 2, face }))
  const regionContext = { revision: 'rev', groups: [{ source: 'plate.py', line: 8, excerpt: 'cut(plate, bore)', faces: [{ surface: 'cylinder', radiusMm: 4 }] }] }
  const chip = cadReference(project.id, { ...selection, body: { seedFace: 201 }, feature: { name: 'plate', faces }, regionContext }, labels)!
  const text = await cadReferenceSource.codec!.serialize(chip.ref, new AbortController().signal)
  const quoted = JSON.parse(text.slice('<cad-selection>'.length, -'</cad-selection>'.length)).selection
  expect(quoted).toMatchObject({ body: { seedFace: 201 }, regionContext, feature: { selectedFaceCount: 400, partial: true } })
  expect(quoted.feature.faces).toHaveLength(96)
  expect(JSON.parse(chip.ref).selection.feature.faces).toHaveLength(400)
})

it('locks the part of a submitted message when the viewer later switches to another part', async () => {
  const { shell, sink } = makeInput()
  const inA = cadReference('project-one', { ...selection, part: 'housing' }, labels)!
  attachCadReference(shell, inA, shell.actions.captureInsertion())
  // The viewer switches to part B; the same mesh id picked there is a different selection, not a duplicate.
  const inB = cadReference('project-one', { ...selection, part: 'lid' }, labels)!
  expect(attachCadReference(shell, inB, shell.actions.captureInsertion())).toBe(true)
  expect(shell.snapshot.occurrences).toHaveLength(2)

  const persisted = JSON.parse(JSON.stringify(shell.draftSnapshot)) as typeof shell.draftSnapshot
  const restoredA = await cadReferenceSource.codec!.serialize(persisted.references[0]!.ref, new AbortController().signal)
  expect(restoredA).toContain('"part":"housing"')
  expect(restoredA).not.toContain('"part":"lid"')

  shell.submit()
  await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce())
  const text = sink.mock.calls[0]![0] as string
  expect(text.match(/"part":"housing"/g)).toHaveLength(2)
  expect(text.match(/"part":"lid"/g)).toHaveLength(2)
  const replayed = cadReferenceRule.match(text, 0, { read: () => undefined })
  expect(replayed).toMatchObject({ id: 'cad-selection', data: { label: '上端定位环', file: 'assembly.step' } })
})

it('keeps legacy selections without a part unchanged and rejects an invalid part slug', () => {
  expect(reference().ref).not.toContain('"part"')
  expect(cadReference('project-one', { ...selection, part: 'default' }, labels)!.ref).toContain('"part":"default"')
  for (const part of ['Housing', '../x', 'a--b', 'x'.repeat(41), 7]) {
    expect(cadReference('project-one', { ...selection, part }, labels), String(part)).toBeUndefined()
  }
  const tampered = JSON.stringify({ projectId: 'project-one', part: 'A/B', label: 'x', selection })
  expect(cadReferenceRule.match(`<cad-selection>${tampered}</cad-selection>`, 0, { read: () => undefined })).toBeUndefined()
})

it('labels a triangle pick and rejects references that are not valid CAD selections', async () => {
  const triangle = cadReference('project-one', { ...selection, triangle: 5 }, labels)!
  expect(triangle.label).toBe('上端定位环 · 三角面 5')
  const { shell } = makeInput()
  for (const ref of ['not json', 'null', '{"projectId":1}']) {
    expect(attachCadReference(shell, { ...triangle, ref }, shell.actions.captureInsertion()), ref).toBe(false)
  }
  const codec = cadReferenceSource.codec!
  expect(codec.clipboardText(triangle.ref)).toBe('@上端定位环 · 三角面 5')
  expect(codec.clipboardText('not json')).toBe('@')
  await expect(codec.serialize('not json', new AbortController().signal)).rejects.toThrow('Invalid CAD selection reference')
  await expect(cadReferenceSource.candidates({} as never, {} as never)).resolves.toEqual([])
  expect(cadReferenceSource.onPick({} as never)).toBeUndefined()
  const text = `<cad-selection>bad</cad-selection> <cad-selection>${triangle.ref}</cad-selection>`
  expect(cadReferenceRule.match(text, 0, { read: () => undefined })).toMatchObject({ data: { label: '上端定位环 · 三角面 5' } })
})

it('sends the chosen part as a logged marker that replays as its folder chip', async () => {
  const { shell, sink } = makeInput()
  shell.setDraft('加一个安装孔')
  expect(shell.insertReference({ ...cadPartReference('project-one', 'lid', '<盖>', 'parts/lid/'), ref: JSON.stringify({ ...choice(session.sessionId, project.id, lid), expectedVersion: null }) }, { start: 0, end: 0, draftRev: shell.snapshot.draftRev })).toBe(true)
  expect(shell.snapshot.occurrences).toMatchObject([{ source: CAD_PART_SOURCE, appearance: 'folder', label: '<盖>' }])
  shell.submit()
  await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce())
  const text = sink.mock.calls[0]![0] as string
  expect(text).toBe('<cad-part>{"sessionId":"s","projectId":"project-one","partId":"unique","part":"lid","name":"\\u003c盖>","folder":"parts/lid/","revision":null}</cad-part> 加一个安装孔')
  expect(cadPartRule.match(text, 0, { read: () => undefined })).toMatchObject({ id: 'cad-part', start: 0, data: { name: '<盖>', folder: 'parts/lid/' } })
})

it('rejects part references that are not valid CAD parts', async () => {
  const codec = cadPartSource.codec!
  expect(codec.clipboardText(cadPartReference('project-one', 'default', 'CAD', './').ref)).toBe('@CAD')
  expect(codec.clipboardText('not json')).toBe('@')
  await expect(codec.serialize(JSON.stringify({ projectId: 'project-one', part: '../x', name: 'x', folder: './' }), new AbortController().signal)).rejects.toThrow('Invalid CAD part reference')
  await expect(cadPartSource.candidates({} as never, {} as never)).resolves.toEqual([])
  expect(cadPartSource.onPick({ candidate: {} } as never)).toBeUndefined()
  expect(cadPartRule.match('<cad-part>null</cad-part> <cad-part>{"projectId":"p"}</cad-part>', 0, { read: () => undefined })).toBeUndefined()
})

it('previews a single explicit reference without overriding a pending open or an edit target', () => {
  const { shell } = makeInput()
  const id = session.sessionId
  const pin = choice(id, project.id, { ...lid, currentRevision: 'r1' })
  expect(stagePart(shell, pin, 'Read only')).toBe(true)
  const chips = shell.snapshot.occurrences
  const empty = { openRequests: {} }
  expect(draftPreview(id, project.id, empty, undefined, chips)).toEqual({
    projectId: project.id, part: lid.slug, partId: lid.partId, revision: 'r1', readOnly: true,
  })
  expect(draftPreview(id, project.id, empty, project.id, chips)).toBeUndefined()
  expect(draftPreview(id, project.id, empty, undefined, [...chips, ...chips])).toBeUndefined()
  expect(draftPreview(id, project.id, empty, undefined, [...chips, { source: CAD_PART_SOURCE, ref: '{}' }])).toBeUndefined()
  expect(draftPreview('other' as SessionId, project.id, empty, undefined, chips)).toBeUndefined()
  expect(draftPreview(id, project.id, { ...empty, editTargets: { [id]: pin } }, undefined, chips)).toBeUndefined()
  expect(draftPreview(id, project.id, { openRequests: { [id]: { ...pin, seq: 2 } } }, undefined, chips)).toBeUndefined()
  expect(hasEditTarget(id, project.id, undefined, chips)).toBe(false)
})

it('reselects a non-leading chip in place, keeping text, images and the new binding version', async () => {
  const { shell } = makeInput()
  shell.setDraft('保留前文和后文')
  shell.addAttachments(['drawing' as DraftAttachmentId])
  const pin = { ...choice(session.sessionId, project.id, lid), revision: 'r1', expectedVersion: 2 }
  expect(shell.insertReference({ ...cadPartReference(project.id, lid.slug, lid.name, pin.folder), ref: JSON.stringify(pin) },
    { start: 4, end: 4, draftRev: shell.snapshot.draftRev })).toBe(true)
  const before = shell.snapshot
  const next = { ...pin, revision: 'r2', expectedVersion: 5 }
  expect(stagePart(shell, next)).toBe(true)
  expect(shell.snapshot.draft).toBe(before.draft)
  expect(shell.snapshot.attachmentIds).toEqual(['drawing'])
  expect(shell.snapshot.occurrences).toMatchObject([{ offset: 4, ref: JSON.stringify(next) }])
  const bind = vi.fn()
  const source = partSource(true, () => project, async () => [{ ...lid, currentRevision: 'r2' }], bind, partLabels)
  await source.codec!.serialize(shell.snapshot.occurrences[0]!.ref, new AbortController().signal, session)
  expect(bind).toHaveBeenCalledWith(next)
})

it('replaces only the leading target and retains both native read-only chips and prose', () => {
  const { shell } = makeInput()
  shell.setDraft('调整孔距')
  const pin = choice(session.sessionId, project.id, lid)
  expect(stagePart(shell, pin)).toBe(true)
  for (const part of ['a', 'b']) expect(stagePart(shell, { ...pin, part, partId: part, name: part }, '只读')).toBe(true)
  expect(stagePart(shell, { ...pin, name: '底座', partId: 'base', part: 'base' })).toBe(true)
  expect(shell.snapshot.occurrences.map(item => item.label)).toEqual(['底座', '只读 · b', '只读 · a'])
  expect(shell.snapshot.draft).toContain('调整孔距')
})

it('filters the live edit target from mentions and rechecks overlapping references at insertion and send', async () => {
  let blocked = false
  const source = partSource(false, () => project, async () => [lid], vi.fn(), { ...partLabels, conflict: 'conflict' }, undefined, () => blocked)
  const signal = new AbortController().signal
  const query = () => source.candidates(session, { query: '', signal, drilled: false, position: 'inline' })
  const candidate = (await query())[0]!
  blocked = true
  expect(await query()).toEqual([])
  expect(source.onPick({ candidate, session } as never)).toBeUndefined()
  await expect(source.codec!.serialize(candidate.value!, signal, session)).rejects.toThrow('conflict')
  for (const targetFirst of [true, false]) {
    const { shell } = makeInput()
    const pin = choice(session.sessionId, project.id, lid)
    expect(stagePart(shell, pin, targetFirst ? undefined : '只读')).toBe(true)
    expect(stagePart(shell, pin, targetFirst ? '只读' : undefined)).toBe(false)
  }
})

it('binds only the selected revision with the observed version and keeps the version out of chat', async () => {
  const bind = vi.fn()
  const rows = [{ ...lid, currentRevision: 'r1' }]
  const source = partSource(true, () => project, async () => rows, bind, partLabels)
  const pin = { ...choice(session.sessionId, project.id, rows[0]!), expectedVersion: 7 }
  const send = () => source.codec!.serialize(JSON.stringify(pin), new AbortController().signal, session)
  expect(await send()).not.toContain('expectedVersion')
  expect(bind).toHaveBeenCalledWith(pin)
  rows[0]!.currentRevision = 'r2'
  await expect(send()).rejects.toThrow(partLabels.staleRevision)
  expect(bind).toHaveBeenCalledOnce()
})

it('advances a staged edit only across witnessed local revisions on the same send and part', async () => {
  const bind = vi.fn()
  const rows = [{ ...lid, currentRevision: 'r1' }]
  const pin = { ...choice(session.sessionId, project.id, rows[0]!), expectedVersion: 7 }
  const approved = new AbortController().signal
  const receipt = { partId: pin.partId, from: ['r1', 'r2'], to: 'r3' }
  const source = partSource(true, () => project, async () => rows, bind, partLabels,
    signal => signal === approved ? receipt : undefined)
  const send = (signal: AbortSignal) => source.codec!.serialize(JSON.stringify(pin), signal, session)
  rows[0]!.currentRevision = 'r3'
  await expect(send(new AbortController().signal)).rejects.toThrow(partLabels.staleRevision)
  const message = await send(approved)
  expect(message).toContain('"revision":"r3"')
  expect(bind).toHaveBeenCalledWith({ ...pin, revision: 'r3' })
  receipt.partId = 'other'
  await expect(send(approved)).rejects.toThrow(partLabels.staleRevision)
  receipt.partId = pin.partId
  rows[0]!.currentRevision = 'r4'
  await expect(send(approved)).rejects.toThrow(partLabels.staleRevision)
  expect(bind).toHaveBeenCalledOnce()
})

it('pins references at send, rejects reused slugs and never binds a write target', async () => {
  const bind = vi.fn()
  const rows = [{ ...lid, currentRevision: 'r1' }]
  const source = partSource(false, () => project, async () => rows, bind, partLabels)
  const signal = new AbortController().signal
  const menu = await source.candidates(session, { query: '盖', signal, drilled: false, position: 'inline' })
  expect(menu).toHaveLength(1)
  const ref = menu[0]!.value!
  rows[0]!.currentRevision = 'r2'
  const text = await source.codec!.serialize(ref, signal, session)
  expect(pinRule.match(text, 0, { read: () => undefined })?.data).toMatchObject({ revision: 'r2', partId: 'unique' })
  expect(cadPartRule.match(text, 0, { read: () => undefined })).toBeUndefined()
  await expect(source.codec!.serialize(ref, signal, { sessionId: 'another' as SessionId })).rejects.toThrow(partLabels.stale)
  rows[0]!.partId = 'replacement'
  await expect(source.codec!.serialize(ref, signal, session)).rejects.toThrow(partLabels.stale)
  expect(bind).not.toHaveBeenCalled()
})

it('ignores references owned by other sources when deduplicating', () => {
  const { shell } = makeInput()
  shell.insertReference({ source: 'other-source', ref: 'x', label: 'other', appearance: 'file', clipboardText: '@other' }, shell.actions.captureInsertion())
  expect(attachCadReference(shell, reference(), shell.actions.captureInsertion())).toBe(true)
  expect(shell.snapshot.occurrences).toHaveLength(2)
})

it('keeps a read-only Z bracket out of the independent L bracket edit target even if the source is relabeled', async () => {
  const { shell } = makeInput()
  shell.setDraft('参考旧修订，创建独立的 L 支架')
  const z = { ...lid, slug: 'z-bracket', name: 'z_bracket', currentRevision: 'r1' }
  const pin = { ...choice(session.sessionId, project.id, z), expectedVersion: 4 }
  expect(stagePart(shell, pin, '只读参考')).toBe(true)
  const chips = shell.snapshot.occurrences
  const ref = chips[0]!.ref
  expect(ref).not.toContain('expectedVersion')
  expect(hasEditTarget(session.sessionId, project.id, undefined, chips)).toBe(false)
  expect(hasEditTarget(session.sessionId, project.id, 'elsewhere', chips)).toBe(false)
  expect(hasEditTarget(session.sessionId, project.id, project.id, chips)).toBe(true)
  expect(hasEditTarget(session.sessionId, project.id, undefined, [{ source: CAD_PART_SOURCE, ref }])).toBe(false)
  const bind = vi.fn()
  const send = (edit: boolean) => partSource(edit, () => project, async () => [z], bind, partLabels)
    .codec!.serialize(ref, new AbortController().signal, session)
  await expect(send(false)).resolves.toContain('<cad-reference>')
  await expect(send(true)).rejects.toThrow(partLabels.stale)
  expect(bind).not.toHaveBeenCalled()
  expect(stagePart(shell, { ...pin, part: 'l-bracket', partId: 'L', name: 'L' })).toBe(true)
  expect(hasEditTarget(session.sessionId, project.id, undefined, shell.snapshot.occurrences)).toBe(true)
  expect(hasEditTarget('other' as SessionId, project.id, undefined, shell.snapshot.occurrences)).toBe(false)
  expect(shell.snapshot.occurrences[1]?.ref).toBe(ref)
})

it('keeps a fresh selection after an unpublished file changes at the same path', () => {
  const { shell } = makeInput()
  const select = (sourceHash: string, profile: string) => {
    const ref = cadReference('project-one', {
      ...selection, part: 'housing', partId: 'id', revision: null, triangle: 2, identity: { sourceHash, profile },
    }, labels)!
    expect(attachCadReference(shell, ref, shell.actions.captureInsertion())).toBe(true)
  }
  select('first', 'draft')
  select('first', 'draft')
  expect(shell.snapshot.occurrences).toHaveLength(1)
  select('second', 'draft')
  select('second', 'fine')
  expect(shell.snapshot.occurrences).toHaveLength(3)
})

it('releases only the temporary confirmation on hold and preserves later edits, chips and attachments', async () => {
  const sheets = createSheetSubmission()
  const sheet = { rows: ['孔径 12'], mode: 'queue' as const, revision: 1 }
  const held = makeInput(undefined, () => ({ hold: true }))
  sheets.submit(held.shell, held.shell.snapshot, sheet)
  expect(held.shell.snapshot).toMatchObject({ phase: 'plain', draft: '' })
  expect(held.sink).not.toHaveBeenCalled()

  let decline!: (value: boolean) => void
  const pending = new Promise<boolean>(resolve => { decline = resolve })
  const { shell, sink } = makeInput(undefined, () => ({ pending }))
  sheets.submit(shell, shell.snapshot, sheet)
  shell.setDraft('我的修改')
  shell.setDraft(reviewedPrompt('', sheet.rows))
  decline(false)
  await vi.waitFor(() => expect(shell.snapshot.phase).toBe('plain'))
  expect(shell.snapshot.draft).toBe(reviewedPrompt('', sheet.rows))
  shell.setDraft('')
  const empty = shell.snapshot
  attachCadReference(shell, reference(), shell.actions.captureInsertion())
  shell.addAttachments(['drawing' as DraftAttachmentId])
  sheets.submit(shell, empty, sheet)
  sheets.submit(shell, shell.snapshot, sheet)
  expect(shell.snapshot.occurrences).toHaveLength(1)
  expect(shell.snapshot.attachmentIds).toEqual(['drawing'])
  expect(sink).not.toHaveBeenCalled()
})
