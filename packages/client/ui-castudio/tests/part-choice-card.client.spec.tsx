// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { CadDock, PartChoice, type PartOffer } from '../src/client/PartChoice.tsx'
import { ModelReview, reviewedPrompt, type ReviewState } from '../src/client/ModelReview.tsx'
import { zh } from '../src/client/locales.ts'
import type { CadPart, CadState } from '../src/client/cad-controller.ts'

afterEach(cleanup)

function reviewProps(read: () => ReviewState, change: (next: ReviewState) => void, draftRev = 3) {
  return {
    session: { sessionId: 'test' }, input: { draft: draftRev === 3 ? '' : '补充信息', draftRev, occurrences: [], phase: 'plain', attachmentIds: [] },
    t: (key: keyof typeof zh) => zh[key], images: () => [], useSessions: () => ({ name: 'AIR_TANK' }),
    useReview: read, change,
  } as unknown as ComponentProps<typeof ModelReview>
}

it('folds eleven retained rows, reveals the focused pin and confirms all fourteen in proposal order', () => {
  const pin = '【附图2 左上起 X10% Y20%】'
  const previousRows = Array.from({ length: 14 }, (_, i) => '支架' + i + ' · 高度 8 mm')
  previousRows[0] = '【参考】支架0 · 上端弯曲' + pin
  const rows = [...previousRows]
  rows[2] = '支架2 · 高度 9 mm'
  rows[7] = '支架7 · 高度 10 mm'
  rows[12] = '【参考】底板 · 可见开口'
  let review: ReviewState = { enabled: true, drawings: ['blob:first','blob:second'], sheet: { revision: 5, rows, previousRows, mode: 'queue' } }
  const confirm = vi.fn()
  const props = { ...reviewProps(() => review, next => { review = next }), confirm }
  const view = render(<ModelReview {...props} />)
  expect(screen.getAllByRole('textbox')).toHaveLength(3)
  expect(screen.getAllByText(zh.modifiedRow, { exact: false })).toHaveLength(2)
  expect(screen.getByText(zh.addedRow)).toBeTruthy()
  expect(screen.getByText(previousRows[12]!)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.clearMark + ' 1' })).toBeNull()
  fireEvent.click(screen.getByText(zh.showUnchanged.replace('{count}', '11')))
  expect(screen.getAllByRole('textbox')).toHaveLength(14)
  const field = screen.getByDisplayValue('支架0 · 上端弯曲')
  const marker = screen.getByRole('button', { name: zh.clearMark + ' 1' })
  marker.scrollIntoView = vi.fn()
  fireEvent.focus(field)
  expect(marker.scrollIntoView).toHaveBeenCalled()
  fireEvent.change(field, { target: { value: '支架0 · 上端内弯' } })
  view.rerender(<ModelReview {...props} />)
  fireEvent.click(screen.getByText(zh.hideUnchanged.replace('{count}', '10')))
  expect(screen.getAllByRole('textbox')).toHaveLength(4)
  expect(confirm).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(zh.confirmBuild))
  const submitted = confirm.mock.calls[0]![0].sheet.rows
  expect(submitted).toEqual(['【参考】支架0 · 上端内弯' + pin, ...rows.slice(1)])
  expect(reviewedPrompt('', submitted).split('\n').slice(1, -1)).toEqual(submitted.map((row: string) => '• ' + row))
})

it('distinguishes continuing with no additions from explicitly clearing the part', () => {
  const previousRows = ['厚度 8 mm']
  let review: ReviewState = { enabled: true, sheet: { revision: 6, previousRows, rows: [], mode: 'queue' } }
  const props = reviewProps(() => review, next => { review = next })
  const view = render(<ModelReview {...props} />)
  expect(screen.queryByText(previousRows[0]!)).toBeNull()
  fireEvent.click(screen.getByText(zh.clearAll))
  view.rerender(<ModelReview {...props} />)
  expect(screen.getByText(previousRows[0]!)).toBeTruthy()
  expect(screen.getByText(zh.clearWarning)).toBeTruthy()
})

it('skips withdrawn image slots without renumbering markers or hiding load failures', () => {
  const review: ReviewState = {
    enabled: true, drawings: ['blob:first', undefined, 'blob:third', ''],
    sheet: { revision: 4, rows: ['【参考】照片3 曲面【附图3 左上起 X10% Y20%】'], mode: 'queue' },
  }
  render(<ModelReview {...reviewProps(() => review, vi.fn())} />)
  expect(screen.getAllByRole('img').map(img => img.getAttribute('alt'))).toEqual([zh.reviewImage + ' 1', zh.reviewImage + ' 3'])
  expect(screen.queryByText(zh.drawingImageFailed.replace('{image}', '2'))).toBeNull()
  expect(screen.getByText(zh.drawingImageFailed.replace('{image}', '4'))).toBeTruthy()
  const third = screen.getByRole('img', { name: zh.reviewImage + ' 3' })
  expect(third.parentElement?.contains(screen.getByRole('button', { name: zh.clearMark + ' 1' }))).toBe(true)
})

