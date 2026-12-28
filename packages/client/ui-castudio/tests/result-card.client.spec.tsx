// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { CadResults, placeLabels } from '../src/client/ResultCard.tsx'
import { drawingKey, type CadDrawing, type CadDrawings, type CadNote } from '../src/client/drawings.ts'
import { en, zh } from '../src/client/locales.ts'
import type { CadState } from '../src/client/cad-controller.ts'
import { referenceReport, type CadResult } from '../src/client/turn-results.ts'

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly notify: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(): void { this.notify([{ isIntersecting: true }]) }
    disconnect(): void {}
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const cad = {
  theme: 'light', preference: 'system', projects: [{ id: 'root', name: 'CAD', workspacePath: 'C:/CAD', workspaceUrl: 'http://127.0.0.1:4317/' }],
} as never as CadState
const revision: CadResult = { kind: 'revision', request: 'run' }
const drawing: CadDrawing = {
  part: { slug: 'default', name: 'PLATE' }, file: 'PLATE.step', size: [95, 60, 12], images: ['data:a', 'data:b'], version: 2,
  revision: 'r2', previous: 'r1', changedFaces: 3, loose: [{ tone: 'change', label: '圆角', from: 2, to: 3, unit: 'mm' }],
  notes: [{ image: 1, x: 0.9, y: 0.6, tone: 'change', label: '宽度', from: 80, to: 95, unit: 'mm' }],
}

function mount(source: CadResult, row?: CadDrawings['rows'][string], cwd = 'C:/CAD', messages: typeof en = zh) {
  source = { ...source, cacheScope: JSON.stringify(['s','root',1]) }
  const drawings: CadDrawings = { rows: row === undefined ? {} : { [drawingKey('root', source, false)]: row } }
  const face = {
    sessionId: 's', turn: { turn: 1, data: new Map([['cadResults', [source]]]) }, t: (key: keyof typeof zh) => messages[key],
    useCad: (select: (state: CadState) => unknown) => select(cad),
    useSessions: (select: (state: object) => unknown) => select({ byId: { s: { cwd } } }),
    useDrawings: (select: (state: CadDrawings) => unknown) => select(drawings),
    draw: vi.fn(), redraw: vi.fn(), openResult: vi.fn(),
  }
  render(<CadResults {...face as never as ComponentProps<typeof CadResults>} />)
  return face
}

it('loads a reference through the session gallery and keeps measurement and fallback warnings visible', async () => {
  const face = mount(revision)
  cleanup()
  face.draw.mockClear()
  const image = { attachmentId: 'test-view', mediaType: 'image/png', width: 1600, height: 1200 }
  const geometry = { source: { units_confirmed: true }, summary: { bbox_mm: { size: [90, 64, 18] }, solid_count: 1 },
    topology: { face_count: 20 }, inferences: { bore_candidate_faces: ['candidate'] } }
  const references = [
    { kind: 'reference', request: 'a', index: 1, image, report: referenceReport(JSON.stringify({ format: 'STEP', geometry })) },
    { kind: 'reference', request: 'b', index: 2, report: referenceReport(JSON.stringify({ format: 'CATPart', viewWarning: 'Views withheld',
      geometry: { ...geometry, source: { units_confirmed: false }, warnings: ['Unknown units'], truncated: ['bodies'] },
      native: { warnings: ['Native details omitted'] } })) },
  ]
  const loadDrawing = vi.fn().mockResolvedValue('blob:fixture')
  const renderFactorySlot = vi.fn(() => null)
  render(<CadResults {...{ ...face, loadDrawing, renderFactorySlot,
    turn: { turn: 1, data: new Map([['cadResults', references]]) } } as never as ComponentProps<typeof CadResults>} />)
  expect(screen.getByText(/90 × 64 × 18 mm/).textContent).toContain('面数 20')
  expect(screen.queryByText(/candidate/)).toBeNull()
  for (const text of ['Views withheld', 'Unknown units', 'Native details omitted', zh.referenceIncomplete])
    expect(screen.getByText(text)).toBeTruthy()
  expect(face.draw).not.toHaveBeenCalled()
  expect(renderFactorySlot).toHaveBeenCalledTimes(1)
  expect(renderFactorySlot).toHaveBeenCalledWith('conversation.images.content', expect.objectContaining({
    images: [{ attachment: image, label: zh.referenceViews }],
  }))
  const gallery = renderFactorySlot.mock.calls[0] as unknown as [string, { loadImage: (ref: typeof image) => Promise<string> }]
  await gallery[1].loadImage(image)
  expect(loadDrawing).toHaveBeenCalledWith('s', image)
})

