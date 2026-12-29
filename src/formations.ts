import { isTerminalFlower, quality } from './data';
import type { Formation, Layout, Plant, Recipe, Stage } from './model';

export type SubGrid = {
  /** 左上角全局 1-based 坐标。 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 长度为 w * h，行主序 (ly * w + lx)；true 表示障碍/地形/锁定/不可种植。 */
  blocked: boolean[];
  /** 田块外缘是否为开放草地（允许向网格外紧邻格出苗）。 */
  openGrass: boolean;
  /** 子网格左上角相对于所属 Field 左上角的 0-based 偏移（用于 channels/checker 全局奇偶对齐）。 */
  fieldOffsetX?: number;
  fieldOffsetY?: number;
  /** 所属 Field 总高度（channels 对 h <= 2 的判定使用）。 */
  fieldH?: number;
};

export type SpeciesAmounts = { plant: number; bud: number };
export type SpeciesStock = Map<string, SpeciesAmounts>;

export type FormationScore = {
  unlockedTerminal: number;
  unlockedTerminalGold: number;
  unlockedAll: number;
  terminalAll: number;
  terminalGold: number;
  prereqCovered: number;
  /** 所有亲本的八邻目标触发对数（按单向发起格统计，参考 MaaPetit）。 */
  triggerPairs: number;
  /** 有至少一个出苗空位且至少一个有效邻居的亲本株数。 */
  activeParents: number;
  /** 非目标副产物触发对数（越少越好）。 */
  byproductPairs: number;
  /** 有有效邻居但无任何出苗空位的受阻株数。 */
  blockedCount: number;
  /** 去重后的实际出苗空位数（田内）。 */
  spawnSpaces: number;
  placed: number;
  futureUnlockedTerminal: number;
  futureUnlockedAll: number;
  futureTerminalAll: number;
  futureActiveParents: number;
  /** 兼容展示用的独立配对下界（保守估算）。 */
  rowBonus: number;
  /** 基于单向判定触发率 p=0.05（每对无向亲本等价 0.10）与出苗位竞争的期望产出（Σ_s (1 - exp(-hazard[s]))）。 */
  expectedYield: number;
};

export type FormationSolveResult = {
  formation: Formation;
  layout: Layout;
  score: FormationScore;
  isolatedCoords: string[];
};

type ColorSlot = { id: string; plant: number; bud: number };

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
/** 统一单向判定触发概率（内外评分共用；每对无向亲本从双亲各计 1 次，等价 0.10，避免过早饱和或过度保守）。 */
const SPAWN_RATE = 0.05;

function coordKey(x: number, y: number): string {
  return `${x},${y}`;
}

function qualityScore(id: string): number {
  const q = quality(id);
  if (q === 'gold') return 4;
  if (q === 'purple') return 3;
  if (q === 'blue') return 2;
  if (q === 'base') return 1;
  return 0;
}

export function zeroFormationScore(): FormationScore {
  return {
    unlockedTerminal: 0,
    unlockedTerminalGold: 0,
    unlockedAll: 0,
    terminalAll: 0,
    terminalGold: 0,
    prereqCovered: 0,
    triggerPairs: 0,
    activeParents: 0,
    byproductPairs: 0,
    blockedCount: 0,
    spawnSpaces: 0,
    placed: 0,
    futureUnlockedTerminal: 0,
    futureUnlockedAll: 0,
    futureTerminalAll: 0,
    futureActiveParents: 0,
    rowBonus: 0,
    expectedYield: 0,
  };
}

function compareNums(a: readonly number[], b: readonly number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * 统一阵型评分比较（>0 表示 a 优于 b）：
 * 优先未解锁终点覆盖 → 未解锁总覆盖 → 广度终点覆盖 → 关键前置 →
 * 有效亲本 & 触发判定 → 少受阻 & 少副产物 → 出苗空间 → 下地总数。
 */
export function compareFormationScore(a: FormationScore, b: FormationScore): number {
  const ka = [
    a.unlockedTerminal,
    a.unlockedTerminalGold,
    a.unlockedAll,
    a.terminalAll,
    a.terminalGold,
    a.prereqCovered,
    a.futureUnlockedTerminal,
    a.futureUnlockedAll,
    a.futureTerminalAll,
    -a.blockedCount,
    Math.round(a.expectedYield * 10),
    a.activeParents,
    a.triggerPairs,
    a.futureActiveParents,
    -a.byproductPairs,
    a.spawnSpaces,
    a.rowBonus,
    a.placed,
  ];
  const kb = [
    b.unlockedTerminal,
    b.unlockedTerminalGold,
    b.unlockedAll,
    b.terminalAll,
    b.terminalGold,
    b.prereqCovered,
    b.futureUnlockedTerminal,
    b.futureUnlockedAll,
    b.futureTerminalAll,
    -b.blockedCount,
    Math.round(b.expectedYield * 10),
    b.activeParents,
    b.triggerPairs,
    b.futureActiveParents,
    -b.byproductPairs,
    b.spawnSpaces,
    b.rowBonus,
    b.placed,
  ];
  return compareNums(ka, kb);
}

/** 根据配方列表计算单个花系内部各配方优先级（越大越优先）。 */
export function buildPrereqTargets(recipes: readonly Recipe[], album: ReadonlySet<string>): Set<string> {
  const parentOf = new Map<string, Set<string>>();
  for (const r of recipes) {
    for (const p of [r.a, r.b]) {
      let set = parentOf.get(r.child);
      if (!set) {
        set = new Set<string>();
        parentOf.set(r.child, set);
      }
      set.add(p);
    }
  }
  const prereqs = new Set<string>();
  const queue: string[] = [];
  for (const r of recipes) {
    if (isTerminalFlower(r.child) && !album.has(r.child)) {
      queue.push(r.child);
    }
  }
  const visited = new Set<string>(queue);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const parents = parentOf.get(cur);
    if (!parents) continue;
    for (const p of parents) {
      if (visited.has(p)) continue;
      visited.add(p);
      prereqs.add(p);
      queue.push(p);
    }
  }
  return prereqs;
}

function recipeKeyOf(r: Recipe): string {
  const [p, q] = r.a <= r.b ? [r.a, r.b] : [r.b, r.a];
  return `${p}×${q}→${r.child}`;
}

export function rankSpeciesRecipes(
  recipes: readonly Recipe[],
  album: ReadonlySet<string>,
  prereqs: ReadonlySet<string>,
  recipeGoals?: ReadonlyMap<string, number>,
): Recipe[] {
  // 统计每个后代可通往的未解锁金花/终点花数量，避免多条同级共享亲本配方中饿死关键主路线。
  const childrenByParent = new Map<string, string[]>();
  for (const r of recipes) {
    for (const p of r.a === r.b ? [r.a] : [r.a, r.b]) {
      const list = childrenByParent.get(p);
      if (list) {
        if (!list.includes(r.child)) list.push(r.child);
      } else {
        childrenByParent.set(p, [r.child]);
      }
    }
  }
  const termGoldReach = new Map<string, { term: number; gold: number }>();
  const reachOf = (flowerId: string): { term: number; gold: number } => {
    const cached = termGoldReach.get(flowerId);
    if (cached) return cached;
    const seen = new Set<string>([flowerId]);
    const queue = [flowerId];
    const terms = new Set<string>();
    const golds = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const next of childrenByParent.get(cur) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        if (!album.has(next) && isTerminalFlower(next)) {
          terms.add(next);
          if (quality(next) === 'gold') golds.add(next);
        }
        queue.push(next);
      }
    }
    const res = { term: terms.size, gold: golds.size };
    termGoldReach.set(flowerId, res);
    return res;
  };
  const tier = (r: Recipe): number => {
    const term = isTerminalFlower(r.child);
    const unlocked = !album.has(r.child);
    const q = quality(r.child);
    const goal = recipeGoals?.get(recipeKeyOf(r)) ?? 0;
    if (term && unlocked && q === 'gold') return 100;
    if (term && unlocked && q === 'purple') return 90;
    if (unlocked && prereqs.has(r.child)) return q === 'purple' ? 82 : 76;
    if (prereqs.has(r.child)) return q === 'purple' ? 72 : 66;
    if (unlocked && q === 'gold') return 64;
    if (unlocked && q === 'purple') return 60;
    if (unlocked) return 52;
    if (goal > 0) return 50;
    if (term && q === 'gold') return 48;
    if (term && q === 'purple') return 44;
    return 20 + qualityScore(r.child);
  };
  return [...recipes].sort((x, y) => {
    const d = tier(y) - tier(x);
    if (d !== 0) return d;
    const rx = reachOf(x.child);
    const ry = reachOf(y.child);
    if (ry.gold !== rx.gold) return ry.gold - rx.gold;
    if (ry.term !== rx.term) return ry.term - rx.term;
    const gx = recipeGoals?.get(recipeKeyOf(x)) ?? 0;
    const gy = recipeGoals?.get(recipeKeyOf(y)) ?? 0;
    if (gy !== gx) return gy - gx;
    const dx = x.a === x.b ? 0 : 1;
    const dy = y.a === y.b ? 0 : 1;
    if (dx !== dy) return dy - dx;
    return `${x.a}|${x.b}|${x.child}`.localeCompare(`${y.a}|${y.b}|${y.child}`);
  });
}

function buildPairMap(recipes: readonly Recipe[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const r of recipes) {
    for (const [a, b] of [[r.a, r.b], [r.b, r.a]] as const) {
      const k = `${a}\u0000${b}`;
      let list = map.get(k);
      if (!list) {
        list = [];
        map.set(k, list);
      }
      if (!list.includes(r.child)) list.push(r.child);
    }
  }
  return map;
}

