import { importsGmsh } from '../shared/build-engine';
import type { Artifact, Assembly, AssemblyView, Part, Plugin, Project, Revision, RevisionComparison, RevisionFileDiff } from '../shared/types';
import type { ReviewDocument, ReviewNote } from '../shared/types';
import type { BuildRun, RuntimeProbe } from '../shared/types';
import type { ParameterState } from '../shared/parameters';
import type { Measurement, MeasurementDocument } from '../shared/measurements';
function publicationChoice(message: string, choices: string[]): Promise<string> {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'studio-publication-choice';
    const label = document.createElement('p');
    label.textContent = message;
    dialog.append(label);
    for (const choice of ['', ...choices]) {
      const button = document.createElement('button');
      button.textContent = choice || '取消';
      button.onclick = () => dialog.close(choice);
      dialog.append(button);
    }
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue); };
    document.body.append(dialog);
    dialog.showModal();
  });
}
export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && typeof init?.body === 'string' && (body.confirmFiles || body.models)) {
      const choice = await publicationChoice(body.error, body.models ?? ['保存磁盘版本并继续']);
      if (!choice) throw new Error('已取消，原文件未替换');
      const selection = body.models ? { primaryModel: choice } : { confirmFiles: body.confirmFiles };
      return request<T>(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), ...selection }) });
    }
    throw new Error(body.error || `请求失败 (${response.status})`);
  }
  return response.json();
}
/** CATIA converter state from GET api/cad-convert/status: not installed -> installed:false; probe failure -> installed:true with code/message; otherwise version and license flags. */
export type CadConverterStatus = { installed: boolean; code?: string; message?: string; version?: string; read?: boolean; write?: boolean; formats?: string[] };
export type CadConversion = { state: 'unavailable' | 'no-read-license' | 'failed' | 'done'; message: string; step?: string; glb?: string };
export type UploadResult = { path: string; name: string; duplicate?: true; conversion?: CadConversion };
export type ExportFormat = 'glb' | 'stl' | 'obj' | 'step';
export type CatiaFormat = 'CATPart' | 'CATProduct';
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export const api = {
  nativeStatus: (id:string,path:string) => request<{freecad:boolean;catia:boolean}>(`api/projects/${id}/native-export?path=${encodeURIComponent(path)}`),
  nativeExport: (id:string,path:string,format:'FCStd'|'CATPart') => request<{path:string;name:string}>(`api/projects/${id}/native-export`,json('POST',{path,format})),
  plugins: () => request<Plugin[]>('api/plugins'),
  install: (source: string) => request<Plugin>('api/plugins', json('POST', { source })),
  enable: (id: string, enabled: boolean) => request<Plugin>(`api/plugins/${id}`, json('PATCH', { enabled })),
  remove: (id: string) => request(`api/plugins/${id}`, { method: 'DELETE' }),
  measurements: (id: string) => request<MeasurementDocument>(`api/projects/${id}/measurements`),
  saveMeasurement: (id: string, etag: string, measurement: Pick<Measurement, 'anchor' | 'metrics'>) => request<MeasurementDocument>(`api/projects/${id}/measurements`, json('POST', { etag, measurement })),
  deleteMeasurement: (id: string, etag: string, measurement: string) => request<MeasurementDocument>(`api/projects/${id}/measurements/${encodeURIComponent(measurement)}`, json('DELETE', { etag })),
  runtime: () => request<{ executable: string }>('api/runtime'),
  probeRuntime: (executable: string) => request<RuntimeProbe>('api/runtime/probe', json('POST', { executable })),
  saveRuntime: (executable: string) => request<RuntimeProbe>('api/runtime', json('PUT', { executable })),
  builds: (id: string) => request<BuildRun[]>(`api/projects/${id}/builds`),
  startBuild: (id: string, source: string, expectedSource: string, expectedParameters?: string | null, scope?: { partId?: string; baseRevision: string | null }, candidate?: string) => {
    return request<BuildRun>(`api/projects/${id}/builds`, json('POST', { ...scope, source, expectedSource, expectedParameters, candidate, engine: importsGmsh(expectedSource) ? 'gmsh' : 'cadflow' }));
  },
  parameters: (id: string, source: string) => request<ParameterState>(`api/projects/${id}/parameters?source=${encodeURIComponent(source)}`),
  saveParameters: (id: string, source: string, hash: string, values: Record<string, number>) => request<ParameterState>(`api/projects/${id}/parameters`, json('PUT', { source, hash, values })),
  cancelBuild: (id: string, run: string) => request<BuildRun>(`api/projects/${id}/builds/${run}/cancel`, json('POST', {})),
  publishBuild: (id: string, run: string) => request<{ path: string }>(`api/projects/${id}/builds/${run}/publish`, json('POST', {})),
  buildFileUrl: (id: string, run: string, file: string) => `api/projects/${id}/builds/${run}/file?path=${encodeURIComponent(file)}`,
  projects: () => request<Project[]>('api/projects'),
  createProject: (name: string) => request<Project>('api/projects', json('POST', { name })),
  /** The default part has no stored name, so it carries the name of its published model. */
  parts: (id: string) => request<Part[]>(`api/projects/${id}/parts`).then(list => list.map(part => {
    const model = part.slug === 'default' ? part.formats?.find(f => /\.(step|stp|glb|stl|obj)$/i.test(f)) : undefined;
    const name = model?.split('/').pop()!.replace(/\.[^.]+$/, '');
    return name && !list.some(other => other !== part && other.name === name) ? { ...part, name } : part;
  })),
  createPart: (id: string, name: string) => request<Part>(`api/projects/${id}/parts`, json('POST', { name })),
  renamePart: (id: string, slug: string, name: string) => request<Part>(`api/projects/${id}/parts/${encodeURIComponent(slug)}`, json('PATCH', { name })),
  deletePart: (id: string, slug: string) => request<{ deleted: true; id: string; trash: string }>(`api/projects/${id}/parts/${encodeURIComponent(slug)}`, json('DELETE', {})),
  renameProject: (id: string, name: string) => request<Project>(`api/projects/${id}`, json('PATCH', { name })),
  files: (id: string) => request<Artifact[]>(`api/projects/${id}/files`),
  reviews: (id: string) => request<ReviewDocument>(`api/projects/${id}/annotations`),
  addReview: (id: string, etag: string, note: Omit<ReviewNote, 'id' | 'createdAt' | 'updatedAt'>) => request<ReviewDocument>(`api/projects/${id}/annotations`, json('POST', { etag, note })),
  updateReview: (id: string, noteId: string, etag: string, note: Pick<ReviewNote, 'text' | 'intent' | 'status' | 'priority'>) => request<ReviewDocument>(`api/projects/${id}/annotations/${encodeURIComponent(noteId)}`, json('PATCH', { etag, note })),
  removeReview: (id: string, noteId: string, etag: string) => request<ReviewDocument>(`api/projects/${id}/annotations/${encodeURIComponent(noteId)}`, json('DELETE', { etag })),
  fileUrl: (id: string, file: string) => `api/projects/${id}/file?path=${encodeURIComponent(file)}`,
  /** The current part's assembly.json, read through the server so each component carries its cross-part file URL. */
  assemblyUrl: (id: string) => `api/projects/${id}/assembly`,
  assembly: (id: string) => request<AssemblyView>(api.assemblyUrl(id)),
  saveAssembly: (id: string, etag: string, assembly: Assembly) => request<AssemblyView>(api.assemblyUrl(id), json('PUT', { etag, assembly })),
  source: async (id: string, file: string) => { const r = await fetch(`${api.fileUrl(id, file)}&text=1`); if (!r.ok) throw new Error((await r.json()).error); return r.text(); },
  saveSource: (id: string, file: string, text: string, baseText?: string | null, scope?: { partId?: string; baseRevision: string | null }) => request(`api/projects/${id}/file`, json('PUT', { ...scope, path: file, text, baseText })),
  history: (id: string) => request<Revision[]>(`api/projects/${id}/history`),
  checkpoint: (id: string, label: string) => request<Revision>(`api/projects/${id}/history`, json('POST', { label })),
  compareRevision: (id: string, revision: string) => request<RevisionComparison>(`api/projects/${id}/history/${revision}/compare`),
  revisionDiff: (id: string, revision: string, file: string) => request<RevisionFileDiff>(`api/projects/${id}/history/${revision}/diff?path=${encodeURIComponent(file)}`),
  revisionFileUrl: (id: string, revision: string, file: string) => `api/projects/${id}/history/${revision}/file?path=${encodeURIComponent(file)}`,
  restoreRevision: (id: string, revision: string, fingerprint: string) => request(`api/projects/${id}/history/${revision}/restore`, json('POST', { fingerprint })),
  upload: (id: string, file: File) => { const form = new FormData(); form.set('file', file); return request<UploadResult>(`api/projects/${id}/upload`, { method: 'POST', body: form }); },
  cadConvertStatus: () => request<CadConverterStatus>('api/cad-convert/status'),
  importCatia: (id: string, file: string) => request<CadConversion>(`api/projects/${id}/cad-convert/import`, json('POST', { path: file })),
  exportCatia: (id: string, file: string, format: CatiaFormat, revision?: string) => request<{ path: string; name: string; format: CatiaFormat; revision?: string }>(`api/projects/${id}/cad-convert/export`, json('POST', { path: file, format, revision })),
  /** Saves bytes as exports/<format>/<timestamp>/<name>.<format> in the current part. */
  saveExport: (id: string, format: ExportFormat, name: string, data: Blob) => request<{ path: string; name: string; size: number }>(`api/projects/${id}/exports?format=${format}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data }),
};
