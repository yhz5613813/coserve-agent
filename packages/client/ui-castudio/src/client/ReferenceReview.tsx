import { useEffect, useRef, useState } from 'react'
import { pendingReview, reviewRegion, type Assessment, type Reference, type SourceRegion } from './reference-review.ts'
import type { StudioKey } from './locales.ts'
import css from './ReferenceReview.module.css'
export type EvidenceLoader = (index:number) => Promise<string | undefined>
export type SourcePreview = { url:string; region:SourceRegion; title:string }
type Translate = (key: StudioKey) => string

export function DrawingPreview({ source, close, t }:{ source:SourcePreview;close:()=>void;t:Translate }) {
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{dialog.current?.showModal?.()},[])
  const { region:r }=source
  const point=r.width===undefined || r.height===undefined
  return <dialog ref={dialog} className={css.dialog} onClose={close} aria-label={t('sourceLocate')}>
    <header><strong>{t('sourceTitle').replace('{image}', String(r.image)).replace('{title}', source.title)}</strong><button type="button" onClick={close}>{t('close')}</button></header>
    <figure><img src={source.url} alt={source.title}/><i data-point={point || undefined} style={point ? { left:r.x+'%',top:r.y+'%' } : { left:r.x+'%',top:r.y+'%',width:r.width+'%',height:r.height+'%' }}/></figure>
  </dialog>
}

export async function assess(
  ref:Reference, load:EvidenceLoader, t:Translate, views?:Uint8Array[],
):Promise<Assessment & { source?:SourcePreview }> {
  if (!ref.evidence) return pendingReview(t('sourceMissingRegion'),ref.title)
  const region=ref.evidence
  let url: string | undefined
  try {
    url=await load(region.image)
    if (!url) return pendingReview(t('sourceMissingImage'),ref.title)
    return { ...await reviewRegion(url,region,views,ref.title), source:{ url,region,title:ref.title } }
  } catch {
    return { ...pendingReview(t('sourceReadFailed'),ref.title), ...(url && { source:{ url,region,title:ref.title } }) }
  }
}

const LABELS: Record<Assessment['status'], StudioKey> = { similar: 'referenceSimilar', different: 'referenceDifferent', unknown: 'referencePending' }

/** The short verdict shown for one reference review result. */
export const referenceLabel = (status: Assessment['status'], t: Translate): string => t(LABELS[status])

type ReviewRow = Awaited<ReturnType<typeof assess>>

export function ReferenceReview(
  { items,load,views,t }:{ items:Reference[];load:EvidenceLoader;views:Uint8Array[] | undefined;t:Translate },
) {
  const [rows,setRows]=useState<ReviewRow[]>([])
  const [preview,setPreview]=useState<SourcePreview>()
  useEffect(()=>{
    let cancelled=false
    setPreview(undefined)
    setRows([])
    void Promise.all(items.map(item=>assess(item,load,t,views))).then((results)=>{if(!cancelled)setRows(results)})
    return ()=>{cancelled=true}
  },[items,views,load,t])
  const priority = { different: 0, unknown: 1, similar: 2 }
  const order = items.map((_, i) => i)
  if (rows.length === items.length) order.sort((a,b) => priority[(rows[a] as ReviewRow).status] - priority[(rows[b] as ReviewRow).status])
  return <>
    {order.map((i)=>{
      const { title,evidence }=items[i] as Reference
      const row=rows[i]
      return <div key={i} data-result={row?.status ?? 'unknown'}><i>{t('referenceKind')}</i><span>{title}
        {evidence && <button type="button" disabled={!row?.source} onClick={()=>setPreview(row?.source)}>{t('referenceViewMark').replace('{image}', String(evidence.image))}</button>}
        {row?.status==='unknown' && <small>{row.message}</small>}
      </span><b title={row?.message}>{row?referenceLabel(row.status,t):t('referenceChecking')}</b></div>
    })}
    {preview && <DrawingPreview source={preview} close={()=>setPreview(undefined)} t={t}/>}
  </>
}
