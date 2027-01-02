// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { SessionInputShell, type SessionInputDeps } from '@deepseek-ai/dsh-client-ui-conversation/src/client/input/facade.ts'
import { createSheetSubmission, reviewedPrompt } from '../src/client/ModelReview.tsx'
import { analysisRequest, clearReviewedRows } from '../src/client/constraint-review.ts'
import { afterEach, onTestFinished, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { CadOpenButton, CadWorkspace, type CadFace } from '../src/client/CadWorkspace.tsx'
import { zh } from '../src/client/locales.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CadController, type CadOpenRequest, type CadState } from '../src/client/cad-controller.ts'

afterEach(cleanup)
const base: CadState = {
  pending: false, error: null, notice: null, theme: 'light', preference: 'system', locale: 'zh', openRequests: {}, service: null, serviceEpoch: 0,
  projects: [{ id: 'cad-one', name: 'CAD', workspacePath: 'C:/CAD', workspaceUrl: 'http://127.0.0.1:4317/?embedded=1&harness=dsh&project=cad-one' }],
}
const emptyReview: { confirmed: { projectId: string; partId: string; reviewId?: string; rows: string[] }[] } = { confirmed: [] }
const props = (cwd = 'C:/CAD', state: CadState = base, running = false) => ({
  useTabInfo: () => ({ tab: { visible: true } }), reviewSource: () => ({ subscribe: () => () => {}, getSnapshot: () => emptyReview }),
  sessionId: 'native-session', t: (key: keyof typeof zh) => zh[key],
  useCad: (select: (state: CadState) => unknown) => select(state),
  useSessions: (select: (sessions: { byId: Record<string, { cwd: string }> }) => unknown) => select({ byId: { 'native-session': { cwd } } }),
  useSession: (select: (session: { running: boolean }) => unknown) => select({ running }),
  openProject: vi.fn(async () => true), createProject: vi.fn(async () => true), renameProject: vi.fn(async () => true),
  retryOpen: vi.fn(async () => true), deleteProject: vi.fn(async () => true), dismissNotice: vi.fn(),
  acknowledgeOpen: vi.fn<(id: SessionId, seq: number) => void>(), dismissReference: vi.fn(), refresh: vi.fn(), restartService: vi.fn(), chooseAppearance: vi.fn(),
  followCreated: vi.fn<CadFace['followCreated']>(async () => {}), partDeleted: vi.fn(),
  constraintAction: vi.fn(async () => 'applied'), appendContext: vi.fn(), attachSelection: vi.fn(() => true), openCad: vi.fn(), autoOpenCad: vi.fn(),
  inputActions: { captureInsertion: () => ({ start: 3, end: 3, draftRev: 2 }) },
})

function renderCad(face: ReturnType<typeof props>) {
  return render(<CadWorkspace {...face as unknown as ComponentProps<typeof CadWorkspace>} />)
}

it('sends resolved native styling when the trusted iframe becomes ready after its load event', () => {
  const view = renderCad(props())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  frame.style.setProperty('--dsw-alias-bg-base', 'rgb(20, 20, 20)')
  frame.style.fontFamily = 'Segoe UI'
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  const ready = { type: 'castudio:ready', projectId: 'cad-one' }
  fireEvent(window, new MessageEvent('message', { source: window, origin: 'http://127.0.0.1:4317', data: ready }))
  expect(post).not.toHaveBeenCalled()
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin: 'http://127.0.0.1:4317', data: ready }))
  expect(post).toHaveBeenCalledWith(expect.objectContaining({
    type: 'castudio:theme', projectId: 'cad-one', tokens: expect.objectContaining({ '--embed-bg': 'rgb(20, 20, 20)', '--embed-font': '"Segoe UI"' }),
  }), 'http://127.0.0.1:4317')
  expect(post).toHaveBeenCalledWith({ type: 'castudio:busy', projectId: 'cad-one', sessionId: 'native-session', constraints: [], busy: false }, 'http://127.0.0.1:4317')
  post.mockRestore()
})

it('seeds the frame with the initial theme and locale and keeps it loaded across theme changes', () => {
  const view = renderCad(props())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const source = new URL(frame.src)
  expect(source.searchParams.get('client')).toBe('native-session')
  expect(source.searchParams.get('theme')).toBe('light')
  expect(source.searchParams.get('locale')).toBe('zh')
  view.rerender(<CadWorkspace {...props('C:/CAD', { ...base, theme: 'dark' }) as unknown as ComponentProps<typeof CadWorkspace>} />)
  expect(view.getByTitle('CAD 工作台')).toBe(frame)
  expect(frame.src).toBe(source.href)
})

it('switches the shared appearance preference from the CAD toolbar', async () => {
  const face = props()
  const view = renderCad(face)
  fireEvent.click(view.getByLabelText(zh.themeMenu))
  fireEvent.click(await view.findByText(zh.themeDark))
  expect(face.chooseAppearance).toHaveBeenCalledWith('dark')
})

