import { flowers, isTerminalFlower, quality, speciesCategory } from './data';
import {
  allocateRecipeStocks,
  buildPrereqTargets,
  compareFormationScore,
  evaluateSubGridLayout,
  placeIsolatedInSubGrid,
  rankSpeciesRecipes,
  solveSpeciesFormation,
  zeroFormationScore,
  type FormationScore,
  type SpeciesAmounts,
  type SpeciesStock,
  type SubGrid,
} from './formations';
import type {
  ExcludedFlower,
  Field,
  Formation,
  Garden,
  Layout,
  PlanSummary,
  Plant,
  Policy,
  Recipe,
  Stage,
  Stock,
} from './model';
import { buildTasks, recipeKey } from './tasks';
import { effectiveFormation } from './zones';

export type ZoneBed = {
  id: string;
  x: number;
  y: number;
  mix: boolean;
  rows: string[][];
  allowed: string[];
};

export type MultiFieldResult = {
  formation: Formation;
  layout: Layout;
  excluded: ExcludedFlower[];
  isolatedCoords: string[];
  summary: PlanSummary;
  score: FormationScore;
};

const SPECIES_BY_ID = new Map<string, string>(flowers.map((f) => [f.id, f.species] as const));

function speciesOf(id: string): string {
  return SPECIES_BY_ID.get(id) ?? '';
}

/** 花系大类（兼容旧导入）：0 星球常驻，1 星屿，2 限定。 */
export function speciesGroup(species: string): number {
  const cat = speciesCategory(species);
  if (cat === 'limited') return 2;
  if (cat === 'islet') return 1;
  return 0;
}

function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function coordKey(x: number, y: number): string {
  return `${x},${y}`;
}

function cloneSpeciesStock(src: SpeciesStock): SpeciesStock {
  const out: SpeciesStock = new Map();
  for (const [id, amt] of src) {
    out.set(id, { plant: amt.plant, bud: amt.bud });
  }
  return out;
}

function totalStockAmount(stock: SpeciesStock): number {
  let sum = 0;
  for (const amt of stock.values()) sum += amt.plant + amt.bud;
  return sum;
}

function formationDensity(formation: Formation, h: number): number {
  if (formation === 'rows') {
    const plantRows = Math.ceil(h / 2);
    return h > 0 ? plantRows / h : 0.5;
  }
  if (formation === 'checker') return 0.5;
  if (formation === 'channels') {
    if (h <= 2) return 0.5;
    let plantRows = 0;
    for (let r = 0; r < h; r += 1) {
      if (r % 3 !== 2) plantRows += 1;
    }
    return plantRows / h;
  }
  return 0.72;
}

export type FieldSpec = {
  field: Field;
  policy: Policy;
  code: string;
  formation: Formation;
  openGrass: boolean;
  /** 可用矩形（已排除障碍、锁、gap 和典型非动态隔离列）。 */
  blocked: boolean[];
  freeCells: number;
  /** 在该阵型下可用于种植的槽位数。 */
  plantSlots: number;
  /** 该田若锁定/显式允许，则只允许这些品种；null 表示不限。 */
  allowedSpecies: Set<string> | null;
  allowedIds: Set<string> | null;
};

type SpeciesMeta = {
  species: string;
  category: 'limited' | 'islet' | 'planet';
  stock: SpeciesStock;
  total: number;
  /** 可参与有效配方的株数估计（不含无法配对的落单花）。 */
  activeDemand: number;
  /** balanced 模式下 goal > 0 配方所需的株数估计。 */
  goalDemand: number;
  /** 当前是否存在未满足 goal > 0 的可配对配方需求。 */
  hasGoalNeed: boolean;
  recipes: Recipe[];
  hasUnlockedTerminal: boolean;
  hasUnlockedAny: boolean;
  maxTerminalQuality: number; // 2=gold, 1=purple, 0=none
  /** 仅含该花系高阶未解锁/终点配方的精简需求估计。 */
  coreDemand: number;
  /** 完整总株数估计（含落单）。 */
  fullDemand: number;
  /** 该花系是否有足够亲本直接开出至少 1 组（含花苞）最高目标。 */
  canTriggerTerminal: boolean;
  /** 若可以触发未解锁终点，其数量。 */
  canTriggerUnlockedTerminal: boolean;
};

function estimateSpeciesDemand(
  species: string,
  stock: SpeciesStock,
  recipes: readonly Recipe[],
  album: ReadonlySet<string>,
  recipeGoals?: ReadonlyMap<string, number>,
): SpeciesMeta {
  const category = speciesCategory(species);
  const prereqs = buildPrereqTargets(recipes, album);
  const ranked = rankSpeciesRecipes(recipes, album, prereqs, recipeGoals);

  let maxTerminalQuality = 0;
  let hasUnlockedTerminal = false;
  let hasUnlockedAny = false;
  for (const r of ranked) {
    if (!album.has(r.child)) hasUnlockedAny = true;
    if (isTerminalFlower(r.child)) {
      const q = quality(r.child) === 'gold' ? 2 : 1;
      if (q > maxTerminalQuality) maxTerminalQuality = q;
      if (!album.has(r.child)) hasUnlockedTerminal = true;
    }
  }

  let canTriggerTerminal = false;
  let canTriggerUnlockedTerminal = false;
  for (const r of ranked) {
    if (!isTerminalFlower(r.child)) continue;
    const ok =
      r.a === r.b
        ? (stock.get(r.a)?.plant ?? 0) + (stock.get(r.a)?.bud ?? 0) >= 2
        : (stock.get(r.a)?.plant ?? 0) + (stock.get(r.a)?.bud ?? 0) >= 1 &&
          (stock.get(r.b)?.plant ?? 0) + (stock.get(r.b)?.bud ?? 0) >= 1;
    if (ok) {
      canTriggerTerminal = true;
      if (!album.has(r.child)) canTriggerUnlockedTerminal = true;
    }
  }

  // 使用与实际排阵一致的两阶段配额估算可参与活跃配方的株数（准确计入共享亲本）。
  const allocated = allocateRecipeStocks(ranked, stock, album, prereqs, recipeGoals);
  let activeDemand = 0;
  let coreDemand = 0;
  let goalDemand = 0;
  for (const item of allocated) {
    const r = item.recipe;
    const isCore = isTerminalFlower(r.child) || prereqs.has(r.child) || !album.has(r.child);
    const goal = recipeGoals?.get(recipeKey(r.a, r.b, r.child)) ?? 0;
    activeDemand += item.weight;
    if (isCore) coreDemand += Math.min(item.weight, 6);
    if (goal > 0) goalDemand += Math.min(item.weight, goal * 2);
  }
  const total = totalStockAmount(stock);
  return {
    species,
    category,
    stock,
    total,
    activeDemand,
    goalDemand,
    hasGoalNeed: goalDemand > 0,
    recipes: ranked,
    hasUnlockedTerminal,
    hasUnlockedAny,
    maxTerminalQuality,
    coreDemand: Math.max(coreDemand, Math.min(activeDemand, 2)),
    fullDemand: total,
    canTriggerTerminal,
    canTriggerUnlockedTerminal,
  };
}

/** 广度优先优先级：未解锁终点 > 未解锁其他 > 可触发终点（金>紫）> 大类（限定>星屿>星球）> 规模。 */
function compareSpeciesPriority(a: SpeciesMeta, b: SpeciesMeta): number {
  if (a.canTriggerUnlockedTerminal !== b.canTriggerUnlockedTerminal) {
    return a.canTriggerUnlockedTerminal ? -1 : 1;
  }
  if (a.hasUnlockedTerminal !== b.hasUnlockedTerminal) {
    return a.hasUnlockedTerminal ? -1 : 1;
  }
  if (a.hasUnlockedAny !== b.hasUnlockedAny) {
    return a.hasUnlockedAny ? -1 : 1;
  }
  if (a.canTriggerTerminal !== b.canTriggerTerminal) {
    return a.canTriggerTerminal ? -1 : 1;
  }
  if (a.maxTerminalQuality !== b.maxTerminalQuality) {
    return b.maxTerminalQuality - a.maxTerminalQuality;
  }
  const catOrder = (c: SpeciesMeta['category']): number => (c === 'limited' ? 0 : c === 'islet' ? 1 : 2);
  const dc = catOrder(a.category) - catOrder(b.category);
  if (dc !== 0) return dc;
  return b.activeDemand - a.activeDemand || b.total - a.total || a.species.localeCompare(b.species);
}

type RectAlloc = {
  spec: FieldSpec;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  species: string;
};

/** 计算某子矩形在给定阵型下的可用种植槽位数。 */
function countSubGridSlots(spec: FieldSpec, sx: number, sy: number, sw: number, sh: number, formation: Formation): number {
  const { w, h } = spec.field;
  let slots = 0;
  for (let r = 0; r < sh; r += 1) {
    const fy = sy + r;
    if (fy < 0 || fy >= h) continue;
    for (let c = 0; c < sw; c += 1) {
      const fx = sx + c;
      if (fx < 0 || fx >= w) continue;
      if (spec.blocked[fy * w + fx]) continue;
      if (formation === 'rows' && r % 2 !== 0) continue;
      if (formation === 'checker' && (r + c) % 2 !== 0) continue;
      if (formation === 'channels') {
        if (sh <= 2) {
          if (!spec.openGrass && r % 2 !== 0) continue;
        } else if (r % 3 === 2) continue;
      }
      slots += 1;
    }
  }
  return slots;
}

/** 估计一个花系在给定宽度 w 和阵型下装下 need 株所需的最少高度（行）。 */
function neededHeightFor(w: number, need: number, formation: Formation, useCoreOnly: boolean): number {
  if (need <= 0 || w <= 0) return 0;
  const effNeed = useCoreOnly ? Math.max(2, need) : need;
  const density = formation === 'dense' ? 0.72 : formation === 'channels' ? 0.62 : 0.48;
  const rawRows = Math.ceil(effNeed / Math.max(1, w * density));
  if (formation === 'rows') {
    // 偶数行留空，种花需要 k 行奇数行 -> 占 2*k - 1 行高。
    const plantRows = Math.max(1, Math.ceil(effNeed / Math.max(1, w)));
    return Math.max(1, plantRows * 2 - 1);
  }
  if (formation === 'channels') {
    const bands = Math.max(1, Math.ceil(effNeed / Math.max(1, w * 2)));
    return Math.max(2, bands * 3 - 1);
  }
  if (formation === 'checker') {
    return Math.max(2, Math.ceil(effNeed / Math.max(1, Math.floor(w / 2))));
  }
  return Math.max(rawRows, effNeed >= 4 ? 2 : 1);
}

