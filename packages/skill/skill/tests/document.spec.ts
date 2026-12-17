import { describe, expect, it } from 'vitest'
import { parseSkillDocument } from '@deepseek-ai/dsh-skill'

describe('parseSkillDocument', () => {
  it('returns the frontmatter fields, invocation policy, metadata, and untrimmed body', () => {
    expect(parseSkillDocument('---\r\nname: pdf\r\ndescription: Read PDFs.\r\nwhenToUse: on PDFs\r\nuser-invocable: "no"\r\nmetadata: { a: 1 }\r\n---\r\n\r\nBody\r\n')).toEqual({
      ok: true,
      skill: {
        name: 'pdf', description: 'Read PDFs.', whenToUse: 'on PDFs', invocation: { modelInvocable: true, userInvocable: false },
        metadata: { a: 1 }, body: '\r\nBody\r\n',
      },
    })
  })

  it.each([
    ['No frontmatter', 'missing-frontmatter', 'missing YAML frontmatter'],
    ['---\nname: x\n', 'missing-frontmatter', 'missing YAML frontmatter'],
    ['---\n- a list\n---\n', 'missing-frontmatter', 'missing YAML frontmatter'],
    ['---\nname: x\ndescription: [unclosed\n---\n', 'invalid-yaml', 'invalid YAML frontmatter: '],
    ['---\nname: x\n---\n', 'missing-fields', 'frontmatter requires name and description'],
    ['---\nname: X Y\ndescription: d\n---\n', 'invalid-name', 'invalid skill name "X Y"'],
    ['---\nname: x\ndescription: d\nuserInvocable: true\n---\n', 'invalid-invocation', 'invalid invocation frontmatter: Error: frontmatter field "userInvocable" is unsupported; use "user-invocable"'],
    ['---\nname: x\ndescription: d\ndisable-model-invocation: maybe\n---\n', 'invalid-invocation', 'invalid invocation frontmatter: TypeError: frontmatter field "disable-model-invocation" must be a boolean'],
  ])('reports %j as %s', (raw, problem, message) => {
    const parsed = parseSkillDocument(raw)
    expect(parsed).toMatchObject({ ok: false, problem })
    expect(parsed.ok ? '' : parsed.message.slice(0, message.length)).toBe(message)
  })
})
