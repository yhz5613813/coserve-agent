import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'

/**
 * Deterministic scripted adapter for the tool-castudio Loader fixture. Each
 * model call consumes the next scripted response.
 */

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(rawCallId: string, name: string, args: object, note: string): StreamChunk[] {
  const callId = ToolCallId(rawCallId)
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: note },
    { type: 'block-end', index: 0, block: { type: 'text', text: note } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name, argumentsDelta: argumentsJson.slice(0, 5) },
    { type: 'tool-call-delta', index: 1, id: callId, argumentsDelta: argumentsJson.slice(5) },
    {
      type: 'block-end',
      index: 1,
      block: { type: 'tool-call', id: callId, name, arguments: argumentsJson },
    },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

const SCRIPT: StreamChunk[][] = [
  toolCallChunks('call-state', 'cad_workbench', { action: 'state' }, 'reading the workbench'),
  textChunks('state noted'),
  toolCallChunks('call-fit', 'cad_workbench', { action: 'fit', view: 'top' }, 'framing the top view'),
  textChunks('fit applied'),
  toolCallChunks('call-select', 'cad_workbench', { action: 'select', part: '螺栓 01' }, 'selecting the bolt'),
  textChunks('selection applied'),
  toolCallChunks('call-snapshot', 'cad_workbench', { action: 'snapshot' }, 'capturing the viewport'),
  textChunks('snapshot saved'),
  toolCallChunks('catia-actions', 'catpart_export', { action: 'actions', stepPath: 'plate.step' }, 'checking available methods'),
  toolCallChunks('catia-create', 'catpart_export', { action: 'create', method: 'history', stepPath: 'plate.step' }, 'creating a copy'),
  textChunks('CATPart saved'),
  toolCallChunks('visible-create', 'catia_tools', { action: 'create' }, 'opening an independent visible part'),
  toolCallChunks('visible-pad', 'catia_tools', { action: 'pad', shape: 'circle', radius: 5, depth: 10, windowId: 'window-1' }, 'adding a pad'),
  toolCallChunks('visible-hole', 'catia_tools', { action: 'hole', x: 0, y: 0, z: 10, diameter: 2, windowId: 'window-1' }, 'drilling through'),
  toolCallChunks('visible-inspect', 'catia_tools', { action: 'inspect', windowId: 'window-1' }, 'checking the hole'),
  toolCallChunks('visible-adjust', 'catia_tools', { action: 'adjust', featureId: 2, expectedDiameter: 2, diameter: 3, windowId: 'window-1' }, 'adjusting diameter'),
  toolCallChunks('visible-shaft', 'catia_tools', { action: 'shaft', profile: [[0, 4], [2, 4], [2, 6, 1, 7], [0, 6]], angle: 360, windowId: 'window-1' }, 'revolving a rounded rim'),
  toolCallChunks('visible-view', 'catia_tools', { action: 'view', view: 'isometric', windowId: 'window-1' }, 'framing the part'),
  toolCallChunks('visible-save', 'catia_tools', { action: 'save', name: 'Hub', windowId: 'window-1' }, 'saving a new project copy'),
  textChunks('Visible hub saved'),
]

class ToolCastudioMockAdapter extends LlmAdapter {
  async * stream(): AsyncIterable<StreamChunk> {
    const chunks = SCRIPT.shift()
    if (chunks === undefined) throw new Error('tool-castudio mock: script exhausted')
    for (const chunk of chunks) yield chunk
  }
}

export const name = 'tool-castudio-mock-llm'
export const inject = ['llm']

/** Register the test-only `tool-castudio-mock` adapter. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['tool-castudio-mock'], new ToolCastudioMockAdapter())
}
