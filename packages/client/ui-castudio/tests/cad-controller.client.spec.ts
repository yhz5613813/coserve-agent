import { describe, expect, it, vi } from 'vitest'
import { CadController, cadErrorKind, projectForWorkspace } from '../src/client/cad-controller.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StudioBridge, StudioServiceStatus } from '../src/client/types.ts'

interface Row { id: string; name: string; workspacePath: string }

/** A transport that answers like the local CAD service and tracks the projects it created. */
function harness() {
  const projects: Row[] = [{ id: 'project-1', name: 'CAD', workspacePath: 'C:\\CAD\\project' }]
  const request = vi.fn(async (path: string, method?: string) => {
    if (path === '/api/dsh/projects') return projects.map(item => ({ ...item }))
    if (path === '/api/projects' && method === 'POST') {
      const created = { id: 'project-2', name: '新设计', workspacePath: 'C:\\CAD\\project-2' }
      projects.push(created)
      return { ...created }
    }
    if (method === 'DELETE' && path.startsWith('/api/projects/')) {
      const id = path.slice('/api/projects/'.length)
      projects.splice(projects.findIndex(item => item.id === id), 1)
      return { deleted: true, id }
    }
    return { ok: true }
  })
  const transport = {
    request, subscribe: vi.fn(), unsubscribe: vi.fn(), onEvent: vi.fn(),
    workspaceUrl: vi.fn(async (id: string) => `http://127.0.0.1:4317/?embedded=1&project=${id}`),
  } as unknown as StudioBridge
  return { transport, request, projects }
}

const createdProject = expect.objectContaining({ id: 'project-2', name: '新设计' })

