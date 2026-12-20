#!/usr/bin/env node
// Scripted model upstream for keyless UI checks of the DSH agent loop.
// Serves POST /v1/messages (Anthropic Messages) and POST /v1/chat/completions
// (OpenAI Chat Completions), streaming or not, plus GET /v1/models; the same
// paths also answer without /v1. Four models are listed; one whose id contains
// "vision" answers an image with "Red.", every other model rejects images with
// HTTP 400. MOCK_KEY=<key> makes every request require that key (Bearer or
// x-api-key) and answer 401 otherwise. A prompt containing the word
// "state" calls the CAStudio tool with {"action":"state"} and then answers
// from its result; a prompt ending in `@tool <Name> <JSON input>` calls that
// tool of the engine (for example `@tool pwsh {"command":"pwd"}`) and answers
// with the tool result; the word "slow" streams a long reply at 4 words per second
// so a client can cancel mid-stream; "fail401", "fail429" and "fail500" answer
// with that HTTP status and a provider-style error body; "hang" accepts the
// request and never answers; any other prompt gets a short streamed reply that
// states how many conversation messages the request carried. A request that
// carries thinking fields (`thinking`, `reasoning_effort`, `output_config.effort`)
// gets a thinking block first and the fields echoed at the end of the reply,
// e.g. "[thinking=enabled, effort=max]"; the provider's default adds nothing.
// MOCK_DUMP=<file> writes the latest streaming request body for inspection.
// An agent that owes a structured result (a tool named structured_output) is
// answered with one canned CAD proposal; MOCK_PROPOSAL=<json file> replaces it.
// A leading /anthropic in the path is ignored: add http://127.0.0.1:<port> and
// http://127.0.0.1:<port>/anthropic as two providers, and Settings > Models
// detects the first as Chat Completions and the second as Messages.
//
//   node apps/web/overlays/mock-upstream.mjs [--port 4319]
// In Settings > Models, use the provider addresses above with the chosen port.
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { port: { type: 'string', default: '0' }, host: { type: 'string', default: '127.0.0.1' } } })
// The engine exposes harness tools to the model through its MCP server "cadflow".
const TOOL = 'cad_workbench'
let counter = 0
let responses = 0

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(block => block.type === 'text' ? block.text : '').join('\n') : ''

const parseJson = text => { try { return JSON.parse(text) } catch { return undefined } }

/**
 * The structured result the mock reports for an agent that owes one: a complete Gmsh source, a rationale and its
 * changes. MOCK_PROPOSAL=<json file> replaces it, for a baseline the default plate does not fit.
 */
const PROPOSAL = process.env.MOCK_PROPOSAL ? JSON.parse(readFileSync(process.env.MOCK_PROPOSAL, 'utf8')) : {
  code: "import gmsh\ngmsh.initialize(interruptible=False)\ngmsh.model.occ.addBox(0, 0, 0, 20, 20, 6)\ngmsh.model.occ.synchronize()\ngmsh.write('model.step')\ngmsh.finalize()\n",
  rationale: 'Mock proposal: a flat plate.',
  changes: ['Replaced the baseline with a 20 x 20 x 6 mm plate.'],
}

