/** The sidebar Skills page: add a skill from a folder or ZIP archive, and list, open, and remove user skills. */
import { useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button, IconArchiveOutlineRegular, IconCloseOutlineRegular, IconFolderOpenOutlineRegular, IconPlusOutlineRegular,
  IconSearchOutlineRegular, IconSkillOutlineRegular, IconWarningOutlineRegular, Input, Menu, MenuItemButton, Modal,
  StateDot, Tag, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ManagedSkill } from '@deepseek-ai/dsh-api-remotes/client'
import type { SkillManagerError, SkillManagerSnapshot, UploadState } from './controller.ts'
import type { SkillManagerLocaleKey } from './locales.ts'
import css from './SkillManagerPage.module.css'

/** Page state and actions injected by the plugin. */
export interface SkillManagerInjected {
  readonly hooks: {
    /** Listed skills and the current upload. */
    readonly skills: HostObservable<SkillManagerSnapshot>
    /** Whether a Session is selected, which the right Sidebar needs to open a file. */
    readonly sessionSelected: HostObservable<boolean>
  }
  /** Read the list again after a failed read. */
  readonly onRetry: () => void
  /** Upload every file of a chosen folder. */
  readonly onAddFolder: (files: readonly File[]) => void
  /** Upload one chosen ZIP archive. */
  readonly onAddArchive: (file: File) => void
  /** Resend the upload awaiting confirmation, replacing the installed skill. */
  readonly onConfirmReplace: () => void
  /** Clear the upload notice or cancel a pending replacement. */
  readonly onDismissUpload: () => void
  /**
   * Remove one listed entry.
   * @returns `undefined` on success, otherwise the failure to show.
   */
  readonly onRemove: (entry: string) => Promise<SkillManagerError | undefined>
  /** Show a skill's Markdown file in the selected Session's right Sidebar. */
  readonly onOpenSkill: (path: string) => void
}

/** Root-scoped page props. */
export type SkillManagerPageProps = PropsRuntime<'main'> & InjectFace<SkillManagerInjected> & PropsLocale<'skillManager'>

type Translate = SkillManagerPageProps['t']

/** The skill awaiting removal confirmation, whether the removal runs, and its refusal. */
interface RemoveDialog {
  readonly skill: ManagedSkill
  readonly pending: boolean
  readonly error?: SkillManagerError
}

function formatSize(bytes: number, t: Translate): string {
  if (bytes < 1024) return t('size.bytes', { value: String(bytes) })
  if (bytes < 1024 * 1024) return t('size.kb', { value: (bytes / 1024).toFixed(1) })
  return t('size.mb', { value: (bytes / 1024 / 1024).toFixed(1) })
}

function errorText(error: SkillManagerError, t: Translate): string {
  if (error.code === 'NO_SKILL_MD') return t('error.NO_SKILL_MD', { found: (error.found ?? []).join(', ') })
  return t(`error.${error.code}` satisfies SkillManagerLocaleKey)
}

/** The failure sentence plus the Host's diagnostic, which names the exact path or field. */
function ErrorNotice({ error, t, onDismiss }: {
  readonly error: SkillManagerError
  readonly t: Translate
  readonly onDismiss?: () => void
}): ReactNode {
  return <div className={clsx(css.notice, css.errorNotice)} role="alert">
    <IconWarningOutlineRegular size={16} className={css.noticeGlyph} />
    <div className={css.noticeText}>
      <p>{errorText(error, t)}</p>
      {error.message !== undefined && error.code !== 'NO_SKILL_MD' && <p className={css.noticeDetail}>{t('error.detail', { message: error.message })}</p>}
    </div>
    {onDismiss !== undefined && <Button size="sm" variant="ghost" className={css.noticeDismiss} aria-label={t('upload.dismiss')} onClick={onDismiss}>
      <IconCloseOutlineRegular />
    </Button>}
  </div>
}

function UploadNotice({ upload, t, onDismiss }: {
  readonly upload: UploadState
  readonly t: Translate
  readonly onDismiss: () => void
}): ReactNode {
  switch (upload.phase) {
    case 'idle':
    case 'confirm':
      return null
    case 'reading':
    case 'installing':
      return <div className={css.notice} role="status">
        <StateDot state="ongoing" />
        <p className={css.noticeText}>{t(upload.phase === 'reading' ? 'upload.reading' : 'upload.installing', {
          files: String(upload.files), size: formatSize(upload.bytes, t),
        })}</p>
      </div>
    case 'installed':
      return <div className={css.notice} role="status">
        <p className={css.noticeText}>{t(upload.replaced ? 'upload.replaced' : 'upload.installed', { name: upload.name })}</p>
        <Button size="sm" variant="ghost" className={css.noticeDismiss} aria-label={t('upload.dismiss')} onClick={onDismiss}>
          <IconCloseOutlineRegular />
        </Button>
      </div>
    case 'failed':
      return <ErrorNotice error={upload.error} t={t} onDismiss={onDismiss} />
  }
}

