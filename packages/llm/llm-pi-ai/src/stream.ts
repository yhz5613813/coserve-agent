/**
 * pi-ai assistant event translation into the Harness streaming protocol.
 *
 * pi-ai tool-call arguments are parsed objects while the Harness keeps their
 * raw JSON representation. pi-ai also reports failures as terminal stream
 * events, which this module maps into Harness finish chunks.
 *
 * @module dsh-llm-pi-ai/stream
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, isContextWindowExceededError, isQuotaExceededError, LlmError, QUOTA_EXCEEDED_CODE, TOOL_CALL_FORMAT_CODE } from '@deepseek-ai/dsh-llm'
import type { FinishReason, StreamChunk, TokenUsage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import type { AssistantMessage, AssistantMessageEvent, Usage as PiUsage } from '@earendil-works/pi-ai'
import { toPiReplayState } from './replay.ts'

/**
 * Map pi-ai usage (reasoning folded into output by pi-ai).
 * @param usage - cumulative usage from the terminal pi-ai event.
 * @returns harness counts with pi-ai's exact total; cache fields appear only
 *   when non-zero (pi-ai reports zeros, not absence).
 */
export function mapUsage(usage: PiUsage): TokenUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.totalTokens,
    ...usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {},
    ...usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {},
  }
}

// Match parser diagnostics only in the provider's terminal error channel.
function rejectedToolSyntax(message: string): boolean {
  let detail = message.trim().replace(/^(?:Error: )?(?:HTTP )?(?:400|422|500)(?:[ :]+|$)/i, '').trim()
  if (detail.startsWith('{')) {
    try {
      const envelope = JSON.parse(detail)
      const error = envelope?.error ?? envelope
      detail = typeof error === 'string' ? error : error?.message
      if (typeof detail !== 'string') return false
    } catch { return false }
  }
  return /^(?:Error: )?(?:Malformed|Incomplete) (?:Qwen4|Muse[- ]Glimmer|Glimmer) tool call: \S/i.test(detail)
    || /^parse Glimmer call to [\w.:-]+: (?:malformed|invalid|incomplete|unterminated) ATEM\b/i.test(detail)
}

function usesTaggedTools(model: string): boolean {
  return /(?:^|[^a-z0-9])(?:qwen4|muse[-_ ]?glimmer|muse[-_ ]?1\.5)(?:$|[^a-z0-9])/i.test(model)
}

// pi-ai exposes provider failures as text. The adapter separately preserves
// the original OpenAI-compatible fetch failure in the durable finish message;
// classification here continues to use the provider's terminal event.
function classifyPiAiError(message: string): string {
  if (/\b401\b/.test(message)) return 'AUTH'
  if (/\b407\b/.test(message)) return 'PROXY_AUTH'
  if (/\b403\b/.test(message)) return 'FORBIDDEN'
  if (isQuotaExceededError(message)) return QUOTA_EXCEEDED_CODE
  if (/\b429\b|rate.?limit/i.test(message)) return 'RATE_LIMIT'
  if (rejectedToolSyntax(message)) return TOOL_CALL_FORMAT_CODE
  if (/\b400\b|invalid.?request/i.test(message)) return 'INVALID_REQUEST'
  if (/\b5\d\d\b/.test(message)) return 'SERVER'
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return 'TIMEOUT'
  // A stream truncated before the provider's terminal event: each pi-ai provider
  // throws its own wording when the wire closes mid-response without a terminal
  // event (`… stream ended before message_stop`, `… before a terminal response
  // event`, `… ended without a terminal event`, `Stream ended without
  // finish_reason`). The connection dropped mid-response, so this is a transport
  // truncation, not a model-level error.
  if (/stream ended (?:before|without)\b/i.test(message)) return 'TRANSPORT'
  if (/\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b/i.test(message)
    // undici renders a mid-stream socket drop as a bare `terminated` (its
    // `cause` — the real SocketError — was flattened away upstream); Node's
    // stream layer says `Premature close`.
    || /\bterminated\b|premature close/i.test(message)) {
    return 'TRANSPORT'
  }
  return 'PI_AI_ERROR'
}