describe('native CAD workspace integration', () => {
  it('prepares the project and opens its actual native workspace without starting a Pi conversation', async () => {
    const { transport, request } = harness()
    const open = vi.fn(async () => {})
    const controller = new CadController(transport, open)
    await controller.load()
    expect(await controller.open('project-1')).toBe(true)
    expect(request).toHaveBeenNthCalledWith(1, '/api/dsh/projects')
    expect(request).toHaveBeenNthCalledWith(2, '/api/dsh/projects/project-1/prepare', 'POST')
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'project-1', workspacePath: 'C:\\CAD\\project', workspaceUrl: expect.stringContaining('harness=dsh') }))
    expect(transport.subscribe).not.toHaveBeenCalled()
    expect(projectForWorkspace(controller.snapshot.getSnapshot().projects, 'c:/CAD/project/')).toBeDefined()
    expect(projectForWorkspace(controller.snapshot.getSnapshot().projects, 'C:/CAD/project-other')).toBeUndefined()
  })

  it('reports preparation failures as operation errors and allows a retry', async () => {
    const { transport, request } = harness()
    const open = vi.fn(async () => {})
    const controller = new CadController(transport, open)
    await controller.load()
    request.mockRejectedValueOnce(new Error('service unavailable'))
    expect(await controller.open('project-1')).toBe(false)
    expect(open).not.toHaveBeenCalled()
    expect(controller.snapshot.getSnapshot()).toMatchObject({ pending: false, error: { kind: 'operation', message: expect.stringContaining('service unavailable') } })
    expect(await controller.open('project-1')).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('does not navigate after disposal while preparation is in flight', async () => {
    const { transport, request } = harness()
    const open = vi.fn(async () => {})
    const controller = new CadController(transport, open)
    await controller.load()
    let release!: () => void
    request.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ ok: true }) }))
    const pending = controller.open('project-1')
    controller.dispose()
    release()
    expect(await pending).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })

  it('distinguishes an unreachable service from a rejected operation', () => {
    expect(cadErrorKind(new TypeError('fetch failed'))).toBe('connection')
    expect(cadErrorKind(new Error('connect ECONNREFUSED 127.0.0.1:4317'))).toBe('connection')
    expect(cadErrorKind(new Error('项目里还有 2 个文件'))).toBe('operation')
  })

  it('creates a project and opens it only after it exists', async () => {
    const { transport, request } = harness()
    const open = vi.fn(async () => {})
    const controller = new CadController(transport, open)
    await controller.load()
    expect(await controller.create('新设计', 'open')).toBe(true)
    expect(request).toHaveBeenCalledWith('/api/projects', 'POST', { name: '新设计' })
    expect(open).toHaveBeenCalledWith(createdProject)
    expect(controller.snapshot.getSnapshot()).toMatchObject({
      notice: null,
      error: null,
      projects: expect.arrayContaining([createdProject]),
    })
  })

  it('keeps a created project when opening its workspace fails, and retries without recreating it', async () => {
    const { transport, request } = harness()
    const open = vi.fn(async (): Promise<void> => { throw new Error('workspace busy') })
    const controller = new CadController(transport, open)
    await controller.load()
    expect(await controller.create('新设计', 'open')).toBe(true)
    const state = controller.snapshot.getSnapshot()
    expect(state.error).toBeNull()
    expect(state.notice).toMatchObject({ kind: 'open-failed', projectId: 'project-2', projectName: '新设计' })
    expect(state.projects.map(project => project.id)).toEqual(['project-1', 'project-2'])
    open.mockResolvedValue(undefined)
    expect(await controller.retryOpen('project-2')).toBe(true)
    expect(open).toHaveBeenCalledTimes(2)
    expect(controller.snapshot.getSnapshot().notice).toBeNull()
    expect(request.mock.calls.filter(([path, method]) => path === '/api/projects' && method === 'POST')).toHaveLength(1)
  })

  it('creates without leaving the current conversation when asked to', async () => {
    const { transport } = harness()
    const open = vi.fn(async () => {})
    const controller = new CadController(transport, open)
    await controller.load()
    expect(await controller.create('新设计', 'keep')).toBe(true)
    expect(open).not.toHaveBeenCalled()
    expect(controller.snapshot.getSnapshot().notice).toMatchObject({ kind: 'created', projectId: 'project-2' })
    controller.dismissNotice()
    expect(controller.snapshot.getSnapshot().notice).toBeNull()
  })

  it('deletes a project and drops the DSH workspace registered for it', async () => {
    const { transport, request } = harness()
    const forget = vi.fn(async () => {})
    const controller = new CadController(transport, async () => {}, forget)
    await controller.load()
    expect(await controller.remove('project-1')).toBe(true)
    expect(request).toHaveBeenCalledWith('/api/projects/project-1', 'DELETE')
    expect(forget).toHaveBeenCalledWith(expect.objectContaining({ id: 'project-1' }))
    expect(controller.snapshot.getSnapshot().projects).toEqual([])
  })

  it('surfaces a refused delete instead of dropping the project locally', async () => {
    const { transport, request } = harness()
    const controller = new CadController(transport, async () => {})
    await controller.load()
    request.mockRejectedValueOnce(new Error('项目里还有 2 个文件（例如 models/a.step），请先清空模型和产物再删除'))
    expect(await controller.remove('project-1')).toBe(false)
    expect(controller.snapshot.getSnapshot().error).toMatchObject({ kind: 'operation' })
    expect(controller.snapshot.getSnapshot().projects.map(project => project.id)).toEqual(['project-1'])
  })

  it('records the host color scheme and locale the embedded workbench starts with', () => {
    const controller = new CadController(harness().transport, async () => {})
    controller.setTheme('dark')
    controller.setLocale('zh')
    expect(controller.snapshot.getSnapshot()).toMatchObject({ theme: 'dark', locale: 'zh' })
  })

  it('reloads a failed project list once the desktop service becomes ready, and restarts it on request', async () => {
    const { transport, request } = harness()
    let publish: (status: StudioServiceStatus) => void = () => {}
    const restart = vi.fn(async () => {})
    const bridge: StudioBridge = { ...transport, service: {
      status: async () => ({ state: 'failed', reason: 'port-in-use', detail: 'code 76' }),
      restart,
      onStatus: (listener) => { publish = listener; return () => {} },
    } }
    const controller = new CadController(bridge, async () => {})
    await vi.waitFor(() => expect(controller.snapshot.getSnapshot().service).toMatchObject({ state: 'failed', reason: 'port-in-use' }))
    request.mockRejectedValueOnce(new Error('CAStudio service is not available (failed: port-in-use)'))
    expect(await controller.load()).toBe(false)
    await controller.restartService()
    expect(restart).toHaveBeenCalledTimes(1)
    publish({ state: 'starting' })
    publish({ state: 'ready' })
    await vi.waitFor(() => expect(controller.snapshot.getSnapshot().projects.map(project => project.id)).toEqual(['project-1']))
    expect(controller.snapshot.getSnapshot()).toMatchObject({ error: null, service: { state: 'ready' } })
    publish({ state: 'ready' })
    expect(request.mock.calls.filter(([path]) => path === '/api/dsh/projects')).toHaveLength(2)
  })

  it('numbers every request to show a file so a frame can tell a new request from one it already sent', () => {
    const controller = new CadController(harness().transport, async () => {})
    const a = 's1' as SessionId, b = 's2' as SessionId
    expect(controller.snapshot.getSnapshot().openRequests).toEqual({})
    controller.requestOpen('s1' as SessionId, { projectId: 'project-1', path: 'a.step' })
    controller.requestOpen('s1' as SessionId, { projectId: 'project-1', part: 'arm', path: 'a.step' })
    expect(controller.snapshot.getSnapshot().openRequests[a]).toEqual({ seq: 2, sessionId: 's1', projectId: 'project-1', part: 'arm', path: 'a.step' })
    controller.requestOpen(b, { projectId: 'project-1', part: 'lid', readOnly: true, revision: 'r1' })
    controller.requestOpen(b, { projectId: 'project-1', part: 'lid', readOnly: true, revision: 'r2' })
    controller.dismissReference(b, 3)
    expect(controller.snapshot.getSnapshot().openRequests[b]?.revision).toBe('r2')
    controller.dismissReference(b, 4)
    expect(controller.snapshot.getSnapshot().openRequests[b]).toBeUndefined()
    expect(controller.snapshot.getSnapshot().openRequests[a]?.path).toBe('a.step')
  })
})

