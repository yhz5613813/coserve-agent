import { caStudioFetch } from '@deepseek-ai/dsh-castudio-context'
import { inspectionPin, matchesInspection } from './continuation.ts'

function editedNames(job: Record<string, unknown>) {
  const names = new Set<string>()
  if (job.engine === 'cadflow' && job.baseRevision) {
    for (const edits of [job.edits, job.manualEdits]) {
      if (!Array.isArray(edits)) continue
      for (const edit of edits) {
        if (typeof edit?.name === 'string' && Number.isFinite(edit.from) && Number.isFinite(edit.to) && edit.from !== edit.to)
          names.add(edit.name)
      }
    }
  }
  return names
}

/** Compare actual edits with the candidate's measured STEP delta, without attributing a shared change to one input.
 * @param job Studio build receipt.
 * @param evidence Geometry for the same candidate and revision.
 * @returns A bounded check for the altered parameters only. */
export function parameterChecks(job: Record<string, unknown>, evidence: Record<string, unknown>): string[] {
  const names = editedNames(job)
  if (!names.size) return []
  const inputs = [...names].slice(0, 3).map(name => name.slice(0, 48)).join('、') + (names.size > 3 ? '等' : '')
  const delta = evidence.changes as { status?: string; before_only?: { count: number }; after_only?: { count: number }
    cylinders_removed?: { count: number }; cylinders_added?: { count: number } } | undefined
  if (delta?.status !== 'measured' || !delta.before_only || !delta.after_only)
    return [`参数 ${inputs} 已改，无法对比原版几何，联动待核实。`]
  if (!delta.before_only.count && !delta.after_only.count)
    return [`参数 ${inputs} 已改，实体签名未见变化。核对实际驱动、固定坐标和目标尺寸。`]
  const holes = delta.cylinders_removed?.count || delta.cylinders_added?.count
  return [`参数 ${inputs} 已改，原版 ${delta.before_only.count} 件、本版 ${delta.after_only.count} 件签名未配对。核对关联端点${holes ? '、孔轴及配合件' : '和保护接口'}，不能据此认定全部随动。`]
}

/** Read the accepted job once within the tool deadline. Retain the original
 * receipt and its recovery ID if the optional GET fails or names another input. */
export async function readAcceptedJob(origin: string, path: string, receipt: string, args: Record<string, unknown>,
  signal: AbortSignal, deadline: number) {
  const job = JSON.parse(receipt)
  const wait = Math.min(8000, deadline - Date.now() - 2000)
  if (wait <= 0 || !/^[a-f0-9-]{36}$/i.test(job.id) || !['preparing', 'queued', 'running'].includes(job.state)) return receipt
  const pin = args.action === 'inspect' && inspectionPin(args)
  const resume = () => JSON.stringify({ ...job, next: 'Status read unavailable. Poll the accepted id with '
    + (pin ? 'inspection' : 'status') + '. Do not resubmit.' })
  let current
  try {
    const response = await caStudioFetch(origin, path + '/' + job.id + '?waitMs=' + wait, {
      signal, timeoutMs: wait + 1500,
    })
    if (!response.ok) return resume()
    current = await response.json()
  } catch {
    signal.throwIfAborted()
    return resume()
  }
  if (current?.id !== job.id || typeof current.state !== 'string') return resume()
  if (pin && (!matchesInspection(job, pin) || !matchesInspection(current, { ...pin, hash: job.source.sha256 }))) return resume()
  return JSON.stringify(current)
}

type CylinderFilter = { diameterMm?: number; axis?: string }

function matchesCylinder(face: Record<string, unknown>, filter: CylinderFilter) {
  if (face?.surface !== 'GeomAbs_Cylinder') return false
  if (filter.diameterMm !== undefined && (typeof face.radius_mm !== 'number'
    || Math.abs(2 * face.radius_mm - filter.diameterMm) > 1e-7)) return false
  if (!filter.axis) return true
  const axis = face.axis
  const index = 'xyz'.indexOf(filter.axis)
  return Array.isArray(axis) && axis.length === 3 && axis.every((v, i) =>
    Number.isFinite(v) && Math.abs(Math.abs(v) - Number(i === index)) <= 1e-9)
}

/** Page only model-facing catalogs. Preserve checks, freshness, digests and verdicts.
 * @param text Studio job with inspection feedback.
 * @param selected Catalog to page, or omit for short previews.
 * @param offset Zero-based start among matching rows, default zero.
 * @param cylinder Optional cylinder criteria applied before paging original face IDs.
 * @param refs Current confirmed list references, omitted for unconfirmed work.
 * @returns A model-facing page or the original receipt while the job is pending.
 */
export function inspectionPage(text: string, selected?: string, offset = 0, cylinder?: CylinderFilter,
  refs: readonly { rowNumber: number; requirementRef: string }[] = []) {
  const job = JSON.parse(text)
  const suppliedRefs = Object.hasOwn(job, 'requirementRefs')
  if (suppliedRefs) delete job.requirementRefs
  const result = job.result
  if (!result) return suppliedRefs ? JSON.stringify(job) : text
  const pages: Record<string, object> = {}
  for (const [name, owner, key] of [
    ['faces', result.features, 'faces'],
    ['bodies', result.summary, 'bodies'],
    ['baselineBodies', result.baseline?.summary, 'bodies'],
  ] as const) {
    const catalog = owner?.[key]
    if (!Array.isArray(catalog) || (!selected && catalog.length <= 16)) continue
    const filter = name === 'faces' && cylinder
    const rows = filter ? catalog.filter(face => matchesCylinder(face, filter)) : catalog
    const start = name === selected ? offset : 0
    const limit = selected ? (name === selected ? 32 : 0) : 8
    owner[key] = rows.slice(start, start + limit)
    const end = start + owner[key].length
    pages[name] = { total: rows.length, offset: start, ...(filter && { cylinder, unfilteredTotal: catalog.length }),
      ...(end < rows.length && { nextOffset: end }) }
  }
  if (selected && !pages[selected]) throw new Error('Catalog unavailable for this inspection.')
  if (refs.length && job.state === 'succeeded' && job.stale === false && !job.staleInputs?.length)
    job.requirementRefs = refs
  if (!Object.keys(pages).length) return suppliedRefs || job.requirementRefs ? JSON.stringify(job) : text
  return JSON.stringify({ ...job, catalogPages: pages,
    catalogHelp: 'For more rows use inspection with this id as run, same catalog and filter, and nextOffset. Do not repeat inspect.' })
}
