import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId, type ImageBlock } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'

it.each(['current', 'confirmed'] as const)('keeps the %s crop and candidate cue together through cad_part', async imageSource => {
  const ctx = new Context()
  const target = { id: 'p--panel', partId: 'panel', name: 'Panel', slug: 'panel', revision: null, dirty: false }
  const session = { id: 'visual', header: { cwd: '' }, requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const photo: ImageBlock['attachment'] = { attachmentId: ('sha256:' + 'a'.repeat(64)) as ImageBlock['attachment']['attachmentId'],
    width: 100, height: 80, mediaType: 'image/png', bytes: 68 }
  const feature = 'Upper button left of seam, preserve lower twin'
  const overview = { ...photo, attachmentId: ('sha256:' + 'c'.repeat(64)) as typeof photo.attachmentId, width: 95 }
  const photos = [photo, overview]
  cadScopes.set(session, { project: 'p', target, ...(imageSource === 'current'
    ? { referenceImages: photos } : { confirmedImages: photos, confirmed: ['【参考】' + feature],
      imageLinks: [{ row: 1, images: [1, 2], imageIndex: 1, region: [25, 0, 25, 50] }] }) })
  const run = 'b1', stepPath = 'panel.step', sha256 = 'b'.repeat(64)
  const camera = { position: [0, 20, 0], target: [0, 0, 0], up: [0, 0, 1], height: 20 }
  const request = { run, stepPath, viewSet: 'detail', camera }
  const views = { layout: ['detail'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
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
    const limits = { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024, maxImagesPerMessage: 1,
      maxImageDimension: 1024, maxImagePixels: 1024 ** 2 }
    ctx.provide('attachments', {
      imageLimits: limits,
      async readImage(ref: typeof photo) { return { ref } },
      async cropImage() { return { ...photo, width: 25, height: 40 } },
      async saveImage() { return { ...photo, width: 1, height: 1 } },
    })
    photos.push(photo)
    const task = await executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('task'),
      arguments: { action: 'task', intent: 'work' }, signal: new AbortController().signal })
    expect(task.content[0]).toMatchObject({ text: expect.stringContaining('"distinctViews":[1,2]') })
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
    expect(crop.comparison).toMatchObject({ otherViews: [2], correspondence: 'unverified' })
    if (imageSource === 'confirmed') expect(crop.comparison.confirmedRows).toEqual(cadScopes.get(session)?.imageLinks)
    else expect(crop.comparison).not.toHaveProperty('confirmedRows')
    const detail = await call('candidate_views', { ...request, camera: JSON.stringify(camera) })
    expect(detail.featureContext).toEqual(crop.featureContext)
    expect(detail.references).toMatchObject({ imageSource, distinctViews: [1, 2], correspondence: 'unverified' })
    expect(detail.screenAxes.right).toEqual([-1, 0, 0])
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([request])
    const pair = () => executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('pair'),
      arguments: { action: 'candidate_views', ...request, imageSource, imageIndex: 1, region: [25, 0, 25, 50], camera: JSON.stringify(camera) },
      signal: new AbortController().signal })
    expect((await pair()).isError).toBeTruthy()
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    limits.maxImagesPerMessage = 2
    const compare = (compareIndex: number) => executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('compare'),
      arguments: { action: 'reference_image', imageSource, imageIndex: 1, compareIndex, region: [25, 0, 25, 50] },
      signal: new AbortController().signal })
    const joint = await compare(2)
    expect(joint.content.filter(b => b.type === 'image').map(b => b.attachment.width)).toEqual([95, 25])
    expect(joint.content[0]).toMatchObject({ text: expect.stringContaining('"order":[2,1]') })
    expect(joint.content[0]).toMatchObject({ text: expect.stringContaining('"compareIndex":2') })
    expect(joint.content[0]).not.toMatchObject({ text: expect.stringContaining('otherViews') })
    for (const index of [1, 3, 4]) expect((await compare(index)).isError).toBe(true)
    limits.maxMessageImageBytes = 100
    expect((await compare(2)).isError).toBe(true)
    limits.maxMessageImageBytes = 1024
    const shown = await pair()
    expect(shown.isError).toBeFalsy()
    expect(shown.content.filter(b => b.type === 'image').map(b => b.attachment.width)).toEqual([25, 1])
  } finally {
    fetch.mockRestore()
    await ctx.fiber.dispose()
  }
})
