/**
 * Pictures of CAD results for the conversation. One hidden CAStudio frame (`view=drawings`) renders them with the
 * workbench's own viewer, one at a time; the images are kept for the life of the page.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { CadResult } from './turn-results.ts'

/** Colour role of a label: a changed size, a check outcome or a plain reading. */
export type CadTone = 'change' | 'pass' | 'fail' | 'plain'
/** One reading of a drawing; `check` carries a local check's kind code, limits and cited source. */
export interface CadReading {
  tone: CadTone
  label: string
  from?: number
  to?: number
  unit?: string
  check?: { kind: string; target?: number; tolerance?: number; evidence?: string }
}
/** A reading placed on image `image`, at fractions from its top left. */
export interface CadNote extends CadReading { image: number; x: number; y: number }
/** CAStudio's `castudio:drawn` payload. */
export interface CadDrawing {
  part: { slug: string; name: string; partId?: string }
  file: string
  size: [number, number, number] | null
  images: string[]
  notes: CadNote[]
  loose: CadReading[]
  version?: number
  snapshot?: { run: string; sourceHash: string; sourceRevision?: string; stale?: boolean; staleInputs?: ('source' | 'baseline')[] }
  revision?: string
  previous?: string
  changedFaces?: number
  orientationReview?: string
  projections?: Uint8Array[]
  references?: { title: string; evidence?: { image: number; x: number; y: number; width?: number; height?: number } }[]
  checks?: { title: string; actual: string; status: 'pass' | 'fail' | 'unknown'; evidence?: { image: number; x: number; y: number } }[]
}
/** A finished or failed drawing; an absent row is not drawn yet. */
export type CadDrawingRow = { drawing: CadDrawing; error?: undefined } | { drawing?: undefined; error: string }
/** Immutable result pictures by {@link drawingKey}. */
export interface CadDrawings { rows: Record<string, CadDrawingRow> }

interface Job { key: string; projectId: string; source: CadResult; dark: boolean }

const READY_TIMEOUT_MS = 30_000
const IDLE_MS = 60_000

/**
 * Identify one picture.
 * @param projectId - root CAD project.
 * @param source - the result shown.
 * @param dark - whether it is drawn for the dark theme.
 * @returns the key of its row.
 */
export function drawingKey(projectId: string, source: CadResult, dark: boolean): string {
  return JSON.stringify([source.cacheScope, projectId, source.kind, source.request, source.since, dark, source.requirements])
}

/** Own the hidden frame, its queue and the finished pictures. */
export class CadDrawingRoom {
  /** Finished pictures and failures. */
  readonly state = createSnapshotStore<CadDrawings>({ rows: {} })
  private readonly jobs = new Map<string, Job>()
  private frame: { element: HTMLIFrameElement; origin: string; ready: boolean } | undefined
  private active: { id: number; job: Job } | undefined
  private sequence = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly workspaceUrl: (projectId: string) => Promise<string>) {
    window.addEventListener('message', this.receive)
  }

  /**
   * Queue one picture unless it is drawn, queued or being drawn.
   * @param projectId - root CAD project.
   * @param source - the result to draw.
   * @param dark - whether to draw it for the dark theme.
   */
  draw(projectId: string, source: CadResult, dark: boolean): void {
    const key = drawingKey(projectId, source, dark)
    if (this.state.getSnapshot().rows[key] !== undefined || this.jobs.has(key)) return
    this.jobs.set(key, { key, projectId, source, dark })
    void this.advance()
  }

  /**
   * Forget one failure and draw again.
   * @param projectId - root CAD project.
   * @param source - the result to draw.
   * @param dark - whether to draw it for the dark theme.
   */
  retry(projectId: string, source: CadResult, dark: boolean): void {
    const key = drawingKey(projectId, source, dark)
    this.state.update((state) => { state.rows = Object.fromEntries(Object.entries(state.rows).filter(([row]) => row !== key)) })
    this.draw(projectId, source, dark)
  }

  private async advance(): Promise<void> {
    if (this.active !== undefined) return
    clearTimeout(this.timer)
    const job = this.jobs.values().next().value
    if (job === undefined) {
      // An idle frame would keep its WebGL contexts for the rest of the session.
      this.timer = setTimeout(() => { this.close() }, IDLE_MS)
      return
    }
    const active = this.active = { id: ++this.sequence, job }
    try {
      const url = new URL(await this.workspaceUrl(job.projectId))
      if (this.active !== active) return
      if (this.frame && this.frame.origin !== url.origin) this.close()
      if (this.frame === undefined) {
        url.searchParams.set('view', 'drawings')
        const element = document.createElement('iframe')
        element.src = url.href
        element.tabIndex = -1
        element.setAttribute('aria-hidden', 'true')
        // Laid out at the drawing size but never visible: `display: none` would leave the viewer without a size.
        element.style.cssText = 'position:fixed;left:0;top:0;width:712px;height:300px;border:0;visibility:hidden;pointer-events:none;z-index:-1'
        this.frame = { element, origin: url.origin, ready: false }
        document.body.append(element)
        this.timer = setTimeout(() => { this.close(); this.finish({ error: 'timeout' }) }, READY_TIMEOUT_MS)
      } else if (this.frame.ready) this.send()
    } catch (error) { this.finish({ error: error instanceof Error ? error.message : String(error) }) }
  }

  private send(): void {
    if (this.frame === undefined || this.active === undefined) return
    const { id, job } = this.active
    const {kind, request, since, requirements} = job.source
    const source = {kind, request, since, requirements: requirements?.map(({partId,rows})=>({partId,rows}))}
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.close(); this.finish({error:'timeout'}) }, 90_000)
    this.frame.element.contentWindow?.postMessage(
      { type: 'castudio:draw', id, projectId: job.projectId, source, dark: job.dark }, this.frame.origin === 'null' ? '*' : this.frame.origin)
  }

  private readonly receive = (event: MessageEvent): void => {
    if (this.frame === undefined || event.source !== this.frame.element.contentWindow || event.origin !== this.frame.origin) return
    const data = event.data as { type?: string; id?: number; error?: string; drawing?: CadDrawing } | null
    if (data?.type === 'castudio:drawing-ready') {
      clearTimeout(this.timer)
      this.frame.ready = true
      this.send()
    }
    if (data?.type === 'castudio:drawn' && data.id === this.active?.id) {
      this.finish(data.drawing === undefined ? { error: data.error ?? 'empty reply' } : { drawing: data.drawing })
    }
  }

  private finish(row: CadDrawingRow): void {
    const job = this.active?.job
    this.active = undefined
    if (job === undefined) return
    this.jobs.delete(job.key)
    this.state.update((state) => {
      state.rows[job.key] = row
    })
    void this.advance()
  }

  private close(): void {
    this.frame?.element.remove()
    this.frame = undefined
  }

  /** Remove the frame and stop listening. */
  dispose(): void {
    clearTimeout(this.timer)
    this.active = undefined
    this.jobs.clear()
    this.close()
    window.removeEventListener('message', this.receive)
  }
}
