import { expect, it, vi } from 'vitest'
import { candidateChecks, candidateStep, changeEvidence, connectionNotice } from '../src/change-evidence.ts'

it('accepts only the requested revision, path and ordered solid pair for read-only measurement', async () => {
  const target = { id: 'part', revision: 'r2' }
  const report = { run: 'b', stepPath: 'part.step', revision: 'r2', sha256: 'a'.repeat(64), body_count: 2,
    baseline: null, contacts: [{ pair: [1, 2], status: 'separated', distance_mm: 3 }] }
  const measure = () => changeEvidence('http://localhost', target, 'b', 'part.step', [[1, 2]], new AbortController().signal)
  const fetch = vi.spyOn(globalThis, 'fetch')
  try {
    fetch.mockResolvedValueOnce(Response.json(report))
    await expect(measure()).resolves.toEqual(report)
    for (const other of [{ revision: 'r1' }, { stepPath: 'other.step' }, { contacts: [{ pair: [2, 1] }] }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...report, ...other }))
      await expect(measure()).rejects.toThrow('Discard comparison')
    }
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }))
    await expect(measure()).rejects.toThrow('exact STEP path and digest')
  } finally {
    fetch.mockRestore()
  }
})

it('keeps publication reads out of candidate selection and requires a unique exact export', () => {
  const file = { path: 'out/assembly.stp', hash: 'a'.repeat(64) }
  const job = { id: 'b', state: 'succeeded', baseRevision: 'r1', artifacts: [file, { ...file, path: 'detail.step' }] }
  expect(candidateStep(job, 'r1')).toBeUndefined()
  expect(candidateStep(job, 'r1', file.path)).toEqual({ run: 'b', stepPath: file.path, hash: file.hash })
  expect(candidateStep(job, 'r2', file.path)).toBeUndefined()
  expect(candidateStep(job, 'r1', 'assembly.stp')).toBeUndefined()
  expect(candidateStep({ ...job, artifacts: [file, file] }, 'r1', file.path)).toBeUndefined()
  expect(candidateStep({ ...job, publishedRevision: 'r2' }, 'r1', file.path)).toBeUndefined()
})

const fits = [[1, 2], [3, 4]].map(pair => ({ pair, status: 'overlap', intersection_mm3: 90,
  coaxialOverlap: { radiiMm: [1, 2], axialOverlapMm: 5 } }))
const gap = { pair: [1, 3], kind: 'remainingGap', status: 'separated', distance_mm: 0.1 }
const weak = { pair: [1, 5], kind: 'weakenedContact', status: 'touching',
  beforeContactPatch: { kind: 'face', areaMm2: 45 }, contactPatch: { kind: 'edge' } }
const penetration = { pair: [1, 6], kind: 'newOverlap', status: 'overlap', intersection_mm3: 30 }

it('distinguishes a large cut from steady exterior dimensions without making it an automatic refusal', () => {
  const majorReductions = { count: 1, example: { before: 3, after: 1, beforeMm3: 600, afterMm3: 168 } }
  const cues = candidateChecks({ body_count: 1, changes: { status: 'measured', majorReductions } })
  expect(cues[0]).toContain('1 比原版 3 少 72%')
})

it('calls out an unchanged neighbor missing all proposed segments without assuming a joint', () => {
  const splitClearance = { pieces: [1, 2], count: 1, example: 3, boxGapMm: 2 }
  const cues = candidateChecks({ body_count: 3, bodies: [{ index: 3, component: 'Guide' }],
    changes: { status: 'measured', splitClearance } })
  expect(cues[0]).toContain('3(Guide) 距各段包围盒至少 2 mm')
  expect(candidateChecks({ body_count: 3, changes: { status: 'unknown', splitClearance } }).join('')).not.toContain('分段')
})

