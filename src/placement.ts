import { flowers, quality, recipes as builtinRecipes } from './data';
import type { Field, Formation, Garden, Group, Layout, Phase, Plan, Plant, Policy, Stage, Step, Stock } from './model';
import type { Task } from './tasks';
import { affinity, buildTasks, fieldCode, neighbors, policyFor, recipeKey, speciesOf, usableRecipes } from './tasks';
import { currentGroups, pendingGroups } from './inspection';
import {
  budEnabled,
  buildDeps,
  currentParentStage,
  isGoldPath,
  normalizeGardenV2,
  pendingParentStage,
  recipeSpeciesValid,
  type DepGraph,
} from './breeding';
import {
  checkGroupFieldPolicies,
  checkGroupHard,
  groupRequiresStrictRows,
  isKeptGroup,
  isKeptParent,
  recordGroupFieldPolicies,
  resolveGroupContexts,
  skipSpaceBlankFor,
} from './group-rules';
import {
  allowsPartitionedMix,
  effectiveFormation,
  formationCellAllows,
  hasExplicitSpeciesScope,
  hasHardPolicy,
  isTypicalCode,
  parentCellAllows,
  parentGeometry,
  partitionColumnAllowsSpecies,
  plantCellAllowsWithOverflow,
  policyAllowsItem,
  requiresStrictRows,
  spaceCellAllows,
  validateFieldPartitionedMix,
} from './zones';
import {
  computePlanExcluded,
  initialCandidates,
  planMultiFieldInitial,
  speciesGroup,
  type FieldSpec,
  type MultiFieldResult,
  type ZoneBed,
} from './initialZones';
import { compareFormationScore } from './formations';
import { fillProductionLayout } from './production';

export { normalizeGardenV2, recipeSpeciesValid };

type Variant = 'recommended' | 'breed' | 'least';
type Point = { x: number; y: number };
type Pool = Record<string, Record<Stage, number>>;
type FieldCtx = {
  f: Field;
  p: Policy;
  code: string;
  idx: number;
  breed: boolean;
  storage: boolean;
  lockedField: boolean;
};
type Ctx = {
  g: Garden;
  fields: FieldCtx[];
  byId: Map<string, FieldCtx>;
  fieldAt: Map<string, FieldCtx>;
  locks: Set<string>;
  layoutByFlower: Map<string, { keys: Set<string>; coords: Point[] }>;
};

const STAGE_ORDER: Stage[] = ['plant', 'bud', 'seedling', 'seed'];

function keyNow(x: number, y: number): string {
  return `${x},${y}`;
}

function parseKey(k: string): Point | null {
  const i = k.indexOf(',');
  if (i < 0) return null;
  const x = Number(k.slice(0, i));
  const y = Number(k.slice(i + 1));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function coordCompare(a: string, b: string): number {
  if (a === b) return 0;
  const pa = parseKey(a);
  const pb = parseKey(b);
  if (pa && pb) return pa.y - pb.y || pa.x - pb.x;
  return a < b ? -1 : 1;
}

function sortKeys(keys: string[]): string[] {
  return keys.slice().sort(coordCompare);
}

function inField(f: Field, x: number, y: number): boolean {
  return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
}

function samePlant(a: Plant | undefined, b: Plant | undefined): boolean {
  return a !== undefined && b !== undefined && a.id === b.id && a.stage === b.stage;
}

function cloneLayout(l: Layout): Layout {
  const out: Layout = {};
  for (const k of Object.keys(l)) {
    const p = l[k];
    if (p) out[k] = { ...p };
  }
  return out;
}

function stageRecord(): Record<Stage, number> {
  return { seed: 0, seedling: 0, bud: 0, plant: 0 };
}

function safeCount(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.floor(v));
}

function cloneStock(s: Stock): Stock {
  const out: Stock = {};
  for (const id of Object.keys(s)) {
    const r = s[id];
    if (!r) continue;
    out[id] = {
      seed: safeCount(r.seed),
      seedling: safeCount(r.seedling),
      bud: safeCount(r.bud),
      plant: safeCount(r.plant),
    };
  }
  return out;
}

function stageCount(s: Stock, id: string, stage: Stage): number {
  return safeCount(s[id]?.[stage]);
}

function adjustStock(s: Stock, id: string, stage: Stage, delta: number): void {
  let rec = s[id];
  if (!rec) {
    rec = stageRecord();
    s[id] = rec;
  }
  rec[stage] = Math.max(0, (rec[stage] ?? 0) + delta);
}

function stageName(stage: Stage): string {
  if (stage === 'plant') return '成熟株';
  if (stage === 'bud') return '花苞';
  if (stage === 'seedling') return '花苗';
  return '种子';
}

function makeCtx(g: Garden): Ctx {
  const fields: FieldCtx[] = [];
  const byId = new Map<string, FieldCtx>();
  const fieldAt = new Map<string, FieldCtx>();
  g.fields.forEach((f, idx) => {
    const p = policyFor(g, f);
    const code = fieldCode(g, f);
    const fc: FieldCtx = {
      f,
      p,
      code,
      idx,
      breed: p.role === 'breed' && p.template !== 'storage',
      storage: p.role !== 'breed' || p.template === 'storage',
      lockedField: f.locked,
    };
    fields.push(fc);
    byId.set(f.id, fc);
    if (![f.x, f.y, f.w, f.h].every(Number.isFinite) || f.w <= 0 || f.h <= 0) return;
    for (let y = f.y; y < f.y + f.h; y++) {
      for (let x = f.x; x < f.x + f.w; x++) {
        const k = keyNow(x, y);
        if (!fieldAt.has(k)) fieldAt.set(k, fc);
      }
    }
  });
  const layoutByFlower = new Map<string, { keys: Set<string>; coords: Point[] }>();
  for (const [k, pl] of Object.entries(g.layout ?? {})) {
    if (!pl) continue;
    const pt = parseKey(k);
    if (!pt) continue;
    let rec = layoutByFlower.get(pl.id);
    if (!rec) {
      rec = { keys: new Set<string>(), coords: [] };
      layoutByFlower.set(pl.id, rec);
    }
    rec.keys.add(k);
    rec.coords.push(pt);
  }
  return { g, fields, byId, fieldAt, locks: new Set(g.locks), layoutByFlower };
}

function lockedCoord(ctx: Ctx, k: string): boolean {
  if (ctx.locks.has(k)) return true;
  return ctx.fieldAt.get(k)?.lockedField === true;
}

export type RecipeRuleViolation = {
  kind: 'isolation' | 'alternation';
  boundary: string;
  leftKey: string;
  rightKey: string;
  x: number;
  y: number;
  leftId: string;
  rightId: string;
  recipeLeft: string;
  recipeRight: string;
  key: string;
};

/** 从已知物理当前组/等待组计算逐行配方隔离与杂交交替违规。 */
export function recipeRuleViolationsFromGroups(
  layout: Layout,
  current: readonly Group[],
  pending: readonly Group[],
): RecipeRuleViolation[] {
  const recipeAt = new Map<string, string>();
  const selfRecipe = new Map<string, boolean>();
  for (const grp of [...current, ...pending]) {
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
  const out: RecipeRuleViolation[] = [];
  const keys = Object.keys(layout).sort(coordCompare);
  // 逐行扫描：同品种不同配方的连续区块之间必须存在真正未种植的格子，
  // 单株、花苞或其他品种占用的格子不能充当隔离位。
  let prevPt: Point | null = null;
  // 当前连续占用段内，每个品种最近一次出现的已配对亲本。
  let lastBySpecies = new Map<string, { key: string; pt: Point; id: string; recipe: string }>();
  for (const leftKey of keys) {
    const pl = layout[leftKey];
    if (!pl) continue;
    const pt = parseKey(leftKey);
    if (!pt) continue;
    const contiguous = prevPt !== null && prevPt.y === pt.y && prevPt.x + 1 === pt.x;
    if (!contiguous) lastBySpecies = new Map();
    prevPt = pt;
    const species = speciesOf(pl.id);
    const rl = recipeAt.get(leftKey);
    if (!rl) continue;
    const last = lastBySpecies.get(species);
    if (last) {
      const boundary = `${last.key}|${leftKey}`;
      if (last.recipe !== rl) {
        out.push({
          kind: 'isolation', boundary, leftKey: last.key, rightKey: leftKey, x: last.pt.x, y: last.pt.y,
          leftId: last.id, rightId: pl.id, recipeLeft: last.recipe, recipeRight: rl,
          key: `I|${last.key}|${leftKey}|${last.id}|${pl.id}|${last.recipe}|${rl}`,
        });
      } else if (!selfRecipe.get(rl) && last.id === pl.id && last.pt.x + 1 === pt.x) {
        out.push({
          kind: 'alternation', boundary, leftKey: last.key, rightKey: leftKey, x: last.pt.x, y: last.pt.y,
          leftId: last.id, rightId: pl.id, recipeLeft: last.recipe, recipeRight: rl,
          key: `A|${last.key}|${leftKey}|${rl}|${last.id}|${pl.id}`,
        });
      }
    }
    lastBySpecies.set(species, { key: leftKey, pt, id: pl.id, recipe: rl });
  }
  return out;
}

export function recipeRuleViolations(g: Garden, layout: Layout): RecipeRuleViolation[] {
  const draft: Garden = { ...g, layout };
  const current = currentGroups(draft);
  const pending = pendingGroups(draft, current);
  return recipeRuleViolationsFromGroups(layout, current, pending);
}

/** 仅返回计划新引入或触碰后仍存在的配方隔离/交替违规；原存档遗留且计划未触碰边界的违规不追责。 */
export function newRecipeRuleViolations(g: Garden, layout: Layout, steps?: readonly Step[]): RecipeRuleViolation[] {
  const base = recipeRuleViolations(g, g.layout);
  const baseKeys = new Map<string, RecipeRuleViolation>();
  for (const item of base) baseKeys.set(item.key, item);
  const touched = new Set<string>();
  for (const step of steps ?? []) {
    if (typeof step.from === 'string') touched.add(step.from);
    if (typeof step.to === 'string') touched.add(step.to);
  }
  return recipeRuleViolations(g, layout).filter((item) => {
    const sameBase = baseKeys.get(item.key);
    if (!sameBase) return true;
    if (touched.has(item.leftKey) || touched.has(item.rightKey)) return true;
    return false;
  });
}

/** 供 engine.applyPlan 复用的硬约束校验辅助。 */
export function hardParentStageAllowed(g: Garden, stage: Stage): boolean {
  return currentParentStage(g.rules, stage);
}

export function hardPlantCellAllowed(
  g: Garden,
  f: Field,
  p: Policy,
  x: number,
  y: number,
  id: string,
  allowDefaultPartition = false,
): boolean {
  const code = fieldCode(g, f);
  const formation = effectiveFormation(g, f, p);
  return plantCellAllowsWithOverflow(g, f, p, code, x, y, id, allowDefaultPartition, formation);
}

export function hardSpaceCellAllowed(
  g: Garden,
  f: Field,
  p: Policy,
  x: number,
  y: number,
  skipTypicalBlank = false,
): boolean {
  const code = fieldCode(g, f);
  return spaceCellAllows(g, f, p, code, x, y, skipTypicalBlank);
}

export function hardFieldAllowsPlant(g: Garden, f: Field, id: string): boolean {
  const p = policyFor(g, f);
  const code = fieldCode(g, f);
  const species = speciesOf(id);
  return (
    policyAllowsItem(p, id) &&
    (species === '' || policyAllowsItem(p, species))
  );
}

function plantableCell(ctx: Ctx, fc: FieldCtx, x: number, y: number, id: string): boolean {
  if (!fc.breed || fc.lockedField) return false;
  const k = keyNow(x, y);
  if (ctx.g.tiles[k] !== undefined) return false;
  if (lockedCoord(ctx, k)) return false;
  return parentCellAllows(ctx.g, fc.f, fc.p, fc.code, x, y, id);
}

function spaceAllowedCell(ctx: Ctx, fc: FieldCtx, x: number, y: number): boolean {
  if (!fc.breed || fc.lockedField) return false;
  return spaceCellAllows(ctx.g, fc.f, fc.p, fc.code, x, y);
}

function isolatedFromLayout(
  ctx: Ctx,
  finalLayout: Layout,
  paKey: string,
  pbKey: string,
): boolean {
  if (!ctx.g.rules.isolate) return true;
  const raw = Number.isFinite(ctx.g.rules.distance) ? Math.floor(ctx.g.rules.distance) : 1;
  const d = Math.max(1, Math.min(8, raw));
  for (const self of [paKey, pbKey]) {
    const pt = parseKey(self);
    if (!pt) continue;
    for (let dy = -d; dy <= d; dy++) {
      for (let dx = -d; dx <= d; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nk = keyNow(pt.x + dx, pt.y + dy);
        if (nk === paKey || nk === pbKey) continue;
        if (!finalLayout[nk]) continue;
        if (neighbors(ctx.g, self, nk)) return false;
      }
    }
  }
  return true;
}

function sharedSpaceForPair(
  ctx: Ctx,
  fc: FieldCtx,
  paKey: string,
  pbKey: string,
  blocked: ReadonlySet<string>,
): string | null {
  const pa = parseKey(paKey);
  const pb = parseKey(pbKey);
  if (!pa || !pb) return null;
  const raw = Number.isFinite(ctx.g.rules.distance) ? Math.floor(ctx.g.rules.distance) : 1;
  const d = Math.max(1, Math.min(4, raw));
  const spawnEither = ctx.g.rules.spawn === 'either';
  const cand = new Set<string>();
  for (const origin of [pa, pb]) {
    for (let dy = -d; dy <= d; dy++) {
      for (let dx = -d; dx <= d; dx++) {
        if (dx === 0 && dy === 0) continue;
        const k = keyNow(origin.x + dx, origin.y + dy);
        if (k === paKey || k === pbKey) continue;
        cand.add(k);
      }
    }
  }
  const list = [...cand].sort(coordCompare);
  for (const k of list) {
    if (blocked.has(k)) continue;
    const pt = parseKey(k);
    if (!pt || !inField(fc.f, pt.x, pt.y)) continue;
    if (!spaceAllowedCell(ctx, fc, pt.x, pt.y)) continue;
    const nA = neighbors(ctx.g, k, paKey);
    const nB = neighbors(ctx.g, k, pbKey);
    if (!(spawnEither ? nA || nB : nA && nB)) continue;
    return k;
  }
  return null;
}

type PairCells = {
  leftKey: string;
  rightKey: string;
  leftId: string;
  rightId: string;
  space: string;
};

function findPairInField(
  ctx: Ctx,
  fc: FieldCtx,
  task: Task,
  blocked: ReadonlySet<string>,
  finalLayout: Layout,
  taskAt?: ReadonlyMap<string, string>,
  taskId?: string,
  preferCenter = false,
  preferSameTask = false,
  preferExisting = false,
): PairCells | null {
  if (!fc.breed || fc.lockedField) return null;
  const template = fc.p.template;
  if (template === 'checker') return null;
  const rowsLike = template === 'rows' || template === 'auto';
  const hasForeignNeighbor = (k1: string, k2: string): boolean => {
    if (!taskAt || !taskId) return false;
    for (const selfKey of [k1, k2]) {
      const pt = parseKey(selfKey);
      if (!pt) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nk = keyNow(pt.x + dx, pt.y + dy);
          if (nk === k1 || nk === k2) continue;
          if (!finalLayout[nk]) continue;
          if (!neighbors(ctx.g, selfKey, nk)) continue;
          const other = taskAt.get(nk);
          if (other !== undefined && other !== taskId) return true;
        }
      }
    }
    return false;
  };
  const cx = fc.f.x + (fc.f.w - 1) / 2;
  const cy = fc.f.y + (fc.f.h - 1) / 2;
  const bestBox: { item: { pair: PairCells; score: number } | null } = { item: null };
  const tryPair = (lx: number, ly: number, swap: boolean): PairCells | null => {
    const x1 = fc.f.x + lx;
    const y = fc.f.y + ly;
    const x2 = x1 + 1;
    if (lx + 1 >= fc.f.w) return null;
    const leftId = task.self ? task.a : swap ? task.b : task.a;
    const rightId = task.self ? task.a : swap ? task.a : task.b;
    const k1 = keyNow(x1, y);
    const k2 = keyNow(x2, y);
    if (blocked.has(k1) || blocked.has(k2)) return null;
    if (!plantableCell(ctx, fc, x1, y, leftId)) return null;
    if (!plantableCell(ctx, fc, x2, y, rightId)) return null;
    if (!isolatedFromLayout(ctx, finalLayout, k1, k2)) return null;
    if (hasForeignNeighbor(k1, k2)) return null;
    const space = sharedSpaceForPair(ctx, fc, k1, k2, blocked);
    if (!space) return null;
    return { leftKey: k1, rightKey: k2, leftId, rightId, space };
  };
  const consider = (found: PairCells | null): PairCells | null => {
    if (!found) return null;
    if (!preferCenter && !preferSameTask && !preferExisting) return found;
    let score = 0;
    let sameAdj = 0;
    if (preferExisting) {
      let exact = 0;
      for (const [cellKey, plantId] of [[found.leftKey, found.leftId], [found.rightKey, found.rightId]] as const) {
        const old = ctx.g.layout[cellKey];
        if (old && old.id === plantId) {
          exact += 1;
          if (old.stage === 'plant') score += 2000;
        }
      }
      score += exact * 10000;
      // 同花名的既有花离目标格越近越优先，减少跨田搬动。
      for (const [cellKey, plantId] of [[found.leftKey, found.leftId], [found.rightKey, found.rightId]] as const) {
        const pt = parseKey(cellKey);
        if (!pt) continue;
        let best = 999;
        const idx = ctx.layoutByFlower.get(plantId);
        if (idx) {
          for (const op of idx.coords) {
            const dist = Math.abs(op.x - pt.x) + Math.abs(op.y - pt.y);
            if (dist < best) best = dist;
          }
        }
        score -= best * 2;
      }
    }
    if (preferSameTask && taskAt && taskId) {
      for (const selfKey of [found.leftKey, found.rightKey]) {
        const pt = parseKey(selfKey);
        if (!pt) continue;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nk = keyNow(pt.x + dx, pt.y + dy);
            if (nk === found.leftKey || nk === found.rightKey) continue;
            if (!finalLayout[nk]) continue;
            if (taskAt.get(nk) === taskId) sameAdj++;
          }
        }
      }
      score += sameAdj * 100000;
    }
    if (preferCenter) {
      const lp = parseKey(found.leftKey);
      const rp = parseKey(found.rightKey);
      if (!lp || !rp) return null;
      const mx = (lp.x + rp.x) / 2;
      const my = (lp.y + rp.y) / 2;
      score -= (mx - cx) * (mx - cx) + (my - cy) * (my - cy);
    }
    const cur = bestBox.item;
    if (!cur || score > cur.score + 1e-9) bestBox.item = { pair: found, score };
    return null;
  };
  if (rowsLike) {
    for (let ly = 0; ly < fc.f.h; ly += 2) {
      for (let lx = 0; lx + 1 < fc.f.w; lx++) {
        const rowIndex = ly / 2;
        const swap = !task.self && rowIndex % 2 === 1;
        const found = consider(tryPair(lx, ly, swap));
        if (found) return found;
        if (!task.self && preferExisting) {
          const flipped = consider(tryPair(lx, ly, !swap));
          if (flipped) return flipped;
        }
      }
    }
    return bestBox.item ? bestBox.item.pair : null;
  }
  for (let ly = 0; ly < fc.f.h; ly++) {
    for (let lx = 0; lx + 1 < fc.f.w; lx++) {
      const swap = !task.self && ly % 2 === 1;
      const found = consider(tryPair(lx, ly, swap));
      if (found) return found;
      if (!task.self && preferExisting) {
        const flipped = consider(tryPair(lx, ly, !swap));
        if (flipped) return flipped;
      }
    }
  }
  return bestBox.item ? bestBox.item.pair : null;
}

function poolTake(pool: Pool, id: string, stage: Stage): boolean {
  const rec = pool[id];
  if (!rec) return false;
  const n = rec[stage] ?? 0;
  if (n <= 0) return false;
  rec[stage] = n - 1;
  return true;
}

function poolAdd(pool: Pool, id: string, stage: Stage): void {
  let rec = pool[id];
  if (!rec) {
    rec = stageRecord();
    pool[id] = rec;
  }
  rec[stage] = (rec[stage] ?? 0) + 1;
}

function takeCurrentStages(rules: Garden['rules'], id: string, need: number, pool: Pool): Stage[] | null {
  const rec = pool[id];
  if (!rec) return null;
  if (!currentParentStage(rules, 'plant')) return null;
  const out: Stage[] = [];
  const plants = rec.plant ?? 0;
  const buds = currentParentStage(rules, 'bud') ? rec.bud ?? 0 : 0;
  for (let i = 0; i < Math.min(plants, need); i++) out.push('plant');
  for (let i = out.length; i < need && i < plants + buds; i++) out.push('bud');
  return out.length === need ? out : null;
}

function canTakeCurrent(rules: Garden['rules'], id: string, need: number, pool: Pool): boolean {
  const rec = pool[id];
  if (!rec) return false;
  if (!currentParentStage(rules, 'plant')) return false;
  const total = (rec.plant ?? 0) + (currentParentStage(rules, 'bud') ? rec.bud ?? 0 : 0);
  return total >= need;
}

function consumeStages(pool: Pool, id: string, stages: Stage[]): boolean {
  for (const st of stages) {
    if (!poolTake(pool, id, st)) return false;
  }
  return true;
}

function canDrawPending(task: Task, pool: Pool, rules: Garden['rules']): boolean {
  if (!rules.eligible.includes('plant') || budEnabled(rules)) return false;
  const rec = (id: string): Record<Stage, number> => pool[id] ?? stageRecord();
  const bud = (id: string): number => rec(id).bud ?? 0;
  const plant = (id: string): number => (currentParentStage(rules, 'plant') ? rec(id).plant ?? 0 : 0);
  if (task.self) {
    return bud(task.a) >= 2 || (bud(task.a) >= 1 && plant(task.a) >= 1);
  }
  return (
    (bud(task.a) >= 1 && bud(task.b) >= 1) ||
    (bud(task.a) >= 1 && plant(task.b) >= 1) ||
    (plant(task.a) >= 1 && bud(task.b) >= 1)
  );
}

function drawPending(task: Task, pool: Pool, rules: Garden['rules']): [Stage, Stage] | null {
  if (!canDrawPending(task, pool, rules)) return null;
  const rec = (id: string): Record<Stage, number> => pool[id] ?? stageRecord();
  const bud = (id: string): number => rec(id).bud ?? 0;
  const plant = (id: string): number => (currentParentStage(rules, 'plant') ? rec(id).plant ?? 0 : 0);
  if (task.self) {
    let sa: Stage;
    let sb: Stage;
    if (bud(task.a) >= 2) {
      sa = 'bud';
      sb = 'bud';
    } else {
      sa = 'bud';
      sb = 'plant';
    }
    if (!poolTake(pool, task.a, sa) || !poolTake(pool, task.a, sb)) return null;
    return [sa, sb];
  }
  const tryStages = (sa: Stage, sb: Stage): [Stage, Stage] | null => {
    if (sa === 'bud' && bud(task.a) < 1) return null;
    if (sa === 'plant' && plant(task.a) < 1) return null;
    if (sb === 'bud' && bud(task.b) < 1) return null;
    if (sb === 'plant' && plant(task.b) < 1) return null;
    return [sa, sb];
  };
  const candidates: Array<[Stage, Stage]> = [];
  if (bud(task.a) >= 1 && bud(task.b) >= 1) candidates.push(['bud', 'bud']);
  if (bud(task.a) >= 1 && plant(task.b) >= 1) candidates.push(['bud', 'plant']);
  if (plant(task.a) >= 1 && bud(task.b) >= 1) candidates.push(['plant', 'bud']);
  const remainingCapacity = (sa: Stage, sb: Stage): number => {
    const aBud = bud(task.a) - (sa === 'bud' ? 1 : 0);
    const aPlant = plant(task.a) - (sa === 'plant' ? 1 : 0);
    const bBud = bud(task.b) - (sb === 'bud' ? 1 : 0);
    const bPlant = plant(task.b) - (sb === 'plant' ? 1 : 0);
    return Math.min(aBud + aPlant, bBud + bPlant, aBud + bBud);
  };
  let picked: [Stage, Stage] | null = null;
  let pickedScore = -1;
  for (const [sa, sb] of candidates) {
    const valid = tryStages(sa, sb);
    if (!valid) continue;
    const score = remainingCapacity(sa, sb);
    if (score > pickedScore) {
      pickedScore = score;
      picked = valid;
    }
  }
  if (!picked) return null;
  if (!poolTake(pool, task.a, picked[0])) return null;
  if (!poolTake(pool, task.b, picked[1])) return null;
  return picked;
}

function effectiveOwnedCount(g: Garden, id: string): number {
  let n = 0;
  const row = g.stock[id];
  if (row) n += safeCount(row.seed) + safeCount(row.seedling) + safeCount(row.bud) + safeCount(row.plant);
  for (const pl of Object.values(g.layout)) {
    if (pl.id === id) n++;
  }
  return n;
}

/** 已完成图鉴的前置花若库存已足够下游未解锁配方，则停止重复扩繁。 */
function completedKeyShortage(g: Garden, child: string): boolean {
  const owned = effectiveOwnedCount(g, child);
  let shortage = false;
  for (const r of usableRecipes(g)) {
    if (g.album.includes(r.child)) continue;
    if (r.a !== child && r.b !== child) continue;
    const need = r.a === child && r.b === child ? 2 : 1;
    if (owned < need) shortage = true;
  }
  return shortage;
}

function allowTaskForPlacement(
  g: Garden,
  task: Task,
  deps: DepGraph,
  mode: 'initial' | 'daily',
): boolean {
  // 均衡繁育：任务是否扩繁由 buildTasks 计算的目标组数与库存决定。
  if (g.mode === 'balanced') return true;
  if (!g.album.includes(task.child)) return true;
  if (g.mode === 'rare' || g.mode === 'yield' || g.mode === 'balance') return true;
  if (g.mode === 'target' || g.mode === 'multi') return true;
  if (mode === 'initial' && g.mode === 'least') return false;
  if (!deps.neededParents.has(task.child)) return false;
  return completedKeyShortage(g, task.child);
}

