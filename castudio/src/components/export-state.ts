import type { Artifact } from '../../shared/types';
import type { CadConverterStatus, UploadResult } from '../api';
import { tr } from '../../shared/i18n';

export type ExportId = 'original' | 'glb' | 'stl' | 'obj' | 'step' | 'CATPart' | 'CATProduct';
/** `save` is false when the file already lives in the project (the original). `reason` explains a disabled item. */
export type ExportOption = { id: ExportId; label: string; enabled: boolean; reason?: string; save: boolean };

const stepName = /\.(step|stp)$/i, catiaName = /\.(CATPart|CATProduct)$/i;
const dirOf = (file: string) => file.slice(0, file.lastIndexOf('/') + 1);
const stemOf = (name: string) => name.replace(/\.[^.]+$/, '');

/** The STEP file the shown model can be exported from: the model itself, or the STEP beside it (builds/<id>, parametric/exports/<rid>, imports/<id>/converted). */
export function findStepSource(asset: Artifact | null, files: Artifact[]): Artifact | undefined {
  if (!asset) return undefined;
  if (stepName.test(asset.name)) return asset;
  const beside = files.filter(f => stepName.test(f.name) && dirOf(f.path) === dirOf(asset.path));
  return beside.find(f => stemOf(f.name) === stemOf(asset.name)) ?? beside.find(f => f.name.toLowerCase() === 'model.step') ?? (beside.length === 1 ? beside[0] : undefined);
}

function catiaReason(format: 'CATPart' | 'CATProduct', step: Artifact | undefined, converter: CadConverterStatus | null) {
  if (!step) return tr('没有 STEP 源文件（网格模型不能导出为 STEP）', 'No STEP source file (mesh models cannot be exported as STEP)');
  if (!converter) return tr('正在检测 CATIA 转换器…', 'Checking the CATIA converter…');
  if (!converter.installed) return tr('未安装 CATIA 转换器', 'CATIA converter not installed');
  if (converter.code) return tr(`CATIA 转换器不可用：${converter.message ?? converter.code}`, `CATIA converter unavailable: ${converter.message ?? converter.code}`);
  if (!converter.write) return tr('转换器缺少写入授权', 'The converter has no write license');
  if (converter.formats?.length && !converter.formats.some(f => f.toLowerCase() === format.toLowerCase())) return tr(`转换器不支持 ${format}`, `The converter does not support ${format}`);
  return undefined;
}

/** Export items for the shown model. `visibleMeshes` is the number of visible meshes in the viewer; `converter` is null while the status is unknown. */
export function exportOptions({ asset, files, converter, visibleMeshes }: { asset: Artifact | null; files: Artifact[]; converter: CadConverterStatus | null; visibleMeshes: number }): { step?: Artifact; options: ExportOption[] } {
  const assembly = asset?.path === 'assembly.json' ? tr('装配不支持原生 CATIA 导出', 'Assemblies cannot be exported to native CATIA') : undefined;
  const step = assembly ? undefined : findStepSource(asset, files);
  const noModel = asset ? undefined : tr('没有打开的模型', 'No model is open');
  const mesh = (id: 'glb' | 'stl' | 'obj', label: string): ExportOption => { const reason = noModel ?? (visibleMeshes > 0 ? undefined : tr('没有可见的网格', 'No visible meshes')); return { id, label, enabled: !reason, reason, save: true }; };
  const catia = (id: 'CATPart' | 'CATProduct', label: string): ExportOption => { const reason = noModel ?? assembly ?? catiaReason(id, step, converter); return { id, label, enabled: !reason, reason, save: true }; };
  const stepReason = noModel ?? (assembly || step ? undefined : tr('网格模型不能导出为 STEP', 'Mesh models cannot be exported as STEP'));
  return { step, options: [
    { id: 'original', label: tr('下载原文件', 'Download original file'), enabled: !noModel, reason: noModel, save: false },
    mesh('glb', tr('GLB（二进制 glTF）', 'GLB (binary glTF)')), mesh('stl', tr('STL（二进制）', 'STL (binary)')), mesh('obj', 'OBJ'),
    { id: 'step', label: 'STEP', enabled: !stepReason, reason: stepReason, save: true },
    catia('CATPart', 'CATPart'), catia('CATProduct', 'CATProduct'),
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