it('restores only the owning edit target after a historical preview and drops undone targets', () => {
  const controller = new CadController(harness().transport, async () => {})
  const id = 'a' as SessionId, other = 'b' as SessionId
  const target = { projectId: 'p', part: 'l-bracket', partId: 'L' }
  const preview = { projectId: 'p', part: 'z-bracket', partId: 'Z', revision: 'old', readOnly: true }
  const request = () => controller.snapshot.getSnapshot().openRequests[id]
  controller.syncTarget(id, target)
  controller.requestOpen(id, preview)
  controller.syncTarget(id, { ...target })
  expect(request()).toMatchObject(preview)
  controller.syncTarget(other, { ...target, part: 'other' })
  controller.dismissReference(id, request()!.seq)
  expect(request()).toMatchObject(target)
  expect(request()?.readOnly).toBeUndefined()
  controller.syncTarget(id, undefined)
  expect(request()).toBeUndefined()
  expect(controller.snapshot.getSnapshot().openRequests[other]?.part).toBe('other')
})

it('opens a newly selected target over a reference and ignores the late close from that preview', () => {
  const controller = new CadController(harness().transport, async () => {})
  const id = 'a' as SessionId
  controller.requestOpen(id, { projectId: 'p', part: 'z-bracket', revision: 'old', readOnly: true })
  controller.syncTarget(id, { projectId: 'p', part: 'l-bracket', partId: 'L' }, 'select')
  controller.dismissReference(id, 1)
  expect(controller.snapshot.getSnapshot().openRequests[id]).toMatchObject({ seq: 2, part: 'l-bracket', partId: 'L' })
})