function completedCap(g: Garden, task: Task, deps: DepGraph): number {
  if (g.mode === 'balanced') {
    return Math.max(task.current, task.goal ?? task.current);
  }
  if (!g.album.includes(task.child)) return Number.POSITIVE_INFINITY;
  if (g.mode === 'rare' || g.mode === 'yield' || g.mode === 'balance') return Number.POSITIVE_INFINITY;
  if (g.mode === 'target' || g.mode === 'multi') return Number.POSITIVE_INFINITY;
  if (deps.neededParents.has(task.child)) return Math.min(2, Math.max(1, effectiveOwnedCount(g, task.child) === 0 ? 2 : 1));
  return Number.POSITIVE_INFINITY;
}

function fieldTaskKey(fieldId: string, taskId: string): string {
  return `${fieldId}\u0000${taskId}`;
}

function canAddTaskToField(
  fc: FieldCtx,
  task: Task,
  fieldTaskIds: Map<string, Set<string>>,
  fieldTaskCounts: Map<string, number>,
): boolean {
  const set = fieldTaskIds.get(fc.f.id);
  if (fc.p.maxTasks !== null && fc.p.maxTasks !== undefined) {
    const has = set ? set.has(task.id) : false;
    if (!has && (set ? set.size : 0) >= fc.p.maxTasks) return false;
  }
  if (fc.p.template === 'rare') {
    if ((fieldTaskCounts.get(fieldTaskKey(fc.f.id, task.id)) ?? 0) >= 2) return false;
  }
  return true;
}

function registerFieldTask(
  fc: FieldCtx,
  task: Task,
  fieldTaskIds: Map<string, Set<string>>,
  fieldTaskCounts: Map<string, number>,
): void {
  let set = fieldTaskIds.get(fc.f.id);
  if (!set) {
    set = new Set<string>();
    fieldTaskIds.set(fc.f.id, set);
  }
  set.add(task.id);
  const k = fieldTaskKey(fc.f.id, task.id);
  fieldTaskCounts.set(k, (fieldTaskCounts.get(k) ?? 0) + 1);
}

function selectValidPlanGroups(
  g: Garden,
  plan: Plan,
  rawGroups: Group[],
  allowDefaultPartition: boolean,
): Group[] {
  const layout = plan.layout;
  const touched = new Set<string>();
  for (const st of plan.steps) {
    if (st.from !== undefined) touched.add(st.from);
    if (st.to !== undefined) touched.add(st.to);
  }
  const legacyCell = (key: string, plant: Plant): boolean => {
    if (!isKeptParent(g, layout, plan.phase, touched, key)) return false;
    const old = g.layout[key];
    return old !== undefined && old.id === plant.id && old.stage === plant.stage;
  };
  const recipeKeys = new Set(
    usableRecipes(g).map((r) => recipeKey(r.a, r.b, r.child)),
  );
  const rawLimit = g.rules.limit;
  const limit =
    rawLimit === null || rawLimit === undefined
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(Number(rawLimit))
        ? Math.max(0, Math.floor(Number(rawLimit)))
        : Number.POSITIVE_INFINITY;
  const usedCoords = new Set<string>();
  const fieldSpecies = new Map<string, Set<string>>();
  const fieldRecipes = new Map<string, Set<string>>();
  const out: Group[] = [];
  for (const grp of rawGroups) {
    if (out.length >= limit) break;
    if (usedCoords.has(grp.a) || usedCoords.has(grp.b) || usedCoords.has(grp.space)) continue;
    const plantA = layout[grp.a];
    const plantB = layout[grp.b];
    if (!plantA || !plantB) continue;
    const resolved = resolveGroupContexts(g, grp);
    if (!resolved.ok) continue;
    const cells = resolved.cells;
    const keepA = legacyCell(grp.a, plantA);
    const keepB = legacyCell(grp.b, plantB);
    const keptGroup = isKeptGroup(g, layout, plan.phase, touched, grp);
    const strictRows = groupRequiresStrictRows(g, cells);
    const checked = checkGroupHard(g, grp, {
      layout,
      allowDefaultPartition,
      legacyA: keepA,
      legacyB: keepB,
      requireHorizontal: strictRows && (plan.phase === 'initial' || !keptGroup),
      skipSpaceBlank: skipSpaceBlankFor(allowDefaultPartition, cells.space),
      forbidLockedField: !keptGroup,
      checkIsolation: true,
    });
    if (!checked.ok) continue;
    const recipe = recipeKey(plantA.id, plantB.id, grp.child);
    if (!recipeKeys.has(recipe)) continue;
    const taskSpecies = speciesOf(plantA.id);
    const policyFail = checkGroupFieldPolicies(
      g,
      layout,
      cells,
      grp,
      taskSpecies,
      recipe,
      fieldSpecies,
      fieldRecipes,
      { keptGroup, legacyCell },
    );
    if (policyFail) continue;
    recordGroupFieldPolicies(cells, taskSpecies, recipe, fieldSpecies, fieldRecipes);
    usedCoords.add(grp.a);
    usedCoords.add(grp.b);
    usedCoords.add(grp.space);
    out.push({ ...grp });
  }
  return out;
}

function hardValidGroup(
  ctx: Ctx,
  grp: Group,
  taskIds: ReadonlySet<string>,
  requireHorizontal = true,
  skipTypicalBlank = false,
): boolean {
  const pla = ctx.g.layout[grp.a];
  const plb = ctx.g.layout[grp.b];
  if (!pla || !plb) return false;
  const tid = recipeKey(pla.id, plb.id, grp.child);
  if (!taskIds.has(tid)) return false;
  // 现状中既有的物理组允许位于历史位置（如旧偶数行），因此只校验共享组的硬约束：
  // 跨田全局坐标、各格各自的田策略、生花空位、spawn 与隔离；不校验亲本模板。
  const checked = checkGroupHard(ctx.g, grp, {
    layout: ctx.g.layout,
    legacyA: true,
    legacyB: true,
    requireHorizontal,
    skipSpaceBlank: skipTypicalBlank,
    checkIsolation: true,
  });
  return checked.ok;
}

function adjustmentsOf(plan: Plan): number {
  return plan.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length;
}

function clonePlanWithName(plan: Plan, name: string): Plan {
  return {
    name,
    layout: cloneLayout(plan.layout),
    groups: plan.groups.map((g) => ({ ...g })),
    steps: plan.steps.map((s) => ({
      kind: s.kind,
      ...(s.from !== undefined ? { from: s.from } : {}),
      ...(s.to !== undefined ? { to: s.to } : {}),
      plant: { ...s.plant },
      reason: s.reason,
    })),
    warnings: [...plan.warnings],
    phase: plan.phase,
    ...(plan.formation !== undefined ? { formation: plan.formation } : {}),
    ...(plan.excluded !== undefined ? { excluded: plan.excluded.map((e) => ({ ...e })) } : {}),
    ...(plan.isolatedCoords !== undefined ? { isolatedCoords: [...plan.isolatedCoords] } : {}),
    ...(plan.summary !== undefined ? { summary: { ...plan.summary } } : {}),
  };
}

// ---------------------------------------------------------------------------
// 全局初始化规划
// ---------------------------------------------------------------------------

type InitialConfig = { preserve: boolean; pending: boolean; opportunityFirst: boolean; preferCenter: boolean; reuseExisting: boolean };

function buildInitialPlan(g: Garden, variant: Variant, _config: InitialConfig): Plan {
  const ctx = makeCtx(g);
  const deps = buildDeps(usableRecipes(g), g.album);
  const layout: Layout = {};
  const keepCoords = new Set<string>();
  for (const [k, pl] of Object.entries(g.layout)) {
    if (ctx.locks.has(k) || ctx.fieldAt.get(k)?.lockedField === true) {
      layout[k] = { ...pl };
      keepCoords.add(k);
    }
  }

  const usable = (g.recipes ?? []).filter(
    (r) =>
      r.enabled &&
      r.status !== 'unknown' &&
      (r.status !== 'community' || g.rules.community) &&
      speciesOf(r.a) !== '' &&
      speciesOf(r.a) === speciesOf(r.b) &&
      speciesOf(r.a) === speciesOf(r.child),
  );
  const allTasks = buildTasks(g, []);
  const taskPriority = new Map(allTasks.map((t) => [t.id, t.priority] as const));

  // 供后续配方使用的前置花色集合（用于给配方排序，仅影响优先级，不限制继续种植）。
  const neededFlowers = new Set<string>();
  {
    let changed = true;
    for (const r of usable) if (!g.album.includes(r.child)) { neededFlowers.add(r.a); neededFlowers.add(r.b); }
    let guard = 0;
    while (changed && guard < 64) {
      guard += 1;
      changed = false;
      for (const r of usable) {
        if (!neededFlowers.has(r.child)) continue;
        if (!neededFlowers.has(r.a)) { neededFlowers.add(r.a); changed = true; }
        if (!neededFlowers.has(r.b)) { neededFlowers.add(r.b); changed = true; }
      }
    }
  }
  const recipePriority = (r: { a: string; b: string; child: string }): number => {
    const tier = !g.album.includes(r.child) ? 0 : neededFlowers.has(r.child) ? 1 : 2;
    const key = recipeKey(r.a, r.b, r.child);
    return tier * 1_000_000 + (taskPriority.get(key) ?? 0);
  };
  const orderedRecipes = usable
    .map((r) => ({ a: r.a, b: r.b, child: r.child, self: r.a === r.b, key: recipeKey(r.a, r.b, r.child), priority: recipePriority(r) }))
    .sort((x, y) => x.priority - y.priority || x.key.localeCompare(y.key));
  const recipesBySpecies = new Map<string, typeof orderedRecipes>();
  for (const r of orderedRecipes) {
    const sp = speciesOf(r.a);
    const list = recipesBySpecies.get(sp) ?? [];
    list.push(r);
    recipesBySpecies.set(sp, list);
  }

  // 全部可种植库存（成熟花株与花苞）进入分配计数；种子/花苗不参与繁育区块。
  const inventory = new Map<string, { plant: number; bud: number }>();
  const addInv = (id: string, stage: Stage, n: number): void => {
    if (n <= 0) return;
    if (stage !== 'plant' && stage !== 'bud') return;
    let rec = inventory.get(id);
    if (!rec) {
      rec = { plant: 0, bud: 0 };
      inventory.set(id, rec);
    }
    rec[stage] += n;
  };
  for (const [id, row] of Object.entries(g.stock)) {
    addInv(id, 'plant', row.plant ?? 0);
    addInv(id, 'bud', row.bud ?? 0);
  }
  for (const [k, pl] of Object.entries(g.layout)) {
    if (keepCoords.has(k)) continue;
    addInv(pl.id, pl.stage, 1);
  }

  type PairStages = { left: Stage; right: Stage };
  type PackBlock =
    | { kind: 'pair'; key: string; child: string; leftId: string; rightId: string; pairs: PairStages[]; tier: number }
    | { kind: 'single'; id: string; cells: Stage[] };
  const speciesList = [...new Set(flowers.map((f) => f.species))];
  const allFlowerIdsBySpecies = new Map<string, string[]>();
  for (const f of flowers) {
    const arr = allFlowerIdsBySpecies.get(f.species) ?? [];
    arr.push(f.id);
    allFlowerIdsBySpecies.set(f.species, arr);
  }

  type RowSeg = { fc: FieldCtx; y: number; startX: number; width: number; used: number };
  type FieldPack = { fc: FieldCtx; dedicated: boolean; rows: RowSeg[]; recipes: Set<string> };

  const planFieldRows = (sp: string): FieldPack[] => {
    const ids = (allFlowerIdsBySpecies.get(sp) ?? []).filter((id) => {
      // 只检查该品种在图鉴/配方中存在的花色；未知自定义花色也尝试匹配即可。
      return id.length > 0;
    });
    if (ids.length === 0) return [];
    const packs: FieldPack[] = [];
    for (const fc of ctx.fields) {
      if (!fc.breed || fc.storage || fc.lockedField) continue;
      const rows: RowSeg[] = [];
      for (let ly = 0; ly < fc.f.h; ly += 2) {
        let runStart = -1;
        for (let lx = 0; lx <= fc.f.w; lx += 1) {
          let ok = false;
          if (lx < fc.f.w) {
            const x = fc.f.x + lx;
            const y = fc.f.y + ly;
            const k = keyNow(x, y);
            if (!layout[k] && !ctx.locks.has(k) && g.tiles[k] === undefined) {
              const geometryOk = parentGeometry(fc.f, fc.p, fc.code, x, y);
              ok = geometryOk && ids.some((id) => parentCellAllows(g, fc.f, fc.p, fc.code, x, y, id));
            }
          }
          if (ok && runStart < 0) runStart = lx;
          if (!ok && runStart >= 0) {
            rows.push({
              fc,
              y: fc.f.y + ly,
              startX: fc.f.x + runStart,
              width: lx - runStart,
              used: 0,
            });
            runStart = -1;
          }
        }
      }
      if (rows.length === 0) continue;
      const prefSpecies = new Set(fc.p.preferred.map((id) => speciesOf(id)).filter(Boolean));
      const dedicated = prefSpecies.size === 1 && prefSpecies.has(sp);
      packs.push({ fc, dedicated, rows, recipes: new Set<string>() });
    }
    packs.sort((a, b) => Number(b.dedicated) - Number(a.dedicated) || a.fc.f.x - b.fc.f.x || a.fc.f.y - b.fc.f.y);
    return packs;
  };

  const maxTasksAllows = (pack: FieldPack, block: PackBlock): boolean => {
    if (block.kind !== 'pair') return true;
    const raw = pack.fc.p.maxTasks;
    if (raw === null || raw === undefined) return true;
    const max = Number.isFinite(Number(raw)) ? Math.max(0, Math.floor(Number(raw))) : Infinity;
    if (pack.recipes.has(block.key)) return true;
    return pack.recipes.size < max;
  };

  const assignBlock = (pack: FieldPack, block: PackBlock, targetLayout: Layout = layout): boolean => {
    if (!maxTasksAllows(pack, block)) return false;
    const trial = pack.rows.map((r) => r.used);
    type Chunk = { row: number; offset: number; start: number; count: number };
    const chunks: Chunk[] = [];
    const stride = g.rules.isolate ? 3 : 2;
    if (block.kind === 'pair') {
      let remaining = block.pairs.length;
      let start = 0;
      for (let i = 0; i < pack.rows.length && remaining > 0; i += 1) {
        const row = pack.rows[i];
        const gap = trial[i]! > 0 ? 1 : 0;
        const avail = row.width - trial[i]! - gap;
        if (avail < 2) continue;
        const capacity = stride === 2 ? Math.floor(avail / 2) : Math.floor((avail + 1) / 3);
        const take = Math.min(remaining, capacity);
        if (take <= 0) break;
        chunks.push({ row: i, offset: trial[i]! + gap, start, count: take });
        const width = (take - 1) * stride + 2;
        trial[i] = trial[i]! + gap + width;
        start += take;
        remaining -= take;
      }
      if (remaining > 0) return false;
      for (let i = 0; i < chunks.length; i += 1) {
        const ch = chunks[i]!;
        const row = pack.rows[ch.row]!;
        for (let j = 0; j < ch.count; j += 1) {
          const pair = block.pairs[ch.start + j]!;
          const x = row.startX + ch.offset + j * stride;
          targetLayout[keyNow(x, row.y)] = { id: block.leftId, stage: pair.left };
          targetLayout[keyNow(x + 1, row.y)] = { id: block.rightId, stage: pair.right };
        }
      }
      for (let i = 0; i < pack.rows.length; i += 1) pack.rows[i]!.used = trial[i]!;
      pack.recipes.add(block.key);
      return true;
    }
    let remaining = block.cells.length;
    let start = 0;
    for (let i = 0; i < pack.rows.length && remaining > 0; i += 1) {
      const row = pack.rows[i]!;
      const gap = trial[i]! > 0 ? 1 : 0;
      const avail = row.width - trial[i]! - gap;
      if (avail <= 0) continue;
      const take = Math.min(remaining, avail);
      chunks.push({ row: i, offset: trial[i]! + gap, start, count: take });
      trial[i] = trial[i]! + gap + take;
      start += take;
      remaining -= take;
    }
    if (remaining > 0) return false;
    for (const ch of chunks) {
      const row = pack.rows[ch.row]!;
      for (let j = 0; j < ch.count; j += 1) {
        const stage = block.cells[ch.start + j]!;
        targetLayout[keyNow(row.startX + ch.offset + j, row.y)] = { id: block.id, stage };
      }
    }
    for (let i = 0; i < pack.rows.length; i += 1) pack.rows[i]!.used = trial[i]!;
    return true;
  };

  // 空间不足时的跨田/剩余放置：从字段顺序中找剩余空位继续塞入，保留优先级高的先放。
  const assignBlockPartial = (packs: FieldPack[], block: PackBlock): PackBlock | null => {
    const stride = g.rules.isolate ? 3 : 2;
    if (block.kind === 'pair') {
      let idx = 0;
      for (const pack of packs) {
        if (!maxTasksAllows(pack, block)) continue;
        for (let i = 0; i < pack.rows.length && idx < block.pairs.length; i += 1) {
          const row = pack.rows[i]!;
          const gap = row.used > 0 ? 1 : 0;
          const avail = row.width - row.used - gap;
          if (avail < 2) continue;
          const capacity = stride === 2 ? Math.floor(avail / 2) : Math.floor((avail + 1) / 3);
          const take = Math.min(block.pairs.length - idx, capacity);
          if (take <= 0) continue;
          const offset = row.used + gap;
          for (let j = 0; j < take; j += 1) {
            const pair = block.pairs[idx + j]!;
            const x = row.startX + offset + j * stride;
            layout[keyNow(x, row.y)] = { id: block.leftId, stage: pair.left };
            layout[keyNow(x + 1, row.y)] = { id: block.rightId, stage: pair.right };
          }
          row.used = offset + (take - 1) * stride + 2;
          idx += take;
        }
        if (idx > 0) pack.recipes.add(block.key);
        if (idx >= block.pairs.length) break;
      }
      if (idx < block.pairs.length) {
        return { ...block, pairs: block.pairs.slice(idx) };
      }
      return null;
    }
    let idx = 0;
    for (const pack of packs) {
      for (let i = 0; i < pack.rows.length && idx < block.cells.length; i += 1) {
        const row = pack.rows[i]!;
        const gap = row.used > 0 ? 1 : 0;
        const avail = row.width - row.used - gap;
        if (avail <= 0) continue;
        const take = Math.min(block.cells.length - idx, avail);
        const offset = row.used + gap;
        for (let j = 0; j < take; j += 1) {
          layout[keyNow(row.startX + offset + j, row.y)] = { id: block.id, stage: block.cells[idx + j]! };
        }
        row.used = offset + take;
        idx += take;
      }
      if (idx >= block.cells.length) break;
    }
    if (idx < block.cells.length) {
      return { kind: 'single', id: block.id, cells: block.cells.slice(idx) };
    }
    return null;
  };

  const clonePack = (pack: FieldPack): FieldPack => ({
    ...pack,
    rows: pack.rows.map((row) => ({ ...row })),
    recipes: new Set(pack.recipes),
  });

  const placeWholeIfPossible = (blocks: PackBlock[], packs: FieldPack[]): Layout | null => {
    const cloneLayoutMap = (src: Layout): Layout => {
      const out: Layout = {};
      for (const [k, v] of Object.entries(src)) out[k] = { ...v };
      return out;
    };
    const dfs = (
      index: number,
      curPacks: FieldPack[],
      curLayout: Layout,
    ): { packs: FieldPack[]; layout: Layout } | null => {
      if (index >= blocks.length) return { packs: curPacks, layout: curLayout };
      const block = blocks[index]!;
      if (block.kind === 'pair') {
        const stride = g.rules.isolate ? 3 : 2;
        const capacityNeed = stride === 2 ? block.pairs.length * 2 : (block.pairs.length - 1) * 3 + 2;
        let anyFieldCanHold = false;
        for (const pack of curPacks) {
          const totalSlots = pack.rows.reduce((sum, row) => sum + row.width, 0);
          if (capacityNeed <= totalSlots) anyFieldCanHold = true;
        }
        if (!anyFieldCanHold) return null;
      }
      for (let i = 0; i < curPacks.length; i += 1) {
        const source = curPacks[i]!;
        const nextPack = clonePack(source);
        const nextLayout = cloneLayoutMap(curLayout);
        if (!assignBlock(nextPack, block, nextLayout)) continue;
        const nextPacks = curPacks.slice();
        nextPacks[i] = nextPack;
        const found = dfs(index + 1, nextPacks, nextLayout);
        if (found) return found;
      }
      return null;
    };
    const basePacks = packs.map(clonePack);
    const baseLayout = cloneLayoutMap(layout);
    const found = dfs(0, basePacks, baseLayout);
    return found ? found.layout : null;
  };

  const overflowBlocks: PackBlock[] = [];
  // 逐品种把所有库存花色按配方优先级排成横排区块，再按田块紧凑装箱。
  for (const sp of speciesList) {
    const ids = allFlowerIdsBySpecies.get(sp) ?? [];
    if (!ids.some((id) => (inventory.get(id)?.plant ?? 0) + (inventory.get(id)?.bud ?? 0) > 0)) continue;
    const count = (id: string): { plant: number; bud: number } => {
      let rec = inventory.get(id);
      if (!rec) {
        rec = { plant: 0, bud: 0 };
        inventory.set(id, rec);
      }
      return rec;
    };
    const blocks: PackBlock[] = [];
    for (const recipe of recipesBySpecies.get(sp) ?? []) {
      const a = recipe.a;
      const b = recipe.b;
      const ca = count(a);
      const cb = a === b ? ca : count(b);
      const pairs: PairStages[] = [];
      const tier = !g.album.includes(recipe.child) ? 0 : neededFlowers.has(recipe.child) ? 1 : 2;
      if (recipe.self) {
        const currentPairs = Math.floor(ca.plant / 2);
        ca.plant -= currentPairs * 2;
        for (let i = 0; i < currentPairs; i += 1) pairs.push({ left: 'plant', right: 'plant' });
        const budBud = Math.floor(ca.bud / 2);
        ca.bud -= budBud * 2;
        for (let i = 0; i < budBud; i += 1) pairs.push({ left: 'bud', right: 'bud' });
        if (ca.bud >= 1 && ca.plant >= 1) {
          ca.bud -= 1;
          ca.plant -= 1;
          pairs.push({ left: 'bud', right: 'plant' });
        }
        if (pairs.length > 0) {
          blocks.push({
            kind: 'pair', key: recipe.key, child: recipe.child,
            leftId: a, rightId: a, pairs, tier,
          });
        }
        continue;
      }
      const currentPairs = Math.min(ca.plant, cb.plant);
      ca.plant -= currentPairs;
      cb.plant -= currentPairs;
      for (let i = 0; i < currentPairs; i += 1) pairs.push({ left: 'plant', right: 'plant' });
      const maxPending = Math.min(ca.plant + ca.bud, cb.plant + cb.bud, ca.bud + cb.bud);
      const pendingSets: Record<'bb' | 'pb' | 'bp', number> = { bb: 0, pb: 0, bp: 0 };
      for (let k = 0; k < maxPending; k += 1) {
        const options: Array<{ kind: 'bb' | 'pb' | 'bp'; optionScore: number; cost: [Stage, Stage] }> = [];
        const consider = (kind: 'bb' | 'pb' | 'bp', left: Stage, right: Stage): void => {
          const pa2 = ca.plant - (left === 'plant' ? 1 : 0);
          const ba2 = ca.bud - (left === 'bud' ? 1 : 0);
          const pb2 = cb.plant - (right === 'plant' ? 1 : 0);
          const bb2 = cb.bud - (right === 'bud' ? 1 : 0);
          if (pa2 < 0 || ba2 < 0 || pb2 < 0 || bb2 < 0) return;
          const remain = Math.min(pa2 + ba2, pb2 + bb2, ba2 + bb2);
          options.push({ kind, optionScore: remain, cost: [left, right] });
        };
        consider('bb', 'bud', 'bud');
        consider('pb', 'plant', 'bud');
        consider('bp', 'bud', 'plant');
        if (options.length === 0) break;
        options.sort((x, y) => y.optionScore - x.optionScore || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0));
        const pick = options[0]!;
        if (pick.cost[0] === 'plant') ca.plant -= 1; else ca.bud -= 1;
        if (pick.cost[1] === 'plant') cb.plant -= 1; else cb.bud -= 1;
        pendingSets[pick.kind] += 1;
      }
      // 布局顺序：先花苞-花苞，再 A株/B苞，最后 A苞/B株，避免成熟花株跨组被错配。
      for (let i = 0; i < pendingSets.bb; i += 1) pairs.push({ left: 'bud', right: 'bud' });
      for (let i = 0; i < pendingSets.pb; i += 1) pairs.push({ left: 'plant', right: 'bud' });
      for (let i = 0; i < pendingSets.bp; i += 1) pairs.push({ left: 'bud', right: 'plant' });
      if (pairs.length > 0) {
        blocks.push({
          kind: 'pair', key: recipe.key, child: recipe.child,
          leftId: a, rightId: b, pairs, tier,
        });
      }
    }
    // 剩余同色花株/花苞按数量集中成单株区块（同色连续，不强行编造无配方组合）。
    const singles: Array<{ id: string; cells: Stage[] }> = [];
    for (const id of ids) {
      const rec = inventory.get(id);
      if (!rec) continue;
      const cells: Stage[] = [];
      for (let i = 0; i < rec.plant; i += 1) cells.push('plant');
      for (let i = 0; i < rec.bud; i += 1) cells.push('bud');
      if (cells.length > 0) singles.push({ id, cells });
      rec.plant = 0;
      rec.bud = 0;
    }
    singles.sort((x, y) => y.cells.length - x.cells.length || x.id.localeCompare(y.id, 'zh-Hans-CN'));
    for (const s of singles) blocks.push({ kind: 'single', id: s.id, cells: s.cells });

    const packs = planFieldRows(sp);
    if (blocks.length > 0 && packs.length > 0) {
      const whole = placeWholeIfPossible(blocks, packs);
      if (whole) {
        for (const k of Object.keys(layout)) delete layout[k];
        for (const [k, v] of Object.entries(whole)) layout[k] = v;
        continue;
      }
    }
    for (const block of blocks) {
      let placed = false;
      for (const pack of packs) {
        if (assignBlock(pack, block)) {
          placed = true;
          break;
        }
      }
      if (!placed) {
        const leftover = assignBlockPartial(packs, block);
        if (leftover) overflowBlocks.push(leftover);
      }
    }
  }

  // 系统默认分类允许合理溢出：用户未明确限定品类的混种田里，用剩余合法空位安置
  // 无法放入本品种默认分区的剩余花株/花苞，块间保持隔离空格并回避既有花株。
  if (overflowBlocks.length > 0) {
    const overflowPacks: FieldPack[] = [];
    for (const fc of ctx.fields) {
      if (!fc.breed || fc.storage || fc.lockedField) continue;
      if (!fc.p.mix) continue;
      if (hasExplicitSpeciesScope(fc.f, fc.p)) continue;
      const rows: RowSeg[] = [];
      for (let ly = 0; ly < fc.f.h; ly += 2) {
        const y = fc.f.y + ly;
        let lx = 0;
        while (lx < fc.f.w) {
          while (lx < fc.f.w) {
            const x = fc.f.x + lx;
            const k = keyNow(x, y);
            const free = !layout[k] && !ctx.locks.has(k) && g.tiles[k] === undefined && parentGeometry(fc.f, fc.p, fc.code, x, y);
            if (free) break;
            lx += 1;
          }
          const start = lx;
          while (lx < fc.f.w) {
            const x = fc.f.x + lx;
            const k = keyNow(x, y);
            const free = !layout[k] && !ctx.locks.has(k) && g.tiles[k] === undefined && parentGeometry(fc.f, fc.p, fc.code, x, y);
            if (!free) break;
            lx += 1;
          }
          let s = start;
          let e = lx;
          if (s < e && s > 0 && layout[keyNow(fc.f.x + s - 1, y)]) s += 1;
          if (s < e && e < fc.f.w && layout[keyNow(fc.f.x + e, y)]) e -= 1;
          if (e > s) {
            rows.push({ fc, y, startX: fc.f.x + s, width: e - s, used: 0 });
          }
        }
      }
      if (rows.length > 0) overflowPacks.push({ fc, dedicated: false, rows, recipes: new Set<string>() });
    }
    for (const block of overflowBlocks) {
      let placed = false;
      for (const pack of overflowPacks) {
        if (assignBlock(pack, block)) {
          placed = true;
          break;
        }
      }
      if (!placed) assignBlockPartial(overflowPacks, block);
    }
  }

  fillStorageFields(g, ctx, layout);

  const steps = buildInitialSteps(g, layout);
  const warnings: string[] = [];
  void deps;
  void variant;
  return {
    name: '',
    layout,
    groups: [],
    steps,
    warnings,
    phase: 'initial',
  };
}