it('hides the constraint sheet in normal mode and keeps confirmed editing separate from new drafts', () => {
  let review: ReviewState = { enabled: true, sheet: { revision: 3, rows: ['壁厚 4 mm'], mode: 'queue' } }
  const props = (draftRev: number) => reviewProps(() => review, next => { review = next }, draftRev)
  const view = render(<ModelReview {...props(3)} />)
  fireEvent.click(screen.getByRole('button', { name: '要求' }))
  view.rerender(<ModelReview {...props(3)} />)
  fireEvent.change(screen.getByDisplayValue('壁厚 4 mm'), { target: { value: '壁厚 5 mm' } })
  expect(review.sheet?.rows).toEqual(['【参考】壁厚 5 mm'])
  view.rerender(<ModelReview {...props(3)} />)
  fireEvent.click(screen.getByRole('button', { name: '参考' }))
  expect(review.sheet?.rows).toEqual(['壁厚 5 mm'])
  review = { ...review, enabled: false }
  view.rerender(<ModelReview {...props(3)} />)
  expect(view.container.innerHTML).toBe('')
  review = { ...review, enabled: true }
  view.rerender(<ModelReview {...props(3)} />)
  expect(screen.getByDisplayValue('壁厚 5 mm')).toBeTruthy()
  view.rerender(<ModelReview {...props(4)} />)
  expect(view.container.innerHTML).toBe('')
})

const state: CadState = {
  pending: false, error: null, notice: null, theme: 'light', preference: 'system', locale: 'zh', openRequests: {}, service: null, serviceEpoch: 0,
  projects: [{ id: 'root', name: 'CAD', workspacePath: 'C:/CAD', workspaceUrl: 'http://127.0.0.1:4317/' }],
}
const part = (slug: string, flags: CadPart['flags'] = []): CadPart => ({ id: `root--${slug}`, partId: slug, slug, name: `零件 ${slug}`, flags })

function mount(load: () => Promise<PartOffer>, blank = true, occurrences: unknown[] = [], cadPart?: CadPart) {
  const face = {
    session: { sessionId: 'new', blank }, input: { occurrences, phase: 'plain' }, t: (key: keyof typeof zh) => zh[key],
    useCad: (select: (value: CadState) => unknown) => select(state),
    useSessions: (select: (list: { byId: Record<string, unknown> }) => unknown) => select({ byId: { new: {
      id: 'new', cwd: 'C:/CAD', blank, projectionValues: { cadPart: cadPart && { ...cadPart, projectId: 'root' } },
    } } }),
    syncTarget: vi.fn(), usePartDeclined: (select: (value: { declined: string[] }) => unknown) => select({ declined: [] }),
    loadParts: vi.fn(load), choosePart: vi.fn(() => true), createPart: vi.fn(async () => {}), removeReference: vi.fn(), decline: vi.fn(),
  }
  render(<PartChoice {...face as unknown as ComponentProps<typeof PartChoice>} />)
  return face
}

it('does not present an inherited marker as the fork’s own edit target', () => {
  const face = mount(vi.fn(), false, [], part('lid'))
  expect(face.syncTarget).toHaveBeenCalledWith('root', undefined, 'lid')
  expect(screen.getByRole('button', { name: zh.editTarget + ' · ' + zh.partNone })).toBeTruthy()
})

it('adds two references and stages an explicit switch in an existing session', async () => {
  const a = { ...part('a'), partId: 'a' }, b = { ...part('b'), partId: 'b' }
  const face = mount(async () => ({ parts: [a, b], recommended: 'a', expectedVersion: 3 }), false)
  fireEvent.click(screen.getByTitle(zh.editTarget + ' · ' + zh.addReference))
  fireEvent.click(screen.getByRole('button', { name: zh.pinnedPart }))
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.queryByRole('button', { name: zh.partContinue })).toBeNull()
  expect(screen.getByText(zh.referenceFileHint)).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: zh.addReference + ' · 零件 a' }))
  fireEvent.click(screen.getByRole('button', { name: zh.addReference + ' · 零件 b' }))
  fireEvent.click(screen.getByRole('button', { name: zh.editExisting }))
  expect((screen.getByRole('radio', { name: /零件 a/ }) as HTMLInputElement).checked).toBe(false)
  fireEvent.click(screen.getByRole('radio', { name: /零件 b/ }))
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart.mock.calls).toEqual([['root', a, undefined, true], ['root', b, undefined, true], ['root', b, 3]])
})