it('ignores the initial status when a later service event arrived first', async () => {
  const status = Promise.withResolvers<StudioServiceStatus>()
  const controller = new CadController({ ...harness().transport, service: {
    restart: async () => {}, status: () => status.promise,
    onStatus(listener) { listener({ state: 'ready' }); return () => {} },
  } }, async () => {})
  status.resolve({ state: 'starting' })
  await status.promise
  expect(controller.snapshot.getSnapshot().service?.state).toBe('ready')
})

it('consumes only a matching one-shot request without forgetting the edit target or active preview', () => {
  const controller = new CadController(harness().transport, async () => {})
  const a = 'a' as SessionId, b = 'b' as SessionId
  const target = { projectId: 'root', part: 'lid', partId: 'lid-id' }
  controller.requestOpen(a, { projectId: 'root', path: 'old.step' })
  controller.syncTarget(a, target, 'select')
  controller.requestOpen(b, { ...target, readOnly: true, revision: 'old' })
  controller.acknowledgeOpen(a, 1)
  controller.acknowledgeOpen(b, 2)
  controller.acknowledgeOpen(b, 3)
  expect(controller.snapshot.getSnapshot().openRequests[a]?.seq).toBe(2)
  controller.acknowledgeOpen(a, 2)
  controller.syncTarget(a, target)
  expect(controller.snapshot.getSnapshot().openRequests[a]).toBeUndefined()
  expect(controller.snapshot.getSnapshot().openRequests[b]?.seq).toBe(3)
  controller.requestOpen(a, { ...target, readOnly: true, revision: 'old' })
  controller.dismissReference(a, 4)
  expect(controller.snapshot.getSnapshot().openRequests[a]).toMatchObject({ ...target, seq: 5 })
})

it('keeps a read-only result open during background target changes and returns to the latest target', () => {
  const controller = new CadController(harness().transport, async () => {})
  const session = 'chat' as SessionId
  const request = () => controller.snapshot.getSnapshot().openRequests[session]
  controller.syncTarget(session, { projectId: 'p', part: 'a', partId: 'id-a', revision: 'r1' }, 'select')
  controller.requestOpen(session, { projectId: 'p', part: 'b', partId: 'id-b', revision: 'r0', readOnly: true })
  const preview = request()!
  controller.syncTarget(session, { projectId: 'p', part: 'a' })
  expect(request()).toEqual(preview)
  controller.syncTarget(session, { projectId: 'p', part: 'c', partId: 'id-c' })
  expect(request()).toEqual(preview)
  controller.dismissReference(session, preview.seq)
  expect(request()).toEqual({ sessionId: session, seq: 3, projectId: 'p', part: 'c', partId: 'id-c' })
})

it('distinguishes the pending composer target from both the open result and the committed binding', () => {
  const controller = new CadController(harness().transport, async () => {})
  const session = 'pending' as SessionId
  const target = () => controller.snapshot.getSnapshot().editTargets?.[session]
  controller.syncTarget(session, { projectId: 'p', part: 'a' })
  const pending = { projectId: 'p', part: 'b', partId: 'id-b', revision: null }
  controller.syncTarget(session, pending, 'select')
  controller.acknowledgeOpen(session, 2)
  expect(target()).toEqual(pending)
  controller.requestOpen(session, { projectId: 'p', part: 'c', partId: 'id-c', readOnly: true })
  expect(target()).toEqual(pending)
  controller.syncTarget(session, { projectId: 'p', part: 'b' })
  expect(target()).toEqual({ projectId: 'p', part: 'b', partId: 'id-b' })
  expect(controller.snapshot.getSnapshot().openRequests[session]?.part).toBe('c')
  controller.syncTarget(session, undefined)
  expect(target()).toBeUndefined()
})

