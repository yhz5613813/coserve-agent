/** Compare recorded photo readings and named edit targets with measured solids. Names are authored labels, never verified roles. */

export type Solid = { min: number[]; max: number[]; dir: number[] | null };
const sides = ['+x', '-x', '+y', '-y', '+z', '-z'] as const;
const axes = ['x', 'y', 'z', 'xy', 'xz', 'yz'] as const;
type Side = typeof sides[number];

export type Reading = {
  kind: 'count' | 'flush' | 'beyond'; part: string; count?: number; other?: string;
  toward?: Side; side?: Side; along?: typeof axes[number]; size?: number[]; facing?: string; at?: string;
};
export type TargetQuery = { part: string; view?: keyof typeof screens; facing?: string; at?: string; near?: string; all?: boolean };

// Screen right and up of each standard view, matching candidate_views.
const screens = {
  front: ['+x', '+z'], back: ['-x', '+z'], right: ['+y', '+z'], left: ['-y', '+z'], top: ['+x', '+y'], bottom: ['+x', '-y'],
} as const;
const corner = /^(?:(?:top|bottom)(?:-(?:left|right))?|left|right)$/;
const label = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 80;
const oneOf = (list: readonly string[], value: unknown) => value === undefined || (typeof value === 'string' && list.includes(value));

export function validReadings(value: unknown): value is Reading[] {
  return Array.isArray(value) && value.length <= 12 && value.every(r => r && typeof r === 'object'
    && Object.keys(r).every(k => ['kind', 'part', 'count', 'other', 'toward', 'side', 'along', 'size', 'facing', 'at'].includes(k))
    && (r.facing === undefined && r.at === undefined || r.kind === 'count' && label(r.facing) && typeof r.at === 'string' && corner.test(r.at))
    && label(r.part) && oneOf(sides, r.side) && oneOf(axes, r.along) && oneOf(sides, r.toward)
    && (r.size === undefined || (Array.isArray(r.size) && r.size.length === 3 && r.size.every((v: unknown) => typeof v === 'number' && v > 0)))
    && (r.kind === 'count' ? Number.isSafeInteger(r.count) && r.count >= 0 && r.count <= 1000
      : (r.kind === 'flush' || r.kind === 'beyond') && label(r.other) && r.toward !== undefined));
}

export function validTarget(value: unknown): value is TargetQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { part, view, facing, at, near, all } = value as Record<string, unknown>;
  return Object.keys(value).every(k => ['part', 'view', 'facing', 'at', 'near', 'all'].includes(k)) && label(part) && [undefined, true, false].includes(all as boolean)
    && (near === undefined || label(near)) && (facing === undefined || label(facing)) && oneOf(Object.keys(screens), view)
    && (at === undefined || ((view ?? facing) !== undefined && typeof at === 'string' && corner.test(at)));
}

const instanceMark = /^(?:[+-]|\d+|(?:[lrfbtud]|left|right|front|rear|back|top|bottom|upper|lower)\d*|[+-]?[xyz]\d*)$/;