it('offers one count comparison without converting a partial view into an acceptance rule', () => {
  const ids = [1, 2, 3, 4, 5, 6]
  const report = { body_count: 14, alignedBoxes: [{ count: 6, ids }], bodies: ids.map(index => ({ index, component: '导向片_' + index })) }
  const baseline = candidateChecks(report)
  for (const row of ['【参考】导向片 · 可见 6 组', '【参考】导向片 · 可见 35 mm', '用户要求 4 组', '【参考】法兰 · 可见 4 个螺栓']) {
    expect(candidateChecks(report, undefined, [row])).toEqual(baseline)
  }
  const checks = candidateChecks(report, undefined, ['基准位置', '【参考】导向片 · 可见 4 组', '【参考】导向片 · 8 visible guides'])
  expect(checks).toHaveLength(baseline.length + 1)
  expect(checks[0]).toContain('参考第 2 行记为“可见 4 组”，同名等距排列样本有 6 件')
  expect(checks[0]).toContain('未确认对应关系')
})

it('groups changes by unique pair and places face support and new penetration before repeated fits', () => {
  const samples = [gap, penetration, { ...weak, pair: [7, 8] }, weak, { ...weak, pair: [5, 1] },
    { ...penetration, pair: [1, 9], intersection_mm3: 1 }]
  const cues = candidateChecks({ body_count: 9, connections: { samples }, interfaceSamples: fits,
    changes: { status: 'measured', after_only: { count: 1, samples: [{ index: 1 }] } },
    coverage: { complete: false, checkedPairs: 8, candidatePairs: 12, unknown: 2 } })
  expect(cues[0]).toContain('原面接触 45 mm²，线接触')
  expect(cues[0]).toContain('样本 2 对面接触疑似退化')
  expect(cues[0]).toContain('pairs=[[1,5]]')
  expect(cues[1]).toContain('相交 30 mm³')
  expect(cues[1]).toContain('pairs=[[1,6]]')
  expect(cues.join('')).not.toContain('0.1 mm')
  expect(cues.join('')).toContain('候选已查 8/12，未定 2')
  expect(connectionNotice({ samples }, true)).toContain('weakened face contact ×2')
})

it('puts loss ahead of repeated fits and keeps measured volume ahead of incidental gaps', () => {
  const report = { body_count: 8, interfaceSamples: fits, coverage: { complete: true } }
  const lost = { ...gap, kind: 'lostContact', pair: [3, 7] }
  const cues = candidateChecks({ ...report, connections: { samples: [gap, lost] } })
  expect(cues[0]).toContain('旧接口疑似脱开')
  expect(cues[1]).toContain('同轴重合')
  const raw = candidateChecks({ ...report, interfaceSamples: [gap, ...fits, { ...penetration, kind: undefined }] })
  expect(raw[0]).toContain('相交 30 mm³')
  expect(raw.join('')).not.toContain('新增')
})

it('keeps unknown comparisons visible even with complete bounding-box coverage', () => {
  const cues = candidateChecks({ body_count: 8, coverage: { complete: true, checkedPairs: 2, candidatePairs: 2 },
    connections: { samples: [weak, { ...gap, kind: 'unknown' }] }, components: { status: 'partial', total: 30, items: [] } })
  expect(cues.join('')).toContain('接口覆盖不足')
  expect(cues.join('')).toContain('组件列表仅显示 0/30')
  expect(cues.join('')).not.toContain('组件对应不全')
})

it('surfaces the selected support before a remote change even when selection and change samples differ', () => {
  const cues = candidateChecks({ body_count: 8, baseline: { sha256: 'base' },
    bodies: [{ index: 1, center: [1, 1, 1], size: [2, 2, 2] }],
    connections: { samples: [{ ...gap, kind: 'lostContact', pair: [7, 8] }, { ...weak, kind: undefined }] },
    coverage: { complete: true, checkedPairs: 3, candidatePairs: 3 } }, { sourceHash: 'base', bounds: [0, 0, 0, 2, 2, 2] })
  expect(cues[0]).toContain('面接触疑似退化')
  expect(cues[1]).toContain('未关联选区')
  expect(cues.join('')).toContain('候选已查 3/3')
})