/** 估计一个花系在给定高度 h 和阵型下装下 need 株所需的最少宽度（列）。 */
function neededWidthFor(h: number, need: number, formation: Formation): number {
  if (need <= 0 || h <= 0) return 0;
  const density = formationDensity(formation, h);
  const perCol = Math.max(0.5, h * density);
  return Math.max(2, Math.ceil(need / perCol));
}

function fieldAllowedSpecies(spec: FieldSpec, species: string): boolean {
  if (spec.allowedSpecies !== null && !spec.allowedSpecies.has(species)) return false;
  return true;
}

function filterStockByField(stock: SpeciesStock, spec: FieldSpec): SpeciesStock {
  if (spec.allowedIds === null) return cloneSpeciesStock(stock);
  const out: SpeciesStock = new Map();
  for (const [id, amt] of stock) {
    if (spec.allowedIds.has(id)) out.set(id, { plant: amt.plant, bud: amt.bud });
  }
  return out;
}

function makeSubGrid(spec: FieldSpec, sx: number, sy: number, sw: number, sh: number): SubGrid {
  const fw = spec.field.w;
  const blocked = new Array<boolean>(sw * sh).fill(false);
  for (let r = 0; r < sh; r += 1) {
    for (let c = 0; c < sw; c += 1) {
      blocked[r * sw + c] = spec.blocked[(sy + r) * fw + (sx + c)] ?? false;
    }
  }
  const full = sx === 0 && sy === 0 && sw === spec.field.w && sh === spec.field.h;
  return {
    x: spec.field.x + sx,
    y: spec.field.y + sy,
    w: sw,
    h: sh,
    blocked,
    openGrass: spec.openGrass && full,
    fieldOffsetX: sx,
    fieldOffsetY: sy,
    fieldH: spec.field.h,
  };
}

/** 统计某个子布局中每一株花的最终落点，扣除库存并返回剩余库存。 */
function deductPlacedFromStock(stock: SpeciesStock, layout: Layout): void {
  for (const pl of Object.values(layout)) {
    const amt = stock.get(pl.id);
    if (!amt) continue;
    if (pl.stage === 'plant') amt.plant = Math.max(0, amt.plant - 1);
    else if (pl.stage === 'bud') amt.bud = Math.max(0, amt.bud - 1);
  }
}

/** 严格保持 rows 偶数行绝对对齐（仅当 sy 为偶数时，局部 r%2===0 才是田内奇数行）。 */
function alignRowStart(sy: number, formation: Formation): number {
  if (formation === 'rows' && sy % 2 !== 0) return sy + 1;
  if (formation === 'channels' && sy % 3 !== 0) return sy + (3 - (sy % 3));
  return sy;
}

function specMatchesPreferred(spec: FieldSpec, species: string): boolean {
  if (spec.policy.preferred.length === 0) return false;
  return spec.policy.preferred.some((item) => item === species || speciesOf(item) === species);
}

/** 估算某块花田在指定阵型下实际可种植的槽位容量。 */
function estimateFieldCapacity(spec: FieldSpec, fm: Formation): number {
  if (fm === 'dense') {
    return Math.max(1, Math.floor(spec.freeCells * (spec.field.h <= 2 ? 0.76 : 0.74)));
  }
  return Math.max(1, countSubGridSlots(spec, 0, 0, spec.field.w, spec.field.h, fm));
}

/**
 * 需求匹配的 Best-Fit 单田选择：
 * 1. 优先显式/典型 preferred 匹配；
 * 2. 若有足够装下 need 的兼容田，选容量最小的那块（避免小需求霸占大田）；
 * 3. 若单田都装不下，选容量最大的那块（减少碎片并最大化触发密度）。
 */
function pickBestSingleField(
  compatSingles: FieldSpec[],
  need: number,
  specFormationFn: (spec: FieldSpec) => Formation,
  species: string,
): FieldSpec {
  const scored = compatSingles.map((spec) => ({
    spec,
    pref: specMatchesPreferred(spec, species) ? 1 : 0,
    cap: estimateFieldCapacity(spec, specFormationFn(spec)),
  }));
  const prefMatched = scored.filter((item) => item.pref === 1);
  const pool = prefMatched.length > 0 ? prefMatched : scored;
  const fits = pool.filter((item) => item.cap >= need);
  if (fits.length > 0) {
    fits.sort((a, b) => a.cap - b.cap || a.spec.field.y - b.spec.field.y || a.spec.field.x - b.spec.field.x);
    return fits[0]!.spec;
  }
  pool.sort((a, b) => b.cap - a.cap || a.spec.field.y - b.spec.field.y || a.spec.field.x - b.spec.field.x);
  return pool[0]!.spec;
}

/** 计算给定剩余库存仍可配对的活跃株数与未满足 goal 的株数。 */
function remainingDemandOf(
  sp: SpeciesMeta,
  rem: SpeciesStock,
  album: ReadonlySet<string>,
  recipeGoals?: ReadonlyMap<string, number>,
): { pairable: number; goalNeed: number } {
  const prereqs = buildPrereqTargets(sp.recipes, album);
  const allocated = allocateRecipeStocks(sp.recipes, rem, album, prereqs, recipeGoals);
  let pairable = 0;
  let goalNeed = 0;
  for (const item of allocated) {
    pairable += item.weight;
    const goal = recipeGoals?.get(recipeKey(item.recipe.a, item.recipe.b, item.recipe.child)) ?? 0;
    if (goal > 0) goalNeed += Math.min(item.weight, goal * 2);
  }
  return { pairable, goalNeed };
}

/** 根据最终全园布局重新计算留库清单（terminal / capacity / unpaired 互斥且严格守恒）。 */
export function computePlanExcluded(
  g: Garden,
  finalLayout: Layout,
  usableRecipes: readonly Recipe[],
): ExcludedFlower[] {
  const totalMap = new Map<string, SpeciesAmounts>();
  const ensure = (id: string): SpeciesAmounts => {
    let rec = totalMap.get(id);
    if (!rec) {
      rec = { plant: 0, bud: 0 };
      totalMap.set(id, rec);
    }
    return rec;
  };
  for (const [id, row] of Object.entries(g.stock)) {
    if (!row) continue;
    const p = safeCount(row.plant);
    const b = safeCount(row.bud);
    if (p === 0 && b === 0) continue;
    const rec = ensure(id);
    rec.plant += p;
    rec.bud += b;
  }
  for (const pl of Object.values(g.layout)) {
    if (pl.stage !== 'plant' && pl.stage !== 'bud') continue;
    ensure(pl.id)[pl.stage] += 1;
  }
  for (const pl of Object.values(finalLayout)) {
    if (pl.stage !== 'plant' && pl.stage !== 'bud') continue;
    const rec = totalMap.get(pl.id);
    if (!rec) continue;
    rec[pl.stage] = Math.max(0, rec[pl.stage] - 1);
  }

  const remTotal = (id: string): number => {
    const rec = totalMap.get(id);
    return rec ? rec.plant + rec.bud : 0;
  };
  const recipesById = new Map<string, Recipe[]>();
  for (const r of usableRecipes) {
    const listA = recipesById.get(r.a) ?? [];
    listA.push(r);
    recipesById.set(r.a, listA);
    if (r.b !== r.a) {
      const listB = recipesById.get(r.b) ?? [];
      listB.push(r);
      recipesById.set(r.b, listB);
    }
  }
  const stillHasPair = (id: string): boolean => {
    for (const r of recipesById.get(id) ?? []) {
      if (r.a === r.b) {
        if (remTotal(r.a) >= 2) return true;
      } else if (remTotal(r.a) >= 1 && remTotal(r.b) >= 1) {
        return true;
      }
    }
    return false;
  };

  const out: ExcludedFlower[] = [];
  for (const [id, amt] of totalMap) {
    const reason: ExcludedFlower['reason'] = isTerminalFlower(id)
      ? 'terminal'
      : stillHasPair(id)
        ? 'capacity'
        : 'unpaired';
    for (const stage of ['plant', 'bud'] as const) {
      const qty = amt[stage];
      if (qty > 0) out.push({ id, stage, qty, reason: stage === 'bud' && quality(id) === 'gold' ? 'capacity' : reason });
    }
  }

  const reasonRank: Record<ExcludedFlower['reason'], number> = {
    terminal: 0,
    capacity: 1,
    unpaired: 2,
  };
  out.sort(
    (a, b) =>
      reasonRank[a.reason] - reasonRank[b.reason] ||
      speciesOf(a.id).localeCompare(speciesOf(b.id), 'zh-Hans-CN') ||
      b.qty - a.qty ||
      a.id.localeCompare(b.id, 'zh-Hans-CN') ||
      a.stage.localeCompare(b.stage),
  );
  return out;
}

