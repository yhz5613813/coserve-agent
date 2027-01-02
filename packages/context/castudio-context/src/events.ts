/**
 * Session events of the CAStudio integration, declared once for the Host writer and the Client readers.
 *
 * @module @deepseek-ai/dsh-castudio-context/events
 */

/** Server-verified new target binding, following explicit human confirmation. */
export interface CadCreatedTarget {
  /** Root CAD project id. */
  projectId: string
  /** Server id of the selected or newly created part. */
  partId: string
  /** Folder name under `parts/`, or `default` for the root. */
  slug: string
  /** Display name of the part. */
  name: string
  /** The image analysis whose constraints the part was created to review. */
  review?: { sessionId: string; analysisId: string }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Server-verified new target binding, following explicit human confirmation. */
    'cad/created-target': CadCreatedTarget
  }
}