it('tells the frame whenever the Session agent turn starts or stops running', () => {
  const view = renderCad(props())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  view.rerender(<CadWorkspace {...props('C:/CAD', base, true) as unknown as ComponentProps<typeof CadWorkspace>} />)
  expect(post).toHaveBeenCalledWith({ type: 'castudio:busy', projectId: 'cad-one', sessionId: 'native-session', constraints: [], busy: true }, 'http://127.0.0.1:4317')
  expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'castudio:theme' }), expect.anything())
  post.mockRestore()
})

it('attaches viewport choices through native references while leaving draft text alone', () => {
  const face = props()
  const view = renderCad(face)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const selection = { meshId: 'ring', name: '定位环', file: 'model.step', isDemo: false }
  const message = { type: 'castudio:selection', projectId: 'cad-one', selection }
  fireEvent(window, new MessageEvent('message', { source: window, origin: 'http://127.0.0.1:4317', data: message }))
  expect(face.attachSelection).not.toHaveBeenCalled()
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin: 'http://127.0.0.1:4317', data: message }))
  expect(face.attachSelection).toHaveBeenCalledWith('native-session', 'cad-one', selection, { start: 3, end: 3, draftRev: 2 })
  expect(face.appendContext).not.toHaveBeenCalled()
})

it('routes only messages from the active CAD frame and project into the native draft', () => {
  const face = props()
  const view = renderCad(face)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const message = { type: 'castudio:draft', projectId: 'cad-one', text: 'Inspect this face' }
  fireEvent(window, new MessageEvent('message', { source: window, origin: 'http://127.0.0.1:4317', data: message }))
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin: 'https://other.example', data: message }))
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin: 'http://127.0.0.1:4317', data: { ...message, projectId: 'other' } }))
  expect(face.appendContext).not.toHaveBeenCalled()
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin: 'http://127.0.0.1:4317', data: message }))
  expect(face.appendContext).toHaveBeenCalledWith('native-session', message.text)
})

it('hands a confirmed row action to the host check and returns its answer to the same frame', async () => {
  const face = props()
  face.constraintAction.mockResolvedValueOnce('target')
  const view = renderCad(face)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  const message = { type: 'castudio:constraint', projectId: 'cad-one', partId: 'part-1', rows: ['孔径 8 mm'], index: 0, value: '孔径 9 mm', token: 't1' }
  const send = (data: object, source: Window | null = frame.contentWindow) =>
    fireEvent(window, new MessageEvent('message', { source, origin: 'http://127.0.0.1:4317', data }))
  send(message, window)
  send({ ...message, projectId: 'other' })
  send({ ...message, value: 9 })
  send({ ...message, value: undefined })
  expect(face.constraintAction).not.toHaveBeenCalled()
  send(message)
  expect(face.constraintAction).toHaveBeenCalledWith('native-session',
    { projectId: 'cad-one', partId: 'part-1', reviewId: undefined, rows: message.rows, index: 0, value: message.value }, expect.any(Function))
  await waitFor(() => expect(post).toHaveBeenCalledWith(
    { type: 'castudio:constraint-result', projectId: 'cad-one', token: 't1', result: 'target' }, 'http://127.0.0.1:4317'))
  expect(face.appendContext).not.toHaveBeenCalled()
  post.mockRestore()
})

it('offers the CAD surface automatically for a CAD session and keeps the explicit action available elsewhere', () => {
  const face = props()
  const view = render(<CadOpenButton {...face as unknown as ComponentProps<typeof CadOpenButton>} />)
  expect(face.autoOpenCad).toHaveBeenCalledWith('native-session', false)
  const started = props('C:/CAD', base, true)
  view.rerender(<CadOpenButton {...started as unknown as ComponentProps<typeof CadOpenButton>} />)
  expect(started.autoOpenCad).toHaveBeenCalledWith('native-session', true)
  expect(face.openCad).not.toHaveBeenCalled()
  const unrelated = props('C:/other')
  view.rerender(<CadOpenButton {...unrelated as unknown as ComponentProps<typeof CadOpenButton>} />)
  expect(unrelated.autoOpenCad).not.toHaveBeenCalled()
  fireEvent.click(view.getByRole('button', { name: 'CAD 工作台' }))
  expect(unrelated.openCad).toHaveBeenCalledTimes(1)
})

it('suggests a free project name and lets the user create it in place or in a new session', async () => {
  const face = props('C:/other')
  const view = renderCad(face)
  fireEvent.click(view.getByRole('button', { name: '新建项目' }))
  const input = view.getByRole('textbox', { name: '新建项目' }) as HTMLInputElement
  expect(input.value).toBe('新设计')
  fireEvent.click(view.getByRole('button', { name: '创建并打开' }))
  await waitFor(() => expect(face.createProject).toHaveBeenCalledWith('新设计', 'open'))
  await waitFor(() => expect(view.queryByRole('textbox', { name: '新建项目' })).toBeNull())
})