/** The shared name of a set. Instance numbers and side marks at the end go, size codes such as M8 stay. */
function plain(name: string) {
  const words = name.normalize('NFKC').toLowerCase().split(/[\s_\-·:#@.,()]+/).filter(Boolean);
  while (words.length > 1 && (instanceMark.test(words.at(-1)!) || /^[左右前后上下内外中甲乙丙丁一二三四五六]{1,2}\d*$/.test(words.at(-1)!))) words.pop();
  return words.join('').replace(/(?<=[^\x00-\x7f]|[a-z]{4})\d+$/, '').replace(/(?<=..)[左右前后上下内外甲乙丙丁一二三四五六]{1,2}$/, '');
}

/** Component names with instance counts, so a record can use the names the model has. */
export function nameSets(names: string[]) {
  const sets = new Map<string, { label: string; count: number }>();
  for (const name of names) {
    const set = sets.get(plain(name)) ?? { label: name.replace(/[\s_@-]*\d+$/, '').replace(/[\s_-]+(?:left|right|front|rear|back|top|bottom|upper|lower|[lrfb]|[左右前后上下内外]{1,2})$/i, '').slice(0, 40), count: 0 };
    set.count++;
    sets.set(plain(name), set);
  }
  return [...sets.values()].slice(0, 30).map(({ label, count }) => count > 1 ? `${label} ×${count}` : label);
}

/**
 * Exact labels win, so "post" does not absorb "post bolt" when both exist. Then labels ending in the name count,
 * because the last word says what a component is. A name found only inside other labels is too loose for a count.
 */
function named(names: string[] | undefined, part: string, loose = true) {
  if (!names) return [];
  // A numbered label names one instance. Without its number it names the whole set.
  const tight = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[\s_]+/g, '').replace(/(?<!\d)0+(?=\d)/g, '');
  const own = /\d$/.test(part.trim()) ? names.flatMap((name, i) => tight(name) === tight(part) ? [i] : []) : [];
  if (own.length) return own;
  const key = plain(part), labels = names.map(plain);
  for (const fits of [(name: string) => name === key, (name: string) => name.endsWith(key), (name: string) => loose && name.includes(key)]) {
    const found = labels.flatMap((name, i) => fits(name) ? [i] : []);
    if (found.length) return found;
  }
  return [];
}

/** Whether the characters of a short name appear in order in a longer one. Latin words must be its ending. */
function within(short: string, long: string) {
  if (!/[^\x00-\x7f]/.test(short)) return short.length > 2 && long.endsWith(short);
  let at = 0;
  for (const c of long) if (c === short[at]) at++;
  return short.length > 1 && at === short.length && short.at(-1) === long.at(-1);
}

/**
 * The one set whose name differs from the recorded name only by added words, such as 竖撑 for 侧面竖撑.
 * Two equally close sets leave the record unresolved.
 */
function closest(names: string[], part: string): { list: number[]; label?: string } | undefined {
  const key = plain(part), sets = new Map<string, number[]>();
  for (const [i, name] of names.entries()) {
    // 左前侧支架 and 右后侧支架 are one set, unless the record itself says which one.
    const own = plain(name), set = /[左右近远]/.test(key) ? own : own.replace(/[左右近远][前后]?/g, '');
    if (within(set, key) || within(key, set)) sets.set(set, [...sets.get(set) ?? [], i]);
  }
  const shared = (set: string) => Math.min(set.length, key.length) * 100 - Math.abs(set.length - key.length);
  const [best, next] = [...sets].sort((a, b) => shared(b[0]) - shared(a[0]));
  return best && (!next || shared(best[0]) > shared(next[0])) ? { list: best[1], ...(best[0] !== key && { label: best[0] }) } : undefined;
}

/** A surface of a part, such as 大梁顶面, belongs to that part. */
const surface = /(?<=..)(?:[顶底侧端上下外内](?:部|面|端|表面)|[上下外内]沿)$/;

/** Components a record means: its own name first, then the closest one, which the verdict then states. */
function resolve(names: string[] | undefined, part: string, count: boolean): { list: number[]; label?: string } {
  if (!names) return { list: [] };
  for (const name of count ? [part] : [part, part.trim().replace(surface, '')]) {
    // A partial label can belong to another component, so it never decides a count.
    const list = named(names, name, !count);
    if (list.length) return { list };
    const near = closest(names, name);
    if (near) return near;
  }
  return { list: [] };
}

const center = (b: Solid, k: number) => (b.min[k] + b.max[k]) / 2;
const signed = (side: Side) => ({ k: 'xyz'.indexOf(side[1]), sign: side[0] === '+' ? 1 : -1 });
const ids = (list: number[]) => list.map(i => i + 1);

function extent(solids: Solid[]) {
  return [0, 1, 2].map(k => [Math.min(...solids.map(b => b.min[k])), Math.max(...solids.map(b => b.max[k]))]);
}

function onSide(solids: Solid[], list: number[], side?: Side) {
  if (!side) return list;
  const { k, sign } = signed(side), [lo, hi] = extent(solids)[k];
  return list.filter(i => sign * (center(solids[i], k) - (lo + hi) / 2) > (hi - lo) * 0.02);
}

const near = (a: Solid, b: Solid) => [0, 1, 2].every(k => a.min[k] <= b.max[k] + 0.25 && b.min[k] <= a.max[k] + 0.25);

/** One instance may be authored as several concentric or touching solids with the same label. */
function clusters(solids: Solid[], list: number[]) {
  const groups: number[][] = [];
  for (const i of list) {
    const touching = groups.filter(group => group.some(j => near(solids[i], solids[j])));
    for (const group of touching) groups.splice(groups.indexOf(group), 1);
    groups.push([...touching.flat(), i]);
  }
  return groups;
}

/** One letter is a straight axis, two letters a slant within that plane. */
function runs(solid: Solid, along: Reading['along']) {
  return !along || !!solid.dir && [0, 1, 2].every(k => along.includes('xyz'[k]) === Math.abs(solid.dir![k]) > 0.01);
}

const sizes = (b: Solid) => b.min.map((v, k) => b.max[k] - v).sort((x, y) => x - y);

/** Slender solids spanning a visible share of the model. This leaves out bolts, washers and weld marks. */
function members(solids: Solid[], along: Reading['along']) {
  const whole = Math.max(...extent(solids).map(([lo, hi]) => hi - lo));
  return solids.flatMap((b, i) => {
    const [thin, , long] = sizes(b);
    return runs(b, along) && long >= whole * 0.05 && long >= thin * 2.5 ? [i] : [];
  });
}

function families(solids: Solid[], list: number[]) {
  const groups = new Map<string, number[]>();
  for (const i of list) {
    const key = sizes(solids[i]).map(Math.round).join('×');
    groups.set(key, [...groups.get(key) ?? [], i]);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}

export type Verdict = {
  status: 'match' | 'differs' | 'unchecked'; by?: 'name' | 'size' | 'direction'; actual?: number | number[]; ids?: number[]; deltaMm?: number;
  /** The differently named component set that was compared. */
  label?: string;
  /** The recorded number sits at the opposite left or right position. */
  mirrored?: boolean;
  note?: string;
};

/** Ways to count one set: labels, solids, or touching groups when a component is authored as several solids. */
const tally = (solids: Solid[], names: string[], list: number[]) =>
  [new Set(list.map(i => names[i])).size, list.length, clusters(solids, list).length];

/** Judge a count on components found by name. The set is fixed before its size is compared with the record. */
function countNamed(solids: Solid[], names: string[], all: number[], reading: Reading): Verdict {
  const count = reading.count!;
  const size = (list: number[]) => {
    const counts = tally(solids, names, list);
    return counts.includes(count) ? count : counts[0] > 1 ? counts[0] : counts[1];
  };
  if (reading.at) {
    const marks = resolve(names, reading.facing!, false).list;
    if (!marks.length) return { status: 'unchecked', note: 'no component is named ' + reading.facing };
    const view = viewOf(solids, marks);
    if (!view) return { status: 'unchecked', note: reading.facing + ' does not sit toward one side' };
    // A photo from above or below can be turned any way, so its left and right say nothing about the model.
    if (view === 'top' || view === 'bottom') return { status: 'unchecked', note: `left and right are not fixed in a ${view} view` };
    // Instances well behind others of the same name may be hidden in the photo, so they can count or not.
    const { k, sign } = signed(({ front: '-y', back: '+y', left: '-x', right: '+x' } as const)[view]), [lo, hi] = extent(solids)[k];
    const depth = (i: number) => sign * center(solids[i], k), nearest = Math.max(...all.map(depth));
    const seen = (list: number[]) => {
      const low = size(list.filter(i => nearest - depth(i) < (hi - lo) * 0.25)), high = size(list);
      return low <= count && count <= high ? count : count < low ? low : high;
    };
    const here = placed(solids, all, all, view, reading.at), actual = seen(here);
    if (actual === count) return { status: 'match', by: 'name', actual, ids: ids(here).slice(0, 12) };
    const swapped = reading.at.replace(/left|right/, word => word === 'left' ? 'right' : 'left');
    const mirrored = swapped !== reading.at && seen(placed(solids, all, all, view, swapped)) === count;
    return { status: 'differs', by: 'name', actual, ids: ids(here.length ? here : all).slice(0, 12), ...(mirrored && { mirrored }) };
  }
  const part = onSide(solids, all, reading.side), actual = size(part);
  if (actual === count) return { status: 'match', by: 'name', actual, ids: ids(part).slice(0, 12) };
  // One word can cover long and short members, and a photo can show one of two equal sides. The record has to say which.
  const halves = !reading.side && sides.filter(side => size(onSide(solids, part, side)) === count);
  if (halves && actual === 2 * count && axes.slice(0, 3).some(k => halves.filter(side => side[1] === k).length === 2))
    return { status: 'unchecked', note: `${actual} in total, ${count} on each side. Record side to compare` };
  const sets = nameSets(part.map(i => names[i]));
  if (sets.length > 1 && [...new Set(part.map(i => plain(names[i])))].some(own => size(part.filter(i => plain(names[i]) === own)) === count))
    return { status: 'unchecked', note: 'this name covers ' + sets.slice(0, 6).join(', ') };
  return { status: 'differs', by: 'name', actual, ids: ids(part).slice(0, 12) };
}

/** A failed lookup is "unchecked", never a mismatch: fused parts and missing labels say nothing about the drawing. */
export function checkReading(solids: Solid[], names: string[] | undefined, reading: Reading): Verdict {
  const { list, label } = resolve(names, reading.part, reading.kind === 'count');
  // A wrong direction in the record must not hide a component found by name.
  const along = list.filter(i => runs(solids[i], reading.along)), matches = along.length ? along : list;
  const absent = names ? 'no component has this name' : 'components are unnamed';
  if (reading.kind === 'count') {
    if (names) return matches.length ? { ...countNamed(solids, names, matches, reading), ...(label && { label }) } : { status: 'unchecked', note: absent };
    if (reading.at) return { status: 'unchecked', note: absent };
    if (reading.size) {
      const wanted = [...reading.size].sort((x, y) => x - y);
      const same = solids.flatMap((b, i) => runs(b, reading.along) && sizes(b).every((v, k) => Math.abs(v - wanted[k]) <= Math.max(1, wanted[k] * 0.03)) ? [i] : []);
      const here = onSide(solids, same, reading.side);
      if (same.length) return { status: here.length === reading.count ? 'match' : 'differs', by: 'size', actual: here.length, ids: ids(here).slice(0, 12) };
    }
    if (!reading.along) return { status: 'unchecked', note: absent };
    const found = families(solids, onSide(solids, members(solids, reading.along), reading.side));
    if (!found.length) return { status: 'unchecked', note: absent + ', none in this direction' };
    // Direction alone can rule a count out. An equal number may be another part, so it never confirms one.
    const note = found.slice(0, 5).map(([size, list]) => list.length + ' of ' + size).join(', ');
    const total = found.reduce((sum, [, list]) => sum + list.length, 0);
    return total === reading.count || found.some(([, list]) => list.length === reading.count)
      ? { status: 'unchecked', note: `${absent}, this direction has ${note}` }
      : { status: 'differs', by: 'direction', actual: found.slice(0, 5).map(([, list]) => list.length), ids: ids(found[0][1]).slice(0, 12), note };
  }
  const others = resolve(names, reading.other!, false).list, outward = reading.toward!;
  // Mirrored members on both sides each have their own outside. Without a stated side, the direction picks the side it points to.
  const opposite = (outward[0] === '+' ? '-' : '+') + outward[1] as Side;
  const paired = outward[1] !== 'z' && [outward, opposite].every(side => onSide(solids, matches, side).length > 0);
  const side = reading.side ?? (paired ? outward : undefined);
  const part = onSide(solids, matches, side), beside = onSide(solids, others, side), other = beside.length ? beside : others;
  if (!part.length || !other.length) return { status: 'unchecked', note: absent };
  const { k, sign } = signed(outward);
  const far = (b: Solid) => sign > 0 ? b.max[k] : -b.min[k];
  const start = (b: Solid) => sign > 0 ? b.min[k] : -b.max[k];
  const limit = Math.max(...other.map(i => far(solids[i])));
  // Report the worst member: one long post must not hide a short one.
  const deltas = part.map(i => ({ i, delta: (reading.kind === 'flush' ? far(solids[i]) : start(solids[i])) - limit }));
  const off = deltas.filter(d => reading.kind === 'flush' ? Math.abs(d.delta) > 0.5 : d.delta < -0.5)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return { ...(off.length ? { status: 'differs', deltaMm: Math.round(off[0].delta * 100) / 100, ids: ids(off.map(d => d.i)).slice(0, 12) }
    : { status: 'match' }), ...(label && { label }) };
}

/**
 * The view that looks at the side where a component sits, such as the fan side.
 * The reference is the center weighted by envelope volume, because one long pipe moves the overall box but not the bulk.
 */
function viewOf(solids: Solid[], marks: number[]): keyof typeof screens | undefined {
  const weight = solids.map(b => b.min.reduce((v, low, k) => v * Math.max(b.max[k] - low, 0.01), 1));
  const total = weight.reduce((a, b) => a + b, 0), box = extent(solids), group = extent(marks.map(i => solids[i]));
  const offset = [0, 1, 2].map(k => ((group[k][0] + group[k][1]) / 2 - solids.reduce((v, b, i) => v + center(b, k) * weight[i], 0) / total)
    / Math.max(1, box[k][1] - box[k][0]));
  const k = [0, 1, 2].sort((a, b) => Math.abs(offset[b]) - Math.abs(offset[a]))[0];
  if (Math.abs(offset[k]) < 0.05) return undefined;
  return ([['left', 'right'], ['front', 'back'], ['bottom', 'top']] as const)[k][offset[k] > 0 ? 1 : 0];
}

/**
 * Members of a list at a screen position. Same-named instances are compared with each other.
 * Where they line up, they are compared with the whole model instead.
 */
function placed(solids: Solid[], all: number[], list: number[], view: keyof typeof screens, at: string) {
  const box = extent(solids);
  const side = ({ k, sign }: ReturnType<typeof signed>) => {
    const values = all.map(i => center(solids[i], k)), whole = box[k][1] - box[k][0];
    const low = Math.min(...values), high = Math.max(...values), apart = high - low > whole * 0.02;
    const middle = apart ? (low + high) / 2 : (box[k][0] + box[k][1]) / 2, slack = apart ? -0.5 : whole * 0.02;
    return (i: number, want: 1 | -1) => want * sign * (center(solids[i], k) - middle) > -slack;
  };
  const [u, v] = screens[view].map(axis => side(signed(axis)));
  return list.filter(i => (!at.includes('left') || u(i, -1)) && (!at.includes('right') || u(i, 1))
    && (!at.includes('top') || v(i, 1)) && (!at.includes('bottom') || v(i, -1)));
}

export type Located = { status: 'unique' | 'ambiguous' | 'missing' | 'unchecked'; ids?: number[]; note?: string };

/** Resolve "the upper left pipe seen from the fan side" on the published solids, or say why it is not one thing. */
export function locate(solids: Solid[], names: string[] | undefined, query: TargetQuery): Located {
  let found = named(names, query.part);
  if (!names) return { status: 'unchecked', note: 'components are unnamed' };
  if (!found.length) return { status: 'unchecked', note: 'no component has this name' };
  const all = found;
  if (query.near) {
    const marks = named(names, query.near);
    if (!marks.length) return { status: 'unchecked', note: 'no component is named ' + query.near };
    // The marked end lies along the axis where the marks sit farthest from the middle.
    const box = extent(solids), offset = (k: number) => Math.max(...marks.map(i =>
      Math.abs(2 * center(solids[i], k) - box[k][0] - box[k][1]) / Math.max(1, box[k][1] - box[k][0])));
    const k = [0, 1, 2].sort((a, b) => offset(b) - offset(a))[0];
    const middle = (box[k][0] + box[k][1]) / 2;
    const ends = new Set(marks.map(i => Math.sign(Math.round(center(solids[i], k) - middle))));
    if (ends.size > 1) return { status: 'ambiguous', ids: ids(marks).slice(0, 12), note: query.near + ' exists at both ends along ' + 'xyz'[k] };
    found = found.filter(i => ends.has(Math.sign(Math.round(center(solids[i], k) - middle))));
  }
  let note: string | undefined, view = query.view;
  if (query.facing) {
    const marks = named(names, query.facing);
    if (!marks.length) return { status: 'unchecked', note: 'no component is named ' + query.facing };
    // The side the user named decides. A view typed beside it is only a guess about where that side is.
    view = viewOf(solids, marks);
    if (!view) return { status: 'unchecked', note: query.facing + ' does not sit toward one side' };
  }
  const seen = query.facing ? `, seen from the ${query.facing} side, which is the ${view} view` : '';
  if (view && query.at) {
    const fits = placed(solids, all, found, view, query.at);
    if (!fits.length && clusters(solids, all).length === 1) note = 'the only instance is not at that position' + seen;
    else found = fits;
  }
  if (!found.length) return { status: 'missing', ids: ids(all).slice(0, 12), note: 'nothing at that position' + seen };
  const instances = clusters(solids, found).length;
  if (instances > 1 && !query.all) note = instances + ' separate instances fit';
  return { status: instances === 1 || query.all ? 'unique' : 'ambiguous', ids: ids(found).slice(0, 48), ...(note && { note }) };
}
