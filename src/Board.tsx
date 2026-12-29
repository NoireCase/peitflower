import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { ArrowRight, Ban, Lock, Maximize2, Minus, Plus, ZoomIn, ZoomOut } from 'lucide-react';
import type { Field, Garden, Group, Plan, Plant, Tile } from './model';
import { quality, stages } from './data';
import { recipeKey } from './tasks';
import { predictSpawnSlots } from './spawnPredict';
import { Bloom } from './ui';
import './board.css';

export type BoardCamera = {
  tx: number;
  ty: number;
  scale: number;
  userAdjusted: boolean;
  boundsSig?: string;
};

export type BoardProps = {
  g: Garden;
  plan?: Plan;
  view: 'actual' | 'plan' | 'diff';
  only: boolean;
  pos: string;
  groups: Group[];
  onCells: (keys: string[]) => void;
  onMove: (from: string, to: string) => void;
  tool: string;
  borders?: boolean;
  categories?: Record<string, string>;
  onFocusField?: (fieldId: string) => void;
  onCameraInteract?: (kind: 'pan' | 'zoom') => void;
  savedCamera?: BoardCamera | null;
  onCameraChange?: (cam: BoardCamera) => void;
};

type DragState = { mode: 'select' | 'move'; a: string; b: string };
type DragRef = { pointerId: number; mode: 'single' | 'select' | 'move'; anchor: string; target: string };
type DiffKind = 'add' | 'remove' | 'move-from' | 'move-to' | 'replace';
type DiffMark = { kind: DiffKind; plant: Plant; from?: Plant };
type Camera = { tx: number; ty: number; scale: number };
type PanRef = { pointerId: number; startX: number; startY: number; startTx: number; startTy: number; notified: boolean };
type PairGroup = { a: string; b: string; space: string; child: string; key: string };
type PairEdge = { color: string; top: boolean; right: boolean; bottom: boolean; left: boolean };

const BASE_CELL = 24;
const MIN_SCALE = 0.25;
const MAX_SCALE = 3.5;
const CELL_LIMIT = 50000;
const TILE_LABEL: Record<Tile, string> = { road: '道路', block: '路障', off: '停用', reserve: '预留' };
const MARK_LABEL: Record<DiffKind, string> = { add: '新增', remove: '移除', 'move-from': '移动起点', 'move-to': '移动终点', replace: '同格替换' };
const PAIR_COLORS = ['#2f7d5b', '#c26a2e', '#3a6fb0', '#9b4d9e', '#b0902a', '#2a8a8a', '#b3453f', '#5d6f2f'];
const RARE_NEW_MARK = '｜今日稀有新增';

function parseKey(key: string): { x: number; y: number } | null {
  const parts = key.split(',');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  return Number.isInteger(x) && Number.isInteger(y) ? { x, y } : null;
}

function rectKeys(a: string, b: string): string[] {
  const pa = parseKey(a);
  const pb = parseKey(b);
  if (!pa || !pb) return a ? [a] : [];
  const keys: string[] = [];
  const x1 = Math.min(pa.x, pb.x);
  const x2 = Math.max(pa.x, pb.x);
  const y1 = Math.min(pa.y, pb.y);
  const y2 = Math.max(pa.y, pb.y);
  for (let y = y1; y <= y2; y += 1) {
    for (let x = x1; x <= x2; x += 1) keys.push(`${x},${y}`);
  }
  return keys;
}

function samePlant(a?: Plant, b?: Plant): boolean {
  if (a === b) return true;
  return !!a && !!b && a.id === b.id && a.stage === b.stage;
}

const clampScale = (n: number) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, n));

function categoryTone(category?: string): string {
  if (!category) return '';
  if (category.includes('隔离')) return 'gap';
  if (category.includes('竞争') && (category.includes('生花') || category.includes('繁育'))) return 'contest';
  if (category.includes('待熟') || category.includes('待成') || category.includes('未成熟') || category.includes('花苞')) return 'pending';
  if (category.includes('生花') || category.includes('繁育位')) return 'space';
  if (category.includes('锁定')) return 'locked';
  if (category.includes('备用') || category.includes('储备') || category.includes('育苗')) return 'reserve';
  if (category.includes('亲本')) return 'parent';
  if (category.includes('普通') || category.includes('空地')) return 'empty';
  return '';
}

