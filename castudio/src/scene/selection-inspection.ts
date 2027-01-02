import type { MeshInfo, Selection } from './renderer';

/** Resolve a pick within one load. Labels and repeated STEP mesh indices do not identify occurrences.
 * @param meshes Live viewport rows in renderer order.
 * @param pick Current selection, including the complete face list for a region.
 * @returns Whole visibility targets and optional model-frame extent of the actual pick.
 */
export function inspectionTarget(meshes: MeshInfo[], pick: Selection) {
  const first = meshes.find(m => m.id === pick.meshId);
  if (!first?.visible) return;
  const indices = new Set(pick.feature?.faces.map(f => f.mesh));
  const selected = indices.size ? Array.from(indices, i => meshes[i]) : [first];
  if (selected[0] !== first || selected.some(m => !m?.visible) || (pick.scope && pick.scope.meshCount !== selected.length)) return;
  const owners = new Set(selected.map(m => m.componentId).filter(Boolean));
  const ids = new Set(selected.map(m => m.id));
  for (const m of meshes) if (m.componentId && owners.has(m.componentId)) ids.add(m.id);
  const components = selected.every(m => m.componentId) ? owners.size : undefined;
  let bounds = pick.scope?.boundsMm;
  if (!pick.scope && pick.triangle === undefined && !pick.feature) {
    const parts = meshes.filter(m => ids.has(m.id));
    if (parts.every(m => m.visible && m.boundsMm)) {
      bounds = [...parts[0].boundsMm!];
      for (const part of parts) for (let i = 0; i < 6; i++)
        bounds[i] = (i < 3 ? Math.min : Math.max)(bounds[i], part.boundsMm![i]);
    }
  }
  return { ids, components, bounds: bounds?.every(Number.isFinite) ? bounds : undefined };
}

/** Project two sets onto a model axis, in increasing coordinate order.
 * @param a First placed extent in mm.
 * @param b Second placed extent in mm.
 * @param axis X, Y or Z index.
 * @returns Facing extrema with their owners, or no separation for overlapping projections.
 */
export function projectedGap(a: number[], b: number[], axis: number) {
  if (a[axis + 3] < b[axis]) return { lower: 'A', upper: 'B', from: a[axis + 3], to: b[axis] };
  if (b[axis + 3] < a[axis]) return { lower: 'B', upper: 'A', from: b[axis + 3], to: a[axis] };
}