it('stages only a verified creation and reads the current selection version without binding', async () => {
  const { transport } = harness()
  const row = { id: 'p--lid', partId: 'new', slug: 'lid', name: 'Lid' }
  const request = vi.fn(async (path: string) => path.endsWith('/parts') ? [row] : { partId: 'old', relationVersion: 4 })
  const controller = new CadController({ ...transport, request }, async () => {})
  const session = 'chat' as SessionId
  await expect(controller.createdPart('p', session, 'new', 'lid', 'stale')).resolves.toMatchObject({ part: row, expectedVersion: 4 })
  await expect(controller.createdPart('p', session, 'old', 'lid', 'stale')).rejects.toThrow('stale')
  await expect(controller.createdPart('p', session, 'new', 'other', 'stale')).rejects.toThrow('stale')
  expect(request).toHaveBeenCalledWith('/api/projects/p/target?selection=1&client=chat')
  expect(controller.snapshot.getSnapshot().openRequests).toEqual({})
})

it('requests a fresh part without binding and refuses to reuse a name', async () => {
  const { transport } = harness()
  const row = { id: 'p--lid', partId: 'new', slug: 'lid', name: 'Lid' }
  const request = vi.fn<StudioBridge['request']>().mockResolvedValueOnce([row]).mockResolvedValueOnce([]).mockResolvedValueOnce(row)
  const controller = new CadController({ ...transport, request }, async () => {})
  await expect(controller.createPart('p', 'LID', 'taken', 'stale')).rejects.toThrow('taken')
  expect(request).toHaveBeenCalledOnce()
  await expect(controller.createPart('p', 'Lid', 'taken', 'stale')).resolves.toMatchObject(row)
  expect(request).toHaveBeenLastCalledWith('/api/projects/p/parts', 'POST', { name: 'Lid', fresh: true })
})

it('retires deleted identities across sessions without clearing a replacement or restoring a deleted target', () => {
  const controller = new CadController(harness().transport, async () => {})
  const a = 'a' as SessionId, b = 'b' as SessionId
  const old = { projectId: 'p', part: 'lid', partId: 'gone' }
  const next = { ...old, partId: 'replacement' }
  controller.syncTarget(a, next)
  controller.requestOpen(a, { ...old, readOnly: true })
  controller.syncTarget(b, old)
  controller.requestOpen(b, { ...next, readOnly: true })
  controller.partDeleted('p', 'gone', 'lid')
  const state = controller.snapshot.getSnapshot()
  expect(state.openRequests[a]).toMatchObject(next)
  expect(state.openRequests[b]).toMatchObject({ ...next, readOnly: true })
  expect(state.editTargets?.[b]).toBeUndefined()
  controller.dismissReference(b, state.openRequests[b]!.seq)
  expect(controller.snapshot.getSnapshot().openRequests[b]).toBeUndefined()
})

it('keeps distinct POSIX workspace names separate and folds Windows drive and UNC paths', () => {
  const projects = [
    { id: 'a', name: 'a', workspacePath: '/Users/test/Cad', workspaceUrl: 'a' },
    { id: 'b', name: 'b', workspacePath: '/Users/test/cad', workspaceUrl: 'b' },
    { id: 'c', name: 'c', workspacePath: '//SERVER/Share/Case', workspaceUrl: 'c' },
  ]
  expect(projectForWorkspace(projects, '/Users/test/cad/')?.id).toBe('b')
  expect(projectForWorkspace(projects, '//server/share/case')?.id).toBe('c')
})

it('clears the staged revision without reopening the already active part on restore', () => {
  const controller = new CadController(harness().transport, async () => {})
  const session = 'committed' as SessionId
  controller.syncTarget(session, { projectId: 'p', part: 'lid', partId: 'id-lid', revision: 'r1' }, 'select')
  controller.acknowledgeOpen(session, 1)
  controller.syncTarget(session, { projectId: 'p', part: 'lid', partId: 'id-lid' })
  expect(controller.snapshot.getSnapshot().editTargets?.[session]).toEqual({ projectId: 'p', part: 'lid', partId: 'id-lid' })
  expect(controller.snapshot.getSnapshot().openRequests[session]).toBeUndefined()
  controller.syncTarget(session, { projectId: 'p', part: 'lid', partId: 'id-lid', revision: 'r2' }, 'select')
  expect(controller.snapshot.getSnapshot().openRequests[session]).toMatchObject({ seq: 2, part: 'lid', revision: 'r2' })
})
