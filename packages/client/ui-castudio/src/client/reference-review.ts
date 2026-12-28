import type { CadDrawing } from './drawings.ts'

export type Reference = NonNullable<CadDrawing['references']>[number]
export type SourceRegion = NonNullable<Reference['evidence']>
export type Assessment = { status: 'similar' | 'different' | 'unknown'; message: string }
const size = 144
const similarCoverage = .96
const unknown = (message: string): Assessment => ({ status:'unknown',message })
const planes = ['XY','XZ','YZ'] as const
const copy = {
  zh: {
    review: '请按原图基准，从同一方向核对位置、朝向和局部形状。',
    picture: '对齐视角，核对可见轮廓和遮挡关系。换个角度查看被挡住的部分。',
    curve: '沿曲线对照弯曲程度和转折位置，检查与相邻面的衔接。',
    detail: '从同一方向逐件核对有无、数量和形状，再转动模型查看凹凸、连接和遮挡。',
    unspecified: '先核对视角和取景范围，再对照完整外轮廓。',
    mirror: '水平翻转后轮廓更吻合，可能是反向视图或镜像。',
    tie: '水平翻转前后轮廓同样吻合，无法判断左右。',
    symmetric: '参考轮廓左右对称，无法判断左右朝向。',
    unclear: '无法确定对应视图。',
    crop: '请框选一个完整清晰的视图，边缘留白。',
    resolution: '选区分辨率不足。',
    pixels: '无法读取图纸像素。',
    outline: '仅比较投影轮廓。',
  },
  en: {
    review: 'Use the drawing datum and the same viewing direction to check position, orientation and local shape.',
    picture: 'Match the camera angle and compare visible edges and occlusion. Check hidden areas from another view.',
    curve: 'Trace the profile from the same viewing direction. Compare curvature and how adjoining surfaces meet.',
    detail: 'Use the same viewing direction to count visible parts and compare shapes. Rotate to check relief and attachment.',
    unspecified: 'Match the viewing direction and framing before comparing the full outline.',
    mirror: 'A horizontal flip fits better. Check for an opposite view or mirrored geometry.',
    tie: 'The outline fits equally well after a horizontal flip. Left and right are unresolved.',
    symmetric: 'The reference outline is symmetric. Left and right are unresolved.',
    unclear: 'The corresponding view is unclear.',
    crop: 'Select one clear, complete view with blank margins.',
    resolution: 'The selection has too few pixels.',
    pixels: 'Could not read the drawing pixels.',
    outline: 'Only the projected outline was compared.',
  },
} as const

// The shell sets the document language to the active locale.
function messages() {
  return globalThis.document?.documentElement.lang.startsWith('zh') ? copy.zh : copy.en
}

/** @returns A pending assessment that keeps both the source issue and the manual check visible. */
export function pendingReview(reason: string, title: string): Assessment {
  return unknown([reason,referenceIntent(title).hint].filter(Boolean).join(' '))
}

// A marked rectangle locates evidence. Its size says nothing about whether it contains a whole view.
function referenceIntent(title: string) {
  const text = messages()
  const named = new Set(title.toUpperCase().match(/\b(?:XY|XZ|YZ)\b/g))
  const plane = planes.find(p => named.has(p))
  const subject = title.replace(/\b(?:XY|XZ|YZ)\b/gi,'').replace(/[\s:：()（）-]/g,'')
  const outline = new RegExp(String.raw`^(?:模型|model)?(?:平面|plane)?(?:正投影|正交投影|orthographic(?:projection)?|投影|projection)?(?:整体|总体|overall|outer|full)?(?:外轮廓|轮廓|outline|silhouette|contour)(?:随图)?$`, 'i').test(subject)
  const outlineOnly = outline && (!!plane || /正投影|正交投影|orthographic/i.test(subject))
  // A datum check can warn about reflection, but cannot earn an outline verdict.
  const datum = (!!plane || /主视图|俯视图|侧视图|orthographic/i.test(title))
    && /^(?:主视图|俯视图|侧视图|orthographic)?(?:相对基准[A-Z]\d*的?位置|positionfromdatum[A-Z]\d*)$/i.test(subject)
  let hint: string = text.detail
  if (outlineOnly || datum) hint = text.review
  else if (outline) hint = text.unspecified
  else if (/曲线|弧|曲面|过渡|转折|圆角|curv|transition|blend|fillet/i.test(title)) hint = text.curve
  else if (/局部|细节|特写|放大|裁剪|数量|凸|凹|连接|detail|close[- ]?up|crop|count|relief|attach/i.test(title)) hint = text.detail
  else if (/照片|实拍|摄影|透视|渲染|效果图|外观|photo|perspective|render|appearance/i.test(title)) hint = text.picture
  else if (/基准|朝向|左右|datum|orientation/i.test(title)) hint = text.review
  return { plane, ambiguous: named.size > 1, outlineOnly, compare: outlineOnly || datum, hint }
}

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