/** 对子网格内的局部布局进行 MaaPetit 口径快速评分。 */
export function evaluateSubGridLayout(
  grid: SubGrid,
  cells: (Plant | null)[],
  recipes: readonly Recipe[],
  album: ReadonlySet<string>,
  targetChildren?: ReadonlySet<string>,
  prereqs?: ReadonlySet<string>,
): FormationScore {
  const { w, h, blocked, openGrass } = grid;
  const pairMap = buildPairMap(recipes);
  const prereqSet = prereqs ?? buildPrereqTargets(recipes, album);

  const unlockedTerminal = new Set<string>();
  const unlockedTerminalGold = new Set<string>();
  const unlockedAll = new Set<string>();
  const terminalAll = new Set<string>();
  const terminalGold = new Set<string>();
  const prereqCovered = new Set<string>();
  const futureUnlockedTerminal = new Set<string>();
  const futureUnlockedAll = new Set<string>();
  const futureTerminalAll = new Set<string>();
  const spawnSpaces = new Set<number>();
  const stride = w + 2;
  const hazard = new Map<number, number>();

  let triggerPairs = 0;
  let activeParents = 0;
  let byproductPairs = 0;
  let blockedCount = 0;
  let placed = 0;
  let futureActiveParents = 0;

  const isEmptySpawn = (nx: number, ny: number): boolean => {
    if (nx < 0 || nx >= w || ny < 0 || ny >= h) return openGrass;
    const idx = ny * w + nx;
    return !blocked[idx] && cells[idx] === null;
  };

  for (let r = 0; r < h; r += 1) {
    for (let c = 0; c < w; c += 1) {
      const idx = r * w + c;
      const pl = cells[idx];
      if (!pl) continue;
      placed += 1;

      const isMatureA = pl.stage === 'plant';
      const canFutureA = pl.stage === 'plant' || pl.stage === 'bud';
      if (!canFutureA) continue;

      const spawnKeys: number[] = [];
      let hasOrthEmpty = false;
      for (const [dc, dr] of ORTH_DIRS) {
        const nc = c + dc;
        const nr = r + dr;
        if (isEmptySpawn(nc, nr)) {
          hasOrthEmpty = true;
          spawnKeys.push((nr + 1) * stride + (nc + 1));
        }
      }
      if (!hasOrthEmpty) {
        for (const [dc, dr] of DIAG_DIRS) {
          const nc = c + dc;
          const nr = r + dr;
          if (isEmptySpawn(nc, nr)) {
            spawnKeys.push((nr + 1) * stride + (nc + 1));
          }
        }
      }
      const hasAnyEmpty = spawnKeys.length > 0;

      let matureMatches = 0;
      let matureTargetMatches = 0;
      let futureMatches = 0;
      for (const [dc, dr] of ALL_DIRS) {
        const nc = c + dc;
        const nr = r + dr;
        if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
        const other = cells[nr * w + nc];
        if (!other) continue;
        const children = pairMap.get(`${pl.id}\u0000${other.id}`);
        if (!children || children.length === 0) continue;

        const isMatureB = other.stage === 'plant';
        const canFutureB = other.stage === 'plant' || other.stage === 'bud';

        if (isMatureA && isMatureB) {
          matureMatches += 1;
          let hasTargetChild = false;
          if (hasAnyEmpty) {
            for (const child of children) {
              const isTarget = !targetChildren || targetChildren.has(child);
              if (isTarget) {
                triggerPairs += 1;
                hasTargetChild = true;
              } else {
                byproductPairs += 1;
              }
              const term = isTerminalFlower(child);
              const q = quality(child);
              if (term) {
                terminalAll.add(child);
                if (q === 'gold') terminalGold.add(child);
              }
              if (!album.has(child)) {
                unlockedAll.add(child);
                if (term) {
                  unlockedTerminal.add(child);
                  if (q === 'gold') unlockedTerminalGold.add(child);
                }
              }
              if (prereqSet.has(child)) prereqCovered.add(child);
            }
            if (hasTargetChild) matureTargetMatches += 1;
          }
        }
        if (canFutureA && canFutureB) {
          futureMatches += 1;
          if (hasAnyEmpty) {
            for (const child of children) {
              const term = isTerminalFlower(child);
              if (term) futureTerminalAll.add(child);
              if (!album.has(child)) {
                futureUnlockedAll.add(child);
                if (term) futureUnlockedTerminal.add(child);
              }
            }
          }
        }
      }

      if (hasAnyEmpty && matureMatches > 0) {
        activeParents += 1;
        if (matureTargetMatches > 0) {
          const share = (SPAWN_RATE * matureTargetMatches) / spawnKeys.length;
          for (const sk of spawnKeys) {
            hazard.set(sk, (hazard.get(sk) ?? 0) + share);
          }
        }
        const dirs = hasOrthEmpty ? ORTH_DIRS : DIAG_DIRS;
        for (const [dc, dr] of dirs) {
          const nc = c + dc;
          const nr = r + dr;
          if (nc >= 0 && nc < w && nr >= 0 && nr < h) {
            const sIdx = nr * w + nc;
            if (!blocked[sIdx] && cells[sIdx] === null) spawnSpaces.add(sIdx);
          }
        }
      } else if (!hasAnyEmpty && matureMatches > 0) {
        blockedCount += 1;
      }

      if (hasAnyEmpty && futureMatches > 0) {
        futureActiveParents += 1;
      }
    }
  }

  let expectedYield = 0;
  for (const hVal of hazard.values()) {
    expectedYield += 1 - Math.exp(-hVal);
  }

  return {
    unlockedTerminal: unlockedTerminal.size,
    unlockedTerminalGold: unlockedTerminalGold.size,
    unlockedAll: unlockedAll.size,
    terminalAll: terminalAll.size,
    terminalGold: terminalGold.size,
    prereqCovered: prereqCovered.size,
    triggerPairs,
    activeParents,
    byproductPairs,
    blockedCount,
    spawnSpaces: spawnSpaces.size,
    placed,
    futureUnlockedTerminal: futureUnlockedTerminal.size,
    futureUnlockedAll: futureUnlockedAll.size,
    futureTerminalAll: futureTerminalAll.size,
    futureActiveParents,
    rowBonus: 0,
    expectedYield,
  };
}

function cloneStockMap(stock: SpeciesStock): SpeciesStock {
  const out: SpeciesStock = new Map();
  for (const [id, amt] of stock) {
    out.set(id, { plant: Math.max(0, Math.floor(amt.plant)), bud: Math.max(0, Math.floor(amt.bud)) });
  }
  return out;
}

function takeStage(stock: SpeciesStock, id: string, preferPlant = true): Stage | null {
  const amt = stock.get(id);
  if (!amt) return null;
  if (preferPlant) {
    if (amt.plant > 0) {
      amt.plant -= 1;
      return 'plant';
    }
    if (amt.bud > 0) {
      amt.bud -= 1;
      return 'bud';
    }
  } else {
    if (amt.bud > 0) {
      amt.bud -= 1;
      return 'bud';
    }
    if (amt.plant > 0) {
      amt.plant -= 1;
      return 'plant';
    }
  }
  return null;
}

function stockTotal(stock: SpeciesStock, id: string): number {
  const amt = stock.get(id);
  return amt ? amt.plant + amt.bud : 0;
}

function cellsToLayout(grid: SubGrid, cells: (Plant | null)[]): Layout {
  const layout: Layout = {};
  for (let r = 0; r < grid.h; r += 1) {
    for (let c = 0; c < grid.w; c += 1) {
      const pl = cells[r * grid.w + c];
      if (pl) layout[coordKey(grid.x + c, grid.y + r)] = { id: pl.id, stage: pl.stage };
    }
  }
  return layout;
}

function recipeMask(grid: SubGrid, formation: Formation): boolean[] {
  const { w, h, blocked, openGrass } = grid;
  const ox = grid.fieldOffsetX ?? 0;
  const oy = grid.fieldOffsetY ?? 0;
  const fh = grid.fieldH ?? h;
  const ok = new Array<boolean>(w * h).fill(false);
  for (let r = 0; r < h; r += 1) {
    for (let c = 0; c < w; c += 1) {
      const idx = r * w + c;
      if (blocked[idx]) continue;
      const fr = oy + r;
      const fc = ox + c;
      if (formation === 'rows') ok[idx] = fr % 2 === 0;
      else if (formation === 'channels') ok[idx] = fh <= 2 ? (openGrass ? true : fr % 2 === 0) : fr % 3 !== 2;
      else if (formation === 'checker') ok[idx] = (fr + fc) % 2 === 0;
      else ok[idx] = true;
    }
  }
  return ok;
}

/** 构造单配方的可用株序列：严格保持成熟株在前、花苞在后。 */
function buildContinuousTokens(
  recipe: Recipe,
  stock: SpeciesStock,
  maxPairs?: number,
): { id: string; stage: Stage }[] {
  const a = recipe.a;
  const b = recipe.b;
  const pairLimit = maxPairs === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(maxPairs));
  if (pairLimit <= 0) return [];
  if (a === b) {
    const out: { id: string; stage: Stage }[] = [];
    const amt = stock.get(a);
    if (!amt) return out;
    const total = amt.plant + amt.bud;
    if (total < 2) return out;
    const takeTotal = Number.isFinite(pairLimit) ? Math.min(total, pairLimit * 2 + 1) : total;
    const plants = Math.min(amt.plant, takeTotal);
    const buds = Math.min(amt.bud, takeTotal - plants);
    for (let i = 0; i < plants; i += 1) out.push({ id: a, stage: 'plant' });
    for (let i = 0; i < buds; i += 1) out.push({ id: a, stage: 'bud' });
    amt.plant -= plants;
    amt.bud -= buds;
    return out;
  }

  const amtA = stock.get(a) ?? { plant: 0, bud: 0 };
  const amtB = stock.get(b) ?? { plant: 0, bud: 0 };
  if (amtA.plant + amtA.bud < 1 || amtB.plant + amtB.bud < 1) return [];

  const out: { id: string; stage: Stage }[] = [];
  // 先用成熟株成对严格交替 ABABAB...
  const mPairs = Math.min(amtA.plant, amtB.plant, pairLimit);
  for (let i = 0; i < mPairs; i += 1) {
    out.push({ id: a, stage: 'plant' }, { id: b, stage: 'plant' });
  }
  amtA.plant -= mPairs;
  amtB.plant -= mPairs;

  // 若一方还有成熟株且另一方有花苞，或双方都有花苞，续排待成熟交替段。
  const remA: Stage[] = [];
  const remB: Stage[] = [];
  for (let i = 0; i < amtA.plant; i += 1) remA.push('plant');
  for (let i = 0; i < amtA.bud; i += 1) remA.push('bud');
  for (let i = 0; i < amtB.plant; i += 1) remB.push('plant');
  for (let i = 0; i < amtB.bud; i += 1) remB.push('bud');

  const fPairs = Math.min(remA.length, remB.length, Math.max(0, pairLimit - mPairs));
  for (let i = 0; i < fPairs; i += 1) {
    out.push({ id: a, stage: remA[i]! }, { id: b, stage: remB[i]! });
  }
  let usedA = fPairs;
  let usedB = fPairs;

  // 整段连续不切碎：仅在不限制配额时于最末尾多放 1 株形成 ABABABA。
  if (out.length >= 2 && !Number.isFinite(pairLimit)) {
    const lastId = out[out.length - 1]!.id;
    if (lastId === b && usedA < remA.length) {
      out.push({ id: a, stage: remA[usedA]! });
      usedA += 1;
    } else if (lastId === a && usedB < remB.length) {
      out.push({ id: b, stage: remB[usedB]! });
      usedB += 1;
    }
  }

  // 把用掉的数量从 stock 中扣除。
  const takeUsed = (amt: SpeciesAmounts, stages: Stage[], used: number): void => {
    for (let i = 0; i < used; i += 1) {
      if (stages[i] === 'plant') amt.plant = Math.max(0, amt.plant - 1);
      else amt.bud = Math.max(0, amt.bud - 1);
    }
  };
  takeUsed(amtA, remA, usedA);
  takeUsed(amtB, remB, usedB);
  return out;
}

