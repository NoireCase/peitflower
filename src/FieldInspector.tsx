import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { ArrowLeft, ArrowRight, Ban, Check, Maximize2, Minus, Plus, ZoomIn, ZoomOut } from 'lucide-react';
import { flowers, quality, stages } from './data';
import type { Field, Garden, Layout, Plant, Recipe } from './model';
import { predictSpawnSlots } from './spawnPredict';
import { speciesOf } from './tasks';
import { Bloom } from './ui';
import './field-inspector.css';

export type CellRole = 'breed' | 'dye' | 'nursery' | 'blocked' | 'idle';

export type FieldCellInfo = {
  x: number;
  y: number;
  key: string;
  obstacle: boolean;
  plant: Plant | null;
  matureChecks: number;
  pendingChecks: number;
  blocked: boolean;
  spawnSlot: boolean;
  outOfFieldSpawns: number;
  children: string[];
  cellRole: CellRole;
};

export type FieldRecipeSummary = {
  a: string;
  b: string;
  child: string;
  self: boolean;
  maturePairs: number;
  pendingPairs: number;
};

export type FieldHeatmapReport = {
  cells: FieldCellInfo[];
  maxChecks: number;
  recipes: FieldRecipeSummary[];
  dyeSummary: Array<{ id: string; count: number }>;
  nurseryCount: number;
  isolationCols: number;
  histogram: Array<{ checks: number; count: number }>;
  openGrass: boolean;
};

const ORTH_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];
const DIAG_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];
const ALL_DIRS: ReadonlyArray<readonly [number, number]> = [...ORTH_DIRS, ...DIAG_DIRS];
const FLOWER_MAP = new Map(flowers.map((f) => [f.id, f] as const));

/** 简称花名（如 炽橙向日葵 -> 炽橙，白百合 -> 白）。 */
export function shortFlowerName(id: string): string {
  const f = FLOWER_MAP.get(id);
  if (f && f.color) return f.color;
  const stripped = id.replace(
    /向日葵|百合|雏菊|玫瑰|月季|朱顶红|帝王花|冰凌花|风铃草|小丽花|紫罗兰|大花马齿苋|美人蕉|百子莲/g,
    '',
  );
  return stripped || id;
}

function buildPairLookup(recipes: readonly Recipe[], communityEnabled: boolean): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const r of recipes) {
    if (!r.enabled || r.status === 'unknown') continue;
    if (r.status === 'community' && !communityEnabled) continue;
    for (const [a, b] of [[r.a, r.b], [r.b, r.a]] as const) {
      const k = `${a}\u0000${b}`;
      const list = map.get(k) ?? [];
      if (!list.includes(r.child)) list.push(r.child);
      map.set(k, list);
    }
  }
  return map;
}

