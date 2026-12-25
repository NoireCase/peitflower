import { useMemo, useRef, useState } from 'react';
import type { ChangeEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ClipboardPaste,
  Eraser,
  Grid2x2,
  ListChecks,
  Minus,
  Paintbrush,
  Plus,
  Search,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { flowers, stages } from './data';
import { changed, parseSave, parseText } from './store';
import type { BoundaryMode, Field, Formation, Garden, Save, Stock, Tile } from './model';
import { FormationPicker, formationCardOf } from './FormationPicker';
import { SharePanel } from './SharePanel';
import { Bloom, type Props } from './ui';
import './onboarding.css';

export type PresetKind = 'typical11' | '3x3' | '4x4' | '5x5' | 'custom';

type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

const SPECIES_LIST: string[] = Array.from(new Set(flowers.map((f) => f.species)));

function clampDim(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(100, Math.round(value)));
}

/**
 * 生成标准预设农田坐标与主道（纯函数）。
 */
export function makePresetGardenFields(
  preset: PresetKind,
  options?: { w?: number; h?: number; boundary?: BoundaryMode },
): { fields: Field[]; tiles: Record<string, Tile> } {
  const boundary: BoundaryMode = options?.boundary ?? 'closed';
  if (preset === 'typical11') {
    const left: Field[] = Array.from({ length: 8 }, (_, i) => ({
      id: `pf2-${i + 1}`,
      name: `左侧花田·${i + 1}`,
      x: 1,
      y: 1 + i * 5,
      w: 17,
      h: 4,
      locked: false,
      boundary,
      policy: {
        preferred: [],
        allowed: [],
        mix: false,
        role: 'breed',
        maxTasks: null,
        template: 'auto',
        purposeLocked: false,
        gap: 0,
      },
    }));
    const rightSpecs: Array<[string, number, number, number]> = [
      ['右上花田', 1, 23, 11],
      ['右中花田', 14, 23, 19],
      ['右下花田', 35, 23, 5],
    ];
    const right: Field[] = rightSpecs.map(([name, y, w, h], i) => ({
      id: `pf2-${9 + i}`,
      name,
      x: 21,
      y,
      w,
      h,
      locked: false,
      boundary,
      policy: {
        preferred: [],
        allowed: [],
        mix: true,
        role: 'breed',
        maxTasks: null,
        template: 'auto',
        purposeLocked: false,
        gap: 0,
      },
    }));
    return {
      fields: [...left, ...right],
      tiles: { '18,1': 'road', '19,1': 'road', '20,1': 'road' },
    };
  }

  const sizeMap: Record<Exclude<PresetKind, 'typical11' | 'custom'>, [number, number]> = {
    '3x3': [3, 3],
    '4x4': [4, 4],
    '5x5': [5, 5],
  };
  const [w, h] =
    preset === 'custom'
      ? [clampDim(options?.w, 6), clampDim(options?.h, 4)]
      : sizeMap[preset];

  return {
    fields: [
      {
        id: 'f1',
        name: preset === 'custom' ? '自定义花田' : `${w}×${h} 方田`,
        x: 1,
        y: 1,
        w,
        h,
        locked: false,
        boundary,
      },
    ],
    tiles: {},
  };
}

function boxesOverlap(a: Bounds, b: Bounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

/**
 * 将手绘涂抹的 "x,y" 坐标集合编译为严格不重叠的矩形 Field[] 与挖空 tiles['off']（纯函数）。
 * 1) 按四连通聚类；
 * 2) 若两块外接矩形重叠，循环合并为并集外接矩形直到全部互不重叠；
 * 3) 外接矩形内未被涂抹的格子标记为 'off'，保证 L 形/T 形/凹多边形可通过 parseSave 与 planGarden。
 */
export function compilePaintedGridToFields(
  painted: ReadonlySet<string>,
  boundary: BoundaryMode = 'closed',
): { fields: Field[]; tiles: Record<string, Tile> } {
  const validCoords: Array<[number, number]> = [];
  const validSet = new Set<string>();
  for (const raw of painted) {
    const parts = raw.split(',');
    if (parts.length !== 2) continue;
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 1 || y < 1) continue;
    const key = `${x},${y}`;
    if (validSet.has(key)) continue;
    validSet.add(key);
    validCoords.push([x, y]);
  }
  if (validCoords.length === 0) return { fields: [], tiles: {} };

  const visited = new Set<string>();
  const boxes: Bounds[] = [];
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  for (const [sx, sy] of validCoords) {
    const sk = `${sx},${sy}`;
    if (visited.has(sk)) continue;
    const queue: Array<[number, number]> = [[sx, sy]];
    visited.add(sk);
    let minX = sx;
    let maxX = sx;
    let minY = sy;
    let maxY = sy;

    while (queue.length > 0) {
      const [cx, cy] = queue.shift()!;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;
      for (const [dx, dy] of dirs) {
        const nx = cx + dx;
        const ny = cy + dy;
        const nk = `${nx},${ny}`;
        if (validSet.has(nk) && !visited.has(nk)) {
          visited.add(nk);
          queue.push([nx, ny]);
        }
      }
    }
    boxes.push({ minX, minY, maxX, maxY });
  }

  // 循环合并所有重叠外接矩形，确保输出 Field 严格不重叠。
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        if (boxesOverlap(boxes[i]!, boxes[j]!)) {
          boxes[i] = {
            minX: Math.min(boxes[i]!.minX, boxes[j]!.minX),
            minY: Math.min(boxes[i]!.minY, boxes[j]!.minY),
            maxX: Math.max(boxes[i]!.maxX, boxes[j]!.maxX),
            maxY: Math.max(boxes[i]!.maxY, boxes[j]!.maxY),
          };
          boxes.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (merged) break;
    }
  }

  boxes.sort((a, b) => a.minY - b.minY || a.minX - b.minX);

  const fields: Field[] = [];
  const tiles: Record<string, Tile> = {};
  boxes.forEach((b, i) => {
    const w = b.maxX - b.minX + 1;
    const h = b.maxY - b.minY + 1;
    fields.push({
      id: `draw-${i + 1}`,
      name: boxes.length === 1 ? '手绘花田' : `手绘花田·${i + 1}`,
      x: b.minX,
      y: b.minY,
      w,
      h,
      locked: false,
      boundary,
    });
    for (let y = b.minY; y <= b.maxY; y += 1) {
      for (let x = b.minX; x <= b.maxX; x += 1) {
        const key = `${x},${y}`;
        if (!validSet.has(key)) tiles[key] = 'off';
      }
    }
  });

  return { fields, tiles };
}