/** 育苗/储备田：结算剩余库存后按角色放置未用于繁育的花株/花苗/种子。 */
function fillStorageFields(g: Garden, ctx: Ctx, layout: Layout): void {
  const remainingInv = new Map<string, Record<Stage, number>>();
  const addRem = (id: string, stage: Stage, n: number): void => {
    if (n === 0) return;
    let rec = remainingInv.get(id);
    if (!rec) {
      rec = stageRecord();
      remainingInv.set(id, rec);
    }
    rec[stage] += n;
  };
  for (const [id, row] of Object.entries(g.stock)) {
    for (const st of STAGE_ORDER) addRem(id, st, row[st] ?? 0);
  }
  for (const pl of Object.values(g.layout)) addRem(pl.id, pl.stage, 1);
  for (const pl of Object.values(layout)) addRem(pl.id, pl.stage, -1);
  for (const fc of ctx.fields) {
    if (!fc.storage || fc.lockedField) continue;
    const stages: Stage[] = fc.p.role === 'nursery' ? ['bud', 'seedling', 'seed'] : ['plant'];
    const items: Array<{ id: string; stage: Stage; pref: boolean }> = [];
    for (const [id, rec] of remainingInv) {
      if (!policyAllowsItem(fc.p, id)) continue;
      for (const st of stages) {
        if ((rec[st] ?? 0) > 0) items.push({ id, stage: st, pref: matchesPolicyItems(fc.p, id) });
      }
    }
    items.sort((a, b) => {
      const so = stages.indexOf(a.stage) - stages.indexOf(b.stage);
      if (so !== 0) return so;
      if (a.pref !== b.pref) return a.pref ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    let chosenSpecies: string | null = null;
    if (!fc.p.mix) {
      const existing = new Set<string>();
      for (const [k, pl] of Object.entries(layout)) {
        const pt = parseKey(k);
        if (!pt || !inField(fc.f, pt.x, pt.y)) continue;
        const sp = speciesOf(pl.id);
        if (sp) existing.add(sp);
      }
      if (existing.size > 0) chosenSpecies = [...existing].sort()[0] ?? null;
      else if (items.length > 0) chosenSpecies = speciesOf(items[0]?.id ?? '') || null;
    }
    const cells: string[] = [];
    const effFormation = effectiveFormation(g, fc.f, fc.p);
    for (let y = fc.f.y; y < fc.f.y + fc.f.h; y += 1) {
      for (let x = fc.f.x; x < fc.f.x + fc.f.w; x += 1) {
        if (fc.p.gap > 0 && x === fc.f.x + fc.f.w - 1) continue;
        if (requiresStrictRows(g, fc.f, fc.p) && (y - fc.f.y) % 2 !== 0) continue;
        const k = keyNow(x, y);
        if (layout[k] || ctx.locks.has(k) || g.tiles[k] !== undefined) continue;
        if (!parentGeometry(fc.f, fc.p, fc.code, x, y, effFormation)) continue;
        cells.push(k);
      }
    }
    let ci = 0;
    for (const it of items) {
      if (chosenSpecies !== null && speciesOf(it.id) !== chosenSpecies) continue;
      let qty = remainingInv.get(it.id)?.[it.stage] ?? 0;
      while (qty > 0 && ci < cells.length) {
        const cell = cells[ci]!;
        ci += 1;
        if (layout[cell]) continue;
        const pt = parseKey(cell);
        if (!pt) continue;
        if (!hardPlantCellAllowed(g, fc.f, fc.p, pt.x, pt.y, it.id, true)) continue;
        layout[cell] = { id: it.id, stage: it.stage };
        const rec = remainingInv.get(it.id);
        if (rec) rec[it.stage] = Math.max(0, rec[it.stage] - 1);
        qty -= 1;
      }
    }
  }
}

/** 以当前花园为起点，生成到达目标布局的可执行步骤并校验库存守恒。 */
function buildInitialSteps(g: Garden, layout: Layout): Step[] {
  // 步骤生成：同花同阶段优先 move 复用原田间花株；多余花株回收背包；缺口才 add。
  const temp = cloneStock(g.stock);
  const kept = new Set<string>();
  for (const k of Object.keys(g.layout)) {
    if (samePlant(g.layout[k], layout[k])) kept.add(k);
  }
  const typeKey = (id: string, stage: Stage): string => `${id}\u0000${stage}`;
  const sourcesByType = new Map<string, string[]>();
  const targetsByType = new Map<string, string[]>();
  for (const k of sortKeys(Object.keys(g.layout))) {
    if (kept.has(k)) continue;
    const pl = g.layout[k];
    if (!pl) continue;
    const tk = typeKey(pl.id, pl.stage);
    const list = sourcesByType.get(tk) ?? [];
    list.push(k);
    sourcesByType.set(tk, list);
  }
  for (const k of sortKeys(Object.keys(layout))) {
    if (kept.has(k)) continue;
    const pl = layout[k];
    if (!pl) continue;
    const tk = typeKey(pl.id, pl.stage);
    const list = targetsByType.get(tk) ?? [];
    list.push(k);
    targetsByType.set(tk, list);
  }
  const allTypes = new Set<string>([...sourcesByType.keys(), ...targetsByType.keys()]);
  const removalSteps: Step[] = [];
  const addEntries: Array<{ to: string; plant: Plant }> = [];
  const movePlans: Array<{ from: string; to: string; plant: Plant }> = [];
  for (const tk of allTypes) {
    const srcs = sourcesByType.get(tk) ?? [];
    const tgts = targetsByType.get(tk) ?? [];
    const matched = Math.min(srcs.length, tgts.length);
    for (let i = 0; i < matched; i += 1) {
      const from = srcs[i];
      const to = tgts[i];
      const srcPlant = from ? g.layout[from] : undefined;
      if (from && to && srcPlant) movePlans.push({ from, to, plant: { ...srcPlant } });
    }
    for (let i = matched; i < srcs.length; i += 1) {
      const from = srcs[i];
      const pl = from ? g.layout[from] : undefined;
      if (!from || !pl) continue;
      adjustStock(temp, pl.id, pl.stage, 1);
      removalSteps.push({
        kind: 'remove',
        from,
        plant: { ...pl },
        reason: `回收富余花株：${stageName(pl.stage)} ${pl.id}`,
      });
    }
    for (let i = matched; i < tgts.length; i += 1) {
      const to = tgts[i];
      const pl = layout[to];
      if (to && pl) addEntries.push({ to, plant: { ...pl } });
    }
  }
  const steps: Step[] = [...removalSteps];
  const work = cloneLayout(g.layout);
  for (const st of removalSteps) {
    if (st.kind === 'remove' && st.from) delete work[st.from];
  }
  const remainingMoves = movePlans.slice();
  let moveGuard = 0;
  while (remainingMoves.length > 0 && moveGuard < 100000) {
    moveGuard += 1;
    const idx = remainingMoves.findIndex((mv) => work[mv.to] === undefined);
    if (idx >= 0) {
      const mv = remainingMoves.splice(idx, 1)[0];
      if (!mv) break;
      const src = work[mv.from];
      if (!src) {
        addEntries.push({ to: mv.to, plant: { ...mv.plant } });
        continue;
      }
      delete work[mv.from];
      work[mv.to] = { ...src };
      steps.push({
        kind: 'move', from: mv.from, to: mv.to, plant: { ...src },
        reason: `调整花株位置：${stageName(src.stage)} ${src.id}`,
      });
      continue;
    }
    const mv = remainingMoves.shift();
    if (!mv) break;
    const src = work[mv.from];
    if (src) {
      delete work[mv.from];
      adjustStock(temp, src.id, src.stage, 1);
      steps.push({
        kind: 'remove', from: mv.from, plant: { ...src },
        reason: `回收富余花株：${stageName(src.stage)} ${src.id}`,
      });
    }
    addEntries.push({ to: mv.to, plant: { ...mv.plant } });
  }
  const todoAdds = new Map<string, Plant>();
  for (const ad of addEntries) todoAdds.set(ad.to, ad.plant);
  for (const [k, pl] of Object.entries(layout)) {
    if (pl && work[k] === undefined) todoAdds.set(k, { ...pl });
  }
  for (const to of sortKeys([...todoAdds.keys()])) {
    const plant = todoAdds.get(to);
    if (!plant || work[to] !== undefined) continue;
    if (stageCount(temp, plant.id, plant.stage) <= 0) {
      throw new Error(`库存校验异常：无法放置 ${stageName(plant.stage)} ${plant.id} 于 ${to}`);
    }
    adjustStock(temp, plant.id, plant.stage, -1);
    work[to] = { ...plant };
    steps.push({
      kind: 'add', to, plant: { ...plant },
      reason: plant.stage === 'plant' ? '补种亲本' : '补种花苞',
    });
  }

  return steps;
}

function matchesPolicyItems(p: Policy, id: string): boolean {
  if (p.preferred.length === 0) return false;
  if (p.preferred.includes(id)) return true;
  const sp = speciesOf(id);
  return sp !== '' && p.preferred.includes(sp);
}

function initialPlanName(variant: Variant): string {
  if (variant === 'recommended') return '初始重排 · 推荐';
  if (variant === 'breed') return '初始重排 · 繁育机会优先';
  return '初始重排 · 最少调整';
}

function buildFieldSpecs(g: Garden, ctx: Ctx, skipTypicalBlank: boolean): FieldSpec[] {
  const flowerIds = [...new Set(flowers.map((f) => f.id))].sort();
  const specs: FieldSpec[] = [];
  for (const fc of ctx.fields) {
    if (!fc.breed || fc.storage || fc.lockedField) continue;
    const lockedSpecies = new Set<string>();
    for (const [k, pl] of Object.entries(g.layout)) {
      if (!lockedCoord(ctx, k) || ctx.fieldAt.get(k)?.f.id !== fc.f.id) continue;
      const sp = speciesOf(pl.id);
      if (sp) lockedSpecies.add(sp);
    }
    const explicit = hasExplicitSpeciesScope(fc.f, fc.p) || hasHardPolicy(fc.p);
    const needRestrict = explicit || (!fc.p.mix && lockedSpecies.size > 0);
    const allowedIdList = needRestrict
      ? flowerIds.filter(
          (id) =>
            policyAllowsItem(fc.p, id) &&
            (fc.p.mix || lockedSpecies.size === 0 || lockedSpecies.has(speciesOf(id))),
        )
      : [];
    if (needRestrict && allowedIdList.length === 0) continue;
    const allowedIds = needRestrict ? new Set(allowedIdList) : null;
    const allowedSpecies = needRestrict
      ? new Set(allowedIdList.map((id) => speciesOf(id)).filter((s) => s !== ''))
      : null;

    const formation = effectiveFormation(g, fc.f, fc.p);
    const { x, y, w, h } = fc.f;
    const blocked = new Array<boolean>(w * h).fill(false);
    let freeCells = 0;
    let plantSlots = 0;
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        const gx = x + c;
        const gy = y + r;
        const k = keyNow(gx, gy);
        const isBlocked =
          lockedCoord(ctx, k) ||
          g.tiles[k] !== undefined ||
          (fc.p.gap > 0 && c === w - 1) ||
          (!skipTypicalBlank && !spaceCellAllows(g, fc.f, fc.p, fc.code, gx, gy, false));
        blocked[r * w + c] = isBlocked;
        if (!isBlocked) {
          freeCells += 1;
          if (formationCellAllows(fc.f, fc.p, fc.code, gx, gy, formation, skipTypicalBlank)) {
            plantSlots += 1;
          }
        }
      }
    }
    if (freeCells === 0) continue;
    specs.push({
      field: fc.f,
      policy: fc.p,
      code: fc.code,
      formation,
      openGrass: fc.f.boundary === 'open_grass',
      blocked,
      freeCells,
      plantSlots,
      allowedSpecies,
      allowedIds,
    });
  }
  return specs;
}

/** 初始多花系候选的可种田块：默认分区不再作为硬限制，显式策略展开为花名 id 列表。 */
function initialZoneBeds(g: Garden): ZoneBed[] {
  const ctx = makeCtx(g);
  const flowerIds = [...new Set(flowers.map((f) => f.id))].sort();
  const beds: ZoneBed[] = [];
  for (const fc of ctx.fields) {
    if (!fc.breed || fc.storage || fc.lockedField) continue;
    const lockedSpecies = new Set<string>();
    for (const [k, pl] of Object.entries(g.layout)) {
      if (!lockedCoord(ctx, k) || ctx.fieldAt.get(k)?.f.id !== fc.f.id) continue;
      const sp = speciesOf(pl.id);
      if (sp) lockedSpecies.add(sp);
    }
    const explicit = hasExplicitSpeciesScope(fc.f, fc.p) || hasHardPolicy(fc.p);
    const needRestrict = explicit || (!fc.p.mix && lockedSpecies.size > 0);
    const allowed = needRestrict
      ? flowerIds.filter(
          (id) =>
            policyAllowsItem(fc.p, id) &&
            (fc.p.mix || lockedSpecies.size === 0 || lockedSpecies.has(speciesOf(id))),
        )
      : [];
    if (needRestrict && allowed.length === 0) continue;
    const rows: string[][] = [];
    for (let y = fc.f.y; y < fc.f.y + fc.f.h; y += 1) {
      if ((y - fc.f.y) % 2 !== 0) continue;
      let run: string[] = [];
      for (let x = fc.f.x; x < fc.f.x + fc.f.w; x += 1) {
        const k = keyNow(x, y);
        const ok =
          !lockedCoord(ctx, k) &&
          g.tiles[k] === undefined &&
          parentGeometry(fc.f, fc.p, fc.code, x, y);
        if (ok) {
          run.push(k);
        } else if (run.length > 0) {
          rows.push(run);
          run = [];
        }
      }
      if (run.length > 0) rows.push(run);
    }
    if (rows.length === 0) continue;
    beds.push({ id: fc.f.id, x: fc.f.x, y: fc.f.y, mix: fc.p.mix, rows, allowed });
  }
  return beds;
}

/** 可移动背包 + 在田（不含锁定）的成熟株/花苞总库存。 */
function initialCandidateStock(g: Garden): Stock {
  const ctx = makeCtx(g);
  const stock: Stock = {};
  for (const [id, row] of Object.entries(g.stock)) {
    if (!row) continue;
    const plant = safeCount(row.plant);
    const bud = safeCount(row.bud);
    if (plant > 0 || bud > 0) stock[id] = { seed: 0, seedling: 0, bud, plant };
  }
  for (const [k, pl] of Object.entries(g.layout)) {
    if (lockedCoord(ctx, k)) continue;
    if (pl.stage !== 'plant' && pl.stage !== 'bud') continue;
    let rec = stock[pl.id];
    if (!rec) {
      rec = stageRecord();
      stock[pl.id] = rec;
    }
    rec[pl.stage] = (rec[pl.stage] ?? 0) + 1;
  }
  return stock;
}

/** 布局中所有未锁定落点均符合默认区域（parentCellAllows），没有靠溢出重新分区。 */
function defaultPartitionClean(g: Garden, ctx: Ctx, layout: Layout): boolean {
  for (const [k, pl] of Object.entries(layout)) {
    if (lockedCoord(ctx, k)) continue;
    const pt = parseKey(k);
    const fc = ctx.fieldAt.get(k);
    if (!pt || !fc) return false;
    if (!parentCellAllows(g, fc.f, fc.p, fc.code, pt.x, pt.y, pl.id)) return false;
  }
  return true;
}

/** 未锁定的成熟株/花苞是否已全部下地（可移动背包 + 在田库存全部进入目标布局）。 */
function allMovablePlantBudPlanted(g: Garden, ctx: Ctx, layout: Layout): boolean {
  const stock = initialCandidateStock(g);
  let total = 0;
  for (const row of Object.values(stock)) total += (row.plant ?? 0) + (row.bud ?? 0);
  let placed = 0;
  for (const [k, pl] of Object.entries(layout)) {
    if (lockedCoord(ctx, k)) continue;
    if (pl.stage === 'plant' || pl.stage === 'bud') placed += 1;
  }
  return placed >= total;
}

/** 全园可移动成熟株/花苞若只含单一花系则返回其品种，否则返回 null。 */
function movableSingleSpecies(g: Garden): string | null {
  const stock = initialCandidateStock(g);
  let found: string | null = null;
  for (const [id, row] of Object.entries(stock)) {
    if ((row.plant ?? 0) + (row.bud ?? 0) <= 0) continue;
    const sp = speciesOf(id);
    if (!sp) return null;
    if (found === null) found = sp;
    else if (found !== sp) return null;
  }
  return found;
}

/** 对显式有限 maxTasks 的田裁掉超限路线的亲本（高阶优先保留），重建真实布局而非仅隐藏组。 */
function trimLayoutForMaxTasks(g: Garden, ctx: Ctx, source: Layout, deps: DepGraph): Layout | null {
  const layout = cloneLayout(source);
  let changed = false;
  const rankOf = (child: string): number => {
    const q = quality(child);
    if (q === 'gold') return 4;
    if (q === 'purple') return 3;
    if (isGoldPath(deps, child, g.album)) return 2;
    return 1;
  };
  for (const fc of ctx.fields) {
    if (!fc.breed || fc.storage || fc.lockedField) continue;
    const rawMax = fc.p.maxTasks;
    if (rawMax === null || rawMax === undefined) continue;
    const numeric = Number(rawMax);
    if (!Number.isFinite(numeric)) continue;
    const max = Math.max(0, Math.floor(numeric));
    for (let guard = 0; guard < 1000; guard += 1) {
      const groups = currentGroups({ ...g, layout }).filter(
        (grp) => ctx.fieldAt.get(grp.a)?.f.id === fc.f.id,
      );
      const byRecipe = new Map<string, { child: string; groups: Group[] }>();
      for (const grp of groups) {
        const pa = layout[grp.a];
        const pb = layout[grp.b];
        if (!pa || !pb) continue;
        const key = recipeKey(pa.id, pb.id, grp.child);
        const entry = byRecipe.get(key) ?? { child: grp.child, groups: [] };
        entry.groups.push(grp);
        byRecipe.set(key, entry);
      }
      if (byRecipe.size <= max) break;
      const ranked = [...byRecipe.entries()].sort((a, b) => {
        const d = rankOf(b[1].child) - rankOf(a[1].child);
        return d !== 0 ? d : a[0].localeCompare(b[0]);
      });
      let removed = false;
      for (let i = ranked.length - 1; i >= 0; i -= 1) {
        const entry = ranked[i]?.[1];
        if (!entry) continue;
        for (const grp of entry.groups) {
          if (!lockedCoord(ctx, grp.a)) {
            delete layout[grp.a];
            removed = true;
          }
          if (!lockedCoord(ctx, grp.b)) {
            delete layout[grp.b];
            removed = true;
          }
        }
        if (removed) break;
      }
      if (!removed) break;
      changed = true;
    }
  }
  return changed ? layout : null;
}

/**
 * 初始候选评分：MaaPetit 逐株寻找自身全部正交/斜向出苗空位并扫描同田八邻配方（邻株可共享）。
 * 比较顺序：当前终点金紫总数→终点金数→其它覆盖 → 未来同样顺序 →
 * 活跃亲本→下地量 → 花系集中规整→去重实际出苗空位→图鉴缺失数。
 */
