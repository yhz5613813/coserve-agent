import { expect,it } from 'vitest'
import { compareView } from '../src/client/reference-review.ts'

function disk(holes:number) {
  return Uint8Array.from({length:144*144},(_,i)=>{
    const x=i%144-71.5, y=Math.floor(i/144)-71.5
    if (Math.hypot(x,y)>66 || Math.hypot(x,y)<32) return 0
    for(let j=0;j<holes;j++) if(Math.hypot(x-50*Math.cos(j*Math.PI/4),y-50*Math.sin(j*Math.PI/4))<7) return 0
    return 1
  })
}
it('distinguishes missing and extra visible holes from an empty or unbounded reference',()=>{
  const gray=(n:number)=>disk(n).map(x=>x?0:255)
  expect(compareView(gray(8),[disk(8)]).status).toBe('similar')
  expect(compareView(gray(7),[disk(8)]).status).toBe('different')
  expect(compareView(gray(8),[disk(7)]).status).toBe('different')
  expect(compareView(new Uint8Array(144*144),[disk(8)]).status).toBe('unknown')
  const cropped=gray(8)
  cropped[0]=0
  expect(compareView(cropped,[disk(8)]).status).toBe('unknown')
})