it('shows only readable warnings and counts for uncertain units, partial transfer and broken report text', () => {
  const face = mount(revision)
  cleanup()
  const partial = 'Some STEP roots were not transferred. Measurements cover transferred geometry only.'
  const unknown = 'Missing or unknown STEP length unit. Dimensions in mm are unconfirmed.'
  const viewWarning = 'Four views withheld. This model route does not declare image input.'
  const report = referenceReport(JSON.stringify({ format: 'STEP', viewWarning, geometry: {
    source: { units_confirmed: false }, summary: { bbox_mm: { size: [999, 64, 18] }, solid_count: 2 },
    inferences: { bore_candidate_group_count: 678, bore_candidate_groups: [123] }, warnings: [partial, unknown],
  } }))
  const rows = [{ kind: 'reference', request: 'a', index: 1, report },
    { kind: 'reference', request: 'b', index: 2, report: referenceReport('{"geometry":{"summary":') }]
  const view = render(<CadResults {...{ ...face, turn: { turn: 1, data: new Map([['cadResults', rows]]) } } as never as ComponentProps<typeof CadResults>} />)
  for (const warning of [partial, unknown, viewWarning, zh.referenceIncomplete, zh.referenceNoViews])
    expect(screen.getByText(warning)).toBeTruthy()
  expect(view.container.textContent).toContain('实体数 2')
  expect(view.container.textContent).not.toMatch(/999|678|123|包围盒|[{}]/)
})

it('opens only reported structure, keeping native body and feature order separate from STEP counts', () => {
  const face = mount(revision)
  cleanup()
  const geometry = { topology: { shell_count: 2, free_face_count: 0, surface_counts: { Plane: 12, Cylinder: 12 } },
    assembly: { usage_count: 2 } }
  const native = { bodies: [
    { name: 'Main', features: [{ name: 'Pad.2' }, { name: 'Pocket.1' }] },
    { name: 'Rib\u202e', features: [{ name: '[redacted]' }, { name: 'C:\\private\\file' }] },
  ], parameters: [{ name: 'Length', value: 987 }], warnings: ['Partial extraction'] }
  const rows = [{ format: 'STEP', geometry }, { format: 'CATPart', geometry, native },
    { format: 'CATPart', geometry, native: { warnings: ['Native structure omitted'] } }]
    .map((data, index) => ({ kind: 'reference', request: String(index), index: index + 1, report: referenceReport(JSON.stringify(data)) }))
  render(<CadResults {...{ ...face, turn: { turn: 1, data: new Map([['cadResults', rows]]) } } as never as ComponentProps<typeof CadResults>} />)
  const toggles = screen.getAllByText(zh.referenceStructure)
  expect(toggles).toHaveLength(2)
  for (const toggle of toggles) {
    expect(toggle.closest('details')?.open).toBe(false)
    fireEvent.click(toggle)
    expect(toggle.closest('details')?.open).toBe(true)
  }
  expect(screen.getByText('平面 12 · 圆柱面 12')).toBeTruthy()
  expect(screen.getByText(/装配实例数 2/)).toBeTruthy()
  const body = toggles[1]!.closest('details')!.textContent
  expect(body).toContain(zh.referencePartial)
  expect(body).toMatch(/Main.*Pad\.2.*Pocket\.1.*Rib.*特征 1 · 特征 2/)
  expect(body).not.toMatch(/987|private|redacted|\u202e|装配实例数/)
  expect(screen.getByText('Native structure omitted')).toBeTruthy()
  expect(screen.getByText('Partial extraction')).toBeTruthy()
})