function evaluateInitialMaaPetit(g: Garden, plan: Plan): PlanLayers {
  const layout = plan.layout;
  const ctx = makeCtx(g);
  const rules = g.rules;
  const pairChildren = new Map<string, string[]>();
  const usedAsParent = new Set<string>();
  // 终点判定参考完整内置配方链，避免禁用配方把中间紫花提升为终点。
  for (const r of builtinRecipes) {
    usedAsParent.add(r.a);
    usedAsParent.add(r.b);
  }
  for (const r of usableRecipes(g)) {
    if (!r.enabled || r.status === 'unknown') continue;
    if (r.status === 'community' && !rules.community) continue;
    if (!recipeSpeciesValid(r.a, r.b, r.child)) continue;
    for (const [left, right] of [[r.a, r.b], [r.b, r.a]] as const) {
      const key = `${left}\u0000${right}`;
      const list = pairChildren.get(key) ?? [];
      if (!list.includes(r.child)) list.push(r.child);
      pairChildren.set(key, list);
    }
  }
  const isTerminalHigh = (id: string): boolean => {
    const q = quality(id);
    return (q === 'gold' || q === 'purple') && !usedAsParent.has(id);
  };
  const isTerminalGold = (id: string): boolean => quality(id) === 'gold' && !usedAsParent.has(id);
  const terminal = new Set<string>();
  const terminalGold = new Set<string>();
  const other = new Set<string>();
  const futureTerminal = new Set<string>();
  const futureTerminalGold = new Set<string>();
  const futureOther = new Set<string>();
  const missing = new Set<string>();
  const activeParents = new Set<string>();
  const usedSpaces = new Set<string>();
  const canFutureParent = (stage: Stage): boolean =>
    currentParentStage(rules, stage) ||
    ((stage === 'plant' || stage === 'bud') && pendingParentStage(rules, stage));
  const orthOffsets: ReadonlyArray<readonly [number, number]> = [
    [0, -1], [0, 1], [-1, 0], [1, 0],
  ];
  const diagOffsets: ReadonlyArray<readonly [number, number]> = [
    [-1, -1], [1, -1], [-1, 1], [1, 1],
  ];
  const allOffsets: ReadonlyArray<readonly [number, number]> = [...orthOffsets, ...diagOffsets];
  const ownSpaces = (fc: FieldCtx, aKey: string): string[] => {
    const pt = parseKey(aKey);
    if (!pt) return [];
    const collect = (offsets: ReadonlyArray<readonly [number, number]>): string[] => {
      const out: string[] = [];
      for (const [dx, dy] of offsets) {
        const x = pt.x + dx;
        const y = pt.y + dy;
        const sk = keyNow(x, y);
        if (layout[sk] !== undefined) continue;
        if (!spaceCellAllows(g, fc.f, fc.p, fc.code, x, y)) continue;
        out.push(sk);
      }
      return out;
    };
    const orth = collect(orthOffsets);
    return orth.length > 0 ? orth : collect(diagOffsets);
  };
  const addCurrent = (child: string): void => {
    if (isTerminalHigh(child)) {
      terminal.add(child);
      if (isTerminalGold(child)) terminalGold.add(child);
    } else {
      other.add(child);
    }
    if (!g.album.includes(child)) missing.add(child);
  };
  const addFuture = (child: string): void => {
    if (isTerminalHigh(child)) {
      futureTerminal.add(child);
      if (isTerminalGold(child)) futureTerminalGold.add(child);
    } else {
      futureOther.add(child);
    }
    if (!g.album.includes(child)) missing.add(child);
  };
  for (const [aKey, aPlant] of Object.entries(layout)) {
    const fc = ctx.fieldAt.get(aKey);
    if (!fc || !fc.breed || fc.storage) continue;
    const currentA = currentParentStage(rules, aPlant.stage);
    const futureA = canFutureParent(aPlant.stage);
    if (!currentA && !futureA) continue;
    const pt = parseKey(aKey);
    if (!pt) continue;
    const spaces = ownSpaces(fc, aKey);
    if (spaces.length === 0) continue;
    for (const [dx, dy] of allOffsets) {
      const bKey = keyNow(pt.x + dx, pt.y + dy);
      const bPlant = layout[bKey];
      if (!bPlant) continue;
      const bFc = ctx.fieldAt.get(bKey);
      if (!bFc || bFc.f.id !== fc.f.id) continue;
      const children = pairChildren.get(`${aPlant.id}\u0000${bPlant.id}`);
      if (!children || children.length === 0) continue;
      if (currentA && currentParentStage(rules, bPlant.stage)) {
        activeParents.add(aKey);
        for (const space of spaces) usedSpaces.add(space);
        for (const child of children) addCurrent(child);
      }
      if (futureA && canFutureParent(bPlant.stage)) {
        for (const child of children) addFuture(child);
      }
    }
  }
  const draft: Garden = { ...g, layout };
  const groups = currentGroups(draft);
  const pending = pendingGroups(draft, groups);
  const taskAt = new Map<string, string>();
  for (const grp of [...groups, ...pending]) {
    const a = layout[grp.a];
    const b = layout[grp.b];
    if (!a || !b) continue;
    const label = recipeKey(a.id, b.id, grp.child);
    taskAt.set(grp.a, label);
    taskAt.set(grp.b, label);
  }
  const entriesByField = new Map<string, Array<{ x: number; y: number; sp: string; task: string }>>();
  const fieldsBySpecies = new Map<string, Set<string>>();
  const fieldSpecies = new Map<string, Set<string>>();
  const fieldGroups = new Map<string, Set<number>>();
  let placed = 0;
  for (const [k, pl] of Object.entries(layout)) {
    placed++;
    const pt = parseKey(k);
    if (!pt) continue;
    const fc = ctx.fieldAt.get(k);
    if (!fc) continue;
    const sp = speciesOf(pl.id);
    let fset = fieldsBySpecies.get(sp);
    if (!fset) {
      fset = new Set<string>();
      fieldsBySpecies.set(sp, fset);
    }
    fset.add(fc.f.id);
    let spSet = fieldSpecies.get(fc.f.id);
    if (!spSet) {
      spSet = new Set<string>();
      fieldSpecies.set(fc.f.id, spSet);
    }
    spSet.add(sp);
    let gSet = fieldGroups.get(fc.f.id);
    if (!gSet) {
      gSet = new Set<number>();
      fieldGroups.set(fc.f.id, gSet);
    }
    gSet.add(speciesGroup(sp));
    if (!fc.breed || fc.storage) continue;
    const entry = { x: pt.x, y: pt.y, sp, task: taskAt.get(k) ?? `unpaired:${pl.id}` };
    const arr = entriesByField.get(fc.f.id);
    if (arr) arr.push(entry);
    else entriesByField.set(fc.f.id, [entry]);
  }
  let crossField = 0;
  for (const fset of fieldsBySpecies.values()) crossField += Math.max(0, fset.size - 1);
  let groupMix = 0;
  let maxFieldSpecies = 0;
  for (const [fid, spSet] of fieldSpecies) {
    const gSet = fieldGroups.get(fid);
    groupMix += Math.max(0, (gSet?.size ?? 0) - 1);
    maxFieldSpecies = Math.max(maxFieldSpecies, spSet.size);
  }
  let speciesChanges = 0;
  let taskChanges = 0;
  for (const list of entriesByField.values()) {
    list.sort((a, b) => a.y - b.y || a.x - b.x);
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1];
      const cur = list[i];
      if (!prev || !cur) continue;
      if (prev.sp !== cur.sp) speciesChanges++;
      if (prev.task !== cur.task) taskChanges++;
    }
  }
  return {
    progress: [terminal.size, terminalGold.size, other.size],
    opportunity: [futureTerminal.size, futureTerminalGold.size, futureOther.size, activeParents.size, placed],
    utility: [],
    structure: [-groupMix, -crossField, -maxFieldSpecies, -speciesChanges, -taskChanges, usedSpaces.size, missing.size],
    cost: [],
  };
}

// ---------------------------------------------------------------------------
// 每日增量优化
// ---------------------------------------------------------------------------

type ParentOption =
  | { kind: 'existing'; stage: Stage }
  | { kind: 'stock'; stage: Stage }
  | { kind: 'movable'; stage: Stage; from: string };

type DailyMove = { from: string; to: string; plant: Plant };
type DailyAdd = { coord: string; id: string; stage: Stage };
type DailyCandidate = {
  fc: FieldCtx;
  leftKey: string;
  rightKey: string;
  leftId: string;
  rightId: string;
  leftOpt: ParentOption;
  rightOpt: ParentOption;
  space: string;
  moves: DailyMove[];
  adds: DailyAdd[];
  score: number;
  pending: boolean;
  orderKey: string;
};

type DailyConfig = { allowAdjust: boolean; pending: boolean; maxPending: number };
type DailyPrecomputed = {
  allTasksRaw: Task[];
  rawCurrent: Group[];
  rawPending: Group[];
};
type DailyResult = {
  plan: Plan;
  hitPendingCap: boolean;
  hadAdjustments: boolean;
};

function buildDailyPlan(
  g: Garden,
  variant: Variant,
  config: DailyConfig,
  precomputed?: DailyPrecomputed,
): Plan {
  return buildDailyPlanInternal(g, variant, config, precomputed).plan;
}

