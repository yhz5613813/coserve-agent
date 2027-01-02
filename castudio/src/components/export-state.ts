import type { Artifact, BuildRun, Part } from '../../shared/types';
import type { UploadResult } from '../api';
import { tr } from '../../shared/i18n';

export type ExportId = 'original' | 'glb' | 'stl' | 'obj' | 'step';
/** `save` is false when the file already lives in the project (the original). `reason` explains a disabled item. */
export type ExportOption = { id: ExportId; label: string; enabled: boolean; reason?: string; save: boolean };

const stepName = /\.(step|stp)$/i, catiaName = /\.(CATPart|CATProduct)$/i;
const dirOf = (file: string) => file.slice(0, file.lastIndexOf('/') + 1);
const stemOf = (name: string) => name.replace(/\.[^.]+$/, '');

export type ExportContext = {
  part?: Pick<Part, 'currentRevision' | 'formats'>;
  run?: Pick<BuildRun, 'state' | 'baseRevision' | 'publishedRevision'> | null;
  building?: boolean;
  updating?: boolean;
  draft?: boolean;
  checking?: boolean;
  unavailable?: boolean;
};

/** Only files in this publication can be downloaded as a previous version.
 * @param context Current part and changes that have yet to reach the viewport.
 * @param asset Selected model.
 * @param step Matching STEP sibling, if available.
 * @returns A hold reason and an optional immutable alternative to the live export.
 */
export function exportState(context: ExportContext, asset: Artifact | null, step?: Artifact) {
  const { part, run, building, updating, draft, checking, unavailable } = context;
  const revision = part?.currentRevision;
  const published = revision && asset && part.formats?.includes(asset.path) ? revision : undefined;
  const relevant = run && (run.baseRevision === undefined || run.baseRevision === (revision ?? null));
  const pending = relevant && !run.publishedRevision ? run.state : undefined;
  const reason = building || pending === 'running' || pending === 'preparing'
    ? tr('正在重建，请等待新版本发布', 'Rebuilding. Wait for the new version to publish.')
    : updating ? tr('正在更新模型，请等待版本同步', 'Updating the model. Wait for the version to sync.')
    : pending === 'failed' ? tr('重建失败，本次修改未发布', 'Rebuild failed. Changes were not published.')
    : pending === 'cancelled' || pending === 'interrupted' ? tr('重建已停止，本次修改未发布', 'Rebuild stopped. Changes were not published.')
    : pending === 'succeeded' ? tr('已构建，本次修改尚未发布', 'Built but not yet published.')
    : draft ? tr('参数修改尚未发布', 'Parameter changes are unpublished.')
    : checking ? tr('正在核对构建状态', 'Checking build status.')
    : unavailable ? tr('无法核对构建状态', 'Build status unavailable.')
    : undefined;
  const file = published && asset && !updating && !checking
    ? step && part?.formats?.includes(step.path) ? step : asset
    : undefined;
  return { reason, published, previous: reason && published && file ? { revision: published, file } : undefined };
}

/** The STEP file the shown model can be exported from: the model itself, or its same-stem STEP sibling (builds/<id>, parametric/exports/<rid>, imports/<id>/converted). */
export function findStepSource(asset: Artifact | null, files: Artifact[]): Artifact | undefined {
  if (!asset) return undefined;
  if (stepName.test(asset.name)) return asset;
  return files.find(f => stepName.test(f.name) && dirOf(f.path) === dirOf(asset.path) && stemOf(f.name) === stemOf(asset.name));
}

/** Built-in exports only. Installed providers supply their own actions. */
export function exportOptions({ asset, files, visibleMeshes }: { asset: Artifact | null; files: Artifact[]; visibleMeshes: number }): { step?: Artifact; options: ExportOption[] } {
  const assembly = asset?.path === 'assembly.json';
  const step = assembly ? undefined : findStepSource(asset, files);
  const noModel = asset ? undefined : tr('没有打开的模型', 'No model is open');
  const mesh = (id: 'glb' | 'stl' | 'obj', label: string): ExportOption => { const reason = noModel ?? (visibleMeshes > 0 ? undefined : tr('没有可见的网格', 'No visible meshes')); return { id, label, enabled: !reason, reason, save: true }; };
  const stepReason = noModel ?? (assembly || step ? undefined : tr('网格模型不能导出为 STEP', 'Mesh models cannot be exported as STEP'));
  return { step, options: [
    { id: 'original', label: tr('原文件', 'Original file'), enabled: !noModel, reason: noModel, save: false },
    mesh('glb', 'GLB'), mesh('stl', 'STL'), mesh('obj', 'OBJ'),
    { id: 'step', label: 'STEP', enabled: !stepReason, reason: stepReason, save: true },
  ] };
}

/** A .CATPart/.CATProduct uploaded to imports/<id>/ (zip packages are shown as models and excluded). */
export const isCatiaOriginal = (file: Artifact) => file.kind === 'file' && file.category === 'import' && catiaName.test(file.name) && file.path.split('/').length === 3;
/** The converted STEP of a CATIA original, when it exists in the file list. */
export const convertedStep = (original: Artifact, files: Artifact[]) => files.find(f => f.path === `${dirOf(original.path)}converted/model.step`);

/** Short Chinese toast for an upload response, including the CATIA conversion outcome. */
export function uploadNotice(result: UploadResult) {
  const head = result.duplicate ? tr(`${result.name} 之前已导入过`, `${result.name} was imported before`) : tr(`已导入 ${result.name}`, `Imported ${result.name}`), c = result.conversion;
  if (!c) return result.duplicate ? tr(`${head}，已打开已有副本`, `${head}; opened the existing copy`) : head;
  if (c.state === 'done') return tr(`${head}，已转换为 STEP`, `${head}; converted to STEP`);
  if (c.state === 'unavailable') return tr(`${head}。${c.message}`, `${head}. ${c.message}`);
  if (c.state === 'no-read-license') return tr(`${head}，但转换器缺少读取授权，暂不能预览`, `${head}, but the converter has no read license, so it cannot be previewed yet`);
  const detail = c.message.trim().split('\n')[0];
  return tr(`${head}，但转换失败：${detail.length > 80 ? `${detail.slice(0, 80)}…` : detail}`, `${head}, but conversion failed: ${detail.length > 80 ? `${detail.slice(0, 80)}…` : detail}`);
}
/** Path App should open after an upload: the converted STEP for a converted CATIA file, otherwise the uploaded file. */
export const uploadOpenPath = (result: UploadResult) => result.conversion?.state === 'done' && result.conversion.step ? result.conversion.step : result.path;