it('opens a single turn disclosure on demand, labels independent views and resets on a different turn', async () => {
  const face = mount(revision)
  cleanup()
  const origins = [
    { source: 'current', index: 2 }, { source: 'confirmed', index: 1 },
    { source: 'candidate', version: 'build-a', perspective: false }, { source: 'published', version: 'v3', perspective: true },
    { source: 'previous', index: 2 },
    ...Array.from({ length: 2 }, () => ({ source: 'candidate', version: 'build-b', perspective: true })),
  ]
  const rows = origins.map((origin, i) => ({ kind: 'detail', request: String(i), origin,
    image: { attachmentId: 'private-' + i, access: 'inline-only', mediaType: 'image/png' } }))
  const loadDrawing = vi.fn().mockResolvedValue('blob:preview')
  const renderFactorySlot = vi.fn((_name: string, data: { images: { label: string }[] }) => <button>{data.images[0]!.label}</button>)
  const props = (turn: number) => ({ ...face, loadDrawing, renderFactorySlot, turn: {
    turn, data: new Map([['cadResults', turn === 1 ? rows : rows.slice(0, 1)]]),
  } } as never as ComponentProps<typeof CadResults>)
  const view = render(<CadResults {...props(1)} />)
  expect(renderFactorySlot).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(zh.detailCompare + ' · 7'))
  await screen.findByText(zh.detailHint)
  for (const name of ['1. 本条消息图片局部 #2', '2. 已确认图片局部 #1', '3. 候选构建 build-a · 正交', '4. 已发布版本 v3 · 透视', '5. 本零件此前的参考图局部 #2'])
    expect(screen.getByRole('button', { name })).toBeTruthy()
  expect(view.container.textContent).not.toContain('private-')
  expect(renderFactorySlot).toHaveBeenCalledWith('conversation.images.content', expect.objectContaining({
    images: [{ attachment: rows[0]!.image, label: '1. 本条消息图片局部 #2' }],
  }))
  fireEvent.click(screen.getByText(/剩余 1 张/))
  expect(screen.getByRole('button', { name: '7. 候选构建 build-b · 透视' })).toBeTruthy()
  view.rerender(<CadResults {...props(2)} />)
  expect(screen.getByText(zh.detailCompare + ' · 1').closest('details')?.open).toBe(false)
  expect(screen.queryByText(zh.detailHint)).toBeNull()
})

it('asks for the picture once the card is in view', () => {
  const face = mount(revision)
  expect(screen.getByRole('status').textContent).toBe(zh.drawing)
  expect(face.draw).toHaveBeenCalledWith('root', { ...revision, cacheScope: JSON.stringify(['s','root',1]) }, false)
  expect(screen.queryByRole('button')).toBeNull()
})

it('shows both versions, counts every edit and opens their comparison', () => {
  const face = mount(revision, { drawing })
  expect(screen.getByText('2 项尺寸已修改')).toBeTruthy()
  expect(screen.getByText('变化的 3 个面已标出')).toBeTruthy()
  expect(screen.getAllByRole('img').map(image => image.getAttribute('alt'))).toEqual(['PLATE · 版本 1', 'PLATE · 版本 2'])
  expect(screen.getAllByRole('listitem').map(item => [item.textContent, item.hasAttribute('data-unplaced')]))
    .toEqual([['宽度 80 → 95 mm', false], ['圆角 2 → 3 mm', true]])
  fireEvent.click(screen.getByRole('button', { name: zh.openComparison }))
  expect(face.openResult).toHaveBeenCalledWith('s', 'root', { ...revision, cacheScope: JSON.stringify(['s','root',1]) }, drawing)
})