it('creates without switching sessions when the user asks for creation only', async () => {
  const face = props('C:/other')
  const view = renderCad(face)
  fireEvent.click(view.getByRole('button', { name: '新建项目' }))
  fireEvent.change(view.getByRole('textbox', { name: '新建项目' }), { target: { value: '齿轮箱' } })
  fireEvent.click(view.getByRole('button', { name: '仅创建' }))
  await waitFor(() => expect(face.createProject).toHaveBeenCalledWith('齿轮箱', 'keep'))
})

it('keeps the name editor open when creation is rejected', async () => {
  const face = props('C:/other')
  face.createProject.mockResolvedValueOnce(false)
  const view = renderCad(face)
  fireEvent.click(view.getByRole('button', { name: '新建项目' }))
  fireEvent.click(view.getByRole('button', { name: '创建并打开' }))
  await waitFor(() => expect(face.createProject).toHaveBeenCalled())
  expect(view.getByRole('textbox', { name: '新建项目' })).toBeTruthy()
})

it('offers the existing project when the typed name is already in use', async () => {
  const face = props('C:/other')
  const view = renderCad(face)
  fireEvent.click(view.getByRole('button', { name: '新建项目' }))
  fireEvent.change(view.getByRole('textbox', { name: '新建项目' }), { target: { value: 'CAD' } })
  expect(view.getByText(zh.nameTaken.replace('{name}', 'CAD'))).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: '打开已有项目' }))
  await waitFor(() => expect(face.openProject).toHaveBeenCalledWith('cad-one'))
})

it('reports a created project with explicit open, delete and dismiss actions', async () => {
  const state: CadState = { ...base, notice: { kind: 'created', projectId: 'cad-one', projectName: 'CAD' } }
  const face = props('C:/other', state)
  const view = renderCad(face)
  expect(view.getByText(zh.createdNotice.replace('{name}', 'CAD'))).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: '打开' }))
  await waitFor(() => expect(face.openProject).toHaveBeenCalledWith('cad-one'))
  await waitFor(() => expect(face.dismissNotice).toHaveBeenCalled())
  fireEvent.click(view.getByRole('button', { name: '删除项目' }))
  await waitFor(() => expect(face.deleteProject).toHaveBeenCalledWith('cad-one'))
  fireEvent.click(view.getByRole('button', { name: '收起' }))
  expect(face.dismissNotice).toHaveBeenCalledTimes(2)
})

it('turns a failed workspace open into a retryable notice rather than a connection error', () => {
  const state: CadState = { ...base, notice: { kind: 'open-failed', projectId: 'cad-one', projectName: 'CAD', message: 'workspace busy' } }
  const face = props('C:/other', state)
  const view = renderCad(face)
  expect(view.getByText(`${zh.openFailedNotice.replace('{name}', 'CAD')} workspace busy`)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: '重试' }))
  expect(face.retryOpen).toHaveBeenCalledWith('cad-one')
  fireEvent.click(view.getByRole('button', { name: '删除项目' }))
  expect(face.deleteProject).toHaveBeenCalledWith('cad-one')
})

it('names connection failures and rejected actions differently', () => {
  const connection = renderCad(props('C:/other', { ...base, error: { kind: 'connection', message: 'fetch failed' } }))
  expect(connection.getByRole('alert').textContent).toContain('无法连接 CAStudio')
  cleanup()
  const operation = renderCad(props('C:/other', { ...base, error: { kind: 'operation', message: '项目里还有 2 个文件' } }))
  expect(operation.getByRole('alert').textContent).toContain('操作失败：')
  expect(operation.getByRole('alert').textContent).toContain('项目里还有 2 个文件')
})

it('explains a failed service instead of the request error and offers a restart', () => {
  const service = { state: 'failed', reason: 'data-locked', detail: 'code 75' } as const
  const face = props('C:/other', { ...base, service, error: { kind: 'operation', message: 'CAStudio service is not available' } })
  const view = renderCad(face)
  expect(view.getByRole('alert').textContent).toBe(`${zh.serviceFailed} ${zh.serviceDataLocked}${zh.serviceRestart}`)
  fireEvent.click(view.getByRole('button', { name: zh.serviceRestart }))
  expect(face.restartService).toHaveBeenCalledTimes(1)
})

const origin = 'http://127.0.0.1:4317'
const nativeId = 'native-session' as SessionId
const withRequest = (request: Partial<CadOpenRequest> = {}): CadState => ({
  ...base, openRequests: { [nativeId]: { seq: 1, sessionId: nativeId, projectId: 'cad-one', path: 'a.step', ...request } },
})

const asProps = <T,>(face: ReturnType<typeof props>): T => face as T
const rerenderCad = (view: ReturnType<typeof renderCad>, face: ReturnType<typeof props>) =>
  view.rerender(<CadWorkspace {...asProps<ComponentProps<typeof CadWorkspace>>(face)} />)