// pi-ai also treats request_too_large and some byte-limit wording as context
// overflow. Compressing history cannot shrink attachments in the current turn.
function isPayloadSizeError(text: string): boolean {
  if (/\brequest (?:body|entity) (?:is )?too large\b|failed to buffer the request body:\s*length limit exceeded/i.test(text)) return true
  if (/\b(?:context|tokens?|prompt)\b|context_(?:length|window)_exceeded/i.test(text)) return false
  return /\b(?:request_too_large|payload (?:is )?too large)\b/i.test(text)
    || /\b(?:HTTP(?:\/[\d.]+)?\s+|status(?: code)?[ :=]+)413\b|^\s*413(?=\s*[{:<]|$)/i.test(text)
}

/**
 * Map a terminal pi-ai event to the harness finish reason.
 * @param message - the assistant message carried by the `done` or `error` event.
 * @param contextWindow - resolved catalog capacity for usage-based overflow detection.
 * @param preserveEmptyStop - let the caller classify an explicit stop with no blocks.
 * @returns the mapped harness reason. Request body size failures map to
 *   `INVALID_REQUEST`. Context errors, `stop` usage above
 *   `contextWindow`, and zero-output `length` usage that fills the window map
 *   to `CONTEXT_WINDOW_EXCEEDED`; a `stop` with no content blocks maps to an
 *   `EMPTY_RESPONSE` error by default, while terminal `pending` and `deferred` states map
 *   to non-retryable `PI_AI_ERROR` failures.
 */
export function mapStopReason(message: AssistantMessage, contextWindow?: number, preserveEmptyStop = false): FinishReason {
  if (message.stopReason === 'error' && message.errorMessage && isPayloadSizeError(message.errorMessage)) {
    return { kind: 'error', failure: {
      code: 'INVALID_REQUEST',
      message: 'The request exceeds the upload size limit. Send fewer or smaller attachments, or shorten the message.',
    } }
  }
  const piAiOverflow = isContextOverflow(message, contextWindow)
  const harnessOverflow = message.stopReason === 'error'
    && message.errorMessage !== undefined
    && isContextWindowExceededError(message.errorMessage)
  if (piAiOverflow || harnessOverflow) {
    return {
      kind: 'error',
      failure: {
        message: message.errorMessage ?? `pi-ai detected context overflow for model "${message.model}"`,
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    }
  }

  switch (message.stopReason) {
    case 'stop':
      if (!preserveEmptyStop && message.content.length === 0) {
        return {
          kind: 'error',
          failure: {
            message: `model "${message.model}" returned a completed response with no content`,
            code: EMPTY_RESPONSE_CODE,
          },
        }
      }
      return { kind: 'stop' }
    case 'length': return { kind: 'max-tokens' }
    case 'toolUse': return { kind: 'tool-calls' }
    case 'pending': return {
      kind: 'error',
      failure: { message: `pi-ai stream for model "${message.model}" ended pending`, code: 'PI_AI_ERROR' },
    }
    case 'deferred': return {
      kind: 'error',
      failure: { message: `pi-ai deferred response for model "${message.model}" is not supported`, code: 'PI_AI_ERROR' },
    }
    case 'aborted': return {
      kind: 'aborted',
      failure: { message: message.errorMessage ?? 'pi-ai stream aborted', code: 'ABORTED' },
    }
    case 'error': {
      const text = message.errorMessage ?? 'pi-ai stream error'
      const code = classifyPiAiError(text)
      const hint = code === 'FORBIDDEN' ? '; check model access and network proxy rules'
        : code === 'PROXY_AUTH' ? '; proxy authentication required' : ''
      return { kind: 'error', failure: { message: text + hint, code } }
    }
  }
}

/**
 * Translate the pi-ai event stream into StreamChunks. pi-ai never throws
 * mid-stream — failures arrive as `error` events, which become error/aborted
 * `finish` chunks (the harness protocol's other error-delivery style).
 * @param events - one assistant turn's pi-ai event stream.
 * @param contextWindow - resolved catalog capacity for usage-based overflow detection.
 * @param callerSignal - caller cancellation state; an aborted caller makes any
 *   in-band terminal error an aborted finish.
 * @param requestedModel - request model identity recorded for durable replay.
 * @param preserveEmptyStop - preserve an empty stop only on a completed stream.
 * @param hasTools - check for unparsed control markup only when tools were offered.
 * @returns the harness chunks, ending with `usage` then `finish`; throws
 *   `LlmError` (`STREAM_CLOSED`) if the source ends without a terminal event, or
 *   `MALFORMED_RESPONSE` for invalid arguments outside tagged model recovery. Length-limited
 *   output retains its terminal reason so the assembler can discard incomplete calls.
 */
export async function* toStreamChunks(
  events: AsyncIterable<AssistantMessageEvent>,
  contextWindow?: number,
  callerSignal?: AbortSignal,
  requestedModel?: string,
  preserveEmptyStop = false,
  hasTools = false,
): AsyncGenerator<StreamChunk> {
  // pi-ai contentIndex ↔ our block index map 1:1 (both count blocks from 0
  // in stream order), but we track ids per index for tool calls.
  const toolIds = new Map<number, { id: string; name: string }>()
  let argumentsError: string | undefined

  for await (const event of events) {
    switch (event.type) {
      case 'start':
        break
      case 'text_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'text' }
        break
      case 'text_delta':
        yield { type: 'text-delta', index: event.contentIndex, text: event.delta }
        break
      case 'text_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'text', text: event.content } }
        break
      case 'thinking_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'reasoning' }
        break
      case 'thinking_delta':
        yield { type: 'reasoning-delta', index: event.contentIndex, text: event.delta }
        break
      case 'thinking_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'reasoning', text: event.content } }
        break
      case 'toolcall_start': {
        // The id/name live on the partial's content at this index.
        const partial = event.partial.content[event.contentIndex]
        const id = partial?.type === 'toolCall' ? partial.id : ''
        const name = partial?.type === 'toolCall' ? partial.name : ''
        toolIds.set(event.contentIndex, { id, name })
        yield { type: 'block-start', index: event.contentIndex, blockType: 'tool-call' }
        break
      }
      case 'toolcall_delta': {
        const known = toolIds.get(event.contentIndex)
        yield {
          type: 'tool-call-delta',
          index: event.contentIndex,
          id: brandString<ToolCallId>(known?.id ?? ''),
          ...known?.name !== undefined && known.name.length > 0 ? { name: known.name } : {},
          argumentsDelta: event.delta,
        }
        break
      }
      case 'toolcall_end':
        if (event.toolCall.argumentsError !== undefined) {
          argumentsError ??= `Tool call "${event.toolCall.name}": ${event.toolCall.argumentsError}`
          break
        }
        yield {
          type: 'block-end',
          index: event.contentIndex,
          block: {
            type: 'tool-call',
            id: brandString<ToolCallId>(event.toolCall.id),
            name: event.toolCall.name,
            // pi-ai hands back the PARSED arguments; the harness vocabulary
            // keeps the raw string.
            arguments: JSON.stringify(event.toolCall.arguments),
          },
        }
        break
      case 'done':
        yield { type: 'usage', usage: mapUsage(event.message.usage) }
        const message = event.message
        if (!callerSignal?.aborted && (message.stopReason === 'stop' || message.stopReason === 'toolUse')
          && usesTaggedTools(requestedModel ?? message.model)) {
          const leaked = hasTools && message.content.some(block => block.type === 'text'
            && /^\s*(?:<tool_call>\s*<function=|(?:to=[\w.:-]+<\|message\|>\s*)?<atem:function_calls>\s*<atem:invoke\b)/i.test(block.text))
          if (argumentsError !== undefined || leaked) {
            // No argument text or replay state from a rejected batch reaches the next request.
            yield { type: 'finish', reason: { kind: 'error', failure: {
              code: TOOL_CALL_FORMAT_CODE, message: 'The model returned invalid tool arguments or unparsed tool markup.',
            } } }
            return
          }
        }
        if (argumentsError !== undefined && event.message.stopReason !== 'length') {
          throw new LlmError(argumentsError, 'MALFORMED_RESPONSE')
        }
        yield {
          type: 'finish',
          reason: mapStopReason(event.message, contextWindow, preserveEmptyStop),
          replayState: toPiReplayState(event.message, requestedModel),
        }
        return
      case 'error':
        // In-stream error delivery (pi-ai's style) → error finish chunk
        // (the harness's other sanctioned error path besides throwing).
        yield { type: 'usage', usage: mapUsage(event.error.usage) }
        yield {
          type: 'finish',
          reason: mapStopReason(
            callerSignal?.aborted ? { ...event.error, stopReason: 'aborted' } : event.error,
            contextWindow,
          ),
        }
        return
      // no default: AssistantMessageEvent is pi-ai's closed union; a new
      // event type should fail compilation here via tsc's exhaustiveness
      // when one is added (switch covers all current variants).
    }
  }
  throw new LlmError('pi-ai event stream ended without done/error', 'STREAM_CLOSED')
}