it('separates references from nominal checks and preserves drawing evidence', async () => {
  mount(revision, { drawing: { ...drawing, checks: [{ title:'外径',status:'pass',actual:'165 mm' }],
    references:[{ title:'轮廓随图',evidence:{ image:1,x:10,y:30 } }] } })
  const list=screen.getByText('约束 · 2 项 · 1 参考 · 数值全部吻合').closest('details')!
  expect(list.open).toBe(true)
  expect([...list.querySelectorAll('i')].map(el=>el.textContent)).toEqual(['参考','数值'])
  expect(screen.getByText('附图 1 · 查看标记')).toBeTruthy()
})

it('expands a reference-only result without requiring a measurement', () => {
  mount(revision, { drawing: { ...drawing, checks: [], references:[{ title:'开口朝外' }] } })
  expect(screen.getByText('已生成，参考项待核对')).toBeTruthy()
  expect(screen.getByText('开口朝外').closest('details')?.open).toBe(true)
})

it('opens exceptions first and shows each nominal measurement once', () => {
  mount(revision, { drawing: { ...drawing, checks: [
    { title: '外径', status: 'pass', actual: '165 mm' },
    { title: '孔距', status: 'unknown', actual: '未测量' },
    { title: '厚度', status: 'fail', actual: '12 mm' },
  ] } })
  const details = screen.getByText('约束 · 3 项 · 1 吻合 · 1 不满足 · 1 未验证').closest('details')!
  expect(details.open).toBe(true)
  expect([...details.querySelectorAll('small')].map(item => item.textContent)).toEqual(['12 mm', '未测量', '165 mm'])
  expect(screen.getByRole('alert').textContent).not.toContain('12 mm')
})

it('offers a reversible disclosure when more than four readings share a narrow card', () => {
  const loose = Array.from({ length: 5 }, (_, i) => ({ ...drawing.loose[0]!, label: '尺寸' + i }))
  mount(revision, { drawing: { ...drawing, notes: [], loose } })
  const button = screen.getByRole('button', { name: '查看全部 5 项' })
  expect(button.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(button)
  expect(screen.getByRole('list').hasAttribute('data-expanded')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: zh.collapseReadings }))
  expect(screen.getByRole('list').hasAttribute('data-expanded')).toBe(false)
})

it('shows a first publication as one picture with its size', () => {
  const { previous: _previous, ...first } = drawing
  mount(revision, { drawing: { ...first, images: ['data:a'], version: 1, notes: [], loose: [] } })
  expect(screen.getByText('PLATE 已发布')).toBeTruthy()
  expect(screen.getByText('95 × 60 × 12 mm')).toBeTruthy()
  expect(screen.getByRole('button', { name: zh.openVersion })).toBeTruthy()
})

it('keeps the cached version number after another window publishes without a chat event', () => {
  const cached = { ...drawing, version: 11, revision: 'r11' }
  mount(revision, { drawing: cached })
  cleanup()
  mount(revision, { drawing: cached })
  expect(screen.getByAltText('PLATE · 版本 11')).toBeTruthy()
  expect(screen.queryByText(/最新/)).toBeNull()
})

it('marks a cached pass as historical and suppresses the pass headline when the source changed', () => {
  const check: CadResult = { kind: 'check', request: 'old' }
  const snapshot = { run: 'old', sourceHash: 'abcd', sourceRevision: 'r1' }
  const old: CadDrawing = { ...drawing, snapshot, notes: [], loose: [{ tone: 'pass', label: '孔径' }] }
  mount(check, { drawing: old })
  expect(screen.getByText(zh.historical)).toBeTruthy()
  expect(screen.getByText(/来源修订 r1/)).toBeTruthy()
  cleanup()
  mount(check, { drawing: { ...old, snapshot: { ...snapshot, stale: true, staleInputs: ['source'] } } })
  expect(screen.getByText(zh.stale)).toBeTruthy()
  expect(screen.queryByText(zh.checksPassed)).toBeNull()
})

