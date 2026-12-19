// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { PartChoice, type PartOffer } from '../src/client/PartChoice.tsx'
import { ModelReview, type ReviewState } from '../src/client/ModelReview.tsx'
import { zh } from '../src/client/locales.ts'
import type { CadPart, CadState } from '../src/client/cad-controller.ts'

afterEach(cleanup)

it('hides the constraint sheet in normal mode and keeps confirmed editing separate from new drafts', () => {
  let review: ReviewState = { enabled: true, sheet: { revision: 3, rows: ['壁厚 4 mm'], mode: 'queue' } }
  const props = (draftRev: number) => ({
    session: { sessionId: 'test' }, input: { draft: draftRev === 3 ? '' : '补充信息', draftRev, occurrences: [], phase: 'plain', attachmentIds: [] },
    t: (key: keyof typeof zh) => zh[key], images: () => [], useSessions: () => ({ name: 'AIR_TANK' }),
    useReview: () => review, change: (next: ReviewState) => { review = next },
  } as unknown as ComponentProps<typeof ModelReview>)
  const view = render(<ModelReview {...props(3)} />)
  fireEvent.click(screen.getByRole('button', { name: '数值' }))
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
const part = (slug: string, flags: CadPart['flags'] = []): CadPart => ({ id: `root--${slug}`, slug, name: `零件 ${slug}`, flags })

function mount(load: () => Promise<PartOffer>, blank = true) {
  const face = {
    session: { sessionId: 'new', blank }, input: { occurrences: [], phase: 'plain' }, t: (key: keyof typeof zh) => zh[key],
    useCad: (select: (value: CadState) => unknown) => select(state),
    useSessions: (select: (list: { byId: Record<string, unknown> }) => unknown) => select({ byId: { new: { id: 'new', cwd: 'C:/CAD', blank: true } } }),
    usePartDeclined: (select: (value: { declined: string[] }) => unknown) => select({ declined: [] }),
    loadParts: vi.fn(load), choosePart: vi.fn(), decline: vi.fn(),
  }
  render(<PartChoice {...face as unknown as ComponentProps<typeof PartChoice>} />)
  return face
}

it('adds two references and stages an explicit switch in an existing session', async () => {
  const a = { ...part('a'), partId: 'a' }, b = { ...part('b'), partId: 'b' }
  const face = mount(async () => ({ parts: [a, b], recommended: 'a', expectedVersion: 3 }), false)
  fireEvent.click(screen.getByTitle(zh.editTarget + ' · ' + zh.addReference))
  fireEvent.click(await screen.findByRole('button', { name: zh.addReference + ' · 零件 a' }))
  fireEvent.click(screen.getByRole('button', { name: zh.addReference + ' · 零件 b' }))
  expect((screen.getByRole('radio', { name: /零件 a/ }) as HTMLInputElement).checked).toBe(true)
  fireEvent.click(screen.getByRole('radio', { name: /零件 b/ }))
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart.mock.calls).toEqual([['root', a, undefined, true], ['root', b, undefined, true], ['root', b, 3]])
})

it('lets a fresh project explicitly bind its unpublished root before the first build', async () => {
  const root = { ...part('default'), partId: 'stable-root' }
  const face = mount(async () => ({ parts: [root], recommended: 'default' }))
  const choose = await screen.findByRole('button', { name: zh.partContinue })
  expect(face.choosePart).not.toHaveBeenCalled()
  fireEvent.click(choose)
  expect(face.choosePart).toHaveBeenCalledWith('root', root, undefined)
})

it('asks whether to continue an existing part, recommended first, without offering to create one', async () => {
  const face = mount(async () => ({ parts: [part('default', ['published']), part('lid', ['structural'])], recommended: 'lid' }))
  await screen.findByText(zh.partChoiceTitle)
  expect(screen.getByText(zh.partChoiceHint)).toBeTruthy()
  expect(screen.getAllByRole('radio').map(option => option.closest('label')?.textContent)).toEqual([
    `零件 lid${zh.partRecommended}`, '零件 default',
  ])
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart).toHaveBeenLastCalledWith('root', part('lid', ['structural']), undefined)
  fireEvent.click(screen.getByRole('radio', { name: new RegExp('零件 default') }))
  fireEvent.click(screen.getByRole('button', { name: zh.partContinue }))
  expect(face.choosePart).toHaveBeenLastCalledWith('root', part('default', ['published']), undefined)
  fireEvent.click(screen.getByRole('button', { name: zh.partNoInherit }))
  expect(face.decline).toHaveBeenCalledOnce()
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

it('stays hidden when the project lists no parts', async () => {
  const face = mount(async () => ({ parts: [], recommended: undefined }))
  await vi.waitFor(() => { expect(face.loadParts).toHaveBeenCalledOnce() })
  await Promise.resolve()
  expect(screen.queryByText(zh.partChoiceTitle)).toBeNull()
})

it('keeps the start-without-a-part action when the parts cannot be listed', async () => {
  const face = mount(async () => { throw new Error('offline') })
  expect((await screen.findByRole('alert')).textContent).toBe(`${zh.partLoadFailed} offline`)
  expect(screen.queryByRole('button', { name: zh.partContinue })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.partNoInherit }))
  expect(face.decline).toHaveBeenCalledOnce()
})