/** Decide one reply from the conversation: { text } or { tool } . */
function decide(messages, tools, model) {
  // Native Claude Code appends a `system`-role message and wraps the prompt in reminder blocks: look past both.
  const last = [...messages].reverse().find(message => message.role !== 'system')
  // A model whose id contains "vision" reads images (answering "Red." to the red test image); every other model rejects them.
  const hasImage = Array.isArray(last?.content) && last.content.some(block => block.type === 'image' || block.type === 'image_url')
  if (hasImage) return /vision/i.test(model ?? '') ? { text: 'Red.' } : { status: 400, message: 'unknown variant `image_url`, expected `text`' }
  const toolResult = last?.role === 'tool' ? textOf(last.content)
    : Array.isArray(last?.content) ? last.content.filter(block => block.type === 'tool_result').map(block => textOf(block.content)).join('\n') : ''
  if (toolResult) return { text: 'The workbench reports: ' + toolResult.replace(/\s+/g, ' ').slice(0, 1800) }
  // The prompt is the text blocks that are not reminders: clients put reminder and time blocks around it.
  const blocks = Array.isArray(last?.content) ? last.content.filter(block => block.type === 'text' && !block.text.startsWith('<system-reminder>')).map(block => block.text) : [textOf(last?.content)]
  const prompt = blocks.join('\n')
  // "@tool <name> <json input>" calls that tool with that input, so a client can exercise any tool of the engine.
  // A request that only quotes an earlier scripted prompt (a title request, for example) holds text that is not JSON.
  const scripted = blocks.map(block => /@tool\s+(\S+)\s+(\{[\s\S]*\})\s*$/.exec(block)).find(match => match && parseJson(match[2]))
  if (scripted) return { tool: { id: 'call_mock_' + ++counter, name: scripted[1], input: parseJson(scripted[2]) } }
  // A host-started agent that owes a structured result has the report tool: it answers with one canned proposal.
  const reporter = tools.map(tool => tool.name ?? tool.function?.name).find(name => /(^|__)structured_output$/.test(name ?? ''))
  if (reporter) return { tool: { id: 'call_mock_' + ++counter, name: reporter, input: PROPOSAL } }
  const hasTool = tools.some(tool => (tool.name ?? tool.function?.name) === TOOL)
  if (hasTool && /\bstate\b/i.test(prompt)) return { tool: { id: 'call_mock_' + ++counter, input: { action: 'state' } } }
  if (/\bslow\b/i.test(prompt)) return { text: 'Slow reply: ' + 'word '.repeat(80), slow: true }
  const failure = /\bfail(401|429|500)\b/i.exec(prompt)
  if (failure) return { status: Number(failure[1]) }
  if (/\bhang\b/i.test(prompt)) return { hang: true }
  return { text: 'Mock reply ' + ++counter + ' (messages=' + messages.length + '): I received your message.' }
}

const words = text => text.match(/\S+\s*/g) ?? ['']
const pause = slow => slow ? new Promise(resolve => setTimeout(resolve, 250)) : Promise.resolve()

/**
 * Echo the thinking fields a request carries: the reply states them and, unless thinking is disabled, is
 * preceded by a thinking block, so a client can see what the engine sent. A request without any of the
 * fields (the provider's default) gets the plain reply.
 */
function withThinking(body, reply) {
  const type = body.thinking?.type
  const budget = body.thinking?.budget_tokens
  const effort = body.reasoning_effort ?? body.output_config?.effort ?? (budget === undefined ? undefined : 'budget ' + budget)
  if ((type === undefined && effort === undefined) || reply.tool || !reply.text?.startsWith('Mock reply')) return reply
  return {
    ...reply, text: reply.text + ' [thinking=' + (type ?? 'default') + ', effort=' + (effort ?? 'default') + ']',
    ...type === 'disabled' ? {} : { thinking: 'Thinking it over at effort ' + (effort ?? 'default') + '. ' },
  }
}

async function messages(req, res, body) {
  const reply = withThinking(body, decide(body.messages ?? [], body.tools ?? [], body.model))
  const id = 'msg_mock_' + counter + '_' + ++responses
  const usage = { input_tokens: 10, output_tokens: 5 }
  const stop = reply.tool ? 'tool_use' : 'end_turn'
  if (!body.stream) {
    const content = reply.tool ? [{ type: 'tool_use', id: reply.tool.id, name: reply.tool.name ?? TOOL, input: reply.tool.input }]
      : [...reply.thinking ? [{ type: 'thinking', thinking: reply.thinking, signature: '' }] : [], { type: 'text', text: reply.text }]
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model: body.model, content, stop_reason: stop, stop_sequence: null, usage }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  const event = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  event('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } })
  let index = 0
  if (reply.thinking) {
    event('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } })
    for (const word of words(reply.thinking)) event('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: word } })
    event('content_block_stop', { index: index++ })
  }
  if (reply.tool) {
    event('content_block_start', { index, content_block: { type: 'tool_use', id: reply.tool.id, name: reply.tool.name ?? TOOL, input: {} } })
    event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.tool.input) } })
  } else {
    event('content_block_start', { index, content_block: { type: 'text', text: '' } })
    for (const word of words(reply.text)) {
      event('content_block_delta', { index, delta: { type: 'text_delta', text: word } })
      await pause(reply.slow)
    }
  }
  event('content_block_stop', { index })
  event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } })
  event('message_stop', {})
  res.end()
}

