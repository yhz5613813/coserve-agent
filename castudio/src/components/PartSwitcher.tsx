import { useState } from 'react';
import { Box, Boxes, Check, ChevronDown, FilePlus2, Pencil, Pin, Plus, Trash2, X } from 'lucide-react';
import type { Part } from '../../shared/types';
import { Popover, PopoverItem } from './Popover';

const runMark = { succeeded: '✓', failed: '✗', running: '…' } as const;
/** Compact status of a part for its option text, e.g. "已发布 · 结构✓ · 热…"; empty when nothing was published or run. */
export const partStatusText = (part: Part) => [part.published && '已发布', part.structural && `结构${runMark[part.structural]}`, part.thermal && `热${runMark[part.thermal]}`].filter(Boolean).join(' · ');

/** The part on screen and everything about parts in one menu. Parts are folders under `parts/` of the project workspace. `onCreate` resolves to whether the part was created; the typed name is kept when it was not. `onRename` and `onDelete` act on the current part and resolve to an error message (kept inline) or null. `onAssembly` creates or opens the current part's assembly.json. */
export function PartSwitcher({ projectId, parts, current, onSwitch, onCreate, onRename, onDelete, onAssembly, hasAssembly, onImport }: { projectId: string; parts: Part[]; current: string; onSwitch: (slug: string) => void; onCreate: (name: string) => Promise<boolean>; onRename: (slug: string, name: string) => Promise<string | null>; onDelete: (slug: string) => Promise<string | null>; onAssembly: () => void; hasAssembly: boolean; onImport: () => void }) {
  const [naming, setNaming] = useState(false), [name, setName] = useState(''), [creating, setCreating] = useState(false);
  const [mode, setMode] = useState<'rename' | 'delete' | null>(null), [draft, setDraft] = useState(''), [working, setWorking] = useState(false), [error, setError] = useState('');
  const part = parts.find(p => p.slug === current), isDefault = current === 'default';
  const storage = 'cad-pinned-parts:' + projectId;
  const [pins, setPins] = useState<string[]>(() => JSON.parse(localStorage.getItem(storage) ?? '[]'));
  const idOf = (item: Part) => item.partId ?? item.id;
  const byId = new Map(parts.map(item => [idOf(item), item]));
  const pinned = pins.flatMap(id => byId.get(id) ?? []);
  const togglePin = (itemId: string) => {
    const ids = pins.filter(id => byId.has(id) && id !== itemId);
    if (!pins.includes(itemId)) ids.unshift(itemId);
    localStorage.setItem(storage, JSON.stringify(ids));
    setPins(ids);
  };
  const [query, setQuery] = useState('');
  // Keep rows under the pointer until the next time the menu opens.
  const [menuPins, setMenuPins] = useState(pins);
  const matches = [...menuPins.flatMap(id => byId.get(id) ?? []), ...parts.filter(item => !menuPins.includes(idOf(item)))]
    .filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const cancel = () => { setName(''); setNaming(false); };
  const submit = async () => { if (!name.trim() || creating) return; setCreating(true); try { if (await onCreate(name.trim())) cancel(); } finally { setCreating(false); } };
  const open = (next: 'rename' | 'delete') => { setDraft(part?.name ?? ''); setError(''); setMode(next); };
  const close = () => { setMode(null); setError(''); };
  const run = async (work: () => Promise<string | null>) => { setWorking(true); try { const message = await work(); if (message) setError(message); else close(); } finally { setWorking(false); } };
  const rename = () => { if (!draft.trim() || working) return; void run(() => onRename(current, draft.trim())); };
  return <div className={`part-switcher${mode === 'delete' ? ' confirming' : ''}`} role="group" aria-label="零件">
    {naming
      ? <><input aria-label="新零件名称" autoFocus value={name} placeholder="新零件名称" disabled={creating} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') void submit(); if (e.key === 'Escape') { e.stopPropagation(); cancel(); } }}/>
        <button className="icon-button" aria-label="创建零件" title={name.trim() ? '创建零件（回车）' : '先填写零件名称'} disabled={!name.trim() || creating} onClick={() => void submit()}><Check size={13}/></button>
        <button className="icon-button" aria-label="取消新建零件" title="取消（Esc）" disabled={creating} onClick={cancel}><X size={13}/></button></>
      : mode === 'rename'
      ? <><input aria-label="零件名称" autoFocus onFocus={e => e.currentTarget.select()} value={draft} maxLength={60} disabled={working} onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') rename(); if (e.key === 'Escape') { e.stopPropagation(); close(); } }}/>
        <button className="icon-button" aria-label="确认重命名" title={draft.trim() ? '确认重命名（回车）' : '先填写零件名称'} disabled={!draft.trim() || working} onClick={rename}><Check size={13}/></button>
        <button className="icon-button" aria-label="取消重命名" title="取消（Esc）" disabled={working} onClick={close}><X size={13}/></button>
        {error && <span className="part-error" role="alert">{error}</span>}</>
      : mode === 'delete'
      ? <><span className="part-confirm" role="alertdialog" aria-label="确认删除零件">删除零件 {part?.name}？文件夹 parts/{current}/ 将移除，并移到项目文件夹下的 .trash/，可从该处手动恢复。</span>
        <button className="button danger" disabled={working} onClick={() => void run(() => onDelete(current))}>删除零件</button>
        <button className="button" autoFocus disabled={working} onClick={close}>取消</button>
        {error && <span className="part-error" role="alert">{error}</span>}</>
      : <>
        <Popover label={'切换零件 · ' + (part?.name ?? current)} className="part-picker" width={290} onOpen={() => { setQuery(''); setMenuPins(pins); }} icon={<><Box/><strong>{part?.name ?? current}</strong><ChevronDown/></>}>
          {parts.length > 5 && <input type="search" aria-label="查找零件" placeholder="查找零件" value={query} onChange={e => setQuery(e.target.value)}/>}
          {!matches.length && <p className="pi-note">没有匹配的零件</p>}
          <div className="tree-scroll">{matches.map(item => {
            const id = idOf(item), isPinned = pins.includes(id);
            const label = (isPinned ? '取消置顶' : '置顶') + ' · ' + item.name;
            return <div className="part-menu-row" key={id}>
              <PopoverItem icon={<Box/>} label={item.name} hint={partStatusText(item) || undefined}
                checked={item.slug === current} onSelect={() => { setQuery(''); onSwitch(item.slug); }}/>
              <button type="button" role="menuitemcheckbox" className="icon-button part-pin" aria-checked={isPinned}
                title={label} aria-label={label} onClick={() => togglePin(id)}><Pin size={15}/></button>
            </div>;
          })}</div>
          <hr/>
          <PopoverItem icon={<Plus/>} label="新建零件" onSelect={() => setNaming(true)}/>
          <PopoverItem icon={<FilePlus2/>} label="导入模型或源码" onSelect={onImport}/>
          <PopoverItem icon={<Boxes/>} label={hasAssembly ? '编辑装配' : '新建装配'} onSelect={onAssembly}/>
          {!isDefault && <><hr/>
            <PopoverItem icon={<Pencil/>} label="重命名" onSelect={() => open('rename')}/>
            <PopoverItem icon={<Trash2/>} label="删除零件" onSelect={() => open('delete')}/></>}
        </Popover>
        {pinned.filter(item => item.slug !== current).slice(0, 2).map(item =>
          <button key={idOf(item)} className="part-tab" title={item.name} onClick={() => onSwitch(item.slug)}><span>{item.name}</span></button>)}
      </>}
  </div>;
}