it.each([zh, en])('shows a signed side reading as unresolved without a numeric pass ($checkSide)', (messages) => {
  mount({ kind: 'check', request: 'job' }, { drawing: {
    ...drawing, snapshot: { run: 'job', sourceHash: 'new' }, images: ['data:a'], notes: [],
    loose: [{ tone: 'plain', label: '', to: -2, unit: 'mm', check: { kind: 'side' } }],
  } }, 'C:/CAD', messages)
  expect(screen.getByText(messages.checkSide + ' -2 mm')).toBeTruthy()
  expect(screen.getByText(messages.checksOpen.replace('{count}', '1'))).toBeTruthy()
  expect(screen.queryByText(messages.checksPassed)).toBeNull()
})

it.each([zh, en])('shows surface samples as measurements only ($checkSurfaceSample)', (messages) => {
  mount({ kind: 'check', request: 'job' }, { drawing: {
    ...drawing, snapshot: { run: 'job', sourceHash: 'new' }, images: ['data:a'], notes: [], loose: [
      { tone: 'plain', label: '', to: 3.5, unit: 'mm', check: { kind: 'surface_sample', evidence: 'Rim' } },
      { tone: 'plain', label: '', check: { kind: 'surface_sample' } },
    ],
  } }, 'C:/CAD', messages)
  expect(screen.getByText(messages.checkSurfaceSample + ' 3.5 mm')).toBeTruthy()
  expect(screen.getByText(messages.checkSurfaceSample + ' ' + messages.checkUnknown)).toBeTruthy()
  expect(screen.getByText(messages.checksOpen.replace('{count}', '2'))).toBeTruthy()
  expect(screen.queryByText(messages.checksPassed)).toBeNull()
})

it('counts failed checks and names the required value and its source', () => {
  mount({ kind: 'check', request: 'job' }, { drawing: {
    ...drawing, snapshot: { run: 'job', sourceHash: 'new' }, images: ['data:a'], notes: [], loose: [
      { tone: 'fail', label: '', to: 24.3, unit: 'mm', check: { kind: 'diameter', target: 24, tolerance: 0.1, evidence: '图纸 A-1' } },
      { tone: 'pass', label: '', to: 90, unit: '°', check: { kind: 'axis_angle', target: 90 } },
    ],
  } })
  expect(screen.getByText('1 项不符合要求')).toBeTruthy()
  expect(screen.getByText('直径 24.3 mm')).toBeTruthy()
  expect(screen.getByText('要求 24 ± 0.1 mm')).toBeTruthy()
  expect(screen.getByText('轴线夹角 90°')).toBeTruthy()
  expect(screen.getByText(/图纸 A-1/)).toBeTruthy()
})

it('reports a failed drawing with its reason and draws it again on request', () => {
  const face = mount(revision, { error: '模型文件读取失败' })
  expect(screen.getByRole('status').textContent).toContain('模型文件读取失败')
  fireEvent.click(screen.getByRole('button', { name: zh.retry }))
  expect(face.redraw).toHaveBeenCalledWith('root', { ...revision, cacheScope: JSON.stringify(['s','root',1]) }, false)
})

it('omits the geometry check card of a Turn that published a model', () => {
  const face = mount(revision)
  cleanup()
  render(<CadResults {...{ ...face, turn: { turn: 1, data: new Map([['cadResults', [{ kind: 'check', request: 'job' }, revision]]]) } } as never as ComponentProps<typeof CadResults>} />)
  expect([...document.querySelectorAll('[data-cad-result]')].map(card => card.getAttribute('data-cad-result'))).toEqual(['revision'])
})

it('renders nothing for a Session outside a CAD project', () => {
  mount(revision, { drawing }, '/elsewhere')
  expect(document.querySelector('[data-cad-result]')).toBeNull()
})

it('gives each label its own room and leaves what does not fit to the list', () => {
  const notes = [0.2, 0.5, 0.8, 0.9].map((x): CadNote => ({ image: 0, x, y: 0.5, tone: 'change', label: 'a' }))
  const { placed, rest } = placeLabels(notes, true)
  expect(new Set(placed.map(({ left, top }) => `${left},${top}`)).size).toBe(3)
  expect(rest).toEqual([notes[3]])
})