/** 严格隔行横排（peitflower 经典）：整段连续、不同配方尽量分行、绝不切碎成 ABA·ABA。 */
function solveRowsCells(
  grid: SubGrid,
  stockInput: SpeciesStock,
  rankedRecipes: readonly Recipe[],
  album: ReadonlySet<string>,
  prereqs: ReadonlySet<string>,
  recipeGoals?: ReadonlyMap<string, number>,
): { cells: (Plant | null)[]; score: FormationScore; remaining: SpeciesStock } {
  const { w, h, blocked } = grid;
  const cells = new Array<Plant | null>(w * h).fill(null);
  const stock = cloneStockMap(stockInput);

  // 收集可用奇数行的连续横向槽段（按所属 Field 行坐标对齐）。
  const oy = grid.fieldOffsetY ?? 0;
  const rowRuns: { r: number; cols: number[] }[] = [];
  for (let r = 0; r < h; r += 1) {
    if ((oy + r) % 2 !== 0) continue;
    let cur: number[] = [];
    for (let c = 0; c < w; c += 1) {
      if (!blocked[r * w + c]) {
        cur.push(c);
      } else if (cur.length > 0) {
        rowRuns.push({ r, cols: cur });
        cur = [];
      }
    }
    if (cur.length > 0) rowRuns.push({ r, cols: cur });
  }

  if (rowRuns.length === 0) {
    return {
      cells,
      score: evaluateSubGridLayout(grid, cells, rankedRecipes, album, undefined, prereqs),
      remaining: stock,
    };
  }

  // 两阶段配额：存在共享亲本竞争时优先保住每条未解锁/前置配方，避免单条配方独占。
  const allocated = allocateRecipeStocks(rankedRecipes, stockInput, album, prereqs, recipeGoals);
  const sharedParentExists = (() => {
    const useCount = new Map<string, number>();
    for (const item of allocated) {
      const r = item.recipe;
      useCount.set(r.a, (useCount.get(r.a) ?? 0) + 1);
      if (r.b !== r.a) useCount.set(r.b, (useCount.get(r.b) ?? 0) + 1);
    }
    return [...useCount.values()].some((c) => c > 1);
  })();
  const segments: { recipe: Recipe; tokens: { id: string; stage: Stage }[] }[] = [];
  if (sharedParentExists) {
    for (const item of allocated) {
      const tokens = buildContinuousTokens(item.recipe, stock, item.pairs);
      if (tokens.length >= 2) segments.push({ recipe: item.recipe, tokens });
    }
    // 把真正未分配完的富余（如果有）补回同色连续段（不跨配方偷亲本）。
    for (const seg of segments) {
      if (seg.recipe.a !== seg.recipe.b) continue;
      const amt = stock.get(seg.recipe.a);
      if (!amt || amt.plant + amt.bud <= 0) continue;
      for (let i = 0; i < amt.plant; i += 1) seg.tokens.push({ id: seg.recipe.a, stage: 'plant' });
      for (let i = 0; i < amt.bud; i += 1) seg.tokens.push({ id: seg.recipe.a, stage: 'bud' });
      amt.plant = 0;
      amt.bud = 0;
    }
  } else {
    for (const recipe of rankedRecipes) {
      const tokens = buildContinuousTokens(recipe, stock);
      if (tokens.length >= 2) segments.push({ recipe, tokens });
    }
  }

  let runIdx = 0;
  let colPos = 0;
  const advanceToNextRow = (): void => {
    if (colPos > 0) {
      runIdx += 1;
      colPos = 0;
    }
  };

  for (let s = 0; s < segments.length; s += 1) {
    const seg = segments[s]!;
    const tokens = seg.tokens;
    const isSelf = seg.recipe.a === seg.recipe.b;
    let i = 0;

    // 尽量让每个配方新起一行（仅在后续剩余行数不足时同行留空 1 列共享）。
    const remainingSegs = segments.length - s;
    const remainingRows = rowRuns.length - (colPos > 0 ? runIdx + 1 : runIdx);
    if (colPos > 0 && remainingRows >= remainingSegs) {
      advanceToNextRow();
    }

    while (i < tokens.length && runIdx < rowRuns.length) {
      const run = rowRuns[runIdx]!;
      const gap = colPos > 0 ? 1 : 0;
      const avail = run.cols.length - colPos - gap;
      if (avail < 2) {
        runIdx += 1;
        colPos = 0;
        continue;
      }
      if (gap > 0) colPos += 1;
      const left = tokens.length - i;
      let take = Math.min(left, avail);
      // 续段至少留 2 株成对，避免行尾切出孤立 1 株。
      if (left - take === 1 && take >= 3) take -= 1;
      // 自交连续段若在行尾切断为奇数且后续还有 ≥1 株，退 1 格凑偶数（如 17 格行放 16 株 = 8 整对），避免两行各剩 1 株孤花。
      if (isSelf && left > take && take % 2 === 1 && take >= 3) {
        take -= 1;
      }
      for (let k = 0; k < take; k += 1) {
        const c = run.cols[colPos]!;
        const tok = tokens[i + k]!;
        cells[run.r * w + c] = { id: tok.id, stage: tok.stage };
        colPos += 1;
      }
      i += take;
      if (colPos >= run.cols.length) {
        runIdx += 1;
        colPos = 0;
      }
    }

    // 没写完的株退回 remaining。
    while (i < tokens.length) {
      const tok = tokens[i]!;
      const amt = stock.get(tok.id) ?? { plant: 0, bud: 0 };
      if (tok.stage === 'plant') amt.plant += 1;
      else amt.bud += 1;
      stock.set(tok.id, amt);
      i += 1;
    }
  }

  // 计算 rows 整洁奖励：连续且零行尾碎段。
  const score = evaluateSubGridLayout(grid, cells, rankedRecipes, album, undefined, prereqs);
  return { cells, score, remaining: stock };
}

/** 编码单个配方的双色（或单色）网格快速评分上下文。 */
type FastCtx = {
  w: number;
  h: number;
  openGrass: boolean;
  blocked: boolean[];
  pairRel: boolean[]; // [v1 * 3 + v2]
  targetRel: boolean[]; // [v1 * 3 + v2]
};

function encodeEvalPairGrid(
  grid: Int8Array,
  ctx: FastCtx,
): { targetPairs: number; byproductPairs: number; active: number; blockedCount: number; spawnCount: number; expectedYield: number } {
  const { w, h, openGrass, blocked, pairRel, targetRel } = ctx;
  let targetPairs = 0;
  let byproductPairs = 0;
  let active = 0;
  let blockedCount = 0;
  const spawns = new Set<number>();
  const stride = w + 2;
  const hazard = new Float64Array(stride * (h + 2));

  const isEmpty = (c: number, r: number): boolean => {
    if (c < 0 || c >= w || r < 0 || r >= h) return openGrass;
    const idx = r * w + c;
    return !blocked[idx] && grid[idx] === 0;
  };

  for (let r = 0; r < h; r += 1) {
    for (let c = 0; c < w; c += 1) {
      const idx = r * w + c;
      const v = grid[idx]!;
      if (v <= 0) continue;

      let hasOrth = false;
      const spawnKeys: number[] = [];
      for (const [dc, dr] of ORTH_DIRS) {
        const nc = c + dc;
        const nrr = r + dr;
        if (isEmpty(nc, nrr)) {
          hasOrth = true;
          spawnKeys.push((nrr + 1) * stride + (nc + 1));
        }
      }
      if (!hasOrth) {
        for (const [dc, dr] of DIAG_DIRS) {
          const nc = c + dc;
          const nrr = r + dr;
          if (isEmpty(nc, nrr)) {
            spawnKeys.push((nrr + 1) * stride + (nc + 1));
          }
        }
      }
      const hasAny = spawnKeys.length > 0;

      let matched = 0;
      let targetMatched = 0;
      for (const [dc, dr] of ALL_DIRS) {
        const nc = c + dc;
        const nrr = r + dr;
        if (nc < 0 || nc >= w || nrr < 0 || nrr >= h) continue;
        const u = grid[nrr * w + nc]!;
        if (u <= 0) continue;
        const rel = v * 3 + u;
        if (!pairRel[rel]) continue;
        matched += 1;
        if (hasAny) {
          if (targetRel[rel]) {
            targetPairs += 1;
            targetMatched += 1;
          } else {
            byproductPairs += 1;
          }
        }
      }

      if (matched > 0) {
        if (hasAny) {
          active += 1;
          if (targetMatched > 0) {
            const share = (SPAWN_RATE * targetMatched) / spawnKeys.length;
            for (const sk of spawnKeys) hazard[sk] = (hazard[sk] ?? 0) + share;
          }
          const dirs = hasOrth ? ORTH_DIRS : DIAG_DIRS;
          for (const [dc, dr] of dirs) {
            const nc = c + dc;
            const nrr = r + dr;
            if (nc >= 0 && nc < w && nrr >= 0 && nrr < h) {
              const sIdx = nrr * w + nc;
              if (!blocked[sIdx] && grid[sIdx] === 0) spawns.add(sIdx);
            }
          }
        } else {
          blockedCount += 1;
        }
      }
    }
  }
  let expectedYield = 0;
  for (let i = 0; i < hazard.length; i += 1) {
    const hv = hazard[i]!;
    if (hv > 0) expectedYield += 1 - Math.exp(-hv);
  }
  return { targetPairs, byproductPairs, active, blockedCount, spawnCount: spawns.size, expectedYield };
}

function betterFastScore(
  a: ReturnType<typeof encodeEvalPairGrid>,
  b: ReturnType<typeof encodeEvalPairGrid>,
): boolean {
  if (a.byproductPairs !== b.byproductPairs) return a.byproductPairs < b.byproductPairs;
  if (a.blockedCount !== b.blockedCount) return a.blockedCount < b.blockedCount;
  const ya = Math.round(a.expectedYield * 10);
  const yb = Math.round(b.expectedYield * 10);
  if (ya !== yb) return ya > yb;
  if (a.active !== b.active) return a.active > b.active;
  if (a.targetPairs !== b.targetPairs) return a.targetPairs > b.targetPairs;
  return a.spawnCount > b.spawnCount;
}

/**
 * 为单个配方在子网格上求解指定二维阵型（channels / checker / dense）。
 * 返回Int8Array（0=空，1=A，2=B）及放置数量。
 */
