import type { Context } from '@deepseek-ai/cordis'
import { caStudioFetch } from '@deepseek-ai/dsh-castudio-context'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { candidateViews, detailCamera } from '../src/candidate-views.ts'
import { referenceImage } from '../src/reference-image.ts'

vi.mock('@deepseek-ai/dsh-castudio-context', () => ({ caStudioFetch: vi.fn() }))

const photo: ImageBlock['attachment'] = {
  attachmentId: 'sha256:photo' as ImageBlock['attachment']['attachmentId'],
  width: 1001, height: 801, mediaType: 'image/jpeg', bytes: 1024,
}
const cropImage = vi.fn(async () => ({ ...photo, width: 150, height: 100 }))
const services = {
  llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
  attachments: {
    imageLimits: { mediaTypes: ['image/jpeg', 'image/png'], maxImagesPerMessage: 1, maxImageBytes: 2048,
      maxMessageImageBytes: 2048, maxImagePixels: 1024 ** 2, maxImageDimension: 1024 },
    readImage: async () => ({ ref: photo }), cropImage,
    saveImage: async () => ({ ...photo, mediaType: 'image/png' }),
  },
}
const ctx = { get(key: keyof typeof services) { return services[key] } } as Context
const exec = {
  signal: new AbortController().signal,
  agent: { session: { requestHeader: () => ({ config: { provider: 'fixture', model: 'vision' } }) } },
} as ToolRunContext

it.each(['current', 'confirmed', 'previous'] as const)('maps %s photo details back to normalized full-image edges', async (source) => {
  const feature = 'Offset button above the seam, keep its right neighbor'
  const output = await referenceImage(ctx, exec, photo, source, 2, [50, 25, 30, 25], feature)
  const result = JSON.parse(output.result)
  expect(result).toMatchObject({
    imageSource: source, imageIndex: 2, sourcePixels: [1001, 801], outputPixels: [150, 100],
    cropPixels: { left: 500, top: 200, width: 301, height: 201 },
    featureContext: { description: feature, correspondence: 'unverified' },
    placement: expect.stringContaining('Never convert photo pixels to mm'),
  })
  expect(cropImage).toHaveBeenLastCalledWith(photo, result.cropPixels, exec.signal)
  const { origin, scale } = result.outputToSource
  expect(origin).toEqual([500, 200])
  expect(origin[0] + 150 * scale[0]).toBeCloseTo(801)
  expect(origin[1] + 100 * scale[1]).toBeCloseTo(401)
  expect(result.note).toContain('Occluded details remain unknown')
})

it('keeps full-image reads free of local edit instructions without a feature', async () => {
  const result = JSON.parse((await referenceImage(ctx, exec, photo, 'current', 1)).result)
  for (const key of ['featureContext', 'placement', 'outputToSource']) expect(result).not.toHaveProperty(key)
})

it.each([' ', 'x'.repeat(257)])('rejects empty or oversized feature context before rendering', async (feature) => {
  await expect(referenceImage(ctx, exec, photo, 'current', 1, undefined, feature)).rejects.toThrow('visual feature')
})

it.each([
  { eye: -20, right: [1, 0, 0], frame: { height: 8 }, projection: 'orthographic' },
  { eye: 20, right: [-1, 0, 0], frame: { viewAngle: 30 }, projection: 'perspective' },
])('separates mirrored repeated holes from a possibly occluded aim point in $projection', async ({ eye, right, frame, projection }) => {
  const feature = 'Upper hole left of notch in front view, preserve its twin'
  const camera = detailCamera(JSON.stringify({ position: [2, eye, 3], target: [2, 0, 3], up: [0, 1, 2], ...frame }))
  const request = { run: 'b1', stepPath: 'panel.step', viewSet: 'detail' as const, camera }
  const sha256 = 'a'.repeat(64)
  const views = { layout: ['detail'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  vi.mocked(caStudioFetch)
    .mockResolvedValueOnce(Response.json({ id: 'b1', state: 'succeeded', baseRevision: null, artifacts: [{ path: request.stepPath, hash: sha256 }] }))
    .mockResolvedValueOnce(Response.json({ ...request, sha256, views }))
  const output = await candidateViews(ctx, exec, 'http://localhost', 'panel', null, 1000, { ...request, feature })
  expect(vi.mocked(caStudioFetch).mock.calls.at(-1)?.[2]?.body).toEqual(request)
  const result = JSON.parse(output.result)
  expect(result.screenAxes).toEqual({ right, up: [0, 0, 1], projection })
  expect(result.featureContext).toEqual({ description: feature, correspondence: 'unverified' })
  expect(result.focus).toContain('Foreground can hide the intended instance')
  expect(result.focus).toContain('visibility stays unknown')
})