it('creates a named part separately from editing or attaching, and rejects duplicate names', async () => {
  const face = mount(async () => ({ parts: [part('lid')], recommended: 'lid', expectedVersion: 7 }))
  fireEvent.click(await screen.findByRole('button', { name: zh.newPart }))
  expect(screen.queryByRole('radio')).toBeNull()
  const name = screen.getByRole('textbox', { name: zh.partName })
  const create = screen.getByRole('button', { name: zh.createForEdit })
  fireEvent.change(name, { target: { value: ' 零件 LID ' } })
  fireEvent.click(create)
  expect(screen.getByRole('alert').textContent).toBe(zh.duplicatePart)
  expect(face.createPart).not.toHaveBeenCalled()
  fireEvent.change(name, { target: { value: ' Shaft ' } })
  fireEvent.click(create)
  expect(face.createPart).toHaveBeenCalledWith('root', 'Shaft', 7, expect.any(Function))
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(face.choosePart).not.toHaveBeenCalled()
})

it('requires explicit confirmation for a newer revision of the same non-leading target', async () => {
  const row = { ...part('lid'), currentRevision: 'r2' }
  const ref = JSON.stringify({ sessionId: 'new', projectId: 'root', part: 'lid', partId: 'lid', name: 'Lid', folder: 'parts/lid/', revision: 'r1', expectedVersion: 2 })
  const face = mount(async () => ({ parts: [row], recommended: 'lid', expectedVersion: 5 }), false,
    [{ source: 'castudio-part', offset: 7, ref, label: 'Lid' }])
  fireEvent.click(screen.getByTitle(zh.editTarget + ' · ' + zh.addReference))
  expect((await screen.findByRole('alert')).textContent).toBe(zh.staleRevision)
  expect(face.choosePart).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: zh.useLatestRevision }))
  expect(face.choosePart).toHaveBeenCalledWith('root', row, 5)
})

it('does not preselect a replacement with a deleted draft target’s slug', async () => {
  const ref = JSON.stringify({ sessionId: 'new', projectId: 'root', part: 'lid', partId: 'deleted', name: 'Lid', folder: 'parts/lid', revision: null, expectedVersion: null })
  const face = mount(async () => ({ parts: [part('lid')], recommended: 'lid', expectedVersion: null }), false,
    [{ source: 'castudio-part', offset: 0, ref, label: 'Lid' }])
  fireEvent.click(screen.getByTitle(zh.editTarget + ' · ' + zh.addReference))
  expect((await screen.findByRole('alert')).textContent).toBe(zh.stalePart)
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart).not.toHaveBeenCalled()
})

it('lets a fresh project explicitly bind its unpublished root before the first build', async () => {
  const root = { ...part('default'), partId: 'stable-root' }
  const face = mount(async () => ({ parts: [root], recommended: 'default' }))
  await vi.waitFor(() => expect(face.loadParts).toHaveBeenCalledOnce())
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: zh.editTarget + ' · ' + zh.partNone }))
  expect(screen.getByRole('dialog')).toBeTruthy()
  const choose = await screen.findByRole('button', { name: zh.partContinue })
  expect(face.choosePart).not.toHaveBeenCalled()
  fireEvent.click(choose)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(face.choosePart).toHaveBeenCalledWith('root', root, undefined)
})

it('sorts the recommendation first but requires an explicit choice among multiple targets', async () => {
  const face = mount(async () => ({ parts: [part('default', ['published']), part('lid', ['structural'])], recommended: 'lid' }))
  await screen.findByText(zh.partChoiceTitle)
  expect(screen.getByText(zh.partChoiceHint)).toBeTruthy()
  expect(screen.queryByText(zh.referenceFileHint)).toBeNull()
  expect(screen.getAllByRole('radio').map(option => option.closest('label')?.textContent)).toEqual([
    `零件 lid${zh.partRecommended}`, '零件 default',
  ])
  expect(screen.queryByRole('textbox')).toBeNull()
  expect((screen.getByRole('button', { name: zh.partContinue }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('radio', { name: /零件 lid/ }))
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart).toHaveBeenLastCalledWith('root', part('lid', ['structural']), undefined)
  fireEvent.click(screen.getByRole('button', { name: zh.editTarget + ' · ' + zh.partNone }))
  fireEvent.click(screen.getByRole('radio', { name: new RegExp('零件 default') }))
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart).toHaveBeenLastCalledWith('root', part('default', ['published']), undefined)
  fireEvent.click(screen.getByRole('button', { name: zh.editTarget + ' · ' + zh.partNone }))
  fireEvent.click(screen.getByRole('button', { name: zh.dismiss }))
  expect(face.decline).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: zh.editTarget + ' · ' + zh.partNone })).toBeTruthy()
})

