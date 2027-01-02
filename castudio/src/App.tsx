import { recordPublication, reviewParameters, type LocalPublication, type ParameterContext, type ParameterEdits } from './parameter-review';
import { readConversationRecord, type RecordTarget } from './conversation-record';
import { choosePreview, PreviewSelection } from './scene/preview-file';
import { readHostTheme } from './host-theme';
import type { CSSProperties } from 'react';
import { notebookModel, ParametricPanel } from './components/ParametricPanel';
import { StructuralPanel } from './components/StructuralPanel';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Camera, Check, ChevronDown, Circle, Code2, Columns2, FileCode2, FilePlus2, FolderOpen, Grid2X2, History, Layers3, LoaderCircle, Maximize, MessageSquare, MoreHorizontal, MousePointer2, Package, PanelRight, Play, Plus, Save, ScanLine, Scissors, Scan, Sparkles, Spline, Square, Terminal, Workflow, X } from 'lucide-react';
import type { Artifact, BuildRun, Part, Plugin, Project, StudioEvent } from '../shared/types';
import { api, request as apiRequest } from './api';
import { Viewport, type ViewMemory, type ViewportHandle } from './components/Viewport';
import { applyViewportCommand, buildViewportState, type ViewportBridgeDeps, type ViewportCommandResult } from './viewport-bridge';
import type { ViewportCommand, ViewportPanel, ViewportPart } from '../shared/viewport';
import { tr } from '../shared/i18n';
import { PartSwitcher } from './components/PartSwitcher';
import { AssemblyPanel, modelVersion } from './components/AssemblyPanel';
import { ModelTree } from './components/ModelTree';
import { ReviewPanel } from './components/ReviewPanel';
import { ThermalPanel } from './components/ThermalPanel';
import { BuildPanel } from './components/BuildPanel';
import { MeasurementPanel } from './components/MeasurementPanel';
import { CadInspectionPanel } from './components/CadInspectionPanel';
import type { ReviewNote } from '../shared/types';
import type { PreviewState } from './scene/review-selection';
import { SceneInspector } from './components/SceneInspector';
import { PartInspector, type Sections } from './components/PartInspector';
import type { PackageInfo } from './scene/package';
import type { StepQuality } from './scene/step';
import { useMorphing } from './scene/morph';
import { ChangeMarks } from './components/ChangeMarks';
import { ChangePill } from './components/ChangePill';
import { PinnedComparison } from './components/PinnedComparison';
import { HistoryDialog } from './components/HistoryDialog';
import { SelectionProperties } from './components/SelectionProperties';
import { SelectionInspection } from './components/SelectionInspection';
import { FacePins, unlinkPin, type PinLink } from './components/FacePins';
import { SourceEditor } from './components/SourceEditor';
import { Dialog, PluginDialog } from './components/Dialogs';
import type { MeshInfo, Selection, ViewOptions } from './scene/renderer';
import { StageCard, StageContext } from './components/Stage';
import { FeatureReplay } from './components/FeatureReplay';
import { BuildStatusUnknown, checkedRebuildScope, publishAndRefresh, startParameterBuild, waitForBuild, type Rebuild } from './components/ParameterControls';
import { FilePanel, fileLabel, uploadNotice, uploadOpenPath } from './components/FilePanel';
import { ExportMenu } from './components/ExportMenu';
import { Popover, PopoverItem } from './components/Popover';
import { currentModel, modelOrigin, simulationInput } from './components/model-origin';
import { initialLayout, partTargetLabel, setPanel, sizeText, sourceLinkFor, stageRoom, type StageRoom } from './workbench-layout';

function workspaceModelUrl(id: string, file: Artifact) {
  const base = file.path === 'assembly.json' ? api.assemblyUrl(id) + '?' : api.fileUrl(id, file.path) + '&';
  return base + 'v=' + modelVersion(file);
}

