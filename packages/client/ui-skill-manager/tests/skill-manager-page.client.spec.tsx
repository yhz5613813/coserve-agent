// @vitest-environment jsdom
/**
 * The Skills page as the user sees it: the list and its states, the add
 * menu's file pickers, upload notices, and the replace and remove dialogs.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowAllAccess, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ManagedSkill } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SkillManagerSnapshot } from '../src/client/controller.ts'
import { SkillManagerPage, type SkillManagerPageProps } from '../src/client/SkillManagerPage.tsx'
import { en, zh } from '../src/client/locales.ts'

const ROOT = '/home/user/.coserve/skills'
const PDF: ManagedSkill = { entry: 'pdf-tools', name: 'pdf-tools', description: 'Work with PDF files.', path: `${ROOT}/pdf-tools/SKILL.md`, valid: true, bytes: 2048, files: 3 }
const BROKEN: ManagedSkill = { entry: 'broken', name: 'broken', description: '', path: `${ROOT}/broken/SKILL.md`, valid: false, error: 'missing YAML frontmatter', bytes: 12, files: 1 }

afterEach(cleanup)

interface MountOptions {
  readonly sessionSelected?: boolean
  readonly dictionary?: typeof en | typeof zh
}

function mount(initial: Partial<SkillManagerSnapshot> = {}, options: MountOptions = {}) {
  const skills = createSnapshotStore<SkillManagerSnapshot>({ catalog: { status: 'ready', list: { root: ROOT, skills: [PDF, BROKEN] } }, upload: { phase: 'idle' }, ...initial })
  const selected = createSnapshotStore(options.sessionSelected ?? true)
  const props = {
    useSessions: select => select({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
    useWorkspaces: select => select({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
    usePanelInfo: select => select({ activePanelId: 'skills' as MainPanelId }),
    useSessionStatus: select => select(new Map()),
    useSessionRetainInfo: () => undefined,
    useResource: () => { throw new Error('The Skills page loads no document resources') },
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    useSkills: select => select(skills.getSnapshot()),
    useSessionSelected: select => select(selected.getSnapshot()),
    onRetry: vi.fn(),
    onAddFolder: vi.fn(),
    onAddArchive: vi.fn(),
    onConfirmReplace: vi.fn(),
    onDismissUpload: vi.fn(),
    onRemove: vi.fn<SkillManagerPageProps['onRemove']>(async () => undefined),
    onOpenSkill: vi.fn(),
    t: makeTranslate(options.dictionary ?? en),
  } as SkillManagerPageProps
  const view = render(<SkillManagerPage {...props} />)
  return {
    props,
    update(next: Partial<SkillManagerSnapshot>) {
      skills.set({ ...skills.getSnapshot(), ...next })
      view.rerender(<SkillManagerPage {...props} />)
    },
  }
}

function rows(): HTMLElement[] {
  return within(screen.getByRole('list', { name: en['list.label'] })).getAllByRole('listitem')
}

describe('SkillManagerPage', () => {
  it('lists each skill with its description, size, and a warning for an invalid one', () => {
    mount()
    expect(screen.getByRole('heading', { name: 'Skills' })).toBeDefined()
    expect(screen.getByText(`Installed in ${ROOT}`)).toBeDefined()
    const [pdf, broken] = rows()
    expect(within(pdf!).getByText('Work with PDF files.')).toBeDefined()
    expect(within(pdf!).getByText('3 files · 2.0 KB')).toBeDefined()
    expect(within(broken!).getByText('Cannot load')).toBeDefined()
    expect(within(broken!).getByText('missing YAML frontmatter')).toBeDefined()
  })

  it('filters by name or description and says when nothing matches', () => {
    mount()
    const search = screen.getByRole('searchbox', { name: 'Search skills' })
    fireEvent.change(search, { target: { value: 'pdf files' } })
    expect(rows()).toHaveLength(1)
    fireEvent.change(search, { target: { value: 'nothing' } })
    expect(screen.getByText('No skills match')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(rows()).toHaveLength(2)
  })

  it('shows the empty state, the loading state, and a retry after a failed read', () => {
    const page = mount({ catalog: { status: 'ready', list: { root: ROOT, skills: [] } } })
    expect(screen.getByRole('heading', { name: 'No skills yet' })).toBeDefined()
    page.update({ catalog: { status: 'loading', list: undefined } })
    expect(screen.getByRole('status', { name: 'Loading skills' })).toBeDefined()
    page.update({ catalog: { status: 'error', list: undefined } })
    expect(screen.getByRole('alert').textContent).toBe('Could not read the skill list')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(page.props.onRetry).toHaveBeenCalledOnce()
  })

  it('hands a chosen folder or archive to the upload actions', async () => {
    const { props } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }))
    expect(await screen.findByRole('menuitem', { name: 'Choose a folder…' })).toBeDefined()
    const folder = screen.getByLabelText('Choose a folder…', { selector: 'input' })
    expect(folder.hasAttribute('webkitdirectory')).toBe(true)
    const files = [new File(['x'], 'SKILL.md')]
    fireEvent.change(folder, { target: { files } })
    expect(props.onAddFolder).toHaveBeenCalledWith(files)
    const archive = new File(['zip'], 'tool.zip')
    fireEvent.change(screen.getByLabelText('Choose a .zip archive…', { selector: 'input' }), { target: { files: [archive] } })
    expect(props.onAddArchive).toHaveBeenCalledWith(archive)
  })

  it('reports upload progress, success, and Host refusals with their detail', () => {
    const page = mount({ upload: { phase: 'installing', files: 2, bytes: 3 * 1024 * 1024 } })
    expect(screen.getByRole('status').textContent).toBe('Uploading and installing 2 files (3.0 MB)')
    expect(screen.getByRole('button', { name: 'Add skill' }).hasAttribute('disabled')).toBe(true)
    page.update({ upload: { phase: 'installed', name: 'pdf-tools', replaced: false } })
    expect(screen.getByRole('status').textContent).toBe('Installed the skill “pdf-tools”')
    page.update({ upload: { phase: 'failed', error: { code: 'INVALID_NAME', message: 'SKILL.md: invalid skill name "PDF"' } } })
    expect(screen.getByRole('alert').textContent).toBe(`${en['error.INVALID_NAME']}Details: SKILL.md: invalid skill name "PDF"`)
    page.update({ upload: { phase: 'failed', error: { code: 'NO_SKILL_MD', found: ['notes/', 'README.md'] } } })
    expect(screen.getByRole('alert').textContent).toContain('Found: notes/, README.md')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(page.props.onDismissUpload).toHaveBeenCalledOnce()
  })

  it('asks before replacing an installed skill', () => {
    const { props } = mount({ upload: { phase: 'confirm', name: 'pdf-tools', files: 1, bytes: 10 } })
    const dialog = screen.getByRole('dialog', { name: 'Replace the skill “pdf-tools”?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace' }))
    expect(props.onConfirmReplace).toHaveBeenCalledOnce()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(props.onDismissUpload).toHaveBeenCalledOnce()
  })

  it('opens SKILL.md only while a session is selected', () => {
    const { props } = mount({}, { sessionSelected: false })
    const open = within(rows()[0]!).getByRole('button', { name: 'Open SKILL.md' })
    expect(open.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(open)
    expect(props.onOpenSkill).not.toHaveBeenCalled()
    cleanup()
    const selected = mount()
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Open SKILL.md' }))
    expect(selected.props.onOpenSkill).toHaveBeenCalledWith(PDF.path)
  })

  it('removes after confirmation and keeps the dialog open with the refusal', async () => {
    const { props } = mount()
    vi.mocked(props.onRemove).mockResolvedValueOnce({ code: 'NOT_FOUND', message: 'skill "pdf-tools" is not installed' })
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Remove' }))
    const dialog = screen.getByRole('dialog', { name: 'Remove the skill “pdf-tools”?' })
    expect(within(dialog).getByText(/deletes “pdf-tools” and all its files/)).toBeDefined()
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' })) })
    expect(props.onRemove).toHaveBeenCalledWith('pdf-tools')
    expect(within(dialog).getByRole('alert').textContent).toContain('This skill no longer exists.')

    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' })) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders Chinese copy from the zh dictionary', () => {
    mount({}, { dictionary: zh })
    expect(screen.getByRole('button', { name: '添加技能' })).toBeDefined()
    expect(screen.getByText(`安装位置：${ROOT}`)).toBeDefined()
  })
})
