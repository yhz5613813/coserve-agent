/**
 * Harness request-history conversion into pi-ai's Context vocabulary.
 *
 * @module dsh-llm-pi-ai/context
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { contentHasImage, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, offloadedImageText, projectOffloadedImages, requestImageHandleText, requiredImageOffload } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, ImageAttachmentAccessResolver, Message, RequestMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type {
  AttachmentId,
  AttachmentStore,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type { Context as PiContext, ImageContent, Message as PiMessage, SystemMessage, TextContent, Tool as PiTool } from '@earendil-works/pi-ai'
import { toPiAssistant } from './replay.ts'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import { DEFAULT_REQUEST_IMAGE_MAX_BYTES, DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET } from './config.ts'

/** Join the text blocks of a harness message. */
function flattenText(message: RequestMessage): string {
  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}


/** Recover the pi-ai toolResult message for one harness tool-role message. */
function toolResultOf(
  message: Extract<Message, { role: 'tool' }>,
  toolNames: Map<ToolCallId, string>,
  content: string | (TextContent | ImageContent)[],
): PiMessage {
  return {
    role: 'toolResult',
    toolCallId: message.toolCallId,
    toolName: toolNames.get(message.toolCallId) ?? 'unknown',
    content: typeof content === 'string'
      ? [{ type: 'text', text: content || '(no output)' }]
      : content,
    isError: message.isError ?? false,
    timestamp: 0,
  }
}

/** Reject misplaced tool-change blocks and unsupported image roles before replay or image offloading. */
function assertSupportedHistory(messages: readonly RequestMessage[]): void {
  for (const message of messages) {
    if (message.role !== 'developer' && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal')) {
      throw new LlmError('Tool-change blocks require developer role', 'UNSUPPORTED_CONTENT')
    }
    if (message.role !== 'user' && message.role !== 'tool' && contentHasImage(message.content)) {
      throw new LlmError(
        `pi-ai cannot represent an image in an in-history ${message.role} message`,
        'UNSUPPORTED_CONTENT',
      )
    }
    if (message.role === 'system' && message.content.some(block => block.type !== 'text')) {
      throw new LlmError('pi-ai cannot represent non-text system messages', 'UNSUPPORTED_CONTENT')
    }
  }
}

interface PreparedImage {
  version: RequestImageAttachment
  base64?: string
}

function userContent(
  blocks: readonly ContentBlock[],
  requestImages: ReadonlyMap<AttachmentId, PreparedImage>,
  resolveImageAccess: ImageAttachmentAccessResolver,
): string | (TextContent | ImageContent)[] {
  const content: (TextContent | ImageContent)[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) content.push({ type: 'text', text: block.text })
        break
      case 'image': {
        const image = requestImages.get(block.attachment.attachmentId) as PreparedImage
        const { version } = image
        content.push({
          type: 'text',
          text: requestImageHandleText(block.attachment, version, resolveImageAccess(block.attachment)),
        })
        image.base64 ??= Buffer.from(version.data.buffer, version.data.byteOffset, version.data.byteLength).toString('base64')
        content.push({
          type: 'image',
          data: image.base64,
          mimeType: version.mediaType,
        })
        break
      }
      default:
        // Other merge-extensible blocks are not user-input vocabulary for pi-ai.
        break
    }
  }
  if (content.every(block => block.type === 'text')) return content.map(block => block.text).join('')
  return content
}

function requireOffload(offloadImages: number): never {
  throw new LlmError(
    `pi-ai request images exceed the route image budget; ${offloadImages} more oldest occurrence(s) must be offloaded.`,
    IMAGE_OFFLOAD_REQUIRED_CODE,
    { offloadImages },
  )
}

