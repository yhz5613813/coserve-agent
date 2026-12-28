import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId, type ImageBlock } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'

it.each(['current', 'confirmed'] as const)('keeps the %s crop and candidate cue together through cad_part', async (imageSource) => {
  const ctx = new Context()
  const target = { id: 'p--panel', partId: 'panel', name: 'Panel', slug: 'panel', revision: null, dirty: false }
  const session = { id: 'visual', header: { cwd: '' }, requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const photo: ImageBlock['attachment'] = { attachmentId: ('sha256:' + 'a'.repeat(64)) as ImageBlock['attachment']['attachmentId'],
    width: 100, height: 80, mediaType: 'image/png', bytes: 68 }
  const feature = 'Upper button left of seam, preserve lower twin'
  cadScopes.set(session, { project: 'p', target, ...(imageSource === 'current'
    ? { referenceImages: [photo] } : { confirmedImages: [photo], confirmed: ['【参考】' + feature] }) })
  const run = 'b1', stepPath = 'panel.step', sha256 = 'b'.repeat(64)
  const camera = { position: [0, 20, 0], target: [0, 0, 0], up: [0, 0, 1], height: 20 }
  const request = { run, stepPath, viewSet: 'detail', camera }
  const views = { layout: ['detail'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname
    if (path === '/api/projects/p/target') return Response.json(target)
    if (path === '/api/projects/p--panel/builds/b1')
      return Response.json({ id: run, state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] })
    if (path === '/api/projects/p--panel/candidate-views') return Response.json({ ...request, sha256, views })
    throw new Error('Unexpected CAD request ' + path)
  })
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:4317' })
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) })
    ctx.provide('attachments', {
      imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024, maxImagesPerMessage: 1,
        maxImageDimension: 1024, maxImagePixels: 1024 ** 2 },
      async cropImage() { return { ...photo, width: 25, height: 40 } },
      async saveImage() { return { ...photo, width: 1, height: 1 } },
    })
    const call = async (action: string, args: Record<string, unknown>) => {
      const result = await executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId(action),
        arguments: { action, feature, ...args }, signal: new AbortController().signal })
      expect(result.isError).toBeFalsy()
      const [text, image] = result.content
      expect(image?.type).toBe('image')
      if (text?.type !== 'text') throw new Error('Missing visual feedback')
      return JSON.parse(text.text)
    }
    const crop = await call('reference_image', { imageSource, imageIndex: 1, region: [25, 0, 25, 50] })
    expect(crop.outputToSource.origin).toEqual([25, 0])
    expect(crop.featureContext).toEqual({ description: feature, correspondence: 'unverified' })
    const detail = await call('candidate_views', { ...request, camera: JSON.stringify(camera) })
    expect(detail.featureContext).toEqual(crop.featureContext)
    expect(detail.screenAxes.right).toEqual([-1, 0, 0])
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([request])
  } finally {
    fetch.mockRestore()
    await ctx.fiber.dispose()
  }
})
