/**
 * Session events of the CAStudio integration, declared once for the Host writer and the Client readers.
 *
 * @module @deepseek-ai/dsh-castudio-context/events
 */

/** Server-verified new part, following explicit human confirmation. */
export interface CadCreatedTarget {
  /** Root CAD project id. */
  projectId: string
  /** Server id of the new part. */
  partId: string
  /** Folder name of the part under `parts/`. */
  slug: string
  /** Display name of the part. */
  name: string
  /** The image analysis whose constraints the part was created to review. */
  review?: { sessionId: string; analysisId: string }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Server-verified new part, following explicit human confirmation. */
    'cad/created-target': CadCreatedTarget
  }
}