it('keeps each conversation frame mounted and scopes visibility to its current page', () => {
  const sessions = ['one', 'two', 'three']
  const tabs = (active: string) => sessions.map(id => <CadWorkspace key={id} {...asProps<ComponentProps<typeof CadWorkspace>>({
    ...props(), sessionId: id, useTabInfo: () => ({ tab: { visible: id === active } }),
    useSessions: select => select({ byId: { [id]: { cwd: 'C:/CAD' } } }),
  })}/>)
  const view = render(<>{tabs('one')}</>)
  const frames = view.container.querySelectorAll('iframe')
  expect(frames).toHaveLength(3)
  const messages = Array.from(frames, (frame, index) => {
    expect(new URL(frame.src).searchParams.get('hostVisibility')).toBe('1')
    const post = vi.spyOn(frame.contentWindow!, 'postMessage')
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin,
      data: { type: 'castudio:ready', projectId: 'cad-one', sessionId: sessions[index], page: String(index) } }))
    return post
  })
  for (const active of [...sessions, ...sessions, 'one']) {
    view.rerender(<>{tabs(active)}</>)
    messages.forEach((post, index) => {
      expect(view.container.querySelectorAll('iframe')[index]).toBe(frames[index])
      expect(post.mock.calls.filter(([data]) => data.type === 'castudio:visibility').at(-1)).toEqual([{
        type: 'castudio:visibility', projectId: 'cad-one', sessionId: sessions[index], page: String(index), visible: sessions[index] === active,
      }, origin])
    })
  }
})

it('ignores old pages, revisions and sequences and replays only the newest request on reload', () => {
  const state = withRequest({ seq: 4, part: 'arm', partId: 'unique', revision: 'r4', readOnly: true })
  const face = props('C:/CAD', state)
  const view = renderCad(face)
  expect(view.getByText(zh.readPreview)).toBeTruthy()
  expect(view.getByText('arm · r4')).toBeTruthy()
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  const send = (data: object) => fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin, data }))
  const ready = { type: 'castudio:ready', projectId: 'cad-one' }
  send({ ...ready, page: 'first' })
  send({ ...ready, page: 'second' })
  send({ ...ready, page: 'first' })
  expect(post.mock.calls.filter(([m]) => m.type === 'castudio:open').map(([m]) => m.page)).toEqual(['first', 'second'])
  const response = { ...state.openRequests[nativeId], type: 'castudio:opened', page: 'second', error: 'unavailable' }
  for (const stale of [{ seq: 3 }, { page: 'first' }, { revision: 'r3' }, { sessionId: 'other' }, { partId: 'replacement' }])
    send({ ...response, ...stale })
  expect(view.queryByText('unavailable')).toBeNull()
  send(response)
  expect(view.getByText('unavailable')).toBeTruthy()
  send({ ...response, closed: true, page: 'first' })
  expect(face.dismissReference).not.toHaveBeenCalled()
  fireEvent.click(view.getByRole('button', { name: zh.dismiss }))
  expect(face.dismissReference).toHaveBeenCalledExactlyOnceWith(nativeId, 4)
  send({ ...response, closed: true, error: undefined })
  expect(face.dismissReference).toHaveBeenCalledWith(nativeId, 4)
  post.mockRestore()
})

it('replays a file requested before the frame is ready once it reports ready, and only once', () => {
  const view = renderCad(props('C:/CAD', withRequest({ part: 'arm', path: 'b.stl' })))
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  const ready = new MessageEvent('message', { source: frame.contentWindow, origin, data: { type: 'castudio:ready', projectId: 'cad-one' } })
  fireEvent(window, ready)
  expect(post).toHaveBeenCalledWith({ type: 'castudio:open', sessionId: 'native-session', seq: 1, projectId: 'cad-one', path: 'b.stl', part: 'arm' }, origin)
  fireEvent(window, ready)
  expect(post.mock.calls.filter(([message]) => (message as { type: string }).type === 'castudio:open')).toHaveLength(1)
  post.mockRestore()
})

it('sends a new file request straight away once the frame is ready, without a part for the default part', () => {
  const view = renderCad(props())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin, data: { type: 'castudio:ready', projectId: 'cad-one' } }))
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  rerenderCad(view, props('C:/CAD', withRequest()))
  expect(post).toHaveBeenCalledWith({ type: 'castudio:open', sessionId: 'native-session', seq: 1, projectId: 'cad-one', path: 'a.step' }, origin)
  rerenderCad(view, props('C:/CAD', withRequest({ seq: 2, path: 'c.glb' })))
  expect(post).toHaveBeenLastCalledWith({ type: 'castudio:open', sessionId: 'native-session', seq: 2, projectId: 'cad-one', path: 'c.glb' }, origin)
  post.mockRestore()
})

it('keeps the frame ready when its load event follows the ready report', () => {
  const view = renderCad(props())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin, data: { type: 'castudio:ready', projectId: 'cad-one' } }))
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  fireEvent.load(frame)
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'castudio:theme' }), origin)
  rerenderCad(view, props('C:/CAD', withRequest()))
  expect(post).toHaveBeenCalledWith({ type: 'castudio:open', sessionId: 'native-session', seq: 1, projectId: 'cad-one', path: 'a.step' }, origin)
  post.mockRestore()
})