/** Only the newest suffix can fit. Bound speculative reads while preserving parallel preparation. */
async function prepareRequestImages(
  messages: readonly RequestMessage[],
  images: PiImageRequestContext,
  budget: PiImageRequestBudget,
  signal?: AbortSignal,
): Promise<Map<AttachmentId, PreparedImage>> {
  const { attachments, maxRequestImages, maxRequestImageBytes, imageOffloadCountQuantum } = images
  const refs: ImageAttachmentRef[] = []
  const prefix = requiredImageOffload(messages, {
    representation: 'base64',
    ...maxRequestImages === undefined ? {} : { maxImages: maxRequestImages },
    ...imageOffloadCountQuantum === undefined ? {} : { countQuantum: imageOffloadCountQuantum },
  }, (block) => {
    refs.push(block.attachment)
    return 0 // Count only. Exact byte accounting below needs only the remaining suffix.
  })
  if (prefix > 0 && maxRequestImageBytes === undefined) requireOffload(prefix)

  const versions = new Map<AttachmentId, PreparedImage>()
  let total = 0
  const batchSize = 4
  for (let end = refs.length; end > prefix; end -= batchSize) {
    signal?.throwIfAborted()
    const start = Math.max(prefix, end - batchSize)
    const batch = refs.slice(start, end)
    const pending = new Map<AttachmentId, ImageAttachmentRef>()
    for (const ref of batch) {
      if (!versions.has(ref.attachmentId)) pending.set(ref.attachmentId, ref)
    }
    await Promise.all([...pending.values()].map(async (ref) => {
      const version = await attachments.readImageRequest(ref, requestImageTarget(ref, budget), signal)
      versions.set(ref.attachmentId, { version })
    }))
    signal?.throwIfAborted()
    for (const [offset, ref] of batch.reverse().entries()) {
      const { version } = versions.get(ref.attachmentId) as PreparedImage
      total += Math.ceil(version.bytes / 3) * 4
      if (maxRequestImageBytes !== undefined && total > maxRequestImageBytes) requireOffload(end - offset)
    }
  }
  if (prefix > 0) requireOffload(prefix)
  return versions
}

/** Convert a projected declaration without its harness-owned activation marker. */
function piTool(tool: NonNullable<GenerateOptions['tools']>[number]): PiTool {
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
}

function toolsOf(options: GenerateOptions): PiTool[] | undefined {
  return options.tools?.filter(tool => !tool.deferLoading).map(piTool)
}

/** The request split into pi-ai's initial `systemPrompt` slot and the history that converts to `messages`. */
interface SystemPromptSplit {
  /** Text for pi-ai's `systemPrompt`; `undefined` sends no system prompt. */
  systemPrompt: string | undefined
  /** History messages that convert to pi-ai `messages`. */
  messages: readonly RequestMessage[]
}

/** Combine request-level text and leading system history into the initial prompt. */
function splitSystemPrompt(options: GenerateOptions): SystemPromptSplit {
  const text = [options.system]
  let end = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    text.push(flattenText(message))
    end++
  }
  const systemPrompt = text.filter(Boolean).join('\n\n')
  return { systemPrompt: systemPrompt || undefined, messages: options.messages.slice(end) }
}

/** Assemble the request-level pi-ai context envelope shared by both conversion paths. */
function piContext(systemPrompt: string | undefined, options: GenerateOptions, messages: PiMessage[]): PiContext {
  const tools = toolsOf(options)
  return {
    ...systemPrompt !== undefined ? { systemPrompt } : {},
    messages,
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
  }
}

/** Keep one developer event in one system update, resolving its projected tool declarations. */
function appendDeveloper(message: Extract<Message, { role: 'developer' }>, options: GenerateOptions, messages: PiMessage[]): void {
  const content: TextContent[] = []
  const toolsAdded: PiTool[] = []
  const toolsRemoved: NonNullable<SystemMessage['toolsRemoved']> = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) content.push({ type: 'text', text: block.text })
        break
      case 'tool-addition': {
        const tool = options.tools?.find(tool => tool.name === block.toolName)
        if (tool === undefined) throw new LlmError(`pi-ai tool update references undeclared tool "${block.toolName}"`, 'INVALID_REQUEST')
        toolsAdded.push(piTool(tool))
        break
      }
      case 'tool-removal':
        toolsRemoved.push({ name: block.toolName })
        break
      default:
        throw new LlmError(`pi-ai cannot represent developer content ${block.type}`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (content.length === 0 && toolsAdded.length === 0 && toolsRemoved.length === 0) return
  messages.push({
    role: 'system',
    content,
    timestamp: 0,
    ...toolsAdded.length === 0 ? {} : { toolsAdded },
    ...toolsRemoved.length === 0 ? {} : { toolsRemoved },
  })
}