it('removes a read-only reference from the row that added it', async () => {
  const lid = { ...part('lid'), partId: 'lid' }
  const chip = { source: 'castudio-reference', offset: 0, ref: JSON.stringify({ projectId: 'root', part: 'lid', partId: 'lid', name: lid.name, folder: 'parts/lid' }) }
  const face = mount(async () => ({ parts: [lid], recommended: 'lid' }), false, [chip])
  fireEvent.click(screen.getByTitle(zh.editTarget + ' · ' + zh.addReference))
  fireEvent.click(screen.getByRole('button', { name: zh.pinnedPart }))
  fireEvent.click(await screen.findByRole('button', { name: zh.removeReference + ' · 零件 lid' }))
  expect(face.removeReference).toHaveBeenCalledWith('root', 'lid')
  expect(face.choosePart).not.toHaveBeenCalled()
})

it('offers removal instead of showing a replacement as already referenced', async () => {
  const chip = { source: 'castudio-reference', offset: 0, ref: JSON.stringify({ projectId: 'root', part: 'lid', partId: 'gone', name: 'Lid', folder: 'parts/lid' }) }
  const face = mount(async () => ({ parts: [part('lid')], recommended: 'lid' }), false, [chip])
  fireEvent.click(screen.getByTitle(zh.editTarget + ' · ' + zh.addReference))
  fireEvent.click(screen.getByRole('button', { name: zh.pinnedPart }))
  fireEvent.click(await screen.findByText(zh.removeStale))
  expect(face.removeReference).toHaveBeenCalledWith('root', 'lid')
  expect(face.choosePart).not.toHaveBeenCalled()
})

it('does not confirm an invisible target while filtering a long list', async () => {
  const face = mount(async () => ({ parts: Array.from({ length: 9 }, (_, i) => part('plate' + i)), recommended: 'plate0' }))
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'plate7' } })
  expect(screen.getAllByRole('radio')).toHaveLength(1)
  const confirm = screen.getByRole('button', { name: zh.partContinue }) as HTMLButtonElement
  expect(confirm.disabled).toBe(true)
  fireEvent.click(screen.getByRole('radio'))
  fireEvent.click(confirm)
  expect(face.choosePart).toHaveBeenCalledWith('root', part('plate7'), undefined)
})

it('shows None without a dialog when the project lists no parts', async () => {
  const face = mount(async () => ({ parts: [], recommended: undefined }))
  await vi.waitFor(() => { expect(face.loadParts).toHaveBeenCalledOnce() })
  await Promise.resolve()
  expect(screen.queryByText(zh.partChoiceTitle)).toBeNull()
  expect(screen.getByText(zh.partNone)).toBeTruthy()
})

it('keeps None, which creates a new part, when the parts cannot be listed', async () => {
  const face = mount(async () => { throw new Error('offline') })
  fireEvent.click(await screen.findByRole('button', { name: zh.editTarget + ' · ' + zh.partNone }))
  expect((await screen.findByRole('alert')).textContent).toBe(`${zh.partLoadFailed} offline`)
  expect(screen.queryByRole('button', { name: zh.partContinue })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.dismiss }))
  expect(face.decline).toHaveBeenCalledOnce()
})

it('places mode beside the workspace and keeps it above the draft after the first turn', () => {
  const workspaceActions = document.createElement('div')
  const review: ReviewState = { enabled: false, sheet: null, confirmed: [] }
  const change = vi.fn()
  const face = {
    session: { sessionId: 'mode', blank: false }, input: { phase: 'plain', occurrences: [] },
    t: (key: keyof typeof zh) => zh[key], change, useReview: () => review,
    useCad: () => state.projects, syncTarget: vi.fn(), usePartDeclined: () => false,
    useSessions: (select: (value: unknown) => unknown) => select({ byId: { mode: { cwd: 'C:/CAD' } } }),
  } as unknown as ComponentProps<typeof CadDock>
  const view = render(<CadDock {...face} workspaceActions={workspaceActions}/>)
  expect(workspaceActions.querySelector('button')?.textContent).toBe(zh.normalMode)
  view.rerender(<CadDock {...face} workspaceActions={null}/>)
  fireEvent.click(screen.getByRole('button', { name: zh.normalMode }))
  fireEvent.click(screen.getByText(zh.constraintMode))
  expect(change).toHaveBeenCalledWith({ ...review, enabled: true })
})