/** 统一全园评分（合并所有花田块，用真实坐标评估）。 */
function evaluateGlobalLayoutScore(
  specs: FieldSpec[],
  layout: Layout,
  allUsableRecipes: readonly Recipe[],
  album: ReadonlySet<string>,
): FormationScore {
  const totalScore = zeroFormationScore();
  const globalUnlockedTerm = new Set<string>();
  const globalUnlockedTermGold = new Set<string>();
  const globalUnlockedAll = new Set<string>();
  const globalTermAll = new Set<string>();
  const globalTermGold = new Set<string>();
  const globalPrereq = new Set<string>();
  const globalFutUnlockedTerm = new Set<string>();
  const globalFutUnlockedAll = new Set<string>();
  const globalFutTermAll = new Set<string>();
  const pairMap = new Map<string, string[]>();
  for (const r of allUsableRecipes) {
    for (const [a, b] of [[r.a, r.b], [r.b, r.a]] as const) {
      const k = `${a}\u0000${b}`;
      const list = pairMap.get(k) ?? [];
      if (!list.includes(r.child)) list.push(r.child);
      pairMap.set(k, list);
    }
  }
  const prereqsAll = buildPrereqTargets(allUsableRecipes, album);
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1],
  ];

  for (const spec of specs) {
    const { x, y, w, h } = spec.field;
    const cells = new Array<Plant | null>(w * h).fill(null);
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        const pl = layout[coordKey(x + c, y + r)];
        if (pl) cells[r * w + c] = pl;
      }
    }
    const sg: SubGrid = { x, y, w, h, blocked: spec.blocked, openGrass: spec.openGrass };
    const sc = evaluateSubGridLayout(sg, cells, allUsableRecipes, album, undefined, prereqsAll);
    totalScore.triggerPairs += sc.triggerPairs;
    totalScore.activeParents += sc.activeParents;
    totalScore.byproductPairs += sc.byproductPairs;
    totalScore.blockedCount += sc.blockedCount;
    totalScore.spawnSpaces += sc.spawnSpaces;
    totalScore.placed += sc.placed;
    totalScore.futureActiveParents += sc.futureActiveParents;
    totalScore.expectedYield += sc.expectedYield;

    const isEmptySpawn = (c: number, r: number): boolean => {
      if (c < 0 || c >= w || r < 0 || r >= h) return spec.openGrass;
      return !spec.blocked[r * w + c] && cells[r * w + c] === null;
    };
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        const pl = cells[r * w + c];
        if (!pl || (pl.stage !== 'plant' && pl.stage !== 'bud')) continue;
        let hasEmpty = false;
        for (const [dc, dr] of dirs) {
          if (isEmptySpawn(c + dc, r + dr)) {
            hasEmpty = true;
            break;
          }
        }
        if (!hasEmpty) continue;
        for (const [dc, dr] of dirs) {
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
          const other = cells[nr * w + nc];
          if (!other) continue;
          const children = pairMap.get(`${pl.id}\u0000${other.id}`);
          if (!children) continue;
          for (const ch of children) {
            const term = isTerminalFlower(ch);
            const q = quality(ch);
            if (pl.stage === 'plant' && other.stage === 'plant') {
              if (term) {
                globalTermAll.add(ch);
                if (q === 'gold') globalTermGold.add(ch);
              }
              if (!album.has(ch)) {
                globalUnlockedAll.add(ch);
                if (term) {
                  globalUnlockedTerm.add(ch);
                  if (q === 'gold') globalUnlockedTermGold.add(ch);
                }
              }
              if (prereqsAll.has(ch)) globalPrereq.add(ch);
            }
            if (term) globalFutTermAll.add(ch);
            if (!album.has(ch)) {
              globalFutUnlockedAll.add(ch);
              if (term) globalFutUnlockedTerm.add(ch);
            }
          }
        }
      }
    }
  }

  totalScore.unlockedTerminal = globalUnlockedTerm.size;
  totalScore.unlockedTerminalGold = globalUnlockedTermGold.size;
  totalScore.unlockedAll = globalUnlockedAll.size;
  totalScore.terminalAll = globalTermAll.size;
  totalScore.terminalGold = globalTermGold.size;
  totalScore.prereqCovered = globalPrereq.size;
  totalScore.futureUnlockedTerminal = globalFutUnlockedTerm.size;
  totalScore.futureUnlockedAll = globalFutUnlockedAll.size;
  totalScore.futureTerminalAll = globalFutTermAll.size;
  return totalScore;
}