function solveSingleRecipeGrid(
  grid: SubGrid,
  formation: 'channels' | 'checker' | 'dense',
  recipe: Recipe,
  maxA: number,
  maxB: number,
  allRecipes: readonly Recipe[],
): Int8Array {
  const { w, h, blocked, openGrass } = grid;
  const total = w * h;
  const self = recipe.a === recipe.b;
  const allowed = recipeMask(grid, formation);

  const pairRel = new Array<boolean>(9).fill(false);
  const targetRel = new Array<boolean>(9).fill(false);
  const ids = self ? [recipe.a, recipe.a] : [recipe.a, recipe.b];
  for (let v1 = 1; v1 <= (self ? 1 : 2); v1 += 1) {
    for (let v2 = 1; v2 <= (self ? 1 : 2); v2 += 1) {
      const id1 = ids[v1 - 1]!;
      const id2 = ids[v2 - 1]!;
      const matched = allRecipes.filter(
        (r) => (r.a === id1 && r.b === id2) || (r.a === id2 && r.b === id1),
      );
      if (matched.length > 0) {
        pairRel[v1 * 3 + v2] = true;
        if (matched.some((r) => r.child === recipe.child)) {
          targetRel[v1 * 3 + v2] = true;
        }
      }
    }
  }
  const ctx: FastCtx = { w, h, openGrass, blocked, pairRel, targetRel };

  // 异色配方限制多方上限，避免多余单色花糊成堵死出苗位的实心墙；余量交给独立隔离区。
  let effMaxA = Math.min(maxA, total);
  let effMaxB = self ? 0 : Math.min(maxB, total);
  if (!self && effMaxA > 0 && effMaxB > 0) {
    if (effMaxA > effMaxB) {
      effMaxA = Math.min(effMaxA, Math.max(effMaxB * 6, Math.ceil(effMaxB * 2.5)));
    } else if (effMaxB > effMaxA) {
      effMaxB = Math.min(effMaxB, Math.max(effMaxA * 6, Math.ceil(effMaxA * 2.5)));
    }
  }
  const effBudget = effMaxA + effMaxB;

  const playable: number[] = [];
  for (let i = 0; i < total; i += 1) {
    if (allowed[i]) playable.push(i);
  }
  if (playable.length === 0 || (self ? effMaxA < 2 : effMaxA < 1 || effMaxB < 1)) {
    return new Int8Array(total);
  }

  // 默认按靠左上整齐的紧凑矩形顺序填充，消除大田正中菱形/倒金字塔孤岛。
  const densityEst = formation === 'dense' ? 0.72 : formation === 'channels' ? 0.65 : 0.5;
  const fitW = Math.min(w, Math.max(2, Math.ceil(effBudget / Math.max(1, h * densityEst))));
  const rowOrder = [...playable].sort((a, b) => a - b);
  const colOrder = [...playable].sort((a, b) => (a % w) - (b % w) || Math.floor(a / w) - Math.floor(b / w));
  const compactRectOrder = [...playable].sort((a, b) => {
    const ca = a % w;
    const cb = b % w;
    const inA = ca < fitW ? 0 : 1;
    const inB = cb < fitW ? 0 : 1;
    if (inA !== inB) return inA - inB;
    return a - b;
  });
  const centerR = (h - 1) / 2;
  const centerC = (w - 1) / 2;
  const playableByCenter = [...playable].sort((i, j) => {
    const di = Math.hypot(Math.floor(i / w) - centerR, (i % w) - centerC);
    const dj = Math.hypot(Math.floor(j / w) - centerR, (j % w) - centerC);
    return di - dj || i - j;
  });

  const scarceVal = !self && effMaxA < effMaxB ? 1 : 2;
  const abundVal = !self && effMaxA < effMaxB ? 2 : 1;

  const makeLattice = (
    isEmpty: (r: number, c: number) => boolean,
    colorAt: (r: number, c: number) => number,
    order: readonly number[] = compactRectOrder,
  ): Int8Array => {
    const g = new Int8Array(total);
    let ua = 0;
    let ub = 0;
    for (const idx of order) {
      const r = Math.floor(idx / w);
      const c = idx % w;
      if (isEmpty(r, c)) continue;
      let v = self ? 1 : colorAt(r, c);
      if (v !== 1 && v !== 2) continue;
      if (v === 1 && ua >= effMaxA) v = !self && ub < effMaxB ? 2 : 0;
      else if (v === 2 && ub >= effMaxB) v = ua < effMaxA ? 1 : 0;
      if (v === 1) {
        g[idx] = 1;
        ua += 1;
      } else if (v === 2) {
        g[idx] = 2;
        ub += 1;
      }
      if (ua >= effMaxA && ub >= effMaxB) break;
    }
    return g;
  };

  const candidates: Int8Array[] = [];

  if (formation === 'checker') {
    // 棋盘格：仅允许 (r+c)%2===0 格，按行奇偶、列奇偶与同色交替生成。
    if (!self) {
      candidates.push(makeLattice(() => false, (r) => (r % 2 === 0 ? 1 : 2)));
      candidates.push(makeLattice(() => false, (r) => (r % 2 === 0 ? 2 : 1)));
      candidates.push(makeLattice(() => false, (_, c) => (c % 2 === 0 ? 1 : 2)));
      candidates.push(makeLattice(() => false, (r, c) => (Math.floor((r + c) / 2) % 2 === 0 ? 1 : 2)));
    } else {
      candidates.push(makeLattice(() => false, () => 1));
    }
  } else if (formation === 'channels') {
    // 三行通道（两行花夹一行空道）：优先用完整行填充，避免碎片。
    if (!self) {
      candidates.push(makeLattice(() => false, (r) => (r % 3 === 0 ? 1 : 2), rowOrder));
      candidates.push(makeLattice(() => false, (r) => (r % 3 === 0 ? 2 : 1), rowOrder));
      candidates.push(makeLattice(() => false, (_, c) => (c % 2 === 0 ? 1 : 2), rowOrder));
      candidates.push(makeLattice(() => false, (r, c) => ((r + c) % 2 === 0 ? 1 : 2), rowOrder));
    } else {
      candidates.push(makeLattice(() => false, () => 1, rowOrder));
    }
  } else {
    // dense（极限高密阵）：包含用户指定的 4×8 边缘留空高密晶格与 MaaPetit 核心起点。

  // 1) 用户指定 4 行边缘留空高密阵（周期 4×4）：
    //    row 0/3: ⬜🟠🟡⬜ ⬜🟠🟡⬜   (c%4 in {1,2})
    //    row 1/2: 🟡🟠🟡🟠 🟡🟠🟡🟠   (all cols)
    //    按 4 列对齐紧凑宽度 fitW4 填充，确保每个 4×4 单元完整对称。
    const fitW4 = Math.min(w, Math.max(4, Math.ceil(fitW / 4) * 4));
    const rect4Order = [...playable].sort((a, b) => {
      const ca = a % w;
      const cb = b % w;
      const inA = ca < fitW4 ? 0 : 1;
      const inB = cb < fitW4 ? 0 : 1;
      if (inA !== inB) return inA - inB;
      return a - b;
    });
    const regularCountBefore = candidates.length;
    for (const cShift of [0, 1, 2, 3]) {
      const edgePocketH = (r: number, c: number) => {
        const rm = r % 4;
        if (rm === 0 || rm === 3) {
          const cm = (c + cShift) % 4;
          return cm === 0 || cm === 3;
        }
        return false;
      };
      const colorH = (r: number, c: number) => {
        const rm = r % 4;
        if (rm === 0 || rm === 3) return (c + cShift) % 4 === 1 ? 1 : 2;
        return c % 2 === 0 ? 2 : 1;
      };
      candidates.push(makeLattice(edgePocketH, colorH, rect4Order));
      candidates.push(makeLattice(edgePocketH, (r, c) => (colorH(r, c) === 1 ? 2 : 1), rect4Order));
      candidates.push(makeLattice(edgePocketH, (r) => (r % 2 === 0 ? 1 : 2), rect4Order));
    }
    const regularCountAfterH = candidates.length;
    void regularCountBefore;
    // 转置版本（适用于高大于宽的条田）。
    for (const rShift of [0, 1, 2, 3]) {
      const edgePocketV = (r: number, c: number) => {
        const cm = c % 4;
        if (cm === 0 || cm === 3) {
          const rm = (r + rShift) % 4;
          return rm === 0 || rm === 3;
        }
        return false;
      };
      const colorV = (r: number, c: number) => {
        const cm = c % 4;
        if (cm === 0 || cm === 3) return (r + rShift) % 4 === 1 ? 1 : 2;
        return r % 2 === 0 ? 2 : 1;
      };
      candidates.push(makeLattice(edgePocketV, colorV, colOrder));
    }
    const regularEndIdx = candidates.length;
    void regularCountAfterH;

    // 2) 开放草地双行 / 双列紧凑条带。
    if (openGrass && h >= 2 && w >= 2) {
      if (effBudget <= w * 2) {
        const sr = Math.max(0, Math.floor((h - 2) / 2));
        const sc = Math.max(0, Math.floor((w - Math.ceil(effBudget / 2)) / 2));
        const sw = Math.min(w, Math.max(2, Math.ceil(effBudget / 2)));
        candidates.push(
          makeLattice(
            (r, c) => r < sr || r >= sr + 2 || c < sc || c >= sc + sw,
            (r) => ((r - sr) % 2 === 0 ? 1 : 2),
          ),
        );
        candidates.push(
          makeLattice(
            (r, c) => r < sr || r >= sr + 2 || c < sc || c >= sc + sw,
            (r, c) => ((r + c) % 2 === 0 ? 1 : 2),
          ),
        );
      }
      if (effBudget <= h * 2) {
        const sc = Math.max(0, Math.floor((w - 2) / 2));
        const sh = Math.min(h, Math.max(2, Math.ceil(effBudget / 2)));
        const sr = Math.max(0, Math.floor((h - sh) / 2));
        candidates.push(
          makeLattice(
            (r, c) => c < sc || c >= sc + 2 || r < sr || r >= sr + sh,
            (_, c) => ((c - sc) % 2 === 0 ? 1 : 2),
          ),
        );
      }
    }

    // 3) 每 5 格留 1 空位（内部每株正交有空位）。
    for (const shift of [0, 2]) {
      const isEmpty = (r: number, c: number) => (r + 2 * c) % 5 === shift;
      candidates.push(makeLattice(isEmpty, (r, c) => ((r + c) % 2 === 0 ? 1 : 2)));
      if (!self) {
        candidates.push(makeLattice(isEmpty, (r) => (r % 2 === 0 ? 1 : 2)));
        candidates.push(makeLattice(isEmpty, (_, c) => (c % 2 === 0 ? 1 : 2)));
      }
    }

    // 4) 三行/三列空道 + 对角带 + 棋盘格。
    for (const shift of [0, 2]) {
      candidates.push(makeLattice((r) => r % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2)));
      candidates.push(makeLattice((_, c) => c % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2)));
      if (!self) {
        candidates.push(makeLattice((r) => r % 3 === shift, (r) => (r % 3 === (shift + 1) % 3 ? 1 : 2)));
      }
    }
    if (h >= 3 && w >= 3) {
      candidates.push(makeLattice((r, c) => (r + c) % 3 === 0, (r) => (r % 2 === 0 ? 1 : 2)));
      candidates.push(makeLattice((r, c) => (r + c) % 2 === 0, (r) => (r % 2 === 0 ? 1 : 2)));
    }

    // 5) 配比悬殊时：稀缺色居中 3×3 星形包围阵（留 2 格正交出苗位，其余 6 格填常见亲本）。
    if (!self && Math.max(effMaxA, effMaxB) >= 2 * Math.min(effMaxA, effMaxB)) {
      candidates.push(
        makeLattice(
          (r, c) => r % 2 === 0 && (r + c) % 4 >= 2,
          (r) => (r % 2 === 0 ? scarceVal : abundVal),
        ),
      );
      candidates.push(
        makeLattice(
          (r, c) => c % 2 === 0 && (r + c) % 4 >= 2,
          (_, c) => (c % 2 === 0 ? scarceVal : abundVal),
        ),
      );
      if (w >= 3 && h >= 3) {
        const makeStarCluster = (verticalSpawns: boolean): Int8Array => {
          const g = new Int8Array(total);
          const sMax = scarceVal === 1 ? effMaxA : effMaxB;
          const aMax = abundVal === 1 ? effMaxA : effMaxB;
          let usedS = 0;
          let usedA = 0;
          const centers: number[] = [];
          const stepR = verticalSpawns ? 3 : 2;
          const stepC = verticalSpawns ? 2 : 3;
          for (let r = 1; r < h - 1 && usedS < sMax; r += stepR) {
            for (let c = 1; c < w - 1 && usedS < sMax; c += stepC) {
              const idx = r * w + c;
              if (blocked[idx]) continue;
              g[idx] = scarceVal;
              usedS += 1;
              centers.push(idx);
            }
          }
          // 每个中心留 2 格正交空位（上下或左右），其余 6 格填常见亲本
          const reservedSpawns = new Set<number>();
          for (const idx of centers) {
            const cr = Math.floor(idx / w);
            const cc = idx % w;
            const spawnOffsets = verticalSpawns
              ? [[0, -1], [0, 1]] as const
              : [[-1, 0], [1, 0]] as const;
            for (const [dc, dr] of spawnOffsets) {
              const nr = cr + dr;
              const nc = cc + dc;
              if (nr >= 0 && nr < h && nc >= 0 && nc < w) {
                const sIdx = nr * w + nc;
                if (!blocked[sIdx] && g[sIdx] === 0) reservedSpawns.add(sIdx);
              }
            }
          }
          for (const idx of centers) {
            const cr = Math.floor(idx / w);
            const cc = idx % w;
            for (const [dc, dr] of ALL_DIRS) {
              if (usedA >= aMax) break;
              const nr = cr + dr;
              const nc = cc + dc;
              if (nr < 0 || nr >= h || nc < 0 || nc >= w) continue;
              const nIdx = nr * w + nc;
              if (blocked[nIdx] || g[nIdx] !== 0 || reservedSpawns.has(nIdx)) continue;
              g[nIdx] = abundVal;
              usedA += 1;
            }
          }
          return g;
        };
        candidates.push(makeStarCluster(true));
        candidates.push(makeStarCluster(false));
      }
    }

    // 6) 极小/不规则地块贪心中心生长起点（仅限 <= 25 格，避免大田聚出菱形孤岛）。
    if (playable.length <= 25) {
      const g = new Int8Array(total);
      let ua = 0;
      let ub = 0;
      const first = playableByCenter[0]!;
      const firstVal = !self && effMaxA < effMaxB ? 2 : 1;
      g[first] = firstVal;
      if (firstVal === 1) ua += 1;
      else ub += 1;

      let bestLocal = encodeEvalPairGrid(g, ctx);
      const steps = Math.min(playable.length - 1, effBudget - 1);
      for (let step = 0; step < steps; step += 1) {
        let pickIdx = -1;
        let pickVal = 0;
        let pickScore = bestLocal;
        for (const idx of playableByCenter) {
          if (g[idx] !== 0) continue;
          const r = Math.floor(idx / w);
          const c = idx % w;
          let adj = false;
          for (const [dc, dr] of ALL_DIRS) {
            const nc = c + dc;
            const nr = r + dr;
            if (nc >= 0 && nc < w && nr >= 0 && nr < h && g[nr * w + nc]! > 0) {
              adj = true;
              break;
            }
          }
          if (!adj) continue;
          for (const v of self ? [1] : [1, 2]) {
            if (v === 1 && ua >= effMaxA) continue;
            if (v === 2 && ub >= effMaxB) continue;
            g[idx] = v;
            const sc = encodeEvalPairGrid(g, ctx);
            if (pickIdx < 0 || betterFastScore(sc, pickScore)) {
              pickIdx = idx;
              pickVal = v;
              pickScore = sc;
            }
            g[idx] = 0;
          }
        }
        if (pickIdx < 0) break;
        g[pickIdx] = pickVal;
        if (pickVal === 1) ua += 1;
        else ub += 1;
        bestLocal = pickScore;
      }
      candidates.push(g);
    }
  }

  // 选择最优起点；在 dense 下若规整的 4×4 边缘留空阵得分与不规则斜向阵差距 <= 5%，优先选规整阵。
  let bestGrid = candidates[0] ?? new Int8Array(total);
  let bestScore = encodeEvalPairGrid(bestGrid, ctx);
  for (let i = 1; i < candidates.length; i += 1) {
    const g = candidates[i]!;
    const sc = encodeEvalPairGrid(g, ctx);
    if (betterFastScore(sc, bestScore)) {
      bestGrid = g;
      bestScore = sc;
    }
  }
  if (formation === 'dense' && h >= 4 && w >= 4) {
    // 若存在零副产物、零受阻且触发 >= 95% 最佳值的规整 4×4 阵列，优先采用以保持视觉整齐。
    let bestRegIdx = -1;
    let bestRegScore: ReturnType<typeof encodeEvalPairGrid> | null = null;
    for (let i = 0; i < Math.min(candidates.length, 16); i += 1) {
      const g = candidates[i]!;
      const sc = encodeEvalPairGrid(g, ctx);
      if (sc.byproductPairs > bestScore.byproductPairs || sc.blockedCount > bestScore.blockedCount) continue;
      if (sc.active < bestScore.active) continue;
      if (sc.targetPairs < Math.ceil(bestScore.targetPairs * 0.95)) continue;
      if (sc.expectedYield < bestScore.expectedYield * 0.96) continue;
      if (!bestRegScore || betterFastScore(sc, bestRegScore)) {
        bestRegIdx = i;
        bestRegScore = sc;
      }
    }
    if (bestRegIdx >= 0) {
      bestGrid = candidates[bestRegIdx]!;
      bestScore = bestRegScore!;
    }
  }

  // 仅在极小/不规则地块（<= 25 格）做 1 格局部爬坡微调，大块严格保持规整晶格，绝不啃出锯齿碎块。
  if (formation === 'dense' && total <= 25 && effBudget <= 25) {
    const cur = new Int8Array(bestGrid);
    let curScore = bestScore;
    let ua = 0;
    let ub = 0;
    for (let i = 0; i < total; i += 1) {
      if (cur[i] === 1) ua += 1;
      else if (cur[i] === 2) ub += 1;
    }
    const vals = self ? [0, 1] : [0, 1, 2];
    for (let pass = 0; pass < 2; pass += 1) {
      let improved = false;
      for (const idx of playableByCenter) {
        const orig = cur[idx]!;
        let pick = orig;
        let pickSc = curScore;
        for (const v of vals) {
          if (v === orig) continue;
          const na = ua - (orig === 1 ? 1 : 0) + (v === 1 ? 1 : 0);
          const nb = ub - (orig === 2 ? 1 : 0) + (v === 2 ? 1 : 0);
          if (na > effMaxA || nb > effMaxB) continue;
          cur[idx] = v;
          const sc = encodeEvalPairGrid(cur, ctx);
          // 只接受严格更优且不增加副产物/受阻的微调。
          if (sc.byproductPairs <= curScore.byproductPairs && sc.blockedCount <= curScore.blockedCount && betterFastScore(sc, pickSc)) {
            pick = v;
            pickSc = sc;
          }
        }
        cur[idx] = pick;
        if (pick !== orig) {
          ua = ua - (orig === 1 ? 1 : 0) + (pick === 1 ? 1 : 0);
          ub = ub - (orig === 2 ? 1 : 0) + (pick === 2 ? 1 : 0);
          curScore = pickSc;
          improved = true;
        }
      }
      if (!improved) break;
    }
    if (betterFastScore(curScore, bestScore)) {
      bestGrid = cur;
    }
  }

  // 异色配方修剪孤立单色花：八邻域内无另一亲本颜色（0 次触发判定）的空铺单色花置回空位，退回留库。
  if (!self) {
    let pruned = true;
    while (pruned) {
      pruned = false;
      for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
          const idx = r * w + c;
          const v = bestGrid[idx]!;
          if (v !== 1 && v !== 2) continue;
          const partner = 3 - v;
          let hasPartner = false;
          for (const [dc, dr] of ALL_DIRS) {
            const nc = c + dc;
            const nr = r + dr;
            if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
            if (bestGrid[nr * w + nc] === partner) {
              hasPartner = true;
              break;
            }
          }
          if (!hasPartner) {
            bestGrid[idx] = 0;
            pruned = true;
          }
        }
      }
    }
  }

  return bestGrid;
}

