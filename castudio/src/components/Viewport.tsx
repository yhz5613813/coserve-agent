import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { AlertCircle, Box, LoaderCircle } from 'lucide-react';
import { CadRenderer, type Stance, type MeshInfo, type Selection, type ViewOptions } from '../scene/renderer';
import { createDemo } from '../scene/demo';
import { loadAssembly, loadModel } from '../scene/loaders';
import type { StepQuality } from '../scene/step';
import type { PackageInfo } from '../scene/package';
import type { ReviewAnchor } from '../../shared/types';
import type { PreviewState } from '../scene/review-selection';
import type { MeshMetrics } from '../../shared/measurements';
import type { ViewportState } from '../../shared/viewport';
export type ViewportHandle = { fit: (view?: 'iso' | 'top' | 'front' | 'right') => void; snapshot: () => void; snapshotData: () => string | null; state: () => { camera: ViewportState['camera'] }; select: (id: string | null) => void; selectFace: (id: string, face: number) => boolean; visible: (id: string, visible: boolean) => void; locateReview: (anchor: ReviewAnchor) => { meshId?: string; error?: string }; measure: (anchor: ReviewAnchor, signal: AbortSignal) => Promise<MeshMetrics>; exportModel: (format: 'glb' | 'stl' | 'obj') => Promise<Blob>; field: CadRenderer['setField']; refresh: () => void; engine: () => CadRenderer | null };
/** Views by part, and the direction used last, so a part opens as it was left and a new one is seen from the same side. */
export type ViewMemory = { parts: Map<string, Stance>; last?: Stance['direction'] };
type Props = { memory?: { store: ViewMemory; part: string }; appearance?: { background: string; dark: boolean }; url?: string; name?: string; demo?: boolean; options: ViewOptions; quality?: StepQuality; onMeshes?: (meshes: MeshInfo[]) => void; onSelection?: (selection: Selection | null) => void; onPackage?: (info: PackageInfo | null) => void; onPreview?: (state: PreviewState) => void; label?: string };
export const Viewport = forwardRef<ViewportHandle, Props>(function Viewport({ memory, appearance, url, name, demo, options, quality = 'standard', onMeshes, onSelection, onPackage, onPreview, label }, ref) {
  const host = useRef<HTMLDivElement>(null), engine = useRef<CadRenderer | null>(null);
  const appearanceRef = useRef(appearance); appearanceRef.current = appearance;
  const callbacks = useRef({ onMeshes, onSelection, onPackage, onPreview }); callbacks.current = { onMeshes, onSelection, onPackage, onPreview };
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [ready, setReady] = useState(false);
  useEffect(() => { if (appearance && ready) engine.current?.setAppearance(appearance.background, appearance.dark); }, [appearance?.background, appearance?.dark, ready]);
  const [progress, setProgress] = useState('正在载入几何'), [retry, setRetry] = useState(0);
  const cancel = useRef<AbortController | null>(null), shown = useRef('');
  useImperativeHandle(ref, () => ({ field: (group, pick) => engine.current?.setField(group, pick), refresh: () => engine.current?.refresh(), engine: () => engine.current, fit: view => engine.current?.fit(view), exportModel: format => engine.current ? engine.current.exportModel(format) : Promise.reject(new Error('视口尚未就绪')),measure: (anchor, signal) => engine.current ? engine.current.measure(anchor, signal) : Promise.reject(new Error('视口尚未就绪')), snapshot: () => { const link = document.createElement('a'); link.download = 'cad-viewport.png'; link.href = engine.current?.snapshot() || ''; link.click(); }, snapshotData: () => engine.current?.snapshot() ?? null, state: () => ({ camera: engine.current?.cameraState() ?? null }), select: id => engine.current?.select(id), selectFace: (id, face) => engine.current?.selectFace(id, face) ?? false, visible: (id, visible) => engine.current?.setVisible(id, visible), locateReview: anchor => engine.current?.locateReview(anchor) || { error: '视口尚未就绪' } }), []);
  useEffect(() => {
    try { engine.current = new CadRenderer(host.current!, s => callbacks.current.onSelection?.(s)); setReady(true); }
    catch (e) { setError(`无法创建三维视口：${(e as Error).message}`); }
    return () => {
      const stance = engine.current?.stance();
      if (memory && stance) { memory.store.parts.set(memory.part, stance); memory.store.last = stance.direction; }
      engine.current?.dispose(); engine.current = null;
    };
  }, []);
  useEffect(() => {
    if (!ready || !engine.current) return;
    const controller = new AbortController(); cancel.current = controller; let cancelled = false; setError(''); setProgress('正在读取模型文件…'); setLoading(false);
    // A new version of the file on screen replaces it only once it is ready, so a rebuild never blanks the canvas or moves the camera.
    const keep = !!name && shown.current === name;
    if (!keep) { engine.current.clearModel(); callbacks.current.onMeshes?.([]); }
    async function load() {
      callbacks.current.onPreview?.({ url, status: 'loading' });
      callbacks.current.onPackage?.(null);
      if (!url && !demo) { callbacks.current.onMeshes?.([]); return; }
      setLoading(true);
      try {
        let group;
        if (demo && !url) group = createDemo();
        else {
          const response = await fetch(url!, { signal: controller.signal }); if (!response.ok) throw new Error('模型文件读取失败');
          const options = { signal: controller.signal, quality, progress: (text: string) => { if (!cancelled) setProgress(text); } };
          // `url` of an assembly is its GET /assembly view, whose components carry their own file URLs.
          group = name === 'assembly.json' ? await loadAssembly(await response.json(), options) : await loadModel(name || 'model.glb', await response.arrayBuffer(), options);
        }
        if (cancelled || controller.signal.aborted) { group.traverse(o => { const object = o as { geometry?: { dispose(): void }; material?: { dispose(): void } | { dispose(): void }[] }; object.geometry?.dispose(); if (object.material) (Array.isArray(object.material) ? object.material : [object.material]).forEach(m => m.dispose()); }); if (!cancelled) { setError('预览已取消，可点击重试'); callbacks.current.onPreview?.({ url, status: 'error', error: '预览已取消' }); } return; }
        const first = !shown.current, meshes = engine.current!.setModel(group, keep); shown.current = name ?? '';
        const known = memory?.store.parts.get(memory.part);
        if (first && memory && (known || memory.store.last)) engine.current!.fit(known ?? { direction: memory.store.last!, zoom: 1, pan: [0, 0, 0] });
        if (appearanceRef.current) engine.current!.setAppearance(appearanceRef.current.background, appearanceRef.current.dark);
        callbacks.current.onMeshes?.(meshes);
        callbacks.current.onPackage?.(group.userData.scenePackage || null);
        callbacks.current.onPreview?.({ url, status: 'ready', identity: group.userData.previewIdentity });
      } catch (e) { if (!cancelled) { shown.current = ''; const message = controller.signal.aborted ? '预览已取消，可点击重试' : (e as Error).message; setError(message); callbacks.current.onMeshes?.([]); engine.current?.clearModel(); callbacks.current.onPreview?.({ url, status: 'error', error: message }); } }
      finally { if (!cancelled) setLoading(false); }
    }
    void load(); return () => { cancelled = true; controller.abort(); };
  }, [url, name, demo, ready, quality, retry]);
  useEffect(() => { engine.current?.setOptions(options); }, [options, ready]);
  return <div className="viewport" aria-busy={loading}><div className="canvas-host" ref={host}/>{label && <span className="viewport-label">{label}</span>}
    {!url && !demo && <div className="viewport-empty"><Box size={32}/><strong>选择参考模型</strong><span>在文件面板中将模型设为参考</span></div>}
    {loading && <div className="viewport-notice"><LoaderCircle className="spin" size={17}/>{progress}<button className="text-button" onClick={() => cancel.current?.abort()}>取消预览</button></div>}
    {error && <div className="viewport-error"><AlertCircle size={22}/><strong>预览暂不可用</strong><p>{error}</p><button className="button" onClick={() => setRetry(n => n + 1)}>重试预览</button></div>}
    <div className="axis-widget"><button title="俯视图" onClick={() => engine.current?.fit('top')} className="axis-z">Z</button><button title="右视图" onClick={() => engine.current?.fit('right')} className="axis-x">X</button><button title="前视图" onClick={() => engine.current?.fit('front')} className="axis-y">Y</button><i/></div>
  </div>;
});
