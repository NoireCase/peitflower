import { useEffect, useRef, useState } from 'react';
import { Ban, Bookmark, ChevronDown, Eraser, Flower2, Lock, LockOpen, MousePointer2, Move, Redo2, Road, Scissors, Sprout, Square, Undo2, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Board, type BoardCamera } from './Board';
import { empty, flowers, stages, today } from './data';
import { currentGroups } from './inspection';
import { changed } from './store';
import type { Entry, Field, Garden, Save, Stage, Stock, Tile } from './model';
import type { Props } from './ui';
import './editor.css';
type Tool = 'inspect' | 'move' | 'plant' | 'registerBud' | 'road' | 'block' | 'off' | 'reserve' | 'erase' | 'lock' | 'unlock' | 'harvest';
type View = 'actual' | 'plan' | 'diff';
type Coord = { x: number; y: number };
type Picked = Coord & { key: string; field: Field };
type Rect = { x: number; y: number; w: number; h: number };
type ToolDef = { id: Tool; label: string; hint: string; Icon: LucideIcon };
type HistoryState = { garden: Garden; log: Entry[] };
const STAGES: Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const FLOWER_IDS_BY_LENGTH = flowers.map(flower => flower.id).sort((a, b) => b.length - a.length);
const HISTORY_LIMIT = 50;
const TILE_LABELS: Record<Tile, string> = { road: '道路', block: '障碍', off: '禁用', reserve: '预留' };
const TOOLS: ToolDef[] = [
  { id: 'inspect', label: '查看', hint: '点击格子查看', Icon: MousePointer2 },
  { id: 'move', label: '移动', hint: '拖动花株到空格', Icon: Move },
  { id: 'plant', label: '种植', hint: '点选或框选批量种植', Icon: Sprout },
  { id: 'registerBud', label: '登记花苞', hint: '点选单个空格登记田间新花苞', Icon: Flower2 },
  { id: 'harvest', label: '收获', hint: '框选有花格收回背包', Icon: Scissors },
  { id: 'road', label: '道路', hint: '点选或框选标记道路', Icon: Road },
  { id: 'block', label: '障碍', hint: '点选或框选标记障碍', Icon: Square },
  { id: 'off', label: '禁用', hint: '点选或框选标记禁用', Icon: Ban },
  { id: 'reserve', label: '预留', hint: '点选或框选标记预留', Icon: Bookmark },
  { id: 'erase', label: '擦除', hint: '擦除地形，保留花', Icon: Eraser },
  { id: 'lock', label: '锁格', hint: '点选或框选锁定格子', Icon: Lock },
  { id: 'unlock', label: '解锁', hint: '点选或框选解除格锁', Icon: LockOpen },
];
const PRIMARY_TOOL_IDS: Tool[] = ['inspect', 'move', 'plant', 'harvest'];
const SECONDARY_TOOL_IDS: Tool[] = ['registerBud', 'road', 'block', 'off', 'reserve', 'erase', 'lock', 'unlock'];
const isStage = (value: string): value is Stage => value === 'seed' || value === 'seedling' || value === 'bud' || value === 'plant';
function parseKey(key: string): Coord | null {
  const m = /^([1-9]\d*),([1-9]\d*)$/.exec(key);
  if (!m) return null;
  const x = Number(m[1]), y = Number(m[2]);
  return Number.isSafeInteger(x) && Number.isSafeInteger(y) ? { x, y } : null;
}
const parseIntStrict = (value: string): number | null => {
  const text = value.trim(), n = /^-?\d+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(n) ? n : null;
};
const inField = (field: Rect, x: number, y: number): boolean => x >= field.x && x < field.x + field.w && y >= field.y && y < field.y + field.h;
const fieldAt = (fields: Field[], x: number, y: number): Field | undefined => fields.find(field => inField(field, x, y));
const overlaps = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const keyInField = (field: Field, key: string): boolean => { const c = parseKey(key); return c !== null && inField(field, c.x, c.y); };
function locateCells(g: Garden, keys: string[]): Picked[] | string {
  if (keys.length === 0) return '请先选择格子';
  const out: Picked[] = [], seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    const coord = parseKey(key);
    if (!coord) return '格子坐标无效';
    const field = fieldAt(g.fields, coord.x, coord.y);
    if (!field) return '所选位置超出花田范围';
    seen.add(key);
    out.push({ ...coord, key, field });
  }
  return out.length > 0 ? out : '请先选择格子';
}
const anyLocked = (g: Garden, cells: Picked[]): boolean => {
  const locks = new Set(g.locks);
  return cells.some(cell => cell.field.locked || locks.has(cell.key));
};
const initialFlower = (stock: Stock): string => Object.keys(stock).find(id => STAGES.some(stage => (stock[id]?.[stage] ?? 0) > 0))
  ?? flowers.find(flower => flower.id === '炽橙向日葵')?.id ?? flowers[0]?.id ?? '';