/** 需求匹配与局部交换优化版初始分配（与旧 runAllocation 并列候选，确保零退化）。 */
function runAllocationMatched(
  specs: FieldSpec[],
  speciesList: SpeciesMeta[],
  formationOverride: Formation | null,
  album: ReadonlySet<string>,
  terminalExcluded: ExcludedFlower[],
  allUsableRecipes: readonly Recipe[],
  useCompactMode: boolean,
  recipeGoals?: ReadonlyMap<string, number>,
): { layout: Layout; excluded: ExcludedFlower[]; isolatedCoords: string[]; score: FormationScore; chosenFormation: Formation } {
  const prioritized = [...speciesList].sort(compareSpeciesPriority);
  const specFormation = (spec: FieldSpec): Formation => {
    if (spec.policy.template === 'rows') return 'rows';
    if (spec.policy.template === 'channels') return 'channels';
    if (spec.policy.template === 'checker') return 'checker';
    if (spec.policy.template === 'dense' || spec.policy.template === 'rare') return 'dense';
    return formationOverride ?? spec.formation;
  };

  // 若仅有 1 个花系且有 1 块田，直接交由基础路径。
  const singleSpecs = specs.filter((s) => !s.policy.mix && s.plantSlots > 0);
  const mixSpecs = specs.filter((s) => s.policy.mix && s.plantSlots > 0);
  if (prioritized.length <= 1 || singleSpecs.length <= 1 || mixSpecs.length > 0) {
    return runAllocation(
      specs,
      speciesList,
      formationOverride,
      album,
      terminalExcluded,
      allUsableRecipes,
      useCompactMode,
      recipeGoals,
    );
  }

  // 每花系持有一组单种田列表，求解并缓存。
  const assignedFields = new Map<string, FieldSpec[]>();
  for (const sp of prioritized) assignedFields.set(sp.species, []);
  const freeSingles = [...singleSpecs];

  type SpeciesEval = {
    layout: Layout;
    rem: SpeciesStock;
    score: FormationScore;
    unlockedSet: Set<string>;
    unlockedTermSet: Set<string>;
    unlockedGoldSet: Set<string>;
    prereqSet: Set<string>;
    futUnlockedSet: Set<string>;
    futUnlockedTermSet: Set<string>;
    pairableLeft: number;
    goalNeedLeft: number;
  };

  const solveSpeciesOnFields = (sp: SpeciesMeta, fields: FieldSpec[]): SpeciesEval => {
    const spRem = cloneSpeciesStock(sp.stock);
    const outLayout: Layout = {};
    const total = zeroFormationScore();
    const unlockedSet = new Set<string>();
    const unlockedTermSet = new Set<string>();
    const unlockedGoldSet = new Set<string>();
    const prereqSet = new Set<string>();
    const futUnlockedSet = new Set<string>();
    const futUnlockedTermSet = new Set<string>();
    const prereqs = buildPrereqTargets(sp.recipes, album);
    const pairMap = new Map<string, string[]>();
    for (const r of sp.recipes) {
      for (const [a, b] of [[r.a, r.b], [r.b, r.a]] as const) {
        const k = `${a}\u0000${b}`;
        const list = pairMap.get(k) ?? [];
        if (!list.includes(r.child)) list.push(r.child);
        pairMap.set(k, list);
      }
    }
    const orderedFields = [...fields].sort(
      (a, b) => estimateFieldCapacity(b, specFormation(b)) - estimateFieldCapacity(a, specFormation(a)) || a.field.y - b.field.y || a.field.x - b.field.x,
    );
    const dirs: ReadonlyArray<readonly [number, number]> = [
      [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1],
    ];
    for (const spec of orderedFields) {
      if (totalStockAmount(spRem) <= 0) break;
      const eligible = filterStockByField(spRem, spec);
      if (totalStockAmount(eligible) <= 0) continue;
      const fm = specFormation(spec);
      const sg = makeSubGrid(spec, 0, 0, spec.field.w, spec.field.h);
      const res = solveSpeciesFormation(sg, fm, eligible, sp.recipes, album, {
        placeUnpaired: false,
        recipeGoals,
      });
      if (Object.keys(res.layout).length === 0) continue;
      for (const [k, pl] of Object.entries(res.layout)) outLayout[k] = pl;
      deductPlacedFromStock(spRem, res.layout);

      const { x, y, w, h } = spec.field;
      const cells = new Array<Plant | null>(w * h).fill(null);
      for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
          const pl = res.layout[coordKey(x + c, y + r)];
          if (pl) cells[r * w + c] = pl;
        }
      }
      const sc = evaluateSubGridLayout(sg, cells, sp.recipes, album, undefined, prereqs);
      total.triggerPairs += sc.triggerPairs;
      total.activeParents += sc.activeParents;
      total.byproductPairs += sc.byproductPairs;
      total.blockedCount += sc.blockedCount;
      total.spawnSpaces += sc.spawnSpaces;
      total.placed += sc.placed;
      total.futureActiveParents += sc.futureActiveParents;
      total.expectedYield += sc.expectedYield;

      const isEmptySpawn = (c: number, r: number): boolean => {
        if (c < 0 || c >= w || r < 0 || r >= h) return spec.openGrass;
        return !spec.blocked[r * w + c] && cells[r * w + c] === null;
      };
      for (let r = 0; r < h; r += 1) {
        for (let c = 0; c < w; c += 1) {
          const pl = cells[r * w + c];
          if (!pl || (pl.stage !== 'plant' && pl.stage !== 'bud')) continue;
          let hasEmpty = false;
          for (const [dc, dr] of dirs) {
            if (isEmptySpawn(c + dc, r + dr)) { hasEmpty = true; break; }
          }
          if (!hasEmpty) continue;
          for (const [dc, dr] of dirs) {
            const nc = c + dc;
            const nr = r + dr;
            if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
            const other = cells[nr * w + nc];
            if (!other) continue;
            const children = pairMap.get(`${pl.id}\u0000${other.id}`);
            if (!children) continue;
            for (const ch of children) {
              const term = isTerminalFlower(ch);
              const q = quality(ch);
              if (pl.stage === 'plant' && other.stage === 'plant') {
                if (!album.has(ch)) {
                  unlockedSet.add(ch);
                  if (term) {
                    unlockedTermSet.add(ch);
                    if (q === 'gold') unlockedGoldSet.add(ch);
                  }
                }
                if (prereqs.has(ch)) prereqSet.add(ch);
              }
              if (!album.has(ch)) {
                futUnlockedSet.add(ch);
                if (term) futUnlockedTermSet.add(ch);
              }
            }
          }
        }
      }
    }
    const remDemand = remainingDemandOf(sp, spRem, album, recipeGoals);
    return {
      layout: outLayout,
      rem: spRem,
      score: total,
      unlockedSet,
      unlockedTermSet,
      unlockedGoldSet,
      prereqSet,
      futUnlockedSet,
      futUnlockedTermSet,
      pairableLeft: remDemand.pairable,
      goalNeedLeft: remDemand.goalNeed,
    };
  };

  // Pass 1: 每个有有效配对需求的花系先用 Best-Fit 领取 1 块主田（硬约束受限花系优先）。
  const activeSpecies = prioritized.filter((sp) => sp.activeDemand > 0);
  const homeOrder = [...activeSpecies].sort((a, b) => {
    const ca = freeSingles.filter((s) => fieldAllowedSpecies(s, a.species)).length;
    const cb = freeSingles.filter((s) => fieldAllowedSpecies(s, b.species)).length;
    const ra = ca > 0 && ca < freeSingles.length ? 0 : 1;
    const rb = cb > 0 && cb < freeSingles.length ? 0 : 1;
    if (ra !== rb) return ra - rb;
    if (a.hasGoalNeed !== b.hasGoalNeed) return a.hasGoalNeed ? -1 : 1;
    return compareSpeciesPriority(a, b);
  });

  const evalCache = new Map<string, SpeciesEval>();
  for (const sp of homeOrder) {
    const compat = freeSingles.filter((s) => fieldAllowedSpecies(s, sp.species));
    if (compat.length === 0) continue;
    const want = useCompactMode ? sp.coreDemand : sp.activeDemand;
    const pick = pickBestSingleField(compat, want, specFormation, sp.species);
    freeSingles.splice(freeSingles.indexOf(pick), 1);
    assignedFields.get(sp.species)!.push(pick);
    evalCache.set(sp.species, solveSpeciesOnFields(sp, assignedFields.get(sp.species)!));
  }

  // Pass 2a: 优先把剩余兼容空田分配给仍有 goal>0 缺口的高优花系。
  // Pass 2b: 再分配给仍有剩余可配对亲本的花系（按需求与优先级匹配 Best-Fit 田块）。
  for (const goalOnly of [true, false]) {
    let guard = 0;
    while (freeSingles.length > 0 && guard < singleSpecs.length * 2) {
      guard += 1;
      const candidates = activeSpecies
        .map((sp) => {
          const ev = evalCache.get(sp.species);
          const pairable = ev ? ev.pairableLeft : sp.activeDemand;
          const goalLeft = ev ? ev.goalNeedLeft : sp.goalDemand;
          const compat = freeSingles.filter((s) => fieldAllowedSpecies(s, sp.species));
          return { sp, pairable, goalLeft, compat };
        })
        .filter((item) => item.compat.length > 0 && item.pairable >= 2 && (!goalOnly || item.goalLeft >= 2));
      if (candidates.length === 0) break;
      candidates.sort((a, b) => {
        if (goalOnly && b.goalLeft !== a.goalLeft) return b.goalLeft - a.goalLeft;
        const pCmp = compareSpeciesPriority(a.sp, b.sp);
        if (pCmp !== 0 && (a.sp.canTriggerUnlockedTerminal || b.sp.canTriggerUnlockedTerminal)) return pCmp;
        return b.pairable - a.pairable || pCmp;
      });
      const winner = candidates[0]!;
      const pick = pickBestSingleField(winner.compat, winner.pairable, specFormation, winner.sp.species);
      freeSingles.splice(freeSingles.indexOf(pick), 1);
      const list = assignedFields.get(winner.sp.species)!;
      list.push(pick);
      evalCache.set(winner.sp.species, solveSpeciesOnFields(winner.sp, list));
    }
  }

  // Pass 3: 低复杂度局部交换与富余田改派（每步仅重算涉及的两个花系）。
  const aggregateTuple = (overrides?: ReadonlyMap<string, SpeciesEval>): number[] => {
    const unlockedGold = new Set<string>();
    const unlockedTerm = new Set<string>();
    const unlockedAll = new Set<string>();
    const prereqAll = new Set<string>();
    const futUnlockedTerm = new Set<string>();
    const futUnlockedAll = new Set<string>();
    let blocked = 0;
    let activeParents = 0;
    let expectedYield = 0;
    let triggerPairs = 0;
    let futActive = 0;
    let placed = 0;
    let pairableLeft = 0;
    let spawnSpaces = 0;
    let byproduct = 0;
    for (const sp of activeSpecies) {
      const ev = overrides?.get(sp.species) ?? evalCache.get(sp.species);
      if (!ev) continue;
      for (const x of ev.unlockedGoldSet) unlockedGold.add(x);
      for (const x of ev.unlockedTermSet) unlockedTerm.add(x);
      for (const x of ev.unlockedSet) unlockedAll.add(x);
      for (const x of ev.prereqSet) prereqAll.add(x);
      for (const x of ev.futUnlockedTermSet) futUnlockedTerm.add(x);
      for (const x of ev.futUnlockedSet) futUnlockedAll.add(x);
      blocked += ev.score.blockedCount;
      activeParents += ev.score.activeParents;
      expectedYield += ev.score.expectedYield;
      triggerPairs += ev.score.triggerPairs;
      futActive += ev.score.futureActiveParents;
      placed += ev.score.placed;
      pairableLeft += ev.pairableLeft;
      spawnSpaces += ev.score.spawnSpaces;
      byproduct += ev.score.byproductPairs;
    }
    return [
      unlockedGold.size,
      unlockedTerm.size,
      unlockedAll.size,
      prereqAll.size,
      futUnlockedTerm.size,
      futUnlockedAll.size,
      -blocked,
      Math.floor(activeParents / 2),
      Math.round(expectedYield * 10),
      triggerPairs,
      futActive,
      placed,
      -pairableLeft,
      -byproduct,
      spawnSpaces,
    ];
  };
  const compareTuples = (a: readonly number[], b: readonly number[]): number => {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      const d = (a[i] ?? 0) - (b[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  };

  let curTuple = aggregateTuple();
  let evalBudget = 60;
  const fieldShapeKey = (spec: FieldSpec): string => {
    const fm = specFormation(spec);
    const scope = spec.allowedSpecies ? [...spec.allowedSpecies].sort().join(',') : '*';
    return `${spec.field.w}x${spec.field.h}|${spec.freeCells}|${fm}|${spec.openGrass ? 1 : 0}|${scope}`;
  };
  const uniqueFieldIndices = (list: FieldSpec[], allowedFor: string): Array<{ f: FieldSpec; fi: number; shape: string; cap: number }> => {
    const seen = new Set<string>();
    const out: Array<{ f: FieldSpec; fi: number; shape: string; cap: number }> = [];
    for (let fi = 0; fi < list.length; fi += 1) {
      const f = list[fi]!;
      if (!fieldAllowedSpecies(f, allowedFor)) continue;
      const shape = fieldShapeKey(f);
      if (seen.has(shape)) continue;
      seen.add(shape);
      out.push({ f, fi, shape, cap: estimateFieldCapacity(f, specFormation(f)) });
    }
    return out;
  };
  for (let iter = 0; iter < 20 && evalBudget > 0; iter += 1) {
    let bestMove:
      | { kind: 'swap'; spA: SpeciesMeta; fiA: number; spB: SpeciesMeta; fiB: number; evA: SpeciesEval; evB: SpeciesEval; tuple: number[] }
      | { kind: 'reassign'; spFrom: SpeciesMeta; fi: number; spTo: SpeciesMeta; evFrom: SpeciesEval; evTo: SpeciesEval; tuple: number[] }
      | null = null;

    // 3a. 跨花系字段交换（按形状签名去重，大田换给需求更旺/有容量余量的花系）。
    for (let i = 0; i < activeSpecies.length && evalBudget > 0; i += 1) {
      const spA = activeSpecies[i]!;
      const listA = assignedFields.get(spA.species) ?? [];
      const evA0 = evalCache.get(spA.species);
      if (listA.length === 0 || !evA0) continue;
      for (let j = i + 1; j < activeSpecies.length && evalBudget > 0; j += 1) {
        const spB = activeSpecies[j]!;
        const listB = assignedFields.get(spB.species) ?? [];
        const evB0 = evalCache.get(spB.species);
        if (listB.length === 0 || !evB0) continue;
        // 至少一方存在未下地的可配对花或一方浪费较大。
        const wastedA = listA.some((f) => evA0.score.placed < estimateFieldCapacity(f, specFormation(f)) * 0.65);
        const wastedB = listB.some((f) => evB0.score.placed < estimateFieldCapacity(f, specFormation(f)) * 0.65);
        if (evA0.pairableLeft < 2 && evB0.pairableLeft < 2 && !wastedA && !wastedB) continue;
        const candsA = uniqueFieldIndices(listA, spB.species);
        const candsB = uniqueFieldIndices(listB, spA.species);
        for (const cA of candsA) {
          if (evalBudget <= 0) break;
          for (const cB of candsB) {
            if (evalBudget <= 0) break;
            if (cA.shape === cB.shape) continue;
            if (cA.cap === cB.cap && !wastedA && !wastedB) continue;
            evalBudget -= 1;
            const nextListA = listA.slice();
            nextListA[cA.fi] = cB.f;
            const nextListB = listB.slice();
            nextListB[cB.fi] = cA.f;
            const evA = solveSpeciesOnFields(spA, nextListA);
            const evB = solveSpeciesOnFields(spB, nextListB);
            const overrides = new Map<string, SpeciesEval>([
              [spA.species, evA],
              [spB.species, evB],
            ]);
            const tuple = aggregateTuple(overrides);
            if (compareTuples(tuple, bestMove ? bestMove.tuple : curTuple) > 0) {
              bestMove = { kind: 'swap', spA, fiA: cA.fi, spB, fiB: cB.fi, evA, evB, tuple };
            }
          }
        }
      }
    }

    // 3b. 将多田花系利用率最低的一块田改派给仍有未安置可配对亲本的花系（按形状签名去重）。
    const needy = activeSpecies
      .filter((sp) => (evalCache.get(sp.species)?.pairableLeft ?? 0) >= 2)
      .sort((a, b) => (evalCache.get(b.species)?.pairableLeft ?? 0) - (evalCache.get(a.species)?.pairableLeft ?? 0));
    for (const spTo of needy) {
      if (evalBudget <= 0) break;
      for (const spFrom of activeSpecies) {
        if (evalBudget <= 0 || spFrom.species === spTo.species) continue;
        const listFrom = assignedFields.get(spFrom.species) ?? [];
        if (listFrom.length < 2) continue;
        const candidates = uniqueFieldIndices(listFrom, spTo.species).sort((a, b) => a.cap - b.cap);
        if (candidates.length === 0) continue;
        const cand = candidates[0]!;
        evalBudget -= 1;
        const nextFrom = listFrom.filter((_, idx) => idx !== cand.fi);
        const nextTo = [...(assignedFields.get(spTo.species) ?? []), cand.f];
        const evFrom = solveSpeciesOnFields(spFrom, nextFrom);
        const evTo = solveSpeciesOnFields(spTo, nextTo);
        const overrides = new Map<string, SpeciesEval>([
          [spFrom.species, evFrom],
          [spTo.species, evTo],
        ]);
        const tuple = aggregateTuple(overrides);
        if (compareTuples(tuple, bestMove ? bestMove.tuple : curTuple) > 0) {
          bestMove = { kind: 'reassign', spFrom, fi: cand.fi, spTo, evFrom, evTo, tuple };
        }
      }
    }

    if (!bestMove) break;
    if (bestMove.kind === 'swap') {
      const listA = assignedFields.get(bestMove.spA.species)!;
      const listB = assignedFields.get(bestMove.spB.species)!;
      const tmp = listA[bestMove.fiA]!;
      listA[bestMove.fiA] = listB[bestMove.fiB]!;
      listB[bestMove.fiB] = tmp;
      evalCache.set(bestMove.spA.species, bestMove.evA);
      evalCache.set(bestMove.spB.species, bestMove.evB);
    } else {
      const listFrom = assignedFields.get(bestMove.spFrom.species)!;
      const moved = listFrom.splice(bestMove.fi, 1)[0]!;
      assignedFields.get(bestMove.spTo.species)!.push(moved);
      evalCache.set(bestMove.spFrom.species, bestMove.evFrom);
      evalCache.set(bestMove.spTo.species, bestMove.evTo);
    }
    curTuple = bestMove.tuple;
  }

  // 合并最终布局。
  const layout: Layout = {};
  for (const sp of activeSpecies) {
    const ev = evalCache.get(sp.species);
    if (!ev) continue;
    for (const [k, pl] of Object.entries(ev.layout)) layout[k] = pl;
  }
  const excluded: ExcludedFlower[] = [...terminalExcluded];
  const remainingBySpecies = new Map<string, SpeciesStock>();
  for (const sp of prioritized) {
    const ev = evalCache.get(sp.species);
    remainingBySpecies.set(sp.species, ev ? cloneSpeciesStock(ev.rem) : cloneSpeciesStock(sp.stock));
  }
  for (const sp of prioritized) {
    const spRem = remainingBySpecies.get(sp.species)!;
    const stillHasPair = (id: string): boolean =>
      sp.recipes.some((r) => {
        if (r.a !== id && r.b !== id) return false;
        if (r.a === r.b) return (spRem.get(id)?.plant ?? 0) + (spRem.get(id)?.bud ?? 0) >= 2;
        return (
          (spRem.get(r.a)?.plant ?? 0) + (spRem.get(r.a)?.bud ?? 0) >= 1 &&
          (spRem.get(r.b)?.plant ?? 0) + (spRem.get(r.b)?.bud ?? 0) >= 1
        );
      });
    for (const [id, amt] of spRem) {
      for (const stage of ['plant', 'bud'] as const) {
        const qty = amt[stage];
        if (qty <= 0) continue;
        excluded.push({ id, stage, qty, reason: stillHasPair(id) ? 'capacity' : 'unpaired' });
      }
    }
  }
  const totalScore = evaluateGlobalLayoutScore(specs, layout, allUsableRecipes, album);
  return {
    layout,
    excluded,
    isolatedCoords: [],
    score: totalScore,
    chosenFormation: formationOverride ?? 'optimal',
  };
}

/** 在指定的一批花田上，按「单花系独立成块、绝不混行」策略规划某一固定阵型。 */
function runAllocation(
  specs: FieldSpec[],
  speciesList: SpeciesMeta[],
  formationOverride: Formation | null,
  album: ReadonlySet<string>,
  terminalExcluded: ExcludedFlower[],
  allUsableRecipes: readonly Recipe[],
  useCompactMode: boolean,
  recipeGoals?: ReadonlyMap<string, number>,
): { layout: Layout; excluded: ExcludedFlower[]; isolatedCoords: string[]; score: FormationScore; chosenFormation: Formation } {
  // 按来源+优先级整理花系（用于分配）。
  const prioritized = [...speciesList].sort(compareSpeciesPriority);
  const specFormation = (spec: FieldSpec): Formation => {
    if (spec.policy.template === 'rows') return 'rows';
    if (spec.policy.template === 'channels') return 'channels';
    if (spec.policy.template === 'checker') return 'checker';
    if (spec.policy.template === 'dense' || spec.policy.template === 'rare') return 'dense';
    return formationOverride ?? spec.formation;
  };

  // 将所有田块分为单种田 (!mix) 与混种田 (mix)。
  const singleSpecs = specs
    .filter((s) => !s.policy.mix && s.plantSlots > 0)
    .sort((a, b) => a.field.y - b.field.y || a.field.x - b.field.x);
  const mixSpecs = specs
    .filter((s) => s.policy.mix && s.plantSlots > 0)
    .sort((a, b) => b.field.h - a.field.h || a.field.y - b.field.y || a.field.x - b.field.x);

  const allocs: RectAlloc[] = [];
  const freeSingles = [...singleSpecs];
  const assignedSpecies = new Set<string>();
  const speciesAllocations = new Map<string, RectAlloc[]>();
  const addAlloc = (a: RectAlloc): void => {
    allocs.push(a);
    let list = speciesAllocations.get(a.species);
    if (!list) {
      list = [];
      speciesAllocations.set(a.species, list);
    }
    list.push(a);
    assignedSpecies.add(a.species);
  };

  // 1) 为每块单种田或大混种田计算剩余容量状态。
  type MixState = {
    spec: FieldSpec;
    nextY: number;
    speciesList: SpeciesMeta[];
  };
  const mixStates: MixState[] = mixSpecs.map((spec) => ({ spec, nextY: 0, speciesList: [] }));

  // 若仅有 1 个花系且有 1 块田，直接全田交由该花系（支持 3×3 / 4×4 / 5×5 / L 形等）。
  if (prioritized.length === 1 && specs.length === 1) {
    const sp = prioritized[0]!;
    const spec = specs[0]!;
    if (fieldAllowedSpecies(spec, sp.species)) {
      const sIdx = freeSingles.indexOf(spec);
      if (sIdx >= 0) freeSingles.splice(sIdx, 1);
      for (const ms of mixStates) {
        if (ms.spec.field.id === spec.field.id) ms.nextY = spec.field.h;
      }
      addAlloc({ spec, sx: 0, sy: 0, sw: spec.field.w, sh: spec.field.h, species: sp.species });
    }
  } else {
    // 2) 星屿花系（islet）成片聚类：把全部非终点星屿花系（含尚无配方的花苞/落单花系如紫罗兰、大花马齿苋、美人蕉）
    //    整齐打包进最矮的混种田（如 R3 23×5），活跃花系与孤立花系间各留 1 列空隙隔离。
    const isletSpecies = prioritized.filter(
      (sp) => sp.category === 'islet' && sp.total > 0 && mixStates.some((ms) => fieldAllowedSpecies(ms.spec, sp.species)),
    );
    const shortMix = [...mixStates]
      .filter((ms) => ms.spec.field.h <= 7 && ms.spec.field.w >= 14)
      .sort((a, b) => a.spec.field.w * a.spec.field.h - b.spec.field.w * b.spec.field.h)[0];

    if (shortMix && isletSpecies.length >= 2) {
      const fm = specFormation(shortMix.spec);
      const totalGap = isletSpecies.length - 1;
      const widths = isletSpecies.map((sp) => {
        if (sp.activeDemand > 0) return neededWidthFor(shortMix.spec.field.h, sp.activeDemand, fm);
        // 尚无配方的星屿隔离花系按总株数紧凑分配列宽（rows 时按奇数行算）。
        const effRows = fm === 'rows' ? Math.ceil(shortMix.spec.field.h / 2) : Math.max(1, shortMix.spec.field.h);
        return Math.max(1, Math.ceil(sp.total / effRows));
      });
      const sumW = widths.reduce((a, b) => a + b, 0) + totalGap;
      if (sumW <= shortMix.spec.field.w + 4) {
        let cursorX = 0;
        const availW = shortMix.spec.field.w - totalGap;
        const scaled = widths.map((w, i) => Math.max(isletSpecies[i]!.activeDemand > 0 ? 2 : 1, w));
        let curSum = scaled.reduce((a, b) => a + b, 0);
        while (curSum > availW) {
          let maxIdx = 0;
          for (let i = 1; i < scaled.length; i += 1) {
            if (scaled[i]! > scaled[maxIdx]!) maxIdx = i;
          }
          const minW = isletSpecies[maxIdx]!.activeDemand > 0 ? 2 : 1;
          if (scaled[maxIdx]! <= minW) break;
          scaled[maxIdx] = scaled[maxIdx]! - 1;
          curSum -= 1;
        }
        // 富余宽度优先分给活跃需求最大的星屿花系。
        let extra = availW - curSum;
        if (extra > 0) {
          const order = isletSpecies
            .map((sp, i) => ({ i, d: sp.activeDemand > 0 ? sp.activeDemand * 10 : sp.total }))
            .sort((a, b) => b.d - a.d);
          let oi = 0;
          while (extra > 0) {
            const idx = order[oi % order.length]!.i;
            scaled[idx] = scaled[idx]! + 1;
            extra -= 1;
            oi += 1;
          }
        }
        for (let i = 0; i < isletSpecies.length; i += 1) {
          const sp = isletSpecies[i]!;
          const sw = scaled[i]!;
          if (cursorX >= shortMix.spec.field.w) break;
          const clampedW = Math.min(sw, shortMix.spec.field.w - cursorX);
          addAlloc({
            spec: shortMix.spec,
            sx: cursorX,
            sy: 0,
            sw: clampedW,
            sh: shortMix.spec.field.h,
            species: sp.species,
          });
          shortMix.speciesList.push(sp);
          cursorX += clampedW + 1;
        }
        shortMix.nextY = shortMix.spec.field.h;
      }
    }

    // 3) 处理未分配的花系：先匹配单种田（整系装完不留 1–2 株尾巴），再进大混种田整行条带。
    const remainingSpecies = prioritized.filter((sp) => !assignedSpecies.has(sp.species) && sp.activeDemand > 0);
    // 先处理只能放在特定田块的花系（硬策略限定）。
    const sortedForSingle = [...remainingSpecies].sort((a, b) => {
      const ca = freeSingles.filter((s) => fieldAllowedSpecies(s, a.species)).length;
      const cb = freeSingles.filter((s) => fieldAllowedSpecies(s, b.species)).length;
      const ra = ca > 0 && ca < freeSingles.length ? 0 : 1;
      const rb = cb > 0 && cb < freeSingles.length ? 0 : 1;
      if (ra !== rb) return ra - rb;
      // 大类聚类顺序：限定 -> 星球 -> 星屿（因为星屿大部已进 R3）。
      const gRank = (c: SpeciesMeta['category']) => (c === 'limited' ? 0 : c === 'planet' ? 1 : 2);
      const dg = gRank(a.category) - gRank(b.category);
      if (dg !== 0 && !useCompactMode) return dg;
      return compareSpeciesPriority(a, b);
    });

    const needMixSpecies: SpeciesMeta[] = [];

    // 先按面积比例把最大花系整系划进 R1/R2 大混种田，并确保剩余单种田数量够装下小花系，
    // 彻底杜绝左列塞满后再往右中扔尾巴、导致最大田大面积留空！
    if (freeSingles.length > 0 && mixStates.some((m) => m.nextY < m.spec.field.h)) {
      const sampleCapAll = Math.max(
        1,
        countSubGridSlots(
          freeSingles[0]!,
          0,
          0,
          freeSingles[0]!.field.w,
          freeSingles[0]!.field.h,
          specFormation(freeSingles[0]!),
        ),
      );
      const flexible = sortedForSingle.filter((sp) => {
        const compat = freeSingles.filter((s) => fieldAllowedSpecies(s, sp.species));
        const compatMix = mixStates.filter((m) => m.nextY < m.spec.field.h && fieldAllowedSpecies(m.spec, sp.species));
        return compat.length === freeSingles.length && compatMix.length > 0;
      });
      const availMixStates = mixStates.filter((m) => m.nextY < m.spec.field.h);
      const mixArea = availMixStates.reduce((sum, m) => sum + Math.max(0, m.spec.field.h - m.nextY) * m.spec.field.w, 0);
      const singleArea = freeSingles.reduce((sum, s) => sum + s.field.w * s.field.h, 0);
      const totalArea = mixArea + singleArea;
      const mixShare = totalArea > 0 ? mixArea / totalArea : 0;
      const totalDemand = sortedForSingle.reduce((sum, sp) => sum + sp.activeDemand, 0);
      const targetMixDemand = totalDemand * mixShare;

      const fieldNeedOf = (sp: SpeciesMeta): number => Math.max(1, Math.ceil(sp.activeDemand / Math.max(1, sampleCapAll * 1.05)));
      let totalSingleNeed = sortedForSingle.reduce((sum, sp) => sum + fieldNeedOf(sp), 0);
      let routedMixDemand = 0;
      const byDemandDesc = [...flexible].sort((a, b) => b.activeDemand - a.activeDemand);
      const preRoutedToMix = new Set<string>();
      for (const sp of byDemandDesc) {
        const needOverflowFix = totalSingleNeed > freeSingles.length;
        const needAreaBalance =
          flexible.length >= 2 &&
          routedMixDemand < targetMixDemand &&
          (routedMixDemand === 0 ||
            Math.abs(routedMixDemand + sp.activeDemand - targetMixDemand) <= Math.abs(routedMixDemand - targetMixDemand));
        if (!needOverflowFix && !needAreaBalance) break;
        const fNeed = fieldNeedOf(sp);
        preRoutedToMix.add(sp.species);
        needMixSpecies.push(sp);
        routedMixDemand += sp.activeDemand;
        totalSingleNeed -= fNeed;
      }

      for (const sp of sortedForSingle) {
        if (preRoutedToMix.has(sp.species)) continue;
        const compatSingles = freeSingles.filter((s) => fieldAllowedSpecies(s, sp.species));
        const compatMix = mixStates.filter((m) => m.nextY < m.spec.field.h && fieldAllowedSpecies(m.spec, sp.species));
        if (compatSingles.length === 0) {
          needMixSpecies.push(sp);
          continue;
        }
        const sampleCap = Math.max(1, countSubGridSlots(compatSingles[0]!, 0, 0, compatSingles[0]!.field.w, compatSingles[0]!.field.h, specFormation(compatSingles[0]!)));
        const need = sp.activeDemand;
        const bestMix = [...compatMix].sort((a, b) => (b.spec.field.h - b.nextY) - (a.spec.field.h - a.nextY))[0];

        if (need <= sampleCap * 1.05) {
          const pick = compatSingles[0]!;
          freeSingles.splice(freeSingles.indexOf(pick), 1);
          addAlloc({ spec: pick, sx: 0, sy: 0, sw: pick.field.w, sh: pick.field.h, species: sp.species });
          continue;
        }

        if (compatSingles.length >= 2) {
          const pick1 = compatSingles[0]!;
          const pick2 = compatSingles[1]!;
          const cap2 =
            countSubGridSlots(pick1, 0, 0, pick1.field.w, pick1.field.h, specFormation(pick1)) +
            countSubGridSlots(pick2, 0, 0, pick2.field.w, pick2.field.h, specFormation(pick2));
          if (need <= cap2 * 1.05) {
            freeSingles.splice(freeSingles.indexOf(pick1), 1);
            freeSingles.splice(freeSingles.indexOf(pick2), 1);
            addAlloc({ spec: pick1, sx: 0, sy: 0, sw: pick1.field.w, sh: pick1.field.h, species: sp.species });
            addAlloc({ spec: pick2, sx: 0, sy: 0, sw: pick2.field.w, sh: pick2.field.h, species: sp.species });
            continue;
          }
        }

        if (bestMix) {
          needMixSpecies.push(sp);
          continue;
        }

        const pick = compatSingles[0]!;
        freeSingles.splice(freeSingles.indexOf(pick), 1);
        addAlloc({ spec: pick, sx: 0, sy: 0, sw: pick.field.w, sh: pick.field.h, species: sp.species });
      }
    } else {
      for (const sp of sortedForSingle) {
        const compatSingles = freeSingles.filter((s) => fieldAllowedSpecies(s, sp.species));
        if (compatSingles.length === 0) {
          needMixSpecies.push(sp);
          continue;
        }
        const pick = compatSingles[0]!;
        freeSingles.splice(freeSingles.indexOf(pick), 1);
        addAlloc({ spec: pick, sx: 0, sy: 0, sw: pick.field.w, sh: pick.field.h, species: sp.species });
      }
    }

    // 4) 为需要混种田的花系分配「完整宽度水平条带」，花系间留 1 行空行隔离，绝不跨花系混拼同一行！
    // 按需求从大到小，把大花系放进空间最宽裕的混种田（如 R1 给百合，R2 给向日葵 + 剩余大系）。
    needMixSpecies.sort((a, b) => compareSpeciesPriority(a, b));
    for (const sp of needMixSpecies) {
      const availMix = mixStates.filter((m) => m.nextY < m.spec.field.h && fieldAllowedSpecies(m.spec, sp.species));
      if (availMix.length === 0) {
        // 没有混种田了，兜底拿剩余单种田。
        const fallback = freeSingles.find((s) => fieldAllowedSpecies(s, sp.species));
        if (fallback) {
          freeSingles.splice(freeSingles.indexOf(fallback), 1);
          addAlloc({ spec: fallback, sx: 0, sy: 0, sw: fallback.field.w, sh: fallback.field.h, species: sp.species });
        }
        continue;
      }

      // 选能完整装下该花系且剩余高度最贴合的混种田（优先保持 1 个花系 1 整块）。
      let chosen: MixState | null = null;
      let chosenNeedH = 0;
      for (const ms of availMix) {
        const fm = specFormation(ms.spec);
        const startY = ms.nextY === 0 ? 0 : alignRowStart(ms.nextY + 1, fm);
        const remH = ms.spec.field.h - startY;
        if (remH <= 0) continue;
        const needH = neededHeightFor(ms.spec.field.w, useCompactMode ? sp.coreDemand : sp.activeDemand, fm, useCompactMode);
        if (needH <= remH) {
          if (!chosen) {
            chosen = ms;
            chosenNeedH = needH;
          } else {
            const cFm = specFormation(chosen.spec);
            const cStart = chosen.nextY === 0 ? 0 : alignRowStart(chosen.nextY + 1, cFm);
            const cRem = chosen.spec.field.h - cStart;
            if (remH < cRem) {
              chosen = ms;
              chosenNeedH = needH;
            }
          }
        }
      }
      if (!chosen) {
        // 没有单个混种田能全装下：优先用剩余高度最大的那一块。
        chosen = [...availMix].sort((a, b) => (b.spec.field.h - b.nextY) - (a.spec.field.h - a.nextY))[0]!;
        const fm = specFormation(chosen.spec);
        const startY = chosen.nextY === 0 ? 0 : alignRowStart(chosen.nextY + 1, fm);
        chosenNeedH = Math.max(0, chosen.spec.field.h - startY);
      }
      const fm = specFormation(chosen.spec);
      const startY = chosen.nextY === 0 ? 0 : alignRowStart(chosen.nextY + 1, fm);
      const remH = chosen.spec.field.h - startY;
      if (remH <= 0) continue;
      // 如果后面还有需要进同一块田的花系，精确按需求切行；否则给足空间（但不超过实际所需+2行冗余）。
      const bandH = Math.min(remH, Math.max(fm === 'rows' ? 1 : 2, chosenNeedH));
      addAlloc({
        spec: chosen.spec,
        sx: 0,
        sy: startY,
        sw: chosen.spec.field.w,
        sh: bandH,
        species: sp.species,
      });
      chosen.speciesList.push(sp);
      chosen.nextY = startY + bandH;
    }

    // 5) 对每个已分配花系的混种田，把整块田的全部高度按各花系需求比例铺满（保留 1 行隔离空隙与阵型行对齐），
    // 避免只把花系挤在顶部几行而在下方留出大片空白。
    for (const ms of mixStates) {
      if (ms.speciesList.length === 0) continue;
      const msAllocs = allocs.filter((a) => a.spec.field.id === ms.spec.field.id);
      if (msAllocs.length === 1) {
        const only = msAllocs[0]!;
        if (only.sy === 0 && only.sh < ms.spec.field.h) {
          only.sh = ms.spec.field.h;
          ms.nextY = ms.spec.field.h;
        }
      } else if (msAllocs.length >= 2) {
        const verticalAllocs = msAllocs.filter((a) => a.sw === ms.spec.field.w);
        if (verticalAllocs.length === msAllocs.length) {
          verticalAllocs.sort((a, b) => a.sy - b.sy);
          const fm = specFormation(ms.spec);
          const fieldH = ms.spec.field.h;
          const k = verticalAllocs.length;
          const minBand = fm === 'rows' ? 1 : 2;
          const weights = verticalAllocs.map((a) => {
            const spMeta = ms.speciesList.find((sp) => sp.species === a.species);
            return Math.max(1, useCompactMode ? (spMeta?.coreDemand ?? 1) : (spMeta?.activeDemand ?? 1));
          });
          const totalW = weights.reduce((s, v) => s + v, 0);
          // 先估算扣除间隔（考虑行对齐余量）后的可用总高度。
          const layoutBands = (targetHeights: number[]): { starts: number[]; heights: number[]; endY: number } => {
            const starts: number[] = [];
            const heights: number[] = [];
            let curY = 0;
            for (let i = 0; i < k; i += 1) {
              const sy = i === 0 ? 0 : alignRowStart(curY + 1, fm);
              const sh = Math.max(minBand, targetHeights[i]!);
              starts.push(sy);
              heights.push(sh);
              curY = sy + sh;
            }
            return { starts, heights, endY: curY };
          };
          const rawUsable = Math.max(k * minBand, fieldH - (k - 1));
          const heights = weights.map((w) => Math.max(minBand, Math.floor((rawUsable * w) / totalW)));
          let rem = rawUsable - heights.reduce((s, v) => s + v, 0);
          const fracOrder = weights
            .map((w, i) => ({ i, frac: (rawUsable * w) / totalW - Math.floor((rawUsable * w) / totalW) }))
            .sort((a, b) => b.frac - a.frac);
          for (let i = 0; i < fracOrder.length && rem > 0; i += 1) {
            const idx = fracOrder[i]!.i;
            heights[idx] = heights[idx]! + 1;
            rem -= 1;
          }
          // 若对齐额外吃掉了几行，从当前最高且大于 minBand 的条带回收。
          let placedInfo = layoutBands(heights);
          while (placedInfo.endY > fieldH) {
            let maxIdx = -1;
            for (let i = 0; i < k; i += 1) {
              if (heights[i]! > minBand && (maxIdx < 0 || heights[i]! > heights[maxIdx]!)) {
                maxIdx = i;
              }
            }
            if (maxIdx < 0) break;
            heights[maxIdx] = heights[maxIdx]! - 1;
            placedInfo = layoutBands(heights);
          }
          if (placedInfo.endY <= fieldH) {
            // 若底部还有剩余高度，顺次扩充最后一个条带直到铺满整块田。
            const spare = fieldH - placedInfo.endY;
            if (spare > 0) {
              placedInfo.heights[k - 1] = placedInfo.heights[k - 1]! + spare;
            }
            for (let i = 0; i < k; i += 1) {
              verticalAllocs[i]!.sy = placedInfo.starts[i]!;
              verticalAllocs[i]!.sh = placedInfo.heights[i]!;
            }
            ms.nextY = fieldH;
          } else {
            // 兜底：至少把最后一个条带拉到田底。
            const last = verticalAllocs[k - 1]!;
            if (last.sy + last.sh < fieldH) {
              last.sh = fieldH - last.sy;
              ms.nextY = fieldH;
            }
          }
        }
      }
    }

    // 6) 若混种田内有花系装不下，且还存在闲置的兼容单种田，把该花系额外扩展到空闲单种田。
    // (在实际求解阶段按 remaining 自动续写！)
  }

  // ---- 实际调用 solveSpeciesFormation 逐个花系落格 ----
  const layout: Layout = {};
  const speciesByName = new Map(speciesList.map((s) => [s.species, s] as const));
  const remainingBySpecies = new Map<string, SpeciesStock>();
  for (const sp of speciesList) remainingBySpecies.set(sp.species, cloneSpeciesStock(sp.stock));

  const fieldUsedFormations: Formation[] = [];
  const isolatedCoords: string[] = [];

  for (const sp of prioritized) {
    const myAllocs = speciesAllocations.get(sp.species) ?? [];
    const spRem = remainingBySpecies.get(sp.species)!;

    for (const alloc of myAllocs) {
      if (totalStockAmount(spRem) <= 0) break;
      const fm = specFormation(alloc.spec);
      fieldUsedFormations.push(fm);
      const subGrid = makeSubGrid(alloc.spec, alloc.sx, alloc.sy, alloc.sw, alloc.sh);
      const eligibleStock = filterStockByField(spRem, alloc.spec);
      if (totalStockAmount(eligibleStock) <= 0) continue;

      const res = solveSpeciesFormation(subGrid, fm, eligibleStock, sp.recipes, album, {
        placeUnpaired: false,
        recipeGoals,
      });
      for (const [k, pl] of Object.entries(res.layout)) {
        layout[k] = pl;
      }
      deductPlacedFromStock(spRem, res.layout);
    }

    // 如果本花系还有未下地的活跃株，优先扩进空闲单种田，其次扩进大混种田的新空整行条带（绝不混行！）。
    let extraGuard = 0;
    while (totalStockAmount(spRem) >= 2 && extraGuard < 6) {
      extraGuard += 1;
      const spMeta = speciesByName.get(sp.species);
      if (!spMeta) break;
      const hasMorePair = spMeta.recipes.some((r) => {
        if (r.a === r.b) return (spRem.get(r.a)?.plant ?? 0) + (spRem.get(r.a)?.bud ?? 0) >= 2;
        return (
          (spRem.get(r.a)?.plant ?? 0) + (spRem.get(r.a)?.bud ?? 0) >= 1 &&
          (spRem.get(r.b)?.plant ?? 0) + (spRem.get(r.b)?.bud ?? 0) >= 1
        );
      });
      if (!hasMorePair) break;
      const freeIdx = freeSingles.findIndex((s) => fieldAllowedSpecies(s, sp.species));
      let extraAlloc: RectAlloc | null = null;
      if (freeIdx >= 0) {
        const extraSpec = freeSingles.splice(freeIdx, 1)[0]!;
        extraAlloc = { spec: extraSpec, sx: 0, sy: 0, sw: extraSpec.field.w, sh: extraSpec.field.h, species: sp.species };
      } else {
        // 找一块未完全占满的混种田（基于实际已占最大行，留 1 空行隔离）。
        let pickMs: MixState | null = null;
        let pickStart = 0;
        let pickH = 0;
        for (const ms of mixStates) {
          if (!fieldAllowedSpecies(ms.spec, sp.species)) continue;
          const fm = specFormation(ms.spec);
          let maxUsedY = -1;
          for (let r = 0; r < ms.spec.field.h; r += 1) {
            for (let c = 0; c < ms.spec.field.w; c += 1) {
              if (layout[coordKey(ms.spec.field.x + c, ms.spec.field.y + r)]) maxUsedY = r;
            }
          }
          for (const a of allocs) {
            if (a.spec.field.id === ms.spec.field.id) {
              maxUsedY = Math.max(maxUsedY, a.sy + a.sh - 1);
            }
          }
          const startY = maxUsedY < 0 ? 0 : alignRowStart(maxUsedY + 2, fm);
          const remH = ms.spec.field.h - startY;
          if (remH >= (fm === 'rows' ? 1 : 2) && remH > pickH) {
            pickMs = ms;
            pickStart = startY;
            pickH = remH;
          }
        }
        if (!pickMs) break;
        const fm = specFormation(pickMs.spec);
        const remNeed = totalStockAmount(spRem);
        const wantH = Math.min(pickH, Math.max(fm === 'rows' ? 1 : 2, neededHeightFor(pickMs.spec.field.w, remNeed, fm, false)));
        extraAlloc = { spec: pickMs.spec, sx: 0, sy: pickStart, sw: pickMs.spec.field.w, sh: wantH, species: sp.species };
      }
      const fm = specFormation(extraAlloc.spec);
      fieldUsedFormations.push(fm);
      const subGrid = makeSubGrid(extraAlloc.spec, extraAlloc.sx, extraAlloc.sy, extraAlloc.sw, extraAlloc.sh);
      const eligibleStock = filterStockByField(spRem, extraAlloc.spec);
      const res = solveSpeciesFormation(subGrid, fm, eligibleStock, spMeta.recipes, album, {
        placeUnpaired: false,
        recipeGoals,
      });
      if (Object.keys(res.layout).length === 0) break;
      for (const [k, pl] of Object.entries(res.layout)) {
        if (!layout[k]) layout[k] = pl;
      }
      deductPlacedFromStock(spRem, res.layout);
      addAlloc(extraAlloc);
    }
  }

  // ---- 不再往繁育田空铺无法配对的落单花；余量统一进入 excluded (unpaired/capacity) 留库清单 ----

  // ---- 汇总未种入花田清单（终产物 + 未配对落单 + 容量不足） ----
  const excluded: ExcludedFlower[] = [...terminalExcluded];
  for (const sp of prioritized) {
    const spRem = remainingBySpecies.get(sp.species)!;
    const stillHasPair = (id: string): boolean =>
      sp.recipes.some((r) => {
        if (r.a !== id && r.b !== id) return false;
        if (r.a === r.b) return (spRem.get(id)?.plant ?? 0) + (spRem.get(id)?.bud ?? 0) >= 2;
        return (
          (spRem.get(r.a)?.plant ?? 0) + (spRem.get(r.a)?.bud ?? 0) >= 1 &&
          (spRem.get(r.b)?.plant ?? 0) + (spRem.get(r.b)?.bud ?? 0) >= 1
        );
      });
    for (const [id, amt] of spRem) {
      for (const stage of ['plant', 'bud'] as const) {
        const qty = amt[stage];
        if (qty <= 0) continue;
        excluded.push({
          id,
          stage,
          qty,
          reason: stillHasPair(id) ? 'capacity' : 'unpaired',
        });
      }
    }
  }

  // ---- 统一全园评分（合并所有花田块，用真实坐标评估） ----
  const totalScore = zeroFormationScore();
  const globalUnlockedTerm = new Set<string>();
  const globalUnlockedTermGold = new Set<string>();
  const globalUnlockedAll = new Set<string>();
  const globalTermAll = new Set<string>();
  const globalTermGold = new Set<string>();
  const globalPrereq = new Set<string>();
  const globalFutUnlockedTerm = new Set<string>();
  const globalFutUnlockedAll = new Set<string>();
  const globalFutTermAll = new Set<string>();

  for (const spec of specs) {
    const { x, y, w, h } = spec.field;
    const cells = new Array<Plant | null>(w * h).fill(null);
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        const pl = layout[coordKey(x + c, y + r)];
        if (pl) cells[r * w + c] = pl;
      }
    }
    const sg: SubGrid = { x, y, w, h, blocked: spec.blocked, openGrass: spec.openGrass };
    const sc = evaluateSubGridLayout(sg, cells, allUsableRecipes, album);
    totalScore.triggerPairs += sc.triggerPairs;
    totalScore.activeParents += sc.activeParents;
    totalScore.byproductPairs += sc.byproductPairs;
    totalScore.blockedCount += sc.blockedCount;
    totalScore.spawnSpaces += sc.spawnSpaces;
    totalScore.placed += sc.placed;
    totalScore.futureActiveParents += sc.futureActiveParents;
    totalScore.expectedYield += sc.expectedYield;

    // 去重统计全园覆盖数。
    const pairMap = new Map<string, string[]>();
    for (const r of allUsableRecipes) {
      for (const [a, b] of [[r.a, r.b], [r.b, r.a]] as const) {
        const k = `${a}\u0000${b}`;
        const list = pairMap.get(k) ?? [];
        if (!list.includes(r.child)) list.push(r.child);
        pairMap.set(k, list);
      }
    }
    const prereqsAll = buildPrereqTargets(allUsableRecipes, album);
    const isEmptySpawn = (c: number, r: number): boolean => {
      if (c < 0 || c >= w || r < 0 || r >= h) return spec.openGrass;
      return !spec.blocked[r * w + c] && cells[r * w + c] === null;
    };
    const dirs: ReadonlyArray<readonly [number, number]> = [
      [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1],
    ];
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        const pl = cells[r * w + c];
        if (!pl || (pl.stage !== 'plant' && pl.stage !== 'bud')) continue;
        let hasEmpty = false;
        for (const [dc, dr] of dirs) {
          if (isEmptySpawn(c + dc, r + dr)) {
            hasEmpty = true;
            break;
          }
        }
        if (!hasEmpty) continue;
        for (const [dc, dr] of dirs) {
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nc >= w || nr < 0 || nr >= h) continue;
          const other = cells[nr * w + nc];
          if (!other) continue;
          const children = pairMap.get(`${pl.id}\u0000${other.id}`);
          if (!children) continue;
          for (const ch of children) {
            const term = isTerminalFlower(ch);
            const q = quality(ch);
            if (pl.stage === 'plant' && other.stage === 'plant') {
              if (term) {
                globalTermAll.add(ch);
                if (q === 'gold') globalTermGold.add(ch);
              }
              if (!album.has(ch)) {
                globalUnlockedAll.add(ch);
                if (term) {
                  globalUnlockedTerm.add(ch);
                  if (q === 'gold') globalUnlockedTermGold.add(ch);
                }
              }
              if (prereqsAll.has(ch)) globalPrereq.add(ch);
            }
            if (term) globalFutTermAll.add(ch);
            if (!album.has(ch)) {
              globalFutUnlockedAll.add(ch);
              if (term) globalFutUnlockedTerm.add(ch);
            }
          }
        }
      }
    }
  }

  totalScore.unlockedTerminal = globalUnlockedTerm.size;
  totalScore.unlockedTerminalGold = globalUnlockedTermGold.size;
  totalScore.unlockedAll = globalUnlockedAll.size;
  totalScore.terminalAll = globalTermAll.size;
  totalScore.terminalGold = globalTermGold.size;
  totalScore.prereqCovered = globalPrereq.size;
  totalScore.futureUnlockedTerminal = globalFutUnlockedTerm.size;
  totalScore.futureUnlockedAll = globalFutUnlockedAll.size;
  totalScore.futureTerminalAll = globalFutTermAll.size;

  const chosenFormation: Formation =
    formationOverride ?? (fieldUsedFormations[0] ?? 'optimal');

  return {
    layout,
    excluded,
    isolatedCoords,
    score: totalScore,
    chosenFormation,
  };
}

