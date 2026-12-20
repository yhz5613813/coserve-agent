import { useEffect, useRef, useState } from 'react'
import { reviewRegion, type Assessment, type Reference, type SourceRegion } from './reference-review.ts'
import css from './ReferenceReview.module.css'
export type EvidenceLoader = (index:number) => Promise<string | undefined>
export type SourcePreview = { url:string; region:SourceRegion; title:string }

export function DrawingPreview({source, close}:{source:SourcePreview;close:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{dialog.current?.showModal?.()},[])
  const {region:r}=source
  const point=r.width===undefined || r.height===undefined
  return <dialog ref={dialog} className={css.dialog} onClose={close} aria-label="原图定位">
    <header><strong>附图 {r.image} · {source.title}</strong><button type="button" onClick={close}>关闭</button></header>
    <figure><img src={source.url} alt={source.title}/><i data-point={point || undefined} style={point ? {left:r.x+'%',top:r.y+'%'} : {left:r.x+'%',top:r.y+'%',width:r.width+'%',height:r.height+'%'}}/></figure>
  </dialog>
}

export async function assess(ref:Reference, load:EvidenceLoader, views?:Uint8Array[]):Promise<Assessment & {source?:SourcePreview}> {
  if (!ref.evidence) return {status:'unknown',message:'未关联图纸区域'}
  const region=ref.evidence
  try {
    const url=await load(region.image)
    if (!url) return {status:'unknown',message:'找不到原始附图'}
    return {...await reviewRegion(url,region,views), source:{url,region,title:ref.title}}
  } catch { return {status:'unknown',message:'原图读取失败，无法复核'} }
}

export const labels={similar:'轮廓相近 · 待核对',different:'需对照原图',unknown:'待核对'}

export function ReferenceReview({items,load,views}:{items:Reference[];load:EvidenceLoader;views:Uint8Array[] | undefined}) {
  const [rows,setRows]=useState<Awaited<ReturnType<typeof assess>>[]>([])
  const [preview,setPreview]=useState<SourcePreview>()
  useEffect(()=>{
    let cancelled=false
    setPreview(undefined)
    setRows([])
    void Promise.all(items.map(item=>assess(item,load,views))).then(results=>{if(!cancelled)setRows(results)})
    return ()=>{cancelled=true}
  },[items,views,load])
  const priority = { different: 0, unknown: 1, similar: 2 }
  const order = items.map((_, i) => i)
  if (rows.length === items.length) order.sort((a,b) => priority[rows[a]!.status] - priority[rows[b]!.status])
  return <>
    {order.map(i=>{
      const {title,evidence}=items[i]!
      const row=rows[i]
      return <div key={i} data-result={row?.status ?? 'unknown'}><i>参考</i><span>{title}
        {evidence && <button type="button" disabled={!row?.source} onClick={()=>setPreview(row?.source)}>附图 {evidence.image} · 查看标记</button>}
      </span><b title={row?.message}>{row?labels[row.status]:'核对中'}</b></div>
    })}
    {preview && <DrawingPreview source={preview} close={()=>setPreview(undefined)}/>}
  </>
}
