import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { adoptEngineProviders } from '../src/engine-providers.ts'

describe('adoptEngineProviders', () => {
  let dir: string | undefined
  afterEach(() => { if (dir !== undefined) rmSync(dir, { recursive: true, force: true }) })

  it('copies each earlier provider without a route once, keeping its id and key reference', async () => {
    dir = mkdtempSync(join(tmpdir(), 'adopt-'))
    const marker = join(dir, 'marker')
    const writes: unknown[] = []
    const settings = { mutate: async (ns: string, ops: readonly unknown[]) => { writes.push([ns, ops]) } }
    const patches = [
      { id: 'agent-claude-sdk', config: { providers: {
        aliyun: { name: 'Aliyun', baseURL: 'https://x.maas.aliyun.com/compatible-mode/v1', format: 'openai-chat-completions', credentialEnv: 'CADFLOW_MODEL_KEY_ALIYUN',
          models: [{ id: 'qwen-vl', contextWindow: 128000, maxOutputTokens: 8192, input: ['text', 'image'] }] },
        claude: { name: 'Gateway', baseURL: 'https://gw.example/v1', format: 'anthropic-messages', models: [{ id: 'm', contextWindow: 128000, input: ['text'] }] },
        kept: { name: 'Kept', baseURL: 'https://k.example', format: 'openai-chat-completions', models: [{ id: 'k', contextWindow: 1, input: ['text'] }] },
      } } },
      { id: 'llm-pi-ai', config: { providers: { kept: {} } } },
    ]
    expect(await adoptEngineProviders(patches, settings, marker)).toEqual(['aliyun', 'claude'])
    expect(writes).toEqual([
      ['llm-pi-ai', [{ op: 'set', path: ['providers', 'aliyun'], value: {
        displayName: 'Aliyun', apiKeyEnv: 'CADFLOW_MODEL_KEY_ALIYUN', api: 'openai-completions', baseURL: 'https://x.maas.aliyun.com/compatible-mode/v1',
        models: [{ id: 'qwen-vl', maxTokens: 8192, input: ['text', 'image'] }],
      } }]],
      ['llm-pi-ai', [{ op: 'set', path: ['providers', 'claude'], value: {
        displayName: 'Gateway', api: 'anthropic-messages', baseURL: 'https://gw.example', models: [{ id: 'm', input: ['text'] }],
      } }]],
    ])
    expect(existsSync(marker)).toBe(true)
    expect(await adoptEngineProviders(patches, settings, marker)).toEqual([])
    expect(writes).toHaveLength(2)
  })
})