/** 纯函数：计算单块农田的逐格判定热力、真实可出苗空位与培育目标配方汇总。 */
export function analyzeFieldHeatmap(
  garden: Garden,
  field: Field,
  layout: Layout,
): FieldHeatmapReport {
  const { x: fx, y: fy, w, h } = field;
  const openGrass = field.boundary === 'open_grass';
  const pairMap = buildPairLookup(garden.recipes, garden.rules.community);
  const cells: FieldCellInfo[] = [];
  const spawnKeys = new Set<string>();
  const recipeAgg = new Map<string, FieldRecipeSummary>();

  const isObstacleAt = (gx: number, gy: number): boolean => {
    const t = garden.tiles[`${gx},${gy}`];
    return t === 'off' || t === 'block' || t === 'road' || t === 'reserve';
  };
  const inField = (gx: number, gy: number): boolean =>
    gx >= fx && gx < fx + w && gy >= fy && gy < fy + h;
  const isEmptySpawn = (gx: number, gy: number): boolean => {
    if (!inField(gx, gy)) return openGrass;
    if (isObstacleAt(gx, gy)) return false;
    return !layout[`${gx},${gy}`];
  };

  for (let r = 0; r < h; r += 1) {
    for (let c = 0; c < w; c += 1) {
      const gx = fx + c;
      const gy = fy + r;
      const key = `${gx},${gy}`;
      const obstacle = isObstacleAt(gx, gy);
      const plant = obstacle ? null : (layout[key] ?? null);

      if (!plant || (plant.stage !== 'plant' && plant.stage !== 'bud')) {
        cells.push({
          x: gx,
          y: gy,
          key,
          obstacle,
          plant,
          matureChecks: 0,
          pendingChecks: 0,
          blocked: false,
          spawnSlot: false,
          outOfFieldSpawns: 0,
          children: [],
          cellRole: 'idle',
        });
        continue;
      }

      const orthSpawns: Array<[number, number]> = [];
      const diagSpawns: Array<[number, number]> = [];
      for (const [dc, dr] of ORTH_DIRS) {
        if (isEmptySpawn(gx + dc, gy + dr)) orthSpawns.push([gx + dc, gy + dr]);
      }
      if (orthSpawns.length === 0) {
        for (const [dc, dr] of DIAG_DIRS) {
          if (isEmptySpawn(gx + dc, gy + dr)) diagSpawns.push([gx + dc, gy + dr]);
        }
      }
      const activeSpawns = orthSpawns.length > 0 ? orthSpawns : diagSpawns;
      const hasEmpty = activeSpawns.length > 0;
      const outOfFieldSpawns = activeSpawns.filter(([sx, sy]) => !inField(sx, sy)).length;

      let matureChecks = 0;
      let pendingChecks = 0;
      let anyMatch = false;
      const childSet = new Set<string>();

      for (const [dc, dr] of ALL_DIRS) {
        const nx = gx + dc;
        const ny = gy + dr;
        if (!inField(nx, ny) || isObstacleAt(nx, ny)) continue;
        const other = layout[`${nx},${ny}`];
        if (!other || (other.stage !== 'plant' && other.stage !== 'bud')) continue;
        const children = pairMap.get(`${plant.id}\u0000${other.id}`);
        if (!children || children.length === 0) continue;
        anyMatch = true;
        const bothMature = plant.stage === 'plant' && other.stage === 'plant';
        for (const ch of children) {
          childSet.add(ch);
          if (hasEmpty) {
            if (bothMature) matureChecks += 1;
            else pendingChecks += 1;
            const [p1, p2] = plant.id <= other.id ? [plant.id, other.id] : [other.id, plant.id];
            const rk = `${p1}\u0000${p2}\u0000${ch}`;
            const cur = recipeAgg.get(rk) ?? {
              a: p1,
              b: p2,
              child: ch,
              self: p1 === p2,
              maturePairs: 0,
              pendingPairs: 0,
            };
            if (bothMature) cur.maturePairs += 1;
            else cur.pendingPairs += 1;
            recipeAgg.set(rk, cur);
          }
        }
      }

      if (anyMatch && hasEmpty) {
        for (const [sx, sy] of activeSpawns) {
          if (inField(sx, sy)) spawnKeys.add(`${sx},${sy}`);
        }
      }

      cells.push({
        x: gx,
        y: gy,
        key,
        obstacle,
        plant,
        matureChecks,
        pendingChecks,
        blocked: anyMatch && !hasEmpty,
        spawnSlot: false,
        outOfFieldSpawns,
        children: [...childSet],
        cellRole: anyMatch && !hasEmpty
          ? 'blocked'
          : (matureChecks > 0 || pendingChecks > 0)
            ? 'breed'
            : plant.stage === 'plant' && quality(plant.id) === 'base'
              ? 'dye'
              : plant.stage === 'bud'
                ? 'nursery'
                : 'idle',
      });
    }
  }

  let maxChecks = 0;
  let nurseryCount = 0;
  const dist = new Map<number, number>();
  const dyeMap = new Map<string, number>();
  for (const cell of cells) {
    if (!cell.plant && !cell.obstacle && spawnKeys.has(cell.key)) {
      cell.spawnSlot = true;
    }
    if (cell.plant && !cell.blocked) {
      const total = cell.matureChecks + cell.pendingChecks;
      if (total > maxChecks) maxChecks = total;
      if (total > 0) dist.set(total, (dist.get(total) ?? 0) + 1);
      if (cell.cellRole === 'dye') {
        dyeMap.set(cell.plant.id, (dyeMap.get(cell.plant.id) ?? 0) + 1);
      } else if (cell.cellRole === 'nursery') {
        nurseryCount += 1;
      }
    }
  }

  // 统计不同花系分区之间的贯穿整田高度的全空隔离列数
  const colSpecies: Array<Set<string>> = [];
  for (let c = 0; c < w; c += 1) {
    const set = new Set<string>();
    for (let r = 0; r < h; r += 1) {
      const p = layout[`${fx + c},${fy + r}`];
      if (!p) continue;
      const sp = speciesOf(p.id);
      if (sp) set.add(sp);
    }
    colSpecies.push(set);
  }
  let isolationCols = 0;
  let cIdx = 0;
  while (cIdx < w) {
    if (colSpecies[cIdx]!.size > 0) {
      cIdx += 1;
      continue;
    }
    const start = cIdx;
    while (cIdx < w && colSpecies[cIdx]!.size === 0) cIdx += 1;
    const leftSet = start > 0 ? colSpecies[start - 1]! : null;
    const rightSet = cIdx < w ? colSpecies[cIdx]! : null;
    if (leftSet && rightSet && leftSet.size > 0 && rightSet.size > 0) {
      const diff = [...leftSet].some((sp) => !rightSet.has(sp)) || [...rightSet].some((sp) => !leftSet.has(sp));
      if (diff) isolationCols += cIdx - start;
    }
  }

  const dyeSummary = [...dyeMap.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id, 'zh-Hans-CN'));

  const histogram = [...dist.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([checks, count]) => ({ checks, count }));

  const recipes = [...recipeAgg.values()]
    .map((r) => ({
      ...r,
      // 单向发起累加两次，除以 2 得到大概双向对数展示
      maturePairs: Math.ceil(r.maturePairs / 2),
      pendingPairs: Math.ceil(r.pendingPairs / 2),
    }))
    .sort((a, b) => (b.maturePairs + b.pendingPairs) - (a.maturePairs + a.pendingPairs));

  return { cells, maxChecks, recipes, dyeSummary, nurseryCount, isolationCols, histogram, openGrass };
}

