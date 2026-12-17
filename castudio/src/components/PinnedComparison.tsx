import { useRef } from 'react';
import { changedFaces, modelTolerance, readFaces, type Face } from '../scene/changes';
import type { ViewOptions } from '../scene/renderer';
import { Viewport, type ViewportHandle } from './Viewport';

type Side = { url: string; name: string; label: string };
export const changeColor = '#f0a12e';

/** Two published versions side by side under one camera, with the faces that differ lit on both. */
export function PinnedComparison({ before, after, options, appearance, shown }: { before: Side; after: Side; options: ViewOptions; appearance: { background: string; dark: boolean }; shown: (error?: string) => void }) {
  const left = useRef<ViewportHandle>(null), right = useRef<ViewportHandle>(null), ready = useRef(new Set<string>());
  const loaded = (side: string) => {
    ready.current.add(side);
    const a = left.current?.engine(), b = right.current?.engine();
    if (ready.current.size < 2 || !a || !b) return;
    a.onMove = () => b.look(a); b.onMove = () => a.look(b);
    (Math.hypot(...a.size()!) > Math.hypot(...b.size()!) ? a : b).fit();
    const meshes = [a.faceMeshes(), b.faceMeshes()] as const;
    if (meshes[0] && meshes[1]) {
      const tolerance = Math.max(modelTolerance(meshes[0]), modelTolerance(meshes[1])), old = readFaces(meshes[0], tolerance), next = readFaces(meshes[1], tolerance);
      const paint = (face: Face) => ({ mesh: face.mesh, face: face.face, color: changeColor });
      a.light(changedFaces(old, next, tolerance).map(paint)); b.light(changedFaces(next, old, tolerance).map(paint));
    }
    shown();
  };
  return <div className="viewports compare">{([['before', before, left], ['after', after, right]] as const).map(([side, model, ref]) =>
    <Viewport key={side} ref={ref} url={model.url} name={model.name} label={model.label} options={options} appearance={appearance}
      onPreview={state => { if (state.status === 'ready') loaded(side); else if (state.status === 'error') shown(state.error || '版本预览失败'); }}/>)}</div>;
}