function buildInitialDraft(garden: Garden): Record<string, { plant: number; bud: number; seed: number; seedling: number }> {
  const map: Record<string, { plant: number; bud: number; seed: number; seedling: number }> = {};
  const ensure = (id: string) => {
    let row = map[id];
    if (!row) {
      row = { plant: 0, bud: 0, seed: 0, seedling: 0 };
      map[id] = row;
    }
    return row;
  };
  for (const [id, entry] of Object.entries(garden.stock)) {
    if (!entry) continue;
    const row = ensure(id);
    row.plant += entry.plant ?? 0;
    row.bud += entry.bud ?? 0;
    row.seed += entry.seed ?? 0;
    row.seedling += entry.seedling ?? 0;
  }
  for (const pl of Object.values(garden.layout)) {
    if (!pl) continue;
    const row = ensure(pl.id);
    row[pl.stage] += 1;
  }
  return map;
}

function seedPaintedFromFields(fields: Field[], tiles: Record<string, Tile>): Set<string> {
  const out = new Set<string>();
  for (const f of fields) {
    if (f.x + f.w > 29 || f.y + f.h > 21) continue;
    for (let y = f.y; y < f.y + f.h; y += 1) {
      for (let x = f.x; x < f.x + f.w; x += 1) {
        const k = `${x},${y}`;
        if (tiles[k] !== 'off') out.add(k);
      }
    }
  }
  return out;
}

export type OnboardingWizardProps = Props & {
  onClose?: () => void;
};