export function Board({
  g,
  plan,
  view,
  only,
  pos,
  groups,
  onCells,
  onMove,
  tool,
  borders = false,
  categories,
  onFocusField,
  onCameraInteract,
  savedCamera,
  onCameraChange,
}: BoardProps) {
  const [cam, setCam] = useState<Camera>(() =>
    savedCamera?.userAdjusted
      ? { tx: savedCamera.tx, ty: savedCamera.ty, scale: savedCamera.scale }
      : { tx: 20, ty: 26, scale: 1 },
  );
  const [panning, setPanning] = useState(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [focusId, setFocusId] = useState('');
  const [hoveredFieldId, setHoveredFieldId] = useState<string | null>(null);
  const [hoveredSpawnKey, setHoveredSpawnKey] = useState<string>('');
  const viewportRef = useRef<HTMLDivElement>(null);
  const camRef = useRef<Camera>(cam);
  const dragRef = useRef<DragRef | null>(null);
  const panRef = useRef<PanRef | null>(null);
  const clickStamp = useRef(-Infinity);
  const autoFitRef = useRef(!savedCamera?.userAdjusted);
  const restoredBoundsRef = useRef<string | null>(
    savedCamera?.userAdjusted ? (savedCamera.boundsSig ?? '') : null,
  );
  const interactRef = useRef(onCameraInteract);
  interactRef.current = onCameraInteract;
  const cameraChangeRef = useRef(onCameraChange);
  cameraChangeRef.current = onCameraChange;
  const boundsSigRef = useRef('');

  const commitCam = useCallback((next: Camera, userAdjusted?: boolean) => {
    camRef.current = next;
    setCam(next);
    if (userAdjusted !== undefined) {
      cameraChangeRef.current?.({
        tx: next.tx,
        ty: next.ty,
        scale: next.scale,
        userAdjusted,
        boundsSig: boundsSigRef.current,
      });
    }
  }, []);

  const isActual = view === 'actual';
  const browseMode = Boolean(onFocusField) && (!isActual || tool === 'inspect');
  const layout = view === 'actual' ? g.layout : plan?.layout ?? g.layout;
  const fields = g.fields.filter((f) => [f.x, f.y, f.w, f.h].every(Number.isInteger) && f.w > 0 && f.h > 0);

  const fieldAt = new Map<string, Field>();
  for (const f of fields) {
    for (let y = f.y; y < f.y + f.h; y += 1) {
      for (let x = f.x; x < f.x + f.w; x += 1) fieldAt.set(`${x},${y}`, f);
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (key?: string | null) => {
    if (!key) return;
    const p = parseKey(key);
    if (!p) return;
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  };
  for (const f of fields) {
    minX = Math.min(minX, f.x);
    minY = Math.min(minY, f.y);
    maxX = Math.max(maxX, f.x + f.w - 1);
    maxY = Math.max(maxY, f.y + f.h - 1);
  }
  Object.keys(g.tiles).forEach(include);
  g.locks.forEach(include);
  Object.keys(g.layout).forEach(include);
  groups.forEach((grp) => {
    include(grp.a);
    include(grp.b);
    include(grp.space);
  });
  if (plan) {
    Object.keys(plan.layout).forEach(include);
    plan.steps.forEach((step) => {
      include(step.from);
      include(step.to);
    });
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    minX = 1; minY = 1; maxX = 6; maxY = 6;
  }
  const bigSpan = (maxX - minX + 1) * (maxY - minY + 1) > CELL_LIMIT;
  const activeField = fields.find((f) => f.id === focusId) ?? fields[0];
  const viewMinX = bigSpan ? activeField?.x ?? minX : minX;
  const viewMinY = bigSpan ? activeField?.y ?? minY : minY;
  const viewMaxX = bigSpan ? (activeField ? activeField.x + activeField.w - 1 : minX) : maxX;
  const viewMaxY = bigSpan ? (activeField ? activeField.y + activeField.h - 1 : minY) : maxY;
  const cols = viewMaxX - viewMinX + 1;
  const rows = viewMaxY - viewMinY + 1;
  const planeW = cols * BASE_CELL;
  const planeH = rows * BASE_CELL;
  const xs = Array.from({ length: cols }, (_, i) => viewMinX + i);
  const ys = Array.from({ length: rows }, (_, i) => viewMinY + i);
  const regionFields = bigSpan ? (activeField ? [activeField] : []) : fields;

  const inferredRoads = new Map<string, boolean>();
  {
    const left = fields.filter((f) => f.x === 1 && f.w === 17);
    const right = fields.filter((f) => f.x === 21 && f.w === 23);
    if (fields.length === 11 && left.length === 8 && right.length === 3 && left.every((f) => f.h === 4)) {
      const all = [...left, ...right];
      const top = Math.min(...all.map((f) => f.y));
      const bottom = Math.max(...all.map((f) => f.y + f.h - 1));
      for (let y = top; y <= bottom; y += 1) {
        for (const x of [18, 19, 20]) {
          const key = `${x},${y}`;
          if (!fieldAt.has(key)) inferredRoads.set(key, x === 19);
        }
      }
    }
  }

  const memberGroups = new Map<string, number[]>();
  const spaceGroups = new Map<string, { no: number; child: string }[]>();
  groups.forEach((grp, idx) => {
    const no = idx + 1;
    for (const key of [grp.a, grp.b]) {
      if (!key) continue;
      const list = memberGroups.get(key) ?? [];
      list.push(no);
      memberGroups.set(key, list);
    }
    if (grp.space) {
      const list = spaceGroups.get(grp.space) ?? [];
      list.push({ no, child: grp.child });
      spaceGroups.set(grp.space, list);
    }
  });

  const albumSet = useMemo(() => new Set(g.album), [g.album]);
  const spawnMap = useMemo(
    () => predictSpawnSlots(g, layout, albumSet),
    [g, layout, albumSet],
  );
  const selectedSpawnParents = useMemo(() => {
    const info = pos ? spawnMap.get(pos) : undefined;
    return info ? new Set(info.parentKeys) : null;
  }, [pos, spawnMap]);
  const hoveredSpawnInfo = hoveredSpawnKey ? spawnMap.get(hoveredSpawnKey) : undefined;

  const changed = new Set<string>();
  const marks = new Map<string, DiffMark[]>();
  if (plan) {
    const keys = new Set([...Object.keys(g.layout), ...Object.keys(plan.layout)]);
    const removals: { key: string; plant: Plant }[] = [];
    const additions: { key: string; plant: Plant }[] = [];
    keys.forEach((key) => {
      const a = g.layout[key];
      const b = plan.layout[key];
      if (samePlant(a, b)) return;
      changed.add(key);
      if (a) removals.push({ key, plant: a });
      if (b) additions.push({ key, plant: b });
    });
    if (view === 'diff') {
      const pushMark = (key: string, mark: DiffMark) => {
        const list = marks.get(key) ?? [];
        list.push(mark);
        marks.set(key, list);
      };
      const usedRemoval = new Set<number>();
      const usedAddition = new Set<number>();
      removals.forEach((rem, i) => {
        const j = additions.findIndex((add, idx) => !usedAddition.has(idx) && add.key !== rem.key && samePlant(add.plant, rem.plant));
        if (j < 0) return;
        usedRemoval.add(i);
        usedAddition.add(j);
        pushMark(rem.key, { kind: 'move-from', plant: rem.plant });
        pushMark(additions[j].key, { kind: 'move-to', plant: additions[j].plant });
      });
      const restRemovals = removals.filter((_, idx) => !usedRemoval.has(idx));
      const restAdditions = additions.filter((_, idx) => !usedAddition.has(idx));
      const replacedAdds = new Set<number>();
      restRemovals.forEach((rem) => {
        const j = restAdditions.findIndex((add, idx) => !replacedAdds.has(idx) && add.key === rem.key);
        if (j >= 0) {
          replacedAdds.add(j);
          pushMark(rem.key, { kind: 'replace', plant: restAdditions[j].plant, from: rem.plant });
        } else {
          pushMark(rem.key, { kind: 'remove', plant: rem.plant });
        }
      });
      restAdditions.forEach((add, idx) => {
        if (!replacedAdds.has(idx)) pushMark(add.key, { kind: 'add', plant: add.plant });
      });
    }
  }

  const lockSet = new Set(g.locks);
  const pairGroups: PairGroup[] = [];
  const pairEdges = new Map<string, PairEdge>();
  const activeCells = new Set<string>();
  const activeTargets = new Map<string, string>();
  {
    const covered = new Set<string>();
    groups.forEach((grp) => {
      const pa = layout[grp.a];
      const pb = layout[grp.b];
      if (!pa || !pb) return;
      const order = grp.a < grp.b ? `${grp.a}~${grp.b}` : `${grp.b}~${grp.a}`;
      const id = `${order}~${grp.child}`;
      if (covered.has(id)) return;
      covered.add(id);
      pairGroups.push({ a: grp.a, b: grp.b, space: grp.space, child: grp.child, key: recipeKey(pa.id, pb.id, grp.child) });
    });
  }
  if (borders) {
    const primary = new Map<string, PairGroup>();
    for (const pg of pairGroups) {
      for (const cellKey of [pg.a, pg.b, pg.space]) {
        if (cellKey && !primary.has(cellKey)) primary.set(cellKey, pg);
      }
    }
    const regionId = new Map<string, number>();
    const regionColor = new Map<number, string>();
    let regionCount = 0;
    for (const cellKey of primary.keys()) {
      if (regionId.has(cellKey)) continue;
      const pg = primary.get(cellKey);
      if (!pg) continue;
      const cur = regionCount;
      regionCount += 1;
      regionColor.set(cur, PAIR_COLORS[cur % PAIR_COLORS.length]);
      const queue = [cellKey];
      regionId.set(cellKey, cur);
      while (queue.length > 0) {
        const key = queue.pop() as string;
        const p = parseKey(key);
        if (!p) continue;
        for (const [nx, ny] of [[p.x + 1, p.y], [p.x - 1, p.y], [p.x, p.y + 1], [p.x, p.y - 1]]) {
          const nk = `${nx},${ny}`;
          if (regionId.has(nk)) continue;
          const np = primary.get(nk);
          if (!np || np.key !== pg.key) continue;
          regionId.set(nk, cur);
          queue.push(nk);
        }
      }
    }
    for (const [key, pg] of primary) {
      const id = regionId.get(key);
      if (id === undefined) continue;
      const p = parseKey(key);
      if (!p) continue;
      const same = (nx: number, ny: number): boolean => {
        const nk = `${nx},${ny}`;
        return regionId.get(nk) === id && primary.get(nk)?.key === pg.key;
      };
      pairEdges.set(key, {
        color: regionColor.get(id) ?? PAIR_COLORS[0],
        top: !same(p.x, p.y - 1),
        right: !same(p.x + 1, p.y),
        bottom: !same(p.x, p.y + 1),
        left: !same(p.x - 1, p.y),
      });
    }
  }
  for (const pg of pairGroups) {
    if (pg.a === pos || pg.b === pos || (pg.space !== '' && pg.space === pos)) {
      for (const cellKey of [pg.a, pg.b, pg.space]) if (cellKey) activeCells.add(cellKey);
      if (pg.space) activeTargets.set(pg.space, pg.child);
    }
  }
  const boxKeys = drag?.mode === 'select' ? new Set(rectKeys(drag.a, drag.b)) : null;
  const bloomSize = Math.round(BASE_CELL * (view === 'actual' || view === 'plan' ? 0.78 : 0.72));
  const iconSize = Math.round(BASE_CELL * 0.36);
  const rootStyle = { '--pfb-cell': `${BASE_CELL}px` } as CSSProperties;

  const fit = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    const padLeft = 20;
    const padRight = 20;
    const padTop = 26;
    const padBottom = 56;
    const availW = Math.max(80, vw - padLeft - padRight);
    const availH = Math.max(80, vh - padTop - padBottom);
    const scale = clampScale(Math.min(availW / planeW, availH / planeH));
    const tx = padLeft + (availW - planeW * scale) / 2;
    const ty = padTop + (availH - planeH * scale) / 2;
    commitCam({ tx, ty, scale }, false);
  }, [planeW, planeH, commitCam]);

  const boundsSig = `${cols}x${rows}:${bigSpan ? '1' : '0'}:${activeField?.id ?? ''}:${viewMinX},${viewMinY}`;
  boundsSigRef.current = boundsSig;

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number, notifyInteract = true) => {
    const vp = viewportRef.current;
    const cur = camRef.current;
    const nextScale = clampScale(cur.scale * factor);
    if (Math.abs(nextScale - cur.scale) < 0.0001) return;
    const ax = cx ?? (vp ? vp.clientWidth / 2 : 0);
    const ay = cy ?? (vp ? vp.clientHeight / 2 : 0);
    const worldX = (ax - cur.tx) / cur.scale;
    const worldY = (ay - cur.ty) / cur.scale;
    autoFitRef.current = false;
    commitCam({
      tx: ax - worldX * nextScale,
      ty: ay - worldY * nextScale,
      scale: nextScale,
    }, true);
    if (notifyInteract) interactRef.current?.('zoom');
  }, [commitCam]);

  useEffect(() => {
    if (restoredBoundsRef.current !== null) {
      const savedSig = restoredBoundsRef.current;
      restoredBoundsRef.current = null;
      if (savedSig === '' || savedSig === boundsSig) {
        autoFitRef.current = false;
        return;
      }
    }
    autoFitRef.current = true;
    fit();
  }, [boundsSig, fit]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || typeof ResizeObserver === 'undefined') return undefined;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (!autoFitRef.current) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fit());
    });
    ro.observe(vp);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [fit]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = vp.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      zoomAt(event.deltaY < 0 ? 1.14 : 1 / 1.14, mx, my, true);
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  useEffect(() => {
    if (!pos) return;
    const coord = parseKey(pos);
    if (!coord) return;
    const owner = g.fields.find((f) => coord.x >= f.x && coord.x < f.x + f.w && coord.y >= f.y && coord.y < f.y + f.h);
    if (bigSpan && owner && activeField?.id !== owner.id) {
      setFocusId(owner.id);
      return;
    }
    const vp = viewportRef.current;
    if (!vp || vp.clientWidth <= 0 || vp.clientHeight <= 0) return;
    const cur = camRef.current;
    const x0 = (coord.x - viewMinX) * BASE_CELL * cur.scale + cur.tx;
    const y0 = (coord.y - viewMinY) * BASE_CELL * cur.scale + cur.ty;
    const cellScreen = BASE_CELL * cur.scale;
    const pad = 28;
    let nextTx = cur.tx;
    let nextTy = cur.ty;
    if (x0 < pad) nextTx += pad - x0;
    else if (x0 + cellScreen > vp.clientWidth - pad) nextTx -= x0 + cellScreen - (vp.clientWidth - pad);
    if (y0 < pad) nextTy += pad - y0;
    else if (y0 + cellScreen > vp.clientHeight - 60) nextTy -= y0 + cellScreen - (vp.clientHeight - 60);
    if (nextTx !== cur.tx || nextTy !== cur.ty) {
      commitCam({ tx: nextTx, ty: nextTy, scale: cur.scale }, !autoFitRef.current);
    }
  }, [pos, bigSpan, activeField?.id, g.fields, viewMinX, viewMinY, commitCam]);

  useEffect(() => {
    if (!browseMode) setHoveredFieldId(null);
  }, [browseMode]);

  const startPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || (e.button !== 2 && e.button !== 1)) return;
    e.preventDefault();
    const vp = e.currentTarget;
    try { vp.setPointerCapture?.(e.pointerId); } catch { /* 忽略不支持捕获的环境 */ }
    setPanning(true);
    autoFitRef.current = false;
    panRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startTx: camRef.current.tx,
      startTy: camRef.current.ty,
      notified: false,
    };
  };

  const movePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = panRef.current;
    if (!p) return;
    if (typeof p.pointerId === 'number' && typeof e.pointerId === 'number' && p.pointerId !== e.pointerId) return;
    const dx = e.clientX - p.startX;
    const dy = e.clientY - p.startY;
    if (!p.notified && Math.hypot(dx, dy) > 8) {
      p.notified = true;
      interactRef.current?.('pan');
    }
    commitCam({
      tx: p.startTx + dx,
      ty: p.startTy + dy,
      scale: camRef.current.scale,
    }, true);
  };

  const endPan = () => {
    panRef.current = null;
    setPanning(false);
  };

  const keyAtPoint = (e: { clientX: number; clientY: number; target: EventTarget | null }): string | null => {
    const x = e.clientX;
    const y = e.clientY;
    try {
      if (typeof document.elementFromPoint === 'function' && Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0)) {
        const el = document.elementFromPoint(x, y);
        if (el) {
          const hit = el.closest?.('[data-cell]');
          return hit ? hit.getAttribute('data-cell') : null;
        }
      }
    } catch { /* 忽略无布局环境的命中测试 */ }
    const target = e.target as Element | null;
    return target?.closest?.('[data-cell]')?.getAttribute('data-cell') ?? null;
  };

  const beginDrag = (e: ReactPointerEvent<HTMLDivElement>, key: string) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    const mode: DragRef['mode'] = !isActual || tool === 'inspect' ? 'single' : tool === 'move' ? 'move' : 'select';
    dragRef.current = { pointerId: e.pointerId, mode, anchor: key, target: key };
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* 忽略不支持捕获的环境 */ }
    if (mode !== 'single') setDrag({ mode, a: key, b: key });
  };

  const moveDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    if (typeof d.pointerId === 'number' && typeof e.pointerId === 'number' && d.pointerId !== e.pointerId) return;
    const key = keyAtPoint(e);
    if (!key || key === d.target) return;
    d.target = key;
    if (d.mode !== 'single') setDrag({ mode: d.mode, a: d.anchor, b: key });
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    if (typeof d.pointerId === 'number' && typeof e.pointerId === 'number' && d.pointerId !== e.pointerId) return;
    const key = keyAtPoint(e) ?? d.target;
    dragRef.current = null;
    setDrag(null);
    clickStamp.current = Date.now();
    if (d.mode === 'single') {
      if (browseMode && onFocusField) {
        const owner = fieldAt.get(d.anchor);
        if (owner) {
          onFocusField(owner.id);
          return;
        }
      }
      onCells([d.anchor]);
      return;
    }
    if (d.mode === 'move') {
      if (isActual && tool === 'move' && key && key !== d.anchor) onMove(d.anchor, key);
      return;
    }
    onCells(d.anchor === key ? [d.anchor] : rectKeys(d.anchor, key));
  };

  const cancelDrag = () => {
    dragRef.current = null;
    setDrag(null);
  };

  const cellClick = (key: string) => {
    if (Date.now() - clickStamp.current < 300) return;
    if (browseMode && onFocusField) {
      const owner = fieldAt.get(key);
      if (owner) {
        onFocusField(owner.id);
        return;
      }
    }
    if (!isActual || tool === 'inspect') {
      onCells([key]);
      return;
    }
    if (tool === 'move') return;
    onCells([key]);
  };

  const renderCell = (x: number, y: number) => {
    const key = `${x},${y}`;
    const field = fieldAt.get(key);
    const tile = g.tiles[key];
    const locked = lockSet.has(key);
    const members = memberGroups.get(key);
    const spaces = spaceGroups.get(key);
    const cellMarks = view === 'diff' && changed.has(key) ? marks.get(key) ?? [] : [];
    const mark = layout[key]
      ? cellMarks.find((m) => m.kind === 'add' || m.kind === 'move-to' || m.kind === 'replace') ?? cellMarks[0]
      : cellMarks.find((m) => m.kind === 'remove' || m.kind === 'move-from') ?? cellMarks[0];
    let plant: Plant | undefined = layout[key];
    let ghost = false;
    if (!plant && mark && (mark.kind === 'remove' || mark.kind === 'move-from')) {
      plant = g.layout[key] ?? mark.plant;
      ghost = true;
    }
    const rawCategory = categories?.[key];
    const categoryNewRare = Boolean(rawCategory && rawCategory.endsWith(RARE_NEW_MARK));
    const category = rawCategory
      ? rawCategory.endsWith(RARE_NEW_MARK)
        ? rawCategory.slice(0, -RARE_NEW_MARK.length)
        : rawCategory
      : undefined;
    const catTone = categoryTone(category);
    const edge = pairEdges.get(key);
    const active = activeCells.has(key);
    const activeChild = activeTargets.get(key);
    const immature = !!plant && plant.stage !== 'plant';
    const diffAllowsNew = view !== 'diff' || Boolean(mark && (mark.kind === 'add' || mark.kind === 'replace'));
    const rareNew = Boolean(
      plant &&
        !ghost &&
        categoryNewRare &&
        diffAllowsNew &&
        (quality(plant.id) === 'gold' || quality(plant.id) === 'purple'),
    );
    const spawnInfo = !plant && !tile ? spawnMap.get(key) : undefined;
    const validSpaceMark = !plant && !tile && (Boolean(spawnInfo) || Boolean(spaces) || catTone === 'space');
    const isSpawnParent = Boolean(selectedSpawnParents?.has(key));
    const road = !tile && inferredRoads.has(key);
    const roadMain = road && inferredRoads.get(key) === true;
    const dim = only && !!plan && !changed.has(key);
    const parts = [`第${x}列第${y}行`];
    if (category) { parts.push(`类别 ${category}`); parts.push(`坐标 ${key}`); }
    if (field) parts.push(field.name);
    if (tile) parts.push(TILE_LABEL[tile]);
    if (road) parts.push(roadMain ? '道路（主路）' : '道路（支路）');
    if (plant) parts.push(`${plant.id}·${stages[plant.stage]}${ghost ? '（原位置）' : ''}`);
    if (spawnInfo && spawnInfo.predictions.length > 0) {
      parts.push(`可出苗：${spawnInfo.predictions.slice(0, 3).map((pr) => `${pr.child}${pr.pending ? '(待开)' : ''}`).join('、')}`);
    }
    cellMarks.forEach((m) => {
      if (m.kind === 'replace' && m.from) parts.push(`同格替换：${m.from.id}·${stages[m.from.stage]} → ${m.plant.id}·${stages[m.plant.stage]}`);
      else parts.push(MARK_LABEL[m.kind]);
    });
    if (edge) parts.push('配对区');
    if (active) parts.push(activeChild !== undefined ? `配对目标 ${activeChild}` : '配对高亮');
    if (rareNew) parts.push('新获得稀有花卉');
    if (immature && plant) parts.push(`未成熟（${stages[plant.stage]}）`);
    if (members) members.forEach((no) => parts.push(`繁育组${no}`));
    if (spaces) spaces.forEach((sp) => parts.push(`繁育位·组${sp.no}·${sp.child}`));
    if (locked) parts.push('已锁定');
    else if (field?.locked) parts.push('田块已锁定');
    if (key === pos) parts.push('已选中');
    const title = browseMode && field ? `${parts.join(' · ')}（点击查看单田详情）` : parts.join(' · ');
    const cls = [
      'pfb-cell',
      field && 'pfb-field',
      field?.locked && 'pfb-field-locked',
      tile && `pfb-tile pfb-tile-${tile}`,
      locked && 'pfb-locked',
      plant && 'pfb-has-plant',
      plant?.stage === 'bud' && 'pfb-bud',
      plant && plant.stage !== 'plant' && 'pfb-immature',
      ghost && 'pfb-ghost',
      (spaces || spawnInfo) && !plant && !tile && 'pfb-space',
      spawnInfo?.hasRareOrNew && !plant && !tile && 'pfb-space-hot',
      validSpaceMark && 'pfb-space-valid',
      isSpawnParent && 'pfb-spawn-parent',
      catTone && `pfb-cat-${catTone}`,
      rareNew && 'pfb-rare-new',
      road && 'pfb-roadway',
      road && (roadMain ? 'pfb-roadway-main' : 'pfb-roadway-side'),
      edge && 'pfb-pair-cell',
      active && 'pfb-pair-active',
      activeChild !== undefined && 'pfb-pair-target',
      dim && 'pfb-dim',
      ...cellMarks.map((m) => `pfb-diff-${m.kind}`),
      key === pos && 'pfb-pos',
      boxKeys?.has(key) && 'pfb-box',
      drag?.mode === 'move' && drag.a === key && 'pfb-drag-from',
      drag?.mode === 'move' && drag.b === key && 'pfb-drag-to',
    ].filter(Boolean).join(' ');
    const cellStyle = {
      gridColumn: x - viewMinX + 1,
      gridRow: y - viewMinY + 1,
      ...(edge ? { '--pfb-pair-color': edge.color } : {}),
    } as CSSProperties;

    return (
      <div
        key={key}
        className={cls}
        data-cell={key}
        data-diff={mark?.kind}
        data-category={category}
        role="gridcell"
        title={title}
        aria-label={title}
        style={cellStyle}
        onPointerDown={(e) => beginDrag(e, key)}
        onPointerEnter={() => {
          if (browseMode && field) setHoveredFieldId(field.id);
          else if (browseMode) setHoveredFieldId(null);
          if (spawnInfo) setHoveredSpawnKey(key);
        }}
        onPointerLeave={() => {
          if (spawnInfo) setHoveredSpawnKey((cur) => (cur === key ? '' : cur));
        }}
        onClick={() => cellClick(key)}
      >
        {plant && <span className="pfb-bloom"><Bloom id={plant.id} size={bloomSize} /></span>}
        {spawnInfo?.hasRareOrNew && !plant && !tile && <i className="pfb-spawn-star" aria-hidden="true" />}
        {plant?.stage === 'bud' && <em className="pfb-bud-tag" aria-hidden="true">苞</em>}
        {tile === 'block' && <Ban className="pfb-block" size={iconSize} strokeWidth={2.2} aria-hidden="true" />}
        {edge && (
          <span className="pfb-pair-outline" aria-hidden="true">
            {edge.top && <i className="pfb-pair-edge pfb-pair-t" />}
            {edge.right && <i className="pfb-pair-edge pfb-pair-r" />}
            {edge.bottom && <i className="pfb-pair-edge pfb-pair-b" />}
            {edge.left && <i className="pfb-pair-edge pfb-pair-l" />}
          </span>
        )}
        {mark && (
          <span className={`pfb-mark pfb-mark-${mark.kind}`} aria-hidden="true">
            {mark.kind === 'add' ? <Plus size={iconSize} strokeWidth={3} /> : mark.kind === 'remove' ? <Minus size={iconSize} strokeWidth={3} /> : <ArrowRight size={iconSize} strokeWidth={3} />}
          </span>
        )}
        {locked && <Lock className="pfb-lock" size={Math.max(7, iconSize - 2)} strokeWidth={2.4} aria-hidden="true" />}
      </div>
    );
  };

  return (
    <section className={`pfb${panning ? ' pfb-pan' : ''}`} style={rootStyle} data-view={view} data-tool={tool} aria-label="花田棋盘">
      {bigSpan && (
        <div className="pfb-notice" role="status">
          <span>{fields.length > 0 ? '跨度过大，仅显示所选田块' : '暂无可定位田块'}</span>
          {fields.length > 0 && (
            <label className="pfb-focus">
              <select className="pfb-select" value={activeField?.id ?? ''} onChange={(e) => setFocusId(e.target.value)}>
                {fields.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </label>
          )}
        </div>
      )}
      <div
        ref={viewportRef}
        className="pfb-viewport"
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onPointerLeave={() => {
          setHoveredFieldId(null);
          setHoveredSpawnKey('');
        }}
      >
        <div
          className="pfb-plane"
          role="grid"
          aria-label="花田格子"
          style={{
            width: planeW,
            height: planeH,
            gridTemplateColumns: `repeat(${cols}, ${BASE_CELL}px)`,
            gridTemplateRows: `repeat(${rows}, ${BASE_CELL}px)`,
            transform: `translate3d(${cam.tx}px, ${cam.ty}px, 0) scale(${cam.scale})`,
          }}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={cancelDrag}
        >
          {ys.flatMap((y) => xs.map((x) => renderCell(x, y)))}
          {regionFields.map((f, fIdx) => {
            const isHovered = browseMode && hoveredFieldId === f.id;
            return (
              <div
                key={f.id}
                className={`pfb-region${f.locked ? ' pfb-region-locked' : ''}${isHovered ? ' is-hovered' : ''}`}
                style={{
                  left: (f.x - viewMinX) * BASE_CELL,
                  top: (f.y - viewMinY) * BASE_CELL,
                  width: f.w * BASE_CELL,
                  height: f.h * BASE_CELL,
                }}
              >
                {onFocusField ? (
                  <button
                    type="button"
                    className={`pfb-region-label is-clickable${isHovered ? ' is-hovered' : ''}`}
                    data-tour={fIdx === 0 ? 'first-field-btn' : undefined}
                    title={`点击进入 ${f.name}（${f.w}×${f.h}）单田详情`}
                    onPointerEnter={() => { if (browseMode) setHoveredFieldId(f.id); }}
                    onPointerLeave={() => setHoveredFieldId((cur) => (cur === f.id ? null : cur))}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onFocusField(f.id);
                    }}
                  >
                    {f.name}
                  </button>
                ) : (
                  <span className="pfb-region-label">{f.name}</span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {hoveredSpawnInfo && hoveredSpawnInfo.predictions.length > 0 && (
        <div className="pfb-spawn-tip" role="status" aria-live="polite">
          <span className="pfb-spawn-tip-head">可能出苗</span>
          <div className="pfb-spawn-tip-list">
            {hoveredSpawnInfo.predictions.slice(0, 4).map((pr, idx) => (
              <span key={`${pr.child}-${idx}`} className="pfb-spawn-tip-item">
                <Bloom id={pr.child} size={15} />
                <strong>{pr.child}</strong>
                {pr.pending && <em>待开</em>}
              </span>
            ))}
            {hoveredSpawnInfo.predictions.length > 4 && (
              <span className="pfb-spawn-tip-more">+{hoveredSpawnInfo.predictions.length - 4}</span>
            )}
          </div>
        </div>
      )}

      {/* 融合底部单栏：图例 + 缩放平移 */}
      <div className="pfb-bottom-bar" role="toolbar" aria-label="图例与地图缩放">
        <div className="pfb-legend-inline" aria-hidden="true">
          <span><i className="is-mature" />成熟花</span>
          <span><em className="pfb-bud-tag is-inline">苞</em>花苞</span>
          <span><i className="is-spawn" />出苗位</span>
          <span><i className="is-spawn-hot" />金花/新图鉴</span>
        </div>
        <span className="pfb-bar-sep" aria-hidden="true" />
        <div className="pfb-nav-inline">
          <span className="pfb-nav-hint">右键拖动 · 滚轮缩放</span>
          <button type="button" className="pfb-nav-btn" aria-label="缩小" title="缩小" onClick={() => zoomAt(1 / 1.2)}>
            <ZoomOut size={15} aria-hidden="true" />
          </button>
          <button type="button" className="pfb-nav-btn" aria-label="放大" title="放大" onClick={() => zoomAt(1.2)}>
            <ZoomIn size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="pfb-nav-btn pfb-nav-fit"
            aria-label="恢复全景"
            title="恢复全景（自适应全部花田）"
            onClick={() => {
              autoFitRef.current = true;
              fit();
            }}
          >
            <Maximize2 size={14} aria-hidden="true" /><span>全景</span>
          </button>
        </div>
      </div>
    </section>
  );
}