async function chat(req, res, body) {
  const reply = withThinking(body, decide(body.messages ?? [], body.tools ?? [], body.model))
  const id = 'chatcmpl_mock_' + counter + '_' + ++responses
  const finish = reply.tool ? 'tool_calls' : 'stop'
  const call = reply.tool && { id: reply.tool.id, type: 'function', function: { name: reply.tool.name ?? TOOL, arguments: JSON.stringify(reply.tool.input) } }
  const usage = { prompt_tokens: 10, completion_tokens: 5 }
  if (!body.stream) {
    const message = { role: 'assistant', content: reply.text ?? null, ...reply.thinking && { reasoning_content: reply.thinking }, ...call && { tool_calls: [call] } }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id, object: 'chat.completion', model: body.model, choices: [{ index: 0, message, finish_reason: finish }], usage }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
  if (call) chunk({ role: 'assistant', tool_calls: [{ index: 0, ...call }] })
  else {
    if (reply.thinking) for (const word of words(reply.thinking)) chunk({ reasoning_content: word })
    for (const word of words(reply.text)) { chunk({ content: word }); await pause(reply.slow) }
  }
  chunk({}, finish)
  res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, choices: [], usage }) + '\n\n')
  res.end('data: [DONE]\n\n')
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  // A leading /anthropic is dropped, so the same server can be added a second time as a provider whose URL hints the Messages API.
  const path = new URL(req.url ?? '/', 'http://mock').pathname.replace(/^\/anthropic(?=\/|$)/, '')
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch { body = undefined }
  console.log(req.method, path, body ? 'stream=' + Boolean(body.stream) + ' messages=' + (body.messages?.length ?? 0) : 'invalid JSON')
  res.on('close', () => { if (!res.writableEnded) console.log('client aborted', path) })
  if (process.env.MOCK_DUMP && body?.stream) writeFileSync(process.env.MOCK_DUMP, JSON.stringify(body, null, 2))
  const key = process.env.MOCK_KEY
  const presented = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || req.headers['x-api-key']
  if (key && presented !== key) {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Authentication Fails, Your api key: ****mock is invalid', type: 'mock_error', code: '401' } }))
    return
  }
  // The API root answers with and without /v1, so the Models page can detect either spelling.
  if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [
      { id: 'deepseek-v4-pro', object: 'model', context_window: 1048576, max_output_tokens: 65536, input_modalities: ['text'] },
      { id: 'deepseek-flash', object: 'model', context_window: 1048576, max_output_tokens: 65536, input_modalities: ['text', 'image'] },
      { id: 'mock-vision', object: 'model' },
      { id: 'mock-text', object: 'model' },
    ] }))
    return
  }
  const isMessages = path === '/v1/messages' || path === '/messages'
  const api = req.method === 'POST' && body && (isMessages || path === '/v1/chat/completions' || path === '/chat/completions')
  const reply = api && decide(body.messages ?? [], body.tools ?? [], body.model)
  if (reply?.hang) return
  if (reply?.status) {
    const message = reply.message ?? { 401: 'Authentication Fails, Your api key: ****mock is invalid', 429: 'Rate limit reached for requests', 500: 'Internal server error' }[reply.status]
    res.writeHead(reply.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message, type: 'mock_error', code: String(reply.status) } }))
    return
  }
  if (api && isMessages) return messages(req, res, body)
  if (api) return chat(req, res, body)
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: 'Not found' } }))
})

server.listen(Number(values.port), values.host, () => {
  const { port } = server.address()
  console.log('mock upstream listening on http://' + values.host + ':' + port)
})
