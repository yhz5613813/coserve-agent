import { expect, it } from 'vitest'
import { localizeConstraintMarkers } from '../src/client/chat/constraint-markers.ts'
import { en, zh } from '../src/client/locale.ts'
import type { ChatViewSlotProps } from '../src/client/contract/slots.ts'

const seat = (dictionary: Record<string, string>) => ((key: string, params: Record<string, string> = {}) =>
  dictionary[key]!.replace(/\{(\w+)\}/g, (_, name: string) => params[name]!)) as ChatViewSlotProps['t']

const text = '### 待确认约束\n- Center hole · diameter 76 mm ±0.1 mm\n- 【参考】Mounting holes · through【附图1 左上起 X10.0% Y15.0% W70.0% H50.0%】'

it('shows the constraint markers in English and leaves Chinese text unchanged', () => {
  expect(localizeConstraintMarkers(text, seat(en))).toBe('### Constraints to confirm\n- Center hole · diameter 76 mm ±0.1 mm\n'
    + '- [Reference] Mounting holes · through [Attachment 1, from top left X10.0% Y15.0% W70.0% H50.0%]')
  expect(localizeConstraintMarkers('### 待确认约束\n无新增约束', seat(en))).toBe('### Constraints to confirm\nNo new constraints')
  for (const sample of [text, '### 待确认约束\n- 无新增约束', '• 【参考】开口朝外【附图2 左上起 X40.0% Y50.0%】'])
    expect(localizeConstraintMarkers(sample, seat(zh))).toBe(sample)
})