function uniqueValue(taken: Set<string>, make: (n: number) => string, start: number): string {
  let n = start, value = make(n);
  while (taken.has(value)) { n += 1; value = make(n); }
  return value;
}
function confirmInvalidate(count: number): boolean {
  if (count <= 0 || typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
  return window.confirm(`当前有 ${count} 个推荐方案，继续编辑会使其失效并被清除。是否继续？`) !== false;
}
function isDailyGainLog(entry: Entry): boolean {
  if (!Number.isFinite(entry.delta) || entry.delta <= 0) return false;
  const id = entry.id.trim(), text = entry.text.trim();
  if (id.startsWith('harvest-') || id.startsWith('确认-')) return false;
  if (/^(pf1|pf2|pf|import|share)[-_]/i.test(id)) return false;
  if (/导入|分区计划|恢复|初始化|快照|方案|搬运|分享码|基线|PF[12]|库存基线|初始库存/.test(text)) return false;
  if (id.startsWith('daily:')) return true;
  return /新增|新购|花苞|收获|获得|入库/.test(text);
}
function logMentionsFlower(text: string, targetId: string): boolean {
  let rest = text;
  for (const id of FLOWER_IDS_BY_LENGTH) {
    if (!rest.includes(id)) continue;
    if (id === targetId) return true;
    rest = rest.split(id).join('\u0000');
  }
  return false;
}
function hasTodayBudGain(s: Save, id: string, date: string): boolean {
  return s.log.some(entry => entry.date === date && isDailyGainLog(entry) && entry.text.includes(stages.bud) && logMentionsFlower(entry.text, id));
}
function fieldBudCoord(entry: Entry): string {
  const marker = '坐标 ';
  const at = entry.text.lastIndexOf(marker);
  return at >= 0 ? entry.text.slice(at + marker.length).trim() : '';
}
function todayFieldBudEntries(s: Save, id: string, date: string): Entry[] {
  return s.log.filter(
    entry =>
      entry.date === date &&
      entry.id.startsWith('fieldbud-') &&
      logMentionsFlower(entry.text, id),
  );
}
export type FieldEditorProps = Props & {
  pos: string;
  select: (k: string) => void;
  view: View;
  only: boolean;
  borders?: boolean;
  categories?: Record<string, string>;
  regionOpen?: boolean;
  onRegionClose?: () => void;
  onFocusField?: (fieldId: string) => void;
  editToolsOpen?: boolean;
  onCloseEditTools?: () => void;
  onCameraInteract?: (kind: 'pan' | 'zoom') => void;
  savedCamera?: BoardCamera | null;
  onCameraChange?: (cam: BoardCamera) => void;
};
export function FieldEditor({
  s,
  update,
  notify,
  pos,
  select,
  view,
  only,
  borders,
  categories,
  regionOpen = false,
  onRegionClose,
  onFocusField,
  editToolsOpen = false,
  onCloseEditTools,
  onCameraInteract,
  savedCamera,
  onCameraChange,
}: FieldEditorProps) {
  const editable = view === 'actual', g = s.garden, fields = g.fields;
  const [tool, setTool] = useState<Tool>('inspect');
  const [editOpen, setEditOpen] = useState(false);

  useEffect(() => {
    if (!editToolsOpen) {
      setTool('inspect');
      setEditOpen(false);
    }
  }, [editToolsOpen]);
  const [flowerId, setFlowerId] = useState<string>(() => initialFlower(s.garden.stock));
  const [stageSel, setStageSel] = useState<Stage>('plant');
  const [undoStack, setUndoStack] = useState<HistoryState[]>([]);
  const [redoStack, setRedoStack] = useState<HistoryState[]>([]);
  const [addForm, setAddForm] = useState({ name: '', x: '1', y: '1', w: '8', h: '6' });
  const [expandingId, setExpandingId] = useState<string | null>(null);
  const [expW, setExpW] = useState('1');
  const [expH, setExpH] = useState('1');
  const [copyFrom, setCopyFrom] = useState('');
  const [copyTo, setCopyTo] = useState('');
  const lastSeen = useRef<Save>(s);
  const ownSave = useRef<Save | null>(null);
  // 外部 Save 改变（切换页面、生成/确认方案、恢复历史等）时，连续编辑的撤销/重做失效。
  useEffect(() => {
    if (lastSeen.current === s) return;
    lastSeen.current = s;
    const own = ownSave.current;
    ownSave.current = null;
    if (own === s) return;
    setUndoStack([]); setRedoStack([]); setExpandingId(null);
  }, [s]);
  const flowerIds = Array.from(new Set([...flowers.map(f => f.id), ...Object.keys(g.stock)]));
  const stockQty = g.stock[flowerId]?.[stageSel] ?? 0;
  const selectedPlant = editable ? g.layout[pos] : undefined;
  const sc = selectedPlant ? parseKey(pos) : null, sf = sc ? fieldAt(fields, sc.x, sc.y) : undefined;
  const selectedLocked = !!selectedPlant && (!sf || sf.locked || g.locks.includes(pos));
  const sourceField = fields.find(f => f.id === copyFrom) ?? fields[0], sourceId = sourceField?.id ?? '';
  const targetField = fields.find(f => f.id === copyTo && f.id !== sourceId) ?? fields.find(f => f.id !== sourceId);
  const targetId = targetField?.id ?? '';
  const applyEdit = (nextGarden: Garden, message?: string, extra?: { entries?: Entry[]; selectKey?: string }): boolean => {
    if (!confirmInvalidate(s.plans.length)) return false;
    let nextSave = changed(s, nextGarden);
    if (extra?.entries?.length) {
      const known = new Set(nextSave.log.map(entry => entry.id));
      nextSave = { ...nextSave, log: [...nextSave.log, ...extra.entries.filter(entry => !known.has(entry.id))] };
    }
    ownSave.current = nextSave;
    setUndoStack(prev => [...prev.slice(-(HISTORY_LIMIT - 1)), { garden: s.garden, log: s.log }]); setRedoStack([]);
    update(nextSave);
    if (extra?.selectKey) select(extra.selectKey);
    if (message) notify(message);
    return true;
  };
  const undo = (): void => {
    const prev = undoStack[undoStack.length - 1];
    if (!prev || !confirmInvalidate(s.plans.length)) return;
    const nextSave = { ...changed(s, prev.garden), log: prev.log };
    ownSave.current = nextSave;
    setUndoStack(undoStack.slice(0, -1)); setRedoStack(prevRedo => [...prevRedo.slice(-(HISTORY_LIMIT - 1)), { garden: s.garden, log: s.log }]);
    setExpandingId(null); update(nextSave); notify('已撤销');
  };
  const redo = (): void => {
    const next = redoStack[redoStack.length - 1];
    if (!next || !confirmInvalidate(s.plans.length)) return;
    const nextSave = { ...changed(s, next.garden), log: next.log };
    ownSave.current = nextSave;
    setRedoStack(redoStack.slice(0, -1)); setUndoStack(prevUndo => [...prevUndo.slice(-(HISTORY_LIMIT - 1)), { garden: s.garden, log: s.log }]);
    setExpandingId(null); update(nextSave); notify('已重做');
  };
  const handleCells = (keys: string[]): void => {
    if (!editable || tool === 'inspect' || tool === 'move') {
      const first = keys[0]; if (first !== undefined) select(first); return;
    }
    const located = locateCells(g, keys);
    if (typeof located === 'string') { notify(located); return; }
    const cells = located, selectKey = cells[0]?.key ?? '', locked = anyLocked(g, cells);
    if (locked && tool !== 'lock' && tool !== 'unlock') { notify('所选位置已锁定，无法修改'); return; }
    switch (tool) {
      case 'plant': {
        if (!flowerId) { notify('请选择要种植的花名'); return; }
        const terrain = cells.find(cell => g.tiles[cell.key] !== undefined);
        if (terrain) { notify(`${terrain.key} 已有地形标记，不能放花`); return; }
        const occupied = cells.find(cell => g.layout[cell.key] !== undefined);
        if (occupied) { notify(`${occupied.key} 已有花，不能重叠`); return; }
        const qty = g.stock[flowerId]?.[stageSel] ?? 0;
        if (qty < cells.length) { notify(qty <= 0 ? `背包中没有 ${flowerId}（${stages[stageSel]}）` : `库存不足：${flowerId}（${stages[stageSel]}）仅剩 ${qty} 株`); return; }
        const layout = { ...g.layout };
        for (const cell of cells) layout[cell.key] = { id: flowerId, stage: stageSel };
        const stock: Stock = { ...g.stock, [flowerId]: { ...empty(), ...(g.stock[flowerId] ?? {}), [stageSel]: qty - cells.length } };
        applyEdit({ ...g, layout, stock }, `已种植 ${flowerId} ×${cells.length}`, { selectKey });
        return;
      }
      case 'registerBud': {
        if (cells.length !== 1) { notify('登记花苞一次只能选择一个空格'); return; }
        if (!flowerId) { notify('请选择要登记的花名'); return; }
        const cell = cells[0];
        if (!cell) { notify('请先选择格子'); return; }
        if (g.tiles[cell.key] !== undefined) { notify(`${cell.key} 已有地形标记，不能登记花苞`); return; }
        if (g.layout[cell.key] !== undefined) { notify(`${cell.key} 已有花，不能重叠`); return; }
        const date = today();
        const sameCellEntries = todayFieldBudEntries(s, flowerId, date).filter(entry => fieldBudCoord(entry) === cell.key);
        if (sameCellEntries.length > 0) {
          notify(`今日已在 ${cell.key} 登记过 ${flowerId} 花苞，不能重复登记同一朵；若已收回背包，请改用原“种植”工具从背包转入田间。`);
          return;
        }
        const otherCellRegistered = todayFieldBudEntries(s, flowerId, date).length > 0;
        const sameNameDailyEntry = hasTodayBudGain(s, flowerId, date);
        const independentHint = otherCellRegistered || sameNameDailyEntry
          ? '\n已入背包请取消并用种植从背包转入。仅确认为另一朵新花苞时继续。'
          : '';
        if (typeof window === 'undefined' || typeof window.confirm !== 'function') { notify('当前环境无法确认，已取消登记'); return; }
        const confirmed = window.confirm(
          `确认在 ${cell.field.name} ${cell.key} 登记田间新花苞：${flowerId}（${stages.bud}）？\n` +
          `只写入实际花田、图鉴与日志一笔，不消耗背包也不增加背包。${independentHint}`
        );
        if (!confirmed) return;
        const stamp = Date.now().toString(36);
        const known = new Set(s.log.map(entry => entry.id));
        let seq = s.log.length + 1;
        let entryId = `fieldbud-${stamp}-${seq++}`;
        while (known.has(entryId)) entryId = `fieldbud-${stamp}-${seq++}`;
        const entry: Entry = { id: entryId, date, delta: 1, text: `登记田间花苞：${flowerId} · ${stages.bud} · 坐标 ${cell.key}` };
        const layout = { ...g.layout, [cell.key]: { id: flowerId, stage: 'bud' as Stage } };
        const album = g.album.includes(flowerId) ? g.album : [...g.album, flowerId];
        applyEdit({ ...g, layout, album }, `已登记田间花苞 ${flowerId} · ${cell.key}`, { entries: [entry], selectKey });
        return;
      }
      case 'harvest': {
        const harvested = cells.flatMap(cell => { const plant = g.layout[cell.key]; return plant ? [{ key: cell.key, plant }] : []; });
        if (harvested.length === 0) { notify('所选位置没有可收获的花'); return; }
        const layout = { ...g.layout }, stock: Stock = { ...g.stock }, date = today(), stamp = Date.now().toString(36), known = new Set(s.log.map(entry => entry.id));
        const entries: Entry[] = [];
        let seq = s.log.length + 1;
        for (const { key, plant } of harvested) {
          delete layout[key];
          const counts = stock[plant.id] ?? empty();
          stock[plant.id] = { ...counts, [plant.stage]: (counts[plant.stage] ?? 0) + 1 };
          let id = `harvest-${stamp}-${seq++}`;
          while (known.has(id)) id = `harvest-${stamp}-${seq++}`;
          known.add(id);
          entries.push({ id, date, delta: 1, text: `收获 ${plant.id} · ${stages[plant.stage]} · 坐标 ${key}` });
        }
        applyEdit({ ...g, layout, stock }, `已收获 ${harvested.length} 株，已存入背包`, { entries, selectKey });
        return;
      }
      case 'road': case 'block': case 'off': case 'reserve': {
        const flowerCell = cells.find(cell => g.layout[cell.key] !== undefined);
        if (flowerCell) { notify(`${flowerCell.key} 有花，请先收回后再设置地形`); return; }
        const tile: Tile = tool, tiles = { ...g.tiles };
        let count = 0;
        for (const cell of cells) if (tiles[cell.key] !== tile) { tiles[cell.key] = tile; count += 1; }
        if (count === 0) { notify(`所选位置已是${TILE_LABELS[tile]}`); return; }
        applyEdit({ ...g, tiles }, `已标记 ${count} 格为${TILE_LABELS[tile]}`, { selectKey });
        return;
      }
      case 'erase': {
        const tiles = { ...g.tiles };
        let count = 0;
        for (const cell of cells) if (tiles[cell.key] !== undefined) { delete tiles[cell.key]; count += 1; }
        if (count === 0) { notify('所选位置没有可擦除的地形'); return; }
        applyEdit({ ...g, tiles }, `已擦除 ${count} 格地形，花未变动`, { selectKey });
        return;
      }
      case 'lock': {
        if (cells.some(cell => cell.field.locked)) { notify('整块花田已锁定，请先解除区域锁'); return; }
        const existing = new Set(g.locks), additions = cells.map(cell => cell.key).filter(key => !existing.has(key));
        if (additions.length === 0) { notify('所选格已锁定'); return; }
        applyEdit({ ...g, locks: [...g.locks, ...additions] }, `已锁定 ${additions.length} 格`, { selectKey });
        return;
      }
      case 'unlock': {
        if (cells.some(cell => cell.field.locked)) { notify('整块花田已锁定，请在管理花田解除区域锁'); return; }
        const keysToUnlock = new Set(cells.map(cell => cell.key)), locks = g.locks.filter(key => !keysToUnlock.has(key));
        if (locks.length === g.locks.length) { notify('所选格未锁定'); return; }
        applyEdit({ ...g, locks }, `已解锁 ${g.locks.length - locks.length} 格`, { selectKey });
        return;
      }
    }
  };
  const handleMove = (from: string, to: string): void => {
    if (!editable || tool !== 'move') return;
    const a = parseKey(from), b = parseKey(to), fromField = a ? fieldAt(g.fields, a.x, a.y) : undefined, toField = b ? fieldAt(g.fields, b.x, b.y) : undefined;
    if (!a || !b || !fromField || !toField) { notify('移动位置超出花田范围'); return; }
    if (from === to) return;
    if (fromField.locked || toField.locked || g.locks.includes(from) || g.locks.includes(to)) { notify('移动涉及锁定区域，无法操作'); return; }
    const plant = g.layout[from];
    if (!plant) { notify('起始格没有可移动的花'); return; }
    if (g.layout[to] !== undefined) { notify('目标格已有花，不能重叠'); return; }
    if (g.tiles[to] !== undefined) { notify(`${to} 已有地形标记，不能放花`); return; }
    const layout = { ...g.layout, [to]: { ...plant } };
    delete layout[from];
    applyEdit({ ...g, layout }, `已移动 ${plant.id} 到 ${to}`, { selectKey: to });
  };

  const changeStage = (next: Stage): void => {
    if (!editable) return;
    const plant = g.layout[pos];
    if (!plant || plant.stage === next) return;
    const coord = parseKey(pos), field = coord ? fieldAt(g.fields, coord.x, coord.y) : undefined;
    if (!field) { notify('所选位置超出花田范围'); return; }
    if (field.locked || g.locks.includes(pos)) { notify('所选位置已锁定，无法修改生长状态'); return; }
    const layout = { ...g.layout, [pos]: { ...plant, stage: next } };
    applyEdit({ ...g, layout }, `已将 ${plant.id} 改为${stages[next]}`, { selectKey: pos });
  };

  const addField = (): void => {
    const x = parseIntStrict(addForm.x), y = parseIntStrict(addForm.y), w = parseIntStrict(addForm.w), h = parseIntStrict(addForm.h);
    if (x === null || y === null || x < 1 || y < 1) { notify('花田 X、Y 需为正整数'); return; }
    if (w === null || h === null || w < 1 || h < 1 || w > 100 || h > 100) { notify('花田宽高需为 1–100 的整数'); return; }
    if (!Number.isSafeInteger(x + w - 1) || !Number.isSafeInteger(y + h - 1)) { notify('花田坐标超出可表示范围'); return; }
    const inputName = addForm.name.trim();
    if (inputName && fields.some(f => f.name === inputName)) { notify('已存在同名花田，请更换名称'); return; }
    const rect = { x, y, w, h }, conflict = fields.find(f => overlaps(rect, f));
    if (conflict) { notify(`新花田与「${conflict.name}」重叠`); return; }
    const id = uniqueValue(new Set(fields.map(f => f.id)), n => `field-${n}`, fields.length + 1);
    const name = inputName || uniqueValue(new Set(fields.map(f => f.name)), n => `花田 ${n}`, fields.length + 1);
    const ok = applyEdit({ ...g, fields: [...fields, { id, name, x, y, w, h, locked: false }] }, `已新增「${name}」`);
    if (ok) setAddForm(prev => ({ ...prev, name: '' }));
  };

  const startExpand = (field: Field): void => {
    if (field.locked) { notify('该花田已锁定区域，请先解除区域锁'); return; }
    setExpandingId(field.id); setExpW(String(field.w)); setExpH(String(field.h));
  };

  const applyExpand = (): void => {
    if (!expandingId) return;
    const field = fields.find(item => item.id === expandingId);
    if (!field) { setExpandingId(null); return; }
    if (field.locked) { notify('该花田已锁定区域，请先解除区域锁'); return; }
    const w = parseIntStrict(expW), h = parseIntStrict(expH);
    if (w === null || h === null || w < 1 || h < 1 || w > 100 || h > 100) { notify('宽高需为 1–100 的整数'); return; }
    if (w < field.w || h < field.h) { notify('扩建不能缩小花田'); return; }
    if (w === field.w && h === field.h) { notify('宽高未变更'); return; }
    const rect = { x: field.x, y: field.y, w, h }, conflict = fields.find(item => item.id !== field.id && overlaps(rect, item));
    if (conflict) { notify(`扩建后与「${conflict.name}」重叠`); return; }
    const ok = applyEdit({ ...g, fields: fields.map(item => (item.id === field.id ? { ...field, w, h } : item)) }, `已将「${field.name}」扩建至 ${w}×${h}`);
    if (ok) setExpandingId(null);
  };

  const deleteField = (field: Field): void => {
    const live = fields.find(item => item.id === field.id);
    if (!live) return;
    if (live.locked) { notify('该花田已锁定区域，请先解除区域锁'); return; }
    if (Object.keys(g.layout).some(key => keyInField(live, key))) { notify(`「${live.name}」内还有花，只能删除空田`); return; }
    if (g.locks.some(key => keyInField(live, key))) { notify(`「${live.name}」内仍有锁格，请先解锁`); return; }
    const tiles = { ...g.tiles };
    for (const key of Object.keys(tiles)) if (keyInField(live, key)) delete tiles[key];
    const ok = applyEdit({ ...g, fields: fields.filter(item => item.id !== live.id), tiles }, `已删除「${live.name}」`);
    if (ok && expandingId === live.id) setExpandingId(null);
  };

  const toggleFieldLock = (field: Field): void => {
    const live = fields.find(item => item.id === field.id);
    if (!live) return;
    const nextFields = fields.map(item => (item.id === live.id ? { ...item, locked: !item.locked } : item));
    applyEdit({ ...g, fields: nextFields }, live.locked ? `已解除「${live.name}」区域锁` : `已锁定「${live.name}」整块区域`);
  };

  const copyTerrain = (): void => {
    if (!sourceField || !targetField || sourceField.id === targetField.id) { notify('请选择来源和目标花田'); return; }
    if (targetField.locked) { notify('目标花田已锁定区域，请先解除区域锁'); return; }
    const tiles = { ...g.tiles }, lockedKeys = new Set(g.locks), maxX = Math.min(sourceField.w, targetField.w), maxY = Math.min(sourceField.h, targetField.h);
    let count = 0;
    for (let dx = 0; dx < maxX; dx += 1) for (let dy = 0; dy < maxY; dy += 1) {
      const fromKey = `${sourceField.x + dx},${sourceField.y + dy}`, toKey = `${targetField.x + dx},${targetField.y + dy}`, nextTile = g.tiles[fromKey];
      if (nextTile === tiles[toKey]) continue;
      if (nextTile !== undefined && g.layout[toKey] !== undefined) { notify(`目标格 ${toKey} 有花，请先收回后再复制地形`); return; }
      if (lockedKeys.has(toKey)) { notify(`目标区域包含锁格 ${toKey}，无法复制地形`); return; }
      if (nextTile === undefined) delete tiles[toKey]; else tiles[toKey] = nextTile;
      count += 1;
    }
    if (count === 0) { notify('目标区域地形已一致，无需复制'); return; }
    applyEdit({ ...g, tiles }, `已复制地形到「${targetField.name}」，花未变动`);
  };
  const stageOptions = STAGES.map(stage => <option key={stage} value={stage}>{stages[stage]}</option>);
  const tertiaryTools = TOOLS.filter(({ id }) => SECONDARY_TOOL_IDS.includes(id));
  const primaryTools = TOOLS.filter(({ id }) => PRIMARY_TOOL_IDS.includes(id));
  return (
    <section className="pfe-root">
      {editable && editToolsOpen && (
        <div className="pfe-toolbar">
          <div className="pfe-tools" role="toolbar" aria-label="花田工具">
            {primaryTools.map(({ id, label, hint, Icon }) => (
              <button
                key={id}
                type="button"
                title={hint}
                aria-pressed={tool === id}
                className={`pfe-btn pfe-tool${tool === id ? ' pfe-active' : ''}`}
                onClick={() => { setTool(id); setEditOpen(false); }}
              >
                <Icon size={14} strokeWidth={1.8} aria-hidden /><span>{label}</span>
              </button>
            ))}
            <div className="pfe-edit-wrap">
              <button
                type="button"
                className={`pfe-btn pfe-edit-trigger${editOpen ? ' pfe-active' : ''}`}
                aria-expanded={editOpen}
                onClick={() => setEditOpen(v => !v)}
              >
                编辑<ChevronDown size={13} aria-hidden />
              </button>
              {editOpen && (
                <>
                  <div className="pfe-edit-backdrop" onClick={() => setEditOpen(false)} />
                  <div className="pfe-edit-menu" role="menu" aria-label="更多编辑工具">
                    <div className="pfe-edit-grid">
                      {tertiaryTools.map(({ id, label, hint, Icon }) => (
                        <button
                          key={id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={tool === id}
                          title={hint}
                          className={`pfe-edit-item${tool === id ? ' pfe-active' : ''}`}
                          onClick={() => { setTool(id); setEditOpen(false); }}
                        >
                          <Icon size={14} strokeWidth={1.8} aria-hidden /><span>{label}</span>
                        </button>
                      ))}
                    </div>
                    <div className="pfe-edit-sep" />
                    <div className="pfe-edit-row">
                      <button type="button" className="pfe-edit-item" disabled={undoStack.length === 0} onClick={() => { undo(); setEditOpen(false); }}>
                        <Undo2 size={14} aria-hidden /><span>撤销</span>
                      </button>
                      <button type="button" className="pfe-edit-item" disabled={redoStack.length === 0} onClick={() => { redo(); setEditOpen(false); }}>
                        <Redo2 size={14} aria-hidden /><span>重做</span>
                      </button>
                    </div>
                    {selectedPlant && (
                      <div className="pfe-edit-row">
                        <span className="pfe-edit-label">选中花阶段</span>
                        <select
                          className="pfe-select"
                          aria-label="修改选中花的生长状态"
                          value={selectedPlant.stage}
                          disabled={selectedLocked}
                          onChange={e => { const v = e.target.value; if (isStage(v)) changeStage(v); }}
                        >
                          {stageOptions}
                        </select>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
          {tool === 'plant' && (
            <div className="pfe-options">
              <div className="pfe-optiongroup">
                <label className="pfe-label">花名<select className="pfe-select pfe-flower" aria-label="种植花名" title={flowerId} value={flowerId} onChange={e => setFlowerId(e.target.value)}>{flowerId === '' && <option value="">请选择</option>}{flowerIds.map(id => <option key={id} value={id}>{id}</option>)}</select></label>
                <label className="pfe-label">阶段<select className="pfe-select" aria-label="种植阶段" value={stageSel} onChange={e => { const v = e.target.value; if (isStage(v)) setStageSel(v); }}>{stageOptions}</select></label>
                <span className="pfe-count">库存 {stockQty}</span>
              </div>
            </div>
          )}
          {tool === 'registerBud' && (
            <div className="pfe-options">
              <div className="pfe-optiongroup">
                <label className="pfe-label">花名<select className="pfe-select pfe-flower" aria-label="登记花苞花名" title={flowerId} value={flowerId} onChange={e => setFlowerId(e.target.value)}>{flowerId === '' && <option value="">请选择</option>}{flowerIds.map(id => <option key={id} value={id}>{id}</option>)}</select></label>
                <span className="pfe-count">登记为花苞，不改背包</span>
              </div>
            </div>
          )}
          {onCloseEditTools && (
            <button type="button" className="pfe-btn" style={{ marginLeft: 'auto' }} onClick={onCloseEditTools}>
              <X size={13} aria-hidden />
              <span>完成编辑</span>
            </button>
          )}
        </div>
      )}
      <Board g={s.garden} plan={s.plans[s.selected]} view={view} only={only} pos={pos} borders={borders} categories={categories}
        groups={view === 'actual' ? currentGroups(s.garden) : (s.plans[s.selected]?.groups ?? [])}
        onCells={handleCells} onMove={handleMove} tool={view === 'actual' && editToolsOpen ? tool : 'inspect'}
        onFocusField={onFocusField} onCameraInteract={onCameraInteract}
        savedCamera={savedCamera} onCameraChange={onCameraChange} />
      {regionOpen && (
        <div className="pfe-drawer-backdrop" onClick={onRegionClose}>
          <aside className="pfe-drawer" role="dialog" aria-modal="true" aria-label="区域管理" onClick={e => e.stopPropagation()}>
            <header className="pfe-drawer-head">
              <h2>区域管理</h2>
              <button type="button" className="pfe-icon-btn" aria-label="关闭区域管理" onClick={onRegionClose}><X size={17} /></button>
            </header>
            <div className="pfe-drawer-body">
              <div className="pfe-manage-body">
                <div className="pfe-manage-row">
                  <span className="pfe-rowlabel">新增田</span>
                  <label className="pfe-label">名称<input className="pfe-input pfe-name" type="text" aria-label="新增花田名称" placeholder="自动命名" value={addForm.name} onChange={e => setAddForm({ ...addForm, name: e.target.value })} /></label>
                  <label className="pfe-label">X<input className="pfe-input pfe-num" type="number" min={1} step={1} aria-label="新增花田 X" value={addForm.x} onChange={e => setAddForm({ ...addForm, x: e.target.value })} /></label>
                  <label className="pfe-label">Y<input className="pfe-input pfe-num" type="number" min={1} step={1} aria-label="新增花田 Y" value={addForm.y} onChange={e => setAddForm({ ...addForm, y: e.target.value })} /></label>
                  <label className="pfe-label">宽<input className="pfe-input pfe-num" type="number" min={1} max={100} step={1} aria-label="新增花田宽" value={addForm.w} onChange={e => setAddForm({ ...addForm, w: e.target.value })} /></label>
                  <label className="pfe-label">高<input className="pfe-input pfe-num" type="number" min={1} max={100} step={1} aria-label="新增花田高" value={addForm.h} onChange={e => setAddForm({ ...addForm, h: e.target.value })} /></label>
                  <button type="button" className="pfe-btn" onClick={addField}>新增花田</button>
                </div>
                {fields.length > 0 && (
                  <div className="pfe-manage-row">
                    <span className="pfe-rowlabel">复制地形</span>
                    <select className="pfe-select" aria-label="复制地形来源花田" value={sourceId} onChange={e => setCopyFrom(e.target.value)}>{fields.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select><span aria-hidden="true">→</span>
                    <select className="pfe-select" aria-label="复制地形目标花田" value={targetId} onChange={e => setCopyTo(e.target.value)}>{targetId === '' && <option value="">无其他花田</option>}{fields.filter(f => f.id !== sourceId).map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select>
                    <button type="button" className="pfe-btn" title="按左上角对齐复制地形，不复制花" disabled={targetId === ''} onClick={copyTerrain}>复制（不含花）</button>
                  </div>
                )}
                {fields.length === 0 ? <p className="pfe-empty">暂无花田，请先新增。</p> : (
                  <div className="pfe-field-list">
                    {fields.map(field => (
                      <div className="pfe-field-item" key={field.id}>
                        <div className="pfe-field-head">
                          <strong>{field.name}</strong><span className="pfe-field-meta">{field.w}×{field.h}</span>{field.locked && <span className="pfe-tag">区域已锁</span>}
                          <div className="pfe-field-actions">
                            <button type="button" className="pfe-btn pfe-mini" onClick={() => startExpand(field)}>扩建</button><button type="button" className="pfe-btn pfe-mini" onClick={() => toggleFieldLock(field)}>{field.locked ? '解除区域锁' : '锁定区域'}</button><button type="button" className="pfe-btn pfe-mini pfe-danger" onClick={() => deleteField(field)}>删除</button>
                          </div>
                        </div>
                        {expandingId === field.id && (
                          <div className="pfe-expand">
                            <span>扩建：宽</span><input className="pfe-input pfe-num" type="number" min={field.w} max={100} step={1} aria-label={`${field.name} 扩建宽度`} value={expW} onChange={e => setExpW(e.target.value)} /><span>高</span><input className="pfe-input pfe-num" type="number" min={field.h} max={100} step={1} aria-label={`${field.name} 扩建高度`} value={expH} onChange={e => setExpH(e.target.value)} />
                            <button type="button" className="pfe-btn pfe-mini pfe-primary" onClick={applyExpand}>应用</button><button type="button" className="pfe-btn pfe-mini" onClick={() => setExpandingId(null)}>取消</button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </aside>
        </div>
      )}
    </section>
  );
}
