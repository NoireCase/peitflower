import { flowers, quality } from './data';
import { isBreedingField } from './group-rules';
import { currentGroups, pendingGroups } from './inspection';
import type { Field, Formation, Garden, Group, Layout, Phase, Plant, Policy, Stage, Step } from './model';
import { fieldCode, neighbors, policyFor, recipeKey, speciesOf, usableRecipes } from './tasks';
import {
  allowsPartitionedMix,
  effectiveFormation,
  hasExplicitSpeciesScope,
  hasHardPolicy,
  parentGeometry,
  plantCellAllowsWithOverflow,
  policyAllowsItem,
  requiresStrictRows,
  validateFieldPartitionedMix,
} from './zones';

const FLOWER_META = new Map(flowers.map((f) => [f.id, f] as const));

export type FlowerQuality = ReturnType<typeof quality>;

/** 普通花：仅 quality(id) === 'base'（可持续采集，无采摘退化）。 */
export function isOrdinaryFlower(id: string): boolean {
  return quality(id) === 'base';
}

/** 高级花：blue / purple / gold（存在累计采摘退化风险，优先用于繁育）。 */
export function isAdvancedFlower(id: string): boolean {
  const q = quality(id);
  return q === 'blue' || q === 'purple' || q === 'gold';
}

export type ProductionFlowerStat = {
  id: string;
  species: string;
  color: string;
  quality: FlowerQuality;
  /** 布局中成熟株总数（含繁育亲本与非繁育生产株，每株只计一次）。 */
  matureTotal: number;
  /** 正在参与繁育（当前组/等待组/有效邻接亲本）的成熟株数量。 */
  breedingMature: number;
  /** 未参与繁育的成熟株数量（生产填充或独立暂放）。 */
  productionMature: number;
  /** 布局中花苞数量（不计入当前日产量）。 */
  budCount: number;
};

export type ProductionSummary = {
  /** 普通成熟花预计日产量（每株成熟 base 花每天 1 朵，不重复统计，不含花苞）。 */
  ordinaryDailyYield: number;
  /** 按品种+花色（普通品质）统计的日产量明细。 */
  ordinaryByFlower: ProductionFlowerStat[];
  /** 相对繁育基准新增的株数（未传 breedingLayout 时为非繁育株总数）。 */
  productionAddedCount: number;
  /** 非繁育的普通成熟株数量。 */
  productionOrdinaryMature: number;
  /** 非繁育的高级成熟株数量。 */
  productionAdvancedMature: number;
  /** 非繁育的花苞数量。 */
  productionBuds: number;
  /** 按当前库存与布局仍可安全补种的空格数，未计入让位。 */
  safeEmptyRemaining: number;
  breedingGroups: number;
  pendingGroups: number;
};

export type ProductionFillOptions = {
  phase: Phase;
  allowDefaultPartition: boolean;
  /** 候选方案的实际具体阵型（dense / channels / checker / rows）。 */
  concreteFormation?: Formation;
  /** 日常模式下允许保留的既有未触碰配方隔离/交替违规键。 */
  baseRuleViolationKeys?: ReadonlySet<string>;
  /** 可选缓存的基准当前组，避免重复调用 currentGroups。 */
  baseCur?: readonly Group[];
  /** 可选缓存的基准等待组，避免重复调用 pendingGroups。 */
  basePend?: readonly Group[];
};

export type ProductionFillResult = {
  layout: Layout;
  addedSteps: Step[];
  addedCount: number;
  usedFallback: boolean;
  /** Phase D 校验后缓存的 currentGroups，供调用方避免重复扫描。 */
  afterCur?: Group[];
};

type Point = { x: number; y: number };

function coordKey(x: number, y: number): string {
  return `${x},${y}`;
}

function parseKey(key: string): Point | null {
  const i = key.indexOf(',');
  if (i < 0) return null;
  const x = Number(key.slice(0, i));
  const y = Number(key.slice(i + 1));
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
  return { x, y };
}

function inField(f: Field, x: number, y: number): boolean {
  return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
}

function cloneLayout(layout: Layout): Layout {
  const out: Layout = {};
  for (const [k, pl] of Object.entries(layout)) {
    if (pl) out[k] = { id: pl.id, stage: pl.stage };
  }
  return out;
}

function safeNonNegInt(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.floor(v));
}

function pairLookupKey(a: string, b: string): string {
  return `${a}\u0000${b}`;
}

function buildRecipeMaps(g: Garden): {
  pairSet: Set<string>;
  selfSet: Set<string>;
} {
  const pairSet = new Set<string>();
  const selfSet = new Set<string>();
  for (const r of usableRecipes(g)) {
    pairSet.add(pairLookupKey(r.a, r.b));
    pairSet.add(pairLookupKey(r.b, r.a));
    if (r.a === r.b) selfSet.add(r.a);
  }
  return { pairSet, selfSet };
}

function collectBreedingParentKeys(
  g: Garden,
  layout: Layout,
  groups: readonly Group[],
  cur: readonly Group[],
  pend: readonly Group[],
  pairSet: ReadonlySet<string>,
): Set<string> {
  const parents = new Set<string>();
  for (const grp of groups) {
    if (layout[grp.a]) parents.add(grp.a);
    if (layout[grp.b]) parents.add(grp.b);
  }
  for (const grp of cur) {
    if (layout[grp.a]) parents.add(grp.a);
    if (layout[grp.b]) parents.add(grp.b);
  }
  for (const grp of pend) {
    if (layout[grp.a]) parents.add(grp.a);
    if (layout[grp.b]) parents.add(grp.b);
  }
  const rawDist = Number.isFinite(g.rules.distance) ? Math.floor(g.rules.distance) : 1;
  const d = Math.max(1, Math.min(4, rawDist));
  for (const [k, pl] of Object.entries(layout)) {
    if (!pl || (pl.stage !== 'plant' && pl.stage !== 'bud')) continue;
    const pt = parseKey(k);
    if (!pt) continue;
    let paired = false;
    for (let dy = -d; dy <= d && !paired; dy += 1) {
      for (let dx = -d; dx <= d; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const nk = coordKey(pt.x + dx, pt.y + dy);
        const other = layout[nk];
        if (!other || (other.stage !== 'plant' && other.stage !== 'bud')) continue;
        if (!pairSet.has(pairLookupKey(pl.id, other.id))) continue;
        if (!neighbors(g, k, nk)) continue;
        paired = true;
        parents.add(nk);
        break;
      }
    }
    if (paired) parents.add(k);
  }
  return parents;
}

function buildProtectedCells(
  g: Garden,
  layout: Layout,
  groups: readonly Group[],
  cur: readonly Group[],
  pend: readonly Group[],
  breedingParents: ReadonlySet<string>,
): Set<string> {
  const blocked = new Set<string>();
  for (const k of Object.keys(layout)) blocked.add(k);
  for (const k of g.locks) blocked.add(k);
  for (const k of Object.keys(g.tiles)) {
    const t = g.tiles[k];
    if (t === 'road' || t === 'block' || t === 'off' || t === 'reserve') blocked.add(k);
  }
  for (const grp of [...groups, ...cur, ...pend]) {
    blocked.add(grp.space);
  }
  const rawDist = Number.isFinite(g.rules.distance) ? Math.floor(g.rules.distance) : 1;
  const d = Math.max(1, Math.min(4, rawDist));
  for (const pKey of breedingParents) {
    const pt = parseKey(pKey);
    if (!pt) continue;
    for (let dy = -d; dy <= d; dy += 1) {
      for (let dx = -d; dx <= d; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const nk = coordKey(pt.x + dx, pt.y + dy);
        if (neighbors(g, nk, pKey) || neighbors(g, pKey, nk)) {
          blocked.add(nk);
        }
      }
    }
  }
  return blocked;
}