/** 把单配方 Int8Array 映射回带阶段（成熟株优先、花苞其次）的 Plant 数组。 */
function instantiatePairGrid(
  grid: SubGrid,
  encoded: Int8Array,
  recipe: Recipe,
  stock: SpeciesStock,
  target: (Plant | null)[],
): void {
  const { w, h, blocked, openGrass } = grid;
  const self = recipe.a === recipe.b;
  const order: number[] = [];
  for (let i = 0; i < w * h; i += 1) {
    if (encoded[i]! > 0) order.push(i);
  }
  order.sort((a, b) => a - b);

  const amtA = stock.get(recipe.a);
  const amtB = self ? amtA : stock.get(recipe.b);
  const hasMixedStages =
    ((amtA?.plant ?? 0) > 0 && (amtA?.bud ?? 0) > 0) ||
    (!self && (amtB?.plant ?? 0) > 0 && (amtB?.bud ?? 0) > 0) ||
    (!self && ((amtA?.plant ?? 0) > 0 && (amtB?.bud ?? 0) > 0)) ||
    (!self && ((amtB?.plant ?? 0) > 0 && (amtA?.bud ?? 0) > 0));

  // 混装花株+花苞时，先将成熟亲本成对落到拥有共同空出苗位的相邻格，避免花苞堵住唯一成熟组的共同空位。
  if (hasMixedStages && order.length >= 2) {
    const emptySpawnCount = (idxA: number, idxB: number): number => {
      const ra = Math.floor(idxA / w);
      const ca = idxA % w;
      const rb = Math.floor(idxB / w);
      const cb = idxB % w;
      let count = 0;
      for (let r = Math.max(0, Math.min(ra, rb) - 1); r <= Math.min(h - 1, Math.max(ra, rb) + 1); r += 1) {
        for (let c = Math.max(0, Math.min(ca, cb) - 1); c <= Math.min(w - 1, Math.max(ca, cb) + 1); c += 1) {
          const s = r * w + c;
          if (s === idxA || s === idxB) continue;
          if (blocked[s] || encoded[s] !== 0) continue;
          if (Math.max(Math.abs(r - ra), Math.abs(c - ca)) <= 1 && Math.max(Math.abs(r - rb), Math.abs(c - cb)) <= 1) {
            count += 1;
          }
        }
      }
      if (count === 0 && openGrass) {
        const edgeA = ra === 0 || ra === h - 1 || ca === 0 || ca === w - 1;
        const edgeB = rb === 0 || rb === h - 1 || cb === 0 || cb === w - 1;
        if (edgeA && edgeB) count = 1;
      }
      return count;
    };

    const assigned = new Uint8Array(w * h);
    const pairCandidates: Array<{ a: number; b: number; spawns: number }> = [];
    for (const idxA of order) {
      if (encoded[idxA] !== 1) continue;
      const ra = Math.floor(idxA / w);
      const ca = idxA % w;
      for (const [dc, dr] of ALL_DIRS) {
        const nb = ca + dc;
        const nr = ra + dr;
        if (nb < 0 || nb >= w || nr < 0 || nr >= h) continue;
        const idxB = nr * w + nb;
        if (self) {
          if (idxB <= idxA || encoded[idxB] !== 1) continue;
        } else if (encoded[idxB] !== 2) {
          continue;
        }
        const spawns = emptySpawnCount(idxA, idxB);
        if (spawns > 0) pairCandidates.push({ a: idxA, b: idxB, spawns });
      }
    }
    pairCandidates.sort((x, y) => y.spawns - x.spawns || x.a - y.a || x.b - y.b);

    for (const cand of pairCandidates) {
      if (assigned[cand.a] || assigned[cand.b]) continue;
      const canMature = self
        ? (stock.get(recipe.a)?.plant ?? 0) >= 2
        : (stock.get(recipe.a)?.plant ?? 0) >= 1 && (stock.get(recipe.b)?.plant ?? 0) >= 1;
      if (!canMature) break;
      const stA = takeStage(stock, recipe.a, true);
      const stB = takeStage(stock, self ? recipe.a : recipe.b, true);
      if (!stA || !stB) break;
      target[cand.a] = { id: recipe.a, stage: stA };
      target[cand.b] = { id: self ? recipe.a : recipe.b, stage: stB };
      assigned[cand.a] = 1;
      assigned[cand.b] = 1;
    }

    for (const idx of order) {
      if (assigned[idx]) continue;
      const v = encoded[idx]!;
      const id = v === 1 || self ? recipe.a : recipe.b;
      const stage = takeStage(stock, id, true);
      if (!stage) continue;
      target[idx] = { id, stage };
    }
    return;
  }

  // 单阶段时保持原有行主序连续填充。
  for (const idx of order) {
    const v = encoded[idx]!;
    const id = v === 1 || self ? recipe.a : recipe.b;
    const stage = takeStage(stock, id, true);
    if (!stage) continue;
    target[idx] = { id, stage };
  }
}