const initialOptions: ViewOptions = { edges: true, grid: true, ortho: false, section: 100, explode: 0, mode: 'component' };
function ToolButton({ label, active, onClick, children }: { label: string; active?: boolean; onClick: () => void; children: React.ReactNode }) { return <button className={`tool-button ${active ? 'active' : ''}`} title={label} aria-label={label} aria-pressed={active} onClick={onClick}>{children}</button>; }
export default function App() {
  const [embedding] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    return { enabled: query.get('embedded') === '1', nativeHarness: query.get('harness') === 'dsh', projectId: query.get('project'), client: query.get('client'), theme: query.get('theme') === 'dark' ? 'dark' : 'light' };
  });
  const [projectError, setProjectError] = useState('');
  // A reload keeps the same WindowProxy. Tag messages with this page and its owning session.
  const [messageScope] = useState(() => ({
    page: crypto.getRandomValues(new Uint32Array(4)).join('-'), sessionId: embedding.client ?? undefined,
  }));
  const { page } = messageScope;
  // Hiding a retained host tab does not change document.visibilityState inside the frame.
  const [visible, setVisibleInHost] = useState(() => !embedding.enabled || new URLSearchParams(window.location.search).get('hostVisibility') !== '1');
  const parameterContext = useRef<ParameterContext | null>(null);
  const localPublication = useRef<LocalPublication | undefined>(undefined);
  type Open = RecordTarget & { projectId: string; sessionId: string; seq: number; page: string; part?: string; path?: string; revision?: string | null; readOnly?: boolean; compare?: string };
  const [record, setRecord] = useState<{ request: Open; name: string; result: Awaited<ReturnType<typeof readConversationRecord>> }>();
  const [requested, setRequested] = useState<Open>();
  const latest = useRef(0);
  const [pinned, setPinned] = useState<{ request: Open; name: string; url?: string; file?: string; version?: number; before?: { url: string; name: string; version: number } }>();
  const [opened, setOpened] = useState<Open>();
  const [preference, setPreference] = useState(() => localStorage.getItem('castudio.appearance') ?? 'system');
  const [embeddedTheme, setEmbeddedTheme] = useState<'light' | 'dark'>(embedding.theme === 'dark' ? 'dark' : 'light');
  useEffect(() => {
    if (embedding.enabled) return;
    const media = matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setEmbeddedTheme(preference === 'dark' || (preference === 'system' && media.matches) ? 'dark' : 'light');
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [preference, embedding.enabled]);
  const [hostTheme, setHostTheme] = useState<Record<string, string>>({});
  const viewportAppearance = {
    background: hostTheme['--embed-surface'] ?? (embeddedTheme === 'dark' ? '#18181a' : '#f5f5f5'),
    dark: embeddedTheme === 'dark',
  };
  useEffect(() => {
    if (!embedding.enabled) return;
    const onHostMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || window.parent === window || event.data?.projectId !== embedding.projectId) return;
      const parentOrigin = document.referrer ? new URL(document.referrer).origin : 'null';
      if (parentOrigin !== 'null' && event.origin !== parentOrigin) return;
      if (event.data.type === 'castudio:visibility' && event.data.sessionId === embedding.client
        && event.data.page === page && typeof event.data.visible === 'boolean') {
        setVisibleInHost(event.data.visible);
        return;
      }
      if (event.data?.type === 'castudio:check-parameters' && event.data.sessionId === embedding.client
        && event.data.page === page && event.ports[0] && parameterContext.current) {
        reviewParameters(event.ports[0], () => parameterContext.current!, event.data.checkPick === true);
        return;
      }
      if (event.data?.type === 'castudio:theme' && ['light', 'dark'].includes(event.data.theme)) {
        setEmbeddedTheme(event.data.theme);
        setHostTheme(readHostTheme(event.data.tokens));
      }
      // The host's session turn is the only agent run under DSH; while it runs, sources are read-only here.
      if (event.data.type === 'castudio:unlink-pin' && viewKey && typeof event.data.pinId === 'string')
        unlinkPin(viewKey, event.data.pinId);
      if (event.data?.type === 'castudio:busy' && typeof event.data.busy === 'boolean' && event.data.sessionId === embedding.client) {
        setBusy(event.data.busy);
        setStagedPart(!event.data.busy && typeof event.data.stagedPartId === 'string' ? event.data.stagedPartId : undefined);
        const next = new Map<string, {rows:string[];reviewId?:string}>();
        if (Array.isArray(event.data.constraints)) for (const item of event.data.constraints) {
          if (item?.projectId === embedding.projectId && typeof item.partId === 'string' && Array.isArray(item.rows)
            && item.rows.every((row: unknown) => typeof row === 'string')) next.set(item.partId, {rows:item.rows,reviewId:typeof item.reviewId==='string'?item.reviewId:undefined});
        }
        setConfirmedRows(next);
      }
      if (event.data.type === 'castudio:open' && event.data.sessionId === embedding.client && event.data.page === page
        && Number.isSafeInteger(event.data.seq) && event.data.seq > latest.current) {
        latest.current = event.data.seq;
        setRecord(undefined);
        setPinned(undefined);
        setOpened(undefined);
        setRequested(event.data);
      }
    };
    window.addEventListener('message', onHostMessage);
    const parentOrigin = document.referrer ? new URL(document.referrer).origin : 'null';
    window.parent.postMessage({ type: 'castudio:ready', parameterReview: true, ...messageScope, projectId: embedding.projectId }, parentOrigin === 'null' ? '*' : parentOrigin);
    return () => window.removeEventListener('message', onHostMessage);
  }, [embedding.enabled, embedding.projectId, messageScope]);
  const [structuralSource,setStructuralSource]=useState('');
  const [structuralSourceRequest, setStructuralSourceRequest] = useState(0);
  type Workspace = 'model' | 'parametric' | 'structural' | 'thermal';
  const [workspaceMode, setWorkspaceMode] = useState<Workspace>('model');
  const analysis = workspaceMode === 'thermal' || workspaceMode === 'structural';
  const [visited, setVisited] = useState<Workspace[]>(['model']);
  const viewKey = embedding.client && embedding.projectId ? JSON.stringify(['cad-view-v1', embedding.projectId, embedding.client]) : null;
  const [savedView] = useState<{
    partId?: string; path?: string; card: boolean; sections: Sections; options: ViewOptions;
    stance?: import('./scene/renderer').Stance; selection?: Selection['review'];
  } | null>(() => viewKey ? JSON.parse(sessionStorage.getItem(viewKey) ?? 'null') : null);
  const [layout, setLayout] = useState({ ...initialLayout, card: savedView?.card ?? true });
  const stage = useRef<HTMLElement>(null), [room, setRoom] = useState<StageRoom>('wide');
  useLayoutEffect(() => {
    const resized = new ResizeObserver(([entry]) => setRoom(stageRoom(entry.contentRect.width)));
    resized.observe(stage.current!);
    return () => resized.disconnect();
  }, []);
  /** Opening the studio card closes a drawer there is no room for beside it. */
  const changePanel = (panel: ViewportPanel, open: boolean) => setLayout(old => {
    const next = setPanel(old, panel, open);
    return panel === 'properties' && open && room === 'narrow' ? { ...next, drawer: null } : next;
  });
  /** 结构 and 热 open inside the studio card, 参数程序 in the left drawer; the model stays on screen in every mode. */
  const openWorkspace = (mode: Workspace) => {
    setWorkspaceMode(mode); setVisited(old => old.includes(mode) ? old : [...old, mode]);
    if (mode === 'structural' || mode === 'thermal') { setSections({ tree: false, features: false, parameters: false, history: false, analysis: true }); setComparison(false); setLayout(old => ({ card: true, drawer: room === 'narrow' ? null : old.drawer })); }
  };
  // `rootProject` is the CAD project (one per DSH workspace); `project` is the part being worked on, the root itself for `default`.
  const [rootProject, setRootProject] = useState<Project | null>(null), [parts, setParts] = useState<Part[]>([]);
  const [projects, setProjects] = useState<Project[]>([]), [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<Artifact[]>([]), [busy, setBusy] = useState(false);
  const [confirmedRows, setConfirmedRows] = useState(new Map<string, {rows:string[];reviewId?:string}>());
  const [asset, setAsset] = useState<Artifact | null>(null), [reference, setReference] = useState<(Artifact & { revision?: string; revisionLabel?: string }) | null>(null), [comparison, setComparison] = useState(false);
  const [preview, setPreview] = useState<PreviewState | null>(null), [pendingReview, setPendingReview] = useState<ReviewNote | null>(null), [reviewRevision, setReviewRevision] = useState(0);
  const [scenePackage, setScenePackage] = useState<PackageInfo | null>(null);
  const [boundPart, setBoundPart] = useState<string>();
  const [bindingRefresh, setBindingRefresh] = useState(0);
  const [stagedPart, setStagedPart] = useState<string>();
  const targetLabel = partTargetLabel(project?.partId, boundPart, stagedPart);
  useEffect(() => {
    setBoundPart(undefined);
    if (!visible || !rootProject || !embedding.client) return;
    const controller = new AbortController();
    const url = `api/projects/${rootProject.id}/target?selection=1&client=${encodeURIComponent(embedding.client)}`;
    void apiRequest<{ partId: string } | null>(url, { signal: controller.signal }).then(binding => {
      if (!controller.signal.aborted) setBoundPart(binding?.partId);
    }, error => { if (!controller.signal.aborted) notify(error.message); });
    return () => controller.abort();
  }, [visible, rootProject?.id, project?.id, embedding.client, busy, bindingRefresh]);
  /** Reloads the root's part list (with statuses); set by the root event stream. */
  const refreshParts = useRef<(silent?: boolean) => void>(() => {});
  const [previewSelection] = useState(() => new PreviewSelection());
  /** A model to show once the part switch it waits for has reset the page. */
  const pendingOpen = useRef<{ projectId: string; path: string } | null>(null);
  const createdPart = useRef<string | undefined>(undefined);
  const openProject = (next: Project) => {
    // The host may deliver this session's confirmed rows before the initial project fetch resolves.
    if (!embedding.enabled || next.id !== embedding.projectId) setConfirmedRows(new Map());
    setProject(next); setRootProject(next); setParts([]);
  };
  const partRecord = (root: Project, part: Part): Project => part.slug === 'default' ? root : { ...root, partId: part.partId, id: part.id, name: part.name, parentId: root.id, slug: part.slug };
  const currentPart: ViewportPart = project?.slug ? { slug: project.slug, name: project.name } : { slug: 'default', name: parts[0]?.name ?? tr('默认零件', 'Default part') };
  const [meshes, setMeshes] = useState<MeshInfo[]>([]), [picked, setSelection] = useState<Selection | null>(null), [options, setOptions] = useState<ViewOptions>({ ...initialOptions, ...savedView?.options, mode: 'component' });
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const refreshPlugins = useCallback(async () => setPlugins(await api.plugins()), []);
  const [dialog, updateDialog] = useState<'plugins' | 'new' | 'projects' | 'resources' | 'history' | 'scene' | 'reviews' | 'builds' | 'structural' | 'parametric' | 'thermal' | 'measurements' | null>(null), [newName, setNewName] = useState(''), [toast, setToast] = useState('');
  const [geometryTab, setGeometryTab] = useState<'cad' | 'mesh'>('cad');
  const [layer, setLayer] = useState<HTMLDivElement | null>(null), [cards, setCards] = useState<HTMLDivElement | null>(null), [dockedCards, setDockedCards] = useState<HTMLDivElement | null>(null),[values, setValues] = useState<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<HTMLSpanElement | null>(null);
  const [quality, setQuality] = useState<StepQuality>('standard');
  const pinLink = useRef<PinLink>(null);
  const [pinSlot, setPinSlot] = useState<HTMLDivElement | null>(null);
  const [treeRequest, setTreeRequest] = useState(0);
  const [sections, setSections] = useState<Sections>(savedView?.sections ?? { tree: true, parameters: false, features: false, analysis: false, history: false });
  const viewMemory = useRef<ViewMemory>({ parts: new Map() }), cardBody = useRef<HTMLDivElement>(null);
  /** Card scroll position each part was left at. */
  const cardScroll = useRef(new Map<string, number>());
  const leavePart = () => { if (project && cardBody.current) cardScroll.current.set(project.id, cardBody.current.scrollTop); };
  /** Reveal the requested tool while retaining the mounted editor and camera. */
  const setDock = (panel: 'files' | 'source' | 'properties') => {
    if (panel !== 'properties') setWorkspaceMode(old => old === 'parametric' ? 'model' : old);
    changePanel(panel === 'source' ? 'editor' : panel, true);
  };
  /** What an Agent or the user is rebuilding now, and the last finished rebuild for a short while. */
  const [replay, setReplay] = useState<{ id: string; names: string[]; first: boolean; hashes: string[] }>();
  const [liveBuild, setLiveBuild] = useState<BuildRun | null>(null), [doneBuild, setDoneBuild] = useState<BuildRun | null>(null), [operation, setOperation] = useState('');
  const liveRef = useRef<BuildRun | null>(null); liveRef.current = liveBuild;
  // Export needs the outcome even after the transient build notice disappears.
  const [exportRun, setExportRun] = useState<BuildRun | null | 'unavailable'>();
  const [linkedSource, setLinkedSource] = useState<{ model: string; source: string; hash?: string } | null>(null);
  const [sourcePath, setSourcePath] = useState(''), [sourceText, setSourceText] = useState(''), [savedText, setSavedText] = useState('');
  const sourceLoad = useRef(0);
  const sourceScope = useRef<{ partId?: string; baseRevision: string | null } | undefined>(undefined);
  const draftKey = (part: Project) => JSON.stringify(['castudio-draft', embedding.client, part.partId]);
  const view = useRef<ViewportHandle>(null), upload = useRef<HTMLInputElement>(null);
  const currentProject = useRef<string>(''), assetRef = useRef<Artifact | null>(null);
  // Consecutive file responses can arrive before React commits the first render.
  const commitAsset = useCallback((next: Artifact | null) => {
    assetRef.current = next;
    setAsset(next);
  }, []);
  const projectEpoch = useRef(0), fileRequest = useRef(0), appliedFileRequest = useRef(0);
  const [hint, setHint] = useState<{ picked: Selection; enriched: Selection }>();
  const selection = hint && hint.picked === picked ? hint.enriched : picked;
  const viewportLive = useRef<{ workspace: Workspace; modelPath: string | null; demo: boolean; preview: PreviewState | null; previewCurrent: boolean; meshes: MeshInfo[]; selection: Selection | null; options: ViewOptions; part?: ViewportPart }>({ workspace: 'model', modelPath: null, demo: false, preview: null, previewCurrent: false, meshes: [], selection: null, options: initialOptions });
  const handledViewportCommands = useRef<Set<string>>(new Set()), viewportCommandQueue = useRef<Promise<void>>(Promise.resolve());
  const notify = (text: string) => setToast(text);
  const postWorkspaceMessage = useCallback((type: 'castudio:selection' | 'castudio:draft' | 'castudio:part-deleted', data: Record<string, unknown>, transfer: MessagePort[] = []) => {
    if (!embedding.enabled || !project || window.parent === window) return;
    // Electron file origins are opaque; the host checks this frame's source, origin and project.
    const parentOrigin = document.referrer ? new URL(document.referrer).origin : 'null';
    // The host knows the root project only; the part travels inside the selection.
    window.parent.postMessage({ ...data, type, projectId: project.parentId ?? project.id, ...messageScope }, parentOrigin === 'null' ? '*' : parentOrigin, transfer);
  }, [embedding.enabled, project?.id, project?.parentId, messageScope]);
  const pendingQuote = useRef<MessagePort | null>(null);
  useEffect(() => () => { pendingQuote.current?.close(); pendingQuote.current = null; }, [project?.id, project?.partId]);
  // Only an explicit quote sends source excerpts, and only a successful insertion creates a pin.
  const quoteSelection = () => {
    if (!selection || !asset || !project || !geometryReady || pendingQuote.current) return;
    if (!embedding.enabled || window.parent === window) { notify(tr('请在桌面工作区中使用设计对话。', 'Use the design chat in the desktop workspace.')); return; }
    const revision = selection.regionContext?.revision;
    if (revision && (revision !== part?.currentRevision || !part.formats?.includes(asset.path))) {
      notify(tr('模型版本已变化，请等待更新后重新选择', 'The model changed. Select again after the update.'));
      return;
    }
    const face = selection.cadFace;
    const pinId = face ? pinLink.current?.currentId ?? crypto.randomUUID() : undefined;
    const { port1, port2 } = new MessageChannel();
    pendingQuote.current = port1;
    const finish = (applied: boolean) => {
      port1.close();
      if (pendingQuote.current !== port1) return;
      pendingQuote.current = null;
      if (applied && pinId && viewportLive.current.selection?.cadFace === face) pinLink.current?.add(pinId);
      notify(applied ? tr('选区已添加到对话', 'Selection added to chat') : tr('未能确认选区已添加，请检查输入框后重试', 'Could not confirm insertion. Check the chat input and retry.'));
    };
    const timeout = setTimeout(() => finish(false), 5000);
    port1.onmessage = event => { clearTimeout(timeout); finish(event.data?.applied === true); };
    postWorkspaceMessage('castudio:selection', { selection: { ...selection, pinId, file: asset.path, isDemo: false,
      part: currentPart.slug, partId: project.partId, revision: revision ?? null, identity: preview?.identity } }, [port2]);
  };
  const appendConversationContext = (text: string) => {
    if (!embedding.enabled) { notify(tr("请在桌面工作区中使用设计对话。", 'Use the design chat in the desktop workspace.')); return false; }
    postWorkspaceMessage('castudio:draft', { text, selection: selection && asset ? { ...selection, file: asset.path, isDemo: false, part: currentPart.slug } : null });
    return true;
  };
  const parameterEdits = useRef<ParameterEdits>({ dirty: false, working: false });
  const [editorDirty, setEditorDirty] = useState(false);
  const trackParameterEdits = useCallback((state: ParameterEdits) => { parameterEdits.current = state; setEditorDirty(state.dirty); }, []);
  const sliderEdits = useRef<ParameterEdits>({ dirty: false, working: false });
  const [sliderDirty, setSliderDirty] = useState(false);
  const trackSliders = useCallback((state: ParameterEdits) => { sliderEdits.current = state; setSliderDirty(state.dirty); }, []);
  const [building, setBuilding] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [publicationRefresh, setPublicationRefresh] = useState(0);
  const operationBusy = useRef(false);
  operationBusy.current = !!building || restoring || dialog === 'history';
  const partLocked = () => operationBusy.current || parameterEdits.current.working || sliderEdits.current.working;
  const waitForPart = () => tr('正在构建、提交参数或查看历史，请稍后再试。', 'Finish the build, parameter update or history review first.');
  const thermalUnsaved = useRef(false);
  /** What a part switch would lose, as a phrase; empty when nothing is unsaved. Switching remounts every page, so the source, the thermal case and build parameters all go. */
  const unsavedWork = () => [sourceText !== savedText && tr('源码', 'source'), thermalUnsaved.current && tr('热仿真工况', 'thermal load case'), (parameterEdits.current.dirty || sliderEdits.current.dirty) && tr('参数', 'parameters')].filter(Boolean).join(tr('、', ', '));
  /** Unsaved edits are never dropped silently: `proceed` runs now, or after the user confirms in the inline bar. */
  const [pendingDiscard, setPendingDiscard] = useState<{ text: string; proceed: () => void } | null>(null);
  const confirmDiscard = (dirty: boolean, text: string, proceed: () => void) => { if (dirty) setPendingDiscard({ text, proceed }); else proceed(); };
  const projectCreation = useRef(0);
  const setDialog = (next: typeof dialog) => {
    if (next !== 'new') projectCreation.current++;
    if (dialog === 'builds' && next !== 'builds') {
      if (parameterEdits.current.working) { notify(tr('正在保存或提交参数，请稍候。', 'Saving or submitting parameters. Please wait.')); return; }
      if (parameterEdits.current.dirty) { setPendingDiscard({ text: tr('参数有未保存修改，离开会丢弃这些修改。', 'Parameters have unsaved changes. Leaving will discard them.'), proceed: () => { trackParameterEdits({ dirty: false, working: false }); setDialog(next); } }); return; }
    }
    if (next === 'parametric' || next === 'structural' || next === 'thermal') { openWorkspace(next); updateDialog(null); return; }
    updateDialog(next);
  };
  useEffect(() => { if (dialog !== 'projects') return; let live = true; void api.projects().then(list => { if (live) setProjects(list); }).catch(e => { if (live) notify(e.message); }); return () => { live = false; }; }, [dialog]);
  useEffect(() => { if (dialog === 'plugins') void refreshPlugins().catch(e => notify(e.message)); }, [dialog, refreshPlugins]);
  const refreshGlobal = useCallback(async () => {
    setProjects(await api.projects());
  }, [embedding.nativeHarness]);
  const initializing = visible && !rootProject;
  useEffect(() => {
    if (!initializing) return;
    let live = true;
    void (async () => {
      try {
        const list = await api.projects();
        if (!live) return;
        const requested = list.find(p => p.id === (embedding.projectId || (!embedding.enabled && localStorage.getItem('pi-studio-project'))));
        if (embedding.enabled && !requested) throw new Error(tr('未找到指定项目，请在桌面端重新选择项目。', 'Project not found. Select the project again in the desktop app.'));
        const selected = requested || list[0] || await api.createProject('我的第一个设计');
        if (!live) return;
        // A conversation opens on the part it modifies; the last viewed part keeps its file and camera.
        const binding = embedding.client ? await apiRequest<{ partId: string } | null>(`api/projects/${selected.id}/target?selection=1&client=${encodeURIComponent(embedding.client)}`) : null;
        if (!live) return;
        const rows = binding || savedView?.partId ? await api.parts(selected.id) : [];
        if (!live) return;
        const saved = rows.find(p => p.partId === savedView?.partId), previous = rows.find(p => p.partId === binding?.partId) ?? saved;
        openProject(selected); setProjects(list.length ? list : [selected]);
        if (previous && !latest.current) {
          setProject(partRecord(selected, previous));
          if (previous === saved && savedView?.path) pendingOpen.current = { projectId: previous.id, path: savedView.path };
          if (previous === saved && savedView?.stance) viewMemory.current.restored = { part: previous.id, file: savedView.path, stance: savedView.stance };
        }
        await refreshGlobal();
      } catch (e) { if (live) { const message = (e as Error).message; setProjectError(message); notify(message); } }
    })();
    return () => { live = false; };
  }, [initializing, embedding, refreshGlobal]);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(''), 7000); return () => clearTimeout(timer); }, [toast]);
  const selectModel = (file: Artifact) => {
    previewSelection.select();
    commitAsset(file);
  };
  const refreshFiles = useCallback(async (id: string) => {
    if (currentProject.current !== id) return;
    const epoch = projectEpoch.current, request = ++fileRequest.current, selected = previewSelection.capture();
    const incoming = await api.files(id);
    if (currentProject.current !== id || epoch !== projectEpoch.current || request < appliedFileRequest.current) return;
    appliedFileRequest.current = request;
    setFiles(incoming);
    if (!selected()) return incoming;
    const exact = previewSelection.resolve(incoming);
    const current = assetRef.current;
    const next = exact ?? (current && incoming.find(f => f.kind === 'model' && f.path === current.path)) ?? choosePreview(incoming) ?? null;
    if (next?.path !== current?.path || (next && current && modelVersion(next) !== modelVersion(current))) commitAsset(next);
    return incoming;
  }, [previewSelection, commitAsset]);

  /** Viewport commands arrive on the root project's event stream whichever part is shown; replies go to the root too. */
  const viewportDepsRef = useRef<() => ViewportBridgeDeps>(null!);
  const handleViewportCommand = useCallback((rootId: string, data: Record<string, unknown>) => {
    const commandId = String(data.id || ''), expiresAt = Number(data.expiresAt || 0);
    // Another session's workbench shares this project's event stream: act only on commands addressed to this instance.
    const target = typeof data.client === 'string' ? data.client : '';
    if (target !== (embedding.client || 'main')) return;
    if (!commandId || expiresAt < Date.now() || handledViewportCommands.current.has(commandId)) return;
    handledViewportCommands.current.add(commandId);
    if (handledViewportCommands.current.size > 50) { const oldest = handledViewportCommands.current.values().next().value; if (oldest !== undefined) handledViewportCommands.current.delete(oldest); }
    const command = data.command as ViewportCommand;
    viewportCommandQueue.current = viewportCommandQueue.current.then(async () => {
      const result = await applyViewportCommand(command, viewportDepsRef.current()).catch((error): ViewportCommandResult => ({ ok: false, error: (error as Error).message }));
      await fetch(`api/projects/${encodeURIComponent(rootId)}/viewport/results/${encodeURIComponent(commandId)}?client=${encodeURIComponent(embedding.client || 'main')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) }).catch(() => {});
    });
  }, [embedding.client]);
  // One root stream for the whole project session: viewport commands and part changes are addressed to the root,
  // and a fresh EventSource has no replay, so reopening it on every part switch could drop a command.
  const rootStream = useRef<EventSource | null>(null);
  useLayoutEffect(() => {
    const rootId = rootProject?.id;
    if (!visible || !rootId) return;
    let live = true, sequence = 0;
    const loadParts = (silent = false) => {
      const request = ++sequence;
      void api.parts(rootId).then(list => { if (live && request === sequence) setParts(list); }).catch(e => { if (live && request === sequence && !silent) notify((e as Error).message); });
    };
    loadParts(); refreshParts.current = loadParts;
    const events = new EventSource(`api/projects/${rootId}/events`);
    rootStream.current = events;
    events.onopen = () => { if (live) loadParts(true); };
    events.onmessage = event => {
      if (!live) return;
      const payload = JSON.parse(event.data) as StudioEvent;
      if (payload.type === 'viewport_command') handleViewportCommand(rootId, payload.data);
      if (payload.type === 'parts_changed') loadParts();
      if (payload.type === 'target_changed') setBindingRefresh(n => n + 1);
      if (payload.type === 'artifacts_changed' && currentProject.current !== rootId && assetRef.current?.path === 'assembly.json')
        void refreshFiles(currentProject.current).catch(e => { if (live) notify(e.message); });
    };
    return () => { live = false; refreshParts.current = () => {}; rootStream.current = null; events.close(); };
  }, [visible, rootProject?.id, handleViewportCommand, refreshFiles]);
  const acknowledge = (req: Open, error?: string, closed = false) => {
    if (req.seq !== latest.current) return;
    const origin = document.referrer ? new URL(document.referrer).origin : 'null';
    window.parent.postMessage({ ...req, type: 'castudio:opened', error, closed }, origin === 'null' ? '*' : origin);
  };
  const dirtyNow = useRef(unsavedWork);
  dirtyNow.current = unsavedWork;
  useEffect(() => {
    if (!visible || !rootProject || !requested || !project) return;
    const req = requested;
    const selected = previewSelection.capture();
    let live = true;
    const active = () => live && latest.current === req.seq;
    const show = async () => {
      const row = (await api.parts(rootProject.id)).find(p => p.slug === (req.part ?? 'default'));
      if (!active()) return;
      if (!row || (req.partId && req.partId !== row.partId)) throw new Error(tr('原零件已失效，请重新选择', 'The original part is no longer available. Select it again'));
      if (req.workspace) {
        const result = await readConversationRecord(row, req);
        if (!active()) return;
        setRecord({ request: req, name: row.name, result });
        acknowledge(req);
        return;
      }
      if (req.readOnly) {
        if (!req.partId || req.revision === undefined) throw new Error(tr('引用缺少身份或修订', 'The reference is missing its identity or revision'));
        if (req.revision === null) {
          setPinned({ request: req, name: row.name });
          acknowledge(req);
          return;
        }
        const base = 'api/projects/' + encodeURIComponent(row.id);
        const list = await apiRequest<{ id: string; formats: string[] }[]>(base + '/publications');
        if (!active()) return;
        const published = (revision: string) => {
          const at = list.findIndex(p => p.id === revision), formats = list[at]?.formats ?? [];
          const name = formats.find(path => /\.(step|stp)$/i.test(path)) ?? formats.find(path => /\.(glb|stl|obj|scadpkg)$/i.test(path));
          if (!name) throw new Error(tr('原修订不可用或没有可预览模型', 'The original revision is unavailable or has no previewable model'));
          return { name, version: list.length - at, url: base + '/history/' + encodeURIComponent(revision) + '/file?path=' + encodeURIComponent(name) };
        };
        const { name: file, url, version } = published(req.revision);
        setPinned({ request: req, name: row.name, file, url, version, ...(req.compare && { before: published(req.compare) }) });
        return;
      }
      if (req.revision !== undefined && req.revision !== (row.currentRevision ?? null)) throw new Error(tr('目标修订已更新，请重新选择', 'The target revision has changed. Select it again'));
      const file = req.path ? (await api.files(row.id)).find(f => f.kind === 'model' && f.path === req.path) : undefined;
      if (!active()) return;
      if (!selected()) throw new Error(tr('当前模型已切换', 'The current model has changed'));
      if (req.path && !file) throw new Error(tr('模型文件已失效', 'The model file is no longer available'));
      if (row.id !== project.id || (file && file.path !== assetRef.current?.path)) {
        if (partLocked()) throw new Error(waitForPart());
        if (row.id !== project.id ? dirtyNow.current() : sliderEdits.current.dirty) throw new Error(tr('请先保存当前零件的修改', 'Save the changes to the current part first'));
      }
      if (row.id !== project.id) {
        pendingOpen.current = file ? { projectId: row.id, path: file.path } : null;
        setProject(partRecord(rootProject, row));
      } else if (file) { selectModel(file); }
      openWorkspace('model');
      setRequested(undefined);
      setOpened(req);
    };
    void show().catch(error => { if (active()) acknowledge(req, error.message); })
      .finally(() => { if (active()) setRequested(undefined); });
    return () => { live = false; };
  }, [visible, requested, rootProject, project]);
  useEffect(() => {
    if (!opened || opened.projectId !== rootProject?.id || currentPart.slug !== (opened.part ?? 'default') || (opened.path && opened.path !== asset?.path)) return;
    acknowledge(opened);
    setOpened(undefined);
  }, [opened, currentPart.slug, asset?.path]);
  const switchPart = (slug: string) => {
    const part = parts.find(p => p.slug === slug);
    if (!rootProject || !part || part.id === project?.id) return;
    if (partLocked()) { notify(waitForPart()); return; }
    const lost = unsavedWork();
    confirmDiscard(!!lost, tr(`${lost}有未保存修改，切换到零件 ${part.name} 会丢弃这些修改。`, `Unsaved changes (${lost}) will be discarded if you switch to part ${part.name}.`), () => { if (partLocked()) { notify(waitForPart()); return; } trackParameterEdits({ dirty: false, working: false }); leavePart(); setProject(partRecord(rootProject, part)); });
  };
  // The card of a part opened again is back where it was once its model is shown.
  const shownPart = meshes.length ? project?.id : undefined;
  useEffect(() => { if (shownPart && cardBody.current) cardBody.current.scrollTop = cardScroll.current.get(shownPart) ?? 0; }, [shownPart]);
  /** Keep failed submissions in the naming field with the server's reason. */
  const createPart = async (name: string) => {
    if (!rootProject) return false;
    const epoch = projectEpoch.current;
    try {
      const part = await api.createPart(rootProject.id, name);
      if (epoch !== projectEpoch.current) return true;
      refreshParts.current();
      const lost = dirtyNow.current();
      if (currentProject.current !== project?.id || partLocked()) { notify(tr('已保留当前零件，未自动切换', 'Kept the current part open')); return true; }
      if (lost) notify(tr(`已创建零件 ${part.name}；${lost}有未保存修改，未自动切换`, `Created part ${part.name}. Unsaved changes (${lost}), so it was not opened`));
      else {
        createdPart.current = part.partId;
        leavePart();
        setProject(partRecord(rootProject, part));
      }
      return true;
    } catch (e) { return (e as Error).message; }
  };
  /** Both resolve to an error message for the switcher to show inline, or null on success. */
  const renamePart = async (slug: string, name: string) => {
    if (!rootProject) return tr('项目尚未打开', 'No project is open');
    const epoch = projectEpoch.current;
    try {
      const part = await api.renamePart(rootProject.id, slug, name);
      if (epoch !== projectEpoch.current) return null;
      refreshParts.current();
      if (project?.slug === slug) setProject(old => old?.id === part.id && old.partId === part.partId ? { ...old, name: part.name } : old);
      notify(tr(`已重命名为 ${part.name}`, `Renamed to ${part.name}`));
      return null;
    } catch (e) { return (e as Error).message; }
  };
  /** Keep the current part and its drafts until the confirmed identity has moved to trash. */
  const deletePart = async (slug: string, partId?: string) => {
    const part = parts.find(p => p.slug === slug);
    if (!rootProject || !part) return tr('零件不存在', 'Part does not exist');
    if (part.partId !== partId) return tr('零件已变化，请重新选择', 'The part has changed. Select it again.');
    const epoch = projectEpoch.current;
    const isCurrent = project?.id === part.id;
    const run = async () => {
      if (epoch !== projectEpoch.current) return tr('零件已切换，请重新选择', 'The current part changed. Select it again.');
      if (isCurrent && partLocked()) return waitForPart();
      try {
        const result = await api.deletePart(rootProject.id, slug, partId);
        postWorkspaceMessage('castudio:part-deleted', { partId, part: slug });
        if (epoch !== projectEpoch.current) return null;
        if (isCurrent) {
          trackParameterEdits({ dirty: false, working: false });
          trackSliders({ dirty: false, working: false });
          setProject(rootProject);
        }
        refreshParts.current();
        notify(tr(`已删除零件 ${part.name}，文件夹已移到 ${result.trash}`, `Deleted part ${part.name}; its folder was moved to ${result.trash}`));
        return null;
      } catch (e) { return (e as Error).message; }
    };
    if (!isCurrent) return run();
    if (partLocked()) return waitForPart();
    const lost = unsavedWork();
    if (!lost) return run();
    confirmDiscard(true, tr(`${lost}有未保存修改，删除当前零件 ${part.name} 会丢弃这些修改。`, `Unsaved changes (${lost}) will be discarded if you delete the current part ${part.name}.`), () => void run().then(error => { if (error) notify(error); }));
    return null;
  };
  /** The `open` viewport command: switch part when asked, then show `path` once that part's files load. */
  const openModel = async (path: string, slug?: string): Promise<string | null> => {
    if (!rootProject || !project) return '项目尚未打开';
    const selected = previewSelection.capture();
    let target = project;
    if (slug !== undefined && slug !== currentPart.slug) {
      let list = parts;
      if (!list.some(p => p.slug === slug)) { list = await api.parts(rootProject.id); if (!selected()) return '当前零件或模型已切换'; }
      const part = list.find(p => p.slug === slug);
      if (!part) return `项目中没有零件 ${slug}`;
      const lost = unsavedWork();
      if (lost) return `工作台的${lost}有未保存修改，不能切换零件；请让用户先保存`;
      target = partRecord(rootProject, part);
    }
    const file = (await api.files(target.id)).find(f => f.path === path);
    const where = target.slug ? `零件 ${target.slug}（parts/${target.slug}/）` : '默认零件（工作区根目录）';
    if (!file) return `${where}中没有文件 ${path}`;
    if (!selected()) return '当前零件或模型已切换';
    if (target.id !== project.id || path !== assetRef.current?.path) {
      if (partLocked()) return waitForPart();
      if (target.id !== project.id ? dirtyNow.current() : sliderEdits.current.dirty) return '当前零件有未保存修改';
    }
    if (file.kind !== 'model') return `${path} 不是可在查看器中显示的模型`;
    openWorkspace('model');
    if (target.id !== project.id) { pendingOpen.current = { projectId: target.id, path }; setProject(target); }
    else { selectModel(file); }
    return null;
  };
  const showPreview = (id: string, path: string) => {
    if (currentProject.current !== id) return;
    previewSelection.select(path);
    // Refresh callbacks and artifact events can overlap; the exact requested path survives either response.
    void refreshFiles(id).catch(e => notify((e as Error).message));
  };
  useLayoutEffect(() => {
    if (!project) return;
    projectEpoch.current++;
    setRecord(undefined); setPinned(undefined); setPendingDiscard(null); updateDialog(null); setHint(undefined); setToast('');
    setOpened(old => old?.projectId === (project.parentId ?? project.id) && (old.part ?? 'default') === (project.slug ?? 'default') ? old : undefined);
    const newlyOpened = createdPart.current && createdPart.current === project.partId;
    createdPart.current = undefined;
    if (newlyOpened) notify(tr(`已创建零件 ${project.name}`, `Created part ${project.name}`));
    if (embedding.enabled) {
      const origin = document.referrer ? new URL(document.referrer).origin : 'null';
      const scope = { ...messageScope, projectId: project.parentId ?? project.id };
      window.parent.postMessage({ type: 'castudio:part-changed', ...scope }, origin === 'null' ? '*' : origin);
      if (newlyOpened) window.parent.postMessage({ type: 'castudio:part-created', ...scope, partId: project.partId, part: project.slug }, origin === 'null' ? '*' : origin);
    }
    setFiles([]); setMeshes([]); setScenePackage(null); setStructuralSource(''); previewSelection.select();
    if (pendingOpen.current?.projectId === project.id) { previewSelection.select(pendingOpen.current.path); pendingOpen.current = null; }
    const id = project.id; localStorage.setItem('pi-studio-project', project.parentId ?? id); currentProject.current = id; setPendingReview(null); setPreview(null); setLiveBuild(null); setDoneBuild(null); setOperation(''); setComparison(false); commitAsset(null); setReference(null); setSelection(null); setSourcePath(''); setSourceText(''); setSavedText('');
    sourceLoad.current++;
    sourceScope.current = undefined;
    const draft = embedding.client && project.partId && sessionStorage.getItem(draftKey(project));
    if (draft) {
      const saved = JSON.parse(draft);
      setSourcePath(saved.path); setSourceText(saved.text); setSavedText(saved.base);
      sourceScope.current = saved.scope;
      setDock('source');
    }
    // Under DSH the host reports busy only when it changes, so a part switch must keep the last value.
    if (!embedding.nativeHarness) setBusy(false);
    setReplay(undefined);
    return () => { projectEpoch.current++; currentProject.current = ''; };
  }, [project?.id, project?.partId, embedding.nativeHarness]);
  // Suspend network work separately from resetting a part and its local edits.
  useLayoutEffect(() => {
    if (!visible || !project || !rootStream.current) return;
    const id = project.id;
    let live = true, operationTimer: ReturnType<typeof setTimeout>;
    setOperation('');
    let replayed = '', features = '', buildRequest = 0;
    setExportRun(undefined);
    const showBuild = (run: BuildRun) => {
      setExportRun(run);
      if (run.state !== 'succeeded') setReplay(undefined);
      // A chat candidate can still fail review or be superseded. Only the publication changes its viewport.
      else if (!embedding.nativeHarness && !run.publishedRevision && run.featurePreview?.length && replayed !== run.id && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        replayed = run.id;
        const first = !view.current?.engine()?.size(), names = run.featurePreview.join('\n');
        // A change that keeps every feature, such as a parameter edit, grows out of the model on screen instead of replaying its construction.
        if (first || names !== features) setReplay({ id: run.id, names: run.featurePreview, first, hashes: run.artifacts.map(file => file.hash) });
        features = names;
      }
      // A published build stays the running change until its model is on screen; the file event may come later.
      if (run.publishedRevision || ['failed', 'interrupted', 'cancelled'].includes(run.state)) setDoneBuild(run);
      if (run.state === 'cancelled' || run.state === 'failed' || run.state === 'interrupted' || run.publishedRevision) setLiveBuild(old => old?.id === run.id ? null : old);
      else { setDoneBuild(null); setLiveBuild(run); }
    };
    void refreshFiles(id).catch(e => { if (live) notify(e.message); });
    void api.builds(id).then(runs => {
      if (live && !buildRequest) setExportRun(runs[0] ?? null);
      features ||= runs.find(r => r.state === 'succeeded' && r.featurePreview)?.featurePreview?.join('\n') ?? '';
      const run = runs.find(r => r.state === 'running' || r.state === 'preparing');
      if (live && !buildRequest) {
        if (run) showBuild(run);
        else setLiveBuild(null);
      }
    }, () => { if (live && !buildRequest) setExportRun('unavailable'); });
    const shared = id === rootProject?.id;
    const events = shared ? rootStream.current : new EventSource(`api/projects/${id}/events`);
    const receive = (event: MessageEvent) => {
      if (!live) return; const payload = JSON.parse(event.data) as StudioEvent, data = payload.data;
      if (['annotations_changed', 'artifacts_changed', 'history_changed'].includes(payload.type)) setReviewRevision(n => n + 1);
      let resolvingArchive = false;
      if (payload.type === 'artifacts_changed' && typeof data.open === 'string' && (!data.client || data.client === embedding.client)) {
        const path = data.open;
        if (path.startsWith('parametric/exports/')) {
          resolvingArchive = true;
          previewSelection.select();
          const selected = previewSelection.capture();
          void apiRequest<{ archive: string; formats: string[] }[]>(`api/projects/${id}/publications`).then(([current]) => {
            if (!live || !selected()) return;
            const alias = notebookModel(path, current);
            if (alias) previewSelection.select(alias);
          }, e => { if (live && selected()) notify(e.message); }).then(() => {
            if (live) return refreshFiles(id);
          }).catch(e => { if (live) notify(e.message); });
        } else previewSelection.select(path);
        if (data.open === 'assembly.json') setComparison(false);
        // The new version replaces the model in place, so an analysis or a drawer the user has open stays open.
        if (liveRef.current?.state === 'succeeded') { setDoneBuild(liveRef.current); setLiveBuild(null); }
      }
      if (payload.type === 'build_changed' && typeof data.id === 'string') {
        const sequence = ++buildRequest;
        setExportRun(undefined);
        void apiRequest<BuildRun>(`api/projects/${id}/builds/${data.id}`).then(run => { if (live && sequence === buildRequest) showBuild(run); },
          () => { if (live && sequence === buildRequest) setExportRun('unavailable'); });
      }
      if (payload.type === 'parametric_changed') { clearTimeout(operationTimer); setOperation(String(data.operation ?? '')); if (data.operation && data.operation !== 'publish') operationTimer = setTimeout(() => setOperation(''), 4000); }
      if (payload.type === 'thermal_changed') refreshParts.current();
      if (!resolvingArchive && (payload.type === 'artifacts_changed' || payload.type === 'run_end'))
        void refreshFiles(id).catch(e => { if (live) notify(e.message); });
      // A part's files decide its `published` status in the part switcher.
      if (payload.type === 'artifacts_changed') refreshParts.current();
    };
    // The server watches the workspace and emits artifacts_changed; a (re)connect may have missed events, so refetch once.
    const catchUp = () => { if (live) void refreshFiles(id).catch(() => {}); };
    events.addEventListener('message', receive);
    events.addEventListener('open', catchUp);
    return () => {
      live = false;
      clearTimeout(operationTimer);
      // Invalidate pending reads even if the same part resumes before they finish.
      appliedFileRequest.current = ++fileRequest.current;
      events.removeEventListener('message', receive);
      events.removeEventListener('open', catchUp);
      if (!shared) events.close();
    };
  }, [visible, rootProject?.id, project?.id, project?.partId, refreshFiles, embedding.nativeHarness, handleViewportCommand]);
  const conversionCurrent = previewSelection.capture();
  const doUpload = async (file: File) => {
    if (!project) return;
    const epoch = projectEpoch.current, selected = previewSelection.capture();
    try {
      notify(tr(`正在导入 ${file.name}…`, `Importing ${file.name}…`));
      const result = await api.upload(project.id, file);
      if (epoch !== projectEpoch.current) return;
      const list = await refreshFiles(project.id);
      if (epoch !== projectEpoch.current) return;
      if (selected() && list) {
        const imported = list.find(f => f.path === uploadOpenPath(result));
        if (imported?.kind === 'model') selectModel(imported);
        else setDock('files');
      }
      notify(uploadNotice(result));
    } catch (e) { if (epoch === projectEpoch.current) notify((e as Error).message); }
  };
  const saveOpenSource = async () => {
    if (!project || !sourcePath) return;
    const scope = sourceScope.current, epoch = projectEpoch.current;
    try {
      await api.saveSource(project.id, sourcePath, sourceText, savedText, scope);
      if (epoch !== projectEpoch.current || scope !== sourceScope.current) return;
      setSavedText(sourceText);
      notify(tr('源码已保存；点「构建」后查看器才会更新', 'Source saved. Click Build to update the viewer'));
    } catch (e) { if (epoch === projectEpoch.current && scope === sourceScope.current) notify((e as Error).message); }
  };
  const openSource = (file: Artifact) => {
    if (sourcePath === file.path && sourceText !== savedText) { setDock('source'); return; }
    confirmDiscard(sourceText !== savedText, tr(`源码有未保存修改，打开 ${file.name} 会丢弃这些修改。`, `The source has unsaved changes. Opening ${file.name} will discard them.`), () => void loadSource(file));
  };
  const loadSource = async (file: Pick<Artifact, 'path'>, reveal = true) => {
    if (!project || !rootProject) return;
    const seq = ++sourceLoad.current, before = sourceNow.current;
    try {
      const row = (await api.parts(rootProject.id)).find(p => p.id === project.id);
      if (sourceLoad.current !== seq) return;
      if (!row || row.partId !== project.partId) throw new Error(tr('零件身份已变化，请重新打开', 'The part identity has changed. Open it again'));
      const text = await api.source(project.id, file.path);
      if (sourceLoad.current !== seq || currentProject.current !== project.id || sourceNow.current !== before) return;
      sourceScope.current = { partId: row.partId, baseRevision: row.currentRevision ?? null };
      setSourcePath(file.path); setSourceText(text); setSavedText(text); if (reveal) setDock('source');
    } catch (e) { if (sourceLoad.current === seq) notify((e as Error).message); }
  };
  // An edit made in the conversation shows in the open source at once; unsaved local edits are never replaced.
  const sourceNow = useRef(sourceText); sourceNow.current = sourceText;
  const part = parts.find(p => p.id === project?.id && p.partId === project.partId);
  const openSourceFile = files.find(f => f.path === sourcePath);
  useEffect(() => { if (openSourceFile && sourceText === savedText) void loadSource(openSourceFile, false); }, [openSourceFile?.modified, openSourceFile?.size, part?.currentRevision]);
  const setOption = <K extends keyof ViewOptions>(key: K, value: ViewOptions[K]) => setOptions(old => ({ ...old, [key]: value }));
  const isAssembly = asset?.path === 'assembly.json', hasAssembly = files.some(f => f.path === 'assembly.json');
  const revealSelection = () => {
    if (!selection) return;
    setLayout(old => ({ ...old, card: true, drawer: room === 'narrow' ? null : old.drawer }));
    setSections(old => (selection.cadFace || selection.feature) && !isAssembly ? { ...old, features: true } : { ...old, tree: true });
    setTreeRequest(n => n + 1);
  };
  useEffect(() => {
    if (!selection) return;
    if (!analysis && !layout.drawer && !sections.parameters && !sections.analysis && !sections.history && !comparison && !pinned) revealSelection();
    if (selection.cadFace) setOptions(old => old.mode === 'component' ? { ...old, mode: 'face' } : old);
  }, [picked]);
  const modelUrl = asset && project ? workspaceModelUrl(project.id, asset) : undefined;
  const restoreSelection = useRef(savedView?.selection);
  useEffect(() => {
    if (!viewKey || !project || !asset || preview?.status !== 'ready' || preview.url !== modelUrl || comparison || pinned) return;
    const engine = view.current?.engine();
    if (!engine) return;
    const anchor = restoreSelection.current;
    restoreSelection.current = undefined;
    if (anchor && savedView && savedView.partId === project.partId && savedView.path === asset.path && anchor.sourceHash === preview.identity?.sourceHash)
      engine.locateReview({ ...anchor, file: asset.path });
    const save = () => {
      sessionStorage.setItem(viewKey, JSON.stringify({ partId: project.partId, path: asset.path, card: layout.card,
        sections, options, stance: engine.stance(true), selection: selection?.review }));
    };
    save();
    // Presets and residual orbit damping do not emit a final pointer-end event.
    let timer: ReturnType<typeof setTimeout>;
    const changed = () => { clearTimeout(timer); timer = setTimeout(save, 150); };
    engine.controls.addEventListener('change', changed);
    window.addEventListener('pagehide', save);
    return () => { clearTimeout(timer); engine.controls.removeEventListener('change', changed); window.removeEventListener('pagehide', save); };
  }, [viewKey, project, asset, preview, modelUrl, comparison, pinned, layout.card, sections, options, selection]);
  // Two models share the canvas while comparing, so the studio card folds and comes back afterwards.
  useEffect(() => {
    if (!comparison || !layout.card) return;
    setLayout(old => ({ ...old, card: false }));
    return () => setLayout(old => ({ ...old, card: true }));
  }, [comparison]);
  /** Both models of a comparison share one camera, so their sizes compare directly. */
  const compareUrl = reference && project ? reference.revision ? api.revisionFileUrl(project.id, reference.revision, reference.path) :
    workspaceModelUrl(project.id, files.find(f => f.path === reference.path) ?? reference) : undefined;
  /** 对比: against the chosen reference, otherwise the version before the current one. */
  const compare = async () => {
    if (comparison) { setComparison(false); return; }
    if (!project || !asset) return;
    const id = project.id, name = asset.name, selected = previewSelection.capture();
    try {
      const [current, previous] = await apiRequest<{ id: string; createdAt: string; formats: string[] }[]>(`api/projects/${id}/publications`);
      if (!selected() || assetRef.current?.path !== asset.path) return;
      const path = current?.formats.includes(asset.path) ? previous?.formats.find(f => f === asset.path) ?? previous?.formats.find(f => /\.(step|stp|glb|stl|obj)$/i.test(f)) : undefined;
      if (path) setReference({ revision: previous.id, path, revisionLabel: tr('上一版', 'Previous version'), name: path.split('/').pop()!, kind: 'model', category: 'cad', size: 0, modified: Date.parse(previous.createdAt), detail: tr('上一版', 'Previous version') });
      else if (!reference) { setDock('files'); notify(tr(`${name} 没有上一版；可在文件中把另一个模型设为参考`, `${name} has no previous version. Set another model as the reference in Files`)); return; }
      openWorkspace('model'); setComparison(true);
    } catch (e) { notify((e as Error).message); }
  };
  /** 新建装配 / 编辑装配: creates an empty assembly.json in the current part when there is none, then shows it with its component panel. */
  const openAssembly = async () => {
    if (!project) return;
    const id = project.id, selected = previewSelection.capture();
    try {
      if (!hasAssembly) { const current = await api.assembly(id); if (!current.exists) await api.saveAssembly(id, current.etag, { version: 1, components: [] }); }
      if (!selected()) return;
      setComparison(false); openWorkspace('model'); showPreview(id, 'assembly.json');
      setLayout(old => ({ ...old, card: true }));
    } catch (e) { notify((e as Error).message); }
  };
  /** 用对话描述: starts a conversation draft for the Agent; the returned hint says where it went. */
  const describePart = () => {
    appendConversationContext(`请为零件「${currentPart.name}」编写参数化 CadFlow 程序并发布 STEP。零件的形状、尺寸与用途：`);
    return tr('已在对话输入框写入开头，补充零件的形状、尺寸与用途后发送。', 'A request was started in the chat input. Add the part shape, dimensions and purpose, then send it.');
  };
  // Every page after 模型 acts on this model; simulations take it as their STEP/STL input when it is one (or has one beside it).
  const model = currentModel(asset, files);
  const modelSource = model && { path: model.path, name: model.name, origin: modelOrigin(model.path, files.map(f => f.path), parts.find(p => p.partId === project?.partId)) };
  /** 让 Agent 转为参数化: asks for the current model rewritten as the part's parametric notebook. */
  const convertModel = () => {
    if (!modelSource) return '';
    appendConversationContext(`请把零件「${currentPart.name}」的当前模型 ${modelSource.path} 改写为参数化 CadFlow 程序（参数化 notebook）：几何与该模型一致，把主要尺寸设为命名参数，完成后告诉我在「参数」中打开参数程序并发布。`);
    return tr('已写入对话输入框，确认后发送。', 'Written to the chat input. Review it, then send.');
  };
  const morphing = useMorphing();
  const previewCurrent = !!modelUrl && preview?.url === modelUrl && !replay && !morphing;
  const geometryReady = previewCurrent && preview?.status === 'ready';
  viewportLive.current = { workspace: workspaceMode, modelPath: asset?.path ?? null, demo: false, preview, previewCurrent, meshes, selection, options, part: currentPart };
  const currentViewportState = () => buildViewportState({ ...viewportLive.current, camera: view.current?.state().camera ?? null });
  const movePanel = (panel: ViewportPanel, state: 'expand' | 'collapse') => {
    if (state === 'expand' && (panel === 'files' || panel === 'editor')) setWorkspaceMode(old => old === 'parametric' ? 'model' : old);
    changePanel(panel, state === 'expand');
  };
  const viewportDeps = (): ViewportBridgeDeps => ({ handle: view.current, meshes: viewportLive.current.meshes, setOptions, setMeshes, openWorkspace, openModel, setPanel: movePanel, buildState: currentViewportState });
  viewportDepsRef.current = viewportDeps;
  const reportViewport = useCallback((id: string) => {
    const instance = embedding.client ? `?client=${encodeURIComponent(embedding.client)}` : '';
    void fetch(`api/projects/${encodeURIComponent(id)}/viewport/state${instance}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(currentViewportState()) }).catch(() => {});
  }, [embedding.client]);
  // The viewer reports under the root project; `state.part` says which part it shows.
  useEffect(() => {
    const id = rootProject?.id;
    if (!visible || !id) return;
    const timer = setTimeout(() => reportViewport(id), 250);
    return () => clearTimeout(timer);
  }, [visible, rootProject?.id, project?.id, workspaceMode, asset?.path, preview, previewCurrent, meshes, selection, options, reportViewport]);
  useEffect(() => {
    const id = rootProject?.id;
    if (!visible || !id) return;
    const heartbeat = setInterval(() => reportViewport(id), 5000);
    return () => clearInterval(heartbeat);
  }, [visible, rootProject?.id, reportViewport]);
  const locateReview = (note: ReviewNote) => {
    const file = files.find(f => f.path === note.anchor.file);
    if (!file) { notify(tr('批注对应的模型文件已不存在，原批注仍保留', 'The model file of this annotation no longer exists; the annotation is kept')); return; }
    openWorkspace('model'); setPendingReview(note); selectModel(file); setDialog(null);
  };
  useEffect(() => {
    if (!pendingReview || !preview || asset?.path !== pendingReview.anchor.file || preview.url !== modelUrl || preview.status === 'loading') return;
    if (preview.status === 'error') { notify(preview.error || tr('模型读取失败', 'Failed to read the model')); setPendingReview(null); return; }
    const result = view.current?.locateReview(pendingReview.anchor);
    if (result?.error || !result?.meshId) notify(result?.error || tr('无法定位批注', 'Cannot locate the annotation'));
    else { setDock('properties'); notify(tr('已定位批注对应的几何', 'Located the annotated geometry')); }
    setPendingReview(null);
  }, [pendingReview, preview, modelUrl, asset?.path]);
  const reviewAnchor = asset && selection?.review && preview?.status === 'ready' && preview.url === modelUrl ? { ...selection.review, file: asset.path } : null;
  const sourceDirty = sourceText !== savedText;
  useLayoutEffect(() => {
    if (!embedding.client || !project?.partId || !sourcePath || currentProject.current !== project.id) return;
    if (sourceDirty) sessionStorage.setItem(draftKey(project), JSON.stringify({ path: sourcePath, text: sourceText, base: savedText, scope: sourceScope.current }));
    else sessionStorage.removeItem(draftKey(project));
  }, [sourcePath, sourceText, savedText]);
  const draftQueue = useRef(Promise.resolve(true));
  const draftKind = sourceDirty ? 'source' : editorDirty ? 'parameters' : sliderDirty ? 'slider' : undefined;
  const hasDraft = !!draftKind;
  const reportDraft = useCallback((kind?: 'source' | 'parameters' | 'slider') => {
    if (!project) return;
    const url = 'api/projects/' + encodeURIComponent(project.id) + '/draft';
    const body = JSON.stringify({ client: embedding.client || '本地', windowId: page, partId: project.partId, dirty: !!kind, kind });
    draftQueue.current = draftQueue.current.then(async () => {
      await apiRequest(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, keepalive: true, signal: AbortSignal.timeout(10000) });
      return true;
    }).catch(error => { notify(error.message); return false; });
  }, [project?.id, project?.partId, embedding.client, page]);
  // Changing the kind of draft updates the existing guard in place. An
  // intermediate "clean" report would let a competing publication slip in.
  useLayoutEffect(() => {
    if (!hasDraft) return;
    const leave = () => reportDraft();
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); leave(); };
  }, [hasDraft, reportDraft]);
  useLayoutEffect(() => {
    if (!draftKind) return;
    const renew = () => reportDraft(draftKind);
    renew();
    const timer = setInterval(renew, 30000);
    window.addEventListener('pageshow', renew);
    return () => { clearInterval(timer); window.removeEventListener('pageshow', renew); };
  }, [draftKind, reportDraft]);
  // A failed release has no renewal timer. Retry only the current draft state,
  // never a queued predecessor that could clear a newer edit.
  const settleDraft = async () => {
    const pending = draftQueue.current;
    if (!await pending && pending === draftQueue.current && project && currentProject.current === project.id)
      reportDraft(draftKind);
    return draftQueue.current;
  };
  useLayoutEffect(() => {
    parameterContext.current = {
      project: project?.id ?? '', get epoch() { return projectEpoch.current; }, name: currentPart.name,
      get publication() {
        const latest = localPublication.current;
        return latest?.partId === project?.partId ? latest : undefined;
      },
      pick: visible && workspaceMode === 'model' && geometryReady && !comparison && asset && picked && selection
        && (selection.cadFace || selection.body || selection.scope) ? {
          identity: picked, quote: quoteSelection,
          details: selection.scope?.mixed
            ? tr(`已跨选 ${selection.scope.meshCount} 个网格、${selection.scope.faceCount} 个面，请检查是否多选。`,
              `Selected ${selection.scope.faceCount} faces across ${selection.scope.meshCount} meshes. Check for extra items.`)
            : [currentPart.name, selection.name, selection.cadFace && tr(`面 ${selection.cadFace.index}`, `Face ${selection.cadFace.index}`)].filter(Boolean).join(' · '),
        } : undefined,
      get slider() { return sliderEdits.current; },
      get table() { return parameterEdits.current; },
      blocked: busy || sourceDirty || !!pendingDiscard || partLocked(),
      settled: settleDraft,
    };
  });
  // The editor's target follows the viewer: a model's source is whatever its build manifest names, otherwise there is none.
  const filePathsKey = files.map(f => f.path).join('\n');
  const publishedPart = asset && part?.formats?.includes(asset.path) ? part : undefined;
  useEffect(() => {
    const id = project?.id, model = asset?.path, link = sourceLinkFor(model, filePathsKey.split('\n'));
    if (model && publishedPart?.primarySource) {
      setLinkedSource({ model, source: publishedPart.primarySource });
      return;
    }
    if (!id || !model || !link) { setLinkedSource(null); return; }
    if (link.kind === 'parametric') { setLinkedSource({ model, source: link.source }); return; }
    let live = true;
    void fetch(api.fileUrl(id, link.manifest)).then(r => r.ok ? r.json() as Promise<{ source?: string; sourceHash?: string }> : null)
      .then(m => { if (live) setLinkedSource(m?.source ? { model, source: m.source, hash: m.sourceHash } : null); }, () => { if (live) setLinkedSource(null); });
    return () => { live = false; };
  }, [project?.id, asset?.path, filePathsKey, publishedPart?.primarySource]);
  const solving = part?.structural === 'running' ? 'structural' : part?.thermal === 'running' ? 'thermal' : null;
  // A simulation started from the conversation brings up its card.
  useEffect(() => { if (solving && busy) openWorkspace(solving); }, [solving]);
  useEffect(() => {
    if (liveBuild?.state !== 'succeeded') return;
    const timer = setTimeout(() => setLiveBuild(null), 20000);
    return () => clearTimeout(timer);
  }, [liveBuild]);
  useEffect(() => { if (!doneBuild) return; const timer = setTimeout(() => setDoneBuild(null), 10000); return () => clearTimeout(timer); }, [doneBuild]);
  const drawer = workspaceMode === 'parametric' ? 'parametric' : layout.drawer;
  /** Without room for both, the drawer stands in for the card, which comes back as it was when the drawer closes. */
  const replaced = !!drawer && (room === 'narrow' || room === 'medium' && drawer === 'parametric'), cardOpen = layout.card && !replaced;
  const closeDrawer = () => { if (workspaceMode === 'parametric') openWorkspace('model'); setLayout(old => ({ ...old, drawer: null })); };
  // Keep the model centred in the area the cards leave free.
  useEffect(() => { const frame = requestAnimationFrame(() => view.current?.refresh()); return () => cancelAnimationFrame(frame); }, [cardOpen, drawer, comparison, room, analysis]);
  // Analysis cards beside the model change height with their state and result.
  useEffect(() => {
    if (!analysis || !cards) return;
    let timer: ReturnType<typeof setTimeout>;
    const resized = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(() => view.current?.refresh(), 120); });
    resized.observe(cards);
    return () => { clearTimeout(timer); resized.disconnect(); };
  }, [analysis, cards]);
  // As a sheet below the model the card covers more or less of it whenever a section opens or closes.
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!cardOpen || !card.current) return;
    let timer: ReturnType<typeof setTimeout>;
    const resized = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(() => view.current?.refresh(), 120); });
    resized.observe(card.current);
    return () => { clearTimeout(timer); resized.disconnect(); };
  }, [cardOpen, project?.id]);
  const [sourceMatches, setSourceMatches] = useState<boolean | null>(null);
  useEffect(() => {
    const hash = linkedSource?.hash;
    if (!hash || sourcePath !== linkedSource.source) { setSourceMatches(null); return; }
    let live = true;
    void studioSha256(new TextEncoder().encode(savedText)).then(d => { if (live) setSourceMatches([...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('') === hash); });
    return () => { live = false; };
  }, [linkedSource, sourcePath, savedText]);
  const leaveSource = (proceed: () => void) => {
    if (partLocked()) { notify(waitForPart()); return; }
    if (sliderEdits.current.dirty) { notify(tr('请先重建或还原右侧参数。', 'Rebuild or revert the parameter changes first.')); return; }
    confirmDiscard(sourceDirty, tr('源码有未保存修改，继续会丢弃这些修改。', 'The source has unsaved changes. Continuing will discard them.'), proceed);
  };
  const createProject = async () => {
    const request = ++projectCreation.current, epoch = projectEpoch.current, source = sourceLoad.current;
    try {
      const created = await api.createProject(newName || '新设计');
      if (request !== projectCreation.current || epoch !== projectEpoch.current) return;
      if (source !== sourceLoad.current || partLocked() || sliderEdits.current.dirty) {
        notify(tr('项目已创建，当前修改已保留。请从项目列表打开。', 'Project created. Your edits are still open. Open the new project from the project list.'));
        return;
      }
      openProject(created); setNewName(''); setDialog(null);
      await refreshGlobal();
    } catch (e) { if (epoch === projectEpoch.current) notify((e as Error).message); }
  };
  // Restoring a revision reloads the open source, so unsaved edits are given up before the history opens.
  const openHistory = () => {
    if (partLocked() || liveRef.current) { notify(waitForPart()); return; }
    if (sliderEdits.current.dirty) { notify(tr('请先重建或还原右侧参数。', 'Rebuild or revert the parameter changes first.')); return; }
    const open = () => {
      if (partLocked() || liveRef.current || sliderEdits.current.dirty) { notify(waitForPart()); return; }
      sourceLoad.current++; setSourceText(savedText); setDialog('history');
    };
    confirmDiscard(sourceDirty, tr('源码有未保存修改；恢复历史版本会覆盖编辑器内容，继续会丢弃这些修改。', 'The source has unsaved changes. Restoring a version overwrites the editor; continuing will discard them.'), open);
  };
  const afterRestore = async () => {
    if (!project || currentProject.current !== project.id) return;
    const epoch = projectEpoch.current, scope = sourceScope.current;
    sourceLoad.current++;
    previewSelection.select();
    setSelection(null);
    refreshParts.current();
    setPublicationRefresh(n => n + 1);
    try {
      const latest = await refreshFiles(project.id);
      if (projectEpoch.current !== epoch || scope !== sourceScope.current || !sourcePath || sourceNow.current !== savedText) return;
      if (latest && !latest.some(file => file.path === sourcePath)) {
        sourceLoad.current++;
        sourceScope.current = undefined;
        setSourcePath(''); setSourceText(''); setSavedText('');
        return;
      }
      await loadSource({ path: sourcePath }, false);
    } catch (error) {
      if (projectEpoch.current === epoch) notify(tr('已恢复，刷新失败：', 'Restored, refresh failed: ') + (error as Error).message);
    }
  };
  /** Builds, publishes and shows the result; refresh errors after publication are reported separately. */
  const buildVersion = async (id: string, scope: typeof sourceScope.current, start: () => Promise<BuildRun>) => {
    const epoch = projectEpoch.current, selected = previewSelection.capture();
    const run = await waitForBuild(id, start);
    let confirmed = false;
    await publishAndRefresh(id, run, scope, async path => {
      if (currentProject.current !== id || projectEpoch.current !== epoch) return;
      setPublicationRefresh(n => n + 1);
      refreshParts.current();
      const [releases, latestFiles] = await Promise.all([
        apiRequest<{ id: string; requestId: string; formats: string[] }[]>(`api/projects/${id}/publications`), api.files(id),
      ]);
      if (currentProject.current !== id || projectEpoch.current !== epoch) return;
      const current = releases[0];
      if (current?.requestId !== run.id) { notify(tr('发布后当前版已变化，请重新打开源码', 'The current version changed after publishing. Reopen the source')); return; }
      confirmed = true;
      if (scope?.partId && current.id) {
        localPublication.current = recordPublication(localPublication.current, scope.partId, scope.baseRevision, current.id);
      }
      if (scope && sourceScope.current === scope) scope.baseRevision = current.id;
      if (!selected()) return;
      const built = choosePreview(latestFiles.filter(f => current.formats.includes(f.path)));
      if (built) showPreview(id, built.path); else { await refreshFiles(id); notify(tr(`构建完成，但没有生成可显示的模型；产物在 ${path}`, `Build finished but produced no displayable model; output is in ${path}`)); }
    }, error => {
      if (currentProject.current !== id || projectEpoch.current !== epoch) return;
      setPublicationRefresh(n => n + 1);
      refreshParts.current();
      void refreshFiles(id).catch(() => {});
      notify(tr('新版本已发布，刷新失败：', 'Version published, refresh failed: ') + (error as Error).message);
    });
    return confirmed;
  };
  const reportBuild = (id: string, error: unknown) => {
    if (currentProject.current !== id) return;
    const detail = (error instanceof Error ? error.message : String(error)).trim().split('\n').pop();
    if (error instanceof BuildStatusUnknown) {
      setPublicationRefresh(n => n + 1);
      refreshParts.current(true);
      void refreshFiles(id).catch(() => {});
      if (error.runId) setLiveBuild(old => old?.id === error.runId ? null : old);
      notify(tr(`构建或发布状态未知，任务可能仍在执行。请先查看发布历史，避免重复提交。详情：${detail}`,
        `Build or publication status unknown. The task may still be running. Check publish history before resubmitting. Details: ${detail}`));
      return;
    }
    notify(tr(`没有生成新版本，当前模型未改动：${detail}（日志见「⋯ → 构建与运行环境」）`, `No new version was created; the current model is unchanged: ${detail} (see the log under ⋯ → Build and runtime)`));
  };
  /** 保存并构建 from the source drawer. */
  const buildSource = async () => {
    if (!project || !sourcePath || partLocked() || sliderEdits.current.dirty) return;
    const id = project.id, source = sourcePath, text = sourceText;
    const scope = sourceScope.current;
    setDoneBuild(null); setBuilding(tr('正在保存', 'Saving'));
    try {
      if (text !== savedText) { await api.saveSource(id, source, text, savedText, scope); if (currentProject.current === id && sourceScope.current === scope) setSavedText(text); }
      const parameters = await api.parameters(id, source);
      setBuilding(tr('正在重建', 'Rebuilding'));
      await buildVersion(id, scope, () => api.startBuild(id, source, text, parameters.hash, scope));
    } catch (e) { reportBuild(id, e); }
    finally { setBuilding(''); }
  };
  /** 重建 from the sliders: source literals go through a candidate build, so the source changes only together with the model. */
  const rebuildParameters = async (change: Rebuild) => {
    if (!project || !rootProject || operationBusy.current || busy || sourceDirty || currentProject.current !== project.id) return false;
    const id = project.id;
    setDoneBuild(null); setBuilding(tr('正在重建', 'Rebuilding'));
    try {
      const row = (await api.parts(rootProject.id)).find(p => p.id === id);
      const scope = checkedRebuildScope(project, row, change.baseRevision);
      const parameterDraft = { client: embedding.client || '本地', windowId: page };
      if (!await settleDraft() || currentProject.current !== id) return false;
      const confirmed = await buildVersion(id, scope, () => startParameterBuild(id, { ...scope, parameterDraft }, change));
      return confirmed ? true : 'published-unconfirmed' as const;
    } catch (e) { reportBuild(id, e); return false; }
    finally { setBuilding(''); }
  };
  const createSource = () => leaveSource(() => void makeSource());
  const makeSource = async () => {
    if (!project || !rootProject) return;
    const seq = ++sourceLoad.current, epoch = projectEpoch.current;
    try {
      const [existing, rows] = await Promise.all([api.files(project.id), api.parts(rootProject.id)]);
      if (sourceLoad.current !== seq) return;
      const scope = checkedRebuildScope(project, rows.find(row => row.id === project.id), part?.currentRevision ?? null);
      let path = 'model.py', suffix = 1;
      while (existing.some(file => file.path === path)) path = `model_${suffix++}.py`;
      const text = '# 在此编写 Python 建模程序\n';
      await api.saveSource(project.id, path, text, null, scope);
      if (epoch !== projectEpoch.current) return;
      await refreshFiles(project.id);
      if (sourceLoad.current !== seq) return;
      sourceScope.current = scope;
      setSourcePath(path); setSourceText(text); setSavedText(text);
    } catch (e) { if (sourceLoad.current === seq) notify((e as Error).message); }
  };
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (sourceDirty || sliderEdits.current.dirty || parameterEdits.current.dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn);
  }, [sourceDirty]);
  const sourceStatus = !sourcePath ? tr('未打开', 'Not open') : building ? `${building}…` : sourceDirty ? tr('未保存', 'Unsaved') : !linkedSource?.hash || linkedSource.source !== sourcePath ? tr('已保存', 'Saved') : sourceMatches === false ? tr('已在生成模型后修改', 'Changed since the model was built') : tr('生成当前模型', 'Builds the current model');
  /** The code button opens the source of the model on screen. */
  const showSource = () => {
    if (drawer === 'editor') { movePanel('editor', 'collapse'); return; }
    const entry = !sourcePath && files.find(f => f.path === linkedSource?.source && f.kind === 'source');
    if (entry) openSource(entry); else movePanel('editor', 'expand');
  };
  const visibleMeshes = meshes.filter(m => m.visible).length, isStep = /\.(step|stp)$/i.test(asset?.name ?? '');
  const applyVisibility = useCallback((flags: Map<string, boolean>, keepSelection = false) => {
    if (!view.current?.engine()?.setVisibility(flags, keepSelection)) return;
    setMeshes(old => old.map(m => flags.has(m.id) ? { ...m, visible: flags.get(m.id)! } : m));
  }, []);
  const setVisible = (ids: string[], visible: boolean) => applyVisibility(new Map(ids.map(id => [id, visible])));
  const cardTitle = isAssembly ? tr('总成', 'Assembly') : tr('设计工作室', 'Design studio');
  const pinModel = isAssembly ? ['components', quality] : preview?.identity;
  const pinKey = JSON.stringify(['face-pins', viewKey, project?.id, asset?.path, pinModel]);
  const size = meshes.length && asset ? view.current?.engine()?.size() : null;
  const loadingModel = !!asset && (preview?.url !== modelUrl || preview?.status === 'loading');
  /** The change on its way to the screen: building, publishing, loading and then growing into shape. */
  // The publication event can precede the file refresh. A ready preview of
  // the previous file is not evidence that the new model is on screen.
  const renderedHash = preview?.status === 'ready' && preview.url === modelUrl ? preview.identity?.sourceHash.replace(/^sha256:/, '') : undefined;
  const updating = doneBuild?.state === 'succeeded' && preview?.status !== 'error' &&
    (loadingModel || morphing || !!replay || !doneBuild.artifacts.some(file => file.hash === renderedHash));
  const changing = building || liveBuild ? (liveBuild ?? doneBuild)?.edits ?? [] : updating ? doneBuild.edits ?? [] : undefined;
  /** The change is shown on the model itself; the pill then only names the step. */
  const marked = !analysis && !comparison;
  useEffect(() => { if (!marked) setReplay(undefined); }, [marked, replay]);
  const stopped = !liveBuild && doneBuild && ['failed', 'interrupted', 'cancelled'].includes(doneBuild.state) ? doneBuild : null;
  const progress = changing ? building || (updating ? tr('正在更新模型', 'Updating model') : liveBuild?.state === 'succeeded' ? tr('等待发布', 'Waiting to publish') : tr('正在重建', 'Rebuilding'))
    : operation ? operation === 'publish' ? tr('正在发布参数程序', 'Publishing parametric program') : tr('AI 正在编辑参数程序', 'AI is editing the parametric program')
    : loadingModel && meshes.length ? tr('正在更新模型', 'Updating model')
    : busy ? tr('AI 正在处理', 'AI is working') : '';
  return <StageContext.Provider value={{ view, layer, cards: analysis && cardOpen && (room === 'narrow' || drawer) ? dockedCards : cards, values, status, meshes, selection: picked, onHint: setHint }}><div className={`studio embedded-workspace ${embedding.nativeHarness ? 'dsh-workspace' : ''}`} data-theme={embeddedTheme} style={hostTheme as CSSProperties} onDragOver={e => { e.preventDefault(); }} onDrop={e => { e.preventDefault(); if (e.dataTransfer.files[0]) void doUpload(e.dataTransfer.files[0]); }}>
    {record && <Dialog title={record.name + (record.result.kind === 'check' ? tr(' · 历史几何检查', ' · Past geometry check') : tr(' · 历史结构分析', ' · Past structural analysis'))}
      subtitle={record.result.job.createdAt + ' · ' + record.result.job.id}
      close={() => { acknowledge(record.request, undefined, true); setRecord(undefined); }}>
      <p>{tr('模型快照', 'Model snapshot')} {record.request.sourceHash?.slice(0, 12)}</p>
      <strong>{record.result.kind === 'check' && (record.result.job.stale || record.result.job.staleInputs?.length)
        ? tr('输入已变化，不能作为当前模型的结论', 'The inputs have changed; this is not a conclusion about the current model') : tr('仅描述当时的模型，当前状态未核实', 'Describes the model at that time only; the current state is not verified')}</strong>
      {record.result.kind === 'check' ? <ol>{record.result.checks.map(({ request, status, actual, unit, reason }, i) =>
        <li key={i}>{String(request.kind)} · {{ pass: tr('当时通过', 'Passed then'), fail: tr('未通过', 'Failed'), unknown: tr('未判定', 'Undetermined') }[status]}
          {actual != null && tr(` · 实测 ${actual} ${unit ?? ''}`, ` · measured ${actual} ${unit ?? ''}`)}
          {request.target != null && tr(` · 要求 ${request.target} ± ${request.tolerance ?? '未指定'}`, ` · required ${request.target} ± ${request.tolerance ?? 'unspecified'}`)}
          {reason && ' · ' + reason}{request.evidence != null && ' · ' + String(request.evidence)}</li>)}</ol>
        : <ul>
          <li>{tr('最大等效应力', 'Max von Mises stress')} {record.result.summary.maximum_von_mises_Pa ?? '—'} Pa</li>
          <li>{tr('最大位移', 'Max displacement')} {record.result.summary.maximum_displacement_m ?? '—'} m</li>
          <li>{tr('最小安全系数', 'Min safety factor')} {record.result.summary.minimum_safety_factor ?? '—'}</li>
        </ul>}
    </Dialog>}
    {pinned && <section className="studio-pinned">
      <header>{tr('正在查看', 'Viewing')} {pinned.name} · {pinned.before ? tr(`版本 ${pinned.before.version} 与版本 ${pinned.version} 对比`, `version ${pinned.before.version} compared with version ${pinned.version}`) : pinned.version ? tr(`版本 ${pinned.version}`, `version ${pinned.version}`) : tr('引用时未发布', 'not published when referenced')} · {tr('只读', 'read-only')}
        <button className="button" onClick={() => { acknowledge(pinned.request, undefined, true); setPinned(undefined); }}>{tr('返回', 'Back to')} {currentPart.name}</button>
      </header>
      {pinned.before ? <PinnedComparison key={pinned.request.seq} options={options} appearance={viewportAppearance}
        before={{ ...pinned.before, label: tr(`版本 ${pinned.before.version}`, `Version ${pinned.before.version}`) }} after={{ url: pinned.url!, name: pinned.file!, label: tr(`版本 ${pinned.version}`, `Version ${pinned.version}`) }}
        shown={error => acknowledge(pinned.request, error)}/>
        : pinned.url ? <Viewport key={pinned.request.seq} appearance={viewportAppearance} url={pinned.url} name={pinned.file} options={options}
        onPreview={state => { if (state.status !== 'loading') acknowledge(pinned.request, state.status === 'error' ? state.error || tr('原修订预览失败', 'Failed to preview the original revision') : undefined); }}/>
        : <p>{tr('此引用没有已发布的几何模型。', 'This reference has no published geometry.')}</p>}
    </section>}

    {!embedding.enabled && <header className="studio-appbar">
      <strong>CAStudio</strong>
      <select aria-label={tr('工作台主题', 'Workbench theme')} className="studio-appearance" value={preference} onChange={e => {
        localStorage.setItem('castudio.appearance', e.target.value);
        setPreference(e.target.value);
      }}>
        <option value="system">{tr('跟随系统', 'System')}</option><option value="light">{tr('浅色', 'Light')}</option><option value="dark">{tr('深色', 'Dark')}</option>
      </select>
      <button className="button" onClick={() => setDialog('projects')} title={tr('切换、新建或重命名项目', 'Switch, create or rename projects')}><FolderOpen/>{rootProject ? tr(`项目 ${rootProject.name}`, `Project ${rootProject.name}`) : tr('正在打开项目', 'Opening project')}<ChevronDown/></button>
    </header>}
    <main ref={stage} className="studio-stage" aria-label={tr('模型工作区', 'Model workspace')} data-drawer={drawer ?? undefined} data-compare={comparison || undefined}>
      {comparison && compareUrl && reference && modelUrl && asset ? <PinnedComparison key={JSON.stringify([compareUrl, modelUrl])}
        before={{ url: compareUrl, name: reference.name, label: reference.revisionLabel ?? reference.name + tr(' · 参考', ' · reference') }}
        after={{ url: modelUrl, name: asset.name, label: currentPart.name + tr(' · 当前', ' · current') }}
        options={options} appearance={viewportAppearance} workspace={{ view, quality, preview: setPreview, meshes: setMeshes, selection: setSelection }}/>
      : <div className="viewports">
        <Viewport memory={{ store: viewMemory.current, part: project?.id ?? '', file: asset?.path }} appearance={viewportAppearance} key={`result-${project?.id || ''}`} ref={view} url={modelUrl} name={asset?.name} options={options} quality={quality} onMeshes={setMeshes} onSelection={setSelection} onPackage={setScenePackage} onPreview={setPreview} label={comparison ? tr(`${currentPart.name} · 当前`, `${currentPart.name} · current`) : undefined}/>
      </div>}
      <div className="stage-layer" data-picking={options.mode === 'region' && !analysis || undefined} ref={setLayer}/>
      {marked && project && replay && <FeatureReplay key={replay.id} project={project.id} run={replay.id} names={replay.names} first={replay.first} ready={!!renderedHash && replay.hashes.includes(renderedHash)}
        appearance={viewportAppearance} options={options} published={doneBuild?.id === replay.id && !!doneBuild.publishedRevision} finish={() => setReplay(undefined)}/>}
      <ChangeMarks key={project?.id} edits={changing} live={!!building || !!liveBuild} meshes={meshes} enabled={marked}/>
      {marked && stopped && <StageCard title={stopped.source} tone={stopped.state === 'cancelled' ? 'info' : 'fail'}
        badge={stopped.state === 'cancelled' ? tr('已取消', 'Cancelled') : tr('构建未完成', 'Build incomplete')}><p>{stopped.error}</p></StageCard>}

      <div className="stage-side">
        {rootProject && project ? <PartSwitcher key={rootProject.id} projectId={rootProject.id} parts={parts} current={currentPart.slug} onSwitch={switchPart} onCreate={createPart} onRename={renamePart} onDelete={deletePart} onAssembly={() => void openAssembly()} hasAssembly={hasAssembly} onImport={() => upload.current?.click()}/>
          : <p className="studio-note" role={projectError ? 'alert' : 'status'}>{projectError || tr('正在打开 CAD 工作区…', 'Opening CAD workspace…')}</p>}
        <div className="stage-cards" data-covers={analysis ? 'hud' : undefined} ref={setCards}/>
      </div>

      {project && <aside className="studio-drawer" data-covers="left" data-view={drawer ?? undefined} hidden={!drawer} aria-label={tr('文件与源码', 'Files and source')}>
        <header><strong>{drawer === 'files' ? tr('文件', 'Files') : drawer === 'editor' ? tr('源码', 'Source') : tr('参数程序', 'Parametric program')}</strong>
          <span title={drawer === 'editor' ? sourcePath : undefined}>{drawer === 'files' ? tr(`${files.length} 个`, `${files.length} ${files.length === 1 ? 'file' : 'files'}`) : drawer === 'editor' ? sourceStatus : modelSource?.name}</span>
          {replaced && <><button className="icon-button" aria-label={tr('文件', 'Files')} title={tr('文件', 'Files')} aria-pressed={drawer === 'files'} onClick={() => movePanel('files', 'expand')}><FolderOpen/></button>
            <button className="icon-button" aria-label={tr('源码', 'Source')} title={tr('源码', 'Source')} aria-pressed={drawer === 'editor'} onClick={() => { if (drawer !== 'editor') showSource(); }}><Code2/></button></>}
          <button className="icon-button" aria-label={tr('关闭', 'Close')} title={replaced && layout.card ? tr(`关闭，返回${cardTitle}`, `Close and return to ${cardTitle}`) : tr('关闭', 'Close')} onClick={closeDrawer}><X/></button></header>
        {drawer === 'files' && <div className="files-dock">{files.length === 0 ? <div className="ui-empty"><FilePlus2/><p>{tr('还没有文件。导入 STEP、GLB、STL、OBJ 或 CATIA 模型，或在对话中描述设计。', 'No files yet. Import a STEP, GLB, STL, OBJ or CATIA model, or describe the design in the chat.')}</p><button className="button" onClick={() => upload.current?.click()}><Plus/>{tr('导入文件', 'Import file')}</button></div> : <FilePanel projectId={project!.id} files={files} activePath={asset?.path} openModel={file => {
              if (partLocked()) { notify(waitForPart()); return; }
              if (file.path !== asset?.path && sliderEdits.current.dirty) { notify(tr('请先重建或还原右侧参数。', 'Rebuild or revert the parameter changes first.')); return; }
              selectModel(file);
            }} openSource={file => void openSource(file)} setReference={file => { setReference(file); setComparison(true); }} onConverted={async c => { if (!conversionCurrent()) return; const list = await refreshFiles(project.id); const f = c.step && list?.find(x => x.path === c.step); if (f && conversionCurrent()) selectModel(f); }}/>}</div>}
        {drawer === 'editor' && <div className="source-dock"><div className="source-bar"><select aria-label={tr('选择源码文件', 'Choose source file')} value={sourcePath} onChange={e => { const f = files.find(f => f.path === e.target.value); if (f) void openSource(f); }}><option value="">{tr('选择一个源文件', 'Choose a source file')}</option>{files.filter(f => f.kind === 'source').map(f => <option key={f.path} value={f.path} title={f.path}>{fileLabel(f)}</option>)}</select><button className="text-button" disabled={busy || restoring || !sourcePath || !sourceDirty || !!building} title={busy ? tr('Agent 运行中，源码暂为只读', 'Agent is running; the source is read-only for now') : !sourcePath ? tr('先打开一个源码文件', 'Open a source file first') : !sourceDirty ? tr('没有未保存的修改', 'No unsaved changes') : undefined} onClick={() => void saveOpenSource()}><Save size={13}/>{tr('保存', 'Save')}</button><button className="text-button" disabled={busy || restoring || sliderDirty || !/\.py$/i.test(sourcePath) || !!building} title={busy ? tr('Agent 运行中，暂不能构建', 'Agent is running; cannot build now') : !sourcePath ? tr('先打开一个源码文件', 'Open a source file first') : !/\.py$/i.test(sourcePath) ? tr('只有 Python 源码可以构建', 'Only Python source can be built') : tr('运行这份源码，保留产物，并在查看器中显示生成的模型', 'Run this source, keep its output and show the generated model in the viewer')} onClick={() => void buildSource()}>{building ? <LoaderCircle className="spin" size={13}/> : <Play size={13}/>}{building ? `${building}…` : sourceDirty ? tr('保存并构建', 'Save and build') : tr('构建', 'Build')}</button><button className="icon-button" aria-label={tr('新建 Python 源码', 'New Python source')} title={tr('新建 Python 源码', 'New Python source')} disabled={busy || !project || !!building} onClick={() => void createSource()}><Plus size={14}/></button></div>{sourcePath ? <SourceEditor key={JSON.stringify([project?.id, project?.partId, sourcePath])} theme={embeddedTheme} value={sourceText} onChange={text => { if (text !== sourceText) { sourceLoad.current++; setSourceText(text); } }} readOnly={busy || restoring}/> : <div className="no-source">{linkedSource ? <><strong>{tr(`当前模型由 ${linkedSource.source} 生成`, `The current model is built by ${linkedSource.source}`)}</strong><div className="no-source-actions"><button className="button" onClick={() => { const f = files.find(file => file.path === linkedSource.source); if (f) void openSource(f); else notify(tr('生成该模型的源码已不在项目中', 'The source that built this model is no longer in the project')); }}><FileCode2 size={13}/>{tr('打开该源码', 'Open this source')}</button></div></> : <><strong>{asset ? tr('当前模型没有可编辑的源码', 'The current model has no editable source') : tr('尚未打开源码', 'No source open')}</strong><span>{asset ? tr('导入的模型或无构建记录的文件只能查看。可以打开已有源码，或新建 Python 程序重新建模。', 'Imported models and files without a build record are view-only. Open existing source, or create a Python program to remodel.') : tr('打开项目里的 Python 源码，或新建一个。', 'Open Python source in the project, or create one.')}</span></>}</div>}</div>}
        {visited.includes('parametric') && <section className="workspace-content parametric-workspace" hidden={drawer !== 'parametric'} aria-label={tr('参数程序', 'Parametric program')}><ParametricPanel active={visible && workspaceMode === 'parametric'} key={project.partId ?? project.id} projectId={project.id} part={part} files={files} model={modelSource} adjust={linkedSource?.model === modelSource?.path && linkedSource?.source && !linkedSource.source.startsWith('parametric/') ? () => {
              closeDrawer(); changePanel('properties', true);
              setSections(old => ({ ...old, parameters: true }));
              requestAnimationFrame(() => cardBody.current?.querySelector('[data-section=parameters]')?.scrollIntoView({ block: 'start' }));
            } : undefined} convert={embedding.enabled ? convertModel : undefined} changed={async () => { refreshParts.current(); await refreshFiles(project.id); }} open={path => { showPreview(project.id, path); setComparison(false); openWorkspace('model'); }} simulate={source => { setStructuralSource(source); setStructuralSourceRequest(n => n + 1); void refreshFiles(project.id); setDialog('structural'); }} describe={embedding.enabled ? describePart : undefined} importModel={() => { openWorkspace('model'); upload.current?.click(); }}/></section>}
      </aside>}

      {project && <aside ref={card} className="studio-card" hidden={replaced} data-covers={cardOpen ? 'right' : undefined} data-open={cardOpen || undefined} aria-label={cardTitle}>
        <header>
            <button className="icon-button" aria-label={layout.card ? tr('收起设计工作室', 'Collapse design studio') : tr('展开设计工作室', 'Expand design studio')} aria-expanded={layout.card} onClick={() => setLayout(old => ({ ...old, card: !old.card }))}><PanelRight/></button>
          <strong title={size ? sizeText(size) : undefined}>{cardOpen ? currentPart.name : cardTitle}
            {cardOpen && (targetLabel === 'pending'
              ? <small className="reference-target" role="status" title={tr('发送消息后切换对话的修改目标', 'Sending the message switches the chat edit target')}>{tr('待发送的修改目标', 'Pending edit target')}</small>
              : targetLabel === 'reference'
              ? <small className="reference-target" role="status" title={tr('引用不会切换对话的修改目标', 'Referencing does not change the edit target of the chat')}>{tr('仅作对话参考', 'Chat reference only')}</small>
              : size && <small>{sizeText(size)}</small>)}</strong>
          <span className="card-status" ref={setStatus} hidden={!analysis || cardOpen}/>
          <button className="icon-button" aria-label={tr('文件', 'Files')} title={tr('文件', 'Files')} aria-pressed={drawer === 'files'} onClick={() => movePanel('files', drawer === 'files' ? 'collapse' : 'expand')}><FolderOpen/></button>
          <button className="icon-button" aria-label={tr('源码', 'Source')} title={tr('源码', 'Source')} aria-pressed={drawer === 'editor'} onClick={showSource}><Code2/></button>
          <Popover label={tr('更多工具', 'More tools')} icon={<MoreHorizontal/>} width={210}>
            <PopoverItem icon={<History/>} label={tr('项目历史', 'Project history')} onSelect={openHistory}/>
            <PopoverItem icon={<ScanLine/>} label={tr('几何检查与对比', 'Geometry check and compare')} onSelect={() => setDialog('measurements')}/>
            <PopoverItem icon={<MessageSquare/>} label={tr('批注与检查清单', 'Annotations and checklist')} onSelect={() => setDialog('reviews')}/>
            {scenePackage && <PopoverItem icon={<Workflow/>} label={tr('场景与特征', 'Scene and features')} onSelect={() => setDialog('scene')}/>}
            <hr/>
            <PopoverItem icon={<Terminal/>} label={tr('构建与运行环境', 'Build and runtime')} onSelect={() => setDialog('builds')}/>
            <PopoverItem icon={<Package/>} label={tr('扩展', 'Extensions')} onSelect={() => setDialog('plugins')}/>
          </Popover>
        </header>
        <div className="studio-card-body" ref={cardBody} hidden={!cardOpen}>
          <div className="stage-dock" ref={setDockedCards}/>

          <div><PartInspector key={project.partId ?? project.id} messageScope={messageScope} treeRequest={treeRequest} project={project} files={files} path={asset?.path}
            meshes={meshes} selected={selection?.meshId} visibility={setVisible}
            active={cardOpen} loading={loadingModel} partName={currentPart.name} sections={sections} setSections={setSections}
            openSource={path => { const file = files.find(f => f.path === path); if (file) openSource(file); else notify(tr(`${path} 已不在项目中`, `${path} is no longer in the project`)); }}
            part={part} assembly={() => void openAssembly()} hasAssembly={hasAssembly}
            hash={preview?.status === 'ready' && preview.url === modelUrl ? preview.identity?.sourceHash : undefined}
            confirmedRows={project.partId ? confirmedRows.get(project.partId)?.rows : undefined}
            reviewId={project.partId ? confirmedRows.get(project.partId)?.reviewId : undefined} edits={changing} agent={busy} source={linkedSource?.model === asset?.path ? linkedSource?.source : undefined}
            sliderDirty={sliderDirty} publicationRefresh={publicationRefresh} onRestoring={setRestoring}
            blocked={busy || sourceDirty || !!building || !!liveBuild || dialog === 'history' || !!pendingDiscard} rebuild={rebuildParameters} onEdit={trackSliders}
            inspect={() => { setGeometryTab('cad'); setDialog('measurements'); }}
            assemblyPanel={isAssembly && asset ? <AssemblyPanel key={project.id} treeRequest={treeRequest} projectId={project.id} parts={parts} revision={modelVersion(asset)} active={!analysis && !comparison} ready={preview?.status === 'ready' && preview.url === modelUrl}/> : null}
            analysisMode={workspaceMode} panels={{
              structural: visited.includes('structural') && <section className="workspace-content" hidden={workspaceMode !== 'structural'} aria-label={tr('结构仿真', 'Structural simulation')}><StructuralPanel active={visible && workspaceMode === 'structural'} key={project.id} projectId={project.id} partName={currentPart.name} initialSource={structuralSource} sourceRequest={structuralSourceRequest} currentModel={model && simulationInput(model.path, files, /\.(step|stp)$/i)} files={files}/></section>,
              thermal: visited.includes('thermal') && <section className="workspace-content" hidden={workspaceMode !== 'thermal'} aria-label={tr('热分析', 'Thermal analysis')}><ThermalPanel active={visible && workspaceMode === 'thermal'} key={project.id} projectId={project.id} partName={currentPart.name} files={files} currentModel={model && simulationInput(model.path, files, /\.(step|stp|stl)$/i)} busy={busy} unsaved={thermalUnsaved} changed={async () => { await refreshFiles(project.id); }} feedback={text => { if (appendConversationContext(text)) notify(tr('分析反馈已加入对话草稿', 'Analysis feedback added to the chat draft')); }}/></section>,
            }} analyze={openWorkspace}
            compare={(revision, path, label) => {
              setReference({ revision, path, revisionLabel: label, name: path.split('/').pop()!, kind: 'model', category: 'cad', size: 0, modified: 0, detail: label });
              setComparison(true);
            }}
            restored={afterRestore}/></div>
        </div>
      </aside>}

      <div className="stage-foot">
        <div className="stage-values" ref={setValues}/>
        <div className="stage-center">
          {progress ? <ChangePill text={progress} edits={marked ? undefined : changing}/>
            : doneBuild?.state === 'succeeded' && preview?.status === 'ready' ? <ChangePill text={tr('已更新', 'Updated')} edits={marked ? undefined : doneBuild.edits} done><button onClick={() => { setDoneBuild(null); if (!comparison) void compare(); }}>{tr('对比上一版', 'Compare with previous version')}</button></ChangePill>
            : sourceDirty ? <div className="stage-pill" role="status"><FileCode2/><span>{tr(`${sourcePath} 未保存`, `${sourcePath} unsaved`)}</span></div> : null}
          {options.section < 100 && <div className="stage-pill"><Scissors/><select aria-label={tr('剖切方向', 'Section direction')} value={options.sectionAxis ?? 'z'} onChange={e => setOption('sectionAxis', e.target.value as ViewOptions['sectionAxis'])}><option value="x">X</option><option value="y">Y</option><option value="z">Z</option></select><input aria-label={tr('剖切位置', 'Section position')} type="range" min="0" max="100" value={options.section} onChange={e => setOption('section', Number(e.target.value))}/><span>{options.section}%</span><button className="icon-button" aria-label={tr('关闭剖切', 'Turn off section')} onClick={() => setOption('section', 100)}><X/></button></div>}
          {visible && geometryReady && workspaceMode === 'model' && !comparison && !pinned && meshes.length > 0 &&
            <SelectionInspection key={meshes[0].id} meshes={meshes} pick={picked} apply={applyVisibility} clear={() => view.current?.select(null)}/>}
          {selection && !comparison && geometryReady && <SelectionProperties selection={selection} pinSlot={setPinSlot} selectFace={(id, face) => view.current?.selectFace(id, face) ?? false}
            refineMesh={(mesh, action) => { if (selection.feature) view.current?.engine()?.refineSelectedMesh(mesh, selection.feature.faces, action); }}
            reveal={revealSelection} quote={asset ? quoteSelection : undefined} close={() => view.current?.select(null)}/>}
          <div className="stage-tools" role="toolbar" aria-label={tr('视图工具', 'View tools')}>
            <ToolButton label={tr('选择组件并定位到工作树', 'Select a component and locate it in the tree')} active={options.mode === 'component'} onClick={() => {
              setOption('mode', 'component');
              if (selection) view.current?.select(selection.meshId);
            }}><MousePointer2/><span>{tr('选择', 'Select')}</span></ToolButton>
            <ToolButton label={isStep || meshes.some(m => m.faceCount) ? tr('点选几何面', 'Pick geometric faces') : tr('点选三角面', 'Pick triangles')} active={options.mode === 'face'} onClick={() => setOption('mode', 'face')}><Square/><span>{tr('选面', 'Pick faces')}</span></ToolButton>
            {meshes.some(m => m.faceCount) && <ToolButton label={tr('选实体 · 点选同一网格中沿边相连的面', 'Pick body · select edge-connected faces in a mesh')} active={options.mode === 'body'} onClick={() => {
              view.current?.select(null);
              setOption('mode', options.mode === 'body' ? 'face' : 'body');
            }}><Box/><span>{tr('实体', 'Body')}</span></ToolButton>}
            {meshes.some(m => m.faceCount) && <ToolButton label={tr('框选追加可见面，不穿透遮挡。单击增减面，点空白清空，Alt 拖动旋转，Shift 拖动平移', 'Drag to add visible faces only. Click to toggle, click empty space to clear, Alt-drag to orbit, Shift-drag to pan')} active={options.mode === 'region'} onClick={() => {
              view.current?.select(null);
              setOption('mode', options.mode === 'region' ? 'face' : 'region');
            }}><Scan/><span>{tr('框选', 'Box select')}</span></ToolButton>}
            {options.mode === 'region' && <ToolButton label={tr('剖切查看内部', 'Section to see inside')} active={options.section < 100} onClick={() => setOption('section', options.section < 100 ? 100 : 50)}><Scissors/></ToolButton>}
            {project && preview?.status === 'ready' && preview.url === modelUrl && pinModel && !comparison && !replay &&
              <FacePins key={pinKey} storage={pinKey} link={pinLink} slot={pinSlot}
                previous={isAssembly ? JSON.stringify(['face-pins', viewKey, project.id, asset?.path, [quality, meshes.map(m => [m.componentId, m.stepHash])]]) : undefined}/>}
            <i/>
            <ToolButton label={tr('适应视图', 'Fit view')} onClick={() => view.current?.fit()}><Maximize/></ToolButton>
            <ToolButton label={comparison ? tr('结束对比', 'End comparison') : tr('与上一版对比', 'Compare with previous version')} active={comparison} onClick={() => void compare()}><Columns2/></ToolButton>
            {project && <ExportMenu projectId={project.id} asset={asset} files={files} url={isAssembly ? undefined : modelUrl} viewport={view} meshes={preview?.status === 'ready' && preview.url === modelUrl ? meshes : []}
              context={{ part, run: liveBuild ?? (exportRun === 'unavailable' ? null : exportRun),
                checking: exportRun === undefined && !!part?.currentRevision, unavailable: exportRun === 'unavailable' && !!part?.currentRevision,
                building: !!building || !!operation, updating: restoring || updating, draft: sliderDirty || editorDirty }}/>}
            <Popover label={tr('显示选项', 'Display options')} icon={<MoreHorizontal/>} className="tool-button">
              <PopoverItem icon={<Spline/>} label={tr('边线', 'Edges')} checked={options.edges} onSelect={() => setOption('edges', !options.edges)}/>
              <PopoverItem icon={<Grid2X2/>} label={tr('地面网格', 'Ground grid')} checked={options.grid} onSelect={() => setOption('grid', !options.grid)}/>
              <PopoverItem icon={<Box/>} label={tr('正交投影', 'Orthographic')} checked={options.ortho} onSelect={() => setOption('ortho', !options.ortho)}/>
              <PopoverItem icon={<Scissors/>} label={tr('剖切', 'Section')} checked={options.section < 100} onSelect={() => setOption('section', options.section < 100 ? 100 : 60)}/>
              {(visibleMeshes > 1 || options.explode > 0) && <PopoverItem icon={<Layers3/>} label={tr('拆分显示', 'Exploded view')} checked={options.explode > 0} onSelect={() => setOption('explode', options.explode > 0 ? 0 : 30)}/>}
              {isStep && <PopoverItem icon={<Sparkles/>} label={tr('精细曲面', 'Fine surfaces')} hint={tr('重新读取 STEP，较慢', 'Re-reads the STEP; slower')} checked={quality === 'fine'} onSelect={() => setQuality(quality === 'fine' ? 'standard' : 'fine')}/>}
              <PopoverItem icon={<Camera/>} label={tr('保存视口截图', 'Save viewport screenshot')} disabled={!geometryReady} onSelect={() => view.current?.snapshot()}/>
            </Popover>
          </div>
        </div>
      </div>
    </main>
    <input ref={upload} type="file" hidden accept=".glb,.gltf,.stl,.obj,.step,.stp,.CATPart,.CATProduct,.zip,.scadpkg,.py,.json,.png,.jpg,.jpeg,.webp" onChange={e => { if (e.target.files?.[0]) void doUpload(e.target.files[0]); e.target.value = ''; }}/>
    {dialog === 'plugins' && <PluginDialog plugins={plugins} refresh={refreshPlugins} close={() => setDialog(null)}/>}
    {dialog === 'resources' && <Dialog title={tr('模型部件', 'Model parts')} subtitle={asset?.name || tr('暂无模型', 'No model yet')} close={()=>setDialog(null)}><ModelTree meshes={meshes} selection={selection} name={asset?.name || tr('暂无模型', 'No model yet')} select={id=>view.current?.select(id)} visibility={setVisible}/></Dialog>}
    {dialog === 'history' && project && <HistoryDialog key={project.id} projectId={project.id} busy={busy || !!building || !!liveBuild || sliderDirty || restoring} close={() => setDialog(null)} restored={afterRestore} preview={(revision, file) => { setReference({ ...file, name: file.path.split('/').pop() || file.path, kind: 'model', category: 'cad', detail: revision.label, modified: Date.parse(revision.createdAt), revision: revision.id, revisionLabel: revision.label }); setComparison(true); openWorkspace('model'); setDialog(null); }}/>}
    {dialog === 'builds' && project && <Dialog title={tr('构建与运行环境', 'Build and runtime')} subtitle={tr('执行项目源码，检查日志，保留每次构建成果。', 'Run project source, check logs and keep the output of every build.')} close={() => setDialog(null)}><BuildPanel key={project.id} filesChanged={async () => { await refreshFiles(project.id); }} editState={trackParameterEdits} confirmDiscard={confirmDiscard} projectId={project.id} files={files} initialSource={sourcePath} sourceDirty={sourceDirty} busy={busy} published={path => { void refreshFiles(project.id); setDock('files'); notify(tr(`产物已另存到 ${path}`, `Output saved to ${path}`)); }}/></Dialog>}
    {dialog === 'measurements' && project && <Dialog className="geometry-dialog" title={tr('几何检查与对比', 'Geometry check and compare')} close={() => setDialog(null)}>
      <div className="geometry-check-tabs" role="tablist" aria-label={tr('几何检查方法', 'Geometry check method')}><button role="tab" aria-selected={geometryTab === 'cad'} onClick={() => setGeometryTab('cad')}>{tr('CAD 实体检查', 'CAD solid check')}</button><button role="tab" aria-selected={geometryTab === 'mesh'} onClick={() => setGeometryTab('mesh')}>{tr('预览网格检查', 'Preview mesh check')}</button></div>
      {geometryTab === 'cad' ? <CadInspectionPanel key={project.id} projectId={project.id} files={files} currentFile={asset?.path} currentHash={preview?.status === 'ready' && preview.url === modelUrl ? preview.identity?.sourceHash : undefined} reference={reference ? {path:reference.path,revision:reference.revision,label:reference.revisionLabel} : undefined} changed={async () => { await refreshFiles(project.id); }} context={text => { if (!appendConversationContext(text)) return; setDialog(null); notify(tr('CAD 检查结果已加入对话草稿', 'CAD check results added to the chat draft')); }} preview={path => { showPreview(project.id,path); setComparison(false); openWorkspace('model'); setDialog(null); }} compare={(source,baseline) => { const ref=files.find(f=>f.path===baseline); if(ref){setReference(ref);setComparison(true);showPreview(project.id,source);openWorkspace('model');setDialog(null);}else notify(tr('参考文件列表正在更新，请稍后重试', 'The reference file list is updating. Try again shortly')); }}/> : <MeasurementPanel key={project.id} projectId={project.id} anchor={reviewAnchor} busy={busy} currentFile={asset?.path} currentHash={preview?.status === 'ready' && preview.url === modelUrl ? preview.identity?.sourceHash : undefined} measure={(anchor, signal) => view.current ? view.current.measure(anchor, signal) : Promise.reject(new Error(tr('视口尚未就绪', 'The viewport is not ready')))} context={text => { if (!appendConversationContext(text)) return; setDialog(null); notify(tr('检查结果已加入对话草稿', 'Check results added to the chat draft')); }}/>}
    </Dialog>}
    {dialog === 'reviews' && project && <Dialog title={tr('批注与检查清单', 'Annotations and checklist')} subtitle={tr('把设计意图绑定到几何，跟踪处理结果。', 'Bind design intent to geometry and track the outcome.')} close={() => setDialog(null)}><ReviewPanel key={project.id} projectId={project.id} anchor={reviewAnchor} currentFile={asset?.path} currentHash={preview?.status === 'ready' && preview.url === modelUrl ? preview.identity?.sourceHash : undefined} revision={reviewRevision} busy={busy} locate={locateReview} context={text => { if (!appendConversationContext(text)) return; setDialog(null); notify(tr('批注已加入对话草稿', 'Annotation added to the chat draft')); }}/></Dialog>}
    {dialog === 'scene' && <Dialog title={tr('场景与特征', 'Scene and features')} subtitle={tr('查看装配、特征依赖与包内源码快照。', 'View the assembly, feature dependencies and packaged source snapshots.')} close={() => setDialog(null)}>{scenePackage ? <SceneInspector info={scenePackage} selectedNodeId={selection?.packageMesh?.nodeId} select={id => { view.current?.select(id); }} context={text => { if (!appendConversationContext(text)) return; setDialog(null); notify(tr('特征信息已加入对话草稿', 'Feature details added to the chat draft')); }}/> : <div className="small-empty">{tr('当前没有已载入的场景包。', 'No scene package is loaded.')}</div>}</Dialog>}
    {/* Embedded, the host owns project creation, switching and naming (one project per workspace). */}
    {dialog === 'new' && !embedding.enabled && <Dialog title={tr('新建设计项目', 'New design project')} subtitle={tr('每个项目保存独立的源码、模型和设计会话。', 'Each project keeps its own source, models and design conversations.')} close={() => setDialog(null)}><form onSubmit={e => { e.preventDefault(); leaveSource(() => void createProject()); }}><label className="field">{tr('项目名称', 'Project name')}<input autoFocus value={newName} onChange={e => setNewName(e.target.value)} placeholder={tr('例如：减速器安装支架', 'For example: gearbox mounting bracket')} maxLength={80}/></label><button className="button primary full" type="submit"><Plus size={16}/>{tr('创建项目', 'Create project')}</button></form></Dialog>}
    {dialog === 'projects' && !embedding.enabled && <Dialog title={tr('项目', 'Projects')} subtitle={tr('继续一个设计，或从新的想法开始。', 'Continue a design, or start from a new idea.')} close={() => setDialog(null)}><div className="project-list">{projects.map(p => <button key={p.id} onClick={() => { if (p.id === rootProject?.id) { setDialog(null); return; } leaveSource(() => { openProject(p); setDialog(null); }); }}><FolderOpen size={19}/><span><strong>{p.name}</strong><small>{new Date(p.updatedAt).toLocaleString()}</small></span>{rootProject?.id === p.id && <Check size={16}/>}</button>)}</div><form style={{marginTop: 14}} onSubmit={async event => {
  event.preventDefault()
  if (!project) return
  const form = event.currentTarget, epoch = projectEpoch.current
  const name = String(new FormData(form).get('name') || '').trim()
  try {
    const updated = await api.renameProject((rootProject ?? project).id, name)
    if (epoch !== projectEpoch.current) return
    setRootProject(updated); if (project.id === updated.id) setProject(updated)
    setProjects(list => list.map(item => item.id === updated.id ? updated : item))
    form.reset()
    notify(tr(`已重命名为 ${updated.name}`, `Renamed to ${updated.name}`))
  } catch (error) { notify((error as Error).message) }
}}><label className="field">{tr('重命名当前项目', 'Rename current project')}<input name="name" defaultValue={rootProject?.name ?? ''} maxLength={80}/></label><button className="button" type="submit">{tr('保存名称', 'Save name')}</button></form><button className="button primary full" onClick={() => setDialog('new')}><Plus size={16}/>{tr('新建项目', 'New project')}</button></Dialog>}
    {pendingDiscard && <div className="ui-confirm" role="alertdialog" aria-label={tr('确认放弃修改', 'Confirm discarding changes')}><span>{pendingDiscard.text}</span><button className="button" autoFocus onClick={() => setPendingDiscard(null)}>{tr('取消', 'Cancel')}</button><button className="button danger" onClick={() => { const next = pendingDiscard; setPendingDiscard(null); next.proceed(); }}>{tr('放弃修改', 'Discard changes')}</button></div>}
    {toast && <div className="toast" role="status"><Circle size={12}/><span>{toast}</span><button className="icon-button" aria-label={tr('关闭提示', 'Dismiss')} onClick={() => setToast('')}><X/></button></div>}
  </div></StageContext.Provider>;
}
