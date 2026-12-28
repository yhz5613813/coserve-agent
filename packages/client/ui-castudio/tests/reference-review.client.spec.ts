import { expect,it } from 'vitest'
import { compareView } from '../src/client/reference-review.ts'

function disk(holes:number,bore=32) {
  return Uint8Array.from({ length:144*144 },(_,i)=>{
    const x=i%144-71.5, y=Math.floor(i/144)-71.5
    if (Math.hypot(x,y)>66 || Math.hypot(x,y)<bore) return 0
    for(let j=0;j<holes;j++) if(Math.hypot(x-50*Math.cos(j*Math.PI/4),y-50*Math.sin(j*Math.PI/4))<7) return 0
    return 1
  })
}
it('distinguishes missing and extra visible holes from an empty or unbounded reference',()=>{
  const gray=(n:number)=>disk(n).map(x=>x?0:255)
  expect(compareView(gray(7),[disk(7)],'orthographic outline').status).toBe('similar')
  expect(compareView(gray(7),[disk(6)],'orthographic outline').status).toBe('different')
  expect(compareView(gray(6),[disk(7)],'orthographic outline').status).toBe('different')
  expect(compareView(new Uint8Array(144*144),[disk(8)],'XY outline').status).toBe('unknown')
  const cropped=gray(8)
  cropped[0]=0
  expect(compareView(cropped,[disk(8)],'XY outline').status).toBe('unknown')
})

it('does not infer projection or completeness from an exact silhouette match',()=>{
  const gray=disk(7).map(v=>v?0:255)
  for (const title of ['outline','整体轮廓随图','XY product rendering','透视图外轮廓','局部放大图','XZ detail crop']) {
    expect(compareView(gray,[disk(7)],title).status).toBe('unknown')
  }
  expect(compareView(gray,[disk(7)],'正投影整体轮廓').status).toBe('similar')
})

it('keeps raised details pending even when either placement produces the same silhouette',()=>{
  const plate=disk(7)
  const gray=plate.map(x=>x?0:255)
  for(const x of [33,110]) {
    const raised=plate.map((v,i)=>Math.hypot(i%144-x,Math.floor(i/144)-84)<2?1:v)
    expect(raised).toEqual(plate)
    for(const title of ['主视图局部位置','左右朝向','XZ 按钮样式','detail relative to datum A','front view']) {
      expect(compareView(gray,[raised,raised,raised],title)).toMatchObject({ status:'unknown',message:expect.stringContaining('same viewing direction') })
    }
  }
})

it('compares symmetric outlines and openings without resolving left and right',()=>{
  const gray=disk(8).map(v=>v?0:255)
  for(const [model,status] of [[disk(8),'similar'],[disk(7),'different'],[disk(0),'different'],[disk(8,38),'different']] as const) {
    expect(compareView(gray,[model],'XY outline')).toMatchObject({
      status,
      message: expect.stringContaining('Left and right are unresolved'),
    })
  }
  expect(compareView(gray,[disk(8)],'XY position from datum A').status).toBe('unknown')
})

function plate(width=132,dx=0,dy=0,missing=false) {
  return Uint8Array.from({ length:144*144 },(_,i)=>{
    const x=(i%144-71.5-dx)*132/width,y=(Math.floor(i/144)-71.5-dy)*132/width
    const hole=Math.hypot(Math.abs(x)-49.5,Math.abs(y)-27.5)<6.6
    return Number(Math.abs(x)<66 && Math.abs(y)<44 && (!hole || (missing && x<0 && y<0)))
  })
}

it('distinguishes a missing opening from a mirror across shifted and rescaled sources',()=>{
  const missing=plate(132,0,0,true)
  for(const [width,x,y] of [[132,0,0],[115,-4.25,3.5],[98,10.75,-6.4],[82,3.25,-4]] as const) {
    const gray=plate(width,x,y).map(v=>v?0:255)
    expect(compareView(gray,[plate()],'XY outline').status).toBe('similar')
    const result=compareView(gray,[missing],'XY outline')
    expect(result.status).toBe('different')
    expect(result.message).not.toContain('opposite view')
  }
})

it('reports a missing opening even on a tie, but keeps a close asymmetric tie unresolved',()=>{
  const gray=disk(7).map(v=>v?0:255)
  expect(compareView(gray,[disk(8)],'XY outline')).toMatchObject({ status:'different',message:expect.stringContaining('equally') })
  const smallHole=disk(0).map((v,i)=>v && Math.hypot(i%144-25,Math.floor(i/144)-70)>3?0:255)
  expect(compareView(smallHole,[disk(0)],'XY outline')).toMatchObject({ status:'unknown',message:expect.stringContaining('equally') })
})

it('warns on a better horizontal reflection of an asymmetric source',()=>{
  const flipped=disk(7).map((_,i,a)=>a[i+143-2*(i%144)]?0:255)
  for(const title of ['XY outline','主视图相对基准 A 的位置']) {
    expect(compareView(flipped,[disk(7)],title)).toMatchObject({ status:'unknown',message:expect.stringContaining('opposite view') })
  }
  for(const title of ['主视图控制件位置','XY position from datum A photo','XZ 局部轮廓','orthographic detail crop']) {
    const result=compareView(flipped,[disk(7)],title)
    expect(result.status).toBe('unknown')
    expect(result.message).not.toContain('flip')
  }
})

it('keeps a small near-centre reversal pending even when both outlines fit',()=>{
  const model=Uint8Array.from({ length:144*144 },(_,i)=>{
    const x=i%144-71.5,y=Math.floor(i/144)-71.5
    return Number(Math.abs(x)<66 && Math.abs(y)<44 && Math.hypot(x-1.5,y)>16.5)
  })
  const flipped=model.map((_,i)=>model[i+143-2*(i%144)]?0:255)
  expect(compareView(flipped,[model],'XY outline').status).toBe('unknown')
})

it('honors an explicit model plane without substituting a better view',()=>{
  const gray=disk(7).map(x=>x?0:255)
  const views=[disk(7),disk(6),disk(7)]
  expect(compareView(gray,views,'模型 XZ 平面整体轮廓')).toMatchObject({ status:'different',message:expect.stringContaining('XZ') })
  expect(compareView(gray,views,'XY outline').status).toBe('similar')
  expect(compareView(gray,views,'yz silhouette').status).toBe('similar')
  expect(compareView(gray,views,'XY / XZ outline').status).toBe('unknown')
  expect(compareView(gray,views,'主视图').message).not.toContain('XZ')
})
