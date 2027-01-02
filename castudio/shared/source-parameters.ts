import { pythonLanguage } from '@codemirror/lang-python';
import { tr } from './i18n.js';
/** A numeric literal declared in a `# ---- params ----` cell, or on a line carrying a `# ui:` comment. */
export type SourceParameter = {
  name: string; label: string; value: number; unit?: string;
  /** Zero-based line of the assignment and the column range of its literal. */
  line: number; start: number; end: number;
  min?: number; max?: number; step?: number;
  /** The literal is written without a decimal point, as counts are. */
  integer: boolean;
};
/** `min` and `max` are the range the source declares for the value. */
export type ParameterEdit = { name: string; label: string; from?: number; to: number; unit?: string; min?: number; max?: number; step?: number };

// Python normalizes identifiers in its AST. Keep offsets in the original UTF-16 text.
const target = /^\s*([_\p{XID_Start}][\p{XID_Continue}]*)\s*=(?!=)\s*/u;
export function assignmentName(line: string) {
  const raw = target.exec(line)?.[1];
  if (!raw || /[\u200c\u200d]/u.test(raw)) return;
  return raw.normalize('NFKC');
}
const assignment = /^((?:cad\.var\(\s*(?:"[^"]*"|'[^']*')\s*,\s*)?)(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(.*)$/;
const option = (text: string, key: string) => new RegExp(`\\b${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([-+.\\deE]+))`).exec(text)?.slice(1).find(v => v !== undefined);
const numeric = (text: string | undefined) => text === undefined || !text.trim() || !Number.isFinite(Number(text)) ? undefined : Number(text);
const units: Record<string, string> = { mm: 'mm', 毫米: 'mm', cm: 'cm', m: 'm', '°': '°', deg: '°', 度: '°', n: 'N', kn: 'kN', mpa: 'MPa', kg: 'kg' };
/** The first clause of a plain comment as the label, with a leading unit such as `mm, X 向长度，未提供调整范围` split off. */
function noteLabel(note: string) {
  const parts = note.split(/[，,；;。（(]/).map(part => part.trim()).filter(Boolean);
  const first = parts[0]?.toLowerCase();
  const unit = first && Object.hasOwn(units,first) ? units[first] : undefined;
  // A bare unit is not a caption. Keep the existing conversion contract:
  // only an explicit declaration or a unit followed by a label sets the scale.
  return { label: parts[unit ? 1 : 0], unit: parts.length > 1 ? unit : undefined };
}

/** Classify physical lines in their Python context, including computed assignments used by history. */
export function* sourceDeclarationLines(text: string) {
  const tree = pythonLanguage.parser.parse(text);
  let offset = 0, separated = false, lastWasControl = false;
  for (const [line, raw] of text.split('\n').entries()) {
    const content = raw.replace(/\r$/, '');
    const start = offset;
    offset += raw.length + 1;
    let standaloneComment = false, definition = false, formulaBlock = false;
    let name: string | undefined, commentAt = content.length;
    if (/^\s*#/.test(content)) {
      const node = tree.resolveInner(start + content.indexOf('#'), 1);
      standaloneComment = node.name === 'Comment' && (node.parent?.name === 'Script' || node.parent?.name === 'Body');
    } else if (/^(@|def |class )/.test(content)) {
      const node = tree.resolveInner(start, 1);
      definition = node.name === 'At' || node.name === 'def' || node.name === 'class';
    } else {
      const identifier = assignmentName(content);
      if (identifier) {
        const pos = start + content.search(/\S/);
        const node = tree.resolveInner(pos, 1);
        if (node.name === 'VariableName' && node.parent?.name === 'AssignStatement' && node.parent.from === pos) {
          name = identifier;
          // A separated formula block after explicit controls can contain internal constants.
          formulaBlock = lastWasControl && separated && node.parent.lastChild?.name === 'BinaryExpression';
          if (content.includes('#')) {
            const last = tree.resolveInner(start + content.length, -1);
            if (last.name === 'Comment') commentAt = last.from - start;
          }
        }
      }
    }
    const marker = name && commentAt < content.length ? /#\s*ui:\s*(.+)$/.exec(content.slice(commentAt)) : undefined;
    if (content.trim() && !standaloneComment) lastWasControl = !!marker;
    if (!standaloneComment || /^\s*# ---- /.test(content)) separated = !content.trim();
    yield { line, content, standaloneComment, definition, formulaBlock, name, commentAt, ui: marker?.[1], noteEnd: marker ? commentAt + marker.index : content.length };
  }
}

/** Reads editable parameters without running the source; computed values and strings are left out. */
export function sourceParameters(text: string): SourceParameter[] {
  const found: SourceParameter[] = [];
  if (!/# ---- params\b|#\s*ui:/.test(text)) return found;
  let inParams = false;
  for (const { line, content, standaloneComment, definition, formulaBlock, name, commentAt, ui, noteEnd } of sourceDeclarationLines(text)) {
    if (standaloneComment) {
      const marker = /^\s*# ---- (params|feature)\b/.exec(content);
      if (marker) inParams = marker[1] === 'params';
    }
    if (definition || formulaBlock) inParams = false;
    if (!name || (!inParams && !ui)) continue;
    const prefix = target.exec(content)![0].length;
    const match = assignment.exec(content.slice(prefix, commentAt));
    if (!match) continue;
    const [, head, literal, rest] = match;
    if (head ? !/^\s*(?:,.*)?\)\s*$/.test(rest) : rest.trim()) continue;
    const start = prefix + head.length;
    const range = ui ? /^(?:slider|number)\(\s*([-+.\deE]+)\s*,\s*([-+.\deE]+)/.exec(ui) : null;
    const note = noteLabel(content.slice(commentAt + 1, noteEnd).split('#')[0]);
    found.push({
      name, label: (ui && option(ui, 'label')) || note.label || name, value: Number(literal), unit: (ui && option(ui, 'unit')) || option(rest, 'unit') || note.unit,
      line, start, end: start + literal.length,
      min: numeric(range?.[1] ?? (ui && option(ui, 'min'))), max: numeric(range?.[2] ?? (ui && option(ui, 'max'))), step: numeric(ui && option(ui, 'step')),
      integer: !/[.eE]/.test(literal),
    });
  }
  return found;
}

/** Replaces literals in place; every other character, including line endings, stays as it was. Integers stay integers and decimals stay decimals. */
export function withSourceValues(text: string, values: Record<string, number>): string {
  const lines = text.split('\n');
  const seen = new Set<string>();
  for (const p of sourceParameters(text)) {
    if (!Object.hasOwn(values, p.name)) continue;
    if (seen.has(p.name)) throw new Error(tr('参数名称重复', 'Duplicate parameter name'));
    seen.add(p.name);
    const next = values[p.name];
    if (next === undefined || next === p.value) continue;
    if (!Number.isFinite(next)) throw new Error(tr(`${p.label}：请输入数值`, `${p.label}: enter a number`));
    if (p.integer && (!Number.isSafeInteger(p.value) || !Number.isSafeInteger(next)))
      throw new Error(tr('整数参数必须是安全整数', 'Integer parameters require safe integers'));
    if ((p.min !== undefined && next < p.min) || (p.max !== undefined && next > p.max))
      throw new Error(tr('目标值超出参数范围', 'Target value is outside the parameter range'));
    const literal = lines[p.line].slice(p.start, p.end), written = String(next);
    lines[p.line] = lines[p.line].slice(0, p.start) + (/[.eE]/.test(literal) && Number.isInteger(next) && !written.includes('e') ? `${written}.0` : written) + lines[p.line].slice(p.end);
  }
  return lines.join('\n');
}

/** What a candidate source changes among the declared parameters. */
export function parameterEdits(before: string, after: string): ParameterEdit[] {
  const old = new Map(sourceParameters(before).map(p => [p.name, p.value]));
  return sourceParameters(after).filter(p => old.get(p.name) !== p.value)
    .map(p => ({ name: p.name, label: p.label, to: p.value, ...(old.has(p.name) && { from: old.get(p.name) }), ...(p.unit && { unit: p.unit }), ...(p.min !== undefined && { min: p.min }), ...(p.max !== undefined && { max: p.max }), ...(p.step !== undefined && { step: p.step }) }));
}

type RuleParameter = Pick<SourceParameter, 'name' | 'label' | 'value' | 'unit'>;

/** A source parameter comparison, never a measurement of the built part. */
export function parameterRule(text: string, parameters: RuleParameter[]) {
  const match = /^(.*?)(不小于|不低于|至少为?|大于等于|>=|≥|不大于|不超过|至多为?|小于等于|<=|≤)\s*(\d+(?:\.\d+)?)\s*(.*)$/.exec(text.trim());
  if (!match || !match[1].trim()) return null;
  const [, subject, word, number, rest] = match, sign = /不小于|不低于|至少|大于|>|≥/.test(word) ? '≥' : '≤';
  const factor = /^(?:倍|[*×])\s*(.+)$/.exec(rest);
  const unique = (name: string) => {
    const matches = parameters.filter(p => p.label === name || p.name === name);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const base = factor && unique(factor[1].trim());
  if (factor ? !base : !/^(mm|°|度|毫米)$/.test(rest)) return null;
  const threshold = Number(number) * (base ? base.value : 1);
  if (!Number.isFinite(threshold)) return null;
  const limit = base ? `${sign} ${Number(threshold.toPrecision(6))}${base.unit ? ` ${base.unit}` : ''}（${number} × ${base.value}）` : `${sign} ${number} ${rest}`;
  const param = unique(subject.trim());
  const unit = (s?: string) => s === '毫米' ? 'mm' : s === '度' ? '°' : s;
  const expected = unit(base ? base.unit : rest);
  if (!expected || !param || unit(param.unit) !== expected || !Number.isFinite(param.value)) return { subject: subject.trim(), limit };
  const delta = param.value - threshold;
  const satisfied = sign === '≥' ? delta >= -1e-9 : delta <= 1e-9;
  return { subject: subject.trim(), limit, actual: `${param.value} ${expected}`, satisfied };
}
