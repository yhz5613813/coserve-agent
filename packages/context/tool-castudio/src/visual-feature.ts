import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

/** Keep the requested correspondence separate from measured geometry.
 * @param feature Optional short description shared by the reference and candidate.
 * @returns A comparison cue, never a resolved selection or inspection result.
 */
export function visualFeature(feature?: string) {
  if (feature === undefined) return
  if (!feature.trim() || feature.length > 256) throw new Error('Use a non-empty visual feature description of up to 256 characters.')
  return { description: feature.trim(), correspondence: 'unverified' }
}

/** Return optional comparison inputs, never a camera assignment or an inferred match.
 * @param exec Current CAD call.
 * @param selected Explicit source and number for the returned photo.
 * @param feature Optional literal cue for prioritizing a row or locating the original text.
 * @returns Distinct alternatives and active row pointers for this source.
 */
export function comparisonInputs(exec: ToolRunContext, selected?: { imageSource: string; imageIndex: number; region?: readonly number[] | undefined }, feature?: string) {
  const scope = exec.agent && cadScopes.get(exec.agent.session)
  if (!scope) return
  const args = exec.arguments
  // A paired candidate already carries the exact source, crop and cues on the reference side.
  if (!selected && args && typeof args === 'object' && 'imageSource' in args) return
  const imageSource = selected?.imageSource ?? (scope.referenceImages?.length ? 'current' : 'confirmed')
  const images = imageSource === 'current' ? scope.referenceImages : imageSource === 'previous' ? scope.previousImages
    : scope.reviewing ? scope.reviewImages?.images : scope.confirmedImages
  if (!images?.length) return
  const imageIndex = selected?.imageIndex
  const compareIndex = args && typeof args === 'object' && 'compareIndex' in args && typeof args.compareIndex === 'number'
    ? args.compareIndex : undefined
  const seen = new Set<string>()
  if (imageIndex) {
    const source = images[imageIndex - 1]
    if (!source) return
    seen.add(source.attachmentId)
  }
  const alternatives: number[] = []
  images.forEach((image, i) => {
    if (seen.has(image.attachmentId)) return
    seen.add(image.attachmentId)
    alternatives.push(i + 1)
  })
  const links = imageSource === 'confirmed' ? scope.imageLinks?.filter(link => !imageIndex || link.images.includes(imageIndex)) : undefined
  if (links && (feature || selected?.region)) {
    const matches = (link: typeof links[number]) => {
      const box = link.region, crop = selected?.region
      const overlap = box && crop && link.imageIndex === imageIndex && [0, 1].every(i =>
        box[i]! < crop[i]! + crop[i + 2]! && crop[i]! < box[i]! + box[i + 2]!)
      return (feature && scope.confirmed?.[link.row - 1]?.includes(feature) ? 2 : 0) + (overlap ? 1 : 0)
    }
    links.sort((a, b) => matches(b) - matches(a))
  }
  const sources = imageSource === 'confirmed' ? links?.map(link => scope.rowSources?.[link.row - 1])
    : [{ id: scope.photoMessageId, text: scope.photoWording }]
  const origin = feature ? sources?.find(s => s?.text && s.text.length > 512 && s.text.includes(feature)) : undefined
  const offset = origin?.text && feature ? Math.max(0, origin.text.indexOf(feature) - 128) : 0
  const pick = scope.editRegion
  const bounds = pick && pick.partId === scope.target?.partId && pick.revision === scope.target.revision ? pick.bounds : undefined
  if (!links?.length && seen.size < 2 && !origin && !bounds) return
  return {
    ...(!selected && { imageSource }),
    ...(compareIndex ? { compareIndex } : alternatives.length ? { [selected ? 'otherViews' : 'distinctViews']: alternatives } : {}),
    ...(bounds && { selectedBoundsMm: bounds }),
    ...(links?.length && { confirmedRows: links.slice(0, 3), ...(links.length > 3 && { moreRows: links.length - 3 }) }),
    ...(origin && { userExcerpt: { messageId: origin.id, text: origin.text?.slice(offset, offset + 512) } }),
    correspondence: 'unverified',
  }
}
