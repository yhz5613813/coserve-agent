import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'

// CAStudio owns a separate TypeScript project and runs the actual notebook routes.
const fixture = '../../../../castudio/tests/notebook-feedback-fixture.ts'
const { notebookServer } = await import(fixture) as {
  notebookServer(firstTrim:boolean, mode:'legacy'|'oversized'): Promise<{
    url: string
    project: string
    dir: string
    done: Promise<void>
    close(): Promise<void>
    target: { id: string; partId: string; slug: string; name: string; revision: null; dirty: boolean }
  }>
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

it.each([
  { review: false, mode: 'legacy' }, { review: true, mode: 'legacy' },
  { review: false, mode: 'oversized' }, { review: true, mode: 'oversized' },
] as const)('cad_part keeps notebook $mode results bounded without private manifests or logs (review=$review)', async ({ review, mode }) => {
  const { url, project, target, dir, done, close } = await notebookServer(review, mode)
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ToolCastudio, { url })
    const session = { id: 'session', header: { cwd: '' }, requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
    cadScopes.set(session, { project, target, ...(review && { confirmed: ['Body'] }) })
    const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
    const call = async (action: string) => {
      const result = await executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId(action),
        arguments: { action }, signal: new AbortController().signal })
      const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
      expect(result.isError, text.slice(0, 300)).toBe(false)
      expect(text).not.toContain(dir)
      expect(text).not.toContain('manifest')
      expect(text).not.toContain('private-runtime')
      expect(Buffer.byteLength(text)).toBeLessThan(4096)
      return JSON.parse(text)
    }
    const publication = await call('publish_parametric')
    await done
    const job = review ? publication : (await call('parametric')).job
    expect(job.state, job.error).toBe('succeeded')
    expect(job.revision).toBeTruthy()
    expect(job.published).toEqual({ template: 'cylinder', source: `parametric/exports/${job.id}/cylinder.step`,
      preview: `parametric/exports/${job.id}/cylinder.step` })
    expect(job.designFeedback).toEqual(mode === 'oversized' ? undefined : { stage: 'published', status: 'partial', capture: {
      stepPath: 'plate.step', sha256: sha('STEP'), reason: 'publication-size-limit', retained: [],
      omitted: review ? ['patterns'] : ['heading_ids'],
      missingEvidenceFor: review ? ['native pattern editing'] : ['distinguishing features with identical headings'],
    } })
    if (review) expect(job.constraintReview.revision).toBe(job.revision)
    else expect((await call('publish_parametric')).designFeedback).toEqual(job.designFeedback)
  } finally {
    await ctx.fiber.dispose()
    await close()
  }
})
