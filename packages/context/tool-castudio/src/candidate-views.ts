import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { caStudioFetch } from '@deepseek-ai/dsh-castudio-context'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { acceptsViews, admitViews, readReport } from './reference-file.ts'
import { comparisonInputs, visualFeature } from './visual-feature.ts'

const layouts = {
  primary: ['isometric', 'top', 'front', 'right'],
  opposite: ['opposite-isometric', 'bottom', 'back', 'left'],
  detail: ['detail'],
}
const cameras = {
  primary: 'Eye (+X,-Y,+Z) for iso. Screen right/up: iso (1,1,0)/(-1,1,2), top +X/+Y, front +X/+Z, right +Y/+Z.',
  opposite: 'Eye (-X,+Y,-Z) for opposite iso. Screen right/up: opposite iso (-1,-1,0)/(-1,1,2), bottom +X/-Y, back -X/+Z, left -Y/+Z.',
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Model XYZ coordinates have exactly three finite components. */
export function xyz(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
}

/** Decode only a complete orthographic or perspective camera for a detail request. */
export function detailCamera(raw: string | undefined) {
  let camera: unknown
  try { camera = JSON.parse(raw ?? 'null', (_, value) => value === 0 ? 0 : value) }
  catch { throw new Error('Supply camera as a JSON object string.') }
  if (!record(camera) || Object.keys(camera).length !== 4 || !xyz(camera.position) || !xyz(camera.target) || !xyz(camera.up)
    || !(typeof camera.height === 'number' && Number.isFinite(camera.height) && camera.height > 0
      || typeof camera.viewAngle === 'number' && camera.viewAngle >= 1 && camera.viewAngle <= 150))
    throw new Error('For detail supply position, target, up and exactly one of height (>0 mm) or viewAngle (1–150 degrees).')
  const { position, target, up } = camera
  const gaze = target.map((value, i) => value - position[i]!)
  const scale = Math.max(...gaze.map(Math.abs))
  const upScale = Math.max(...up.map(Math.abs))
  if (!scale || !Number.isFinite(scale) || !upScale || gaze.every((v, i) => {
    const j = (i + 1) % 3
    return v / scale * (up[j]! / upScale) === gaze[j]! / scale * (up[i]! / upScale)
  })) throw new Error('Use distinct camera position and target, and a nonzero up vector not parallel to the gaze.')
  return { ...camera, position, target, up }
}

function unitCross(a: number[], b: number[]) {
  const cross = a.map((_, i) => {
    const j = (i + 1) % 3
    const k = (i + 2) % 3
    return a[j]! * b[k]! - a[k]! * b[j]!
  })
  const length = Math.hypot(...cross)
  return cross.map(value => value / length)
}

type DetailCamera = { position: number[]; target: number[]; up: number[]; height?: number; viewAngle?: number }

function scaled(vector: number[]) {
  const scale = Math.max(...vector.map(Math.abs))
  return vector.map(value => value / scale)
}

function screenAxes(camera: DetailCamera) {
  const gaze = camera.target.map((value, i) => value - camera.position[i]!)
  const forward = scaled(gaze)
  const right = unitCross(forward, scaled(camera.up))
  return { right, up: unitCross(right, forward), projection: 'height' in camera ? 'orthographic' : 'perspective' }
}

/** Bind each view to a staged build or the selected part's current published STEP. */
export async function candidateViews(
  ctx: Context, exec: ToolRunContext, origin: string, targetId: string, revision: string | null, timeoutMs: number,
  input: { run?: string; stepPath: string; viewSet: keyof typeof layouts; camera?: DetailCamera;
    includeBodies?: number[]; excludeBodies?: number[]; labelBodies?: number[]; feature?: string; build?: unknown },
) {
  const base = '/api/projects/' + encodeURIComponent(targetId) + '/'
  const { run, feature, build: manifest, ...options } = input
  const featureContext = visualFeature(feature)
  const request = run === undefined ? { ...options, revision } : { ...options, run }
  let artifacts: unknown[]
  if (run === undefined) {
    if (!revision) throw new Error('No published STEP for this part. Do not publish just to inspect.')
    const status = await caStudioFetch(origin, base + 'publications/' + encodeURIComponent(revision) + '/features', { signal: exec.signal, timeoutMs })
    if (!status.ok) throw new Error('Cannot verify the current publication.')
    const publication: unknown = await status.json()
    if (!record(publication) || publication.revision !== revision || !Array.isArray(publication.models))
      throw new Error('Cannot verify the current publication and its models.')
    artifacts = publication.models
    if (!artifacts.some(a => record(a) && typeof a.path === 'string' && /\.(step|stp)$/i.test(a.path)))
      throw new Error('No published STEP for this part. Do not publish just to inspect.')
  } else {
    // Automatic review already has the build response. Standalone views read it here.
    let build = manifest
    if (build === undefined) {
      const status = await caStudioFetch(origin, base + 'builds/' + run, { signal: exec.signal, timeoutMs })
      if (!status.ok) throw new Error('Cannot verify this build on the selected part. Check status first.')
      build = await status.json()
    }
    if (!record(build) || build.id !== run || build.state !== 'succeeded' || build.baseRevision !== revision
      || !Array.isArray(build.artifacts)) throw new Error('Use a successful build of the current selected revision.')
    artifacts = build.artifacts
  }
  const matches = artifacts.filter(record).filter(a => a.path === request.stepPath)
  const sha256: unknown = matches[0]?.hash
  if (matches.length !== 1 || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error(run === undefined ? 'Choose one exact published STEP path from features.' : 'Choose one exact STEP artifact path from this build status.')

  // Rendering starts a separate STEP worker. Check delivery before starting it,
  // and let admitViews recheck the live route after a potentially long render.
  const subject = request.viewSet === 'detail' ? 'Detail view' : 'Four views'
  const attachments = ctx.get('attachments')
  const unavailable = !await acceptsViews(ctx, exec) ? 'withheld. This model route does not declare image input.'
    : !attachments ? 'unavailable. No image storage.'
    : !attachments.imageLimits.mediaTypes.includes('image/png') || attachments.imageLimits.maxImagesPerMessage < 1
      ? 'unavailable. Invalid PNG or image limit exceeded.' : undefined
  if (unavailable) return { result: JSON.stringify({ ...request, sha256, views: null, viewWarning: subject + ' ' + unavailable }) }

  const response = await caStudioFetch(origin, base + 'candidate-views', {
    method: 'POST', body: request, signal: exec.signal, timeoutMs: 125_000,
  })
  if (!response.ok) {
    await response.body?.cancel()
    if ((request.includeBodies || request.excludeBodies || request.labelBodies) && response.status === 400)
      throw new Error('Candidate view request rejected (HTTP 400). Check displayed and labeled solid IDs against this STEP.')
    if (request.viewSet === 'detail' && response.status === 422)
      throw new Error('Detail view unavailable (HTTP 422). Check framing and renderer availability. Move the camera back along the same gaze until the whole part is in front. Preserve height for orthographic views or reduce viewAngle for perspective views. If it still fails, stop retrying and report the detail as unverified.')
    throw new Error('Candidate views unavailable (HTTP ' + response.status + '). No visual comparison was made.')
  }
  const report = await readReport(response, 'candidate views')
  if (!record(report) || report.run !== run || report.revision !== (run === undefined ? revision : undefined) || report.stepPath !== request.stepPath
    || report.viewSet !== request.viewSet || report.sha256 !== sha256)
    throw new Error('Candidate views do not match the requested build or publication, STEP digest or view set. Discard them.')
  if (!isDeepStrictEqual(report.includeBodies, request.includeBodies)
    || !isDeepStrictEqual(report.excludeBodies, request.excludeBodies) || !isDeepStrictEqual(report.labelBodies, request.labelBodies))
    throw new Error('Candidate body selection does not match the request. Discard the image.')
  const layout = layouts[request.viewSet]
  if (request.viewSet === 'detail' && (!request.camera || !isDeepStrictEqual(report.camera, request.camera)))
    throw new Error('Candidate detail camera does not match the request. Discard the image.')
  const { image, viewWarning } = await admitViews(ctx, exec, report.views, ctx.get('attachments'), layout)
  if (!image) return { result: JSON.stringify({ ...request, sha256, views: null,
    viewWarning: request.viewSet === 'detail' ? viewWarning?.replace('Four views', 'Detail view') : viewWarning }) }
  const references = comparisonInputs(exec, undefined, featureContext?.description)
  const comparison = 'Match view labels and landmarks before comparing offsets on both axes. '
  const limits = 'Compare only visible features. Hidden geometry remains unknown. Images alone cannot establish exact surface type, whether a hole goes through, or contact between parts.'
  if (request.viewSet === 'detail') return { image, result: JSON.stringify({
    ...request, sha256, ...(!!report.appearance && { appearance: report.appearance }), featureContext, references, views: { layout, order: 'single' },
    screenAxes: screenAxes(request.camera!),
    focus: 'The camera target is the frame center, not a surface hit. Foreground can hide the intended instance. Match its landmark and neighbors, then check relief obliquely if needed. Unresolved identity or visibility stays unknown.',
    note: comparison + 'Check curved transitions, recesses versus protrusions, and the count and interfaces of small parts. This camera is not calibrated to a photograph. ' + limits,
  }) }
  const result = JSON.stringify({
    ...request, sha256, ...(!!report.appearance && { appearance: report.appearance }), featureContext, references,
    views: { layout, order: '2x2 row-major', axes: cameras[request.viewSet] },
    note: comparison + 'Check local profiles and asymmetry. ' + limits
      + ' For STEP checks, use sourceHash=sha256, side for a known screen direction, signed alignment (B minus A) for a confirmed axis and profile rays for shape. Unknown or pending is not a pass.',
  })
  return { result, image }
}