/**
 * 面向多花田、全花系、多阵型的统一初始规划入口。
 * - 自动剥离所有未锁定的终点紫/金花，列入 excluded (reason='terminal')；
 * - 严格按花系成块分区，混种田内整行条带（或 R3 列带）隔离，绝不跨花系混行；
 * - 支持指定阵型 (rows/channels/checker/dense) 或 optimal（四阵型自动择优）。
 */
export function planMultiFieldInitial(
  g: Garden,
  specs: FieldSpec[],
  movableStock: Stock,
  usableRecipes: readonly Recipe[],
  targetFormation: Formation,
): MultiFieldResult {
  const album = new Set<string>(g.album);
  const terminalExcluded: ExcludedFlower[] = [];
  const bySpecies = new Map<string, SpeciesStock>();

  // 1) 剥离终点紫/金花；按花系归档剩余成熟花株与花苞。
  for (const id of Object.keys(movableStock).sort()) {
    const entry = movableStock[id];
    if (!entry) continue;
    const plants = safeCount(entry.plant);
    const buds = safeCount(entry.bud);
    if (plants === 0 && buds === 0) continue;

    if (isTerminalFlower(id)) {
      if (plants > 0) terminalExcluded.push({ id, stage: 'plant', qty: plants, reason: 'terminal' });
      if (buds > 0) terminalExcluded.push({ id, stage: 'bud', qty: buds, reason: 'terminal' });
      continue;
    }

    const sp = speciesOf(id);
    if (!sp) continue;
    let map = bySpecies.get(sp);
    if (!map) {
      map = new Map();
      bySpecies.set(sp, map);
    }
    map.set(id, { plant: plants, bud: buds });
  }

  // 2) 按花系整理可用配方与需求元数据。
  const recipesBySpecies = new Map<string, Recipe[]>();
  for (const r of usableRecipes) {
    const sp = speciesOf(r.a);
    if (!sp || sp !== speciesOf(r.b) || sp !== speciesOf(r.child)) continue;
    const list = recipesBySpecies.get(sp) ?? [];
    list.push(r);
    recipesBySpecies.set(sp, list);
  }

  const speciesList: SpeciesMeta[] = [];
  let recipeGoals: Map<string, number> | undefined;
  if (g.mode === 'balanced') {
    recipeGoals = new Map<string, number>();
    for (const t of buildTasks(g, [])) {
      recipeGoals.set(t.id, Math.max(0, t.goal ?? 0));
    }
  }
  for (const [sp, stock] of bySpecies) {
    const rs = recipesBySpecies.get(sp) ?? [];
    speciesList.push(estimateSpeciesDemand(sp, stock, rs, album, recipeGoals));
  }

  // 3) 若目标为 optimal，则同时运行 4 种阵型并按统一评分择优；
  //    同时保留原 runAllocation 与需求匹配局部交换优化 runAllocationMatched 两个候选，确保零退化。
  const baseFormations: Array<{ fm: Formation; compact: boolean }> =
    targetFormation === 'optimal'
      ? [
          { fm: 'dense', compact: false },
          { fm: 'channels', compact: false },
          { fm: 'checker', compact: false },
          { fm: 'rows', compact: false },
          { fm: 'dense', compact: true },
        ]
      : [
          { fm: targetFormation, compact: false },
          { fm: targetFormation, compact: true },
        ];

  const hasMultiSingle = specs.filter((s) => !s.policy.mix && s.plantSlots > 0).length > 1 && speciesList.length > 1;
  const candidateRuns: Array<{ fm: Formation; compact: boolean; matched: boolean }> = [];
  for (const cand of baseFormations) {
    candidateRuns.push({ ...cand, matched: false });
    if (hasMultiSingle && !cand.compact) {
      candidateRuns.push({ ...cand, matched: true });
    }
  }

  let best: ReturnType<typeof runAllocation> | null = null;
  for (const cand of candidateRuns) {
    const res = cand.matched
      ? runAllocationMatched(
          specs,
          speciesList,
          cand.fm,
          album,
          terminalExcluded,
          usableRecipes,
          cand.compact,
          recipeGoals,
        )
      : runAllocation(
          specs,
          speciesList,
          cand.fm,
          album,
          terminalExcluded,
          usableRecipes,
          cand.compact,
          recipeGoals,
        );
    if (!best) {
      best = res;
      continue;
    }
    if (cand.compact) {
      const strictlyBetterCoverage =
        res.score.unlockedTerminal > best.score.unlockedTerminal ||
        res.score.unlockedAll > best.score.unlockedAll ||
        res.score.terminalAll > best.score.terminalAll ||
        res.score.futureUnlockedTerminal > best.score.futureUnlockedTerminal;
      if (strictlyBetterCoverage) best = res;
    } else if (compareFormationScore(res.score, best.score) > 0) {
      best = res;
    }
  }

  const final = best!;
  const summaryFormation: Formation =
    targetFormation === 'optimal' ? 'optimal' : targetFormation;

  return {
    formation: summaryFormation,
    layout: final.layout,
    excluded: final.excluded,
    isolatedCoords: final.isolatedCoords,
    score: final.score,
    summary: {
      formation: summaryFormation,
      activeParents: final.score.activeParents,
      triggerPairs: final.score.triggerPairs,
      coveredTargets: final.score.unlockedAll + (final.score.terminalAll - final.score.unlockedTerminal),
      coveredUnlocked: final.score.unlockedAll,
      coveredTerminal: final.score.terminalAll,
      spawnSpaces: final.score.spawnSpaces,
    },
  };
}

