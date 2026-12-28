// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReferenceReview } from '../src/client/ReferenceReview.tsx'
import { en, zh } from '../src/client/locales.ts'

const language = document.documentElement.lang

it('keeps local and pictorial checks out of whole-model matching and keeps the source available',async()=>{
  document.documentElement.lang='en'
  const decode=vi.fn()
  vi.stubGlobal('Image', class { decode=decode })
  const evidence={ image:1,x:32,y:18,width:20,height:25 }
  const items=['outline','XY perspective photograph','产品渲染图','XZ 局部特写','curved profile transition'].map(title=>({ title,evidence }))
  render(<ReferenceReview items={items} views={[new Uint8Array(144*144)]} load={async()=>'source'} t={key=>en[key]}/>)
  expect(await screen.findAllByText(en.referencePending)).toHaveLength(items.length)
  expect(decode).not.toHaveBeenCalled()
  expect(screen.getAllByText(/camera angle/)).toHaveLength(2)
  expect(screen.getByText(/count/).textContent).toContain('attach')
  expect(screen.getByText(/curvature/)).toBeTruthy()
  fireEvent.click(screen.getAllByRole('button')[3]!)
  expect(screen.getByAltText('XZ 局部特写').getAttribute('src')).toBe('source')
})
afterEach(() => {
  cleanup()
  document.documentElement.lang = language
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('shows the mirror warning inline and opens the original region without flipping its datum', async () => {
  document.documentElement.lang = 'zh-CN'
  const model = Uint8Array.from({ length:144*144 }, (_,i) => {
    const x=i%144, y=Math.floor(i/144)
    return Number(x>=6 && x<138 && y>=25 && y<119 && (x>55 || y>65))
  })
  const data = Uint8ClampedArray.from({ length:model.length*4 }, (_,channel) => {
    const i=Math.floor(channel/4)
    return channel%4===3 || !model[i+143-2*(i%144)] ? 255 : 0
  })
  vi.stubGlobal('Image', class { naturalWidth=800; naturalHeight=800; async decode() {} })
  vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue({
    fillRect:vi.fn(),drawImage:vi.fn(),getImageData:()=>({ data }),
  } as unknown as CanvasRenderingContext2D)
  const evidence={ image:2,x:12,y:25,width:50,height:50 }
  const title='XZ 相对基准 A 的位置'
  const load=vi.fn(async ()=>'data:image/png;base64,AA==')
  render(<ReferenceReview items={[{ title,evidence }]} views={[model,model,model]} load={load} t={key=>zh[key]}/>)
  expect((await screen.findByText(/水平翻转后轮廓更吻合/)).textContent).toContain('从同一方向核对')
  expect(screen.getByText(zh.referencePending)).toBeTruthy()
  expect(load).toHaveBeenCalledWith(2)
  fireEvent.click(screen.getByRole('button',{ name:'附图 2 · 查看标记' }))
  const image=screen.getByAltText(title)
  expect(image.getAttribute('src')).toBe('data:image/png;base64,AA==')
  expect(image.nextElementSibling?.getAttribute('style')).toContain('left: 12%')
  fireEvent.click(screen.getByText(zh.close))
  expect(screen.queryByAltText(title)).toBeNull()
})

it('shows the same-facing review instruction in English even for a point without projections',async()=>{
  document.documentElement.lang='en'
  render(<ReferenceReview items={[{ title:'Position from datum B',evidence:{ image:1,x:15,y:40 } }]}
    views={undefined} load={async()=>'data:image/png;base64,AA=='} t={key=>en[key]}/>)
  expect(await screen.findByText(/same viewing direction/)).toBeTruthy()
  expect(screen.getByText(en.referencePending)).toBeTruthy()
})