function buildDailyPlanInternal(
  g: Garden,
  variant: Variant,
  config: DailyConfig,
  precomputed?: DailyPrecomputed,
): DailyResult {
  const ctx = makeCtx(g);
  const allTasksRaw = precomputed ? precomputed.allTasksRaw : buildTasks(g, []);
  const allTaskIds = new Set(allTasksRaw.map((t) => t.id));
  const deps = buildDeps(
    (g.recipes ?? []).filter(
      (r) =>
        r.enabled &&
        r.status !== 'unknown' &&
        (r.status !== 'community' || g.rules.community) &&
        speciesOf(r.a) !== '' &&
        speciesOf(r.a) === speciesOf(r.b) &&
        speciesOf(r.a) === speciesOf(r.child),
    ),
    g.album,
  );
  const taskById = new Map(allTasksRaw.map((t) => [t.id, t] as const));

  const layout = cloneLayout(g.layout);
  const stock = cloneStock(g.stock);
  const groups: Group[] = [];
  const usedParents = new Set<string>();
  const usedSpaces = new Set<string>();
  const fieldTaskIds = new Map<string, Set<string>>();
  const fieldTaskCounts = new Map<string, number>();
  const placedTask = new Map<string, string>();
  const pendingCellsByTask = new Map<string, Set<string>>();

  // 保留现有合理的当前组（互斥、模板/区域/锁定校验）。
  const rawCurrent = precomputed ? precomputed.rawCurrent : currentGroups(g);
  // 已有物理组（当前+等待）的配方映射：供日常候选邻接校验，避免把新组合贴到既有不同配方旁或破坏交替方向。
  const existingRecipeAt = new Map<string, string>();
  {
    const rawPending = precomputed ? precomputed.rawPending : pendingGroups(g, rawCurrent);
    for (const grp of [...rawCurrent, ...rawPending]) {
      const pa = g.layout[grp.a];
      const pb = g.layout[grp.b];
      if (!pa || !pb) continue;
      const tid = recipeKey(pa.id, pb.id, grp.child);
      existingRecipeAt.set(grp.a, tid);
      existingRecipeAt.set(grp.b, tid);
    }
  }
  const fieldRecipes = new Map<string, Set<string>>();
  const fieldSpecies = new Map<string, Set<string>>();
  for (const grp of rawCurrent) {
    if (!hardValidGroup(ctx, grp, allTaskIds, false)) continue;
    const resolved = resolveGroupContexts(ctx.g, grp);
    if (!resolved.ok) continue;
    const pa = layout[grp.a];
    const pb = layout[grp.b];
    if (!pa || !pb) continue;
    const tid = recipeKey(pa.id, pb.id, grp.child);
    const task = taskById.get(tid);
    if (!task) continue;
    const involved = resolved.cells.distinct
      .map((cell) => ctx.byId.get(cell.field.id))
      .filter((fc): fc is FieldCtx => fc !== undefined);
    if (involved.length === 0) continue;
    const policyFail = checkGroupFieldPolicies(
      ctx.g,
      layout,
      resolved.cells,
      grp,
      task.species,
      tid,
      fieldSpecies,
      fieldRecipes,
    );
    if (policyFail) continue;
    recordGroupFieldPolicies(resolved.cells, task.species, tid, fieldSpecies, fieldRecipes);
    groups.push({ ...grp });
    placedTask.set(grp.a, tid);
    placedTask.set(grp.b, tid);
    usedParents.add(grp.a);
    usedParents.add(grp.b);
    usedSpaces.add(grp.space);
    for (const fc of involved) registerFieldTask(fc, task, fieldTaskIds, fieldTaskCounts);
  }

  const limitRaw = g.rules.limit;
  const limit =
    limitRaw === null || limitRaw === undefined
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(Number(limitRaw))
        ? Math.max(0, Math.floor(Number(limitRaw)))
        : Number.POSITIVE_INFINITY;
  const budget = g.budget === null ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(g.budget));
  let adjustments = 0;
  const steps: Step[] = [];

  const baseTasks = buildTasks(g, groups);
  const baseTaskMap = new Map(baseTasks.map((t) => [t.id, t] as const));
  for (const t of baseTasks) {
    if (!taskById.has(t.id)) taskById.set(t.id, t);
  }

  const groupsForTask = (task: Task): Group[] =>
    groups.filter((grp) => {
      const pa = layout[grp.a];
      const pb = layout[grp.b];
      if (!pa || !pb) return false;
      return recipeKey(pa.id, pb.id, grp.child) === task.id;
    });

  const taskCellSet = (task: Task): Set<string> => {
    const set = new Set<string>();
    for (const grp of groupsForTask(task)) {
      set.add(grp.a);
      set.add(grp.b);
      set.add(grp.space);
    }
    const extra = pendingCellsByTask.get(task.id);
    if (extra) for (const k of extra) set.add(k);
    return set;
  };

  const rebuildFieldTasks = (): void => {
    fieldTaskIds.clear();
    fieldTaskCounts.clear();
    placedTask.clear();
    for (const grp of groups) {
      const resolved = resolveGroupContexts(ctx.g, grp);
      if (!resolved.ok) continue;
      const pa = layout[grp.a];
      const pb = layout[grp.b];
      if (!pa || !pb) continue;
      const tid = recipeKey(pa.id, pb.id, grp.child);
      const task = taskById.get(tid);
      if (!task) continue;
      placedTask.set(grp.a, tid);
      placedTask.set(grp.b, tid);
      for (const cell of resolved.cells.distinct) {
        const fc = ctx.byId.get(cell.field.id);
        if (fc) registerFieldTask(fc, task, fieldTaskIds, fieldTaskCounts);
      }
    }
  };

  const fieldOrder = (task: Task): FieldCtx[] => {
    const mine = groupsForTask(task);
    const fieldsWithTask = new Set<string>();
    for (const grp of mine) {
      const resolved = resolveGroupContexts(ctx.g, grp);
      if (!resolved.ok) continue;
      for (const cell of resolved.cells.distinct) fieldsWithTask.add(cell.field.id);
    }
    const scored: { fc: FieldCtx; same: number; score: number }[] = [];
    for (const fc of ctx.fields) {
      if (!fc.breed || fc.storage || fc.lockedField) continue;
      if (!fc.p.mix) {
        let foreign = false;
        for (const [k, pl] of Object.entries(layout)) {
          const pt = parseKey(k);
          if (!pt || !inField(fc.f, pt.x, pt.y)) continue;
          if (speciesOf(pl.id) !== task.species) {
            foreign = true;
            break;
          }
        }
        if (foreign) continue;
      }
      const sc = affinity(g, fc.f, task);
      if (!Number.isFinite(sc)) continue;
      scored.push({ fc, same: fieldsWithTask.has(fc.f.id) ? 1 : 0, score: sc });
    }
    scored.sort((a, b) => b.same - a.same || b.score - a.score || a.fc.idx - b.fc.idx);
    return scored.map((x) => x.fc);
  };

  const movableByFlower = (): Map<string, { from: string; stage: Stage }[]> => {
    const map = new Map<string, { from: string; stage: Stage }[]>();
    if (!config.allowAdjust) return map;
    for (const [k, pl] of Object.entries(layout)) {
      if (usedParents.has(k)) continue;
      if (g.locks.includes(k)) continue;
      const fc = ctx.fieldAt.get(k);
      if (!fc || fc.lockedField) continue;
      if (g.tiles[k] !== undefined) continue;
      if (!currentParentStage(g.rules, pl.stage)) continue;
      const arr = map.get(pl.id);
      if (arr) arr.push({ from: k, stage: pl.stage });
      else map.set(pl.id, [{ from: k, stage: pl.stage }]);
    }
    for (const arr of map.values()) arr.sort((a, b) => coordCompare(a.from, b.from));
    return map;
  };

  const hasAnySupply = (task: Task, pending: boolean): boolean => {
    const countStock = (id: string): number => {
      const rec = stock[id];
      if (!rec) return 0;
      if (pending) {
        return (rec.bud ?? 0) + (currentParentStage(g.rules, 'plant') ? rec.plant ?? 0 : 0);
      }
      return (
        (currentParentStage(g.rules, 'plant') ? rec.plant ?? 0 : 0) +
        (currentParentStage(g.rules, 'bud') ? rec.bud ?? 0 : 0)
      );
    };
    const countLayout = (id: string): number => {
      let n = 0;
      for (const [k, pl] of Object.entries(layout)) {
        if (pl.id !== id || usedParents.has(k)) continue;
        const fc = ctx.fieldAt.get(k);
        if (!fc || fc.lockedField || g.tiles[k] !== undefined) continue;
        if (pending) {
          if (pendingParentStage(g.rules, pl.stage) || currentParentStage(g.rules, pl.stage)) n++;
        } else if (currentParentStage(g.rules, pl.stage)) {
          n++;
        }
      }
      return n;
    };
    const total = (id: string): number => countStock(id) + countLayout(id);
    if (pending) {
      if (!g.rules.eligible.includes('plant') || budEnabled(g.rules)) return false;
      const budCount = (id: string): number => {
        let n = stock[id]?.bud ?? 0;
        for (const [k, pl] of Object.entries(layout)) {
          if (pl.id !== id || usedParents.has(k) || pl.stage !== 'bud') continue;
          const fc = ctx.fieldAt.get(k);
          if (!fc || fc.lockedField || g.tiles[k] !== undefined) continue;
          n++;
        }
        return n;
      };
      if (task.self) return budCount(task.a) >= 1 && total(task.a) >= 2;
      return (
        (budCount(task.a) >= 1 && total(task.b) >= 1) ||
        (budCount(task.b) >= 1 && total(task.a) >= 1)
      );
    }
    if (task.self) return total(task.a) >= 2;
    return total(task.a) >= 1 && total(task.b) >= 1;
  };

  const findBestCandidate = (task: Task, pending: boolean): DailyCandidate | null => {
    if (!hasAnySupply(task, pending)) return null;
    const movable = movableByFlower();
    let best: DailyCandidate | null = null;
    const remainingBudget = budget - adjustments;
    const allowMove = config.allowAdjust && remainingBudget >= 1;

    const cellOptions = (
      fc: FieldCtx,
      cellKey: string,
      x: number,
      y: number,
      id: string,
      leftKey: string,
      rightKey: string,
    ): ParentOption[] => {
      if (!parentCellAllows(g, fc.f, fc.p, fc.code, x, y, id)) return [];
      const occupied = layout[cellKey];
      if (occupied) {
        if (usedParents.has(cellKey)) return [];
        if (occupied.id !== id) return [];
        if (g.tiles[cellKey] !== undefined) return [];
        if (pending) {
          const ok = currentParentStage(g.rules, occupied.stage) || pendingParentStage(g.rules, occupied.stage);
          if (!ok) return [];
        } else if (!currentParentStage(g.rules, occupied.stage)) {
          return [];
        }
        return [{ kind: 'existing', stage: occupied.stage }];
      }
      if (g.locks.includes(cellKey) || usedSpaces.has(cellKey) || g.tiles[cellKey] !== undefined) return [];
      const out: ParentOption[] = [];
      const rec = stock[id];
      if (pending) {
        if ((rec?.bud ?? 0) > 0) out.push({ kind: 'stock', stage: 'bud' });
        if (currentParentStage(g.rules, 'plant') && (rec?.plant ?? 0) > 0) {
          out.push({ kind: 'stock', stage: 'plant' });
        }
      } else {
        if (currentParentStage(g.rules, 'plant') && (rec?.plant ?? 0) > 0) {
          out.push({ kind: 'stock', stage: 'plant' });
        }
        if (currentParentStage(g.rules, 'bud') && (rec?.bud ?? 0) > 0) {
          out.push({ kind: 'stock', stage: 'bud' });
        }
        if (allowMove) {
          const moves = (movable.get(id) ?? []).filter((m) => m.from !== cellKey && m.from !== leftKey && m.from !== rightKey);
          for (const m of moves.slice(0, 3)) {
            out.push({ kind: 'movable', stage: m.stage, from: m.from });
          }
        }
      }
      return out;
    };

    const spaceFor = (fc: FieldCtx, leftKey: string, rightKey: string): string | null => {
      const lp = parseKey(leftKey);
      const rp = parseKey(rightKey);
      if (!lp || !rp) return null;
      const raw = Number.isFinite(g.rules.distance) ? Math.floor(g.rules.distance) : 1;
      const d = Math.max(1, Math.min(4, raw));
      const spawnEither = g.rules.spawn === 'either';
      const cand = new Set<string>();
      for (const origin of [lp, rp]) {
        for (let dy = -d; dy <= d; dy++) {
          for (let dx = -d; dx <= d; dx++) {
            if (dx === 0 && dy === 0) continue;
            const k = keyNow(origin.x + dx, origin.y + dy);
            if (k === leftKey || k === rightKey) continue;
            cand.add(k);
          }
        }
      }
      for (const k of [...cand].sort(coordCompare)) {
        if (k === leftKey || k === rightKey) continue;
        const pt = parseKey(k);
        if (!pt || !inField(fc.f, pt.x, pt.y)) continue;
        if (layout[k] || usedSpaces.has(k) || g.locks.includes(k)) continue;
        if (!spaceAllowedCell(ctx, fc, pt.x, pt.y)) continue;
        const nA = neighbors(g, k, leftKey);
        const nB = neighbors(g, k, rightKey);
        if (!(spawnEither ? nA || nB : nA && nB)) continue;
        return k;
      }
      return null;
    };

    const cellSet = taskCellSet(task);
    const candidateFields = fieldOrder(task);

    const consider = (
      fc: FieldCtx,
      leftKey: string,
      rightKey: string,
      leftId: string,
      rightId: string,
      leftOpt: ParentOption,
      rightOpt: ParentOption,
    ): void => {
      if (leftOpt.kind === 'stock' || rightOpt.kind === 'stock') {
        // 库存扣减校验
        const need = new Map<string, number>();
        const addNeed = (id: string, opt: ParentOption): void => {
          if (opt.kind !== 'stock') return;
          const k = `${id}\u0000${opt.stage}`;
          need.set(k, (need.get(k) ?? 0) + 1);
        };
        addNeed(leftId, leftOpt);
        addNeed(rightId, rightOpt);
        for (const [k, n] of need) {
          const sep = k.indexOf('\u0000');
          const id = k.slice(0, sep);
          const stage = k.slice(sep + 1) as Stage;
          if ((stock[id]?.[stage] ?? 0) < n) return;
        }
      }
      const moves: DailyMove[] = [];
      const adds: DailyAdd[] = [];
      const pushParent = (cellKey: string, id: string, opt: ParentOption): boolean => {
        if (opt.kind === 'stock') {
          adds.push({ coord: cellKey, id, stage: opt.stage });
          return true;
        }
        if (opt.kind === 'movable') {
          if (opt.from === leftKey || opt.from === rightKey) return false;
          const src = layout[opt.from];
          if (!src) return false;
          moves.push({ from: opt.from, to: cellKey, plant: { ...src } });
          return true;
        }
        return true;
      };
      if (!pushParent(leftKey, leftId, leftOpt)) return;
      if (!pushParent(rightKey, rightId, rightOpt)) return;
      if (moves.length > 1) return;
      if (moves.length === 1 && moves[0]) {
        if (moves[0].from === leftKey || moves[0].from === rightKey) return;
      }
      if (moves.length > remainingBudget) return;
      if (pending) {
        const hasBud =
          (leftOpt.kind !== 'existing' && leftOpt.stage === 'bud') ||
          (rightOpt.kind !== 'existing' && rightOpt.stage === 'bud') ||
          (leftKey && layout[leftKey]?.stage === 'bud') ||
          (rightKey && layout[rightKey]?.stage === 'bud');
        if (!hasBud) return;
      }
      if (leftOpt.kind === 'existing' && rightOpt.kind === 'existing') {
        if (usedParents.has(leftKey) || usedParents.has(rightKey)) return;
      }
      const movedFrom = new Set<string>();
      if (leftOpt.kind === 'movable') movedFrom.add(leftOpt.from);
      if (rightOpt.kind === 'movable') movedFrom.add(rightOpt.from);
      const pendingTaskAt = (key: string): string | undefined => {
        for (const [tid, set] of pendingCellsByTask) if (set.has(key)) return tid;
        return undefined;
      };
      for (const selfKey of [leftKey, rightKey]) {
        const pt = parseKey(selfKey);
        if (!pt) continue;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nk = keyNow(pt.x + dx, pt.y + dy);
            if (nk === leftKey || nk === rightKey) continue;
            if (!layout[nk]) continue;
            if (movedFrom.has(nk)) continue;
            if (!neighbors(g, selfKey, nk)) continue;
            const placedTaskId = placedTask.get(nk);
            if (placedTaskId !== undefined && placedTaskId !== task.id) return;
            const knownTask = placedTaskId ?? pendingTaskAt(nk) ?? existingRecipeAt.get(nk);
            if (knownTask !== undefined && knownTask !== task.id && speciesOf(layout[nk]!.id) === task.species) return;
          }
        }
      }
      // 同行左右外侧：同配方连续杂交必须保持 ABAB/BABA，禁止相邻组独立反转造成 ABBA/BAAB。
      if (!task.self) {
        const lp = parseKey(leftKey);
        const rp = parseKey(rightKey);
        if (lp && rp) {
          const sides: Array<[string, string]> = [
            [keyNow(lp.x - 1, lp.y), leftId],
            [keyNow(rp.x + 1, rp.y), rightId],
          ];
          for (const [nk, adjacentId] of sides) {
            if (movedFrom.has(nk)) continue;
            if (!layout[nk]) continue;
            const otherTask = placedTask.get(nk) ?? pendingTaskAt(nk) ?? existingRecipeAt.get(nk);
            if (otherTask !== task.id) continue;
            if (layout[nk]!.id === adjacentId) return;
          }
        }
      }
      const space = spaceFor(fc, leftKey, rightKey);
      if (!space) return;
      let score = 0;
      const aff = affinity(g, fc.f, task);
      if (Number.isFinite(aff)) score += aff * 0.2;
      let near = Number.POSITIVE_INFINITY;
      for (const c of [leftKey, rightKey]) {
        const pt = parseKey(c);
        if (!pt) continue;
        for (const ec of cellSet) {
          const ep = parseKey(ec);
          if (!ep) continue;
          const dist = Math.abs(pt.x - ep.x) + Math.abs(pt.y - ep.y);
          if (dist < near) near = dist;
        }
      }
      if (cellSet.size > 0) score += Math.max(0, 520 - near * 12);
      else {
        const lp = parseKey(leftKey);
        if (lp) score += Math.max(0, 120 - (lp.x - fc.f.x) - (lp.y - fc.f.y) * 2);
      }
      if (leftOpt.kind === 'existing') score += 900;
      if (rightOpt.kind === 'existing') score += 900;
      score -= moves.length * 360;
      if (pending) score -= 5;
      const orderKey = `${leftKey}|${rightKey}|${space}`;
      if (
        !best ||
        score > best.score + 1e-9 ||
        (Math.abs(score - best.score) <= 1e-9 && orderKey < best.orderKey)
      ) {
        best = {
          fc,
          leftKey,
          rightKey,
          leftId,
          rightId,
          leftOpt,
          rightOpt,
          space,
          moves,
          adds,
          score,
          pending,
          orderKey,
        };
      }
    };

    for (const fc of candidateFields) {
      if (!canAddTaskToField(fc, task, fieldTaskIds, fieldTaskCounts)) continue;
      const template = fc.p.template;
      if (template === 'checker') continue;
      const rowsLike = template === 'rows' || template === 'auto';
      for (let ly = 0; ly < fc.f.h; ly++) {
        if (rowsLike && ly % 2 !== 0) continue;
        for (let lx = 0; lx + 1 < fc.f.w; lx++) {
          const x1 = fc.f.x + lx;
          const x2 = x1 + 1;
          const y = fc.f.y + ly;
          const leftKey = keyNow(x1, y);
          const rightKey = keyNow(x2, y);
          const orientations: [string, string][] = task.self
            ? [[task.a, task.a]]
            : [
                [task.a, task.b],
                [task.b, task.a],
              ];
          for (const [leftId, rightId] of orientations) {
            const leftOptions = cellOptions(fc, leftKey, x1, y, leftId, leftKey, rightKey);
            if (leftOptions.length === 0) continue;
            const rightOptions = cellOptions(fc, rightKey, x2, y, rightId, leftKey, rightKey);
            if (rightOptions.length === 0) continue;
            for (const lo of leftOptions) {
              for (const ro of rightOptions) {
                if (lo.kind === 'movable' && ro.kind === 'movable' && lo.from === ro.from) continue;
                if (lo.kind === 'movable' && ro.kind === 'existing' && lo.from === rightKey) continue;
                if (ro.kind === 'movable' && lo.kind === 'existing' && ro.from === leftKey) continue;
                consider(fc, leftKey, rightKey, leftId, rightId, lo, ro);
              }
            }
          }
        }
      }
    }
    return best;
  };

  const applyCandidate = (task: Task, cand: DailyCandidate): void => {
    for (const mv of cand.moves) {
      const src = layout[mv.from];
      if (!src) continue;
      delete layout[mv.from];
      layout[mv.to] = { ...src };
      steps.push({
        kind: 'move',
        from: mv.from,
        to: mv.to,
        plant: { ...src },
        reason: `日常调整：移动未配对 ${src.id} 加入 ${task.child}（${task.a} × ${task.b}）`,
      });
      adjustments++;
    }
    for (const ad of cand.adds) {
      const have = stock[ad.id]?.[ad.stage] ?? 0;
      if (have <= 0) continue;
      const recAd = stock[ad.id];
      if (recAd) recAd[ad.stage] = have - 1;
      layout[ad.coord] = { id: ad.id, stage: ad.stage };
      steps.push({
        kind: 'add',
        to: ad.coord,
        plant: { id: ad.id, stage: ad.stage },
        reason: cand.pending
          ? `日常预留花苞：${ad.id} 用于 ${task.child}（${task.a} × ${task.b}）`
          : `日常补全：使用背包繁育 ${task.child}（${task.a} × ${task.b}）`,
      });
    }
    usedParents.add(cand.leftKey);
    usedParents.add(cand.rightKey);
    usedSpaces.add(cand.space);
    placedTask.set(cand.leftKey, task.id);
    placedTask.set(cand.rightKey, task.id);
    if (cand.pending) {
      let extra = pendingCellsByTask.get(task.id);
      if (!extra) {
        extra = new Set<string>();
        pendingCellsByTask.set(task.id, extra);
      }
      extra.add(cand.leftKey);
      extra.add(cand.rightKey);
      extra.add(cand.space);
    } else {
      const grp: Group = { a: cand.leftKey, b: cand.rightKey, space: cand.space, child: task.child };
      groups.push(grp);
      registerFieldTask(cand.fc, task, fieldTaskIds, fieldTaskCounts);
    }
  };

  let shrinkCount = 0;
  const shrinkOne = (blockedTask: Task, pendingMode: boolean): boolean => {
    if (!config.allowAdjust) return false;
    if (shrinkCount >= 4) return false;
    if (budget - adjustments < 2) return false;
    let pickIndex = -1;
    let pickPriority = Number.POSITIVE_INFINITY;
    let pickCompleted = false;
    for (let i = 0; i < groups.length; i++) {
      const grp = groups[i];
      if (!grp) continue;
      const pa = layout[grp.a];
      const pb = layout[grp.b];
      if (!pa || !pb) continue;
      const tid = recipeKey(pa.id, pb.id, grp.child);
      if (tid === blockedTask.id) continue;
      const t = taskById.get(tid) ?? baseTaskMap.get(tid);
      const pri = t ? t.priority : -1;
      const completed = g.album.includes(grp.child);
      if (pri >= blockedTask.priority && !completed) continue;
      const fa = ctx.fieldAt.get(grp.a);
      if (!fa || fa.lockedField) continue;
      // 只在阻塞任务可合法落位的同一子域内缩减，避免跨区拆无关任务。
      if (!Number.isFinite(affinity(g, fa.f, blockedTask))) continue;
      if (fa.p.maxTasks !== null && fa.p.maxTasks !== undefined) {
        const set = fieldTaskIds.get(fa.f.id);
        if (set && !set.has(blockedTask.id) && set.size >= fa.p.maxTasks && !set.has(tid)) continue;
      }
      // 锁定的花株/田不可移出。
      let locked = false;
      for (const coord of [grp.a, grp.b]) {
        const pt = parseKey(coord);
        if (!pt) {
          locked = true;
          break;
        }
        const fc = ctx.fieldAt.get(coord);
        if (!fc || fc.lockedField || g.locks.includes(coord)) {
          locked = true;
          break;
        }
      }
      if (locked) continue;
      if (
        pri < pickPriority ||
        (pri === pickPriority && completed && !pickCompleted)
      ) {
        pickIndex = i;
        pickPriority = pri;
        pickCompleted = completed;
      }
    }
    if (pickIndex < 0) return false;
    const grp = groups[pickIndex];
    if (!grp) return false;
    const savedLayout = cloneLayout(layout);
    const savedStock = cloneStock(stock);
    const savedGroups = groups.slice();
    const savedParents = new Set(usedParents);
    const savedSpaces = new Set(usedSpaces);
    const savedSteps = steps.length;
    const savedAdj = adjustments;
    for (const coord of [grp.a, grp.b]) {
      const pl = layout[coord];
      if (!pl) continue;
      adjustStock(stock, pl.id, pl.stage, 1);
      delete layout[coord];
      usedParents.delete(coord);
      steps.push({
        kind: 'remove',
        from: coord,
        plant: { ...pl },
        reason: `日常缩减低优先级任务：${grp.child} 让位给 ${blockedTask.child}`,
      });
      adjustments++;
    }
    usedSpaces.delete(grp.space);
    groups.splice(pickIndex, 1);
    rebuildFieldTasks();
    // 确实能在对应子域形成新组才保留缩减，否则完整回滚。
    const trial = findBestCandidate(blockedTask, pendingMode);
    if (!trial) {
      for (const k of Object.keys(layout)) delete layout[k];
      for (const [k, v] of Object.entries(savedLayout)) layout[k] = v;
      for (const k of Object.keys(stock)) delete stock[k];
      for (const [k, v] of Object.entries(savedStock)) stock[k] = v;
      groups.splice(0, groups.length, ...savedGroups);
      usedParents.clear();
      for (const k of savedParents) usedParents.add(k);
      usedSpaces.clear();
      for (const k of savedSpaces) usedSpaces.add(k);
      steps.length = savedSteps;
      adjustments = savedAdj;
      rebuildFieldTasks();
      return false;
    }
    shrinkCount++;
    return true;
  };

  const desiredClamp = (task: Task, current: number): number => {
    if (g.mode === 'balanced') {
      return Math.max(current, Math.min(task.spaces, task.goal ?? task.spaces));
    }
    if (!allowTaskForPlacement(g, task, deps, 'daily')) return current;
    const cap = completedCap(g, task, deps);
    if (Number.isFinite(cap)) return Math.max(current, Math.min(task.spaces, cap));
    return task.spaces;
  };

  // 1. 当前成熟组增量补全（先空位新增/配对未配对，必要时缩减低优先级组）。
  let loops = 0;
  let progress = true;
  while (progress && loops < 80) {
    loops++;
    progress = false;
    for (const task of baseTasks) {
      if (groups.length >= limit) break;
      if (!allowTaskForPlacement(g, task, deps, 'daily')) continue;
      let guard = 0;
      while (guard < 40) {
        guard++;
        if (groups.length >= limit) break;
        const current = groupsForTask(task).length;
        const desired = desiredClamp(task, current);
        if (current >= desired) break;
        const cand = findBestCandidate(task, false);
        if (cand) {
          applyCandidate(task, cand);
          progress = true;
          continue;
        }
        if (!hasAnySupply(task, false)) break;
        if (shrinkOne(task, false)) {
          progress = true;
          continue;
        }
        break;
      }
    }
  }

  // 2. 花苞待成熟位置增量安排（不进入 plan.groups）。
  let hitPendingCap = false;
  if (config.pending && g.rules.eligible.includes('plant') && !budEnabled(g.rules)) {
    for (const task of baseTasks) {
      if (groups.length >= limit) break;
      if (!allowTaskForPlacement(g, task, deps, 'daily')) continue;
      const cap = completedCap(g, task, deps);
      const currentCount = groupsForTask(task).length;
      if (Number.isFinite(cap) && currentCount >= cap) continue;
      let pendingMax = config.maxPending;
      if (g.mode === 'balanced' && Number.isFinite(cap)) {
        pendingMax = Math.min(pendingMax, Math.max(0, cap - currentCount));
        if (pendingMax <= 0) continue;
      }
      let made = 0;
      let guard = 0;
      while (made < pendingMax && guard < 30) {
        guard++;
        if (groups.length >= limit) break;
        const cand = findBestCandidate(task, true);
        if (cand) {
          applyCandidate(task, cand);
          made++;
          continue;
        }
        if (!hasAnySupply(task, true)) break;
        if (shrinkOne(task, true)) continue;
        break;
      }
      if (made >= config.maxPending) hitPendingCap = true;
    }
  }

  // 3. 全库存补种：将背包剩余成熟花株与花苞按横排模板补入现有布局空位（新增不计搬动预算）。
  const runDailyFill = (): void => {
    const usableDaily = (g.recipes ?? []).filter(
      (r) =>
        r.enabled &&
        r.status !== 'unknown' &&
        (r.status !== 'community' || g.rules.community) &&
        speciesOf(r.a) !== '' &&
        speciesOf(r.a) === speciesOf(r.b) &&
        speciesOf(r.a) === speciesOf(r.child),
    );
    const neededDaily = new Set<string>();
    {
      let changedNeeded = true;
      for (const r of usableDaily) if (!g.album.includes(r.child)) { neededDaily.add(r.a); neededDaily.add(r.b); }
      let guard = 0;
      while (changedNeeded && guard < 64) {
        guard += 1;
        changedNeeded = false;
        for (const r of usableDaily) {
          if (!neededDaily.has(r.child)) continue;
          if (!neededDaily.has(r.a)) { neededDaily.add(r.a); changedNeeded = true; }
          if (!neededDaily.has(r.b)) { neededDaily.add(r.b); changedNeeded = true; }
        }
      }
    }
    const tierOfRecipe = (r: { child: string }): number =>
      !g.album.includes(r.child) ? 0 : neededDaily.has(r.child) ? 1 : 2;
    const taskPriorityOfRecipe = (r: { a: string; b: string; child: string }): number =>
      taskById.get(recipeKey(r.a, r.b, r.child))?.priority ?? 0;
    // 升序排 tier（未解锁目标优先），同一 tier 内按任务 priority 降序（越大越优先）。
    const dailyRecipes = usableDaily
      .map((r) => ({
        a: r.a,
        b: r.b,
        child: r.child,
        self: r.a === r.b,
        key: recipeKey(r.a, r.b, r.child),
        tier: tierOfRecipe(r),
        priority: taskPriorityOfRecipe(r),
      }))
      .sort((x, y) => x.tier - y.tier || y.priority - x.priority || x.key.localeCompare(y.key));
    const recipesBySpeciesDaily = new Map<string, typeof dailyRecipes>();
    for (const r of dailyRecipes) {
      const sp = speciesOf(r.a);
      const list = recipesBySpeciesDaily.get(sp) ?? [];
      list.push(r);
      recipesBySpeciesDaily.set(sp, list);
    }
    const speciesFlowerIds = new Map<string, string[]>();
    for (const f of flowers) {
      const arr = speciesFlowerIds.get(f.species) ?? [];
      arr.push(f.id);
      speciesFlowerIds.set(f.species, arr);
    }
    const rem = new Map<string, { plant: number; bud: number }>();
    for (const [id, row] of Object.entries(stock)) {
      const plant = row?.plant ?? 0;
      const bud = row?.bud ?? 0;
      if (plant > 0 || bud > 0) rem.set(id, { plant, bud });
    }
    if (rem.size > 0) {
      type DayPair = { left: Stage; right: Stage };
      type DayBlock =
        | { kind: 'pair'; key: string; child: string; leftId: string; rightId: string; pairs: DayPair[] }
        | { kind: 'single'; id: string; cells: Stage[] };
      type DayPack = {
        fc: FieldCtx;
        dedicated: boolean;
        rows: Array<{ fc: FieldCtx; y: number; startX: number; width: number; used: number }>;
      };
      const buildDayPacks = (sp: string, overflow: boolean): DayPack[] => {
        const ids = speciesFlowerIds.get(sp) ?? [];
        const packs: DayPack[] = [];
        for (const fc of ctx.fields) {
          if (!fc.breed || fc.storage || fc.lockedField) continue;
          if (overflow) {
            if (!fc.p.mix || hasExplicitSpeciesScope(fc.f, fc.p)) continue;
          } else if (!fc.p.mix) {
            let foreign = false;
            for (const [k, pl] of Object.entries(layout)) {
              const pt = parseKey(k);
              if (!pt || !inField(fc.f, pt.x, pt.y)) continue;
              if (speciesOf(pl.id) !== sp) { foreign = true; break; }
            }
            if (foreign) continue;
          }
          const rows: DayPack['rows'] = [];
          for (let ly = 0; ly < fc.f.h; ly += 2) {
            const y = fc.f.y + ly;
            let lx = 0;
            while (lx < fc.f.w) {
              const freeAt = (ix: number): boolean => {
                if (ix < 0 || ix >= fc.f.w) return false;
                const x = fc.f.x + ix;
                const k = keyNow(x, y);
                if (layout[k] || usedSpaces.has(k) || g.locks.includes(k) || g.tiles[k] !== undefined) return false;
                if (!parentGeometry(fc.f, fc.p, fc.code, x, y)) return false;
                if (overflow) return true;
                return ids.some((id) => parentCellAllows(g, fc.f, fc.p, fc.code, x, y, id));
              };
              while (lx < fc.f.w && !freeAt(lx)) lx += 1;
              const start = lx;
              while (lx < fc.f.w && freeAt(lx)) lx += 1;
              let s = start;
              let e = lx;
              if (e <= s) continue;
              if (s > 0 && layout[keyNow(fc.f.x + s - 1, y)]) s += 1;
              if (e < fc.f.w && layout[keyNow(fc.f.x + e, y)]) e -= 1;
              // 清理与既有花株紧邻的首尾空格，保证不同配方/单株之间至少留一列。
              while (e > s && s > 0 && layout[keyNow(fc.f.x + s - 1, y)]) s += 1;
              while (e > s && e < fc.f.w && layout[keyNow(fc.f.x + e, y)]) e -= 1;
              if (e > s) rows.push({ fc, y, startX: fc.f.x + s, width: e - s, used: 0 });
            }
          }
          if (rows.length === 0) continue;
          const prefSpecies = new Set(fc.p.preferred.map((id) => speciesOf(id)).filter(Boolean));
          const dedicated = prefSpecies.size === 1 && prefSpecies.has(sp);
          packs.push({ fc, dedicated, rows });
        }
        packs.sort((a, b) => Number(b.dedicated) - Number(a.dedicated) || a.fc.f.x - b.fc.f.x || a.fc.f.y - b.fc.f.y);
        return packs;
      };

      const findDailySpace = (fc: FieldCtx, leftKey: string, rightKey: string): string | null => {
        const lp = parseKey(leftKey);
        const rp = parseKey(rightKey);
        if (!lp || !rp) return null;
        const candidates: Array<[number, number]> = [
          [lp.x, lp.y + 1],
          [rp.x, rp.y + 1],
          [lp.x, lp.y - 1],
          [rp.x, rp.y - 1],
        ];
        for (const [sx, sy] of candidates) {
          if (sx < fc.f.x || sx >= fc.f.x + fc.f.w || sy < fc.f.y || sy >= fc.f.y + fc.f.h) continue;
          const sk = keyNow(sx, sy);
          if (layout[sk] || usedSpaces.has(sk) || g.locks.includes(sk) || g.tiles[sk] !== undefined) continue;
          if (!spaceAllowedCell(ctx, fc, sx, sy)) continue;
          if (!neighbors(g, sk, leftKey) || !neighbors(g, sk, rightKey)) continue;
          return sk;
        }
        return null;
      };

      const placeDayBlock = (block: DayBlock, packs: DayPack[]): DayBlock | null => {
        if (block.kind === 'single') {
          let idx = 0;
          for (const pack of packs) {
            for (const row of pack.rows) {
              if (idx >= block.cells.length) break;
              const gap = row.used > 0 ? 1 : 0;
              const avail = row.width - row.used - gap;
              if (avail <= 0) continue;
              const take = Math.min(block.cells.length - idx, avail);
              const offset = row.used + gap;
              let placed = 0;
              let lastJ = -1;
              for (let j = 0; j < take; j += 1) {
                const x = row.startX + offset + j;
                const key = keyNow(x, row.y);
                if (layout[key] || g.locks.includes(key) || g.tiles[key] !== undefined) continue;
                const stage = block.cells[idx + placed]!;
                layout[key] = { id: block.id, stage };
                const rec = stock[block.id];
                if (rec) rec[stage] = Math.max(0, rec[stage] - 1);
                steps.push({
                  kind: 'add', to: key, plant: { id: block.id, stage },
                  reason: `日常补种：${block.id}（${stage === 'plant' ? '花株' : '花苞'}）`,
                });
                placed += 1;
                lastJ = j;
              }
              if (lastJ >= 0) row.used = offset + lastJ + 1;
              idx += placed;
              if (placed === 0) continue;
            }
            if (idx >= block.cells.length) break;
          }
          return idx < block.cells.length ? { kind: 'single', id: block.id, cells: block.cells.slice(idx) } : null;
        }
        let idx = 0;
        for (const pack of packs) {
          if (pack.fc.p.maxTasks !== null && pack.fc.p.maxTasks !== undefined) {
            const existing = fieldTaskIds.get(pack.fc.f.id);
            const max = Number.isFinite(Number(pack.fc.p.maxTasks)) ? Math.max(0, Math.floor(Number(pack.fc.p.maxTasks))) : Infinity;
            if (existing && !existing.has(block.key) && existing.size >= max) continue;
          }
          for (const row of pack.rows) {
            if (idx >= block.pairs.length) break;
            const gap = row.used > 0 ? 1 : 0;
            const avail = row.width - row.used - gap;
            if (avail < 2) continue;
            const maxTake = Math.floor(avail / 2);
            const remainPairs = block.pairs.length - idx;
            let take = Math.min(maxTake, remainPairs);
            if (take <= 0) continue;
            // 预分配当前成熟组的繁育空位；空位不足时缩短本次块长度。
            const spaces: Array<string | null> = [];
            try {
              for (let j = 0; j < take; j += 1) {
                const pair = block.pairs[idx + j]!;
                const x = row.startX + row.used + gap + j * 2;
                const lk = keyNow(x, row.y);
                const rk = keyNow(x + 1, row.y);
                if (
                  layout[lk] || layout[rk] || g.locks.includes(lk) || g.locks.includes(rk) ||
                  g.tiles[lk] !== undefined || g.tiles[rk] !== undefined ||
                  !hardPlantCellAllowed(g, pack.fc.f, pack.fc.p, x, row.y, block.leftId) ||
                  !hardPlantCellAllowed(g, pack.fc.f, pack.fc.p, x + 1, row.y, block.rightId)
                ) { take = j; break; }
                const currentPair = currentParentStage(g.rules, pair.left) && currentParentStage(g.rules, pair.right);
                if (currentPair) {
                  const sp = findDailySpace(pack.fc, lk, rk);
                  if (!sp) { take = j; break; }
                  spaces.push(sp);
                } else {
                  spaces.push(null);
                }
              }
            } catch { take = 0; }
            if (take <= 0) continue;
            const offset = row.used + gap;
            for (let j = 0; j < take; j += 1) {
              const pair = block.pairs[idx + j]!;
              const x = row.startX + offset + j * 2;
              const lk = keyNow(x, row.y);
              const rk = keyNow(x + 1, row.y);
              layout[lk] = { id: block.leftId, stage: pair.left };
              layout[rk] = { id: block.rightId, stage: pair.right };
              const recL = stock[block.leftId];
              if (recL) recL[pair.left] = Math.max(0, recL[pair.left] - 1);
              const recR = stock[block.rightId];
              if (recR) recR[pair.right] = Math.max(0, recR[pair.right] - 1);
              steps.push({
                kind: 'add', to: lk, plant: { id: block.leftId, stage: pair.left },
                reason: `日常补种：${block.leftId} × ${block.rightId} → ${block.child}`,
              });
              steps.push({
                kind: 'add', to: rk, plant: { id: block.rightId, stage: pair.right },
                reason: `日常补种：${block.leftId} × ${block.rightId} → ${block.child}`,
              });
              usedParents.add(lk);
              usedParents.add(rk);
              placedTask.set(lk, block.key);
              placedTask.set(rk, block.key);
              const currentPair = currentParentStage(g.rules, pair.left) && currentParentStage(g.rules, pair.right);
              if (currentPair) {
                const sp = spaces[j] ?? null;
                if (sp) {
                  usedSpaces.add(sp);
                  groups.push({ a: lk, b: rk, space: sp, child: block.child });
                  registerFieldTask(pack.fc, taskById.get(block.key) ?? {
                    id: block.key, recipeId: block.key, species: speciesOf(block.leftId), child: block.child,
                    a: block.leftId, b: block.rightId, self: block.leftId === block.rightId,
                    adultA: 0, adultB: 0, pendingA: 0, pendingB: 0, invest: 0, spaces: 0,
                    unlocked: g.album.includes(block.child), priority: 0, fields: [], current: 0,
                  }, fieldTaskIds, fieldTaskCounts);
                }
              } else {
                let cellSetPending = pendingCellsByTask.get(block.key);
                if (!cellSetPending) {
                  cellSetPending = new Set<string>();
                  pendingCellsByTask.set(block.key, cellSetPending);
                }
                cellSetPending.add(lk);
                cellSetPending.add(rk);
                if (spaces[j]) cellSetPending.add(spaces[j]!);
              }
            }
            row.used = offset + take * 2;
            idx += take;
          }
          if (idx >= block.pairs.length) break;
        }
        return idx < block.pairs.length
          ? { ...block, pairs: block.pairs.slice(idx) }
          : null;
      };

      const speciesWithStock = [...new Set([...rem.keys()].map((id) => speciesOf(id)))].filter(Boolean);
      const leftoverBlocks: DayBlock[] = [];
      for (const sp of speciesWithStock) {
        const ids = speciesFlowerIds.get(sp) ?? [];
        const countOf = (id: string): { plant: number; bud: number } => {
          let rec = rem.get(id);
          if (!rec) { rec = { plant: 0, bud: 0 }; rem.set(id, rec); }
          return rec;
        };
        const blocks: DayBlock[] = [];
        for (const r of recipesBySpeciesDaily.get(sp) ?? []) {
          const ca = countOf(r.a);
          const cb = r.a === r.b ? ca : countOf(r.b);
          const pairs: DayPair[] = [];
          if (r.self) {
            const cur = Math.floor(ca.plant / 2);
            ca.plant -= cur * 2;
            for (let i = 0; i < cur; i += 1) pairs.push({ left: 'plant', right: 'plant' });
            const bb = Math.floor(ca.bud / 2);
            ca.bud -= bb * 2;
            for (let i = 0; i < bb; i += 1) pairs.push({ left: 'bud', right: 'bud' });
            if (ca.bud >= 1 && ca.plant >= 1) { ca.bud -= 1; ca.plant -= 1; pairs.push({ left: 'bud', right: 'plant' }); }
            if (pairs.length > 0) blocks.push({ kind: 'pair', key: r.key, child: r.child, leftId: r.a, rightId: r.a, pairs });
            continue;
          }
          const cur = Math.min(ca.plant, cb.plant);
          ca.plant -= cur; cb.plant -= cur;
          for (let i = 0; i < cur; i += 1) pairs.push({ left: 'plant', right: 'plant' });
          const maxPending = Math.min(ca.plant + ca.bud, cb.plant + cb.bud, ca.bud + cb.bud);
          const sets: Record<'bb' | 'pb' | 'bp', number> = { bb: 0, pb: 0, bp: 0 };
          for (let k = 0; k < maxPending; k += 1) {
            const options: Array<{ kind: 'bb' | 'pb' | 'bp'; score: number }> = [];
            const consider = (kind: 'bb' | 'pb' | 'bp', l: Stage, rr: Stage): void => {
              const pa2 = ca.plant - (l === 'plant' ? 1 : 0);
              const ba2 = ca.bud - (l === 'bud' ? 1 : 0);
              const pb2 = cb.plant - (rr === 'plant' ? 1 : 0);
              const bb2 = cb.bud - (rr === 'bud' ? 1 : 0);
              if (pa2 < 0 || ba2 < 0 || pb2 < 0 || bb2 < 0) return;
              options.push({ kind, score: Math.min(pa2 + ba2, pb2 + bb2, ba2 + bb2) });
            };
            consider('bb', 'bud', 'bud');
            consider('pb', 'plant', 'bud');
            consider('bp', 'bud', 'plant');
            if (options.length === 0) break;
            options.sort((x, y) => y.score - x.score || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0));
            const pick = options[0]!;
            if (pick.kind === 'bb') { ca.bud -= 1; cb.bud -= 1; }
            else if (pick.kind === 'pb') { ca.plant -= 1; cb.bud -= 1; }
            else { ca.bud -= 1; cb.plant -= 1; }
            sets[pick.kind] += 1;
          }
          for (let i = 0; i < sets.bb; i += 1) pairs.push({ left: 'bud', right: 'bud' });
          for (let i = 0; i < sets.pb; i += 1) pairs.push({ left: 'plant', right: 'bud' });
          for (let i = 0; i < sets.bp; i += 1) pairs.push({ left: 'bud', right: 'plant' });
          if (pairs.length > 0) blocks.push({ kind: 'pair', key: r.key, child: r.child, leftId: r.a, rightId: r.b, pairs });
        }
        // 仅保留繁育配对块；未配对单株统一交给后续生产填充模块执行动态均衡（Water-filling）与安全隔离校验。
        const strictPacks = buildDayPacks(sp, false);
        for (const block of blocks) {
          const left = placeDayBlock(block, strictPacks);
          if (left) leftoverBlocks.push(left);
        }
      }
      if (leftoverBlocks.length > 0) {
        for (const block of leftoverBlocks) {
          if (block.kind !== 'pair') continue;
          const overflowPacks = buildDayPacks(speciesOf(block.leftId), true);
          placeDayBlock(block, overflowPacks);
        }
      }

      // 空间接近/达到上限时：在每日搬动预算内，用高价值新增花株替换低价值未配对单株。
      const remainingReplace = (budget - adjustments);
      if (remainingReplace > 0) {
        const draftForGroups: Garden = { ...g, layout };
        const curNow = currentGroups(draftForGroups);
        const pendNow = pendingGroups(draftForGroups, curNow);
        const groupedParents = new Set<string>();
        for (const grp of [...curNow, ...pendNow]) {
          groupedParents.add(grp.a);
          groupedParents.add(grp.b);
        }
        const flowerValueCache = new Map<string, number>();
        const flowerValue = (id: string): number => {
          const cached = flowerValueCache.get(id);
          if (cached !== undefined) return cached;
          let v = g.album.includes(id) ? 0 : 1_000_000;
          if (neededDaily.has(id)) v += 300_000;
          const q = quality(id);
          if (q === 'gold') v += 20_000;
          else if (q === 'purple') v += 10_000;
          for (const r of usableDaily) {
            if (r.a !== id && r.b !== id) continue;
            if (!g.album.includes(r.child)) v += 100_000;
            else if (neededDaily.has(r.child)) v += 50_000;
            else v += 5_000;
          }
          flowerValueCache.set(id, v);
          return v;
        };
        const recipeChildByPair = new Map<string, string>();
        for (const r of usableDaily) {
          const [a, b] = r.a < r.b ? [r.a, r.b] : [r.b, r.a];
          recipeChildByPair.set(`${a}|${b}`, r.child);
        }
        type CandidateCell = { key: string; x: number; y: number; fc: FieldCtx; plant: Plant; value: number };
        const fieldIdCounts = new Map<string, number>();
        for (const plant of Object.values(layout)) {
          fieldIdCounts.set(plant.id, (fieldIdCounts.get(plant.id) ?? 0) + 1);
        }
        const hasActiveRecipeNeighbor = (cellKey: string, plantId: string): boolean => {
          const pt = parseKey(cellKey);
          if (!pt) return false;
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
              if (dx === 0 && dy === 0) continue;
              const nk = keyNow(pt.x + dx, pt.y + dy);
              const other = layout[nk];
              if (!other || (other.stage !== 'plant' && other.stage !== 'bud')) continue;
              if (!neighbors(g, cellKey, nk)) continue;
              const [a, b] = plantId < other.id ? [plantId, other.id] : [other.id, plantId];
              if (recipeChildByPair.has(`${a}|${b}`)) return true;
            }
          }
          return false;
        };
        const breedingParentSet = new Set<string>();
        for (const r of usableDaily) {
          breedingParentSet.add(r.a);
          breedingParentSet.add(r.b);
        }
        const candidateCells: CandidateCell[] = [];
        for (const [key, plant] of Object.entries(layout)) {
          if (groupedParents.has(key)) continue;
          if (g.locks.includes(key)) continue;
          const fc = ctx.fieldAt.get(key);
          if (!fc || fc.lockedField || fc.storage) continue;
          const pt = parseKey(key);
          if (!pt) continue;
          // 保护高密阵型中仍在参与邻接繁育的亲本，避免被替换逻辑误回收。
          if (hasActiveRecipeNeighbor(key, plant.id)) continue;
          // 保护田间每种花至少保留一株，避免回收最后一份造成品种反复轮换。
          if ((fieldIdCounts.get(plant.id) ?? 0) <= 1) continue;
          candidateCells.push({ key, x: pt.x, y: pt.y, fc, plant, value: flowerValue(plant.id) });
        }
        const usedReplacementCells = new Set<string>();
        const stockItems: Array<{ id: string; stage: Stage; priority: number; qty: number }> = [];
        for (const [id, row] of Object.entries(stock)) {
          // 满载时的价值回收只用于把田间尚未出现的新花首次引入；同种重复库存等待空位，
          // 保证确认后的布局对同一库存稳定，不会每天重复置换同质花株。
          if ((fieldIdCounts.get(id) ?? 0) > 0) continue;
          // 已收录图鉴且无任何可用繁育配方的终点花，不得为替换而铲除正常生长的普通花/亲本
          // （它们仍会在安全空位中由 fillProductionLayout 零搬动补种）。
          if (g.album.includes(id) && !breedingParentSet.has(id)) continue;
          const stage: Stage | null = (row?.bud ?? 0) > 0 ? 'bud' : (row?.plant ?? 0) > 0 ? 'plant' : null;
          if (!stage) continue;
          const qty = stage === 'bud' ? (row?.bud ?? 0) : (row?.plant ?? 0);
          stockItems.push({ id, stage, priority: flowerValue(id) + (stage === 'plant' ? 100 : 0), qty });
        }
        stockItems.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id, 'zh-Hans-CN'));
        const replacementBaseRuleKeys = new Set(recipeRuleViolations(g, g.layout).map((item) => item.key));
        let replaceCount = 0;
        for (const item of stockItems) {
          while (item.qty > 0 && replaceCount < remainingReplace) {
            const newSp = speciesOf(item.id);
            const ranked = candidateCells
              .filter((c) => !usedReplacementCells.has(c.key) && layout[c.key]?.id === c.plant.id)
              .filter((c) => {
                const sameSp = speciesOf(c.plant.id) === newSp;
                if (!c.fc.p.mix && !sameSp) return false;
                if (c.value >= flowerValue(item.id)) return false;
                if (!hardPlantCellAllowed(g, c.fc.f, c.fc.p, c.x, c.y, item.id)) return false;
                // 替换后不得与同排左右邻株形成未规划配方/相邻配方干扰。
                for (const nx of [c.x - 1, c.x + 1]) {
                  const nk = keyNow(nx, c.y);
                  const other = layout[nk];
                  if (!other) continue;
                  if (speciesOf(other.id) !== newSp) continue;
                  const [a, b] = item.id < other.id ? [item.id, other.id] : [other.id, item.id];
                  if (recipeChildByPair.has(`${a}|${b}`)) return false;
                }
                return true;
              })
              .sort((a, b) => {
                const sa = speciesOf(a.plant.id) === newSp ? 0 : 1;
                const sb = speciesOf(b.plant.id) === newSp ? 0 : 1;
                return sa - sb || a.value - b.value || a.key.localeCompare(b.key);
              });
            if (ranked.length === 0) break;
            let target: CandidateCell | null = null;
            for (const cand of ranked) {
              const trialLayout: Layout = { ...layout, [cand.key]: { id: item.id, stage: item.stage } };
              const issues = recipeRuleViolations(g, trialLayout);
              if (issues.some((issue) => !replacementBaseRuleKeys.has(issue.key))) continue;
              target = cand;
              break;
            }
            if (!target) break;
            const old = layout[target.key]!;
            layout[target.key] = { id: item.id, stage: item.stage };
            stock[item.id]![item.stage] = Math.max(0, (stock[item.id]![item.stage] ?? 0) - 1);
            const oldRec = stock[old.id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
            oldRec[old.stage] += 1;
            stock[old.id] = oldRec;
            steps.push({
              kind: 'remove', from: target.key, plant: { ...old },
              reason: `日常回收低优先级：${old.id}（${old.stage === 'plant' ? '花株' : '花苞'}）让位给 ${item.id}`,
            });
            steps.push({
              kind: 'add', to: target.key, plant: { id: item.id, stage: item.stage },
              reason: `日常补种替换：${item.id}（${item.stage === 'plant' ? '花株' : '花苞'}）`,
            });
            usedReplacementCells.add(target.key);
            adjustments++;
            replaceCount++;
            item.qty--;
          }
          if (replaceCount >= remainingReplace) break;
        }
      }
    }
  };

  // 2.5 每日局部优化：在不破坏已有有效组合的前提下，使用剩余搬动预算重组已有未配对花株/花苞，
  // 优先激活未解锁配方，其次增加有效繁育组（当前组优先于等待组），并允许利用临时空位做连续调整。
  const runDailyLocal = (): boolean => {
    if (!config.allowAdjust) return false;
    const beforeLocalSteps = steps.length;
    const usableLocal = (g.recipes ?? []).filter(
      (r) =>
        r.enabled &&
        r.status !== 'unknown' &&
        (r.status !== 'community' || g.rules.community) &&
        speciesOf(r.a) !== '' &&
        speciesOf(r.a) === speciesOf(r.b) &&
        speciesOf(r.a) === speciesOf(r.child),
    );
    type PairRecipe = { a: string; b: string; child: string };
    const pairKeyOf = (x: string, y: string): string => (x <= y ? `${x}|${y}` : `${y}|${x}`);
    const pairByFlowers = new Map<string, PairRecipe>();
    for (const r of usableLocal) {
      const key = pairKeyOf(r.a, r.b);
      const prev = pairByFlowers.get(key);
      if (!prev || (!g.album.includes(r.child) && g.album.includes(prev.child))) {
        pairByFlowers.set(key, { a: r.a, b: r.b, child: r.child });
      }
    }
    type LocalOp =
      | { kind: 'move'; from: string; to: string }
      | { kind: 'add'; to: string; id: string; stage: Stage }
      | { kind: 'remove'; from: string };
    type LocalAction = { ops: LocalOp[] };
    type LocalScore = number[];
    type SimResult = { overlay: Map<string, Plant | null>; changed: Set<string> };
    const compareLocalScores = (a: LocalScore, b: LocalScore): number => {
      const n = Math.max(a.length, b.length);
      for (let i = 0; i < n; i += 1) {
        const d = (a[i] ?? 0) - (b[i] ?? 0);
        if (d !== 0) return d;
      }
      return 0;
    };
    const actionCost = (action: LocalAction): number =>
      action.ops.reduce((n, op) => n + (op.kind === 'add' ? 0 : 1), 0);
    const allowedLocalRuleKeys = new Set(recipeRuleViolations(g, g.layout).map((item) => item.key));
    const scoreExactLocal = (layoutNow: Layout): { score: LocalScore; cur: Group[]; pend: Group[]; ruleIssueKeys: Set<string> } => {
      const draftGarden: Garden = { ...g, layout: layoutNow };
      const cur = currentGroups(draftGarden);
      const pend = pendingGroups(draftGarden, cur);
      const unlockedCur = new Set<string>();
      const unlockedPend = new Set<string>();
      for (const grp of cur) if (!g.album.includes(grp.child)) unlockedCur.add(grp.child);
      for (const grp of pend) if (!g.album.includes(grp.child)) unlockedPend.add(grp.child);
      const ruleIssueKeys = new Set(
        recipeRuleViolationsFromGroups(layoutNow, cur, pend).map((item) => item.key),
      );
      return { score: [unlockedCur.size, cur.length, unlockedPend.size, pend.length], cur, pend, ruleIssueKeys };
    };
    const stagePairKind = (s1: Stage, s2: Stage): 'current' | 'pending' | null => {
      if (currentParentStage(g.rules, s1) && currentParentStage(g.rules, s2)) return 'current';
      if (!g.rules.eligible.includes('plant') || budEnabled(g.rules)) return null;
      const ok1 = currentParentStage(g.rules, s1) || pendingParentStage(g.rules, s1);
      const ok2 = currentParentStage(g.rules, s2) || pendingParentStage(g.rules, s2);
      if (!ok1 || !ok2) return null;
      if (pendingParentStage(g.rules, s1) || pendingParentStage(g.rules, s2)) return 'pending';
      return null;
    };
    const edgePairDelta = (idA: string, stA: Stage, idB: string, stB: Stage): LocalScore => {
      if (!pairByFlowers.has(pairKeyOf(idA, idB))) return [0, 0, 0, 0];
      const kind = stagePairKind(stA, stB);
      if (!kind) return [0, 0, 0, 0];
      const unlocked = pairByFlowers.get(pairKeyOf(idA, idB))?.child;
      const isUnlocked = unlocked !== undefined && !g.album.includes(unlocked) ? 1 : 0;
      return kind === 'current' ? [isUnlocked, 1, 0, 0] : [0, 0, isUnlocked, 1];
    };
    const emptyKeysForLocal: string[] = [];
    const cacheLocalSpecies = new Map<string, Set<string>>();
    const currentLayoutGetter = (overlay: Map<string, Plant | null>) => (k: string): Plant | undefined => {
      if (overlay.has(k)) return overlay.get(k) ?? undefined;
      return layout[k];
    };
    const fieldSpeciesMap = new Map<string, Set<string>>();
    for (const [k, plant] of Object.entries(layout)) {
      if (!plant) continue;
      const fc = ctx.fieldAt.get(k);
      if (!fc) continue;
      let set = fieldSpeciesMap.get(fc.f.id);
      if (!set) {
        set = new Set<string>();
        fieldSpeciesMap.set(fc.f.id, set);
      }
      set.add(speciesOf(plant.id));
    }
    const canLocalPlace = (
      plant: Plant,
      toKey: string,
      get: (k: string) => Plant | undefined,
      fieldSpecies: Map<string, Set<string>>,
    ): boolean => {
      if (get(toKey)) return false;
      const pt = parseKey(toKey);
      if (!pt) return false;
      const fc = ctx.fieldAt.get(toKey);
      if (!fc || !fc.breed || fc.storage || fc.lockedField) return false;
      if (!inField(fc.f, pt.x, pt.y)) return false;
      if (g.locks.includes(toKey) || g.tiles[toKey] !== undefined) return false;
      if (!hardPlantCellAllowed(g, fc.f, fc.p, pt.x, pt.y, plant.id)) return false;
      if (!policyAllowsItem(fc.p, plant.id)) return false;
      if (!fc.p.mix) {
        const mySpecies = speciesOf(plant.id);
        if (allowsPartitionedMix(fc.f, fc.p)) {
          if (!partitionColumnAllowsSpecies(fc.f, layout, pt.x - fc.f.x, mySpecies)) return false;
        } else {
          const speciesSet = fieldSpecies.get(fc.f.id);
          if (speciesSet) {
            for (const sp of speciesSet) {
              if (sp !== mySpecies) return false;
            }
          }
        }
      }
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          if (dy === 0 && Math.abs(dx) === 1) continue;
          const nk = keyNow(pt.x + dx, pt.y + dy);
          const other = get(nk);
          if (!other) continue;
          if (!pairByFlowers.has(pairKeyOf(plant.id, other.id))) continue;
          if (stagePairKind(plant.stage, other.stage)) return false;
        }
      }
      return true;
    };
    type LocalEnv = {
      protectedParents: Set<string>;
      protectedSpaces: Set<string>;
      unpaired: Array<{ key: string; plant: Plant; fc: FieldCtx }>;
      movableByFlower: Map<string, Array<{ key: string; plant: Plant }>>;
      emptyKeys: string[];
      parkingByKey: Map<string, string[]>;
      fieldSpecies: Map<string, Set<string>>;
    };
    const buildLocalEnv = (cur: Group[], pend: Group[]): LocalEnv => {
      const protectedParents = new Set<string>();
      const protectedSpaces = new Set<string>(usedSpaces);
      for (const grp of [...cur, ...pend]) {
        protectedParents.add(grp.a);
        protectedParents.add(grp.b);
        protectedSpaces.add(grp.space);
      }
      for (const grp of groups) {
        protectedParents.add(grp.a);
        protectedParents.add(grp.b);
        protectedSpaces.add(grp.space);
      }
      for (const set of pendingCellsByTask.values()) {
        for (const k of set) {
          if (layout[k]) protectedParents.add(k);
          else protectedSpaces.add(k);
        }
      }
      const blockedTarget = new Set<string>([...protectedSpaces, ...g.locks]);
      const unpaired: LocalEnv['unpaired'] = [];
      const movableByFlower: LocalEnv['movableByFlower'] = new Map();
      for (const [k, plant] of Object.entries(layout)) {
        if (!plant) continue;
        if (protectedParents.has(k)) continue;
        const fc = ctx.fieldAt.get(k);
        if (!fc || !fc.breed || fc.storage || fc.lockedField) continue;
        if (g.locks.includes(k) || g.tiles[k] !== undefined) continue;
        if (blockedTarget.has(k)) continue;
        const entry = { key: k, plant, fc };
        unpaired.push(entry);
        const arr = movableByFlower.get(plant.id);
        if (arr) arr.push({ key: k, plant });
        else movableByFlower.set(plant.id, [{ key: k, plant }]);
      }
      const emptyKeys: string[] = [];
      for (const fc of ctx.fields) {
        if (!fc.breed || fc.storage || fc.lockedField) continue;
        for (let y = fc.f.y; y < fc.f.y + fc.f.h; y += 1) {
          for (let x = fc.f.x; x < fc.f.x + fc.f.w; x += 1) {
            const k = keyNow(x, y);
            if (layout[k] || blockedTarget.has(k) || g.tiles[k] !== undefined) continue;
            if (!parentGeometry(fc.f, fc.p, fc.code, x, y)) continue;
            emptyKeys.push(k);
          }
        }
      }
      const fieldSpecies = new Map<string, Set<string>>();
      for (const [k, plant] of Object.entries(layout)) {
        if (!plant) continue;
        const fc = ctx.fieldAt.get(k);
        if (!fc) continue;
        let set = fieldSpecies.get(fc.f.id);
        if (!set) {
          set = new Set<string>();
          fieldSpecies.set(fc.f.id, set);
        }
        set.add(speciesOf(plant.id));
      }
      return { protectedParents, protectedSpaces, unpaired, movableByFlower, emptyKeys, parkingByKey: new Map(), fieldSpecies };
    };
    const simulateLocalAction = (action: LocalAction, fieldSpeciesInput?: Map<string, Set<string>>): SimResult | null => {
      const overlay = new Map<string, Plant | null>();
      const get = currentLayoutGetter(overlay);
      const fieldSpecies = new Map<string, Set<string>>();
      if (fieldSpeciesInput) {
        for (const [fid, set] of fieldSpeciesInput) fieldSpecies.set(fid, new Set(set));
      }
      const addFieldSp = (k: string, id: string): void => {
        const fc = ctx.fieldAt.get(k);
        if (!fc) return;
        const sp = speciesOf(id);
        if (!sp) return;
        let set = fieldSpecies.get(fc.f.id);
        if (!set) {
          set = new Set<string>();
          fieldSpecies.set(fc.f.id, set);
        }
        set.add(sp);
      };
      const addedCounts = new Map<string, number>();
      const removedCounts = new Map<string, number>();
      const changed = new Set<string>();
      for (const op of action.ops) {
        if (op.kind === 'move') {
          const src = get(op.from);
          if (!src) return null;
          overlay.set(op.from, null);
          changed.add(op.from);
          if (get(op.to)) return null;
          if (!canLocalPlace(src, op.to, get, fieldSpecies)) return null;
          overlay.set(op.to, { ...src });
          addFieldSp(op.to, src.id);
          changed.add(op.to);
        } else if (op.kind === 'add') {
          const stockKey = `${op.id}\u0000${op.stage}`;
          const used = (addedCounts.get(stockKey) ?? 0) + 1;
          const available = (stock[op.id]?.[op.stage] ?? 0) + (removedCounts.get(stockKey) ?? 0);
          if (available < used) return null;
          addedCounts.set(stockKey, used);
          const plant: Plant = { id: op.id, stage: op.stage };
          if (!canLocalPlace(plant, op.to, get, fieldSpecies)) return null;
          overlay.set(op.to, plant);
          addFieldSp(op.to, plant.id);
          changed.add(op.to);
        } else {
          const src = get(op.from);
          if (!src) return null;
          overlay.set(op.from, null);
          changed.add(op.from);
          const stockKey = `${src.id}\u0000${src.stage}`;
          removedCounts.set(stockKey, (removedCounts.get(stockKey) ?? 0) + 1);
        }
      }
      return { overlay, changed };
    };
    const quickDeltaOfAction = (sim: SimResult): LocalScore => {
      const get = currentLayoutGetter(sim.overlay);
      const edges = new Set<string>();
      for (const k of sim.changed) {
        const pt = parseKey(k);
        if (!pt) continue;
        for (const ex of [pt.x - 1, pt.x]) {
          const aKey = keyNow(ex, pt.y);
          const bKey = keyNow(ex + 1, pt.y);
          const fa = ctx.fieldAt.get(aKey);
          const fb = ctx.fieldAt.get(bKey);
          if (!fa || !fb) continue;
          edges.add(`${ex},${pt.y}`);
        }
      }
      let unlockCur = 0;
      let curCount = 0;
      let unlockPend = 0;
      let pendCount = 0;
      for (const edge of edges) {
        const [ex, ey] = edge.split(',').map(Number) as [number, number];
        const aKey = keyNow(ex, ey);
        const bKey = keyNow(ex + 1, ey);
        const oldA = layout[aKey];
        const oldB = layout[bKey];
        const newA = get(aKey);
        const newB = get(bKey);
        const oldS = oldA && oldB ? edgePairDelta(oldA.id, oldA.stage, oldB.id, oldB.stage) : [0, 0, 0, 0];
        const newS = newA && newB ? edgePairDelta(newA.id, newA.stage, newB.id, newB.stage) : [0, 0, 0, 0];
        unlockCur += (newS[0] ?? 0) - (oldS[0] ?? 0);
        curCount += (newS[1] ?? 0) - (oldS[1] ?? 0);
        unlockPend += (newS[2] ?? 0) - (oldS[2] ?? 0);
        pendCount += (newS[3] ?? 0) - (oldS[3] ?? 0);
      }
      return [unlockCur, curCount, unlockPend, pendCount];
    };
    const applyOverlayLayout = (sim: SimResult): Layout => {
      const out: Layout = { ...layout };
      for (const [k, v] of sim.overlay) {
        if (v === null) delete out[k];
        else if (v !== undefined) out[k] = { ...v };
      }
      return out;
    };
    const parkingForBlocker = (env: LocalEnv, plant: Plant, targetKey: string): string[] => {
      const cacheKey = `${plant.id}\u0000${plant.stage}`;
      let valid = env.parkingByKey.get(cacheKey);
      if (!valid) {
        const emptyOverlay = new Map<string, Plant | null>();
        const get = currentLayoutGetter(emptyOverlay);
        valid = env.emptyKeys.filter((k) => canLocalPlace(plant, k, get, env.fieldSpecies));
        env.parkingByKey.set(cacheKey, valid);
      }
      const tp = parseKey(targetKey);
      if (!tp) return [];
      const sorted = valid
        .filter((k) => k !== targetKey)
        .slice()
        .sort((a, b) => {
          const pa = parseKey(a);
          const pb = parseKey(b);
          const da = pa ? Math.abs(pa.x - tp.x) + Math.abs(pa.y - tp.y) : 999;
          const db = pb ? Math.abs(pb.x - tp.x) + Math.abs(pb.y - tp.y) : 999;
          return da - db || a.localeCompare(b);
        });
      return sorted.slice(0, 2);
    };
    const generateLocalActions = (env: LocalEnv, mode: 'base' | 'stockPairs' | 'all' = 'all'): Array<{ action: LocalAction; quick: LocalScore }> => {
      const seen = new Set<string>();
      let flatExactEvals = 0;
      const MAX_FLAT_EXACT = 24;
      const hasRecipeNeighbor = (cellKey: string): boolean => {
        const pl = layout[cellKey];
        const pt = parseKey(cellKey);
        if (!pl || !pt) return false;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;
            const nk = keyNow(pt.x + dx, pt.y + dy);
            const other = layout[nk];
            if (!other) continue;
            if (!pairByFlowers.has(pairKeyOf(pl.id, other.id))) continue;
            if (neighbors(g, cellKey, nk)) return true;
          }
        }
        return false;
      };
      const addAction = (ops: LocalOp[], keepOnFlatQuick = false): void => {
        if (ops.length === 0) return;
        const action: LocalAction = { ops };
        const cost = actionCost(action);
        if (adjustments + cost > budget) return;
        const sig = ops
          .map((op) =>
            op.kind === 'move'
              ? `m:${op.from}>${op.to}`
              : op.kind === 'add'
                ? `a:${op.to}:${op.id}:${op.stage}`
                : `r:${op.from}`,
          )
          .join(';');
        if (seen.has(sig)) return;
        const sim = simulateLocalAction(action, env.fieldSpecies);
        if (!sim) return;
        const quick = quickDeltaOfAction(sim);
        let finalQuick = quick;
        if (keepOnFlatQuick && quick.every((x) => x <= 0)) {
          if (flatExactEvals >= MAX_FLAT_EXACT) return;
          flatExactEvals += 1;
          // 两步让位会先移走占位花株，边级快速评分可能把原本不成立的旧边误算为损失；
          // 仅对快速评分为非正的让位动作补一次精确评分，避免漏掉预算内可形成的当前组。
          const exact = scoreExactLocal(applyOverlayLayout(sim));
          if (![...exact.ruleIssueKeys].every((k) => allowedLocalRuleKeys.has(k))) return;
          if (compareLocalScores(exact.score, currentExact.score) <= 0) return;
          finalQuick = exact.score.map((v, i) => v - (currentExact.score[i] ?? 0));
        }
        if (finalQuick.every((x) => x <= 0)) return;
        seen.add(sig);
        actions.push({ action, quick: finalQuick });
      };
      const actions: Array<{ action: LocalAction; quick: LocalScore }> = [];
      const movableKeys = new Set(env.unpaired.map((u) => u.key));
      const recipesForFlower = (id: string): PairRecipe[] => {
        const out: PairRecipe[] = [];
        for (const r of usableLocal) {
          if (r.a !== id && r.b !== id) continue;
          const other = r.a === id ? r.b : r.a;
          if (!out.some((x) => pairKeyOf(x.a, x.b) === pairKeyOf(r.a, r.b))) {
            out.push({ a: r.a, b: r.b, child: r.child });
            void other;
          }
        }
        return out;
      };
      const partnerIdsFor = (id: string): string[] => {
        const ids = new Set<string>();
        for (const r of usableLocal) {
          if (r.a === id) ids.add(r.b);
          if (r.b === id) ids.add(r.a);
        }
        return [...ids];
      };
      if (mode !== 'stockPairs') {
      let reclaimBCount = 0;
      // A. 直接把未配对花株/花苞或库存亲本移到兼容亲本旁的空位（1 步移动或 0 步补入）。
      for (const p of env.unpaired) {
        const ppt = parseKey(p.key);
        if (!ppt) continue;
        for (const dx of [-1, 1]) {
          const target = keyNow(ppt.x + dx, ppt.y);
          const ft = ctx.fieldAt.get(target);
          if (!ft || ft.f.id !== p.fc.f.id) continue;
          if (layout[target] || env.protectedSpaces.has(target) || g.locks.includes(target) || g.tiles[target] !== undefined) continue;
          for (const partnerId of partnerIdsFor(p.plant.id)) {
            if (partnerId === p.plant.id) {
              // 自交配方：没有另一个同花亲本时不能仅靠移动自身成组。
            }
            for (const q of env.movableByFlower.get(partnerId) ?? []) {
              if (q.key === p.key || q.key === target) continue;
              if (partnerId === p.plant.id && q.key <= p.key) continue;
              if (!stagePairKind(p.plant.stage, q.plant.stage)) continue;
              addAction([{ kind: 'move', from: q.key, to: target }]);
            }
            for (const stage of ['plant', 'bud'] as Stage[]) {
              if ((stock[partnerId]?.[stage] ?? 0) <= 0) continue;
              if (!stagePairKind(p.plant.stage, stage)) continue;
              addAction([{ kind: 'add', to: target, id: partnerId, stage }]);
            }
          }
        }
      }
      // B. 目标位被未配对花株占住：先把占位花株移到临时空格，再把兼容花株/库存亲本/库存花苞补入目标位。
      for (const p of env.unpaired) {
        const ppt = parseKey(p.key);
        if (!ppt) continue;
        for (const dx of [-1, 1]) {
          const target = keyNow(ppt.x + dx, ppt.y);
          if (!movableKeys.has(target)) continue;
          if (env.protectedParents.has(target) || env.protectedSpaces.has(target)) continue;
          const blocker = layout[target];
          if (!blocker) continue;
          for (const partnerId of partnerIdsFor(p.plant.id)) {
            for (const q of env.movableByFlower.get(partnerId) ?? []) {
              if (q.key === target || q.key === p.key) continue;
              if (partnerId === p.plant.id && q.key <= p.key) continue;
              if (!stagePairKind(p.plant.stage, q.plant.stage)) continue;
              const allowFlatExact = !hasRecipeNeighbor(p.key) && !hasRecipeNeighbor(q.key);
              for (const park of parkingForBlocker(env, blocker, target)) {
                if (park === q.key || park === target) continue;
                addAction([
                  { kind: 'move', from: target, to: park },
                  { kind: 'move', from: q.key, to: target },
                ], allowFlatExact);
              }
              if (adjustments + 2 <= budget) {
                addAction([
                  { kind: 'remove', from: target },
                  { kind: 'move', from: q.key, to: target },
                ], allowFlatExact);
              }
            }
            for (const stage of ['plant', 'bud'] as Stage[]) {
              if ((stock[partnerId]?.[stage] ?? 0) <= 0) continue;
              if (!stagePairKind(p.plant.stage, stage)) continue;
              for (const park of parkingForBlocker(env, blocker, target)) {
                if (park === target) continue;
                addAction([
                  { kind: 'move', from: target, to: park },
                  { kind: 'add', to: target, id: partnerId, stage },
                ]);
              }
              addAction([
                { kind: 'remove', from: target },
                { kind: 'add', to: target, id: partnerId, stage },
              ]);
              // 满载场景（无空生花位）：在预算允许时回收邻近未配对生产株以腾出共享生花位。
              if (adjustments + 2 <= budget) {
                const tp = parseKey(target);
                if (tp) {
                  let hasEmptySpawn = false;
                  const blockers: string[] = [];
                  for (let dy = -1; dy <= 1; dy += 1) {
                    for (let dx = -1; dx <= 1; dx += 1) {
                      if (dx === 0 && dy === 0) continue;
                      const sk = keyNow(ppt.x + dx, ppt.y + dy);
                      if (sk === target) continue;
                      if (!neighbors(g, sk, p.key) || !neighbors(g, sk, target)) continue;
                      const sfc = ctx.fieldAt.get(sk);
                      if (!sfc || !sfc.breed || sfc.storage || sfc.lockedField) continue;
                      if (g.locks.includes(sk) || g.tiles[sk] !== undefined) continue;
                      if (!layout[sk]) { hasEmptySpawn = true; break; }
                      if (movableKeys.has(sk) && !env.protectedParents.has(sk)) blockers.push(sk);
                    }
                    if (hasEmptySpawn) break;
                  }
                  if (!hasEmptySpawn && reclaimBCount < 20) {
                    for (const sb of blockers.slice(0, 2)) {
                      if (reclaimBCount >= 20) break;
                      reclaimBCount += 1;
                      addAction([
                        { kind: 'remove', from: target },
                        { kind: 'add', to: target, id: partnerId, stage },
                        { kind: 'remove', from: sb },
                      ]);
                    }
                  }
                }
              }
            }
          }
        }
      }
      }
      if (mode !== 'base') {
      // C. 土地接近满载：把未配对占位花株移到临时空格，释放相邻“占位格+空格”连续两格，
      // 补入背包中待安置的配对花苞/花株，避免积压或制造无意义搬动。
      const stockPairRecipes: Array<{ r: PairRecipe; combos: Array<[Stage, Stage]> }> = [];
      for (const r of usableLocal) {
        const key = pairKeyOf(r.a, r.b);
        if (pairByFlowers.get(key)?.child !== r.child) continue;
        const combos: Array<[Stage, Stage]> = [];
        const countA = (st: Stage): number => stock[r.a]?.[st] ?? 0;
        const countB = (st: Stage): number => (r.a === r.b ? countA(st) : stock[r.b]?.[st] ?? 0);
        for (const [sa, sb] of [
          ['plant', 'plant'],
          ['plant', 'bud'],
          ['bud', 'plant'],
          ['bud', 'bud'],
        ] as Array<[Stage, Stage]>) {
          if (!stagePairKind(sa, sb)) continue;
          const needA = (sa === 'plant' ? 1 : 0) + (sb === 'plant' ? 1 : 0);
          const needB = (sa === 'bud' ? 1 : 0) + (sb === 'bud' ? 1 : 0);
          if (r.a === r.b) {
            if (sa !== sb) continue;
            if ((sa === 'plant' ? countA('plant') : countA('bud')) < 2) continue;
          } else {
            if (countA(sa) < 1 || countB(sb) < 1) continue;
            void needA;
            void needB;
          }
          combos.push([sa, sb]);
        }
        if (combos.length > 0) stockPairRecipes.push({ r, combos });
      }
      let cGenerated = 0;
      const C_LIMIT = 300;
      const pushC = (ops: LocalOp[]): boolean => {
        if (cGenerated >= C_LIMIT) return false;
        cGenerated += 1;
        addAction(ops);
        return cGenerated < C_LIMIT;
      };
      for (const t of env.unpaired) {
        if (cGenerated >= C_LIMIT) break;
        const pt = parseKey(t.key);
        if (!pt) continue;
        const blocker = t.plant;
        for (const dx of [-1, 1]) {
          if (cGenerated >= C_LIMIT) break;
          const freeCell = keyNow(pt.x + dx, pt.y);
          const ff = ctx.fieldAt.get(freeCell);
          if (!ff || ff.f.id !== t.fc.f.id) continue;
          if (env.protectedSpaces.has(freeCell) || g.locks.includes(freeCell) || g.tiles[freeCell] !== undefined) continue;
          const freeOccupied = Boolean(layout[freeCell]);
          if (freeOccupied && (!movableKeys.has(freeCell) || env.protectedParents.has(freeCell))) continue;
          if (freeOccupied && adjustments + 2 > budget) continue;
          const freePt = parseKey(freeCell);
          if (!freePt) continue;
          for (const { r, combos } of stockPairRecipes) {
            if (cGenerated >= C_LIMIT) break;
            for (const [sa, sb] of combos) {
              if (cGenerated >= C_LIMIT) break;
              const leftKey = pt.x < freePt.x ? t.key : freeCell;
              const rightKey = leftKey === t.key ? freeCell : t.key;
              // 生成两种左右顺序（非自交配方）
              const oriented: Array<{ lk: string; rk: string; li: string; ls: Stage; ri: string; rs: Stage }> = [];
              if (r.a === r.b) {
                oriented.push({ lk: leftKey, rk: rightKey, li: r.a, ls: sa, ri: r.a, rs: sa });
              } else {
                oriented.push({ lk: leftKey, rk: rightKey, li: r.a, ls: sa, ri: r.b, rs: sb });
                oriented.push({ lk: leftKey, rk: rightKey, li: r.b, ls: sb, ri: r.a, rs: sa });
              }
              for (const o of oriented) {
                if (cGenerated >= C_LIMIT) break;
                if (freeOccupied) {
                  // 田块满载：同时回收相邻两格未配对生产株以补入库存繁育对（必要时再回收 1 格生花位）。
                  let hasEmptySpawn = false;
                  const spawnBlockers: string[] = [];
                  for (let dy = -1; dy <= 1; dy += 1) {
                    for (let sdx = -1; sdx <= 1; sdx += 1) {
                      if (sdx === 0 && dy === 0) continue;
                      const sk = keyNow(pt.x + sdx, pt.y + dy);
                      if (sk === o.lk || sk === o.rk) continue;
                      if (!neighbors(g, sk, o.lk) || !neighbors(g, sk, o.rk)) continue;
                      const sfc = ctx.fieldAt.get(sk);
                      if (!sfc || !sfc.breed || sfc.storage || sfc.lockedField) continue;
                      if (g.locks.includes(sk) || g.tiles[sk] !== undefined) continue;
                      if (!layout[sk]) { hasEmptySpawn = true; break; }
                      if (movableKeys.has(sk) && !env.protectedParents.has(sk)) spawnBlockers.push(sk);
                    }
                    if (hasEmptySpawn) break;
                  }
                  if (hasEmptySpawn) {
                    pushC([
                      { kind: 'remove', from: t.key },
                      { kind: 'remove', from: freeCell },
                      { kind: 'add', to: o.lk, id: o.li, stage: o.ls },
                      { kind: 'add', to: o.rk, id: o.ri, stage: o.rs },
                    ]);
                  } else if (adjustments + 3 <= budget) {
                    for (const sbKey of spawnBlockers.slice(0, 1)) {
                      if (!pushC([
                        { kind: 'remove', from: t.key },
                        { kind: 'remove', from: freeCell },
                        { kind: 'remove', from: sbKey },
                        { kind: 'add', to: o.lk, id: o.li, stage: o.ls },
                        { kind: 'add', to: o.rk, id: o.ri, stage: o.rs },
                      ])) break;
                    }
                  }
                  continue;
                }
                for (const park of parkingForBlocker(env, blocker, t.key)) {
                  if (park === freeCell || park === t.key) continue;
                  if (!pushC([
                    { kind: 'move', from: t.key, to: park },
                    { kind: 'add', to: o.lk, id: o.li, stage: o.ls },
                    { kind: 'add', to: o.rk, id: o.ri, stage: o.rs },
                  ])) break;
                }
                if (cGenerated < C_LIMIT && adjustments + 1 <= budget) {
                  pushC([
                    { kind: 'remove', from: t.key },
                    { kind: 'add', to: o.lk, id: o.li, stage: o.ls },
                    { kind: 'add', to: o.rk, id: o.ri, stage: o.rs },
                  ]);
                }
              }
            }
          }
        }
      }
      }
      return actions;
    };
    const applyLocalAction = (action: LocalAction): void => {
      for (const op of action.ops) {
        if (op.kind === 'move') {
          const src = layout[op.from];
          if (!src) continue;
          delete layout[op.from];
          layout[op.to] = { ...src };
          steps.push({
            kind: 'move',
            from: op.from,
            to: op.to,
            plant: { ...src },
            reason: `日常局部整理：移动未配对 ${src.id} 到空位以增加有效繁育组`,
          });
          adjustments += 1;
        } else if (op.kind === 'add') {
          const have = stock[op.id]?.[op.stage] ?? 0;
          if (have <= 0) continue;
          const rec = stock[op.id];
          if (rec) rec[op.stage] = have - 1;
          layout[op.to] = { id: op.id, stage: op.stage };
          steps.push({
            kind: 'add',
            to: op.to,
            plant: { id: op.id, stage: op.stage },
            reason: `日常局部整理：补入 ${op.id}（${op.stage === 'plant' ? '花株' : '花苞'}）用于有效繁育组`,
          });
        } else {
          const src = layout[op.from];
          if (!src) continue;
          delete layout[op.from];
          const rec = stock[src.id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
          rec[src.stage] += 1;
          stock[src.id] = rec;
          steps.push({
            kind: 'remove',
            from: op.from,
            plant: { ...src },
            reason: `日常局部整理：回收未配对 ${src.id}，为有效繁育组腾出位置`,
          });
          adjustments += 1;
        }
      }
    };
    let currentExact = scoreExactLocal(layout);
    let localIter = 0;
    while (localIter < 24) {
      localIter += 1;
      const env = buildLocalEnv(currentExact.cur, currentExact.pend);
      const sortRanked = (ranked: Array<{ action: LocalAction; quick: LocalScore }>): void => {
        ranked.sort((a, b) => {
          const qd = compareLocalScores(b.quick, a.quick);
          if (qd !== 0) return qd;
          const cd = actionCost(a.action) - actionCost(b.action);
          if (cd !== 0) return cd;
          return JSON.stringify(a.action.ops).localeCompare(JSON.stringify(b.action.ops));
        });
      };
      let accepted: { action: LocalAction; exact: ReturnType<typeof scoreExactLocal> } | null = null;
      const tryRanked = (ranked: Array<{ action: LocalAction; quick: LocalScore }>, allowPendingMove: boolean, maxTries: number): { action: LocalAction; exact: ReturnType<typeof scoreExactLocal> } | null => {
        const tried = new Set<string>();
        // 仅统计通过硬规则（含配方隔离）的候选，被规则否决的候选不消耗尝试次数。
        let evaluated = 0;
        for (const entry of ranked) {
          const cost = actionCost(entry.action);
          if (adjustments + cost > budget) continue;
          const sig = JSON.stringify(entry.action.ops);
          if (tried.has(sig)) continue;
          tried.add(sig);
          if (evaluated >= maxTries || tried.size > maxTries * 30) break;
          const sim = simulateLocalAction(entry.action, env.fieldSpecies);
          if (!sim) continue;
          const trialLayout = applyOverlayLayout(sim);
          const exact = scoreExactLocal(trialLayout);
          if (![...exact.ruleIssueKeys].every((k) => allowedLocalRuleKeys.has(k))) continue;
          evaluated += 1;
          const topImproved = compareLocalScores(exact.score.slice(0, 2), currentExact.score.slice(0, 2)) > 0;
          const fullImproved = compareLocalScores(exact.score, currentExact.score) > 0;
          const hasStockAdd = entry.action.ops.some((op) => op.kind === 'add');
          let ok: boolean;
          if (cost > 0) {
            ok = topImproved || (allowPendingMove && hasStockAdd && fullImproved);
          } else {
            ok = fullImproved;
          }
          if (!ok) continue;
          return { action: entry.action, exact };
        }
        return null;
      };
      const baseRanked = generateLocalActions(env, 'base');
      sortRanked(baseRanked);
      // 两阶段：先只接受“当前成熟繁育组/未解锁当前配方净增加”的动作（以及零搬动补入）；
      // 仅当当前组已无预算内改进时，才把剩余搬动预算用于安置背包积压花苞形成等待组。
      for (const allowPendingMove of [false, true]) {
        accepted = tryRanked(baseRanked, allowPendingMove, 8);
        if (accepted) break;
      }
      if (!accepted && adjustments < budget) {
        const stockPairRanked = generateLocalActions(env, 'stockPairs');
        sortRanked(stockPairRanked);
        for (const allowPendingMove of [false, true]) {
          accepted = tryRanked(stockPairRanked, allowPendingMove, 3);
          if (accepted) break;
        }
      }
      if (!accepted) break;
      applyLocalAction(accepted.action);
      currentExact = scoreExactLocal(layout);
      groups.splice(0, groups.length, ...currentExact.cur.map((grp) => ({ ...grp })));
      usedParents.clear();
      usedSpaces.clear();
      placedTask.clear();
      pendingCellsByTask.clear();
      for (const grp of [...currentExact.cur, ...currentExact.pend]) {
        usedParents.add(grp.a);
        usedParents.add(grp.b);
        usedSpaces.add(grp.space);
      }
      for (const grp of currentExact.cur) {
        const pa = layout[grp.a];
        const pb = layout[grp.b];
        if (!pa || !pb) continue;
        placedTask.set(grp.a, recipeKey(pa.id, pb.id, grp.child));
        placedTask.set(grp.b, recipeKey(pa.id, pb.id, grp.child));
      }
      rebuildFieldTasks();
    }
    void emptyKeysForLocal;
    void cacheLocalSpecies;
    return steps.length > beforeLocalSteps;
  };

  runDailyFill();
  for (let dailyPass = 0; dailyPass < 3; dailyPass += 1) {
    const beforePass = steps.length;
    runDailyLocal();
    runDailyFill();
    if (steps.length === beforePass) break;
  }

  const warnings: string[] = [];
  if (steps.length === 0 && groups.length === 0) warnings.push('当前没有可执行的增量繁育任务');
  const back = steps.filter((s) => s.kind === 'add' && layout[s.to ?? ''] !== undefined).length;
  if (back > 0) warnings.push(`已从背包补入 ${back} 株并保持其他布局稳定`);
  if (groups.length === 0) warnings.push('当前没有有效成熟繁育组');

  const finalDailyPlan: Plan = {
    name: '',
    layout,
    groups: groups.map((grp) => ({ ...grp })),
    steps,
    warnings,
    phase: 'daily',
  };
  finalDailyPlan.groups = selectValidPlanGroups(g, finalDailyPlan, finalDailyPlan.groups, false);
  finalDailyPlan.excluded = computePlanExcluded(g, finalDailyPlan.layout, usableRecipes(g));
  const hadAdjustments = steps.some((s) => s.kind === 'move' || s.kind === 'remove');
  void variant;
  return { plan: finalDailyPlan, hitPendingCap, hadAdjustments };
}