function heatStyle(checks: number, maxChecks: number): { background: string; color: string } {
  if (checks <= 0) return { background: '#EFECE0', color: '#7D7868' };
  const t = maxChecks <= 1 ? 0.5 : Math.min(1, checks / maxChecks);
  // 暖黄 -> 珊瑚橙红 -> 深紫红（参考 MaaPetit 判定热力色阶）
  if (t <= 0.45) {
    return { background: '#F6C060', color: '#38352F' };
  }
  if (t <= 0.8) {
    return { background: '#B94344', color: '#FFFFFF' };
  }
  return { background: '#78214B', color: '#FFFFFF' };
}

export type InspectorViewMode = 'flowers' | 'text' | 'heat';

export type FieldInspectorProps = {
  garden: Garden;
  field: Field;
  layout: Layout;
  view?: 'actual' | 'plan' | 'diff';
  actualLayout?: Layout;
  mode?: InspectorViewMode;
  onModeChange?: (mode: InspectorViewMode) => void;
  showBack?: boolean;
  onBack?: () => void;
  onSelectCell?: (key: string) => void;
  selectedPos?: string;
  done?: boolean;
  onToggleDone?: () => void;
  onPrevField?: () => void;
  onNextField?: () => void;
  fieldPositionLabel?: string;
};

type ViewMode = InspectorViewMode;