it('holds a file request back after the frame source changes until the new page reports ready and ignores requests for another Session or project', () => {
  const view = renderCad(props())
  const title = 'CAD 工作台', moved = 'http://127.0.0.1:4318'
  fireEvent(window, new MessageEvent('message', { source: (view.getByTitle(title) as HTMLIFrameElement).contentWindow, origin, data: { type: 'castudio:ready', projectId: 'cad-one' } }))
  const relocated = (request: Partial<CadOpenRequest> = {}): CadState => ({
    ...withRequest(request), projects: [{ ...base.projects[0]!, workspaceUrl: `${moved}/?embedded=1&harness=dsh&project=cad-one` }],
  })
  rerenderCad(view, props('C:/CAD', relocated()))
  // jsdom may replace the frame's window when its source changes, so the spy is taken after the change;
  // a request already sent to the old page would not be sent again below.
  const target = (view.getByTitle(title) as HTMLIFrameElement).contentWindow!
  const post = vi.spyOn(target, 'postMessage')
  fireEvent(window, new MessageEvent('message', { source: target, origin: moved, data: { type: 'castudio:ready', projectId: 'cad-one' } }))
  expect(post).toHaveBeenCalledWith({ type: 'castudio:open', sessionId: 'native-session', seq: 1, projectId: 'cad-one', path: 'a.step' }, moved)
  post.mockClear()
  for (const other of [{ sessionId: 'other-session' as SessionId }, { projectId: 'other' }])
    rerenderCad(view, props('C:/CAD', relocated({ seq: 5, ...other })))
  expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'castudio:open' }), expect.anything())
  post.mockRestore()
})

it('opens a chosen part without a path when the part has no model file yet', () => {
  const view = renderCad(props())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin, data: { type: 'castudio:ready', projectId: 'cad-one' } }))
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  const request = { seq: 1, sessionId: nativeId, projectId: 'cad-one', part: 'lid' }
  rerenderCad(view, props('C:/CAD', { ...base, openRequests: { [nativeId]: request } }))
  expect(post).toHaveBeenCalledWith({ type: 'castudio:open', sessionId: 'native-session', seq: 1, projectId: 'cad-one', part: 'lid' }, origin)
  post.mockRestore()
})

it('blocks stale draft edits and read-only constraint actions across retained tabs', () => {
  const face = props('C:/CAD', withRequest({ part: 'z-bracket', revision: 'old', readOnly: true }))
  const view = renderCad(face)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const send = (data: object) => fireEvent(window, new MessageEvent('message', {
    source: frame.contentWindow, origin, data: { projectId: 'cad-one', ...data },
  }))
  send({ type: 'castudio:ready', page: 'current' })
  send({ type: 'castudio:constraint', partId: 'Z', rows: ['x'], index: 0, value: 'y' })
  expect(face.constraintAction).not.toHaveBeenCalled()
  const draft = { type: 'castudio:draft', text: 'stale' }
  send({ ...draft, sessionId: 'another' })
  send({ ...draft, page: 'old' })
  rerenderCad(view, { ...face, useTabInfo: () => ({ tab: { visible: false } }) })
  send(draft)
  expect(face.appendContext).not.toHaveBeenCalled()
  rerenderCad(view, face)
  send({ ...draft, text: 'current', page: 'current' })
  expect(face.appendContext.mock.calls).toEqual([[nativeId, 'current']])
})

it('invalidates a pending constraint edit when another page becomes ready', () => {
  const face = props()
  const view = renderCad(face)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const send = (data: object) => fireEvent(window, new MessageEvent('message', {
    source: frame.contentWindow, origin, data: { projectId: 'cad-one', ...data },
  }))
  send({ type: 'castudio:ready', page: 'one' })
  send({ type: 'castudio:constraint', partId: 'Z', rows: ['x'], index: 0, value: 'y' })
  const current = (face.constraintAction.mock.calls[0] as unknown as [string, object, () => boolean])[2]
  expect(current()).toBe(true)
  send({ type: 'castudio:ready', page: 'two' })
  expect(current()).toBe(false)
})

it('only unlinks geometry pins owned by this draft in a shared project', () => {
  const view = renderCad(props())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  const remove = (sessionId?: string) => {
    const ref = JSON.stringify({ sessionId, projectId: 'cad-one', label: 'L',
      selection: { pinId: 'pin', meshId: 'm', name: 'L', file: 'L.step', isDemo: false } })
    fireEvent(window, new CustomEvent('draft-reference-removed', { detail: { source: 'castudio-selection', ref } }))
  }
  remove('other')
  remove()
  expect(post).not.toHaveBeenCalled()
  remove(nativeId)
  expect(post).toHaveBeenCalledWith({ type: 'castudio:unlink-pin', projectId: 'cad-one', pinId: 'pin' }, origin)
  post.mockRestore()
})

