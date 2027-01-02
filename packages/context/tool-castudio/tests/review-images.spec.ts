import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId, type ImageBlock } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'

it('reads only active confirmed numbers during review and rechecks the live target before returning pixels', async () => {
  const ctx = new Context()
  const target = { id: 'p--panel', partId: 'one', name: 'Panel', slug: 'panel', revision: 'r1', primarySource: 'panel.py', dirty: false }
  const session = { id: 'review', header: { cwd: '' }, requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const photo = (digit: string): ImageBlock['attachment'] => ({
    attachmentId: ('sha256:' + digit.repeat(64)) as ImageBlock['attachment']['attachmentId'],
    width: 100, height: 80, mediaType: 'image/png', bytes: 68,
  })
  const current = photo('a'), original = photo('b'), detail = photo('c')
  const images = [original]
  images[2] = detail
  const pin = { project: 'p', partId: target.partId, revision: target.revision, images }
  const scope: Parameters<typeof cadScopes.set>[1] = {
    project: 'p', target, reviewing: true, confirmed: ['【参考】附图1', '【参考】附图3'],
    reviewImages: pin, referenceImages: [current], previousImages: [original],
    imageLinks: [{ row: 1, images: [1] }, { row: 2, images: [3] }],
    reviewProposal: { analysisId: 'a', rows: ['【参考】附图2', '【参考】附图3'], images: [current, original, detail] },
  }
  cadScopes.set(session, scope)
  let live = target
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(live))
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:4317' })
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) })
    const readImage = vi.fn(async (ref: typeof original) => ({ ref }))
    ctx.provide('attachments', { readImage, imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1024,
      maxMessageImageBytes: 1024, maxImagesPerMessage: 2, maxImageDimension: 1024, maxImagePixels: 1024 ** 2 } })
    const call = (args: object = {}) => executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('photo'),
      arguments: { action: 'reference_image', imageSource: 'confirmed', imageIndex: 1, ...args }, signal: new AbortController().signal })
    const reread = await call()
    expect(reread.content[1]).toMatchObject({ attachment: original })
    expect(reread.content[0]).toMatchObject({ text: expect.stringContaining('"otherViews":[3],"confirmedRows":[{"row":1,"images":[1]}]') })
    expect((await call({ imageSource: 'current' })).content[1]).toMatchObject({ attachment: current })
    expect((await call({ imageIndex: 3, compareIndex: 1 })).content.slice(1)).toMatchObject([{ attachment: original }, { attachment: detail }])
    readImage.mockClear()
    for (const args of [{ imageIndex: 2 }, { compareIndex: 2 }, { imageSource: 'previous' },
      { action: 'candidate_views', stepPath: 'panel.step' }])
      expect((await call(args)).isError).toBeTruthy()
    const write = await executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('build'),
      arguments: { action: 'build', source: 'panel.py' }, signal: new AbortController().signal })
    expect(write.isError).toBe(true)
    expect(write.content[0]).toMatchObject({ text: expect.stringContaining('约束分析阶段只读，未构建') })
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
    for (const mismatch of [{ project: 'other' }, { partId: 'other' }, { revision: 'old' }]) {
      scope.reviewImages = { ...pin, ...mismatch }
      expect((await call()).isError).toBeTruthy()
    }
    scope.reviewImages = pin
    target.dirty = true
    expect((await call()).isError).toBeTruthy()
    target.dirty = false
    expect(readImage).not.toHaveBeenCalled()
    for (const change of [{ dirty: true }, { revision: 'r2' }, { partId: 'other' }]) {
      live = { ...target, ...change }
      expect((await call()).isError).toBeTruthy()
    }
    expect(readImage).toHaveBeenCalledTimes(3)
    expect(scope.reviewing).toBe(true)
  } finally {
    fetch.mockRestore()
    await ctx.fiber.dispose()
  }
})