const flipX = (i: number) => i+size-1-2*(i%size)

// Compare visible contour coverage in BOTH directions. Extra/missing holes must lower the score.
export function compareView(gray: Uint8Array, views: Uint8Array[], title: string): Assessment {
  const { plane, ambiguous, outlineOnly, compare, hint } = referenceIntent(title)
  if (!compare) return unknown(hint)
  const text = messages()
  const pending = (reason: string) => unknown([plane && !ambiguous ? plane : '',reason,text.review].filter(Boolean).join(' '))
  if (ambiguous) return pending(text.unclear)
  const border = Array.from(gray.filter((_,i)=>i<size || i>=size*(size-1) || i%size===0 || i%size===size-1))
  const bg = border.sort((a,b)=>a-b)[Math.floor(border.length/2)] ?? 0
  if (border.some(v=>Math.abs(v-bg)>36)) return pending(text.crop)
  const ink = gray.map(v=>Number(Math.abs(v-bg)>44))
  let left=size,right=0,top=size,bottom=0
  ink.forEach((v,i)=>{
    if (!v) return
    const x=i%size,y=Math.floor(i/size)
    left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y)
  })
  if (right-left<16 || bottom-top<16) return pending(text.crop)
  const scale=132/Math.max(right-left+1,bottom-top+1)
  const normalized=Uint8Array.from({ length:size*size },(_,i)=>{
    const x=Math.round((i%size-71.5)/scale+(left+right)/2)
    const y=Math.round((Math.floor(i/size)-71.5)/scale+(top+bottom)/2)
    return x<left || y<top || x>right || y>bottom ? 0 : ink[y*size+x] ?? 0
  })
  const ref=outline(normalized), refNear=near(ref)
  if (ref.length<110 || ref.length>2100) return pending(text.crop)
  let best=-1, reflected=-1, label=''
  views.forEach((view,index)=>{
    if (plane && planes[index] !== plane) return
    if (!(view instanceof Uint8Array) || view.length!==size*size) return
    const edge=outline(view)
    if (!edge.length) return
    const coverage = (points:number[]) => {
      const modelNear=near(points)
      return Math.min(points.filter(i=>refNear[i]).length/points.length,ref.filter(i=>modelNear[i]).length/ref.length)
    }
    const score=coverage(edge)
    reflected=Math.max(reflected,coverage(edge.map(flipX)))
    if (score>best) {best=score;label=planes[index] ?? label}
  })
  if(Math.max(best,reflected)<.48) return pending(text.unclear)
  // A missing opening can shift the scores by a few raster pixels in either direction.
  // Require directional evidence beyond the contour error budget before suggesting a mirror.
  const symmetric=ref.every(i=>refNear[flipX(i)])
  const mirror=!symmetric && reflected-best>1-similarCoverage
  const tied=reflected===best && !symmetric
  const reason=symmetric ? text.symmetric : mirror ? text.mirror : tied ? text.tie : ''
  if(!outlineOnly) return pending(reason)
  if(mirror && reflected>=similarCoverage) return pending(reason)
  // A small advantage for the reversed view cannot establish a same-facing match.
  if(best>=similarCoverage && (reflected>best || tied)) return pending(tied ? text.tie : '')
  return { status:best>=similarCoverage?'similar':'different',message:[label+' · '+text.outline,reason].filter(Boolean).join(' ') }
}

export async function reviewRegion(url: string, region: SourceRegion, views: Uint8Array[] | undefined, title: string): Promise<Assessment> {
  const intent = referenceIntent(title)
  if (!intent.compare || !region.width || !region.height || !views?.length) return unknown(intent.hint)
  const image = new Image()
  image.src=url
  await image.decode()
  const w=image.naturalWidth*region.width/100,h=image.naturalHeight*region.height/100
  const text = messages()
  if (Math.min(w,h)<32) return pendingReview(text.resolution,title)
  const canvas=document.createElement('canvas')
  canvas.width=canvas.height=size
  const ctx=canvas.getContext('2d')
  if (!ctx) return pendingReview(text.pixels,title)
  ctx.fillStyle='#fff';ctx.fillRect(0,0,size,size)
  const ratio=size/Math.max(w,h)
  ctx.drawImage(image,region.x*image.naturalWidth/100,
    region.y*image.naturalHeight/100,w,h,(size-w*ratio)/2,(size-h*ratio)/2,w*ratio,h*ratio)
  const rgba=ctx.getImageData(0,0,size,size).data
  return compareView(Uint8Array.from({ length:size*size },(_,
    i)=>((rgba[i*4] as number)+(rgba[i*4+1] as number)+(rgba[i*4+2] as number))/3),views,title)
}