it('opens for a versioned root and stays closed after explicit confirmation', async () => {
  mount(async () => ({ parts: [{ ...part('default'), currentRevision: 'v1' }], recommended: 'default' }))
  fireEvent.click(await screen.findByRole('button', { name: zh.partContinue }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('recommends an existing part over an empty root without selecting it', async () => {
  mount(async () => ({ parts: [part('default'), part('bracket')], recommended: 'default' }))
  const option = await screen.findByRole('radio', { name: /bracket/ })
  expect((option as HTMLInputElement).checked).toBe(false)
  expect(option.closest('label')?.textContent).toContain(zh.partRecommended)
})

it('offers projects from the default workspace without enabling constraints prematurely', () => {
  const showProjects = vi.fn(), change = vi.fn()
  const face = {
    session: { sessionId: 'blank', blank: true }, input: { phase: 'plain', occurrences: [] },
    t: (key: keyof typeof zh) => zh[key], change, showProjects,
    useReview: () => ({ enabled: false, sheet: null, confirmed: [] }),
    useCad: (select: (value: CadState) => unknown) => select(state), syncTarget: vi.fn(), usePartDeclined: () => false,
    useSessions: (select: (value: unknown) => unknown) => select({ byId: { blank: {} } }),
  } as unknown as ComponentProps<typeof CadDock>
  render(<CadDock {...face}/>)
  expect(screen.getByRole('button', { name: '无 · 选择项目' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.normalMode }))
  fireEvent.click(screen.getByText(zh.constraintMode))
  fireEvent.click(screen.getByText('CAD'))
  expect(showProjects).toHaveBeenCalledWith('root')
  expect(change).not.toHaveBeenCalled()
})

it('does not prompt to edit a read-only reference when restoring a blank conversation', () => {
  const face = mount(async () => ({ parts: [part('z-bracket')], recommended: 'z-bracket' }), true,
    [{ source: 'castudio-reference', ref: JSON.stringify({ projectId: 'root', part: 'z-bracket', name: 'z_bracket', folder: 'parts/z-bracket/' }) }])
  expect(face.loadParts).not.toHaveBeenCalled()
  expect(face.syncTarget).toHaveBeenCalledWith('root', undefined, undefined)
  expect(screen.getByRole('button', { name: zh.editTarget + ' · ' + zh.partNone })).toBeTruthy()
})

it('keeps a referenced part read-only in the edit list', async () => {
  const lid = part('lid')
  const face = mount(async () => ({ parts: [lid], recommended: 'lid', expectedVersion: null }), false,
    [{ source: 'castudio-reference', ref: JSON.stringify({ projectId: 'root', part: 'lid', partId: lid.partId, name: lid.name, folder: 'parts/lid/' }) }])
  fireEvent.click(screen.getByTitle(zh.editTarget + ' · ' + zh.addReference))
  const option = await screen.findByRole('radio') as HTMLInputElement
  expect(option.disabled).toBe(true)
  expect(option.checked).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart).not.toHaveBeenCalled()
})

it('waits until the blank session is unlocked before loading parts once', async () => {
  const loadParts = vi.fn(async () => ({ parts: [part('lid')], recommended: 'lid' }))
  const make = (running: boolean) => ({
    session: { sessionId: 'new', blank: true, running }, input: { occurrences: [], phase: 'plain' }, t: (key: keyof typeof zh) => zh[key],
    useCad: (select: (value: CadState) => unknown) => select(state),
    useSessions: (select: (list: { byId: Record<string, unknown> }) => unknown) => select({ byId: { new: { id: 'new', cwd: 'C:/CAD', blank: true } } }),
    syncTarget: vi.fn(), usePartDeclined: () => false,
    loadParts, choosePart: vi.fn(() => true), createPart: vi.fn(async () => {}), removeReference: vi.fn(), decline: vi.fn(),
  }) as unknown as ComponentProps<typeof PartChoice>
  const view = render(<PartChoice {...make(true)} />)
  expect(loadParts).not.toHaveBeenCalled()
  view.rerender(<PartChoice {...make(false)} />)
  await screen.findByText(zh.partChoiceTitle)
  expect(loadParts).toHaveBeenCalledOnce()
})