export function FieldInspector({
  garden,
  field,
  layout,
  view = 'plan',
  actualLayout,
  mode: controlledMode,
  onModeChange,
  showBack = false,
  onBack,
  onSelectCell,
  selectedPos,
  done,
  onToggleDone,
  onPrevField,
  onNextField,
  fieldPositionLabel,
}: FieldInspectorProps) {
  const [innerMode, setInnerMode] = useState<ViewMode>('flowers');
  const mode = controlledMode ?? innerMode;
  const setMode = (next: ViewMode) => {
    if (onModeChange) onModeChange(next);
    else setInnerMode(next);
  };
  const [hoveredSpawnKey, setHoveredSpawnKey] = useState('');
  const [cam, setCam] = useState({ tx: 16, ty: 16, scale: 1 });
  const [panning, setPanning] = useState(false);
  const vpRef = useRef<HTMLDivElement>(null);
  const bedRef = useRef<HTMLDivElement>(null);
  const camRef = useRef(cam);
  const panRef = useRef<{ pointerId: number; startX: number; startY: number; startTx: number; startTy: number } | null>(null);
  const autoFitRef = useRef(true);

  const commitCam = useCallback((next: { tx: number; ty: number; scale: number }) => {
    camRef.current = next;
    setCam(next);
  }, []);

  const fitBed = useCallback(() => {
    const vp = vpRef.current;
    const bed = bedRef.current;
    if (!vp || !bed) return;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    const bw = bed.offsetWidth;
    const bh = bed.offsetHeight;
    if (vw <= 0 || vh <= 0 || bw <= 0 || bh <= 0) return;
    const padX = 24;
    const padTop = 18;
    const padBottom = 50;
    const availW = Math.max(80, vw - padX * 2);
    const availH = Math.max(80, vh - padTop - padBottom);
    const scale = Math.max(0.45, Math.min(1, Math.min(availW / bw, availH / bh)));
    const tx = (vw - bw * scale) / 2;
    const ty = padTop + Math.max(0, (availH - bh * scale) / 2);
    commitCam({ tx, ty, scale });
  }, [commitCam]);

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    const vp = vpRef.current;
    const cur = camRef.current;
    const nextScale = Math.max(0.45, Math.min(2.2, cur.scale * factor));
    if (Math.abs(nextScale - cur.scale) < 0.0001) return;
    const ax = cx ?? (vp ? vp.clientWidth / 2 : 0);
    const ay = cy ?? (vp ? vp.clientHeight / 2 : 0);
    const wx = (ax - cur.tx) / cur.scale;
    const wy = (ay - cur.ty) / cur.scale;
    autoFitRef.current = false;
    commitCam({ tx: ax - wx * nextScale, ty: ay - wy * nextScale, scale: nextScale });
  }, [commitCam]);

  useEffect(() => {
    autoFitRef.current = true;
    const raf = requestAnimationFrame(() => fitBed());
    return () => cancelAnimationFrame(raf);
  }, [field.id, field.w, field.h, field.boundary, fitBed]);

  useEffect(() => {
    const vp = vpRef.current;
    if (!vp || typeof ResizeObserver === 'undefined') return undefined;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (!autoFitRef.current) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fitBed());
    });
    ro.observe(vp);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [fitBed]);

  useEffect(() => {
    const vp = vpRef.current;
    if (!vp) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = vp.getBoundingClientRect();
      zoomAt(event.deltaY < 0 ? 1.14 : 1 / 1.14, event.clientX - rect.left, event.clientY - rect.top);
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const startPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || (e.button !== 2 && e.button !== 1)) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* 忽略 */ }
    autoFitRef.current = false;
    setPanning(true);
    panRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startTx: camRef.current.tx,
      startTy: camRef.current.ty,
    };
  };

  const movePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = panRef.current;
    if (!p || p.pointerId !== e.pointerId) return;
    commitCam({
      tx: p.startTx + (e.clientX - p.startX),
      ty: p.startTy + (e.clientY - p.startY),
      scale: camRef.current.scale,
    });
  };

  const endPan = () => {
    panRef.current = null;
    setPanning(false);
  };

  const report = useMemo(
    () => analyzeFieldHeatmap(garden, field, layout),
    [garden, field, layout],
  );
  const albumSet = useMemo(() => new Set(garden.album), [garden.album]);
  const spawnMap = useMemo(
    () => predictSpawnSlots(garden, layout, albumSet),
    [garden, layout, albumSet],
  );
  const selectedSpawnParents = useMemo(() => {
    const info = selectedPos ? spawnMap.get(selectedPos) : undefined;
    return info ? new Set(info.parentKeys) : null;
  }, [selectedPos, spawnMap]);
  const hoveredSpawnInfo = hoveredSpawnKey ? spawnMap.get(hoveredSpawnKey) : undefined;
  const { w, h } = field;
  const compact = w >= 14;
  const cellMin = compact ? 38 : 54;

  const cellMap = useMemo(() => {
    const m = new Map<string, FieldCellInfo>();
    for (const c of report.cells) m.set(`${c.x - field.x},${c.y - field.y}`, c);
    return m;
  }, [report.cells, field.x, field.y]);

  const showHalo = report.openGrass;
  const gridCols = showHalo ? w + 2 : w;
  const gridRows = showHalo ? h + 2 : h;

  const diffKindOf = (key: string): 'add' | 'remove' | 'replace' | null => {
    if (view !== 'diff' || !actualLayout) return null;
    const before = actualLayout[key];
    const after = layout[key];
    if (!before && !after) return null;
    if (before && after && before.id === after.id && before.stage === after.stage) return null;
    if (!before && after) return 'add';
    if (before && !after) return 'remove';
    return 'replace';
  };

  return (
    <section className="pffi" aria-label={`${field.name} 详解`}>
      <header className="pffi-head">
        <div className="pffi-head-left">
          {showBack && onBack && (
            <button type="button" className="pffi-back" data-tour="back-to-overview" onClick={onBack}>
              <ArrowLeft size={14} />
              返回全园
            </button>
          )}
          <div className="pffi-title">
            <strong>
              {field.name}（{w}×{h}）
            </strong>
            <span>
              {fieldPositionLabel ? `${fieldPositionLabel} · ` : ''}
              {report.openGrass ? '开放草地' : '封闭边界'}
            </span>
          </div>
          {(onPrevField || onNextField) && (
            <div className="pffi-step-nav">
              <button type="button" onClick={onPrevField} disabled={!onPrevField} aria-label="上一块农田" title="上一块">
                <ArrowLeft size={13} />
              </button>
              <button type="button" onClick={onNextField} disabled={!onNextField} aria-label="下一块农田" title="下一块">
                <ArrowRight size={13} />
              </button>
            </div>
          )}
          {onToggleDone && (
            <button
              type="button"
              className={`pffi-done-btn${done ? ' is-done' : ''}`}
              aria-pressed={Boolean(done)}
              onClick={onToggleDone}
            >
              {done && <Check size={13} />}
              {done ? '已摆好' : '标为已摆'}
            </button>
          )}
        </div>

        <div className="pffi-head-right">
          <div className="pffi-modes" role="group" aria-label="视图模式">
            {(
              [
                ['flowers', '花朵'],
                ['text', '文字'],
                ['heat', '判定热力'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={mode === k}
                onClick={() => setMode(k)}
              >
                {label}
              </button>
            ))}
          </div>
          {mode === 'heat' && report.maxChecks > 0 && (
            <div className="pffi-ramp-wrap">
              <span>×0</span>
              <i className="pffi-ramp" aria-hidden="true" />
              <span>×{report.maxChecks}</span>
            </div>
          )}
        </div>
      </header>

      {(report.recipes.length > 0 || report.dyeSummary.length > 0 || report.isolationCols > 0 || report.nurseryCount > 0) && (
        <div className="pffi-goals">
          {report.recipes.length > 0 && (
            <div className="pffi-goal-group">
              <span className="pffi-goals-label">杂交</span>
              <div className="pffi-goals-list">
                {report.recipes.map((r) => (
                  <span key={`${r.a}-${r.b}-${r.child}`} className="pffi-goal-chip">
                    <Bloom id={r.child} size={17} />
                    <b>{r.child}</b>
                    <small>
                      {r.self ? `${shortFlowerName(r.a)}×2` : `${shortFlowerName(r.a)}×${shortFlowerName(r.b)}`}
                      {r.maturePairs === 0 && r.pendingPairs > 0 ? ' · 待开' : ''}
                    </small>
                  </span>
                ))}
              </div>
            </div>
          )}
          {report.dyeSummary.length > 0 && (
            <div className="pffi-goal-group">
              <span className="pffi-goals-label is-dye">染色采集</span>
              <div className="pffi-goals-list">
                {report.dyeSummary.map((d) => (
                  <span key={d.id} className="pffi-goal-chip is-dye">
                    <Bloom id={d.id} size={16} />
                    <b>{d.id}</b>
                    <small>×{d.count}（日收）</small>
                  </span>
                ))}
              </div>
            </div>
          )}
          {report.nurseryCount > 0 && (
            <span className="pffi-zone-pill is-nursery">育苗花苞 {report.nurseryCount}</span>
          )}
          {report.isolationCols > 0 && (
            <span className="pffi-zone-pill is-iso">隔离带 {report.isolationCols} 列</span>
          )}
        </div>
      )}

      <div
        ref={vpRef}
        className={`pffi-scroll${panning ? ' is-panning' : ''}`}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
      >
        <div
          ref={bedRef}
          className={`pffi-bed${report.openGrass ? ' is-open' : ' is-closed'}`}
          style={{
            width: Math.max(320, gridCols * cellMin + 34),
            transform: `translate3d(${cam.tx}px, ${cam.ty}px, 0) scale(${cam.scale})`,
          }}
        >
          <div
            className="pffi-grid"
            style={{ gridTemplateColumns: `24px repeat(${gridCols}, minmax(0, 1fr))` }}
          >
            <span />
            {Array.from({ length: gridCols }, (_, x) => (
              <span key={`col-${x}`} className="pffi-axis">
                {showHalo && (x === 0 || x === gridCols - 1) ? '' : x - Number(showHalo) + 1}
              </span>
            ))}

            {Array.from({ length: gridRows }, (_, rr) => {
              const r = rr - Number(showHalo);
              return (
                <div key={`row-${rr}`} style={{ display: 'contents' }}>
                  <span className="pffi-axis">
                    {r >= 0 && r < h ? r + 1 : ''}
                  </span>
                  {Array.from({ length: gridCols }, (_, rc) => {
                    const c = rc - Number(showHalo);
                    if (showHalo && (rr === 0 || rr === gridRows - 1 || rc === 0 || rc === gridCols - 1)) {
                      return (
                        <div key={`halo-${rr}-${rc}`} className="pffi-halo" title="开放草地（边缘可出苗）">
                          草
                        </div>
                      );
                    }
                    const info = cellMap.get(`${c},${r}`);
                    if (!info) return <div key={`empty-${c}-${r}`} className="pffi-tile is-empty" />;
                    const selected = selectedPos === info.key;
                    const checks = info.matureChecks + info.pendingChecks;
                    const fl = info.plant ? FLOWER_MAP.get(info.plant.id) : undefined;
                    const isBud = info.plant?.stage === 'bud';

                    if (info.obstacle) {
                      return (
                        <div key={info.key} className="pffi-tile is-obstacle" title="不可种植">
                          <Ban size={14} />
                        </div>
                      );
                    }

                    if (!info.plant) {
                      const spawnInfo = spawnMap.get(info.key);
                      const isSpawn = Boolean(spawnInfo) || info.spawnSlot;
                      const diffKind = diffKindOf(info.key);
                      const removedPlant = diffKind === 'remove' && actualLayout ? actualLayout[info.key] : undefined;
                      return (
                        <button
                          key={info.key}
                          type="button"
                          className={`pffi-tile is-empty${isSpawn ? ' is-spawn' : ''}${spawnInfo?.hasRareOrNew ? ' is-hot' : ''}${diffKind ? ` is-diff-${diffKind}` : ''}${selected ? ' is-selected' : ''}`}
                          title={
                            removedPlant
                              ? `第${c + 1}列第${r + 1}行 · 移除 ${removedPlant.id}`
                              : spawnInfo && spawnInfo.predictions.length > 0
                                ? `第${c + 1}列第${r + 1}行 · 可出苗：${spawnInfo.predictions.map((p) => p.child).join('、')}`
                                : `第${c + 1}列第${r + 1}行 · ${isSpawn ? '可出苗空位' : '普通空位'}`
                          }
                          onPointerEnter={spawnInfo ? () => setHoveredSpawnKey(info.key) : undefined}
                          onPointerLeave={spawnInfo ? () => setHoveredSpawnKey((cur) => (cur === info.key ? '' : cur)) : undefined}
                          onClick={() => onSelectCell?.(info.key)}
                        >
                          {diffKind === 'remove' && (
                            <span className="pffi-diff-badge is-remove"><Minus size={9} strokeWidth={3} /></span>
                          )}
                          {removedPlant ? (
                            <span className="pffi-ghost-bloom">
                              <Bloom id={removedPlant.id} size={compact ? 16 : 22} />
                            </span>
                          ) : (
                            <>
                              {spawnInfo?.hasRareOrNew && <i className="pffi-hot-dot" aria-hidden="true" />}
                              {!compact && <span>{isSpawn ? '出苗位' : '空位'}</span>}
                            </>
                          )}
                        </button>
                      );
                    }

                    const diffKind = diffKindOf(info.key);
                    const isSpawnParent = Boolean(selectedSpawnParents?.has(info.key));
                    const heat = heatStyle(info.matureChecks > 0 ? info.matureChecks : checks, report.maxChecks);
                    const bgStyle =
                      mode === 'heat' && !info.blocked
                        ? info.cellRole === 'dye'
                          ? { background: '#E3F1D1', color: '#3A5E1E' }
                          : info.cellRole === 'nursery'
                            ? { background: '#FBF4D8', color: '#8A5D12' }
                            : { background: heat.background, color: heat.color }
                        : { background: fl?.hex ? `${fl.hex}2A` : '#FBF8EE', color: '#38352F' };

                    const roleTip =
                      info.cellRole === 'dye'
                        ? '染色采集（每日可摘1朵，不参与杂交）'
                        : info.cellRole === 'nursery'
                          ? '育苗花苞（等待开花）'
                          : info.blocked
                            ? '受阻（缺出苗空位）'
                            : `杂交判定 ×${checks}`;

                    return (
                      <button
                        key={info.key}
                        type="button"
                        className={`pffi-tile is-plant${info.blocked ? ' is-blocked' : ''}${isBud && mode !== 'flowers' ? ' is-bud' : ''}${isSpawnParent ? ' is-spawn-parent' : ''}${diffKind ? ` is-diff-${diffKind}` : ''}${selected ? ' is-selected' : ''}`}
                        style={bgStyle}
                        title={`第${c + 1}列第${r + 1}行 · ${info.plant.id}（${stages[info.plant.stage]}） · ${roleTip}`}
                        onClick={() => onSelectCell?.(info.key)}
                      >
                        {diffKind === 'add' && (
                          <span className="pffi-diff-badge is-add"><Plus size={9} strokeWidth={3} /></span>
                        )}
                        {diffKind === 'replace' && (
                          <span className="pffi-diff-badge is-replace"><ArrowRight size={9} strokeWidth={3} /></span>
                        )}
                        {isBud && mode === 'flowers' && <em className="pffi-bud-badge">苞</em>}
                        {mode === 'flowers' && info.cellRole === 'dye' && !isBud && (
                          <em className="pffi-role-badge is-dye">采</em>
                        )}
                        {mode === 'flowers' && info.blocked && (
                          <em className="pffi-role-badge is-blocked">阻</em>
                        )}
                        {mode === 'flowers' ? (
                          <Bloom id={info.plant.id} size={compact ? 22 : 30} />
                        ) : (
                          <span className={`pffi-name-pill${mode === 'text' ? ' is-text' : ''}`}>{shortFlowerName(info.plant.id)}</span>
                        )}
                        {mode === 'text' && (info.blocked || isBud || info.cellRole === 'dye') && (
                          <span className="pffi-count-pill is-text">
                            {info.blocked ? '阻' : isBud ? '苞' : '采'}
                          </span>
                        )}
                        {mode === 'heat' && (
                          <span className="pffi-count-pill is-heat">
                            {info.blocked
                              ? '阻'
                              : info.cellRole === 'dye'
                                ? '采'
                                : info.cellRole === 'nursery'
                                  ? '育'
                                  : info.matureChecks === 0 && info.pendingChecks > 0
                                    ? `待${info.pendingChecks}`
                                    : `×${info.matureChecks}`}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
        {hoveredSpawnInfo && hoveredSpawnInfo.predictions.length > 0 && (
          <div className="pffi-spawn-tip" role="status" aria-live="polite">
            <span className="pffi-spawn-tip-head">可能出苗</span>
            <div className="pffi-spawn-tip-list">
              {hoveredSpawnInfo.predictions.slice(0, 4).map((pr, idx) => (
                <span key={`${pr.child}-${idx}`} className="pffi-spawn-tip-item">
                  <Bloom id={pr.child} size={15} />
                  <b>{pr.child}</b>
                  <small>{shortFlowerName(pr.a)}×{shortFlowerName(pr.b)}{pr.pending ? ' · 待开' : ''}</small>
                </span>
              ))}
            </div>
          </div>
        )}
        {mode === 'heat' && !(hoveredSpawnInfo && hoveredSpawnInfo.predictions.length > 0) && (report.histogram.length > 0 || report.dyeSummary.length > 0 || report.nurseryCount > 0) && (
          <footer className="pffi-foot">
            <span className="pffi-foot-label">热力分布</span>
            <div className="pffi-hist">
              {report.histogram.map((bin) => {
                const hs = heatStyle(bin.checks, report.maxChecks);
                return (
                  <span key={bin.checks} className="pffi-bin">
                    <em>×{bin.checks}</em>
                    <i style={{ background: hs.background }} />
                    <b>{bin.count}</b>
                  </span>
                );
              })}
              {report.dyeSummary.length > 0 && (
                <span className="pffi-bin">
                  <em>采</em>
                  <i style={{ background: '#E3F1D1' }} />
                  <b>{report.dyeSummary.reduce((n, d) => n + d.count, 0)}</b>
                </span>
              )}
              {report.nurseryCount > 0 && (
                <span className="pffi-bin">
                  <em>育</em>
                  <i style={{ background: '#FBF4D8' }} />
                  <b>{report.nurseryCount}</b>
                </span>
              )}
            </div>
          </footer>
        )}
        <div className="pffi-cam-bar" role="toolbar" aria-label="单田缩放与平移">
          <span className="pffi-cam-hint">右键拖动 · 滚轮缩放</span>
          <button type="button" aria-label="缩小" onClick={() => zoomAt(1 / 1.2)}>
            <ZoomOut size={14} />
          </button>
          <button type="button" aria-label="放大" onClick={() => zoomAt(1.2)}>
            <ZoomIn size={14} />
          </button>
          <button
            type="button"
            className="pffi-cam-fit"
            aria-label="适应视图"
            onClick={() => {
              autoFitRef.current = true;
              fitBed();
            }}
          >
            <Maximize2 size={13} />
            <span>适应</span>
          </button>
        </div>
      </div>
    </section>
  );
}
