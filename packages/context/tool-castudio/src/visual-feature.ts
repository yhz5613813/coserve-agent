/** Keep the requested correspondence separate from measured geometry.
 * @param feature Optional short description shared by the reference and candidate.
 * @returns A comparison cue, never a resolved selection or inspection result.
 */
export function visualFeature(feature?: string) {
  if (feature === undefined) return
  if (!feature.trim() || feature.length > 256) throw new Error('Use a non-empty visual feature description of up to 256 characters.')
  return { description: feature.trim(), correspondence: 'unverified' }
}