function SkillRow({ skill, t, sessionSelected, onOpen, onRemove }: {
  readonly skill: ManagedSkill
  readonly t: Translate
  readonly sessionSelected: boolean
  readonly onOpen: () => void
  readonly onRemove: () => void
}): ReactNode {
  const descriptionId = `skill-${skill.entry}-description`
  return <li className={css.row} aria-labelledby={`skill-${skill.entry}-name`} aria-describedby={descriptionId}>
    <IconSkillOutlineRegular className={css.rowGlyph} />
    <div className={css.rowContent}>
      <div className={css.rowTitleLine}>
        <span className={css.rowTitle} id={`skill-${skill.entry}-name`}>{skill.name}</span>
        {!skill.valid && <Tag tone="warning">{t('item.invalid')}</Tag>}
      </div>
      <div id={descriptionId}>
        {skill.description !== '' && <p className={css.rowDescription}>{skill.description}</p>}
        {skill.error !== undefined && <p className={css.rowError}>{skill.error}</p>}
        <p className={css.rowSummary}>{t('item.size', { files: String(skill.files), size: formatSize(skill.bytes, t) })}</p>
      </div>
    </div>
    <div className={css.rowActions} role="group" aria-label={t('item.actions', { name: skill.name })}>
      <Tooltip label={t('item.openUnavailable')} side="bottom" portal disabled={sessionSelected}>
        <Button size="sm" variant="ghost" aria-disabled={!sessionSelected} onClick={() => { if (sessionSelected) onOpen() }}>
          {t('item.open')}
        </Button>
      </Tooltip>
      <Button size="sm" variant="ghost" className={css.removeAction} onClick={onRemove}>
        {t('item.remove')}
      </Button>
    </div>
  </li>
}

/**
 * Render the Skills page.
 * @param props - injected state and actions with localized copy.
 * @returns the page.
 */