export type AllocatedRecipe = {
  recipe: Recipe;
  pairs: number;
  weight: number;
  maxA: number;
  maxB: number;
};

/**
 * 两阶段共享亲本配额分配（导出供需求估计与排阵共用）：
 * - Pass 1a：优先保住每条未解锁/前置/goal>0 的可行配方至少 1 组，避免共享亲本被单条配方饿死。
 * - Pass 1b：按 goalGroups（或默认优先级）均衡推进各配方目标组数（同级共享亲本轮询分配）。
 * - Pass 2：剩余可配对库存全部继续扩量，保持图鉴完成仍充分利用土地的既有契约。
 */
export function allocateRecipeStocks(
  rankedRecipes: readonly Recipe[],
  stock: SpeciesStock,
  album: ReadonlySet<string>,
  prereqs: ReadonlySet<string>,
  recipeGoals?: ReadonlyMap<string, number>,
): AllocatedRecipe[] {
  const sim = cloneStockMap(stock);
  const pairsAssigned = new Array<number>(rankedRecipes.length).fill(0);
  const isPriorityRecipe = (r: Recipe): boolean =>
    !album.has(r.child) || prereqs.has(r.child) || (recipeGoals?.get(recipeKeyOf(r)) ?? 0) > 0;
  const canTakePair = (r: Recipe): boolean => {
    if (r.a === r.b) return stockTotal(sim, r.a) >= 2;
    return stockTotal(sim, r.a) >= 1 && stockTotal(sim, r.b) >= 1;
  };
  const deductOne = (id: string, cnt: number): void => {
    const amt = sim.get(id);
    if (!amt || cnt <= 0) return;
    const tp = Math.min(amt.plant, cnt);
    amt.plant -= tp;
    const tb = Math.min(amt.bud, cnt - tp);
    amt.bud -= tb;
  };
  const takePair = (idx: number): boolean => {
    const r = rankedRecipes[idx]!;
    if (!canTakePair(r)) return false;
    if (r.a === r.b) deductOne(r.a, 2);
    else {
      deductOne(r.a, 1);
      deductOne(r.b, 1);
    }
    pairsAssigned[idx] = (pairsAssigned[idx] ?? 0) + 1;
    return true;
  };

  // Pass 1a: 共享亲本广度保底（每条优先配方至少 1 组）。
  for (let i = 0; i < rankedRecipes.length; i += 1) {
    if (isPriorityRecipe(rankedRecipes[i]!)) takePair(i);
  }

  // Pass 1b: 若提供 recipeGoals，按轮询方式推进共享亲本优先配方直至各自 goal。
  const hasGoals = Boolean(recipeGoals && recipeGoals.size > 0);
  if (hasGoals) {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < rankedRecipes.length; i += 1) {
        const r = rankedRecipes[i]!;
        if (!isPriorityRecipe(r)) continue;
        const goal = recipeGoals?.get(recipeKeyOf(r)) ?? 0;
        if (goal <= 0 || (pairsAssigned[i] ?? 0) >= goal) continue;
        if (takePair(i)) progressed = true;
      }
    }
  }

  // Pass 2: 余量全额扩量（优先未解锁/前置，再已完成）。
  for (const priorityOnly of [true, false]) {
    for (let i = 0; i < rankedRecipes.length; i += 1) {
      const r = rankedRecipes[i]!;
      if (priorityOnly && !isPriorityRecipe(r)) continue;
      while (takePair(i)) {
        // 持续分配直至该配方无可用余量。
      }
    }
  }

  // 计算每条激活配方的 (maxA, maxB) 硬预算：严禁抢占其它激活配方已分配的共享亲本；
  // 对于异色配方，仅允许从「真正未被任何配方占用」的多方余量中补充包围株（兼容 1 白百子莲 + 4 蓝百子莲）。
  const out: AllocatedRecipe[] = [];
  for (let i = 0; i < rankedRecipes.length; i += 1) {
    const pairs = pairsAssigned[i] ?? 0;
    if (pairs <= 0) continue;
    const r = rankedRecipes[i]!;
    if (r.a === r.b) {
      const uncontested = stockTotal(sim, r.a);
      const maxA = pairs * 2 + uncontested;
      // 全部未占用自交同色余量只挂给第一条同色自交配方。
      if (uncontested > 0) deductOne(r.a, uncontested);
      out.push({ recipe: r, pairs, weight: maxA, maxA, maxB: 0 });
    } else {
      let maxA = pairs;
      let maxB = pairs;
      const freeA = stockTotal(sim, r.a);
      const freeB = stockTotal(sim, r.b);
      if (freeA > 0) {
        const capA = Math.max(pairs * 6, Math.ceil(pairs * 2.5));
        const extraA = Math.min(freeA, Math.max(0, capA - pairs));
        maxA += extraA;
        deductOne(r.a, extraA);
      }
      if (freeB > 0) {
        const capB = Math.max(pairs * 6, Math.ceil(pairs * 2.5));
        const extraB = Math.min(freeB, Math.max(0, capB - pairs));
        maxB += extraB;
        deductOne(r.b, extraB);
      }
      out.push({ recipe: r, pairs, weight: maxA + maxB, maxA, maxB });
    }
  }
  return out;
}

/**
 * 模拟 inspection.ts 的 currentGroups() 保守互斥匹配：
 * 按 rankedRecipes 优先级顺序贪心匹配成熟亲本对与田内空生花位（每株亲本与生花位最多用一次），
 * 返回去重未解锁后代数与互斥总组数。
 */
function countDisjointUnlocked(
  grid: SubGrid,
  cells: (Plant | null)[],
  rankedRecipes: readonly Recipe[],
  album: ReadonlySet<string>,
): { unlocked: number; groups: number } {
  const { w, h, blocked } = grid;
  const total = w * h;
  const usedParent = new Uint8Array(total);
  const usedSpace = new Uint8Array(total);
  const unlockedSet = new Set<string>();
  let groups = 0;

  const findSharedEmpty = (ra: number, ca: number, rb: number, cb: number): number => {
    const r0 = Math.max(0, Math.min(ra, rb) - 1);
    const r1 = Math.min(h - 1, Math.max(ra, rb) + 1);
    const c0 = Math.max(0, Math.min(ca, cb) - 1);
    const c1 = Math.min(w - 1, Math.max(ca, cb) + 1);
    for (let r = r0; r <= r1; r += 1) {
      for (let c = c0; c <= c1; c += 1) {
        const s = r * w + c;
        if (usedSpace[s] || blocked[s] || cells[s] !== null) continue;
        if (Math.max(Math.abs(r - ra), Math.abs(c - ca)) <= 1 && Math.max(Math.abs(r - rb), Math.abs(c - cb)) <= 1) {
          return s;
        }
      }
    }
    return -1;
  };

  for (const r of rankedRecipes) {
    const self = r.a === r.b;
    for (let idxA = 0; idxA < total; idxA += 1) {
      if (usedParent[idxA]) continue;
      const pa = cells[idxA];
      if (!pa || pa.stage !== 'plant' || pa.id !== r.a) continue;
      const ra = Math.floor(idxA / w);
      const ca = idxA % w;
      for (const [dc, dr] of ALL_DIRS) {
        const nc = ca + dc;
        const nr = ra + dr;
        if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
        const idxB = nr * w + nc;
        if (idxB === idxA || usedParent[idxB]) continue;
        if (self && idxB < idxA) continue;
        const pb = cells[idxB];
        if (!pb || pb.stage !== 'plant' || pb.id !== r.b) continue;
        const sp = findSharedEmpty(ra, ca, nr, nc);
        if (sp < 0) continue;
        usedParent[idxA] = 1;
        usedParent[idxB] = 1;
        usedSpace[sp] = 1;
        groups += 1;
        if (!album.has(r.child)) unlockedSet.add(r.child);
        break;
      }
    }
  }
  return { unlocked: unlockedSet.size, groups };
}