it('does not replay a consumed file after a manual part switch and session remount', () => {
  const controller = new CadController({
    request: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), onEvent: vi.fn(), workspaceUrl: vi.fn(),
  }, async () => {})
  controller.snapshot.set(base)
  controller.requestOpen(nativeId, { projectId: 'cad-one', part: 'a', path: 'a.step' })
  const mount = (page: string) => {
    const face = props('C:/CAD', controller.snapshot.getSnapshot())
    face.acknowledgeOpen.mockImplementation((id, seq) => controller.acknowledgeOpen(id, seq))
    const view = renderCad(face)
    const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
    const post = vi.spyOn(frame.contentWindow!, 'postMessage')
    const send = (data: object) => fireEvent(window, new MessageEvent('message', {
      source: frame.contentWindow, origin, data: { projectId: 'cad-one', page, ...data },
    }))
    send({ type: 'castudio:ready' })
    return { view, send, opens: () => post.mock.calls.map(([data]) => data).filter(data => data.type === 'castudio:open') }
  }
  const first = mount('first')
  expect(first.opens()).toHaveLength(1)
  const opened = { ...first.opens()[0], type: 'castudio:opened' }
  first.send({ ...opened, page: 'old' })
  first.send({ ...opened, error: 'not ready' })
  expect(controller.snapshot.getSnapshot().openRequests[nativeId]?.path).toBe('a.step')
  first.send(opened)
  first.send({ type: 'castudio:part-changed', part: 'b' })
  first.view.unmount()
  const restored = mount('restored')
  expect(restored.opens()).toEqual([])
  restored.view.unmount()
  controller.requestOpen(nativeId, { projectId: 'cad-one', part: 'a', path: 'a.step' })
  expect(mount('explicit').opens()).toMatchObject([{ seq: 2, path: 'a.step' }])
})

it('acknowledges the selection insertion result, including refusal and hidden tabs', () => {
  const face = props()
  const view = renderCad(face)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const channel = new MessageChannel()
  const reply = vi.spyOn(channel.port1, 'postMessage')
  const send = () => fireEvent(window, new MessageEvent('message', {
    source: frame.contentWindow, origin, ports: [channel.port1],
    data: { type: 'castudio:selection', projectId: 'cad-one', selection: { name: 'Face' } },
  }))
  send()
  expect(reply).toHaveBeenLastCalledWith({ applied: true })
  face.attachSelection.mockReturnValueOnce(false)
  send()
  expect(reply).toHaveBeenLastCalledWith({ applied: false })
  face.useTabInfo = () => ({ tab: { visible: false } })
  rerenderCad(view, face)
  send()
  expect(face.attachSelection).toHaveBeenCalledTimes(2)
  expect(reply).toHaveBeenCalledTimes(3)
  expect(reply).toHaveBeenLastCalledWith({ applied: false })
  channel.port1.close()
  channel.port2.close()
})

it('keeps explicit drafts and read-only previews when the workbench creates a part', () => {
  const target = { projectId: 'cad-one', part: 'a', partId: 'a-id', revision: null }
  for (const state of [withRequest({ ...target, readOnly: true }), { ...base, editTargets: { [nativeId]: target } }]) {
    const face = props('C:/CAD', state)
    const view = renderCad(face)
    const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
    for (const type of ['castudio:ready', 'castudio:part-created']) {
      fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin,
        data: { type, projectId: 'cad-one', page: 'p', sessionId: nativeId, part: 'b', partId: 'b-id' } }))
    }
    expect(face.followCreated).not.toHaveBeenCalled()
    view.unmount()
  }
})

it('accepts only the current session and page once the workbench identifies both', () => {
  const face = props()
  const view = renderCad(face)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const send = (data: object) => fireEvent(window, new MessageEvent('message', {
    source: frame.contentWindow, origin, data: { projectId: 'cad-one', ...data },
  }))
  const current = { page: 'two', sessionId: nativeId }
  const created = { type: 'castudio:part-created', part: 'lid', partId: 'lid-id' }
  send(created)
  send({ type: 'castudio:ready', sessionId: nativeId, page: 'one' })
  send({ type: 'castudio:ready', ...current })
  send({ type: 'castudio:ready', page: 'unidentified' })
  const edit = { type: 'castudio:constraint', partId: 'Z', rows: ['width'], index: 0, value: '10' }
  for (const stale of [{}, { sessionId: nativeId }, { page: 'two' },
    { ...current, page: 'one' }, { ...current, sessionId: 'elsewhere' }]) {
    send({ ...stale, type: 'castudio:draft', text: 'discard' })
    send({ ...stale, type: 'castudio:selection', selection: { name: 'discard' } })
    send({ ...stale, ...edit })
    send({ ...stale, ...created })
  }
  expect(face.appendContext).not.toHaveBeenCalled()
  expect(face.attachSelection).not.toHaveBeenCalled()
  expect(face.constraintAction).not.toHaveBeenCalled()
  send({ ...current, ...created, part: 'default' })
  send({ ...current, ...created, type: 'castudio:part-changed' })
  expect(face.followCreated).not.toHaveBeenCalled()
  send({ ...current, ...created })
  expect(face.followCreated).toHaveBeenCalledExactlyOnceWith(nativeId, 'cad-one', 'lid-id', 'lid', expect.any(Function))
  const currentCreation = face.followCreated.mock.calls[0]![4]
  expect(currentCreation()).toBe(true)
  send({ ...current, ...created, type: 'castudio:part-deleted' })
  expect(currentCreation()).toBe(false)
  expect(face.partDeleted).toHaveBeenCalledExactlyOnceWith('cad-one', 'lid-id', 'lid')
  send({ ...current, type: 'castudio:draft', text: 'keep' })
  send({ ...current, type: 'castudio:selection', selection: { name: 'keep' } })
  send({ ...current, ...edit })
  expect(face.appendContext).toHaveBeenCalledExactlyOnceWith(nativeId, 'keep')
  expect(face.attachSelection).toHaveBeenCalledOnce()
  const valid = (face.constraintAction.mock.calls[0] as unknown as [string, object, () => boolean])[2]
  send({ type: 'castudio:part-changed', page: 'one', sessionId: nativeId })
  expect(valid()).toBe(true)
  send({ type: 'castudio:part-changed', ...current })
  expect(valid()).toBe(false)
})