function strictRowViolationKeys(
  layout: Layout,
  cur: readonly Group[],
  pend: readonly Group[],
): Set<string> {
  const recipeAt = new Map<string, string>();
  const selfRecipe = new Map<string, boolean>();
  for (const grp of [...cur, ...pend]) {
    const pa = layout[grp.a];
    const pb = layout[grp.b];
    if (!pa || !pb) continue;
    const rid = recipeKey(pa.id, pb.id, grp.child);
    recipeAt.set(grp.a, rid);
    recipeAt.set(grp.b, rid);
    if (!selfRecipe.has(rid)) {
      const parentPart = rid.split('→')[0] ?? '';
      const pair = parentPart.split('×');
      selfRecipe.set(rid, pair.length === 2 && pair[0] === pair[1]);
    }
  }
  const out = new Set<string>();
  const keys = Object.keys(layout).sort((a, b) => {
    const pa = parseKey(a);
    const pb = parseKey(b);
    if (pa && pb) return pa.y - pb.y || pa.x - pb.x;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  let prevPt: Point | null = null;
  let lastBySpecies = new Map<string, { key: string; pt: Point; id: string; recipe: string }>();
  for (const leftKey of keys) {
    const pl = layout[leftKey];
    if (!pl) continue;
    const pt = parseKey(leftKey);
    if (!pt) continue;
    const contiguous = prevPt !== null && prevPt.y === pt.y && prevPt.x + 1 === pt.x;
    if (!contiguous) lastBySpecies = new Map();
    prevPt = pt;
    const sp = speciesOf(pl.id);
    const rl = recipeAt.get(leftKey);
    if (!rl) continue;
    const last = lastBySpecies.get(sp);
    if (last) {
      if (last.recipe !== rl) {
        out.add(`I|${last.key}|${leftKey}|${last.id}|${pl.id}|${last.recipe}|${rl}`);
      } else if (!selfRecipe.get(rl) && last.id === pl.id && last.pt.x + 1 === pt.x) {
        out.add(`A|${last.key}|${leftKey}|${rl}|${last.id}|${pl.id}`);
      }
    }
    lastBySpecies.set(sp, { key: leftKey, pt, id: pl.id, recipe: rl });
  }
  return out;
}

/**
 * 纯函数 Water-filling（动态均衡）分配器：
 * - 不设固定上限；
 * - 优先抬升当前总产量最低且仍有库存的花色；
 * - 某花色库存耗尽后自动退出，剩余容量继续分配给其他有库存的花色；
 * - 确保不因追求绝对平均而浪费可用容量。
 */
export function waterFillPlan(
  existingYields: Readonly<Record<string, number>>,
  availableStock: Readonly<Record<string, number>>,
  capacity: number,
): Record<string, number> {
  const cap = safeNonNegInt(capacity);
  const ids = [...new Set([...Object.keys(existingYields), ...Object.keys(availableStock)])].sort(
    (a, b) => a.localeCompare(b, 'zh-Hans-CN'),
  );
  const added: Record<string, number> = {};
  const stock: Record<string, number> = {};
  const base: Record<string, number> = {};
  for (const id of ids) {
    added[id] = 0;
    stock[id] = safeNonNegInt(availableStock[id]);
    base[id] = safeNonNegInt(existingYields[id]);
  }
  let remaining = cap;
  while (remaining > 0) {
    let minLevel = Number.POSITIVE_INFINITY;
    const active: string[] = [];
    for (const id of ids) {
      const rem = (stock[id] ?? 0) - (added[id] ?? 0);
      if (rem <= 0) continue;
      const lvl = (base[id] ?? 0) + (added[id] ?? 0);
      if (lvl < minLevel) {
        minLevel = lvl;
        active.length = 0;
        active.push(id);
      } else if (lvl === minLevel) {
        active.push(id);
      }
    }
    if (active.length === 0) break;

    let nextLevel = Number.POSITIVE_INFINITY;
    for (const id of ids) {
      const rem = (stock[id] ?? 0) - (added[id] ?? 0);
      if (rem <= 0) continue;
      const lvl = (base[id] ?? 0) + (added[id] ?? 0);
      if (lvl > minLevel && lvl < nextLevel) nextLevel = lvl;
    }

    let minRem = Number.POSITIVE_INFINITY;
    for (const id of active) {
      const rem = (stock[id] ?? 0) - (added[id] ?? 0);
      if (rem < minRem) minRem = rem;
    }

    const raiseCap = Math.min(minRem, Number.isFinite(nextLevel) ? nextLevel - minLevel : remaining);
    if (remaining >= active.length * raiseCap && raiseCap > 0) {
      for (const id of active) {
        added[id] = (added[id] ?? 0) + raiseCap;
      }
      remaining -= active.length * raiseCap;
    } else if (remaining >= active.length) {
      const q = Math.floor(remaining / active.length);
      for (const id of active) {
        added[id] = (added[id] ?? 0) + q;
      }
      remaining -= active.length * q;
    } else {
      for (let i = 0; i < remaining; i += 1) {
        const id = active[i]!;
        added[id] = (added[id] ?? 0) + 1;
      }
      remaining = 0;
    }
  }
  return added;
}

type FieldInfo = {
  index: number;
  field: Field;
  policy: Policy;
  code: string;
  effFm: Formation;
  strictFm: Formation;
  skipBlank: boolean;
  lockedMix: boolean;
  boundSpecies: string | null;
  emptyNonMix: boolean;
  safeCellIndices: number[];
};

type SafeCell = {
  index: number;
  key: string;
  x: number;
  y: number;
  fieldIndex: number;
  used: boolean;
  neighborSafeIndices: number[];
  zoneSpecies?: string;
  minParentDist: number;
};

function computeSafeCells(
  g: Garden,
  layout: Layout,
  groups: readonly Group[],
  cur: readonly Group[],
  pend: readonly Group[],
  breedingParents: ReadonlySet<string>,
  options: {
    allowDefaultPartition: boolean;
    concreteFormation?: Formation;
  },
): { fields: FieldInfo[]; cells: SafeCell[]; cellByKey: Map<string, number> } {
  const protectedCells = buildProtectedCells(g, layout, groups, cur, pend, breedingParents);
  const parentPoints: Point[] = [];
  for (const pk of breedingParents) {
    const pt = parseKey(pk);
    if (pt) parentPoints.push(pt);
  }
  const fields: FieldInfo[] = [];
  const cells: SafeCell[] = [];
  const cellByKey = new Map<string, number>();

  const existingSpeciesByField = new Map<string, Set<string>>();
  for (const [k, pl] of Object.entries(layout)) {
    const pt = parseKey(k);
    if (!pt) continue;
    const f = g.fields.find((fld) => inField(fld, pt.x, pt.y));
    if (!f) continue;
    const sp = speciesOf(pl.id);
    if (!sp) continue;
    let set = existingSpeciesByField.get(f.id);
    if (!set) {
      set = new Set<string>();
      existingSpeciesByField.set(f.id, set);
    }
    set.add(sp);
  }

  for (const f of g.fields) {
    if (f.locked || f.w <= 0 || f.h <= 0) continue;
    const policy = policyFor(g, f);
    if (!isBreedingField(policy)) continue;
    const code = fieldCode(g, f);
    const effFm = effectiveFormation(g, f, policy);
    const explicitTemplate =
      policy.template === 'rows' ||
      policy.template === 'channels' ||
      policy.template === 'checker' ||
      policy.template === 'dense' ||
      policy.template === 'rare';
    const strictFm: Formation = explicitTemplate
      ? effFm
      : options.concreteFormation && options.concreteFormation !== 'optimal'
        ? options.concreteFormation
        : effFm;
    const skipBlank = options.allowDefaultPartition && !hasExplicitSpeciesScope(f, policy) && !hasHardPolicy(policy);
    const spSet = existingSpeciesByField.get(f.id) ?? new Set<string>();
    const lockedMix = !policy.mix && spSet.size > 1;
    const boundSpecies = !policy.mix && spSet.size === 1 ? [...spSet][0]! : null;
    const emptyNonMix = !policy.mix && spSet.size === 0;
    const partition = lockedMix && allowsPartitionedMix(f, policy)
      ? validateFieldPartitionedMix(f, layout, [...groups, ...cur, ...pend]) : null;
    if (lockedMix && !partition?.ok) continue;

    const fieldIndex = fields.length;
    const safeCellIndices: number[] = [];
    for (let y = f.y; y < f.y + f.h; y += 1) {
      for (let x = f.x; x < f.x + f.w; x += 1) {
        const key = coordKey(x, y);
        if (protectedCells.has(key)) continue;
        if (!parentGeometry(f, policy, code, x, y, strictFm, skipBlank)) continue;
        if (!parentGeometry(f, policy, code, x, y, effFm, skipBlank)) continue;
        if (cellByKey.has(key)) continue;
        const zoneSpecies = partition?.ok
          ? partition.zones.find((z) => x - f.x >= z.startCol && x - f.x <= z.endCol)?.species : undefined;
        if (lockedMix && !zoneSpecies) continue;
        let minParentDist = 9999;
        for (const pp of parentPoints) {
          const dist = Math.abs(pp.x - x) + Math.abs(pp.y - y);
          if (dist < minParentDist) minParentDist = dist;
        }
        const idx = cells.length;
        cells.push({
          index: idx,
          key,
          x,
          y,
          fieldIndex,
          used: false,
          neighborSafeIndices: [],
          minParentDist,
          zoneSpecies,
        });
        cellByKey.set(key, idx);
        safeCellIndices.push(idx);
      }
    }
    fields.push({
      index: fieldIndex,
      field: f,
      policy,
      code,
      effFm,
      strictFm,
      skipBlank,
      lockedMix,
      boundSpecies,
      emptyNonMix,
      safeCellIndices,
    });
  }

  const rawDist = Number.isFinite(g.rules.distance) ? Math.floor(g.rules.distance) : 1;
  const d = Math.max(1, Math.min(4, rawDist));
  for (let i = 0; i < cells.length; i += 1) {
    const c = cells[i]!;
    for (let dy = -d; dy <= d; dy += 1) {
      for (let dx = -d; dx <= d; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const ni = cellByKey.get(coordKey(c.x + dx, c.y + dy));
        if (ni === undefined || ni === i) continue;
        const other = cells[ni]!;
        if (neighbors(g, c.key, other.key) || neighbors(g, other.key, c.key)) {
          c.neighborSafeIndices.push(ni);
        }
      }
    }
  }

  return { fields, cells, cellByKey };
}

/**
 * 统计当前布局的普通花日产量、生产填充与剩余安全空间。
 * 同一株成熟花无论是否参与繁育，只计一次日产量；花苞不计入日产量。
 */
export function summarizeProduction(
  g: Garden,
  layout: Layout,
  options?: { breedingLayout?: Layout; concreteFormation?: Formation; allowDefaultPartition?: boolean },
): ProductionSummary {
  const draft: Garden = { ...g, layout };
  const cur = currentGroups(draft);
  const pend = pendingGroups(draft, cur);
  const { pairSet } = buildRecipeMaps(g);
  const breedingParents = collectBreedingParentKeys(g, layout, cur, cur, pend, pairSet);

  const byFlower = new Map<string, ProductionFlowerStat>();
  let ordinaryDailyYield = 0;
  let productionOrdinaryMature = 0;
  let productionAdvancedMature = 0;
  let productionBuds = 0;
  let nonBreedingTotal = 0;

  for (const [k, pl] of Object.entries(layout)) {
    if (!pl) continue;
    const isParent = breedingParents.has(k);
    if (!isParent) nonBreedingTotal += 1;
    const q = quality(pl.id);
    if (pl.stage === 'plant') {
      if (q === 'base') {
        ordinaryDailyYield += 1;
        if (!isParent) productionOrdinaryMature += 1;
      } else if ((q === 'blue' || q === 'purple' || q === 'gold') && !isParent) {
        productionAdvancedMature += 1;
      }
    } else if (pl.stage === 'bud' && !isParent) {
      productionBuds += 1;
    }

    if (q === 'base') {
      let stat = byFlower.get(pl.id);
      if (!stat) {
        const meta = FLOWER_META.get(pl.id);
        stat = {
          id: pl.id,
          species: meta?.species ?? speciesOf(pl.id),
          color: meta?.color ?? pl.id,
          quality: q,
          matureTotal: 0,
          breedingMature: 0,
          productionMature: 0,
          budCount: 0,
        };
        byFlower.set(pl.id, stat);
      }
      if (pl.stage === 'plant') {
        stat.matureTotal += 1;
        if (isParent) stat.breedingMature += 1;
        else stat.productionMature += 1;
      } else if (pl.stage === 'bud') {
        stat.budCount += 1;
      }
    }
  }

  let productionAddedCount = nonBreedingTotal;
  if (options?.breedingLayout) {
    let extra = 0;
    for (const k of Object.keys(layout)) {
      if (!options.breedingLayout[k]) extra += 1;
    }
    productionAddedCount = extra;
  }

  const ordinaryByFlower = [...byFlower.values()].sort(
    (a, b) =>
      a.species.localeCompare(b.species, 'zh-Hans-CN') ||
      b.matureTotal - a.matureTotal ||
      a.id.localeCompare(b.id, 'zh-Hans-CN'),
  );

  // 同步模拟一次真实补种。几何空格中没有匹配库存、需要让位或会破坏配方的格子不算可补种。
  const possible = fillProductionLayout(g, layout, cur, {
    phase: 'daily',
    allowDefaultPartition: options?.allowDefaultPartition ?? false,
    concreteFormation: options?.concreteFormation,
    baseCur: cur,
    basePend: pend,
  });

  return {
    ordinaryDailyYield,
    ordinaryByFlower,
    productionAddedCount,
    productionOrdinaryMature,
    productionAdvancedMature,
    productionBuds,
    safeEmptyRemaining: possible.addedSteps.filter(s => s.kind === 'add' && s.to && !layout[s.to]).length,
    breedingGroups: cur.length,
    pendingGroups: pend.length,
  };
}

function qualityRank(id: string): number {
  const q = quality(id);
  if (q === 'gold') return 3;
  if (q === 'purple') return 2;
  if (q === 'blue') return 1;
  return 0;
}

/** 在繁育方案确定后、普通生产填充前安排金花。所有尝试只在副本上进行。 */
export function growGoldBuds(
  g: Garden, base: Layout, groups: readonly Group[], options: ProductionFillOptions,
): ProductionFillResult | undefined {
  const remaining = new Map<string, number>();
  for (const [id, row] of Object.entries(g.stock)) {
    if (row.bud && quality(id) === 'gold') remaining.set(id, row.bud);
  }
  for (const pl of Object.values(g.layout)) {
    if (pl.stage === 'bud' && quality(pl.id) === 'gold') remaining.set(pl.id, (remaining.get(pl.id) ?? 0) + 1);
  }
  if (!remaining.size) return;
  for (const pl of Object.values(base)) {
    if (pl.stage === 'bud' && remaining.has(pl.id)) remaining.set(pl.id, remaining.get(pl.id)! - 1);
  }
  if (![...remaining.values()].some(n => n > 0)) return;

  const draft = { ...g, layout: base };
  const cur = options.baseCur ?? currentGroups(draft);
  const pend = options.basePend ?? pendingGroups(draft, [...cur]);
  const all = [...groups, ...cur, ...pend];
  const { pairSet } = buildRecipeMaps(g);
  const protectedKeys = collectBreedingParentKeys(g, base, groups, cur, pend, pairSet);
  for (const group of all) protectedKeys.add(group.space);
  for (const k of g.locks) protectedKeys.add(k);

  // 未形成组的稀缺亲本也应保留，避免为育苗拆掉即将可用的图鉴或金花路线。
  const available = new Map<string, number>();
  for (const [id, row] of Object.entries(g.stock)) available.set(id, row.plant + row.bud);
  for (const p of Object.values(g.layout)) {
    if (p.stage === 'plant' || p.stage === 'bud') available.set(p.id, (available.get(p.id) ?? 0) + 1);
  }
  const required = new Map<string, number>();
  for (const r of usableRecipes(g)) {
    if (g.album.includes(r.child) && quality(r.child) !== 'gold') continue;
    if (available.get(r.b)) required.set(r.a, Math.max(required.get(r.a) ?? 0, r.a === r.b ? 2 : 1));
    if (available.get(r.a)) required.set(r.b, Math.max(required.get(r.b) ?? 0, r.a === r.b ? 2 : 1));
  }
  const layout = cloneLayout(base);
  const addedSteps: Step[] = [];
  const sites: Array<{ key: string; field: Field; policy: Policy; x: number; y: number; rank: number }> = [];
  for (const field of g.fields) {
    const policy = policyFor(g, field);
    if (field.locked || (policy.role !== 'nursery' && !isBreedingField(policy))) continue;
    for (let x = field.x; x < field.x + field.w; x++) {
      for (let y = field.y; y < field.y + field.h; y++) {
        const key = coordKey(x, y);
        const old = base[key];
        if (protectedKeys.has(key) || g.tiles[key] !== undefined) continue;
        if (old && (old.stage !== 'plant' || !isOrdinaryFlower(old.id) || policy.purposeLocked)) continue;
        sites.push({ key, field, policy, x, y, rank: old ? 2 : policy.role === 'nursery' ? 0 : 1 });
      }
    }
  }

  // 先用所有安全空位，再回收未配对的普通生产株。回收后仍归库存，保留后续繁育资格。
  let addedCount = 0;
  for (const { key, field, policy, x, y } of sites.sort((a, b) => a.rank - b.rank)) {
    if (!remaining.size) break;
    for (const [id, n] of remaining) {
      if (n <= 0) continue;
      if (!plantCellAllowsWithOverflow(g, field, policy, fieldCode(g, field), x, y, id, options.allowDefaultPartition)) continue;
      const old = layout[key];
      if (old && (available.get(old.id) ?? 0) <= (required.get(old.id) ?? 0)) continue;
      const plant: Plant = { id, stage: 'bud' };
      const conflict = Object.entries(layout).some(([k, other]) => {
        if (k === key) return false;
        if (!policy.mix && !allowsPartitionedMix(field, policy) && speciesOf(id) !== speciesOf(other.id)) {
          const pt = parseKey(k);
          if (pt && pt.x >= field.x && pt.x < field.x + field.w && pt.y >= field.y && pt.y < field.y + field.h) return true;
        }
        return (pairSet.has(pairLookupKey(id, other.id)) || (g.rules.isolate && protectedKeys.has(k))) && neighbors(g, key, k);
      });
      if (conflict) continue;
      layout[key] = plant;
      if (allowsPartitionedMix(field, policy) && !validateFieldPartitionedMix(field, layout, all).ok) {
        if (old) layout[key] = old;
        else delete layout[key];
        continue;
      }
      if (old) available.set(old.id, (available.get(old.id) ?? 0) - 1);
      if (old) addedSteps.push({ kind: 'remove', from: key, plant: old, reason: '普通生产花为金花育苗让位' });
      addedSteps.push({ kind: 'add', to: key, plant, reason: '金花花苞优先育苗' });
      if (n === 1) remaining.delete(id);
      else remaining.set(id, n - 1);
      addedCount++;
      break;
    }
  }
  if (!addedCount) return;
  const after = { ...g, layout };
  const afterCur = currentGroups(after);
  const afterPend = pendingGroups(after, afterCur);
  if (JSON.stringify([cur, pend]) !== JSON.stringify([afterCur, afterPend])) return;
  return { layout, addedSteps, addedCount, usedFallback: false, afterCur };
}

export function fillProductionLayout(
  g: Garden, layout: Layout, groups: readonly Group[], options: ProductionFillOptions,
): ProductionFillResult {
  const gold = growGoldBuds(g, layout, groups, options);
  const fill = fillRemaining(g, gold?.layout ?? layout, groups, options);
  if (!gold) return fill;
  if (fill.usedFallback) return gold;
  return { ...fill, addedCount: gold.addedCount + fill.addedCount,
    addedSteps: [...gold.addedSteps, ...fill.addedSteps] };
}

function fillRemaining(
  g: Garden,
  baseLayout: Layout,
  baseGroups: readonly Group[],
  options: ProductionFillOptions,
): ProductionFillResult {
  const baseDraft: Garden = { ...g, layout: baseLayout };
  const baseCur = options.baseCur ? options.baseCur : currentGroups(baseDraft);
  const basePend = options.basePend ? options.basePend : pendingGroups(baseDraft, [...baseCur]);
  const { pairSet, selfSet } = buildRecipeMaps(g);
  const breedingParents = collectBreedingParentKeys(g, baseLayout, baseGroups, baseCur, basePend, pairSet);

  // 计算可用剩余库存（仅 plant / bud；不触碰 seed / seedling）
  const totalOwned = new Map<string, { plant: number; bud: number }>();
  const ensureOwned = (id: string): { plant: number; bud: number } => {
    let rec = totalOwned.get(id);
    if (!rec) {
      rec = { plant: 0, bud: 0 };
      totalOwned.set(id, rec);
    }
    return rec;
  };
  for (const [id, row] of Object.entries(g.stock)) {
    if (!row) continue;
    const rec = ensureOwned(id);
    rec.plant += safeNonNegInt(row.plant);
    rec.bud += safeNonNegInt(row.bud);
  }
  for (const pl of Object.values(g.layout)) {
    if (!pl || (pl.stage !== 'plant' && pl.stage !== 'bud')) continue;
    ensureOwned(pl.id)[pl.stage] += 1;
  }

  const placedNow = new Map<string, { plant: number; bud: number }>();
  const ensurePlaced = (id: string): { plant: number; bud: number } => {
    let rec = placedNow.get(id);
    if (!rec) {
      rec = { plant: 0, bud: 0 };
      placedNow.set(id, rec);
    }
    return rec;
  };
  for (const pl of Object.values(baseLayout)) {
    if (!pl || (pl.stage !== 'plant' && pl.stage !== 'bud')) continue;
    ensurePlaced(pl.id)[pl.stage] += 1;
  }

  const remStock = new Map<string, { plant: number; bud: number }>();
  let totalRemPB = 0;
  for (const [id, owned] of totalOwned) {
    const used = placedNow.get(id);
    const plant = Math.max(0, owned.plant - (used?.plant ?? 0));
    const bud = Math.max(0, owned.bud - (used?.bud ?? 0));
    if (plant > 0 || bud > 0) {
      remStock.set(id, { plant, bud });
      totalRemPB += plant + bud;
    }
  }
  if (totalRemPB === 0) {
    return { layout: cloneLayout(baseLayout), addedSteps: [], addedCount: 0, usedFallback: false };
  }

  const { fields, cells } = computeSafeCells(g, baseLayout, baseGroups, baseCur, basePend, breedingParents, {
    allowDefaultPartition: options.allowDefaultPartition,
    concreteFormation: options.concreteFormation,
  });
  if (cells.length === 0 && !g.fields.some(f => allowsPartitionedMix(f, policyFor(g, f)))) {
    return { layout: cloneLayout(baseLayout), addedSteps: [], addedCount: 0, usedFallback: false };
  }

  const allRemIds = [...remStock.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  const workLayout = cloneLayout(baseLayout);

  // 统计当前成熟产量 / 现存总株数（用于 Water-filling）
  const yieldOrdById = new Map<string, number>();
  const matureAdvById = new Map<string, number>();
  const totalWithBudById = new Map<string, number>();
  for (const pl of Object.values(workLayout)) {
    if (!pl) continue;
    if (pl.stage === 'plant') {
      if (isOrdinaryFlower(pl.id)) yieldOrdById.set(pl.id, (yieldOrdById.get(pl.id) ?? 0) + 1);
      else if (isAdvancedFlower(pl.id)) matureAdvById.set(pl.id, (matureAdvById.get(pl.id) ?? 0) + 1);
      totalWithBudById.set(pl.id, (totalWithBudById.get(pl.id) ?? 0) + 1);
    } else if (pl.stage === 'bud') {
      totalWithBudById.set(pl.id, (totalWithBudById.get(pl.id) ?? 0) + 1);
    }
  }

  // 预计算每个安全格允许哪些剩余花色（静态政策/模板/区域过滤）
  const cellAllowsId: boolean[][] = allRemIds.map(() => new Array<boolean>(cells.length).fill(false));
  const idIndex = new Map<string, number>();
  allRemIds.forEach((id, idx) => idIndex.set(id, idx));

  const rawDist = Number.isFinite(g.rules.distance) ? Math.floor(g.rules.distance) : 1;
  const d = Math.max(1, Math.min(4, rawDist));

  // 检查是否与既有 baseLayout 中的花株形成配方邻居（理论上一旦保护了 breedingParents，
  // 只剩未配对花株可能在此，但仍需防止与落单旧株意外配对！）
  const hasBaseRecipeNeighbor = (cell: SafeCell, id: string): boolean => {
    for (let dy = -d; dy <= d; dy += 1) {
      for (let dx = -d; dx <= d; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const nk = coordKey(cell.x + dx, cell.y + dy);
        const other = baseLayout[nk];
        if (!other || (other.stage !== 'plant' && other.stage !== 'bud')) continue;
        if (!pairSet.has(pairLookupKey(id, other.id))) continue;
        if (neighbors(g, cell.key, nk) || neighbors(g, nk, cell.key)) return true;
      }
    }
    return false;
  };

  for (let ii = 0; ii < allRemIds.length; ii += 1) {
    const id = allRemIds[ii]!;
    const sp = speciesOf(id);
    const arr = cellAllowsId[ii]!;
    for (let ci = 0; ci < cells.length; ci += 1) {
      const cell = cells[ci]!;
      const fi = fields[cell.fieldIndex]!;
      if (cell.zoneSpecies && cell.zoneSpecies !== sp) continue;
      if (!fi.policy.mix && fi.boundSpecies !== null && fi.boundSpecies !== sp) continue;
      if (!policyAllowsItem(fi.policy, id)) continue;
      if (!plantCellAllowsWithOverflow(g, fi.field, fi.policy, fi.code, cell.x, cell.y, id, options.allowDefaultPartition, fi.effFm)) {
        continue;
      }
      if (hasBaseRecipeNeighbor(cell, id)) continue;
      arr[ci] = true;
    }
  }

  // Phase A：为完全空闲的非混种田块智能分配品种（需求匹配 + 局部交换）
  const emptyNonMixFields = fields.filter((fi) => fi.emptyNonMix && fi.safeCellIndices.length > 0);
  if (emptyNonMixFields.length > 0) {
    const ordStockBySp = new Map<string, number>();
    const totalStockBySp = new Map<string, number>();
    const minOrdYieldBySp = new Map<string, number>();
    for (const id of allRemIds) {
      const sp = speciesOf(id);
      if (!sp) continue;
      const rec = remStock.get(id)!;
      if (isOrdinaryFlower(id) && rec.plant > 0) {
        ordStockBySp.set(sp, (ordStockBySp.get(sp) ?? 0) + rec.plant);
        const y = yieldOrdById.get(id) ?? 0;
        const prev = minOrdYieldBySp.get(sp);
        if (prev === undefined || y < prev) minOrdYieldBySp.set(sp, y);
      }
      totalStockBySp.set(sp, (totalStockBySp.get(sp) ?? 0) + rec.plant + rec.bud);
    }

    const fieldSpCap = new Map<string, number>();
    const keyFS = (fiIdx: number, sp: string): string => `${fiIdx}\u0000${sp}`;
    const alreadyCapBySp = new Map<string, number>();

    for (const fi of fields) {
      if (fi.boundSpecies === null) continue;
      const sp = fi.boundSpecies;
      let usable = 0;
      for (const ci of fi.safeCellIndices) {
        if (allRemIds.some((id, ii) => speciesOf(id) === sp && cellAllowsId[ii]![ci])) {
          usable += 1;
        }
      }
      alreadyCapBySp.set(sp, (alreadyCapBySp.get(sp) ?? 0) + usable);
    }

    const fieldEligibleSp: string[][] = emptyNonMixFields.map((fi) => {
      const set = new Set<string>();
      for (let ii = 0; ii < allRemIds.length; ii += 1) {
        const id = allRemIds[ii]!;
        const sp = speciesOf(id);
        if (!sp) continue;
        let cnt = 0;
        for (const ci of fi.safeCellIndices) {
          if (cellAllowsId[ii]![ci]) cnt += 1;
        }
        if (cnt > 0) set.add(sp);
      }
      for (const sp of set) {
        let union = 0;
        for (const ci of fi.safeCellIndices) {
          if (allRemIds.some((id, ii) => speciesOf(id) === sp && cellAllowsId[ii]![ci])) union += 1;
        }
        fieldSpCap.set(keyFS(fi.index, sp), union);
      }
      return [...set].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    });

    const unmetOrd = new Map<string, number>();
    const unmetTot = new Map<string, number>();
    for (const sp of totalStockBySp.keys()) {
      const alr = alreadyCapBySp.get(sp) ?? 0;
      unmetOrd.set(sp, Math.max(0, (ordStockBySp.get(sp) ?? 0) - alr));
      unmetTot.set(sp, Math.max(0, (totalStockBySp.get(sp) ?? 0) - alr));
    }

    const orderIdx = emptyNonMixFields.map((_, i) => i).sort((a, b) => {
      const ea = fieldEligibleSp[a]!.length;
      const eb = fieldEligibleSp[b]!.length;
      if (ea !== eb) return ea - eb;
      const ca = emptyNonMixFields[a]!.safeCellIndices.length;
      const cb = emptyNonMixFields[b]!.safeCellIndices.length;
      if (ca !== cb) return cb - ca;
      return emptyNonMixFields[a]!.field.y - emptyNonMixFields[b]!.field.y || emptyNonMixFields[a]!.field.x - emptyNonMixFields[b]!.field.x;
    });

    const assigned = new Array<string | null>(emptyNonMixFields.length).fill(null);
    for (const oi of orderIdx) {
      const fi = emptyNonMixFields[oi]!;
      const elig = fieldEligibleSp[oi]!;
      if (elig.length === 0) continue;
      let pick: string | null = null;
      let pickScore: number[] = [];
      for (const sp of elig) {
        const cap = fieldSpCap.get(keyFS(fi.index, sp)) ?? 0;
        const uOrd = unmetOrd.get(sp) ?? 0;
        const uTot = unmetTot.get(sp) ?? 0;
        const fitOrd = Math.min(uOrd, cap);
        const fitTot = Math.min(uTot, cap);
        const minY = -(minOrdYieldBySp.get(sp) ?? 9999);
        const waste = -(cap - (fitOrd > 0 ? fitOrd : fitTot));
        const sc = [fitOrd > 0 ? 1 : 0, fitOrd, fitTot, minY, waste];
        const better =
          pick === null ||
          sc.some((v, idx) => v !== pickScore[idx] && (sc.slice(0, idx).every((p, j) => p === pickScore[j]) ? v > pickScore[idx]! : false)) ||
          (sc.every((v, idx) => v === pickScore[idx]) && sp.localeCompare(pick, 'zh-Hans-CN') < 0);
        if (better) {
          pick = sp;
          pickScore = sc;
        }
      }
      if (pick) {
        assigned[oi] = pick;
        const cap = fieldSpCap.get(keyFS(fi.index, pick)) ?? 0;
        unmetOrd.set(pick, Math.max(0, (unmetOrd.get(pick) ?? 0) - cap));
        unmetTot.set(pick, Math.max(0, (unmetTot.get(pick) ?? 0) - cap));
      }
    }

    // 局部交换优化空非混种田块分配
    const evalAssignment = (): [number, number] => {
      const capBySp = new Map<string, number>(alreadyCapBySp);
      for (let i = 0; i < emptyNonMixFields.length; i += 1) {
        const sp = assigned[i];
        if (!sp) continue;
        const cap = fieldSpCap.get(keyFS(emptyNonMixFields[i]!.index, sp)) ?? 0;
        capBySp.set(sp, (capBySp.get(sp) ?? 0) + cap);
      }
      let ordFit = 0;
      let totFit = 0;
      for (const [sp, tot] of totalStockBySp) {
        const cap = capBySp.get(sp) ?? 0;
        ordFit += Math.min(ordStockBySp.get(sp) ?? 0, cap);
        totFit += Math.min(tot, cap);
      }
      return [ordFit, totFit];
    };
    if (emptyNonMixFields.length >= 2) {
      let bestScore = evalAssignment();
      let improved = true;
      let guard = 0;
      while (improved && guard < 16) {
        guard += 1;
        improved = false;
        for (let i = 0; i < emptyNonMixFields.length; i += 1) {
          for (let j = i + 1; j < emptyNonMixFields.length; j += 1) {
            const sa = assigned[i];
            const sb = assigned[j];
            if (sa === sb) continue;
            if (sb !== null && !fieldEligibleSp[i]!.includes(sb)) continue;
            if (sa !== null && !fieldEligibleSp[j]!.includes(sa)) continue;
            assigned[i] = sb;
            assigned[j] = sa;
            const sc = evalAssignment();
            if (sc[0] > bestScore[0] || (sc[0] === bestScore[0] && sc[1] > bestScore[1])) {
              bestScore = sc;
              improved = true;
            } else {
              assigned[i] = sa;
              assigned[j] = sb;
            }
          }
        }
      }
    }

    for (let i = 0; i < emptyNonMixFields.length; i += 1) {
      const fi = emptyNonMixFields[i]!;
      const sp = assigned[i];
      if (!sp) continue;
      fi.boundSpecies = sp;
      for (let ii = 0; ii < allRemIds.length; ii += 1) {
        if (speciesOf(allRemIds[ii]!) === sp) continue;
        const arr = cellAllowsId[ii]!;
        for (const ci of fi.safeCellIndices) arr[ci] = false;
      }
    }
  }

  // 动态邻接禁用计数：O(1) 判定任意 (cell, flowerId) 是否仍与已放置花株安全无杂交
  const blockedCount: number[][] = allRemIds.map(() => new Array<number>(cells.length).fill(0));
  const sameIdAdjCount: number[][] = allRemIds.map(() => new Array<number>(cells.length).fill(0));
  const compatPairsById: number[][] = allRemIds.map((id) => {
    const list: number[] = [];
    for (let j = 0; j < allRemIds.length; j += 1) {
      if (pairSet.has(pairLookupKey(id, allRemIds[j]!))) list.push(j);
    }
    return list;
  });

  const isCompatible = (ii: number, ci: number): boolean => {
    const cell = cells[ci]!;
    if (cell.used) return false;
    if (!cellAllowsId[ii]![ci]) return false;
    if (blockedCount[ii]![ci]! > 0) return false;
    const fi = fields[cell.fieldIndex]!;
    if (!fi.policy.mix && fi.boundSpecies !== null && fi.boundSpecies !== speciesOf(allRemIds[ii]!)) {
      return false;
    }
    return true;
  };

  const addedSteps: Step[] = [];

  const placeAt = (ii: number, ci: number, stage: Stage, reason: string): void => {
    const id = allRemIds[ii]!;
    const cell = cells[ci]!;
    const fi = fields[cell.fieldIndex]!;
    cell.used = true;
    workLayout[cell.key] = { id, stage };
    const rec = remStock.get(id)!;
    if (stage === 'plant') {
      rec.plant = Math.max(0, rec.plant - 1);
      if (isOrdinaryFlower(id)) yieldOrdById.set(id, (yieldOrdById.get(id) ?? 0) + 1);
      else if (isAdvancedFlower(id)) matureAdvById.set(id, (matureAdvById.get(id) ?? 0) + 1);
    } else {
      rec.bud = Math.max(0, rec.bud - 1);
    }
    totalWithBudById.set(id, (totalWithBudById.get(id) ?? 0) + 1);
    addedSteps.push({ kind: 'add', to: cell.key, plant: { id, stage }, reason });

    if (!fi.lockedMix && !fi.policy.mix && fi.boundSpecies === null) {
      const sp = speciesOf(id);
      fi.boundSpecies = sp;
      for (let oi = 0; oi < allRemIds.length; oi += 1) {
        if (speciesOf(allRemIds[oi]!) === sp) continue;
        const arr = cellAllowsId[oi]!;
        for (const fci of fi.safeCellIndices) arr[fci] = false;
      }
    }

    const compatPartners = compatPairsById[ii]!;
    for (const ni of cell.neighborSafeIndices) {
      if (cells[ni]!.used) continue;
      for (const pi of compatPartners) {
        blockedCount[pi]![ni] = blockedCount[pi]![ni]! + 1;
      }
      sameIdAdjCount[ii]![ni] = sameIdAdjCount[ii]![ni]! + 1;
    }
  };

  // 通用分层动态均衡填充器（支持 ordinary mature / advanced mature / buds）
  const runTier = (
    tierIds: number[],
    stage: 'plant' | 'bud',
    getLevel: (id: string) => number,
    tiePriority: (id: string) => number,
    reasonFor: (id: string) => string,
  ): void => {
    const active = tierIds.filter((ii) => {
      const rec = remStock.get(allRemIds[ii]!);
      return rec !== undefined && (stage === 'plant' ? rec.plant : rec.bud) > 0;
    });
    if (active.length === 0) return;

    // 复用每个可用格的候选计数数组，避免每步重复扫描无关组合
    const candCells = new Map<number, number[]>();
    for (const ii of active) {
      const list: number[] = [];
      for (let ci = 0; ci < cells.length; ci += 1) {
        if (isCompatible(ii, ci)) list.push(ci);
      }
      if (list.length > 0) candCells.set(ii, list);
    }

    while (candCells.size > 0) {
      let bestIdIdx = -1;
      let bestLevel = Number.POSITIVE_INFINITY;
      let bestTie = Number.NEGATIVE_INFINITY;
      let bestCompat = Number.POSITIVE_INFINITY;
      let bestList: number[] = [];

      for (const [ii, rawList] of candCells) {
        const id = allRemIds[ii]!;
        const rec = remStock.get(id)!;
        const left = stage === 'plant' ? rec.plant : rec.bud;
        if (left <= 0) {
          candCells.delete(ii);
          continue;
        }
        const filtered = rawList.filter((ci) => isCompatible(ii, ci));
        if (filtered.length === 0) {
          candCells.delete(ii);
          continue;
        }
        candCells.set(ii, filtered);
        const lvl = getLevel(id);
        const tp = tiePriority(id);
        const compat = filtered.length;
        const better =
          bestIdIdx < 0 ||
          lvl < bestLevel ||
          (lvl === bestLevel && tp > bestTie) ||
          (lvl === bestLevel && tp === bestTie && compat < bestCompat) ||
          (lvl === bestLevel && tp === bestTie && compat === bestCompat && id.localeCompare(allRemIds[bestIdIdx]!, 'zh-Hans-CN') < 0);
        if (better) {
          bestIdIdx = ii;
          bestLevel = lvl;
          bestTie = tp;
          bestCompat = compat;
          bestList = filtered;
        }
      }

      if (bestIdIdx < 0 || bestList.length === 0) break;
      const bestId = allRemIds[bestIdIdx]!;
      const bestIsSelf = selfSet.has(bestId);

      // 挑选最适合落位的安全格：
      // 1. 优先专用/已绑定单品种田（把 mix:true 灵活田留给其他花色）；
      // 2. 若无自交配方，优先紧邻同色生产株（聚拢排版减少边界浪费）；
      // 3. 优先其他候选花色较少可用的格子（MRV 避免大范围占住稀缺位）；
      // 4. 优先远离繁育亲本；5. 确定性坐标顺序。
      let bestCellIdx = -1;
      if (bestList.length === 1) {
        bestCellIdx = bestList[0]!;
      } else {
        const otherActiveIds: number[] = [];
        if (candCells.size > 1) {
          for (const oi of candCells.keys()) {
            if (oi !== bestIdIdx) otherActiveIds.push(oi);
          }
        }
        let bestCellScore: [number, number, number, number, number, number] = [-1, -1, -1, -1, -1, -1];
        for (const ci of bestList) {
          const cell = cells[ci]!;
          const fi = fields[cell.fieldIndex]!;
          const dedicatedScore = !fi.policy.mix ? 1 : 0;
          const clusterScore = !bestIsSelf && sameIdAdjCount[bestIdIdx]![ci]! > 0 ? 1 : 0;
          let otherCompetitors = 0;
          for (let ai = 0; ai < otherActiveIds.length; ai += 1) {
            if (isCompatible(otherActiveIds[ai]!, ci)) otherCompetitors += 1;
          }
          const mrvScore = -otherCompetitors;
          // 可分区混种的田块将同品种生产花聚拢在既有亲本分区旁（仍严格避开保护格），
          // 将田块远端保留为整块连续空白区，供 Phase E 按两列隔离带引入其他品种。
          const distScore = allowsPartitionedMix(fi.field, fi.policy) ? -cell.minParentDist : cell.minParentDist;
          const sc: [number, number, number, number, number, number] = [
            dedicatedScore,
            clusterScore,
            mrvScore,
            distScore,
            -cell.y,
            -cell.x,
          ];
          if (bestCellIdx < 0) {
            bestCellIdx = ci;
            bestCellScore = sc;
            continue;
          }
          for (let k = 0; k < sc.length; k += 1) {
            if (sc[k]! !== bestCellScore[k]!) {
              if (sc[k]! > bestCellScore[k]!) {
                bestCellIdx = ci;
                bestCellScore = sc;
              }
              break;
            }
          }
        }
      }

      if (bestCellIdx < 0) {
        candCells.delete(bestIdIdx);
        continue;
      }
      placeAt(bestIdIdx, bestCellIdx, stage, reasonFor(bestId));
    }
  };

  const ordIds = allRemIds.map((id, i) => (isOrdinaryFlower(id) ? i : -1)).filter((i) => i >= 0);
  const advIds = allRemIds.map((id, i) => (isAdvancedFlower(id) ? i : -1)).filter((i) => i >= 0);

  // Tier 1：普通成熟花动态均衡（Water-filling）
  runTier(
    ordIds,
    'plant',
    (id) => yieldOrdById.get(id) ?? 0,
    () => 0,
    (id) => `染色生产补种：${id}（成熟株，安全空位动态均衡）`,
  );

  // Tier 2a：高级成熟花（不浪费剩余安全空地，优先级低于繁育与普通花生产）
  runTier(
    advIds,
    'plant',
    (id) => matureAdvById.get(id) ?? 0,
    (id) => qualityRank(id),
    (id) => `闲置空位补种：${id}（高级成熟株，不影响繁育）`,
  );

  // Tier 2b：普通花苞 → 高级花苞（严格通过成熟后不触发杂交校验）
  runTier(
    ordIds,
    'bud',
    (id) => totalWithBudById.get(id) ?? 0,
    () => 0,
    (id) => `闲置空位补种：${id}（花苞，成熟后亦不干扰繁育）`,
  );
  runTier(
    advIds,
    'bud',
    (id) => totalWithBudById.get(id) ?? 0,
    (id) => qualityRank(id),
    (id) => `闲置空位补种：${id}（高级花苞，成熟后亦不干扰繁育）`,
  );

  // Phase E：不同花种分区混种（仅限系统默认单品种普通繁育田，相邻不同品种间严格保留至少两列贯穿整田高度的完整空地）。
  // 先完成同品种繁育与同品种生产填充，仅在仍有剩余库存且产生真实净收益时启用。
  const prePartLayout = cloneLayout(workLayout);
  const prePartStepCount = addedSteps.length;
  const partTouchedFieldIds = new Set<string>();
  const remLeftNow = (): boolean => {
    for (const rec of remStock.values()) {
      if (rec.plant > 0 || rec.bud > 0) return true;
    }
    return false;
  };
  if (remLeftNow()) {
    const protectedAll = buildProtectedCells(g, baseLayout, baseGroups, baseCur, basePend, breedingParents);
    const allGroupsForPart = [...baseGroups, ...baseCur, ...basePend];
    const hasWorkRecipeNeighbor = (x: number, y: number, id: string): boolean => {
      const ck = coordKey(x, y);
      for (let dy = -d; dy <= d; dy += 1) {
        for (let dx = -d; dx <= d; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nk = coordKey(x + dx, y + dy);
          const other = workLayout[nk];
          if (!other || (other.stage !== 'plant' && other.stage !== 'bud')) continue;
          if (!pairSet.has(pairLookupKey(id, other.id))) continue;
          if (neighbors(g, ck, nk) || neighbors(g, nk, ck)) return true;
        }
      }
      return false;
    };

    const placePartCell = (
      fi: Field,
      x: number,
      y: number,
      id: string,
      stage: 'plant' | 'bud',
      reason: string,
    ): void => {
      const key = coordKey(x, y);
      workLayout[key] = { id, stage };
      const rec = remStock.get(id)!;
      if (stage === 'plant') {
        rec.plant = Math.max(0, rec.plant - 1);
        if (isOrdinaryFlower(id)) yieldOrdById.set(id, (yieldOrdById.get(id) ?? 0) + 1);
        else if (isAdvancedFlower(id)) matureAdvById.set(id, (matureAdvById.get(id) ?? 0) + 1);
      } else {
        rec.bud = Math.max(0, rec.bud - 1);
      }
      totalWithBudById.set(id, (totalWithBudById.get(id) ?? 0) + 1);
      addedSteps.push({ kind: 'add', to: key, plant: { id, stage }, reason });
      partTouchedFieldIds.add(fi.id);
    };

    const partFields = g.fields
      .map((field) => {
        const policy = policyFor(g, field);
        const code = fieldCode(g, field);
        const effFm = effectiveFormation(g, field, policy);
        const explicitTemplate =
          policy.template === 'rows' ||
          policy.template === 'channels' ||
          policy.template === 'checker' ||
          policy.template === 'dense' ||
          policy.template === 'rare';
        const strictFm: Formation = explicitTemplate
          ? effFm
          : options.concreteFormation && options.concreteFormation !== 'optimal'
            ? options.concreteFormation
            : effFm;
        const skipBlank =
          options.allowDefaultPartition && !hasExplicitSpeciesScope(field, policy) && !hasHardPolicy(policy);
        return { field, policy, code, effFm, strictFm, skipBlank };
      })
      .filter((item) => allowsPartitionedMix(item.field, item.policy));

    type PartSeg = {
      fi: (typeof partFields)[number];
      segL: number;
      segR: number;
      fromRight: boolean;
      existingSpecies: Set<string>;
    };
    const segments: PartSeg[] = [];

    const canPlacePartAt = (
      fi: (typeof partFields)[number],
      x: number,
      y: number,
      id: string,
    ): boolean => {
      const k = coordKey(x, y);
      if (workLayout[k] || protectedAll.has(k)) return false;
      if (!parentGeometry(fi.field, fi.policy, fi.code, x, y, fi.strictFm, fi.skipBlank)) return false;
      if (!parentGeometry(fi.field, fi.policy, fi.code, x, y, fi.effFm, fi.skipBlank)) return false;
      if (!policyAllowsItem(fi.policy, id)) return false;
      if (!plantCellAllowsWithOverflow(g, fi.field, fi.policy, fi.code, x, y, id, options.allowDefaultPartition, fi.effFm)) {
        return false;
      }
      if (hasWorkRecipeNeighbor(x, y, id)) return false;
      return true;
    };

    // 先为既有已分区田块补充各自分区内的同品种空位（不侵入隔离列）
    for (const fi of partFields) {
      const check = validateFieldPartitionedMix(fi.field, workLayout, allGroupsForPart);
      if (!check.ok || check.zones.length === 0) continue;
      if (check.zones.length >= 2) {
        for (const zone of check.zones) {
          const spIds = allRemIds.filter((id) => speciesOf(id) === zone.species);
          if (spIds.length === 0) continue;
          for (const [tierIds, st] of [
            [spIds.filter((id) => isOrdinaryFlower(id)), 'plant'],
            [spIds.filter((id) => isAdvancedFlower(id)), 'plant'],
            [spIds.filter((id) => isOrdinaryFlower(id)), 'bud'],
            [spIds.filter((id) => isAdvancedFlower(id)), 'bud'],
          ] as const) {
            if (tierIds.length === 0) continue;
            for (let lx = zone.startCol; lx <= zone.endCol; lx += 1) {
              for (let ly = 0; ly < fi.field.h; ly += 1) {
                const x = fi.field.x + lx;
                const y = fi.field.y + ly;
                let pick: string | null = null;
                let bestLvl = Number.POSITIVE_INFINITY;
                for (const id of tierIds) {
                  const rec = remStock.get(id);
                  if (!rec || (st === 'plant' ? rec.plant : rec.bud) <= 0) continue;
                  if (!canPlacePartAt(fi, x, y, id)) continue;
                  const lvl =
                    st === 'plant'
                      ? isOrdinaryFlower(id)
                        ? (yieldOrdById.get(id) ?? 0)
                        : (matureAdvById.get(id) ?? 0)
                      : (totalWithBudById.get(id) ?? 0);
                  if (lvl < bestLvl || (lvl === bestLvl && pick !== null && id.localeCompare(pick, 'zh-Hans-CN') < 0)) {
                    bestLvl = lvl;
                    pick = id;
                  }
                }
                if (pick) {
                  placePartCell(
                    fi.field,
                    x,
                    y,
                    pick,
                    st,
                    `分区混种补种：${pick}（同品种分区内安全空位）`,
                  );
                }
              }
            }
          }
        }
      }

      // 构建严格留出两列完整空地的可用连续空白列段
      // 同时保护所有繁育亲本邻接格（即便 findPhysicalGroups 切换生花位，隔离带仍保持至少两列完整空地）。
      const usedCols = new Array<boolean>(fi.field.w).fill(false);
      for (let lx = 0; lx < fi.field.w; lx += 1) {
        if (fi.policy.gap > 0 && lx === fi.field.w - 1) {
          usedCols[lx] = true;
          continue;
        }
        for (let ly = 0; ly < fi.field.h; ly += 1) {
          const k = coordKey(fi.field.x + lx, fi.field.y + ly);
          if (workLayout[k] || g.locks.includes(k) || protectedAll.has(k)) {
            usedCols[lx] = true;
            break;
          }
        }
      }
      for (const grp of allGroupsForPart) {
        const spt = parseKey(grp.space);
        if (!spt || !inField(fi.field, spt.x, spt.y)) continue;
        usedCols[spt.x - fi.field.x] = true;
      }
      const existingSpecies = new Set(check.zones.map((z) => z.species));
      let lx = 0;
      while (lx < fi.field.w) {
        if (usedCols[lx]) {
          lx += 1;
          continue;
        }
        const runL = lx;
        while (lx < fi.field.w && !usedCols[lx]) lx += 1;
        const runR = lx - 1;
        const hasLeft = runL > 0 && usedCols.slice(0, runL).some(Boolean);
        const hasRight = runR < fi.field.w - 1 && usedCols.slice(runR + 1).some(Boolean);
        // 避免在同品种左右两侧已占用的内部空段中插入异种（否则会造成 A-B-A 碎片）
        if (hasLeft && hasRight) {
          const leftSp = new Set<string>();
          const rightSp = new Set<string>();
          for (const z of check.zones) {
            if (z.startCol < runL) leftSp.add(z.species);
            if (z.endCol > runR) rightSp.add(z.species);
          }
          let spansBoth = false;
          for (const sp of leftSp) {
            if (rightSp.has(sp)) {
              spansBoth = true;
              break;
            }
          }
          if (spansBoth) continue;
        }
        // 与两侧已有分区之间均保留至少两列完整空地
        const segL = hasLeft ? runL + 2 : runL;
        const segR = hasRight ? runR - 2 : runR;
        if (segL <= segR) {
          segments.push({ fi, segL, segR, fromRight: !hasLeft && hasRight, existingSpecies });
        }
      }
    }

    // 依次执行普通成熟花（Water-filling）→ 高级成熟花 → 花苞分区填充
    const partTiers: Array<{
      stage: 'plant' | 'bud';
      match: (id: string) => boolean;
      level: (id: string) => number;
      tierLabel: string;
    }> = [
      {
        stage: 'plant',
        match: isOrdinaryFlower,
        level: (id) => yieldOrdById.get(id) ?? 0,
        tierLabel: '分区混种染色生产',
      },
      {
        stage: 'plant',
        match: isAdvancedFlower,
        level: (id) => matureAdvById.get(id) ?? 0,
        tierLabel: '分区混种闲置利用',
      },
      {
        stage: 'bud',
        match: isOrdinaryFlower,
        level: (id) => totalWithBudById.get(id) ?? 0,
        tierLabel: '分区混种花苞补种',
      },
      {
        stage: 'bud',
        match: isAdvancedFlower,
        level: (id) => totalWithBudById.get(id) ?? 0,
        tierLabel: '分区混种花苞补种',
      },
    ];

    for (const tier of partTiers) {
      let progress = true;
      let guard = 0;
      while (progress && guard < 256) {
        guard += 1;
        progress = false;
        const activeSp = new Map<string, { ids: string[]; totalStock: number; minLevel: number }>();
        for (const id of allRemIds) {
          if (!tier.match(id)) continue;
          const rec = remStock.get(id);
          const qty = rec ? (tier.stage === 'plant' ? rec.plant : rec.bud) : 0;
          if (qty <= 0) continue;
          const sp = speciesOf(id);
          if (!sp) continue;
          let entry = activeSp.get(sp);
          const lvl = tier.level(id);
          if (!entry) {
            entry = { ids: [], totalStock: 0, minLevel: lvl };
            activeSp.set(sp, entry);
          }
          entry.ids.push(id);
          entry.totalStock += qty;
          if (lvl < entry.minLevel) entry.minLevel = lvl;
        }
        if (activeSp.size === 0) break;

        // 按 Water-filling 最低日产优先选品种（再按剩余需求匹配度与品种名稳定排序）
        const speciesRanked = [...activeSp.entries()].sort(
          (a, b) =>
            a[1].minLevel - b[1].minLevel ||
            b[1].totalStock - a[1].totalStock ||
            a[0].localeCompare(b[0], 'zh-Hans-CN'),
        );

        let placedAny = false;
        for (const [sp, spInfo] of speciesRanked) {
          // 优先选用尚不含该品种且可用容量最匹配的连续列段
          let bestSeg: PartSeg | null = null;
          let bestFit = -1;
          let bestWaste = Number.POSITIVE_INFINITY;
          for (const seg of segments) {
            if (seg.segL > seg.segR) continue;
            if (seg.existingSpecies.has(sp)) continue;
            let cap = 0;
            for (let lx = seg.segL; lx <= seg.segR; lx += 1) {
              for (let ly = 0; ly < seg.fi.field.h; ly += 1) {
                const x = seg.fi.field.x + lx;
                const y = seg.fi.field.y + ly;
                if (spInfo.ids.some((id) => canPlacePartAt(seg.fi, x, y, id))) cap += 1;
              }
            }
            if (cap <= 0) continue;
            const fit = Math.min(spInfo.totalStock, cap);
            const waste = cap - fit;
            if (fit > bestFit || (fit === bestFit && waste < bestWaste)) {
              bestFit = fit;
              bestWaste = waste;
              bestSeg = seg;
            }
          }
          if (!bestSeg) continue;

          // 逐列紧凑放入（左→右或右→左），同列内按 Water-filling 选花色
          const cols: number[] = [];
          if (bestSeg.fromRight) {
            for (let lx = bestSeg.segR; lx >= bestSeg.segL; lx -= 1) cols.push(lx);
          } else {
            for (let lx = bestSeg.segL; lx <= bestSeg.segR; lx += 1) cols.push(lx);
          }

          let minPlacedCol = Number.POSITIVE_INFINITY;
          let maxPlacedCol = Number.NEGATIVE_INFINITY;
          let placedCount = 0;
          for (const lx of cols) {
            const hasMore = spInfo.ids.some((id) => {
              const rec = remStock.get(id);
              return rec !== undefined && (tier.stage === 'plant' ? rec.plant : rec.bud) > 0;
            });
            if (!hasMore) break;
            for (let ly = 0; ly < bestSeg.fi.field.h; ly += 1) {
              const x = bestSeg.fi.field.x + lx;
              const y = bestSeg.fi.field.y + ly;
              let pick: string | null = null;
              let bestLvl = Number.POSITIVE_INFINITY;
              for (const id of spInfo.ids) {
                const rec = remStock.get(id);
                if (!rec || (tier.stage === 'plant' ? rec.plant : rec.bud) <= 0) continue;
                if (!canPlacePartAt(bestSeg.fi, x, y, id)) continue;
                const lvl = tier.level(id);
                if (lvl < bestLvl || (lvl === bestLvl && pick !== null && id.localeCompare(pick, 'zh-Hans-CN') < 0)) {
                  bestLvl = lvl;
                  pick = id;
                }
              }
              if (!pick) continue;
              placePartCell(
                bestSeg.fi.field,
                x,
                y,
                pick,
                tier.stage,
                `${tier.tierLabel}：${pick}（与异种保留两列完整空地隔离）`,
              );
              if (lx < minPlacedCol) minPlacedCol = lx;
              if (lx > maxPlacedCol) maxPlacedCol = lx;
              placedCount += 1;
            }
          }

          if (placedCount > 0) {
            bestSeg.existingSpecies.add(sp);
            if (bestSeg.fromRight) {
              bestSeg.segR = minPlacedCol - 3;
            } else {
              bestSeg.segL = maxPlacedCol + 3;
            }
            placedAny = true;
            progress = true;
            break;
          }
        }
        if (!placedAny) break;
      }
    }
  }

  if (addedSteps.length === 0) {
    return { layout: cloneLayout(baseLayout), addedSteps: [], addedCount: 0, usedFallback: false };
  }

  // Phase D：全量不变量验证与自动安全回退（若 Phase E 失败，优先只回退 Phase E 以保留安全的同品种填充）
  const verifyLayout = (
    layoutToCheck: Layout,
    stepsToCheck: Step[],
    checkPartitions: boolean,
  ): { ok: true; afterCur: Group[] } | { ok: false } => {
    // 1. 库存守恒校验（绝不超发或负库存）
    const afterCount = new Map<string, { plant: number; bud: number }>();
    for (const pl of Object.values(layoutToCheck)) {
      if (!pl || (pl.stage !== 'plant' && pl.stage !== 'bud')) continue;
      let rec = afterCount.get(pl.id);
      if (!rec) {
        rec = { plant: 0, bud: 0 };
        afterCount.set(pl.id, rec);
      }
      rec[pl.stage] += 1;
    }
    for (const [id, cnt] of afterCount) {
      const owned = totalOwned.get(id);
      if (!owned || cnt.plant > owned.plant || cnt.bud > owned.bud) return { ok: false };
    }

    // 2. 繁育组数量、未解锁子代集合、金花目标集合严禁退化或被生产花虚增
    const afterDraft: Garden = { ...g, layout: layoutToCheck };
    const afterCur = currentGroups(afterDraft);
    const afterPend = pendingGroups(afterDraft, afterCur);
    if (afterCur.length !== baseCur.length || afterPend.length !== basePend.length) {
      return { ok: false };
    }

    const baseUnlocked = new Set(
      [...baseCur, ...basePend].map((x) => x.child).filter((c) => !g.album.includes(c)),
    );
    const afterUnlocked = new Set(
      [...afterCur, ...afterPend].map((x) => x.child).filter((c) => !g.album.includes(c)),
    );
    for (const c of baseUnlocked) {
      if (!afterUnlocked.has(c)) return { ok: false };
    }

    const baseGold = new Set(
      [...baseCur, ...basePend].map((x) => x.child).filter((c) => quality(c) === 'gold'),
    );
    const afterGold = new Set(
      [...afterCur, ...afterPend].map((x) => x.child).filter((c) => quality(c) === 'gold'),
    );
    for (const c of baseGold) {
      if (!afterGold.has(c)) return { ok: false };
    }

    const addedCoordSet = new Set(
      stepsToCheck.map((s) => s.to).filter((k): k is string => typeof k === 'string'),
    );
    for (const grp of [...afterCur, ...afterPend]) {
      if (addedCoordSet.has(grp.a) || addedCoordSet.has(grp.b)) return { ok: false };
    }

    // 3. 花苞模拟成熟后仍不得参与任何杂交组
    const hasAddedBud = stepsToCheck.some((s) => s.plant.stage === 'bud');
    if (hasAddedBud) {
      const maturedLayout = cloneLayout(layoutToCheck);
      for (const s of stepsToCheck) {
        if (s.to && s.plant.stage === 'bud') {
          maturedLayout[s.to] = { id: s.plant.id, stage: 'plant' };
        }
      }
      const matCur = currentGroups({ ...g, layout: maturedLayout });
      for (const grp of matCur) {
        if (addedCoordSet.has(grp.a) || addedCoordSet.has(grp.b)) return { ok: false };
      }
    }

    // 4. 严格隔行田不得引入新的配方隔离或交替违规
    const hasStrictRows = g.fields.some((f) => requiresStrictRows(g, f, policyFor(g, f)));
    if (hasStrictRows) {
      const afterIssues = strictRowViolationKeys(layoutToCheck, afterCur, afterPend);
      const allowed = options.baseRuleViolationKeys ?? new Set<string>();
      for (const key of afterIssues) {
        if (!allowed.has(key)) return { ok: false };
      }
    }

    // 5. 分区混种田必须严格满足两列完整空地隔离、连续单品种分区、隔离带无生花位
    if (checkPartitions && partTouchedFieldIds.size > 0) {
      const allAfter = [...afterCur, ...afterPend];
      for (const f of g.fields) {
        if (!partTouchedFieldIds.has(f.id)) continue;
        if (!validateFieldPartitionedMix(f, layoutToCheck, allAfter).ok) return { ok: false };
      }
    }

    return { ok: true, afterCur };
  };

  const fullCheck = verifyLayout(workLayout, addedSteps, true);
  if (fullCheck.ok) {
    void idIndex;
    return {
      layout: workLayout,
      addedSteps,
      addedCount: addedSteps.length,
      usedFallback: false,
      afterCur: fullCheck.afterCur,
    };
  }

  // 若仅 Phase E 引入冲突，保留安全的 Phase B/C 同品种生产填充结果
  if (partTouchedFieldIds.size > 0 && prePartStepCount > 0) {
    const prePartSteps = addedSteps.slice(0, prePartStepCount);
    const singleCheck = verifyLayout(prePartLayout, prePartSteps, false);
    if (singleCheck.ok) {
      void idIndex;
      return {
        layout: prePartLayout,
        addedSteps: prePartSteps,
        addedCount: prePartSteps.length,
        usedFallback: false,
        afterCur: singleCheck.afterCur,
      };
    }
  }

  return {
    layout: cloneLayout(baseLayout),
    addedSteps: [],
    addedCount: 0,
    usedFallback: true,
  };
}