function appendAssistant(
  message: Extract<Message, { role: 'assistant' }>,
  messages: PiMessage[],
  toolNames: Map<ToolCallId, string>,
  onReplayDegrade?: (reason: string) => void,
): void {
  const assistant = toPiAssistant(message, onReplayDegrade)
  for (const block of assistant.content) {
    if (block.type === 'toolCall') toolNames.set(brandString<ToolCallId>(block.id), block.name)
  }
  messages.push(assistant)
}

/** Append shared system, developer, and assistant roles; true when consumed. */
function appendSharedHistory(
  message: RequestMessage,
  options: GenerateOptions,
  messages: PiMessage[],
  toolNames: Map<ToolCallId, string>,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
): boolean {
  if (message.role === 'developer') {
    appendDeveloper(message, options, messages)
    return true
  }
  if (message.role === 'system') {
    const content = flattenText(message)
    if (content.length > 0) {
      if (supportsMidConvoSystemMessages) {
        messages.push({ role: 'system', content, timestamp: 0 })
      } else {
        const reminder = content.replaceAll('</system-reminder>', '<\\/system-reminder>')
        messages.push({ role: 'user', content: `<system-reminder>\n${reminder}\n</system-reminder>`, timestamp: 0 })
      }
    }
    return true
  }
  if (message.role === 'assistant') {
    appendAssistant(message, messages, toolNames, onReplayDegrade)
    return true
  }
  return false
}