it('reports the staged part only while unsent, idle and in this project and session', () => {
  const target = { projectId: 'cad-one', part: 'b', partId: 'id-b', revision: null }
  const state = { ...base, editTargets: { [nativeId]: target } }
  const view = renderCad(props('C:/CAD', state))
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  const ready = () => fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, origin,
    data: { type: 'castudio:ready', page: 'page', projectId: 'cad-one', sessionId: nativeId } }))
  ready()
  const lastBusy = () => post.mock.calls.filter(([payload]) => payload.type === 'castudio:busy').at(-1)?.[0]
  expect(lastBusy()).toMatchObject({ stagedPartId: 'id-b', busy: false })
  rerenderCad(view, props('C:/CAD', state, true))
  expect(lastBusy()).not.toHaveProperty('stagedPartId')
  rerenderCad(view, props('C:/CAD', state))
  expect(lastBusy()).toMatchObject({ stagedPartId: 'id-b', busy: false })
  rerenderCad(view, props('C:/CAD', { ...base, editTargets: { [nativeId]: { projectId: target.projectId, part: target.part, partId: target.partId } } }))
  expect(lastBusy()).not.toHaveProperty('stagedPartId')
  rerenderCad(view, props('C:/CAD', { ...base, editTargets: { [nativeId]: { ...target, projectId: 'other' }, ['other' as SessionId]: target } }))
  ready()
  expect(lastBusy()).not.toHaveProperty('stagedPartId')
})

function parameterWorkspace() {
  let review!: (signal: AbortSignal, published?: undefined, checkPick?: boolean) => Promise<boolean> | undefined
  const binding = { ...props(), bindParameterReview: (_id: SessionId, check: typeof review) => {
    review = check
    return vi.fn()
  } }
  const view = renderCad(binding)
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const origin = 'http://127.0.0.1:4317'
  const ready = (page: string) => fireEvent(window, new MessageEvent('message', {
    source: frame.contentWindow, origin, data: { type: 'castudio:ready', sessionId: 'native-session',
      projectId: 'cad-one', parameterReview: true, page },
  }))
  const signal = new AbortController().signal
  expect(review(signal)).toBeUndefined()
  ready('first')
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  function latestPort() {
    const call = post.mock.calls.at(-1)! as unknown as [unknown, string, [MessagePort]]
    expect(call[0]).toMatchObject({ page: 'first', type: 'castudio:check-parameters', sessionId: 'native-session' })
    expect(call[1]).toBe(origin)
    return call[2][0]
  }
  const open = () => ({ result: review(signal)!, port: latestPort() })
  return { view, open, ready, review, latestPort }
}

it('asks before losing an unquoted pick, keeps the draft for insertion and respects the parameter review', async () => {
  const { view, review, latestPort } = parameterWorkspace()
  const attempt = () => {
    const result = review(new AbortController().signal, undefined, true)!
    const port = latestPort()
    const response = new Promise(resolve => { port.onmessage = e => resolve(e.data) })
    port.postMessage({ state: 'pick', details: '3 meshes' })
    return { result, port, response }
  }
  const first = attempt()
  fireEvent.click(await view.findByText(zh.quoteDraft))
  await expect(first.response).resolves.toBe('quote')
  await expect(first.result).resolves.toBe(false)
  first.port.close()
  const second = attempt()
  fireEvent.click(await view.findByText(zh.omitPick))
  await expect(second.response).resolves.toBe('omit')
  second.port.postMessage({ state: 'clean' })
  await expect(second.result).resolves.toBe(true)
  second.port.close()
})

