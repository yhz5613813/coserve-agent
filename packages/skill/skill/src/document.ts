/**
 * `SKILL.md` document grammar shared by every reader of local skill files: YAML
 * frontmatter between `---` lines, required `name` and `description`, the
 * registry's skill-name rule, and the invocation fields.
 * @module @deepseek-ai/dsh-skill/document
 */

import { parse as parseYaml } from 'yaml'
import type { SkillInvocationPolicy } from './index.ts'
import { isSkillName } from './name.ts'

/** Frontmatter fields and body of a valid skill document. */
export interface SkillDocument {
  /** Kebab-case skill name from the frontmatter. */
  readonly name: string
  /** Non-empty description from the frontmatter. */
  readonly description: string
  /** Optional non-empty `whenToUse` frontmatter string. */
  readonly whenToUse?: string
  /** Invocation controls from `disable-model-invocation` and `user-invocable`. */
  readonly invocation: SkillInvocationPolicy
  /** The frontmatter `metadata` object, when it is one. */
  readonly metadata?: Record<string, unknown>
  /** Text after the closing frontmatter line, untrimmed. */
  readonly body: string
}

/**
 * Why a document defines no skill:
 * - `invalid-yaml`: the frontmatter block is not parseable YAML.
 * - `missing-frontmatter`: no `---` block opens the file, it never closes, or its YAML is not a mapping.
 * - `missing-fields`: `name` or `description` is absent, empty, or not a string.
 * - `invalid-name`: `name` violates the registry's kebab-case rule.
 * - `invalid-invocation`: an invocation field is legacy or not a boolean.
 */
export type SkillDocumentProblem = 'invalid-yaml' | 'missing-frontmatter' | 'missing-fields' | 'invalid-name' | 'invalid-invocation'

/** Result of {@link parseSkillDocument}; `message` is an English diagnostic naming the exact reason. */
export type SkillDocumentParse =
  | { readonly ok: true; readonly skill: SkillDocument }
  | { readonly ok: false; readonly problem: SkillDocumentProblem; readonly message: string }

/**
 * Parse one `SKILL.md` (or flat skill Markdown) document.
 * @param raw - the complete file text.
 * @returns the skill's frontmatter fields and body, or the first problem that disqualifies it.
 */
export function parseSkillDocument(raw: string): SkillDocumentParse {
  let parsed
  try {
    parsed = parseFrontmatter(raw)
  } catch (error) {
    return { ok: false, problem: 'invalid-yaml', message: `invalid YAML frontmatter: ${String(error)}` }
  }
  if (!parsed) return { ok: false, problem: 'missing-frontmatter', message: 'missing YAML frontmatter' }
  const name = stringField(parsed.data, 'name')
  const description = stringField(parsed.data, 'description')
  if (name === undefined || description === undefined) {
    return { ok: false, problem: 'missing-fields', message: 'frontmatter requires name and description' }
  }
  if (!isSkillName(name)) return { ok: false, problem: 'invalid-name', message: `invalid skill name "${name}"` }
  let invocation
  try {
    invocation = parseInvocationPolicy(parsed.data)
  } catch (error) {
    return { ok: false, problem: 'invalid-invocation', message: `invalid invocation frontmatter: ${String(error)}` }
  }
  const whenToUse = stringField(parsed.data, 'whenToUse')
  const metadata = parsed.data.metadata
  return {
    ok: true,
    skill: {
      name,
      description,
      ...whenToUse !== undefined ? { whenToUse } : {},
      invocation,
      ...typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
        ? { metadata: metadata as Record<string, unknown> } : {},
      body: parsed.body,
    },
  }
}

function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return undefined
  const firstLine = raw.slice(0, firstLineEnd).replace(/\r$/, '')
  if (firstLine !== '---') return undefined
  const start = firstLineEnd + 1
  const closing = findClosingFrontmatter(raw, start)
  if (closing === undefined) return undefined
  const yaml = raw.slice(start, closing.start)
  const parsed: unknown = parseYaml(yaml)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return { data: parsed as Record<string, unknown>, body: raw.slice(closing.bodyStart) }
}

function findClosingFrontmatter(raw: string, start: number): { start: number; bodyStart: number } | undefined {
  let lineStart = start
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    const line = raw.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---') {
      return { start: lineStart, bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1 }
    }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
}

function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseInvocationPolicy(data: Record<string, unknown>): SkillInvocationPolicy {
  rejectLegacyInvocationKey(data, 'disableModelInvocation', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'modelInvocable', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'userInvocable', 'user-invocable')
  const disableModelInvocation = frontmatterBoolean(data, 'disable-model-invocation')
  const userInvocable = frontmatterBoolean(data, 'user-invocable')
  return {
    modelInvocable: disableModelInvocation !== true,
    userInvocable: userInvocable !== false,
  }
}

function rejectLegacyInvocationKey(data: Record<string, unknown>, legacy: string, canonical: string): void {
  if (Object.hasOwn(data, legacy)) {
    throw new Error(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`)
  }
}

function frontmatterBoolean(data: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.hasOwn(data, key)) return undefined
  const value = data[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return true
      case 'false':
      case 'no':
      case 'off':
        return false
    }
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`)
}
