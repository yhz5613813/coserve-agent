import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { caStudioFetch } from '@deepseek-ai/dsh-castudio-context'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { candidateViews } from '../src/candidate-views.ts'

vi.mock('@deepseek-ai/dsh-castudio-context', () => ({ caStudioFetch: vi.fn(), cadScopes: new WeakMap() }))

const camera = { position: [0, -20, 2], target: [0, 0, 2], up: [0, 0, 1], height: 8 }
const appearance = { basis: 'STEP display', colors: ['#456789'], material: 'unknown' }
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const image = { mediaType: 'image/png', width: 1, height: 1, bytes: 68, attachmentId: 'sha256:png' }
const services = {
  llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
  attachments: {
    imageLimits: { mediaTypes: ['image/png'], maxImagesPerMessage: 1, maxImageBytes: 1024, maxMessageImageBytes: 1024 },
    saveImage: async () => image,
  },
}
const ctx = { get: (key: keyof typeof services) => services[key] } as unknown as Context
const exec = {
  signal: new AbortController().signal,
  agent: { session: { requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture' } }) } },
} as unknown as ToolRunContext

async function render(viewSet: 'primary' | 'opposite' | 'detail', layout: string[] | null) {
  const input = { run: 'b1', stepPath: 'part.step', viewSet, ...viewSet === 'detail' ? { camera } : {} }
  const sha256 = 'a'.repeat(64)
  vi.mocked(caStudioFetch)
    .mockResolvedValueOnce(Response.json({ id: input.run, state: 'succeeded', baseRevision: null, artifacts: [{ path: input.stepPath, hash: sha256 }] }))
    .mockResolvedValueOnce(Response.json({ ...input, sha256, appearance, views: layout && { layout, pngBase64 } }))
  return candidateViews(ctx, exec, 'http://127.0.0.1', 'part', null, 1000, input)
}

it.each([
  ['primary', ['isometric', 'top', 'front', 'right'], 'front +X/+Z'],
  ['opposite', ['opposite-isometric', 'bottom', 'back', 'left'], 'back -X/+Z'],
  ['detail', ['detail'], ''],
] as const)('guides comparison alongside the %s image', async (viewSet, layout, axes) => {
  const output = await render(viewSet, [...layout])
  expect(output.image).toEqual(image)
  const result = JSON.parse(output.result)
  const detail = viewSet === 'detail'
  expect(result.views).toEqual(detail ? { layout, order: 'single' } : { layout, order: '2x2 row-major', axes: expect.stringContaining(axes) })
  expect(result.camera).toEqual(detail ? camera : undefined)
  expect(result.appearance).toEqual(appearance)
  expect(result.note).toBe('Match view labels and landmarks before comparing offsets on both axes. '
    + (detail ? 'Check curved transitions, recesses versus protrusions, and the count and interfaces of small parts. This camera is not calibrated to a photograph. ' : 'Check local profiles and asymmetry. ')
    + 'Compare only visible features. Hidden geometry remains unknown. Images alone cannot establish exact surface type, whether a hole goes through, or contact between parts.'
    + (detail ? '' : ' For STEP checks, use sourceHash=sha256, side for a known screen direction, signed alignment (B minus A) for a confirmed axis and profile rays for shape. Unknown or pending is not a pass.'))
})

it('pins the exact body selection to the request and rejects missing, changed or unexpected selections', async () => {
  const sha256 = 'a'.repeat(64)
  const input = { run: 'b1', stepPath: 'part.step', viewSet: 'detail' as const, camera }
  const selected = { ...input, includeBodies: [3, 1], labelBodies: [1] }
  const renderSelection = (request: Parameters<typeof candidateViews>[6], receipt: object) => {
    vi.mocked(caStudioFetch)
      .mockResolvedValueOnce(Response.json({ id: input.run, state: 'succeeded', baseRevision: null, artifacts: [{ path: input.stepPath, hash: sha256 }] }))
      .mockResolvedValueOnce(Response.json({ ...receipt, sha256, views: { layout: ['detail'], pngBase64 } }))
    return candidateViews(ctx, exec, 'http://localhost', 'part', null, 1000, request)
  }
  const output = await renderSelection(selected, selected)
  expect(vi.mocked(caStudioFetch).mock.calls.at(-1)?.[2]?.body).toEqual(selected)
  expect(JSON.parse(output.result)).toMatchObject(selected)
  expect(output.image).toEqual(image)
  const changed = { ...selected, includeBodies: [1, 3] }
  const hidden = { ...input, excludeBodies: [4], labelBodies: [3] }
  expect(JSON.parse((await renderSelection(hidden, hidden)).result)).toMatchObject(hidden)
  for (const [request, receipt] of [[selected, input], [selected, changed], [input, selected], [input, hidden],
    [hidden, { ...hidden, excludeBodies: [2] }], [selected, { ...selected, labelBodies: [3] }]] as const)
    await expect(renderSelection(request, receipt)).rejects.toThrow('body selection')
})

it('omits comparison guidance when no image is available', async () => {
  const output = await render('detail', null)
  expect(output.image).toBeUndefined()
  const result = JSON.parse(output.result)
  expect(result).toMatchObject({ views: null, viewWarning: expect.stringContaining('Detail view unavailable') })
  expect(result).not.toHaveProperty('note')
  expect(result).not.toHaveProperty('appearance')
})

it.each(['text', 'no storage', 'no PNG', 'no slots'] as const)('verifies the STEP but skips the renderer for %s', async mode => {
  const input = { run: 'b1', stepPath: 'part.step', viewSet: 'primary' as const }
  const sha256 = 'a'.repeat(64)
  const route = {
    llm: { resolveModelInfo: async () => ({ inputModalities: mode === 'text' ? ['text'] : ['image'] }) },
    attachments: mode === 'no storage' ? undefined : {
      imageLimits: { mediaTypes: mode === 'no PNG' ? ['image/jpeg'] : ['image/png'], maxImagesPerMessage: mode === 'no slots' ? 0 : 1 },
    },
  }
  const context = { get: (key: keyof typeof route) => route[key] } as Context
  vi.mocked(caStudioFetch).mockClear().mockResolvedValueOnce(Response.json({
    id: input.run, state: 'succeeded', baseRevision: null, artifacts: [{ path: input.stepPath, hash: sha256 }],
  }))
  const output = await candidateViews(context, exec, 'http://localhost', 'part', null, 1000, input)
  expect(caStudioFetch).toHaveBeenCalledOnce()
  expect(vi.mocked(caStudioFetch).mock.calls[0]?.[1]).toBe('/api/projects/part/builds/b1')
  expect(JSON.parse(output.result)).toMatchObject({ ...input, sha256, views: null, viewWarning: expect.stringContaining('Four views') })
  expect(output.image).toBeUndefined()
})