function dailyPlanName(variant: Variant): string {
  if (variant === 'recommended') return '日常补全 · 推荐';
  if (variant === 'breed') return '日常补全 · 繁育机会优先';
  return '日常补全 · 最少移动';
}

type PlanLayers = {
  progress: number[];
  opportunity: number[];
  utility: number[];
  structure: number[];
  cost: number[];
};

function compareNumberLists(a: number[], b: number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function comparePlanLayers(a: PlanLayers, b: PlanLayers, opportunityFirst: boolean): number {
  const keysA = opportunityFirst
    ? [a.opportunity, a.progress, a.utility, a.structure, a.cost]
    : [a.progress, a.opportunity, a.utility, a.structure, a.cost];
  const keysB = opportunityFirst
    ? [b.opportunity, b.progress, b.utility, b.structure, b.cost]
    : [b.progress, b.opportunity, b.utility, b.structure, b.cost];
  for (let i = 0; i < keysA.length; i++) {
    const d = compareNumberLists(keysA[i] ?? [], keysB[i] ?? []);
    if (d !== 0) return d;
  }
  return 0;
}

function hardValidPlan(g: Garden, plan: Plan, allowDefaultPartition = false): boolean {
  if (!plan || !plan.layout || typeof plan.layout !== 'object') return false;
  const strictFullLayout = plan.phase === 'initial';
  const touched = new Set<string>();
  for (const step of plan.steps) {
    if (step.from !== undefined) touched.add(step.from);
    if (step.to !== undefined) touched.add(step.to);
  }
  const unchangedExisting = (key: string, plant: Plant): boolean => {
    if (strictFullLayout) return false;
    const old = g.layout[key];
    return (
      old !== undefined &&
      old.id === plant.id &&
      old.stage === plant.stage &&
      !touched.has(key)
    );
  };
  for (const [k, pl] of Object.entries(plan.layout)) {
    const pt = parseKey(k);
    if (!pt) return false;
    const field = g.fields.find((f) => inField(f, pt.x, pt.y));
    if (!field) return false;
    const existing = g.layout[k];
    if (g.locks.includes(k) || field.locked) continue;
    // 现状中保留不动的既有花（含历史位置/旧区域）允许维持原位；
    // 新增或移动的花仍需满足模板、隔离与区域规则。
    if (unchangedExisting(k, pl)) continue;
    const measuredBud =
      !strictFullLayout &&
      pl.stage === 'bud' &&
      existing !== undefined &&
      existing.id === pl.id &&
      existing.stage === pl.stage;
    if (measuredBud) continue;
    if (g.tiles[k] !== undefined) return false;
    const p = policyFor(g, field);
    const code = fieldCode(g, field);
    const strictRows = requiresStrictRows(g, field, p);
    if (strictFullLayout && strictRows && (pt.y - field.y) % 2 !== 0) {
      return false;
    }
    if (p.role === 'breed' && p.template !== 'storage') {
      if (!hardPlantCellAllowed(g, field, p, pt.x, pt.y, pl.id, allowDefaultPartition)) return false;
    } else {
      if (!policyAllowsItem(p, pl.id) && !policyAllowsItem(p, speciesOf(pl.id))) return false;
      if (!parentGeometry(field, p, code, pt.x, pt.y, effectiveFormation(g, field, p), allowDefaultPartition)) return false;
    }
  }
  for (const f of g.fields) {
    if (f.locked) continue;
    const p = policyFor(g, f);
    if (p.role !== 'breed' || p.template === 'storage' || p.mix) continue;
    if (allowsPartitionedMix(f, p)) {
      const touchedInField = [...touched].some((k) => {
        const pt = parseKey(k);
        return pt !== null && inField(f, pt.x, pt.y);
      });
      if (strictFullLayout || touchedInField || validateFieldPartitionedMix(f, g.layout).ok) {
        const check = validateFieldPartitionedMix(f, plan.layout, plan.groups);
        if (!check.ok) return false;
      }
      continue;
    }
    const lockedSpecies = new Set<string>();
    const species = new Set<string>();
    for (const [k, pl] of Object.entries(plan.layout)) {
      const pt = parseKey(k);
      if (!pt || !inField(f, pt.x, pt.y)) continue;
      const sp = speciesOf(pl.id);
      if (g.locks.includes(k)) {
        if (sp) lockedSpecies.add(sp);
        continue;
      }
      if (unchangedExisting(k, pl)) continue;
      if (sp) species.add(sp);
    }
    if (species.size > 1) return false;
    if (lockedSpecies.size > 0) {
      for (const sp of species) if (!lockedSpecies.has(sp)) return false;
    }
  }
  const usedCoords = new Set<string>();
  const fieldSpecies = new Map<string, Set<string>>();
  const fieldRecipes = new Map<string, Set<string>>();
  const rawLimit = g.rules.limit;
  const limit =
    rawLimit === null || rawLimit === undefined
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(Number(rawLimit))
        ? Math.max(0, Math.floor(Number(rawLimit)))
        : Number.POSITIVE_INFINITY;
  if (plan.groups.length > limit) return false;
  const legacyCell = (key: string, plant: Plant): boolean => {
    if (!isKeptParent(g, plan.layout, plan.phase, touched, key)) return false;
    const old = g.layout[key];
    return old !== undefined && old.id === plant.id && old.stage === plant.stage;
  };
  const recipes = g.recipes ?? [];
  for (const grp of plan.groups) {
    if (usedCoords.has(grp.a) || usedCoords.has(grp.b) || usedCoords.has(grp.space)) return false;
    const plantA = plan.layout[grp.a];
    const plantB = plan.layout[grp.b];
    if (!plantA || !plantB) return false;
    const resolved = resolveGroupContexts(g, grp);
    if (!resolved.ok) return false;
    const cells = resolved.cells;
    const legacyA = legacyCell(grp.a, plantA);
    const legacyB = legacyCell(grp.b, plantB);
    const keptGroup = isKeptGroup(g, plan.layout, plan.phase, touched, grp);
    const strictRows = groupRequiresStrictRows(g, cells);
    const checked = checkGroupHard(g, grp, {
      layout: plan.layout,
      allowDefaultPartition,
      legacyA,
      legacyB,
      requireHorizontal: strictRows && (strictFullLayout || !keptGroup),
      skipSpaceBlank: skipSpaceBlankFor(allowDefaultPartition, cells.space),
      forbidLockedField: !keptGroup,
      checkIsolation: true,
    });
    if (!checked.ok) return false;
    const recipe = recipeKey(plantA.id, plantB.id, grp.child);
    const known = recipes.some(
      (r) =>
        r.enabled &&
        r.status !== 'unknown' &&
        (r.status !== 'community' || g.rules.community) &&
        recipeSpeciesValid(r.a, r.b, r.child) &&
        recipeKey(r.a, r.b, r.child) === recipe,
    );
    if (!known) return false;
    const taskSpecies = speciesOf(plantA.id);
    const policyFail = checkGroupFieldPolicies(
      g,
      plan.layout,
      cells,
      grp,
      taskSpecies,
      recipe,
      fieldSpecies,
      fieldRecipes,
      { keptGroup, legacyCell },
    );
    if (policyFail) return false;
    recordGroupFieldPolicies(cells, taskSpecies, recipe, fieldSpecies, fieldRecipes);
    usedCoords.add(grp.a);
    usedCoords.add(grp.b);
    usedCoords.add(grp.space);
  }
  const hasStrictRowField = g.fields.some((f) => requiresStrictRows(g, f, policyFor(g, f)));
  if (hasStrictRowField) {
    const violations = newRecipeRuleViolations(g, plan.layout, plan.steps).filter((v) => {
      const pt = parseKey(v.leftKey);
      if (!pt) return false;
      const f = g.fields.find((fld) => inField(fld, pt.x, pt.y));
      return f ? requiresStrictRows(g, f, policyFor(g, f)) : false;
    });
    if (violations.length > 0) return false;
  }
  return true;
}

function evaluatePlanLayersWithGroups(
  g: Garden,
  plan: Plan,
  phase: Phase,
  deps: DepGraph,
): { layers: PlanLayers; cur: Group[]; pend: Group[] } {
  const draft: Garden = { ...g, layout: plan.layout };
  const groups = currentGroups(draft);
  const pending = pendingGroups(draft, groups);
  const all = [...groups, ...pending];
  const gold = new Set<string>();
  const purple = new Set<string>();
  const pre = new Set<string>();
  const blue = new Set<string>();
  for (const grp of all) {
    const child = grp.child;
    if (g.album.includes(child)) continue;
    const q = quality(child);
    if (q === 'gold') gold.add(child);
    else if (q === 'purple') purple.add(child);
    else if (isGoldPath(deps, child, g.album)) pre.add(child);
    else blue.add(child);
  }
  const spaces = new Set<string>();
  const parentKeys = new Set<string>();
  let repeatGroups = 0;
  for (const grp of all) {
    spaces.add(grp.space);
    parentKeys.add(grp.a);
    parentKeys.add(grp.b);
    if (g.album.includes(grp.child)) repeatGroups++;
  }
  let unused = 0;
  let isolated = 0;
  let freeSpace = 0;
  for (const f of g.fields) {
    if (f.locked) continue;
    const p = policyFor(g, f);
    const code = fieldCode(g, f);
    if (p.role !== 'breed' || p.template === 'storage') continue;
    for (let y = f.y; y < f.y + f.h; y++) {
      for (let x = f.x; x < f.x + f.w; x++) {
        if (parentGeometry(f, p, code, x, y)) freeSpace++;
      }
    }
  }
  const entriesByField = new Map<string, { x: number; y: number; sp: string; task: string }[]>();
  const taskAt = new Map<string, string>();
  for (const grp of all) {
    const a = plan.layout[grp.a];
    const b = plan.layout[grp.b];
    if (!a || !b) continue;
    const label = recipeKey(a.id, b.id, grp.child);
    taskAt.set(grp.a, label);
    taskAt.set(grp.b, label);
  }
  for (const [k, pl] of Object.entries(plan.layout)) {
    const pt = parseKey(k);
    if (!pt) continue;
    const field = g.fields.find((f) => inField(f, pt.x, pt.y));
    if (!field) continue;
    const p = policyFor(g, field);
    if (p.role !== 'breed' || p.template === 'storage') continue;
    const species = speciesOf(pl.id);
    const task = taskAt.get(k) ?? `unpaired:${pl.id}`;
    const arr = entriesByField.get(field.id);
    if (arr) arr.push({ x: pt.x, y: pt.y, sp: species, task });
    else entriesByField.set(field.id, [{ x: pt.x, y: pt.y, sp: species, task }]);
    freeSpace--;
    if (pl.stage === 'plant' && !parentKeys.has(k)) {
      unused++;
      let hasMate = false;
      for (let dy = -1; dy <= 1 && !hasMate; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nk = keyNow(pt.x + dx, pt.y + dy);
          const other = plan.layout[nk];
          if (other && speciesOf(other.id) === species) {
            hasMate = true;
            break;
          }
        }
      }
      if (!hasMate) isolated++;
    }
  }
  let speciesChanges = 0;
  let taskChanges = 0;
  for (const list of entriesByField.values()) {
    list.sort((a, b) => a.y - b.y || a.x - b.x);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      if (!prev || !cur) continue;
      if (prev.sp !== cur.sp) speciesChanges++;
      if (prev.task !== cur.task) taskChanges++;
    }
  }
  const cost = phase === 'daily' ? [-adjustmentsOf(plan)] : [];
  return {
    layers: {
      progress: [gold.size, purple.size, pre.size, blue.size],
      opportunity: [groups.length, pending.length, spaces.size],
      utility: [-unused, -isolated, -repeatGroups, Math.max(0, freeSpace)],
      structure: [-speciesChanges, -taskChanges],
      cost,
    },
    cur: groups,
    pend: pending,
  };
}

