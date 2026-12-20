import type { CadDrawing } from './drawings.ts'

export type Reference = NonNullable<CadDrawing['references']>[number]
export type SourceRegion = NonNullable<Reference['evidence']>
export type Assessment = { status: 'similar' | 'different' | 'unknown'; message: string }
const size = 144
const unknown = (message: string): Assessment => ({status:'unknown',message})

function outline(mask: Uint8Array) {
  const edge: number[] = []
  for (let i=size;i<mask.length-size;i++) {
    if (mask[i] && (!mask[i-1] || !mask[i+1] || !mask[i-size] || !mask[i+size])) edge.push(i)
  }
  return edge
}

function near(edge: number[]) {
  const expanded = new Uint8Array(size*size)
  for (const i of edge) for(let y=-2;y<=2;y++) expanded.fill(1,i+y*size-2,i+y*size+3)
  return expanded
}

// Compare visible contour coverage in BOTH directions. Extra/missing holes must lower the score.
export function compareView(gray: Uint8Array, views: Uint8Array[]): Assessment {
  const border = Array.from(gray.filter((_,i)=>i<size || i>=size*(size-1) || i%size===0 || i%size===size-1))
  const bg = border.sort((a,b)=>a-b)[Math.floor(border.length/2)]!
  if (border.some(v=>Math.abs(v-bg)>36)) return unknown('选区边缘有线条或背景不均，请框入完整视图并留白')
  const ink = gray.map(v=>Number(Math.abs(v-bg)>44))
  let left=size,right=0,top=size,bottom=0
  ink.forEach((v,i)=>{
    if (!v) return
    const x=i%size,y=Math.floor(i/size)
    left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y)
  })
  if (right-left<16 || bottom-top<16) return unknown('可识别轮廓过少，请提供清晰正投影视图')
  const scale=132/Math.max(right-left+1,bottom-top+1)
  const normalized=Uint8Array.from({length:size*size},(_,i)=>{
    const x=Math.round((i%size-71.5)/scale+(left+right)/2)
    const y=Math.round((Math.floor(i/size)-71.5)/scale+(top+bottom)/2)
    return x<left || y<top || x>right || y>bottom ? 0 : ink[y*size+x]!
  })
  const ref=outline(normalized), refNear=near(ref)
  if (ref.length<110 || ref.length>2100) return unknown('轮廓不清或标注过密，请单独框选一个视图')
  let best=-1, label=''
  views.forEach((view,index)=>{
    if (!(view instanceof Uint8Array) || view.length!==size*size) return
    const edge=outline(view)
    if (!edge.length) return
    const modelNear=near(edge)
    const score=Math.min(edge.filter(i=>refNear[i]).length/edge.length,ref.filter(i=>modelNear[i]).length/ref.length)
    if (score>best) {best=score;label=['XY','XZ','YZ'][index]!}
  })
  if(best<0) return unknown('当前版本没有可比较的正投影')
  if(best<.48) return unknown('未找到可对齐的正投影，请核对视角或选区')
  return {status:best>=.96?'similar':'different',message:label+' 投影仅辅助对照，请核对相对位置和朝向。'}
}

export async function reviewRegion(url: string, region: SourceRegion, views?: Uint8Array[]): Promise<Assessment> {
  if (!region.width || !region.height) return unknown('仅有定位点，请拖框指定复核区域')
  if (!views?.length) return unknown('此版本没有可用的 STEP 投影')
  const image = new Image()
  image.src=url
  await image.decode()
  const w=image.naturalWidth*region.width/100,h=image.naturalHeight*region.height/100
  if (Math.min(w,h)<32) return unknown('选区分辨率不足')
  const canvas=document.createElement('canvas')
  canvas.width=canvas.height=size
  const ctx=canvas.getContext('2d')
  if (!ctx) return unknown('无法读取图纸像素')
  ctx.fillStyle='#fff';ctx.fillRect(0,0,size,size)
  const ratio=size/Math.max(w,h)
  ctx.drawImage(image,region.x*image.naturalWidth/100,region.y*image.naturalHeight/100,w,h,(size-w*ratio)/2,(size-h*ratio)/2,w*ratio,h*ratio)
  const rgba=ctx.getImageData(0,0,size,size).data
  return compareView(Uint8Array.from({length:size*size},(_,i)=>(rgba[i*4]!+rgba[i*4+1]!+rgba[i*4+2]!)/3),views)
}