/** 为单一子网格求解二维阵型（channels / checker / dense），多配方时自动切分连续子块。 */
function solve2DCells(
  grid: SubGrid,
  formation: 'channels' | 'checker' | 'dense',
  stockInput: SpeciesStock,
  rankedRecipes: readonly Recipe[],
  album: ReadonlySet<string>,
  prereqs: ReadonlySet<string>,
  recipeGoals?: ReadonlyMap<string, number>,
): { cells: (Plant | null)[]; score: FormationScore; remaining: SpeciesStock } {
  const { w, h, blocked, openGrass } = grid;
  const active = allocateRecipeStocks(rankedRecipes, stockInput, album, prereqs, recipeGoals);
  if (active.length === 0) {
    return {
      cells: new Array<Plant | null>(w * h).fill(null),
      score: zeroFormationScore(),
      remaining: cloneStockMap(stockInput),
    };
  }

  // 辅助：按矩形子块写入单配方结果，返回剩余库存。
  const runSubBlock = (
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    item: AllocatedRecipe,
    stock: SpeciesStock,
    target: (Plant | null)[],
    isOpenTop: boolean,
    isOpenBottom: boolean,
    isOpenLeft: boolean,
    isOpenRight: boolean,
  ): void => {
    void isOpenTop;
    void isOpenBottom;
    void isOpenLeft;
    void isOpenRight;
    if (sw <= 0 || sh <= 0) return;
    const recipe = item.recipe;
    const subBlocked = new Array<boolean>(sw * sh).fill(false);
    for (let r = 0; r < sh; r += 1) {
      for (let c = 0; c < sw; c += 1) {
        subBlocked[r * sw + c] = blocked[(sy + r) * w + (sx + c)] ?? false;
      }
    }
    const subOpen = openGrass && sx === 0 && sy === 0 && sw === w && sh === h;
    const sub: SubGrid = {
      x: grid.x + sx,
      y: grid.y + sy,
      w: sw,
      h: sh,
      blocked: subBlocked,
      openGrass: subOpen,
      fieldOffsetX: (grid.fieldOffsetX ?? 0) + sx,
      fieldOffsetY: (grid.fieldOffsetY ?? 0) + sy,
      fieldH: grid.fieldH ?? h,
    };
    const maxA = Math.min(stockTotal(stock, recipe.a), item.maxA);
    const maxB = recipe.a === recipe.b ? 0 : Math.min(stockTotal(stock, recipe.b), item.maxB);
    const encoded = solveSingleRecipeGrid(sub, formation, recipe, maxA, maxB, rankedRecipes);
    const subTarget = new Array<Plant | null>(sw * sh).fill(null);
    instantiatePairGrid(sub, encoded, recipe, stock, subTarget);
    for (let r = 0; r < sh; r += 1) {
      for (let c = 0; c < sw; c += 1) {
        const pl = subTarget[r * sw + c];
        if (pl) target[(sy + r) * w + (sx + c)] = pl;
      }
    }
  };

  // 单配方：直接整块求解。
  if (active.length === 1) {
    const stock = cloneStockMap(stockInput);
    const cells = new Array<Plant | null>(w * h).fill(null);
    runSubBlock(0, 0, w, h, active[0]!, stock, cells, openGrass, openGrass, openGrass, openGrass);
    return {
      cells,
      score: evaluateSubGridLayout(grid, cells, rankedRecipes, album, undefined, prereqs),
      remaining: stock,
    };
  }

  // 多配方：尝试「水平条带切分」与「垂直条带切分」，各配方间留 1 行/列空隙隔离，取最高分。
  let bestCells: (Plant | null)[] | null = null;
  let bestScore: FormationScore | null = null;
  let bestRem: SpeciesStock = cloneStockMap(stockInput);

  const tryAxis = (axis: 'h' | 'v', gap: number): void => {
    const totalLen = axis === 'h' ? h : w;
    const usable = totalLen - gap * (active.length - 1);
    if (usable < active.length) return;
    // 为高优配方保底 2 行/列（channels 至少 2 行），再按需求权重分配。
    const minBand = formation === 'dense' || formation === 'channels' ? 2 : 2;
    const count = active.length;
    const bands = new Array<number>(count).fill(Math.min(minBand, Math.floor(usable / count)));
    let left = usable - bands.reduce((s, v) => s + v, 0);
    // 计算每个配方最多能吃下多少长度（避免 2 株花霸占 10 行）。
    const crossLen = Math.max(1, axis === 'h' ? w : h);
    const maxNeedLen = active.map((item) => {
      const density = formation === 'dense' ? 0.72 : formation === 'channels' ? 0.65 : 0.48;
      return Math.max(minBand, Math.ceil(item.weight / Math.max(1, crossLen * density)));
    });
    // 第一轮按优先级给未满足需求的配方补齐。
    for (let i = 0; i < count && left > 0; i += 1) {
      const want = Math.max(0, maxNeedLen[i]! - bands[i]!);
      const add = Math.min(want, left);
      bands[i] = bands[i]! + add;
      left -= add;
    }
    // 若还有富余，按权重继续分给各配方。
    if (left > 0) {
      const totalW = active.reduce((s, it) => s + Math.max(1, it.weight), 0);
      for (let i = 0; i < count && left > 0; i += 1) {
        const share = Math.min(left, Math.round((left * active[i]!.weight) / totalW));
        bands[i] = bands[i]! + share;
        left -= share;
      }
      if (left > 0) bands[0] = bands[0]! + left;
    }

    const stock = cloneStockMap(stockInput);
    const cells = new Array<Plant | null>(w * h).fill(null);
    let offset = 0;
    for (let i = 0; i < count; i += 1) {
      const len = bands[i]!;
      if (axis === 'h') {
        runSubBlock(0, offset, w, len, active[i]!, stock, cells, false, false, false, false);
      } else {
        runSubBlock(offset, 0, len, h, active[i]!, stock, cells, false, false, false, false);
      }
      offset += len + gap;
    }
    const score = evaluateSubGridLayout(grid, cells, rankedRecipes, album, undefined, prereqs);
    if (!bestScore || compareFormationScore(score, bestScore) > 0) {
      bestScore = score;
      bestCells = cells;
      bestRem = stock;
    }
  };

  // 4 行条带流式装箱（shelf packing）：同条带内从左到右并排多个配方，小配方只占所需窄列，彻底消除大面积空行。
  const tryShelfPacking = (shelfH: number): void => {
    if (h < shelfH || w < 8) return;
    const density = formation === 'dense' ? 0.72 : formation === 'channels' ? 0.65 : 0.48;
    const stock = cloneStockMap(stockInput);
    const cells = new Array<Plant | null>(w * h).fill(null);
    let sy = 0;
    let sx = 0;
    for (let i = 0; i < active.length; i += 1) {
      const item = active[i]!;
      const effMax = (() => {
        const na = Math.min(stockTotal(stock, item.recipe.a), item.maxA);
        if (item.recipe.a === item.recipe.b) return na;
        const nb = Math.min(stockTotal(stock, item.recipe.b), item.maxB);
        if (na <= 0 || nb <= 0) return 0;
        const sc = Math.min(na, nb);
        const ab = Math.max(na, nb);
        return sc + Math.min(ab, Math.max(sc * 6, Math.ceil(sc * 2.5)));
      })();
      if (effMax < 2) continue;
      let wantW = Math.max(2, Math.ceil(effMax / Math.max(1, shelfH * density)));
      if (formation === 'dense' && effMax >= 8) wantW = Math.max(4, Math.ceil(wantW / 4) * 4);
      if (formation === 'checker') {
        wantW = Math.max(2, Math.ceil(effMax / Math.max(1, shelfH * 0.5)));
      }
      // 同一条带放不下则换行（channels 对齐 3 的倍数，checker 保持奇偶不变）。
      if (sx > 0 && sx + wantW > w) {
        sy += shelfH + 1;
        if (formation === 'channels' && ((grid.fieldOffsetY ?? 0) + sy) % 3 !== 0) {
          sy += 3 - (((grid.fieldOffsetY ?? 0) + sy) % 3);
        }
        sx = 0;
      }
      if (sy + 1 >= h) break;
      const curH = Math.min(shelfH, h - sy);
      const curW = Math.min(wantW, w - sx);
      if (curW < 2 || curH < 2) continue;
      runSubBlock(sx, sy, curW, curH, item, stock, cells, false, false, false, false);
      // 下一配方留 1 列空隙。
      sx += curW + 1;
      if (sx + 2 > w) {
        sy += shelfH + 1;
        if (formation === 'channels' && ((grid.fieldOffsetY ?? 0) + sy) % 3 !== 0) {
          sy += 3 - (((grid.fieldOffsetY ?? 0) + sy) % 3);
        }
        sx = 0;
      }
    }
    const score = evaluateSubGridLayout(grid, cells, rankedRecipes, album, undefined, prereqs);
    if (!bestScore || compareFormationScore(score, bestScore) > 0) {
      bestScore = score;
      bestCells = cells;
      bestRem = stock;
    }
  };

  if (h >= 4 && w >= 8) {
    if (formation === 'dense') {
      tryShelfPacking(4);
      if (h >= 6) tryShelfPacking(3);
    } else if (formation === 'channels') {
      tryShelfPacking(2);
    } else if (formation === 'checker') {
      tryShelfPacking(4);
      if (h >= 6) tryShelfPacking(6);
    }
  }

  tryAxis('h', 1);
  tryAxis('v', 1);
  // 紧促地块再试一次无额外缝隙（阵型自身边缘留空时）。
  if (h <= 4 || w <= 4) {
    tryAxis('h', 0);
    tryAxis('v', 0);
  }
  // 共享亲本无冲突联合混排候选（仅限高优未解锁/前置配方，绝不混入已毕业低优配方抢锁）。
  const trySharedHubMix = (): void => {
    const highPriority = active.filter(
      (item) => !album.has(item.recipe.child) || prereqs.has(item.recipe.child),
    );
    if (highPriority.length < 2) return;
    const pairMap = buildPairMap(rankedRecipes);
    const hubIds = new Set<string>();
    for (const item of highPriority) {
      if (item.recipe.a === item.recipe.b) continue;
      hubIds.add(item.recipe.a);
      hubIds.add(item.recipe.b);
    }
    const isConflictFree = (ids: readonly string[], targets: ReadonlySet<string>): boolean => {
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i; j < ids.length; j += 1) {
          const produced = pairMap.get(`${ids[i]}\u0000${ids[j]}`);
          if (!produced) continue;
          for (const ch of produced) {
            if (!targets.has(ch)) return false;
          }
        }
      }
      return true;
    };

    for (const hubId of hubIds) {
      const hubItems = highPriority.filter(
        (it) => it.recipe.a !== it.recipe.b && (it.recipe.a === hubId || it.recipe.b === hubId),
      );
      if (hubItems.length < 2) continue;

      const chosen: Array<{ item: AllocatedRecipe; sat: string }> = [];
      const satSet = new Set<string>();
      const targetChildren = new Set<string>();
      for (const item of hubItems) {
        const sat = item.recipe.a === hubId ? item.recipe.b : item.recipe.a;
        if (satSet.has(sat)) continue;
        const nextIds = [hubId, ...satSet, sat];
        const nextTargets = new Set<string>([...targetChildren, item.recipe.child]);
        if (!isConflictFree(nextIds, nextTargets)) continue;
        chosen.push({ item, sat });
        satSet.add(sat);
        targetChildren.add(item.recipe.child);
      }
      if (chosen.length < 2) continue;

      // 若仍有非联合的高优/活跃配方未纳入，拒绝丢弃它们（保留分块方案的完整覆盖）
      const chosenKeys = new Set(chosen.map((c) => recipeKeyOf(c.item.recipe)));
      if (highPriority.some((it) => !chosenKeys.has(recipeKeyOf(it.recipe)))) continue;

      // 确保共享枢纽至少有足够成熟株分别支撑每条联合配方（避免保守互斥 currentGroups 漏计未解锁目标）
      const hubMature = stockInput.get(hubId)?.plant ?? 0;
      const hubMax = stockTotal(stockInput, hubId);
      const satTotal = chosen.reduce((sum, entry) => sum + stockTotal(stockInput, entry.sat), 0);
      if (hubMax < chosen.length || hubMature < chosen.length || satTotal < 2) continue;

      const virtualRecipe: Recipe = {
        a: hubId,
        b: '__SHARED_SAT__',
        child: '__SHARED_TARGET__',
        enabled: true,
        status: 'custom',
        source: '',
        probability: null,
        note: '',
      };
      const encoded = solveSingleRecipeGrid(grid, formation, virtualRecipe, hubMax, satTotal, [virtualRecipe]);
      const stock = cloneStockMap(stockInput);
      const cells = new Array<Plant | null>(w * h).fill(null);

      // 先按列优先排序共享枢纽格，并切成 chosen.length 个连续区段（确保每条配方至少拥有 1 格成熟 hub 位）
      const hubCells: number[] = [];
      const satCells: number[] = [];
      for (let i = 0; i < w * h; i += 1) {
        if (encoded[i] === 1) hubCells.push(i);
        else if (encoded[i] === 2) satCells.push(i);
      }
      if (hubCells.length < chosen.length) continue;
      hubCells.sort((a, b) => ((a % w) * h + Math.floor(a / w)) - ((b % w) * h + Math.floor(b / w)));

      const segSizes = new Array<number>(chosen.length).fill(1);
      let remHub = hubCells.length - chosen.length;
      if (remHub > 0) {
        const totalPairs = chosen.reduce((sum, entry) => sum + Math.max(1, entry.item.pairs), 0);
        for (let s = 0; s < chosen.length && remHub > 0; s += 1) {
          const share = Math.min(remHub, Math.floor((remHub * Math.max(1, chosen[s]!.item.pairs)) / totalPairs));
          segSizes[s] = segSizes[s]! + share;
          remHub -= share;
        }
        let sIdx = 0;
        while (remHub > 0) {
          segSizes[sIdx] = segSizes[sIdx]! + 1;
          remHub -= 1;
          sIdx = (sIdx + 1) % chosen.length;
        }
      }

      const hubOwner = new Map<number, number>();
      const segHubCells: number[][] = [];
      let hOff = 0;
      for (let s = 0; s < chosen.length; s += 1) {
        const len = segSizes[s]!;
        const slice = hubCells.slice(hOff, hOff + len);
        segHubCells.push(slice);
        for (const idx of slice) hubOwner.set(idx, s);
        hOff += len;
      }

      // Pass 1：先给每个区段的首个 hub 格分配成熟株；Pass 2：再铺满其余 hub 格（成熟优先，其次花苞）
      for (let s = 0; s < chosen.length; s += 1) {
        const anchor = segHubCells[s]![0]!;
        const st = takeStage(stock, hubId, true);
        if (!st) break;
        cells[anchor] = { id: hubId, stage: st };
      }
      for (const idx of hubCells) {
        if (cells[idx]) continue;
        const st = takeStage(stock, hubId, true);
        if (!st) break;
        cells[idx] = { id: hubId, stage: st };
      }

      // 统计每个卫星位邻接各区段 hub 格的数量（总邻接与成熟邻接）
      const satInfo = satCells.map((idx) => {
        const r = Math.floor(idx / w);
        const c = idx % w;
        const adjBySeg = new Array<number>(chosen.length).fill(0);
        const matureAdjBySeg = new Array<number>(chosen.length).fill(0);
        let totalHubAdj = 0;
        for (const [dc, dr] of ALL_DIRS) {
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
          const nIdx = nr * w + nc;
          const pl = cells[nIdx];
          if (!pl || pl.id !== hubId) continue;
          const owner = hubOwner.get(nIdx);
          if (owner === undefined) continue;
          adjBySeg[owner] = adjBySeg[owner]! + 1;
          if (pl.stage === 'plant') matureAdjBySeg[owner] = matureAdjBySeg[owner]! + 1;
          totalHubAdj += 1;
        }
        let touchedSegs = 0;
        for (let s = 0; s < chosen.length; s += 1) {
          if (adjBySeg[s]! > 0) touchedSegs += 1;
        }
        return { idx, adjBySeg, matureAdjBySeg, totalHubAdj, touchedSegs };
      });

      const usedSat = new Set<number>();
      // Pass 1：每个区段优先抢占仅邻接本区段成熟 hub 的卫星格，保证保守互斥 currentGroups 独立成组
      for (let s = 0; s < chosen.length; s += 1) {
        const satId = chosen[s]!.sat;
        if (stockTotal(stock, satId) <= 0) continue;
        const candidates = satInfo
          .filter((info) => !usedSat.has(info.idx) && info.matureAdjBySeg[s]! > 0)
          .sort(
            (a, b) =>
              (a.touchedSegs === 1 ? 0 : 1) - (b.touchedSegs === 1 ? 0 : 1) ||
              b.matureAdjBySeg[s]! - a.matureAdjBySeg[s]! ||
              b.adjBySeg[s]! - a.adjBySeg[s]! ||
              a.idx - b.idx,
          );
        const pick = candidates[0];
        if (!pick) continue;
        const st = takeStage(stock, satId, true);
        if (!st) continue;
        cells[pick.idx] = { id: satId, stage: st };
        usedSat.add(pick.idx);
      }

      // Pass 2：剩余卫星位按主归属区段铺开（交界位优先享受共享枢纽零副产物额外触发）
      const remainingSat = satInfo
        .filter((info) => !usedSat.has(info.idx) && info.totalHubAdj > 0)
        .sort((a, b) => b.totalHubAdj - a.totalHubAdj || a.idx - b.idx);
      for (const info of remainingSat) {
        const segOrder = chosen
          .map((_, s) => s)
          .filter((s) => stockTotal(stock, chosen[s]!.sat) > 0)
          .sort(
            (a, b) =>
              info.adjBySeg[b]! - info.adjBySeg[a]! ||
              info.matureAdjBySeg[b]! - info.matureAdjBySeg[a]! ||
              a - b,
          );
        const pickSeg = segOrder[0];
        if (pickSeg === undefined) break;
        const satId = chosen[pickSeg]!.sat;
        const st = takeStage(stock, satId, true);
        if (!st) continue;
        cells[info.idx] = { id: satId, stage: st };
        usedSat.add(info.idx);
      }

      const score = evaluateSubGridLayout(grid, cells, rankedRecipes, album, undefined, prereqs);
      if (score.byproductPairs !== 0) continue;
      if (bestCells && bestScore) {
        const candDisjoint = countDisjointUnlocked(grid, cells, rankedRecipes, album);
        const bestDisjoint = countDisjointUnlocked(grid, bestCells, rankedRecipes, album);
        if (candDisjoint.unlocked < bestDisjoint.unlocked) continue;
        if (candDisjoint.unlocked === bestDisjoint.unlocked && candDisjoint.groups < bestDisjoint.groups) continue;
        if (candDisjoint.unlocked > bestDisjoint.unlocked || compareFormationScore(score, bestScore) > 0) {
          bestScore = score;
          bestCells = cells;
          bestRem = stock;
        }
      } else {
        bestScore = score;
        bestCells = cells;
        bestRem = stock;
      }
    }
  };

  trySharedHubMix();

  // 单一高优配方占满全块（极端田小花多时保底最优）。
  {
    const stock = cloneStockMap(stockInput);
    const cells = new Array<Plant | null>(w * h).fill(null);
    runSubBlock(0, 0, w, h, active[0]!, stock, cells, openGrass, openGrass, openGrass, openGrass);
    const score = evaluateSubGridLayout(grid, cells, rankedRecipes, album, undefined, prereqs);
    if (!bestScore || compareFormationScore(score, bestScore) > 0) {
      bestScore = score;
      bestCells = cells;
      bestRem = stock;
    }
  }

  return {
    cells: bestCells ?? new Array<Plant | null>(w * h).fill(null),
    score: bestScore ?? zeroFormationScore(),
    remaining: bestRem,
  };
}