it('reviews a live parameter draft through its own page and waits for publication before sending', async () => {
  const { view, open, ready } = parameterWorkspace()
  const clean = open()
  clean.port.postMessage({ state: 'clean' })
  await expect(clean.result).resolves.toBe(true)
  clean.port.close()
  const held = open()
  held.port.postMessage({ state: 'dirty', kind: 'slider', details: '孔径 8 → 12' })
  fireEvent.click(await view.findByText(zh.returnToEdit))
  await expect(held.result).resolves.toBe(false)
  held.port.close()
  const changed = open()
  changed.port.postMessage({ state: 'dirty', kind: 'slider', details: '孔径 8 → 12' })
  const apply = vi.fn()
  changed.port.onmessage = e => { apply(e.data) }
  const button = await view.findByText(zh.applySend)
  vi.useFakeTimers()
  try {
    fireEvent.click(button)
    vi.advanceTimersByTime(600_000)
    expect(view.getByText(zh.applyingParameters)).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
  await waitFor(() => expect(apply).toHaveBeenCalledWith('apply'))
  expect(view.getByText(zh.applyingParameters)).toBeTruthy()
  changed.port.postMessage({ state: 'applied' })
  await expect(changed.result).resolves.toBe(true)
  changed.port.close()
  const stale = open()
  ready('second')
  await expect(stale.result).resolves.toBe(false)
  stale.port.close()
})

it('holds a send when the workbench sends a malformed revision receipt', async () => {
  const { open } = parameterWorkspace()
  const { port, result } = open()
  port.postMessage({ state: 'clean', publication: { partId: 'tank', from: [false], to: 'new' } })
  await expect(result).rejects.toThrow(zh.parametersHeld)
  port.close()
})

it.each(['button', 'escape'])('leaves a running rebuild via %s without accepting its late publication', async exit => {
  const { view, open } = parameterWorkspace()
  const { port, result } = open()
  port.postMessage({ state: 'dirty', kind: 'table', details: '孔径 12' })
  fireEvent.click(await view.findByText(zh.applySend))
  if (exit === 'button') fireEvent.click(view.getByText(zh.returnToEdit))
  else fireEvent(view.getByRole('dialog', { hidden: true }), new Event('cancel', { cancelable: true }))
  port.postMessage({ state: 'applied' })
  await expect(result).resolves.toBe(false)
  expect(view.queryByText(zh.applyingParameters)).toBeNull()
  port.close()
})

it.each([false, true])('retries a reviewed sheet after returning to edit and a failed send (clear=%s)', async clear => {
  const { view, review, latestPort } = parameterWorkspace()
  const sheets = createSheetSubmission()
  const ctx = new Context()
  const sink = vi.fn<SessionInputDeps['defaultSink']>(async () => ({ kind: 'success' }))
    .mockResolvedValueOnce({ kind: 'error' })
  const shell: SessionInputShell = new SessionInputShell({
    actx: ctx, defaultSink: sink,
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token },
    reviewPrompt: attempt => ({
      text: sheets.isConfirmation(shell) ? attempt.draftSnapshot : attempt.draftSnapshot + analysisRequest,
      pending: review(attempt.signal)!,
    }),
  })
  onTestFinished(() => { shell.dispose(); ctx.fiber.dispose() })
  const sheet = { rows: clear ? [] : ['孔径 12', '厚度 5'], clear, mode: 'queue' as const, revision: 1 }
  const confirm = () => {
    sheets.submit(shell, shell.snapshot, sheet)
    expect(shell.snapshot.phase).toBe('sending')
    return latestPort()
  }
  const first = confirm()
  first.postMessage({ state: 'dirty', kind: 'slider', details: '孔径 12' })
  fireEvent.click(await view.findByText(zh.returnToEdit))
  await waitFor(() => expect(shell.snapshot).toMatchObject({ phase: 'plain', draft: '' }))
  expect(sink).not.toHaveBeenCalled()
  first.close()
  for (const count of [1, 2]) {
    const port = confirm()
    port.postMessage({ state: 'clean' })
    await waitFor(() => expect(shell.snapshot).toMatchObject({ phase: 'plain', draft: '' }))
    expect(sink).toHaveBeenCalledTimes(count)
    expect(sink.mock.calls.at(-1)![0]).toBe(clear ? clearReviewedRows : reviewedPrompt('', sheet.rows))
    port.close()
  }
})

it('does not resend theme or busy when project metadata refreshes or confirmed rows stay identical', () => {
  const rows = [{ projectId: 'cad-one', partId: 'p1', reviewId: 'r1', rows: ['壁厚 4 mm'] }]
  const make = (projects = base.projects, confirmed = rows) => {
    const snapshot = { confirmed }
    return { ...props('C:/CAD', { ...base, projects }), reviewSource: () => ({ subscribe: () => () => {}, getSnapshot: () => snapshot }) }
  }
  const view = renderCad(make())
  const frame = view.getByTitle('CAD 工作台') as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, 'postMessage')
  rerenderCad(view, make([{ ...base.projects[0]!, name: 'CAD 2' }], [{ ...rows[0]!, rows: [...rows[0]!.rows] }]))
  expect(post).not.toHaveBeenCalled()
  post.mockRestore()
})