/** 保留旧版导出签名以防外部引用报错（返回空候选，实际初始规划走 planMultiFieldInitial）。 */
export function initialCandidates(beds: ZoneBed[], stock: Stock, recipes: Recipe[]): Layout[] {
  if (beds.length === 0) return [{}];
  const speciesOfMap = new Map<string, string>(flowers.map((f) => [f.id, f.species] as const));
  const out: Layout = {};
  const rem = new Map<string, SpeciesAmounts>();
  for (const [id, entry] of Object.entries(stock)) {
    if (!entry || isTerminalFlower(id)) continue;
    const p = safeCount(entry.plant);
    const b = safeCount(entry.bud);
    if (p > 0 || b > 0) rem.set(id, { plant: p, bud: b });
  }
  const bySpecies = new Map<string, Recipe[]>();
  for (const r of recipes) {
    const sp = speciesOfMap.get(r.a) ?? '';
    if (!sp || sp !== speciesOfMap.get(r.b)) continue;
    const list = bySpecies.get(sp) ?? [];
    list.push(r);
    bySpecies.set(sp, list);
  }
  for (const bed of beds) {
    const allCoords = bed.rows.flat();
    if (allCoords.length === 0) continue;
    let idx = 0;
    for (const [id, amt] of rem) {
      if (bed.allowed.length > 0 && !bed.allowed.includes(id)) continue;
      while (amt.plant > 0 && idx < allCoords.length) {
        out[allCoords[idx]!] = { id, stage: 'plant' };
        amt.plant -= 1;
        idx += 1;
      }
      while (amt.bud > 0 && idx < allCoords.length) {
        out[allCoords[idx]!] = { id, stage: 'bud' };
        amt.bud -= 1;
        idx += 1;
      }
    }
  }
  void bySpecies;
  return [out];
}
