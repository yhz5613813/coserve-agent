import { expect, it } from 'vitest'
import { parameterChecks } from '../src/job-feedback.ts'

const edit = { name: 'offset', from: 0, to: 4 }
const job = { engine: 'cadflow', baseRevision: 'r1', edits: [edit] }

it('skips new declarations and unedited candidates without requesting another comparison', () => {
  for (const receipt of [{ ...job, baseRevision: null }, { ...job, engine: 'gmsh' },
    { ...job, edits: [{ name: 'new', to: 2 }] }, { ...job, edits: [{ ...edit, to: 0 }] }]) {
    expect(parameterChecks(receipt, {})).toEqual([])
  }
})

it('keeps edited inputs distinct from measured motion and unverified linkage', () => {
  const manual = { ...job, edits: undefined, manualEdits: [edit] }
  expect(parameterChecks(manual, { changes: { status: 'unknown' } })).toEqual(['参数 offset 已改，无法对比原版几何，联动待核实。'])
  const changes = { status: 'measured', before_only: { count: 0 }, after_only: { count: 0 } }
  expect(parameterChecks(job, { changes })).toEqual(['参数 offset 已改，实体签名未见变化。核对实际驱动、固定坐标和目标尺寸。'])
  const moved = { ...changes, before_only: { count: 2 }, after_only: { count: 3 } }
  expect(parameterChecks(job, { changes: moved })[0]).toContain('核对关联端点和保护接口')
  const shared = { ...job, manualEdits: [edit, ...['a', 'b', 'c'].map(name => ({ ...edit, name }))] }
  expect(parameterChecks(shared, { changes: { ...moved, cylinders_removed: { count: 2 } } }))
    .toEqual(['参数 offset、a、b等 已改，原版 2 件、本版 3 件签名未配对。核对关联端点、孔轴及配合件，不能据此认定全部随动。'])
})