function evaluatePlanLayers(
  g: Garden,
  plan: Plan,
  phase: Phase,
  deps: DepGraph,
): PlanLayers {
  return evaluatePlanLayersWithGroups(g, plan, phase, deps).layers;
}

function planSignature(plan: Plan): string {
  const layoutPart = Object.keys(plan.layout)
    .sort()
    .map((k) => `${k}:${plan.layout[k]?.id}:${plan.layout[k]?.stage}`)
    .join('|');
  const groupPart = plan.groups
    .map((grp) => `${grp.a}~${grp.b}~${grp.space}~${grp.child}`)
    .sort()
    .join('|');
  return `${layoutPart}##${groupPart}`;
}

function dedupePlans(plans: Plan[]): Plan[] {
  const seen = new Set<string>();
  const out: Plan[] = [];
  for (const plan of plans) {
    const sig = planSignature(plan);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(plan);
  }
  return out;
}

const MAX_PLAN_CACHE = 16;
const planCache = new Map<string, Plan[]>();

/** 清空规划结果 LRU 缓存（供冷启动测试与缓存失效测试使用）。 */
export function clearPlanCache(): void {
  planCache.clear();
}

function clonePlansDeep(plans: readonly Plan[]): Plan[] {
  return plans.map((p) => clonePlanWithName(p, p.name));
}