/** 对已排好活跃阵型的子网格做安全落单花隔离安置（绝不侵入活跃出苗空位）。 */
export function placeIsolatedInSubGrid(
  grid: SubGrid,
  cells: (Plant | null)[],
  formation: Formation,
  stock: SpeciesStock,
  recipes: readonly Recipe[],
): string[] {
  const { w, h, blocked } = grid;
  const remaining: { id: string; stage: Stage }[] = [];
  for (const [id, amt] of stock) {
    for (let i = 0; i < amt.plant; i += 1) remaining.push({ id, stage: 'plant' });
    for (let i = 0; i < amt.bud; i += 1) remaining.push({ id, stage: 'bud' });
  }
  if (remaining.length === 0) return [];

  // 标记所有已被占用或紧邻任意活跃亲本的格子（禁放区，保护出苗位）。
  const forbidden = new Uint8Array(w * h);
  for (let r = 0; r < h; r += 1) {
    for (let c = 0; c < w; c += 1) {
      if (!cells[r * w + c]) continue;
      for (let dr = -1; dr <= 1; dr += 1) {
        for (let dc = -1; dc <= 1; dc += 1) {
          const nr = r + dr;
          const nc = c + dc;
          if (nr >= 0 && nr < h && nc >= 0 && nc < w) forbidden[nr * w + nc] = 1;
        }
      }
    }
  }
  const allowed = recipeMask(grid, formation);
  const isolated: string[] = [];
  const pairMap = buildPairMap(recipes);

  // 仅从末尾行向上寻找安全隔离格（不打乱前面已排好的整齐阵型）。
  const candidates: number[] = [];
  for (let r = h - 1; r >= 0; r -= 1) {
    for (let c = 0; c < w; c += 1) {
      const idx = r * w + c;
      if (!blocked[idx] && allowed[idx] && !cells[idx] && !forbidden[idx]) {
        candidates.push(idx);
      }
    }
  }
  let cIdx = 0;
  for (const tok of remaining) {
    while (cIdx < candidates.length) {
      const idx = candidates[cIdx]!;
      cIdx += 1;
      const r = Math.floor(idx / w);
      const c = idx % w;
      // 确保不会和已放的落单花形成意外配方邻接。
      let clashes = false;
      for (const [dc, dr] of ALL_DIRS) {
        const nc = c + dc;
        const nr = r + dr;
        if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
        const other = cells[nr * w + nc];
        if (!other) continue;
        if ((pairMap.get(`${tok.id}\u0000${other.id}`)?.length ?? 0) > 0) {
          clashes = true;
          break;
        }
      }
      if (clashes) continue;
      cells[idx] = { id: tok.id, stage: tok.stage };
      const amt = stock.get(tok.id);
      if (amt) {
        if (tok.stage === 'plant') amt.plant = Math.max(0, amt.plant - 1);
        else amt.bud = Math.max(0, amt.bud - 1);
      }
      isolated.push(coordKey(grid.x + c, grid.y + r));
      break;
    }
  }
  return isolated;
}

/**
 * 在单个子网格上为单一花系按指定阵型（optimal/rows/channels/checker/dense）求解最佳布局。
 * - 不修改任何入参；
 * - 若 formation === 'optimal'，会在 dense / channels / checker / rows 四种阵型间择优。
 */
export function solveSpeciesFormation(
  grid: SubGrid,
  formation: Formation,
  stockInput: SpeciesStock,
  speciesRecipes: readonly Recipe[],
  album: ReadonlySet<string>,
  options?: { placeUnpaired?: boolean; recipeGoals?: ReadonlyMap<string, number> },
): FormationSolveResult & { remaining: SpeciesStock } {
  const prereqs = buildPrereqTargets(speciesRecipes, album);
  const ranked = rankSpeciesRecipes(speciesRecipes, album, prereqs, options?.recipeGoals);

  const runOne = (
    fm: 'rows' | 'channels' | 'checker' | 'dense',
  ): { formation: 'rows' | 'channels' | 'checker' | 'dense'; cells: (Plant | null)[]; score: FormationScore; remaining: SpeciesStock } => {
    if (fm === 'rows') {
      const res = solveRowsCells(grid, stockInput, ranked, album, prereqs, options?.recipeGoals);
      return { formation: 'rows', ...res };
    }
    const res = solve2DCells(grid, fm, stockInput, ranked, album, prereqs, options?.recipeGoals);
    return { formation: fm, ...res };
  };

  const candidates: Array<ReturnType<typeof runOne>> =
    formation === 'optimal'
      ? [runOne('dense'), runOne('channels'), runOne('checker'), runOne('rows')]
      : [runOne(formation)];

  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    const cur = candidates[i]!;
    if (compareFormationScore(cur.score, best.score) > 0) best = cur;
  }

  const finalCells = [...best.cells];
  const finalRem = cloneStockMap(best.remaining);
  const isolatedCoords = options?.placeUnpaired
    ? placeIsolatedInSubGrid(grid, finalCells, best.formation, finalRem, ranked)
    : [];

  return {
    formation: formation === 'optimal' ? best.formation : formation,
    layout: cellsToLayout(grid, finalCells),
    score: best.score,
    isolatedCoords,
    remaining: finalRem,
  };
}
