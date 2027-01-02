import type { ViewportCommand, ViewportPanel, ViewportPart, ViewportState } from '../shared/viewport';
import type { MeshInfo, Selection, ViewOptions } from './scene/renderer';
import type { PreviewState } from './scene/review-selection';
import type { ViewportHandle } from './components/Viewport';

export type ViewportReportInput = {
  workspace: ViewportState['workspace'];
  modelPath: string | null;
  demo: boolean;
  preview: PreviewState | null;
  previewCurrent: boolean;
  meshes: readonly MeshInfo[];
  selection: Selection | null;
  options: ViewOptions;
  camera: ViewportState['camera'];
  part?: ViewportPart;
};

export function buildViewportState(input: ViewportReportInput): ViewportState {
  const status: ViewportState['model']['status'] = input.preview && input.previewCurrent ? input.preview.status
    : input.modelPath || input.demo ? 'loading' : 'empty';
  const model: ViewportState['model'] = { path: input.modelPath, demo: input.demo, status };
  if (status === 'error' && input.preview?.error) model.error = input.preview.error;
  // The canvas may retain the previous version while its replacement loads.
  const meshes = status === 'ready' ? input.meshes : [];
  const picked = input.selection && meshes.some(mesh => mesh.visible && mesh.id === input.selection!.meshId) ? input.selection : null;
  const selection: ViewportState['selection'] = picked ? {
    meshId: picked.meshId, name: picked.name, bounds: picked.bounds, triangles: picked.triangles,
    ...(picked.triangle !== undefined ? { triangle: picked.triangle } : {}),
    ...(picked.point ? { point: picked.point } : {}),
    ...(picked.cadFace ? { cadFace: picked.cadFace } : {}),
    ...(picked.regionContext ? { regionContext: {
      ...picked.regionContext,
      // Only explicitly quoting a selection sends source code to chat.
      groups: picked.regionContext.groups.map(({ excerpt: _excerpt, ...group }) => group),
    } } : {}),
    ...(picked.body ? { body: picked.body } : {}),
    ...(picked.scope ? { scope: picked.scope } : {}),
  } : null;
  return {
    workspace: input.workspace,
    model,
    meshes: meshes.slice(0, 500).map(mesh => {
      const out: ViewportState['meshes'][number] = { id: mesh.id, name: mesh.name, visible: mesh.visible, triangles: mesh.triangles };
      if (mesh.group) out.group = mesh.group;
      return out;
    }),
    selection,
    options: { ...input.options },
    camera: status === 'ready' ? input.camera : null,
    ...(input.part ? { part: { ...input.part } } : {}),
  };
}

export type ViewportCommandResult = { ok: boolean; error?: string; state?: ViewportState; snapshot?: string };
export type ViewportBridgeDeps = {
  handle: ViewportHandle | null;
  meshes: readonly MeshInfo[];
  setOptions: (update: ViewOptions | ((old: ViewOptions) => ViewOptions)) => void;
  setMeshes: (update: MeshInfo[] | ((old: MeshInfo[]) => MeshInfo[])) => void;
  openWorkspace: (mode: ViewportState['workspace']) => void;
  /** Shows `path` of part `part` (current part when omitted); resolves to an error message when it cannot. */
  openModel: (path: string, part?: string) => Promise<string | null>;
  setPanel: (panel: ViewportPanel, state: 'expand' | 'collapse') => void;
  buildState: () => ViewportState;
  wait?: () => Promise<void>;
};

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 150));

export async function applyViewportCommand(command: ViewportCommand, deps: ViewportBridgeDeps): Promise<ViewportCommandResult> {
  const handle = deps.handle;
  if (!handle) return { ok: false, error: '视口尚未就绪' };
  const geometry = ['fit', 'select', 'select_face', 'visible', 'snapshot'].includes(command.action);
  const before = geometry ? deps.buildState() : undefined;
  if (before && before.model.status !== 'ready') return { ok: false, error: '当前模型尚未就绪', state: before };
  const known = (id: string) => deps.meshes.some(mesh => mesh.id === id);
  if ((command.action === 'select' || command.action === 'select_face') && deps.meshes.some(m => m.id === command.meshId && !m.visible))
    return { ok: false, error: `网格已隐藏 ${command.meshId}` };
  try {
    switch (command.action) {
      case 'fit': handle.fit(command.view); break;
      case 'select':
        if (command.meshId !== null && !known(command.meshId)) return { ok: false, error: `未找到网格 ${command.meshId}` };
        handle.select(command.meshId); break;
      case 'select_face':
        if (!known(command.meshId)) return { ok: false, error: `未找到网格 ${command.meshId}` };
        if (!handle.selectFace(command.meshId, command.face)) return { ok: false, error: '该网格没有可选的 CAD 面' };
        break;
      case 'visible':
        if (!known(command.meshId)) return { ok: false, error: `未找到网格 ${command.meshId}` };
        handle.visible(command.meshId, command.visible);
        deps.setMeshes(old => old.map(mesh => mesh.id === command.meshId ? { ...mesh, visible: command.visible } : mesh));
        break;
      case 'options': deps.setOptions(old => ({ ...old, ...command.options })); break;
      case 'workspace': deps.openWorkspace(command.workspace); break;
      case 'snapshot': break;
      case 'open': { const error = await deps.openModel(command.path, command.part); if (error) return { ok: false, error }; break; }
      case 'panel': deps.setPanel(command.panel, command.state); break;
      default: return { ok: false, error: '未知视口指令' };
    }
  } catch (error) { return { ok: false, error: (error as Error).message }; }
  await (deps.wait ?? tick)();
  // Open acknowledges the requested path and part. Geometry may still be loading.
  if (command.action === 'open') {
    const shown = () => { const state = deps.buildState(); return state.model.path === command.path && (command.part === undefined || (state.part?.slug ?? 'default') === command.part); };
    for (let i = 0; i < 20 && !shown(); i++) await (deps.wait ?? tick)();
    if (!shown()) return { ok: false, error: '视口没有打开指定零件或文件' };
  }
  const state = deps.buildState();
  if (before && (state.model.status !== 'ready' || state.model.path !== before.model.path
    || state.part?.slug !== before.part?.slug || state.meshes.length !== before.meshes.length
    || state.meshes.some((mesh, i) => mesh.id !== before.meshes[i].id))) {
    return { ok: false, error: '当前模型已切换或正在重新加载', state };
  }
  if (command.action === 'snapshot') {
    const snapshot = handle.snapshotData();
    if (!snapshot) return { ok: false, error: '视口截图失败' };
    return { ok: true, snapshot, state };
  }
  return { ok: true, state };
}
