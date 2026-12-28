import { quality } from './data';
import type { Field, Garden, Layout, Recipe } from './model';

export type SpawnPrediction = {
  child: string;
  a: string;
  b: string;
  pending: boolean;
};

export type SpawnCellInfo = {
  key: string;
  predictions: SpawnPrediction[];
  parentKeys: string[];
  hasRareOrNew: boolean;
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

function parseCoord(key: string): { x: number; y: number } | null {
  const parts = key.split(',');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  return Number.isInteger(x) && Number.isInteger(y) ? { x, y } : null;
}

function isObstacle(garden: Garden, key: string): boolean {
  const t = garden.tiles[key];
  return t === 'off' || t === 'block' || t === 'road' || t === 'reserve';
}

function buildPairMap(recipes: readonly Recipe[], communityEnabled: boolean): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const r of recipes) {
    if (!r.enabled || r.status === 'unknown') continue;
    if (r.status === 'community' && !communityEnabled) continue;
    for (const [a, b] of [
      [r.a, r.b],
      [r.b, r.a],
    ] as const) {
      const k = `${a}\u0000${b}`;
      const list = map.get(k) ?? [];
      if (!list.includes(r.child)) list.push(r.child);
      map.set(k, list);
    }
  }
  return map;
}

/**
 * 纯函数：基于同田八邻域配方与“优先正交空位，否则对角空位”规则，
 * 推导每个真实可出苗空位的潜在子代花与贡献亲本格坐标。
 */
export function predictSpawnSlots(
  garden: Garden,
  layout: Layout,
  albumSet?: ReadonlySet<string>,
): Map<string, SpawnCellInfo> {
  const result = new Map<string, SpawnCellInfo>();
  const fieldAt = new Map<string, Field>();
  for (const f of garden.fields) {
    if (![f.x, f.y, f.w, f.h].every(Number.isInteger) || f.w <= 0 || f.h <= 0) continue;
    for (let y = f.y; y < f.y + f.h; y += 1) {
      for (let x = f.x; x < f.x + f.w; x += 1) {
        fieldAt.set(`${x},${y}`, f);
      }
    }
  }

  const pairMap = buildPairMap(garden.recipes, garden.rules.community);
  if (pairMap.size === 0) return result;

  type Acc = {
    predictions: Map<string, SpawnPrediction>;
    parents: Set<string>;
  };
  const accMap = new Map<string, Acc>();

  const ensure = (key: string): Acc => {
    let acc = accMap.get(key);
    if (!acc) {
      acc = { predictions: new Map(), parents: new Set() };
      accMap.set(key, acc);
    }
    return acc;
  };

  for (const [key, plant] of Object.entries(layout)) {
    if (plant.stage !== 'plant' && plant.stage !== 'bud') continue;
    if (isObstacle(garden, key)) continue;
    const field = fieldAt.get(key);
    if (!field) continue;
    const p = parseCoord(key);
    if (!p) continue;

    // 收集同田八邻域内有效配方伙伴
    const matchedNeighbors: Array<{ key: string; a: string; b: string; child: string; pending: boolean }> = [];
    for (const [dx, dy] of ALL_DIRS) {
      const nk = `${p.x + dx},${p.y + dy}`;
      if (fieldAt.get(nk)?.id !== field.id || isObstacle(garden, nk)) continue;
      const other = layout[nk];
      if (!other || (other.stage !== 'plant' && other.stage !== 'bud')) continue;
      const children = pairMap.get(`${plant.id}\u0000${other.id}`);
      if (!children || children.length === 0) continue;
      const pending = !(plant.stage === 'plant' && other.stage === 'plant');
      const [pa, pb] = plant.id <= other.id ? [plant.id, other.id] : [other.id, plant.id];
      for (const child of children) {
        matchedNeighbors.push({ key: nk, a: pa, b: pb, child, pending });
      }
    }
    if (matchedNeighbors.length === 0) continue;

    // 确定该株花的可出苗空位（优先同田正交空位，否则同田对角空位）
    const orthSpawns: string[] = [];
    for (const [dx, dy] of ORTH_DIRS) {
      const sk = `${p.x + dx},${p.y + dy}`;
      if (fieldAt.get(sk)?.id === field.id && !isObstacle(garden, sk) && !layout[sk]) {
        orthSpawns.push(sk);
      }
    }
    const activeSpawns = orthSpawns.length > 0 ? orthSpawns : [];
    if (activeSpawns.length === 0) {
      for (const [dx, dy] of DIAG_DIRS) {
        const sk = `${p.x + dx},${p.y + dy}`;
        if (fieldAt.get(sk)?.id === field.id && !isObstacle(garden, sk) && !layout[sk]) {
          activeSpawns.push(sk);
        }
      }
    }
    if (activeSpawns.length === 0) continue;

    for (const sk of activeSpawns) {
      const acc = ensure(sk);
      acc.parents.add(key);
      for (const m of matchedNeighbors) {
        acc.parents.add(m.key);
        const pk = `${m.a}\u0000${m.b}\u0000${m.child}`;
        const prev = acc.predictions.get(pk);
        if (!prev || (prev.pending && !m.pending)) {
          acc.predictions.set(pk, {
            child: m.child,
            a: m.a,
            b: m.b,
            pending: m.pending,
          });
        }
      }
    }
  }

  for (const [key, acc] of accMap) {
    const predictions = [...acc.predictions.values()].sort((a, b) => {
      if (a.pending !== b.pending) return Number(a.pending) - Number(b.pending);
      const qa = quality(a.child) === 'gold' ? 0 : quality(a.child) === 'purple' ? 1 : 2;
      const qb = quality(b.child) === 'gold' ? 0 : quality(b.child) === 'purple' ? 1 : 2;
      if (qa !== qb) return qa - qb;
      return a.child.localeCompare(b.child, 'zh-Hans-CN');
    });
    const hasRareOrNew = predictions.some(
      (pr) => quality(pr.child) === 'gold' || (albumSet !== undefined && !albumSet.has(pr.child)),
    );
    result.set(key, {
      key,
      predictions,
      parentKeys: [...acc.parents],
      hasRareOrNew,
    });
  }

  return result;
}
