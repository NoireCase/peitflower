import { useMemo, useState } from 'react';
import { ArrowLeft, Ban } from 'lucide-react';
import { flowers, stages } from './data';
import type { Field, Garden, Layout, Plant, Recipe } from './model';
import { Bloom } from './ui';
import './field-inspector.css';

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

function columnLabel(col: number): string {
  let n = col;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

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
      });
    }
  }

  let maxChecks = 0;
  const dist = new Map<number, number>();
  for (const cell of cells) {
    if (!cell.plant && !cell.obstacle && spawnKeys.has(cell.key)) {
      cell.spawnSlot = true;
    }
    if (cell.plant && !cell.blocked) {
      const total = cell.matureChecks + cell.pendingChecks;
      if (total > maxChecks) maxChecks = total;
      if (total > 0) dist.set(total, (dist.get(total) ?? 0) + 1);
    }
  }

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

  return { cells, maxChecks, recipes, histogram, openGrass };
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

export type FieldInspectorProps = {
  garden: Garden;
  field: Field;
  layout: Layout;
  showBack?: boolean;
  onBack?: () => void;
  onSelectCell?: (key: string) => void;
  selectedPos?: string;
};

type ViewMode = 'flowers' | 'text' | 'heat';

export function FieldInspector({
  garden,
  field,
  layout,
  showBack = false,
  onBack,
  onSelectCell,
  selectedPos,
}: FieldInspectorProps) {
  const [mode, setMode] = useState<ViewMode>('flowers');
  const report = useMemo(
    () => analyzeFieldHeatmap(garden, field, layout),
    [garden, field, layout],
  );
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

  return (
    <section className="pffi" aria-label={`${field.name} 详解`}>
      <header className="pffi-head">
        <div className="pffi-head-left">
          {showBack && onBack && (
            <button type="button" className="pffi-back" onClick={onBack}>
              <ArrowLeft size={14} />
              返回全园
            </button>
          )}
          <div className="pffi-title">
            <strong>
              {field.name}（{w}×{h}）
            </strong>
            <span>
              {report.openGrass ? '外围开放草地，边缘可出苗' : '外围封闭，不可向田外出苗'}
            </span>
          </div>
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

      {report.recipes.length > 0 && (
        <div className="pffi-goals">
          <span className="pffi-goals-label">本块培育</span>
          <div className="pffi-goals-list">
            {report.recipes.map((r) => (
              <span key={`${r.a}-${r.b}-${r.child}`} className="pffi-goal-chip">
                <Bloom id={r.child} size={18} />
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

      <div className="pffi-scroll">
        <div
          className={`pffi-bed${report.openGrass ? ' is-open' : ' is-closed'}`}
          style={{
            minWidth: Math.max(320, gridCols * cellMin + 34),
            maxWidth: Math.max(420, gridCols * 68 + 44),
          }}
        >
          <div
            className="pffi-grid"
            style={{ gridTemplateColumns: `24px repeat(${gridCols}, minmax(0, 1fr))` }}
          >
            <span />
            {Array.from({ length: gridCols }, (_, x) => (
              <span key={`col-${x}`} className="pffi-axis">
                {showHalo && (x === 0 || x === gridCols - 1) ? '' : columnLabel(x - Number(showHalo))}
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
                      return (
                        <button
                          key={info.key}
                          type="button"
                          className={`pffi-tile is-empty${info.spawnSlot ? ' is-spawn' : ''}${selected ? ' is-selected' : ''}`}
                          title={`${columnLabel(c)}${r + 1} · ${info.spawnSlot ? '可出苗空位' : '普通空位'}`}
                          onClick={() => onSelectCell?.(info.key)}
                        >
                          {!compact && <span>{info.spawnSlot ? '出苗位' : '空位'}</span>}
                        </button>
                      );
                    }

                    const heat = heatStyle(info.matureChecks > 0 ? info.matureChecks : checks, report.maxChecks);
                    const bgStyle =
                      mode === 'heat' && !info.blocked
                        ? { background: heat.background, color: heat.color }
                        : { background: fl?.hex ? `${fl.hex}2A` : '#FBF8EE', color: '#38352F' };

                    return (
                      <button
                        key={info.key}
                        type="button"
                        className={`pffi-tile is-plant${info.blocked ? ' is-blocked' : ''}${selected ? ' is-selected' : ''}`}
                        style={bgStyle}
                        title={`${columnLabel(c)}${r + 1} · ${info.plant.id}（${stages[info.plant.stage]}） · 判定 ×${checks}`}
                        onClick={() => onSelectCell?.(info.key)}
                      >
                        {isBud && <em className="pffi-bud-badge">苞</em>}
                        {mode === 'flowers' ? (
                          <Bloom id={info.plant.id} size={compact ? 18 : 26} />
                        ) : (
                          <span className="pffi-name-pill">{shortFlowerName(info.plant.id)}</span>
                        )}
                        <span className="pffi-count-pill">
                          {info.blocked
                            ? '受阻'
                            : info.matureChecks === 0 && info.pendingChecks > 0
                              ? `待×${info.pendingChecks}`
                              : `×${info.matureChecks}`}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {report.histogram.length > 0 && (
        <footer className="pffi-foot">
          <span className="pffi-foot-label">判定次数分布 · 株数</span>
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
          </div>
        </footer>
      )}
    </section>
  );
}