export function SkillManagerPage(props: SkillManagerPageProps): ReactNode {
  const { t, useSkills, useSessionSelected, onRetry, onAddFolder, onAddArchive } = props
  const { onConfirmReplace, onDismissUpload, onRemove, onOpenSkill } = props
  const { catalog, upload } = useSkills(snapshot => snapshot)
  const sessionSelected = useSessionSelected(selected => selected)
  const [menuOpen, setMenuOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [removing, setRemoving] = useState<RemoveDialog | undefined>()
  const folderInput = useRef<HTMLInputElement | null>(null)
  const archiveInput = useRef<HTMLInputElement | null>(null)
  const busy = upload.phase === 'reading' || upload.phase === 'installing'
  const skills = catalog.list?.skills
  const rows = useMemo(() => {
    const query = search.trim().toLowerCase()
    return (skills ?? []).filter(skill => skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query))
  }, [skills, search])

  const chooseFolder = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = [...event.currentTarget.files ?? []]
    event.currentTarget.value = ''
    if (files.length > 0) onAddFolder(files)
  }
  const chooseArchive = (event: ChangeEvent<HTMLInputElement>): void => {
    const [file] = event.currentTarget.files ?? []
    event.currentTarget.value = ''
    if (file !== undefined) onAddArchive(file)
  }
  const confirmRemove = (): void => {
    if (removing === undefined || removing.pending) return
    const { skill } = removing
    setRemoving({ skill, pending: true })
    void onRemove(skill.entry).then((error) => {
      setRemoving(error === undefined ? undefined : { skill, pending: false, error })
    })
  }

  return (
    <section className={css.page} aria-label={t('title')}>
      <div className={css.pageScroll}>
        <div className={css.pageContent}>
          <div className={css.pageHeading}>
            <h1>{t('title')}</h1>
            <Menu open={menuOpen} onClose={() => { setMenuOpen(false) }} align="end" portal autoFocus
              anchor={<Button variant="primary" size="sm" className={css.headerAction} icon={<IconPlusOutlineRegular size={13} />}
                aria-haspopup="menu" aria-expanded={menuOpen} disabled={busy} onClick={() => { setMenuOpen(open => !open) }}>
                {t('add.action')}
              </Button>}>
              <MenuItemButton icon={<IconFolderOpenOutlineRegular size={14} />}
                onSelect={() => { setMenuOpen(false); folderInput.current?.click() }}>
                {t('add.folder')}
              </MenuItemButton>
              <MenuItemButton icon={<IconArchiveOutlineRegular size={14} />}
                onSelect={() => { setMenuOpen(false); archiveInput.current?.click() }}>
                {t('add.archive')}
              </MenuItemButton>
            </Menu>
            <input
              ref={(node) => {
                folderInput.current = node
                // React has no typed prop for the non-standard directory picker attribute.
                node?.setAttribute('webkitdirectory', '')
              }}
              className={css.fileInput} type="file" multiple tabIndex={-1} aria-label={t('add.folder')} onChange={chooseFolder}
            />
            <input ref={archiveInput} className={css.fileInput} type="file" accept=".zip,application/zip" tabIndex={-1}
              aria-label={t('add.archive')} onChange={chooseArchive} />
          </div>
          <p className={css.description}>{t('description')}</p>
          {catalog.list !== undefined && <p className={css.root}>{t('root', { path: catalog.list.root })}</p>}
          <UploadNotice upload={upload} t={t} onDismiss={onDismissUpload} />
          {(skills?.length ?? 0) > 0 && <div className={css.searchField}>
            <Input type="search" icon={<IconSearchOutlineRegular />} aria-label={t('search.label')} placeholder={t('search.placeholder')}
              value={search} onChange={(event) => { setSearch(event.target.value) }} />
            {search !== '' && <Button size="sm" className={css.searchClear} aria-label={t('search.clear')} onClick={() => { setSearch('') }}>
              <IconCloseOutlineRegular />
            </Button>}
          </div>}
          {catalog.status === 'loading' && skills === undefined && <div className={css.empty} role="status" aria-label={t('list.loading')}>
            <StateDot state="ongoing" />
          </div>}
          {catalog.status === 'error' && <div className={skills === undefined ? css.empty : css.notice}>
            <p role="alert" className={css.noticeText}>{t('list.error')}</p>
            <Button variant="outline" size="sm" onClick={onRetry}>{t('list.retry')}</Button>
          </div>}
          {skills !== undefined && skills.length === 0 && <div className={css.empty}>
            <IconSkillOutlineRegular size={24} className={css.emptyGlyph} />
            <h2>{t('empty.title')}</h2>
            <p className={css.emptyBody}>{t('empty.body')}</p>
          </div>}
          {skills !== undefined && skills.length > 0 && rows.length === 0 && <div className={css.empty} role="status"><h2>{t('list.noMatches')}</h2></div>}
          {rows.length > 0 && <ul className={css.list} aria-label={t('list.label')}>
            {rows.map(skill => <SkillRow key={skill.entry} skill={skill} t={t} sessionSelected={sessionSelected}
              onOpen={() => { onOpenSkill(skill.path) }} onRemove={() => { setRemoving({ skill, pending: false }) }} />)}
          </ul>}
        </div>
      </div>
      <Modal
        open={upload.phase === 'confirm'}
        title={t('replace.title', { name: upload.phase === 'confirm' ? upload.name : '' })}
        description={t('replace.description')}
        closeLabel={t('dialog.close')}
        onClose={onDismissUpload}
        footer={<div className={css.confirmActions}>
          <Button variant="outline" onClick={onDismissUpload}>{t('replace.cancel')}</Button>
          <Button variant="primary" onClick={onConfirmReplace}>{t('replace.confirm')}</Button>
        </div>}
      />
      <Modal
        open={removing !== undefined}
        title={t('remove.title', { name: removing?.skill.name ?? '' })}
        description={t('remove.description', { entry: removing?.skill.entry ?? '' })}
        closeLabel={t('dialog.close')}
        onClose={() => { if (removing?.pending !== true) setRemoving(undefined) }}
        footer={<div className={css.confirmActions}>
          <Button variant="outline" disabled={removing?.pending === true} onClick={() => { setRemoving(undefined) }}>{t('remove.cancel')}</Button>
          <Button variant="outline" className={css.deleteButton} aria-disabled={removing?.pending === true} onClick={confirmRemove}>
            {t(removing?.pending === true ? 'remove.pending' : 'remove.confirm')}
          </Button>
        </div>}
      >
        {removing?.error !== undefined && <ErrorNotice error={removing.error} t={t} />}
      </Modal>
    </section>
  )
}
