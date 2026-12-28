/** Local application settings for providers installed in the workbench. */
import { useEffect, useState } from 'react'
import { z } from 'zod'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { Button, IconPlusOutlineRegular, IconWarningOutlineRegular, Input, Toast, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { NativeInstallResult } from './types.ts'
import type { NativeNamespace } from './native-plugins.ts'
import css from './NativePlugin.module.css'

type InstallProps = PropsRuntime<'plugins.add.primary'> & PropsLocale<'castudio'> & InjectFace<{ install: () => void }>

/** Open the desktop chooser directly from the primary button. */
export function NativeInstallMenu({ t, onDismiss, install, disabled, buttonClass }: InstallProps) {
  return <Tooltip label={t('installZipHint')} side="bottom" delayMs={500} focusDelayMs={500} portal disabled={disabled}>
    <Button variant="primary" size="sm" className={buttonClass} style={{ width: 32, paddingInline: 0 }}
      icon={<IconPlusOutlineRegular size={16} aria-hidden="true" />} aria-label={t('installZip')}
      disabled={disabled} onClick={() => { onDismiss(); install() }} />
  </Tooltip>
}

const notices = {
  installed: 'zipInstalled', exists: 'zipExists', cancelled: 'zipCancelled', invalid: 'zipInvalid',
  updated: 'zipUpdated', busy: 'zipBusy',
  unavailable: 'zipUnavailable', failed: 'zipFailed', available: 'zipFailed',
  unrecognized: 'zipUnrecognized', occupied: 'zipOccupied', refreshFailed: 'zipRefreshFailed',
} as const

export interface NativeInstallNoticeFace {
  state: NativeInstallResult['state'] | 'unrecognized' | 'occupied' | 'refreshFailed'
  dismiss: () => void
}

/** The notification outlives the dismissed menu and never opens provider settings. */
export function NativeInstallNotice({ t, state, dismiss }: PropsLocale<'castudio'> & InjectFace<NativeInstallNoticeFace>) {
  const success = state === 'installed' || state === 'updated'
  return <Toast text={t(notices[state])} onDone={dismiss} {...(success && { tone: 'success' })}
    icon={success || state === 'cancelled' ? undefined : <IconWarningOutlineRegular />} />
}

const selection = z.object({ path:z.string(), environment:z.string().default(''), directory:z.string().default('') })
const installation = selection.extend({ version:z.string(), source:z.string().optional() })
const status = z.object({
  enabled:z.boolean(), state:z.string(), message:z.string(), selected:selection.optional(), active:installation.optional(),
  candidates:z.array(installation).optional(), lastMessage:z.string().optional(),
  canLocate:z.boolean().optional(),
  showPathsLabel:z.string().trim().min(1).optional(),
  running:z.array(z.object({ pid:z.number(),session:z.number(),path:z.string() })).optional(),
})
const location = z.object({
  message:z.string(), feature:z.string().optional(), sketch:z.string().optional(),
  parameters:z.array(z.object({ name:z.string(), label:z.string().trim().optional(), value:z.string(), scope:z.string() })).optional(),
})
type Choice = z.infer<typeof selection>
type Status = z.infer<typeof status>
type Action = 'detect' | 'enable' | 'disable' | 'test' | 'browse' | 'locate' | 'show-paths'
/** Only these named operations can be sent from a settings form. */
export interface NativePluginFace {
  version: string
  executable: string
  request(action: Action, input?: Choice): Promise<unknown>
}
type Props = PropsRuntime<'plugins.item'> & PropsLocale<NativeNamespace> & InjectFace<NativePluginFace>
const manual = (path:string):Choice => ({ path,environment:'',directory:'' })
const identity = (item:Choice) => [item.path,item.environment,item.directory].join('|')
const label = (item:Choice) => [item.path,item.environment,item.directory].filter(Boolean).join(' · ')

function Settings({ request, executable, t }: Pick<Props, 'request' | 'executable' | 't'>) {
  const [info,setInfo] = useState<Status>()
  const [canLocate,setCanLocate] = useState(false)
  const [showPathsLabel,setShowPathsLabel] = useState<string>()
  const [notice,setNotice] = useState('')
  const [located,setLocated] = useState<z.infer<typeof location>>()
  const [choices,setChoices] = useState<z.infer<typeof installation>[]>([])
  const [draft,setDraft] = useState<Choice>(manual(''))
  const [pending,setPending] = useState(true)
  const [error,setError] = useState('')
  async function run(action:Action, signal?:AbortSignal) {
    setNotice('')
    setLocated(undefined)
    const path = draft.path.trim()
    const valid = /^[a-z]:\\(?:[^\\/:*?"<>|\x00-\x1f]+\\)*[^\\/:*?"<>|\x00-\x1f]+$/i.test(path)
      && path.slice(path.lastIndexOf('\\') + 1).toLowerCase() === executable.toLowerCase()
    if ((action === 'test' || action === 'enable') && !valid) {
      setError(t('invalid'))
      return
    }
    setPending(true)
    setError('')
    try {
      const value = await request(action, action === 'enable' || action === 'test' ? { ...draft, path } : undefined)
      if (signal?.aborted) return
      if (action==='show-paths') {
        setNotice(z.object({ message:z.string() }).parse(value).message)
        return
      }
      if (action==='locate') {
        setLocated(location.parse(value))
        return
      }
      if (action==='browse') {
        const { path } = z.object({ path:z.string().nullable() }).parse(value)
        if (path) setDraft(manual(path))
        return
      }
      const result = status.parse(value)
      setInfo(result)
      if (result.state!=='busy') setCanLocate(result.canLocate === true)
      if (action==='detect') {
        setShowPathsLabel(result.showPathsLabel)
        if (result.candidates) setChoices(result.candidates)
        const suggested = result.selected ?? result.active ?? (result.candidates?.length===1 ? result.candidates[0] : undefined)
        if (suggested) setDraft(selection.parse(suggested))
      }
    } catch {
      if (!signal?.aborted && action==='detect') setCanLocate(false)
      if (!signal?.aborted && action==='detect') setShowPathsLabel(undefined)
      if (!signal?.aborted) setError(t('failed'))
    } finally {
      if (!signal?.aborted) setPending(false)
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    void run('detect',controller.signal)
    return () => controller.abort()
  }, [])
  return <div className={css.settings} aria-busy={pending}>
    <div className={css.actions}>
      {info && <strong>{info.enabled ? t('active') : t('inactive')}</strong>}
      <Button size="sm" variant="outline" disabled={pending} onClick={()=>void run('detect')}>{t('detect')}</Button>
      {info?.enabled && <Button size="sm" disabled={pending} onClick={()=>void run('disable')}>{t('disable')}</Button>}
    </div>
    <div role="status">{pending ? t('loading') : !error && (notice || (!(located && info?.state==='busy') && info?.message))}</div>
    {error && <div role="alert">{error}</div>}
    {info?.enabled && canLocate && t('locate') && <div className={css.locator}>
      <div className={css.actions}>
        <Button size="sm" variant="outline" disabled={pending} onClick={()=>void run('locate')}>{t('locate')}</Button>
      </div>
      <div role="status" className={css.locator}>
        {located?.message && <div>{located.message}</div>}
        {located?.feature && <div>{t('feature')} · {located.feature}</div>}
        {located?.sketch && <div>{t('sketch')} · {located.sketch}</div>}
        {located?.parameters?.map(({ name,label,value,scope })=>{
          const caption=label && label!==name ? label : undefined
          return <div key={name} className={css.parameter}>
            <span>{caption ?? name}</span><strong>{value}</strong>
            {caption && <span className={css.hint}>{name}</span>}
            <span className={css.hint}>{scope}</span>
          </div>
        })}
        {!located && !pending && !error && info.state!=='busy' && <div className={css.hint}>{t('locateHint')}</div>}
      </div>
    </div>}
    {info?.selected && identity(info.selected)!==identity(draft) && <div>{t('saved')} · {label(info.selected)}</div>}
    {info?.active && <div>{t('current')} · {info.active.version}{identity(info.active)!==identity(draft) && ' · '+label(info.active)}</div>}
    {info?.running?.length ? <div>{t('instance')} · {info.running.map(p=>[t('session')+' '+p.session,'PID '+p.pid,p.path].filter(Boolean).join(' · ')).join(' / ')}</div> : null}
    {info?.lastMessage && <div>{t('last')} · {info.lastMessage}</div>}
    {choices.length>0 && <div role="radiogroup" aria-label={t('choose')} className={css.options}>
      {choices.map(item=><label key={identity(item)}>
        <input type="radio" name="native-installation" disabled={pending} checked={identity(item)===identity(draft)}
          onChange={()=>{ setLocated(undefined); setDraft(selection.parse(item)) }}/>
        <span>{[item.version,item.source,choices.length===1 && identity(item)===identity(draft) ? label({ ...item,path:'' }) : label(item)].filter(Boolean).join(' · ')}</span>
      </label>)}
    </div>}
    <div className={css.actions}>
      <Input className={css.path ?? ''} aria-label={t('path')} placeholder={t('pathHint')} disabled={pending} value={draft.path}
        onChange={(event)=>{ setLocated(undefined); setNotice(''); setError(''); setDraft(manual(event.target.value)) }}/>
      <Button variant="outline" disabled={pending} onClick={()=>void run('browse')}>{t('browse')}</Button>
      {showPathsLabel && <Tooltip portal label={showPathsLabel} side="top">
        <Button variant="outline" aria-label={showPathsLabel} disabled={pending} onClick={()=>void run('show-paths')}>
          <span aria-hidden="true" className={css.play}/>
        </Button>
      </Tooltip>}
    </div>
    <div className={css.actions}>
      <Button variant="outline" disabled={pending || !draft.path.trim()} onClick={()=>void run('test')}>{t('test')}</Button>
      <Button variant="primary" disabled={pending || !draft.path.trim()} onClick={()=>void run('enable')}>{info?.enabled ? t('save') : t('enable')}</Button>
    </div>
  </div>
}

/** The plugin list only renders copy. Detection runs when its settings page opens.
 * @param props - Slot view, language and local workbench request.
 * @returns A summary or a connection form.
 */
export function NativePlugin(props: Props) {
  return props.view === 'summary' ? props.t('description')
    : <Settings key={props.version} request={props.request} executable={props.executable} t={props.t}/>
}