function serializePolicy(p: Policy | undefined): string {
  if (p === undefined) return 'U';
  return JSON.stringify({
    preferred: p.preferred,
    allowed: p.allowed,
    mix: p.mix,
    role: p.role,
    maxTasks: p.maxTasks,
    template: p.template,
    purposeLocked: p.purposeLocked,
    gap: p.gap,
  });
}

/**
 * 全状态规范指纹：覆盖影响规划结果的全部输入维度，
 * 严禁仅依据日期或总库存量复用缓存。
 */
function planCacheKey(ng: Garden, phase: Phase): string {
  const fieldsPart = ng.fields
    .map(
      (f) =>
        `${f.id}|${f.name}|${f.x},${f.y},${f.w},${f.h}|${f.locked ? 1 : 0}|${f.boundary ?? ''}|${serializePolicy(f.policy)}`,
    )
    .join(';');
  const tilesPart = Object.keys(ng.tiles)
    .sort()
    .map((k) => `${k}:${ng.tiles[k]}`)
    .join(';');
  const locksPart = [...ng.locks].sort().join(';');
  const layoutPart = Object.keys(ng.layout)
    .sort()
    .map((k) => {
      const pl = ng.layout[k];
      return pl ? `${k}:${pl.id}:${pl.stage}` : '';
    })
    .join(';');
  const stockPart = Object.keys(ng.stock)
    .sort()
    .map((id) => {
      const r = ng.stock[id];
      if (!r) return '';
      const s = safeCount(r.seed);
      const sl = safeCount(r.seedling);
      const b = safeCount(r.bud);
      const p = safeCount(r.plant);
      if (s === 0 && sl === 0 && b === 0 && p === 0) return '';
      return `${id}:${s},${sl},${b},${p}`;
    })
    .filter(Boolean)
    .join(';');
  const albumPart = [...ng.album].sort().join(';');
  const targetsPart = [...(ng.targets ?? [])].sort().join(';');
  const recipesPart = (ng.recipes ?? [])
    .map((r) => `${r.a}|${r.b}|${r.child}|${r.enabled ? 1 : 0}|${r.status}`)
    .sort()
    .join(';');
  const confirmedPart = (ng.confirmedGroups ?? [])
    .map((grp) => `${grp.a}|${grp.b}|${grp.space}|${grp.child}`)
    .sort()
    .join(';');
  const r = ng.rules;
  const rulesPart = JSON.stringify({
    diagonal: r.diagonal,
    distance: r.distance,
    spawn: r.spawn,
    eligible: [...r.eligible].sort(),
    limit: r.limit,
    isolate: r.isolate,
    community: r.community,
    budEligible: Boolean(r.budEligible),
    dailyCaps: r.dailyCaps ?? null,
  });
  return [
    phase,
    ng.mode,
    ng.target ?? '',
    targetsPart,
    ng.goalGroups ?? '',
    ng.budget === null ? 'N' : String(ng.budget),
    ng.formation ?? 'optimal',
    rulesPart,
    fieldsPart,
    tilesPart,
    locksPart,
    layoutPart,
    stockPart,
    albumPart,
    recipesPart,
    confirmedPart,
  ].join('\n##\n');
}

function getCachedPlans(key: string): Plan[] | null {
  const hit = planCache.get(key);
  if (!hit) return null;
  // LRU 刷新
  planCache.delete(key);
  planCache.set(key, hit);
  return clonePlansDeep(hit);
}

function storeCachedPlans(key: string, plans: readonly Plan[]): Plan[] {
  const stored = clonePlansDeep(plans);
  if (planCache.has(key)) planCache.delete(key);
  planCache.set(key, stored);
  if (planCache.size > MAX_PLAN_CACHE) {
    const oldest = planCache.keys().next().value;
    if (oldest !== undefined) planCache.delete(oldest);
  }
  return clonePlansDeep(stored);
}

export function planGarden(g: Garden, phase: Phase): Plan[] {
  const ng = normalizeGardenV2(g);
  const cacheKey = planCacheKey(ng, phase);
  const cached = getCachedPlans(cacheKey);
  if (cached) return cached;

  const result = computePlanGardenUncached(ng, phase);
  return storeCachedPlans(cacheKey, result);
}

function computePlanGardenUncached(ng: Garden, phase: Phase): Plan[] {
  const deps = buildDeps(usableRecipes(ng), ng.album);
  if (phase === 'initial') {
    const targetFormation = ng.formation ?? 'optimal';
    const allowDynamic = (ng.mode === 'balanced' || ng.mode === 'album') && !ng.rules.isolate;
    const ctx = makeCtx(ng);
    const recipesForPlan = usableRecipes(ng);
    const skipTypicalBlank = allowDynamic;
    const specs = buildFieldSpecs(ng, ctx, skipTypicalBlank);
    const raw: Plan[] = [];

    const materializedPlans = new Set<Plan>();
    const validatedPlans = new Set<Plan>();
    // 新多阵型多花系初始规划（支持 optimal / rows / channels / checker / dense，剥离终产物紫/金花）。
    if (specs.length > 0 && allowDynamic) {
      const stock = initialCandidateStock(ng);
      const materializeCandidate = (mf: MultiFieldResult, fmLabel: Formation, name: string): Plan => {
        const breedingLayout: Layout = {};
        for (const [k, pl] of Object.entries(mf.layout)) {
          if (lockedCoord(ctx, k)) continue;
          if (pl.stage !== 'plant' && pl.stage !== 'bud') continue;
          breedingLayout[k] = { id: pl.id, stage: pl.stage };
        }
        for (const [k, pl] of Object.entries(ng.layout)) {
          if (lockedCoord(ctx, k)) breedingLayout[k] = { ...pl };
        }
        const breedingDraft: Garden = { ...ng, layout: breedingLayout };
        const baseCur = currentGroups(breedingDraft);
        const basePend = pendingGroups(breedingDraft, baseCur);
        const baseShell: Plan = {
          name,
          layout: breedingLayout,
          groups: [],
          steps: buildInitialSteps(ng, breedingLayout),
          warnings: [],
          phase: 'initial',
          formation: fmLabel,
          isolatedCoords: mf.isolatedCoords,
          summary: { ...mf.summary, formation: fmLabel },
        };
        const baseGroups = selectValidPlanGroups(ng, baseShell, baseCur, allowDynamic);
        baseShell.groups = baseGroups;

        const buildFinal = (layoutInput: Layout, prodAdded: number, cachedCur?: Group[]): Plan => {
          const layout = cloneLayout(layoutInput);
          const beforeStorageCount = Object.keys(layout).length;
          fillStorageFields(ng, ctx, layout);
          const storageChanged = Object.keys(layout).length !== beforeStorageCount;
          const steps = buildInitialSteps(ng, layout);
          const excluded = computePlanExcluded(ng, layout, recipesForPlan);
          const warnings: string[] = [];
          const termCount = excluded
            .filter((e) => e.reason === 'terminal')
            .reduce((sum, e) => sum + e.qty, 0);
          if (termCount > 0) warnings.push(`仍有 ${termCount} 株终点紫/金花留在背包，可摆去景观区或留作备用`);
          if (prodAdded > 0) warnings.push(`已在不干扰繁育的前提下，动态补种 ${prodAdded} 株普通/闲置花株`);
          if (mf.isolatedCoords.length > 0) {
            warnings.push(`已将 ${mf.isolatedCoords.length} 株未配对落单花隔离安置，不占用杂交出苗位`);
          }
          const planOut: Plan = {
            name,
            layout,
            groups: [],
            steps,
            warnings,
            phase: 'initial',
            formation: fmLabel,
            excluded,
            isolatedCoords: mf.isolatedCoords,
            summary: { ...mf.summary, formation: fmLabel },
          };
          const grpSource = !storageChanged && cachedCur ? cachedCur : currentGroups({ ...ng, layout });
          planOut.groups = selectValidPlanGroups(ng, planOut, grpSource, allowDynamic);
          materializedPlans.add(planOut);
          return planOut;
        };

        const prodRes = fillProductionLayout(ng, breedingLayout, baseGroups, {
          phase: 'initial',
          allowDefaultPartition: allowDynamic,
          concreteFormation: mf.formation,
          baseCur,
          basePend,
        });
        if (prodRes.addedCount > 0 && !prodRes.usedFallback) {
          const enhanced = buildFinal(prodRes.layout, prodRes.addedCount, prodRes.afterCur);
          if (hardValidPlan(ng, enhanced, allowDynamic) && enhanced.groups.length === baseGroups.length) {
            validatedPlans.add(enhanced);
            return enhanced;
          }
        }
        return buildFinal(breedingLayout, 0, baseCur);
      };

      const breedingOnlyShell = (mf: MultiFieldResult, fmLabel: Formation, name: string): Plan => {
        const breedingLayout: Layout = {};
        for (const [k, pl] of Object.entries(mf.layout)) {
          if (lockedCoord(ctx, k)) continue;
          if (pl.stage !== 'plant' && pl.stage !== 'bud') continue;
          breedingLayout[k] = { id: pl.id, stage: pl.stage };
        }
        for (const [k, pl] of Object.entries(ng.layout)) {
          if (lockedCoord(ctx, k)) breedingLayout[k] = { ...pl };
        }
        const shell: Plan = {
          name,
          layout: breedingLayout,
          groups: [],
          steps: buildInitialSteps(ng, breedingLayout),
          warnings: [],
          phase: 'initial',
          formation: fmLabel,
          isolatedCoords: mf.isolatedCoords,
          summary: { ...mf.summary, formation: fmLabel },
        };
        return shell;
      };

      if (targetFormation === 'optimal') {
        // 仅运行一次 4 种具体阵型，按统一评分选出最优作为 optimal 主推荐；
        // 仅对去重后的最终入选候选（1~3 案）执行生产填充与完整校验，避免对落选候选重复做重型校验。
        const concreteResults: MultiFieldResult[] = [];
        for (const altFm of ['dense', 'channels', 'checker', 'rows'] as const) {
          concreteResults.push(planMultiFieldInitial(ng, specs, stock, recipesForPlan, altFm));
        }
        let bestIdx = 0;
        for (let i = 1; i < concreteResults.length; i += 1) {
          if (compareFormationScore(concreteResults[i]!.score, concreteResults[bestIdx]!.score) > 0) {
            bestIdx = i;
          }
        }
        const rankedMeta = concreteResults.map((mf, i) => {
          const shell = breedingOnlyShell(mf, i === bestIdx ? 'optimal' : mf.formation, '');
          const layers = evaluateInitialMaaPetit(ng, shell);
          const moves = adjustmentsOf(shell);
          return { i, mf, layers, moves };
        });
        const breedIdx = [...rankedMeta].sort(
          (a, b) => comparePlanLayers(b.layers, a.layers, true) || a.moves - b.moves,
        )[0]!.i;
        const leastIdx = [...rankedMeta].sort(
          (a, b) => a.moves - b.moves || comparePlanLayers(b.layers, a.layers, false),
        )[0]!.i;
        const pickOrder = [bestIdx, breedIdx, leastIdx].filter((v, idx, arr) => arr.indexOf(v) === idx);
        for (const idx of pickOrder) {
          const mf = concreteResults[idx]!;
          raw.push(
            materializeCandidate(
              mf,
              idx === bestIdx ? 'optimal' : mf.formation,
              idx === bestIdx ? initialPlanName('recommended') : '',
            ),
          );
        }
      } else {
        const mf = planMultiFieldInitial(ng, specs, stock, recipesForPlan, targetFormation);
        raw.push(materializeCandidate(mf, mf.formation, initialPlanName('recommended')));
      }
    }

    // 保留旧版构建器作为兜底（如非 balanced 模式、孤立规则或单田显式指定模式）。
    const hasStrictRows = ng.fields.some((f) => requiresStrictRows(ng, f, policyFor(ng, f)));
    if (raw.length === 0 || (!allowDynamic && hasStrictRows)) {
      const legacy = buildInitialPlan(ng, 'recommended', {
        preserve: false,
        pending: true,
        opportunityFirst: false,
        preferCenter: false,
        reuseExisting: true,
      });
      legacy.excluded = computePlanExcluded(ng, legacy.layout, recipesForPlan);
      raw.push(legacy);
    }

    // 为尚未计算的候选填充真实物理有效组（统一复用与 applyPlan 完全一致的跨田与策略校验）。
    for (const cand of raw) {
      if (materializedPlans.has(cand)) continue;
      const draft: Garden = { ...ng, layout: cand.layout };
      cand.groups = selectValidPlanGroups(ng, cand, currentGroups(draft), allowDynamic);
    }

    let valid = raw.filter((p) => validatedPlans.has(p) || hardValidPlan(ng, p, allowDynamic));
    if (valid.length === 0) {
      // 兜底：若新候选因极特殊策略/锁定未通过，尝试旧候选。
      const legacy = buildInitialPlan(ng, 'recommended', {
        preserve: false,
        pending: true,
        opportunityFirst: false,
        preferCenter: false,
        reuseExisting: true,
      });
      legacy.excluded = computePlanExcluded(ng, legacy.layout, recipesForPlan);
      const draft: Garden = { ...ng, layout: legacy.layout };
      legacy.groups = selectValidPlanGroups(ng, legacy, currentGroups(draft), allowDynamic);
      if (hardValidPlan(ng, legacy, allowDynamic)) valid = [legacy];
    }
    if (valid.length === 0) {
      // 保留老版 initialCandidates 兜底。
      const beds = initialZoneBeds(ng);
      if (beds.length > 0) {
        const layouts = initialCandidates(beds, initialCandidateStock(ng), recipesForPlan);
        for (const cand of layouts) {
          const layout: Layout = {};
          for (const [k, pl] of Object.entries(cand)) {
            if (lockedCoord(ctx, k)) continue;
            if (pl.stage !== 'plant' && pl.stage !== 'bud') continue;
            layout[k] = { id: pl.id, stage: pl.stage };
          }
          for (const [k, pl] of Object.entries(ng.layout)) {
            if (lockedCoord(ctx, k)) layout[k] = { ...pl };
          }
          fillStorageFields(ng, ctx, layout);
          const draft: Garden = { ...ng, layout };
          const p: Plan = {
            name: initialPlanName('recommended'),
            layout,
            groups: [],
            steps: buildInitialSteps(ng, layout),
            warnings: [],
            phase: 'initial',
            formation: targetFormation,
            excluded: computePlanExcluded(ng, layout, recipesForPlan),
          };
          p.groups = selectValidPlanGroups(ng, p, currentGroups(draft), allowDynamic);
          if (hardValidPlan(ng, p, allowDynamic)) valid.push(p);
        }
      }
    }
    if (valid.length === 0) throw new Error('没有可行的繁育布局方案');

    // 第 1 案保持最佳匹配方案（用户指定阵型时就是该阵型；optimal 时优先 multifield optimal）。
    const evaluated = valid.map((plan) => ({
      plan,
      layers: evaluateInitialMaaPetit(ng, plan),
      moves: adjustmentsOf(plan),
    }));
    const recPlan = valid[0]!;
    const byBreed = [...evaluated].sort(
      (a, b) => comparePlanLayers(b.layers, a.layers, true) || a.moves - b.moves,
    )[0]!.plan;
    const byLeast = [...evaluated].sort(
      (a, b) => a.moves - b.moves || comparePlanLayers(b.layers, a.layers, false),
    )[0]!.plan;

    const finalize = (p: Plan, name: string): Plan => ({
      ...clonePlanWithName(p, name),
      ...(p.formation ? { formation: p.formation } : {}),
      ...(p.excluded ? { excluded: p.excluded.map((e) => ({ ...e })) } : {}),
      ...(p.isolatedCoords ? { isolatedCoords: [...p.isolatedCoords] } : {}),
      ...(p.summary ? { summary: { ...p.summary } } : {}),
    });

    return dedupePlans([
      finalize(recPlan, initialPlanName('recommended')),
      finalize(byBreed, initialPlanName('breed')),
      finalize(byLeast, initialPlanName('least')),
    ]);
  }
  const allTasksRaw = buildTasks(ng, []);
  const rawCurrent = currentGroups(ng);
  const rawPending = pendingGroups(ng, rawCurrent);
  const precomputed: DailyPrecomputed = { allTasksRaw, rawCurrent, rawPending };

  const recRes = buildDailyPlanInternal(ng, 'recommended', { allowAdjust: true, pending: true, maxPending: 6 }, precomputed);
  const rec = recRes.plan;
  // 若未触及 maxPending=6 上限，breed (maxPending=8) 与 rec 数学等价，直接复用。
  const breed = recRes.hitPendingCap
    ? buildDailyPlanInternal(ng, 'breed', { allowAdjust: true, pending: true, maxPending: 8 }, precomputed).plan
    : rec;
  // 若 rec 本身无任何搬动或回收，least (allowAdjust=false) 与 rec 数学等价，直接复用。
  const least = recRes.hadAdjustments
    ? buildDailyPlanInternal(ng, 'least', { allowAdjust: false, pending: true, maxPending: 6 }, precomputed).plan
    : rec;

  const uniqueRaw = dedupePlans([rec, breed, least]);
  const valid = uniqueRaw.filter((p) => hardValidPlan(ng, p));
  if (valid.length === 0) throw new Error('没有可行的繁育布局方案');

  const evaluated = valid.map((plan) => {
    const ev = evaluatePlanLayersWithGroups(ng, plan, 'daily', deps);
    return { plan, layers: ev.layers, cur: ev.cur, pend: ev.pend };
  });
  let bestEntry = evaluated[0];
  if (bestEntry) {
    for (const e of evaluated.slice(1)) {
      if (comparePlanLayers(e.layers, bestEntry.layers, false) > 0) bestEntry = e;
    }
  }
  let oppEntry = evaluated[0];
  if (oppEntry) {
    for (const e of evaluated.slice(1)) {
      if (comparePlanLayers(e.layers, oppEntry.layers, true) > 0) oppEntry = e;
    }
  }
  let leastEntry = evaluated[0];
  if (leastEntry) {
    for (const e of evaluated.slice(1)) {
      const adj = adjustmentsOf(e.plan);
      const adjLeast = adjustmentsOf(leastEntry.plan);
      if (adj < adjLeast || (adj === adjLeast && comparePlanLayers(e.layers, leastEntry.layers, false) > 0)) {
        leastEntry = e;
      }
    }
  }
  const recommended = bestEntry ? bestEntry.plan : rec;
  const breedPlan = oppEntry ? oppEntry.plan : breed;
  const leastPlan = leastEntry ? leastEntry.plan : least;
  const evalByPlan = new Map(evaluated.map((e) => [e.plan, e] as const));
  const baseRuleViolationKeys = new Set(
    recipeRuleViolationsFromGroups(ng.layout, rawCurrent, rawPending).map((item) => item.key),
  );
  const recipesDaily = usableRecipes(ng);
  const finalizedCache = new Map<Plan, Plan>();

  const finalizeDaily = (base: Plan, name: string): Plan => {
    const prev = finalizedCache.get(base);
    if (prev) return clonePlanWithName(prev, name);
    const safeBase = clonePlanWithName(base, name);
    const ev = evalByPlan.get(base);
    const prodRes = fillProductionLayout(ng, safeBase.layout, safeBase.groups, {
      phase: 'daily',
      allowDefaultPartition: false,
      baseRuleViolationKeys,
      ...(ev ? { baseCur: ev.cur, basePend: ev.pend } : {}),
    });
    if (prodRes.addedCount <= 0 || prodRes.usedFallback) {
      safeBase.excluded = computePlanExcluded(ng, safeBase.layout, recipesDaily);
      finalizedCache.set(base, safeBase);
      return safeBase;
    }
    const candidate: Plan = {
      ...safeBase,
      layout: prodRes.layout,
      steps: [...safeBase.steps, ...prodRes.addedSteps],
      warnings: [
        ...safeBase.warnings,
        `已利用安全空位动态补种 ${prodRes.addedCount} 株普通/闲置花株（0 搬动）`,
      ],
    };
    const nextCur = prodRes.afterCur ?? currentGroups({ ...ng, layout: candidate.layout });
    candidate.groups = selectValidPlanGroups(ng, candidate, nextCur, false);
    candidate.excluded = computePlanExcluded(ng, candidate.layout, recipesDaily);
    if (candidate.groups.length >= safeBase.groups.length && hardValidPlan(ng, candidate, false)) {
      finalizedCache.set(base, candidate);
      return candidate;
    }
    safeBase.excluded = computePlanExcluded(ng, safeBase.layout, recipesDaily);
    finalizedCache.set(base, safeBase);
    return safeBase;
  };

  return dedupePlans([
    finalizeDaily(recommended, dailyPlanName('recommended')),
    finalizeDaily(breedPlan, dailyPlanName('breed')),
    finalizeDaily(leastPlan, dailyPlanName('least')),
  ]);
}