export function OnboardingWizard({ s, update, go, notify, generate, busy, onClose }: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1: 盘点全部花朵（三种录入方式互斥）
  const [draft, setDraft] = useState(() => buildInitialDraft(s.garden));
  const [entryMode, setEntryMode] = useState<'manual' | 'paste' | 'share'>('manual');
  const [species, setSpecies] = useState<string>('全部');
  const [query, setQuery] = useState('');
  const [pasteText, setPasteText] = useState('');

  // Step 2: 农田版式（支持多块规范矩形田、手绘不规则农田、或保留分享码带入的农田）
  const [mapMode, setMapMode] = useState<'preset' | 'draw' | 'imported'>('preset');
  const [importedMap, setImportedMap] = useState<{ fields: Field[]; tiles: Record<string, Tile> } | null>(null);
  const [rectList, setRectList] = useState<Array<{ id: string; w: number; h: number }>>([
    { id: 'r-1', w: 3, h: 3 },
  ]);
  const [customW, setCustomW] = useState(6);
  const [customH, setCustomH] = useState(4);
  const [boundary, setBoundary] = useState<BoundaryMode>(
    s.garden.fields[0]?.boundary ?? 'closed',
  );
  const [canvasSize, setCanvasSize] = useState<'16x16' | '28x20'>('16x16');
  const [brush, setBrush] = useState<'rect' | 'paint' | 'erase'>('rect');
  const [rectAnchor, setRectAnchor] = useState<[number, number] | null>(null);
  const [rectHover, setRectHover] = useState<[number, number] | null>(null);
  const [painted, setPainted] = useState<Set<string>>(() => {
    const existing = seedPaintedFromFields(s.garden.fields, s.garden.tiles);
    if (existing.size > 0) return existing;
    const seed = new Set<string>();
    for (let y = 2; y <= 6; y += 1) {
      for (let x = 2; x <= 6; x += 1) seed.add(`${x},${y}`);
    }
    return seed;
  });
  const paintingRef = useRef(false);

  // Step 3: 阵型
  const [formation, setFormation] = useState<Formation>(s.garden.formation ?? 'optimal');

  const importInputRef = useRef<HTMLInputElement>(null);

  const filteredFlowers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return flowers.filter((f) => {
      if (species !== '全部' && f.species !== species) return false;
      if (q && !f.id.toLowerCase().includes(q) && !f.species.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [species, query]);

  const stockTotals = useMemo(() => {
    let plant = 0;
    let bud = 0;
    let other = 0;
    let kinds = 0;
    for (const row of Object.values(draft)) {
      const sum = row.plant + row.bud + row.seed + row.seedling;
      if (sum > 0) kinds += 1;
      plant += row.plant;
      bud += row.bud;
      other += row.seed + row.seedling;
    }
    return { plant, bud, other, movable: plant + bud, all: plant + bud + other, kinds };
  }, [draft]);

  const pastePreview = useMemo(() => {
    if (!pasteText.trim()) return { items: [], errors: [] as string[] };
    return parseText(pasteText);
  }, [pasteText]);

  const compiledMap = useMemo(() => {
    if (mapMode === 'imported' && importedMap) {
      return importedMap;
    }
    if (mapMode === 'preset') {
      if (rectList.length === 0) return { fields: [] as Field[], tiles: {} as Record<string, Tile> };
      const fields: Field[] = [];
      let curY = 1;
      rectList.forEach((item, idx) => {
        const w = clampDim(item.w, 3);
        const h = clampDim(item.h, 3);
        fields.push({
          id: `f-${idx + 1}`,
          name: rectList.length === 1 ? `${w}×${h} 农田` : `农田·${idx + 1}`,
          x: 1,
          y: curY,
          w,
          h,
          locked: false,
          boundary,
        });
        curY += h + 2;
      });
      return { fields, tiles: {} as Record<string, Tile> };
    }
    return compilePaintedGridToFields(painted, boundary);
  }, [mapMode, importedMap, rectList, painted, boundary]);

  const addRectField = (w: number, h: number) => {
    setRectList((prev) => [
      ...prev,
      { id: `r-${Date.now().toString(36)}-${prev.length}`, w: clampDim(w, 3), h: clampDim(h, 3) },
    ]);
  };

  const replaceSingleOrAddPreset = (w: number, h: number) => {
    setRectList((prev) => {
      if (prev.length === 1) return [{ id: prev[0]!.id, w: clampDim(w, 3), h: clampDim(h, 3) }];
      return [...prev, { id: `r-${Date.now().toString(36)}-${prev.length}`, w: clampDim(w, 3), h: clampDim(h, 3) }];
    });
  };

  const netFieldCells = useMemo(() => {
    let sum = 0;
    for (const f of compiledMap.fields) {
      for (let y = f.y; y < f.y + f.h; y += 1) {
        for (let x = f.x; x < f.x + f.w; x += 1) {
          if (compiledMap.tiles[`${x},${y}`] !== 'off') sum += 1;
        }
      }
    }
    return sum;
  }, [compiledMap]);

  const setFlowerQty = (id: string, stage: 'plant' | 'bud', val: number) => {
    const qty = Math.max(0, Math.min(999, Math.floor(Number.isFinite(val) ? val : 0)));
    setDraft((prev) => {
      const cur = prev[id] ?? { plant: 0, bud: 0, seed: 0, seedling: 0 };
      return { ...prev, [id]: { ...cur, [stage]: qty } };
    });
  };

  const applyPaste = () => {
    if (pastePreview.errors.length > 0) {
      notify(pastePreview.errors[0] ?? '请修正文本格式');
      return;
    }
    if (pastePreview.items.length === 0) {
      notify('请先粘贴内容');
      return;
    }
    setDraft((prev) => {
      const next = { ...prev };
      for (const it of pastePreview.items) {
        const cur = next[it.id] ?? { plant: 0, bud: 0, seed: 0, seedling: 0 };
        next[it.id] = {
          ...cur,
          [it.stage]: Math.max(0, cur[it.stage] + it.qty),
        };
      }
      return next;
    });
    setPasteText('');
    notify(`已合并 ${pastePreview.items.length} 条记录`);
  };

  const handleNextFromPaste = () => {
    if (pasteText.trim()) {
      if (pastePreview.errors.length > 0) {
        notify(pastePreview.errors[0] ?? '请修正文本格式');
        return;
      }
      if (pastePreview.items.length > 0) {
        setDraft((prev) => {
          const next = { ...prev };
          for (const it of pastePreview.items) {
            const cur = next[it.id] ?? { plant: 0, bud: 0, seed: 0, seedling: 0 };
            next[it.id] = {
              ...cur,
              [it.stage]: Math.max(0, cur[it.stage] + it.qty),
            };
          }
          return next;
        });
        setPasteText('');
        notify(`已合并 ${pastePreview.items.length} 条记录`);
      }
    }
    setStep(2);
  };

  const recordedRows = useMemo(() => {
    const out: Array<{ id: string; plant: number; bud: number; other: number }> = [];
    for (const fl of flowers) {
      const row = draft[fl.id];
      if (!row) continue;
      const other = row.seed + row.seedling;
      if (row.plant + row.bud + other > 0) {
        out.push({ id: fl.id, plant: row.plant, bud: row.bud, other });
      }
    }
    return out;
  }, [draft]);

  const handleImportJson = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseSave(text);
      update(parsed);
      notify('已导入存档备份');
      if (onClose) onClose();
    } catch (err) {
      notify(err instanceof Error ? err.message : '导入失败');
    }
  };

  const [cw, ch] = canvasSize === '16x16' ? [16, 16] : [28, 20];

  const paintCell = (x: number, y: number, mode: 'paint' | 'erase') => {
    const key = `${x},${y}`;
    setPainted((prev) => {
      const has = prev.has(key);
      if (mode === 'paint' && has) return prev;
      if (mode === 'erase' && !has) return prev;
      const next = new Set(prev);
      if (mode === 'paint') next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const handleCanvasDown = (e: ReactPointerEvent<HTMLDivElement>, x: number, y: number) => {
    e.preventDefault();
    if (brush === 'rect') {
      setRectAnchor([x, y]);
      setRectHover([x, y]);
      return;
    }
    paintingRef.current = true;
    paintCell(x, y, brush);
  };

  const handleCanvasEnter = (x: number, y: number) => {
    if (brush === 'rect' && rectAnchor) {
      setRectHover([x, y]);
      return;
    }
    if (!paintingRef.current || brush === 'rect') return;
    paintCell(x, y, brush);
  };

  const commitRectDrag = () => {
    if (brush === 'rect' && rectAnchor && rectHover) {
      const x1 = Math.min(rectAnchor[0], rectHover[0]);
      const x2 = Math.max(rectAnchor[0], rectHover[0]);
      const y1 = Math.min(rectAnchor[1], rectHover[1]);
      const y2 = Math.max(rectAnchor[1], rectHover[1]);
      setPainted((prev) => {
        const next = new Set(prev);
        for (let y = y1; y <= y2; y += 1) {
          for (let x = x1; x <= x2; x += 1) next.add(`${x},${y}`);
        }
        return next;
      });
    }
    setRectAnchor(null);
    setRectHover(null);
  };

  const colLetter = (col: number): string => {
    let n = col;
    let out = '';
    do {
      out = String.fromCharCode(65 + (n % 26)) + out;
      n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    return out;
  };

  const handleFinish = () => {
    if (compiledMap.fields.length === 0) {
      notify('请先选择或涂抹至少 1 格农田');
      setStep(2);
      return;
    }

    const nextStock: Stock = {};
    const albumSet = new Set<string>(s.garden.album);
    for (const [id, row] of Object.entries(draft)) {
      const p = Math.max(0, Math.floor(row.plant));
      const b = Math.max(0, Math.floor(row.bud));
      const sd = Math.max(0, Math.floor(row.seed));
      const sl = Math.max(0, Math.floor(row.seedling));
      if (p + b + sd + sl === 0) continue;
      nextStock[id] = { seed: sd, seedling: sl, bud: b, plant: p };
      albumSet.add(id);
    }

    const nextGarden: Garden = {
      ...s.garden,
      fields: compiledMap.fields,
      tiles: compiledMap.tiles,
      locks: [],
      layout: {},
      stock: nextStock,
      album: Array.from(albumSet),
      formation,
    };

    const nextSave: Save = {
      ...changed(s, nextGarden),
      ready: true,
    };

    if (stockTotals.movable > 0) {
      notify(`开园完成！正在用「${formationCardOf(formation).name}」规划花田`);
      if (onClose) onClose();
      generate(nextSave, 'initial');
    } else {
      update(nextSave);
      notify('开园完成！随时可以在顶部录入你的第一批花朵');
      if (onClose) onClose();
      go('home');
    }
  };

  return (
    <div
      className="pfow-shell"
      onPointerUp={() => {
        paintingRef.current = false;
        commitRectDrag();
      }}
      onPointerCancel={() => {
        paintingRef.current = false;
        setRectAnchor(null);
        setRectHover(null);
      }}
    >
      <header className="pfow-top">
        <div className="pfow-brand">
          <span className="pfow-brand-dot" aria-hidden="true">
            <Bloom id="炽橙向日葵" size={28} />
          </span>
          <div>
            <strong>花田手记</strong>
            <span>开园手账向导</span>
          </div>
        </div>

        <ol className="pfow-stepper" aria-label="开园步骤">
          {[
            { n: 1 as const, label: '盘点花朵' },
            { n: 2 as const, label: '农田版式' },
            { n: 3 as const, label: '选择阵型' },
          ].map((it) => (
            <li key={it.n} className={step === it.n ? 'is-active' : step > it.n ? 'is-done' : undefined}>
              <button
                type="button"
                onClick={() => {
                  if (it.n === 3 && compiledMap.fields.length === 0) {
                    notify('请先设置农田版式');
                    return;
                  }
                  setStep(it.n);
                }}
              >
                <span className="pfow-step-no">{step > it.n ? <Check size={12} /> : it.n}</span>
                <span>{it.label}</span>
              </button>
            </li>
          ))}
        </ol>

        <div className="pfow-top-right">
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => void handleImportJson(e)}
          />
          <button
            type="button"
            className="pfow-import-btn"
            onClick={() => importInputRef.current?.click()}
          >
            <Upload size={14} />
            导入存档
          </button>
          {onClose && (
            <button type="button" className="pf-cocoa-close" aria-label="退出向导" onClick={onClose}>
              <X size={18} strokeWidth={2.6} />
            </button>
          )}
        </div>
      </header>

      <main className="pfow-main">
        {step === 1 && (
          <section className="pfow-card" aria-label="第 1 步 盘点花朵">
            <div className="pfow-card-head">
              <div>
                <h1>盘点现有全部花朵（含田里已种）</h1>
                <span className="pfow-scan-chip">任选一种方式录入即可 · 自动识图扫描将在桌面版提供</span>
              </div>
              <div className="pfow-mode-tabs" role="tablist" aria-label="录入方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={entryMode === 'manual'}
                  className={entryMode === 'manual' ? 'is-active' : undefined}
                  onClick={() => setEntryMode('manual')}
                >
                  <ListChecks size={14} />
                  手动点选
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={entryMode === 'paste'}
                  className={entryMode === 'paste' ? 'is-active' : undefined}
                  onClick={() => setEntryMode('paste')}
                >
                  <ClipboardPaste size={14} />
                  文本批量粘贴
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={entryMode === 'share'}
                  className={entryMode === 'share' ? 'is-active' : undefined}
                  onClick={() => setEntryMode('share')}
                >
                  <Sparkles size={14} />
                  分享码导入
                </button>
              </div>
            </div>

            {entryMode === 'manual' && (
              <>
                <div className="pfow-filter">
                  <div className="pfow-species">
                    <button
                      type="button"
                      className={species === '全部' ? 'is-active' : undefined}
                      onClick={() => setSpecies('全部')}
                    >
                      全部
                    </button>
                    {SPECIES_LIST.map((sp) => (
                      <button
                        key={sp}
                        type="button"
                        className={species === sp ? 'is-active' : undefined}
                        onClick={() => setSpecies(sp)}
                      >
                        {sp}
                      </button>
                    ))}
                  </div>
                  <label className="pfow-search">
                    <Search size={14} />
                    <input
                      type="search"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜花名…"
                    />
                  </label>
                </div>
                <div className="pfow-scroll-hint">
                  共 <strong>{filteredFlowers.length}</strong> 种花朵，可在下方列表继续下滑盘点
                </div>

                <div className="pfow-flower-grid">
                  {filteredFlowers.map((fl) => {
                    const row = draft[fl.id] ?? { plant: 0, bud: 0, seed: 0, seedling: 0 };
                    const active = row.plant + row.bud > 0;
                    return (
                      <div key={fl.id} className={`pfow-fcard${active ? ' is-has' : ''}`}>
                        <div className="pfow-fcard-top">
                          <Bloom id={fl.id} size={28} />
                          <strong>{fl.id}</strong>
                        </div>
                        <div className="pfow-fcard-row">
                          <span>{stages.plant}</span>
                          <div className="pfow-stepper-mini">
                            <button
                              type="button"
                              aria-label={`减少 ${fl.id} 花株`}
                              onClick={() => setFlowerQty(fl.id, 'plant', row.plant - 1)}
                            >
                              <Minus size={11} />
                            </button>
                            <input
                              type="number"
                              min={0}
                              max={999}
                              aria-label={`${fl.id} 花株数量`}
                              value={row.plant === 0 ? '' : row.plant}
                              placeholder="0"
                              onChange={(e) => setFlowerQty(fl.id, 'plant', Number(e.target.value) || 0)}
                            />
                            <button
                              type="button"
                              aria-label={`增加 ${fl.id} 花株`}
                              onClick={() => setFlowerQty(fl.id, 'plant', row.plant + 1)}
                            >
                              <Plus size={11} />
                            </button>
                          </div>
                        </div>
                        <div className="pfow-fcard-row">
                          <span>{stages.bud}</span>
                          <div className="pfow-stepper-mini">
                            <button
                              type="button"
                              aria-label={`减少 ${fl.id} 花苞`}
                              onClick={() => setFlowerQty(fl.id, 'bud', row.bud - 1)}
                            >
                              <Minus size={11} />
                            </button>
                            <input
                              type="number"
                              min={0}
                              max={999}
                              aria-label={`${fl.id} 花苞数量`}
                              value={row.bud === 0 ? '' : row.bud}
                              placeholder="0"
                              onChange={(e) => setFlowerQty(fl.id, 'bud', Number(e.target.value) || 0)}
                            />
                            <button
                              type="button"
                              aria-label={`增加 ${fl.id} 花苞`}
                              onClick={() => setFlowerQty(fl.id, 'bud', row.bud + 1)}
                            >
                              <Plus size={11} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <footer className="pfow-foot">
                  <div className="pfow-foot-info">
                    已录入 <strong>{stockTotals.kinds}</strong> 种 · 成熟花 <strong>{stockTotals.plant}</strong> 株 · 花苞{' '}
                    <strong>{stockTotals.bud}</strong> 株
                  </div>
                  <button type="button" className="primary pfow-cta" onClick={() => setStep(2)}>
                    下一步：选择农田
                    <ArrowRight size={16} />
                  </button>
                </footer>
              </>
            )}

            {entryMode === 'paste' && (
              <>
                <div className="pfow-paste-pane">
                  <p className="pfow-paste-hint">
                    直接粘贴整段数量清单，支持换行、逗号或顿号分隔；点击「写入清单」或「下一步」会自动识别合并。
                  </p>
                  <textarea
                    rows={5}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder="例如：12个红向日葵花株、12个黄向日葵花株、4个炽橙向日葵花苞"
                  />
                  <div className="pfow-subbox-foot">
                    <span className={pastePreview.errors.length > 0 ? 'pfow-err' : 'pfow-muted'}>
                      {pastePreview.errors.length > 0
                        ? pastePreview.errors[0]
                        : pasteText.trim()
                          ? `已识别 ${pastePreview.items.length} 条记录`
                          : '等待粘贴文本…'}
                    </span>
                    <div className="pfow-paste-actions">
                      {stockTotals.kinds > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setDraft({});
                            notify('已清空当前清单');
                          }}
                        >
                          清空清单
                        </button>
                      )}
                      <button
                        type="button"
                        className="primary"
                        disabled={!pasteText.trim() || pastePreview.errors.length > 0}
                        onClick={applyPaste}
                      >
                        写入清单
                      </button>
                    </div>
                  </div>

                  {pastePreview.items.length > 0 && pastePreview.errors.length === 0 && (
                    <div className="pfow-paste-preview">
                      <span className="pfow-chips-label">待写入预览（{pastePreview.items.length} 项）</span>
                      <div className="pfow-paste-chips">
                        {pastePreview.items.map((it, idx) => (
                          <span key={`${it.id}-${it.stage}-${idx}`} className="pfow-paste-chip is-pending">
                            <Bloom id={it.id} size={18} />
                            <strong>{it.id}</strong>
                            <small>{stages[it.stage]} ×{it.qty}</small>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {!pasteText.trim() && recordedRows.length > 0 && (
                    <div className="pfow-paste-preview">
                      <span className="pfow-chips-label">
                        已写入清单（{stockTotals.kinds} 种 · 成熟花 {stockTotals.plant} 株 · 花苞 {stockTotals.bud} 株）
                      </span>
                      <div className="pfow-paste-chips">
                        {recordedRows.map((row) => (
                          <span key={row.id} className="pfow-paste-chip">
                            <Bloom id={row.id} size={18} />
                            <strong>{row.id}</strong>
                            <small>
                              {row.plant > 0 ? `${stages.plant}${row.plant}` : ''}
                              {row.plant > 0 && row.bud > 0 ? ' · ' : ''}
                              {row.bud > 0 ? `${stages.bud}${row.bud}` : ''}
                              {(row.plant > 0 || row.bud > 0) && row.other > 0 ? ' · ' : ''}
                              {row.other > 0 ? `其他${row.other}` : ''}
                            </small>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <footer className="pfow-foot">
                  <div className="pfow-foot-info">
                    {pastePreview.items.length > 0 && pastePreview.errors.length === 0 ? (
                      <>
                        待写入 <strong>{pastePreview.items.length}</strong> 条 · 现有{' '}
                        <strong>{stockTotals.kinds}</strong> 种（{stockTotals.plant} 株 / {stockTotals.bud} 苞）
                      </>
                    ) : (
                      <>
                        已录入 <strong>{stockTotals.kinds}</strong> 种 · 成熟花 <strong>{stockTotals.plant}</strong> 株 · 花苞{' '}
                        <strong>{stockTotals.bud}</strong> 株
                      </>
                    )}
                  </div>
                  <button type="button" className="primary pfow-cta" onClick={handleNextFromPaste}>
                    下一步：选择农田
                    <ArrowRight size={16} />
                  </button>
                </footer>
              </>
            )}

            {entryMode === 'share' && (
              <SharePanel
                inline
                s={s}
                draftFields={compiledMap.fields}
                update={(nextSave) => {
                  update(nextSave);
                  setDraft(buildInitialDraft(nextSave.garden));
                  if (nextSave.garden.fields.length > 0) {
                    setImportedMap({ fields: nextSave.garden.fields, tiles: nextSave.garden.tiles });
                    setMapMode('imported');
                  }
                }}
                notify={notify}
                onCancel={() => setStep(2)}
                cancelLabel="跳过，直接选农田"
                onImported={() => setStep(2)}
              />
            )}
          </section>
        )}

        {step === 2 && (
          <section className="pfow-card" aria-label="第 2 步 农田版式">
            <div className="pfow-card-head">
              <h1>选择或手绘农田地图</h1>
              <div className="pfow-mode-tabs">
                {importedMap && (
                  <button
                    type="button"
                    className={mapMode === 'imported' ? 'is-active' : undefined}
                    onClick={() => setMapMode('imported')}
                  >
                    <Sparkles size={14} />
                    分享码农田（{importedMap.fields.length} 块）
                  </button>
                )}
                <button
                  type="button"
                  className={mapMode === 'preset' ? 'is-active' : undefined}
                  onClick={() => setMapMode('preset')}
                >
                  <Grid2x2 size={14} />
                  规范农田模板
                </button>
                <button
                  type="button"
                  className={mapMode === 'draw' ? 'is-active' : undefined}
                  onClick={() => setMapMode('draw')}
                >
                  <Paintbrush size={14} />
                  手绘不规则农田
                </button>
              </div>
            </div>

            {mapMode === 'imported' && importedMap ? (
              <div className="pfow-norm-wrap">
                <div className="pfow-paste-pane">
                  <p className="pfow-paste-hint">
                    已保留分享码带入的 {importedMap.fields.length} 块农田（共 {netFieldCells} 格）。如需调整，可切换到「规范农田模板」或「手绘不规则农田」。
                  </p>
                  <div className="pfow-chips-list">
                    {importedMap.fields.map((f) => (
                      <span key={f.id} className="pfow-field-chip">
                        <strong>{f.name}</strong>
                        <small>
                          {f.w}×{f.h}（{f.w * f.h} 格）
                        </small>
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            ) : mapMode === 'preset' ? (
              <div className="pfow-norm-wrap">
                <div className="pfow-preset-grid">
                  {[
                    { w: 3, h: 3, title: '3×3 方田', tag: '入门', desc: '共 9 格' },
                    { w: 4, h: 4, title: '4×4 方田', tag: '小巧', desc: '共 16 格' },
                    { w: 5, h: 5, title: '5×5 方田', tag: '均衡', desc: '共 25 格' },
                  ].map((card) => {
                    const active = rectList.length === 1 && rectList[0]?.w === card.w && rectList[0]?.h === card.h;
                    return (
                      <button
                        key={card.title}
                        type="button"
                        className={`pfow-preset-card${active ? ' is-selected' : ''}`}
                        onClick={() => replaceSingleOrAddPreset(card.w, card.h)}
                      >
                        <div className="pfow-preset-top">
                          <strong>{card.title}</strong>
                          <em>{card.tag}</em>
                        </div>
                        <span>{card.desc}（有多块可点下方添加）</span>
                      </button>
                    );
                  })}
                  <div className="pfow-preset-card pfow-custom-card">
                    <div className="pfow-preset-top">
                      <strong>自定义矩形</strong>
                      <em>自由</em>
                    </div>
                    <div className="pfow-custom-dims">
                      <label>
                        宽
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={customW}
                          onChange={(e) => setCustomW(Number(e.target.value) || 1)}
                        />
                      </label>
                      <span>×</span>
                      <label>
                        高
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={customH}
                          onChange={(e) => setCustomH(Number(e.target.value) || 1)}
                        />
                      </label>
                      <button
                        type="button"
                        className="pfow-mini-add"
                        onClick={() => addRectField(customW, customH)}
                      >
                        <Plus size={13} />
                        添加
                      </button>
                    </div>
                  </div>
                </div>

                <div className="pfow-field-chips">
                  <span className="pfow-chips-label">已选规范农田（{rectList.length} 块）</span>
                  <div className="pfow-chips-list">
                    {rectList.map((item, idx) => (
                      <span key={item.id} className="pfow-field-chip">
                        <strong>农田·{idx + 1}</strong>
                        <small>{item.w}×{item.h}（{item.w * item.h} 格）</small>
                        {rectList.length > 1 && (
                          <button
                            type="button"
                            aria-label={`移除农田 ${idx + 1}`}
                            onClick={() => setRectList((prev) => prev.filter((x) => x.id !== item.id))}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="pfow-draw-wrap">
                <div className="pfow-draw-bar">
                  <div className="pfow-mode-tabs">
                    <button
                      type="button"
                      className={brush === 'rect' ? 'is-active' : undefined}
                      onClick={() => setBrush('rect')}
                    >
                      <Square size={13} />
                      矩形拉框
                    </button>
                    <button
                      type="button"
                      className={brush === 'paint' ? 'is-active' : undefined}
                      onClick={() => setBrush('paint')}
                    >
                      <Paintbrush size={13} />
                      单格画笔
                    </button>
                    <button
                      type="button"
                      className={brush === 'erase' ? 'is-active' : undefined}
                      onClick={() => setBrush('erase')}
                    >
                      <Eraser size={13} />
                      橡皮擦除
                    </button>
                  </div>
                  <div className="pfow-draw-actions">
                    <button
                      type="button"
                      className={canvasSize === '16x16' ? 'is-active' : undefined}
                      onClick={() => setCanvasSize('16x16')}
                    >
                      16×16
                    </button>
                    <button
                      type="button"
                      className={canvasSize === '28x20' ? 'is-active' : undefined}
                      onClick={() => setCanvasSize('28x20')}
                    >
                      28×20
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const seed = new Set<string>();
                        for (let y = 2; y <= 6; y += 1) {
                          for (let x = 2; x <= 6; x += 1) seed.add(`${x},${y}`);
                        }
                        setPainted(seed);
                      }}
                    >
                      填 5×5
                    </button>
                    <button type="button" onClick={() => setPainted(new Set())}>
                      清空
                    </button>
                  </div>
                </div>

                <div className="pfow-meadow-canvas">
                  <div
                    className="pfow-paint-grid"
                    style={{ gridTemplateColumns: `22px repeat(${cw}, minmax(0, 1fr))` }}
                  >
                    <span />
                    {Array.from({ length: cw }, (_, rx) => (
                      <span key={`cx-${rx}`} className="pfow-axis">{colLetter(rx)}</span>
                    ))}
                    {Array.from({ length: ch }, (_, ry) => {
                      const y = ry + 1;
                      return (
                        <div key={`ry-${ry}`} style={{ display: 'contents' }}>
                          <span className="pfow-axis">{y}</span>
                          {Array.from({ length: cw }, (_, rx) => {
                            const x = rx + 1;
                            const key = `${x},${y}`;
                            const active = painted.has(key);
                            const previewing = Boolean(
                              rectAnchor &&
                                rectHover &&
                                x >= Math.min(rectAnchor[0], rectHover[0]) &&
                                x <= Math.max(rectAnchor[0], rectHover[0]) &&
                                y >= Math.min(rectAnchor[1], rectHover[1]) &&
                                y <= Math.max(rectAnchor[1], rectHover[1]),
                            );
                            return (
                              <div
                                key={key}
                                role="button"
                                tabIndex={-1}
                                aria-label={`${colLetter(rx)}${y}${active ? ' 已涂抹' : ''}`}
                                className={`pfow-paint-cell${active ? ' is-soil' : ''}${previewing ? ' is-preview' : ''}`}
                                onPointerDown={(e) => handleCanvasDown(e, x, y)}
                                onPointerEnter={() => handleCanvasEnter(x, y)}
                              />
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {compiledMap.fields.length > 0 && (
                  <div className="pfow-chips-list">
                    {compiledMap.fields.map((f) => (
                      <span key={f.id} className="pfow-field-chip">
                        <strong>{f.name}</strong>
                        <small>{f.w}×{f.h}</small>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            <label className="pfow-boundary-row">
              <input
                type="checkbox"
                checked={boundary === 'open_grass'}
                onChange={(e) => setBoundary(e.target.checked ? 'open_grass' : 'closed')}
              />
              <span>农田外圈为开放草地（边缘可往草地长新花）</span>
            </label>

            <footer className="pfow-foot">
              <button type="button" className="pfow-back" onClick={() => setStep(1)}>
                <ArrowLeft size={15} />
                上一步
              </button>
              <div className="pfow-foot-info">
                识别到 <strong>{compiledMap.fields.length}</strong> 块农田 · 共 <strong>{netFieldCells}</strong> 格
              </div>
              <button
                type="button"
                className="primary pfow-cta"
                disabled={compiledMap.fields.length === 0}
                onClick={() => setStep(3)}
              >
                下一步：选阵型
                <ArrowRight size={16} />
              </button>
            </footer>
          </section>
        )}

        {step === 3 && (
          <section className="pfow-card" aria-label="第 3 步 选择阵型">
            <div className="pfow-card-head">
              <h1>选择喜欢的摆放阵型</h1>
              <span className="pfow-muted">进入【问田】后随时可以切换</span>
            </div>

            <FormationPicker
              value={formation}
              variant="grid"
              onChange={setFormation}
            />

            <footer className="pfow-foot">
              <button type="button" className="pfow-back" onClick={() => setStep(2)}>
                <ArrowLeft size={15} />
                上一步
              </button>
              <div className="pfow-foot-info">
                <strong>{stockTotals.movable}</strong> 株可种花 · <strong>{compiledMap.fields.length}</strong> 块农田（
                {netFieldCells} 格）· 阵型：<strong>{formationCardOf(formation).shortName}</strong>
              </div>
              <button
                type="button"
                className="primary pfow-cta"
                disabled={busy}
                onClick={handleFinish}
              >
                <Sparkles size={16} />
                生成我的花田手账
              </button>
            </footer>
          </section>
        )}
      </main>
    </div>
  );
}