function textOnlyContext(
  options: GenerateOptions,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
): PiContext {
  assertSupportedHistory(options.messages)
  const split = splitSystemPrompt(options)
  const toolNames = new Map<ToolCallId, string>()
  const messages: PiMessage[] = []
  for (const message of split.messages) {
    if (contentHasImage(message.content)) {
      throw new LlmError('pi-ai image conversion requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    if (appendSharedHistory(message, options, messages, toolNames, supportsMidConvoSystemMessages, onReplayDegrade)) continue
    if (message.role === 'tool') {
      messages.push(toolResultOf(message, toolNames, flattenText(message)))
      continue
    }
    messages.push({ role: 'user', content: flattenText(message), timestamp: 0 })
  }
  return piContext(split.systemPrompt, options, messages)
}

/** Inputs that bind deterministic request images to one current tool execution world. */
export interface PiImageRequestContext {
  /** Durable provider that resolves request-image bytes and provider-owned host objects. */
  attachments: AttachmentStore
  /** Resolve current tool access separately from deterministic request-image versions. */
  resolveImageAccess: ImageAttachmentAccessResolver
  /** Request-level bound on the base64-encoded payload of retained images; omission leaves the bound unchecked. */
  maxRequestImageBytes?: number
  /** Request-level bound on retained image occurrences; omission leaves the count unchecked. */
  maxRequestImages?: number
  /** Oldest occurrences offloaded per count overflow; omission offloads the minimum. */
  imageOffloadCountQuantum?: number
  /** Route pixel and raw encoded-byte budgets. */
  requestImagePolicy?: PiImageRequestBudget
}

/** Per-route budgets from which each request image's target is derived. */
export interface PiImageRequestBudget {
  /** Total-pixel budget; larger sources are downscaled proportionally. */
  maxPixels: number
  /** Encoded-byte target for one request image. */
  maxBytes: number
}

/**
 * Resolve the request target for one source under the route budgets.
 * @param ref - normalized source image.
 * @param budget - resolved route pixel and byte limits.
 * @returns dimensions and byte target shared by serialization and screenshot coordinate mapping.
 */
export function requestImageTarget(ref: ImageAttachmentRef, budget: PiImageRequestBudget): ImageRequestTarget {
  return { ...requestImageDimensions(ref.width, ref.height, budget.maxPixels), maxBytes: budget.maxBytes }
}

/**
 * Convert text-only harness history to a synchronous pi-ai Context. Tool
 * result names are recovered from preceding assistant tool calls.
 * @param options - projected request; one-shot system text precedes the leading history prompt.
 * @param images - absent; selects the synchronous conversion.
 * @param onReplayDegrade - forwarded to {@link toPiAssistant} for each assistant message.
 * @param supportsMidConvoSystemMessages - native model capability; otherwise later system text becomes a user-role system-reminder.
 * @returns the pi-ai context; `tools` is omitted when the request declares none.
 * @throws {LlmError} `UNSUPPORTED_CONTENT` for images in any history role, including a leading system message.
 */
export function toPiContext(
  options: GenerateOptions,
  images?: undefined,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages?: boolean,
): PiContext
/**
 * Convert harness history to a pi-ai Context while resolving durable images.
 * Tool result names are recovered from preceding assistant tool calls. Image
 * occurrences the surface marks offloaded become text placeholders; when the
 * retained occurrences still exceed `maxRequestImages` or their exact base64
 * payload exceeds `maxRequestImageBytes`, the call fails with
 * `IMAGE_OFFLOAD_REQUIRED` naming how many more oldest occurrences must be
 * offloaded, rounded up to `imageOffloadCountQuantum` for a count overflow.
 * Count exclusions precede attachment reads. Newest-first batches stop at
 * byte overflow. Each request shares encoded bytes, never occurrence access.
 * @param options - projected request; one-shot system text precedes the leading history prompt.
 * @param images - attachment provider, current path resolver, and request limits.
 * @param onReplayDegrade - forwarded to {@link toPiAssistant} for each assistant message.
 * @param supportsMidConvoSystemMessages - native model capability; otherwise later system text becomes a user-role system-reminder.
 * @returns the asynchronously resolved pi-ai context.
 */
export function toPiContext(
  options: GenerateOptions,
  images: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages?: boolean,
): Promise<PiContext>
export function toPiContext(
  options: GenerateOptions,
  images?: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages = false,
): PiContext | Promise<PiContext> {
  return images === undefined
    ? textOnlyContext(options, supportsMidConvoSystemMessages, onReplayDegrade)
    : toPiContextWithImages(options, images, supportsMidConvoSystemMessages, onReplayDegrade)
}

async function toPiContextWithImages(
  options: GenerateOptions,
  images: PiImageRequestContext,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
): Promise<PiContext> {
  const { resolveImageAccess } = images
  const requestImagePolicy = images.requestImagePolicy ?? {
    maxPixels: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
    maxBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  }
  assertSupportedHistory(options.messages)
  const split = splitSystemPrompt(options)
  const requestImages = await prepareRequestImages(split.messages, images, requestImagePolicy, options.signal)
  const exactMessages = projectOffloadedImages(
    split.messages,
    ref => offloadedImageText(ref, resolveImageAccess(ref)),
  )
  const toolNames = new Map<ToolCallId, string>()
  const messages: PiMessage[] = []

  for (const message of exactMessages) {
    if (appendSharedHistory(message, options, messages, toolNames, supportsMidConvoSystemMessages, onReplayDegrade)) continue
    if (message.role === 'tool') {
      messages.push(toolResultOf(message, toolNames, userContent(message.content, requestImages, resolveImageAccess)))
      continue
    }
    const content = userContent(message.content, requestImages, resolveImageAccess)
    messages.push({ role: 'user', content, timestamp: 0 })
  }

  return piContext(split.systemPrompt, options, messages)
}
