// @vitest-environment jsdom
/** Reasoning levels of hand-declared pi-ai models: echo, level rows, API values, refusals, and placement. */
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeepSeekModelDraft } from '../src/client/DeepSeekModelsEditor.tsx'
import { validateDeepSeekModels } from '../src/client/DeepSeekModelsEditor.tsx'
import { ModelListEditor } from '../src/client/ModelListEditor.tsx'
import { ModelReasoningEfforts, validateReasoningEfforts } from '../src/client/ModelReasoningEfforts.tsx'
import type { ModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: keyof typeof en): string => en[key]
const DEFAULTS = { off: null, low: 'low', medium: 'medium', high: 'high' }
/** The levels llm-pi-ai's schema lists today. */
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Render the controlled group over local state, reporting every write. */
function renderGroup(initial: DeepSeekModelDraft, options: { disabled?: boolean; levels?: readonly string[] } = {}) {
  const writes: DeepSeekModelDraft[] = []
  function Harness() {
    const [model, setModel] = useState(initial)
    return (
      <ModelReasoningEfforts
        model={model} levels={options.levels ?? LEVELS} position={1} disabled={options.disabled ?? false} t={t}
        onChange={(next) => { writes.push(next); setModel(next) }}
      />
    )
  }
  render(<Harness />)
  return { writes, efforts: () => writes.at(-1)?.['reasoningEfforts'] }
}

const toggle = () => screen.getByRole('switch', { name: `${en.modelReasoning} 1` })
const levels = () => screen.queryAllByRole('combobox')

describe('ModelReasoningEfforts', () => {
  it('preserves existing provider mappings across an accidental off/on cycle', () => {
    const model = { id: 'chat', reasoningEfforts: { low: 'low', high: 'high', max: 'ultra' }, contextWindow: 8192 }
    const { writes } = renderGroup(model)
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    expect(levels()).toEqual([])
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(toggle())
    expect(writes.at(-1)).toEqual({ ...model, reasoningEfforts: false })
    fireEvent.click(toggle())
    expect(writes.at(-1)).toEqual(model)
  })

  it('repairs invalid saved levels by toggling off and on', () => {
    const { efforts } = renderGroup({ id: 'bad', reasoningEfforts: { off: null } })
    fireEvent.click(toggle())
    fireEvent.click(toggle())
    expect(efforts()).toEqual(DEFAULTS)
  })

  it('disables the switch while saving', () => {
    const { writes } = renderGroup({ id: 'chat' }, { disabled: true })
    toggle().click()
    expect(writes).toEqual([])
  })
})

describe('reasoning-level validation', () => {
  it.each([
    [{}],
    [null],
    [{ off: null }],
    [{ off: 'none' }],
  ])('refuses %j, which offers nothing beyond off', (stored) => {
    expect(validateReasoningEfforts([{ id: 'ok' }, { id: 'chat', reasoningEfforts: stored }]))
      .toEqual({ index: 1, key: 'modelReasoningInvalid' })
  })

  it.each([
    [{ high: null }],
    [{ off: null, high: '' }],
    [{ off: '', high: 'high' }],
  ])('refuses %j, which holds a value the adapter rejects', (stored) => {
    expect(validateReasoningEfforts([{ id: 'chat', reasoningEfforts: stored }]))
      .toEqual({ index: 0, key: 'modelReasoningInvalid' })
  })

  it.each([[undefined], [false], [{ high: 'high' }], [{ off: null, max: 'ultra' }]])('accepts %j', (stored) => {
    expect(validateReasoningEfforts([{ id: 'chat', reasoningEfforts: stored }])).toBeUndefined()
  })

  it('accepts an inherited model list', () => {
    expect(validateReasoningEfforts(undefined)).toBeUndefined()
  })

  it('stays out of the shared model checker that DeepSeek and catalog rows use', () => {
    expect(validateDeepSeekModels([{ id: 'chat', reasoningEfforts: { off: null } }])).toBeUndefined()
  })
})

describe('reasoning levels in the model list', () => {
  const operations: ModelsOperations = {
    discoverModels: () => Promise.resolve({ kind: 'found', models: [] }),
    credentialAvailable: vi.fn(),
    storeCredential: vi.fn(),
    removeCredential: vi.fn(),
    writeSettings: vi.fn(),
  }

  /** Render the list over local state, reporting every write. */
  function renderList(initial: DeepSeekModelDraft[]) {
    const writes: DeepSeekModelDraft[][] = []
    function Harness() {
      const [models, setModels] = useState(initial)
      return (
        <ModelListEditor
          models={models} onChange={(next) => { writes.push(next); setModels(next) }} reasoningLevels={LEVELS}
          probe={{ settingsNs: 'llm-pi-ai' }} operations={operations} disabled={false} t={t} onBusyChange={() => {}}
        />
      )
    }
    render(<Harness />)
    return { writes }
  }

  it('offers thinking immediately on Add model without a manual level editor', () => {
    const { writes } = renderList([])
    fireEvent.click(screen.getByRole('button', { name: en.addModel }))
    fireEvent.change(screen.getByLabelText(`${en.modelId} 1`), { target: { value: 'my-reasoner' } })
    fireEvent.click(toggle())
    expect(writes.at(-1)).toEqual([{ id: 'my-reasoner', reasoningEfforts: DEFAULTS }])
    expect(levels()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
    expect(levels()).toEqual([])
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle())
    expect(writes.at(-1)).toEqual([{ id: 'my-reasoner', reasoningEfforts: false }])
  })

  it('writes only the surviving model\'s own levels after the row above it is deleted', () => {
    // Rows are keyed by position, so the survivor reuses the deleted model's editor instance.
    const { writes } = renderList([{ id: 'a' }, { id: 'b' }])
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 2` }))
    const first = within(screen.getByRole('group', { name: `${en.modelReasoning} 1` }))
    fireEvent.click(first.getByRole('switch'))
    fireEvent.click(first.getByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: `${en.removeModel} 1` }))
    expect(writes.at(-1)).toEqual([{ id: 'b' }])

    fireEvent.click(within(screen.getByRole('group', { name: `${en.modelReasoning} 1` })).getByRole('switch'))
    expect(writes.at(-1)).toEqual([{ id: 'b', reasoningEfforts: DEFAULTS }])
  })

  it.each([
    ['without a level list', undefined],
    ['with an empty level list', []],
  ])('shows no reasoning control %s, leaving catalog rows to the installed catalog', (_label, reasoningLevels) => {
    render(<ModelListEditor
      models={[{ id: 'gpt-5' }]} onChange={vi.fn()} catalogProvider="openai" reasoningLevels={reasoningLevels}
      probe={{ settingsNs: 'llm-pi-ai', provider: 'openai' }}
      operations={operations} disabled={false} t={t} onBusyChange={() => {}}
    />)
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
    expect(screen.getByRole('group', { name: `${en.modelInputTypes} 1` })).toBeTruthy()
    expect(screen.queryByRole('switch', { name: `${en.modelReasoning} 1` })).toBeNull()
  })
})
