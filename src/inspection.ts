import { quality } from './data';
import type { Field, Garden, Group, Layout, Plan, Plant, Policy, Stage, Stock } from './model';
import { buildTasks, fieldCode, neighbors, policyFor, recipeKey, speciesOf } from './tasks';
import type { Task } from './tasks';
import { currentParentStage, normalizeGardenV2, pendingParentStage } from './breeding';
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
  hasExplicitSpeciesScope,
  hasHardPolicy,
  isTypicalCode,
  partitionColumnAllowsSpecies,
  plantCellAllowsWithOverflow,
  parentGeometry,
  policyAllowsItem,
  spaceCellAllows,
  typicalBlankColumn,
  validateFieldPartitionedMix,
} from './zones';

export type Report = {
  metrics: {
    tasks: number;
    unlocked: number;
    gold: number;
    purple: number;
    parents: number;
    spaces: number;
    isolated: number;
    reserve: number;
    immature: number;
    moves: number;
    remaining: number;
  };
  tasks: Task[];
  /** 当前有效独立组。 */
  groups: Group[];
  /** 待成熟独立组（花苞等尚未生效），不计入当前有效组。 */
  pending: Group[];
  issues: { field: string; pos: string; message: string; kind: string }[];
  cells: Record<string, string>;
};

type Issue = { field: string; pos: string; message: string; kind: string };
type IssueSink = {
  list: Issue[];
  add: (field: string, pos: string, kind: string, message: string) => void;
};

const STAGES: Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const KEY_RE = /^(-?\d+),(-?\d+)$/;

function keyOf(x: number, y: number): string {
  return `${x},${y}`;
}

function parseKey(key: string): { x: number; y: number } | null {
  const comma = key.indexOf(',');
  if (comma <= 0 || comma === key.length - 1 || key.indexOf(',', comma + 1) >= 0) return null;
  const sx = key.slice(0, comma);
  const sy = key.slice(comma + 1);
  if (!KEY_RE.test(key)) return null;
  const x = Number(sx);
  const y = Number(sy);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function coordCompare(a: string, b: string): number {
  if (a === b) return 0;
  const pa = parseKey(a);
  const pb = parseKey(b);
  if (pa && pb) return pa.y - pb.y || pa.x - pb.x;
  return a < b ? -1 : 1;
}

function makeIssues(): IssueSink {
  const list: Issue[] = [];
  const seen = new Set<string>();
  return {
    list,
    add(field: string, pos: string, kind: string, message: string): void {
      const k = `${field}\u0000${pos}\u0000${kind}\u0000${message}`;
      if (seen.has(k)) return;
      seen.add(k);
      list.push({ field, pos, message, kind });
    },
  };
}

type Occ = { key: string; x: number; y: number; plant: Plant; field: Field };

type Ctx = {
  g: Garden;
  policies: Map<string, Policy>;
  codes: Map<string, string>;
  fieldAt: Map<string, Field>;
  fieldIdx: Map<string, number>;
  fieldLayoutSpecies: Map<string, Set<string>>;
  occ: Map<string, Occ>;
  locks: Set<string>;
  allowDefaultPartition: boolean;
};

function makeCtx(g: Garden, allowDefaultPartition = false): Ctx {
  const policies = new Map<string, Policy>();
  const codes = new Map<string, string>();
  const fieldAt = new Map<string, Field>();
  const fieldIdx = new Map<string, number>();
  g.fields.forEach((f, i) => {
    fieldIdx.set(f.id, i);
    policies.set(f.id, policyFor(g, f));
    codes.set(f.id, fieldCode(g, f));
    if (![f.x, f.y, f.w, f.h].every(Number.isFinite) || f.w <= 0 || f.h <= 0) return;
    for (let y = f.y; y < f.y + f.h; y++) {
      for (let x = f.x; x < f.x + f.w; x++) {
        const k = keyOf(x, y);
        if (!fieldAt.has(k)) fieldAt.set(k, f);
      }
    }
  });
  const occ = new Map<string, Occ>();
  const fieldLayoutSpecies = new Map<string, Set<string>>();
  for (const [k, plant] of Object.entries(g.layout)) {
    const pt = parseKey(k);
    if (!pt) continue;
    const field = fieldAt.get(k);
    if (!field) continue;
    occ.set(k, { key: k, x: pt.x, y: pt.y, plant, field });
    const sp = speciesOf(plant.id);
    if (sp) {
      let set = fieldLayoutSpecies.get(field.id);
      if (!set) {
        set = new Set<string>();
        fieldLayoutSpecies.set(field.id, set);
      }
      set.add(sp);
    }
  }
  return { g, policies, codes, fieldAt, fieldIdx, fieldLayoutSpecies, occ, locks: new Set(g.locks), allowDefaultPartition };
}

function policyOf(ctx: Ctx, f: Field): Policy {
  return ctx.policies.get(f.id) ?? policyFor(ctx.g, f);
}

function codeOf(ctx: Ctx, f: Field): string {
  return ctx.codes.get(f.id) ?? fieldCode(ctx.g, f);
}

function isBreedField(p: Policy): boolean {
  return p.role === 'breed' && p.template !== 'storage';
}

function cloneStock(stock: Stock): Stock {
  const out: Stock = {};
  for (const [id, stages] of Object.entries(stock)) {
    out[id] = {
      seed: stages.seed ?? 0,
      seedling: stages.seedling ?? 0,
      bud: stages.bud ?? 0,
      plant: stages.plant ?? 0,
    };
  }
  return out;
}

function leftoverStock(g: Garden, next: Layout): Stock {
  const delta = new Map<string, number>();
  const ids = new Set<string>();
  const add = (id: string, stage: Stage, n: number): void => {
    ids.add(id);
    const k = `${id}\u0000${stage}`;
    delta.set(k, (delta.get(k) ?? 0) + n);
  };
  for (const [id, stages] of Object.entries(g.stock)) {
    for (const stage of STAGES) add(id, stage, stages[stage] ?? 0);
  }
  for (const plant of Object.values(g.layout)) add(plant.id, plant.stage, 1);
  for (const plant of Object.values(next)) add(plant.id, plant.stage, -1);
  const out: Stock = {};
  for (const id of ids) {
    const get = (stage: Stage): number => Math.max(0, delta.get(`${id}\u0000${stage}`) ?? 0);
    out[id] = { seed: get('seed'), seedling: get('seedling'), bud: get('bud'), plant: get('plant') };
  }
  return out;
}

function stockTotal(stock: Stock): number {
  let total = 0;
  for (const stages of Object.values(stock)) {
    for (const stage of STAGES) total += stages[stage] ?? 0;
  }
  return total;
}

function recenterNeighbors(ctx: Ctx, key: string): string[] {
  const occ = ctx.occ.get(key);
  const pt = occ ? { x: occ.x, y: occ.y } : parseKey(key);
  if (!pt) return [];
  const raw = Number.isFinite(ctx.g.rules.distance) ? Math.floor(ctx.g.rules.distance) : 1;
  const d = Math.max(1, Math.min(16, raw));
  const diag = ctx.g.rules.diagonal;
  const out: string[] = [];
  for (let dy = -d; dy <= d; dy++) {
    for (let dx = -d; dx <= d; dx++) {
      if (dx === 0 && dy === 0) continue;
      if (!diag && dx !== 0 && dy !== 0) continue;
      out.push(keyOf(pt.x + dx, pt.y + dy));
    }
  }
  return out;
}

function parentIsolated(ctx: Ctx, paKey: string, pbKey: string): boolean {
  if (!ctx.g.rules.isolate) return true;
  for (const self of [paKey, pbKey]) {
    for (const nk of recenterNeighbors(ctx, self)) {
      if (nk === paKey || nk === pbKey) continue;
      if (ctx.occ.has(nk)) return false;
    }
  }
  return true;
}

function sharedSpaceCandidates(
  ctx: Ctx,
  paKey: string,
  pbKey: string,
  occupied: ReadonlySet<string>,
  usedSpaces: ReadonlySet<string>,
  policyCtx?: {
    taskSpecies: string;
    recipeId: string;
    fieldSpecies: ReadonlyMap<string, ReadonlySet<string>>;
    fieldRecipes: ReadonlyMap<string, ReadonlySet<string>>;
  },
): string[] {
  const pa = parseKey(paKey);
  const pb = parseKey(pbKey);
  if (!pa || !pb) return [];
  const spawnEither = ctx.g.rules.spawn === 'either';
  const raw = Number.isFinite(ctx.g.rules.distance) ? Math.floor(ctx.g.rules.distance) : 1;
  const d = Math.max(1, Math.min(4, raw));
  const cand = new Set<string>();
  for (const origin of [pa, pb]) {
    for (let dy = -d; dy <= d; dy++) {
      for (let dx = -d; dx <= d; dx++) {
        if (dx === 0 && dy === 0) continue;
        const k = keyOf(origin.x + dx, origin.y + dy);
        if (k === paKey || k === pbKey) continue;
        cand.add(k);
      }
    }
  }
  const fieldA = ctx.fieldAt.get(paKey);
  const fieldB = ctx.fieldAt.get(pbKey);
  const out: { key: string; same: number }[] = [];
  for (const k of cand) {
    if (occupied.has(k) || usedSpaces.has(k) || ctx.locks.has(k)) continue;
    const pt = parseKey(k);
    if (!pt) continue;
    const field = ctx.fieldAt.get(k);
    if (!field) continue;
    const isOtherField = (!fieldA || field.id !== fieldA.id) && (!fieldB || field.id !== fieldB.id);
    if (field.locked && isOtherField) continue;
    const p = policyOf(ctx, field);
    if (!isBreedField(p)) continue;
    if (policyCtx && isOtherField) {
      if (hasHardPolicy(p) && !policyAllowsItem(p, policyCtx.taskSpecies)) continue;
      if (!p.mix) {
        if (allowsPartitionedMix(field, p)) {
          if (!partitionColumnAllowsSpecies(field, ctx.g.layout, pt.x - field.x, policyCtx.taskSpecies)) continue;
        } else {
          const laySp = ctx.fieldLayoutSpecies.get(field.id);
          if (laySp && [...laySp].some((sp) => sp !== policyCtx.taskSpecies)) continue;
          const seenSp = policyCtx.fieldSpecies.get(field.id);
          if (seenSp && [...seenSp].some((sp) => sp !== policyCtx.taskSpecies)) continue;
        }
      }
      if (p.maxTasks !== null && p.maxTasks !== undefined) {
        const rawMax = Number(p.maxTasks);
        const max = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : Number.POSITIVE_INFINITY;
        const used = policyCtx.fieldRecipes.get(field.id);
        if ((!used || !used.has(policyCtx.recipeId)) && (used ? used.size : 0) >= max) continue;
      }
    }
    if (!neighbors(ctx.g, k, paKey) || !neighbors(ctx.g, k, pbKey)) {
      if (!(spawnEither && (neighbors(ctx.g, k, paKey) || neighbors(ctx.g, k, pbKey)))) continue;
    }
    const tile = ctx.g.tiles[k];
    if (tile !== undefined) continue;
    if (!spaceCellAllows(ctx.g, field, p, codeOf(ctx, field), pt.x, pt.y, ctx.allowDefaultPartition && !hasExplicitSpeciesScope(field, p) && !hasHardPolicy(p))) continue;
    out.push({ key: k, same: fieldA && field.id === fieldA.id ? 0 : 1 });
  }
  out.sort((a, b) => a.same - b.same || coordCompare(a.key, b.key));
  return out.map((o) => o.key);
}

function limitOf(g: Garden): number {
  const raw = g.rules.limit;
  if (raw === null || raw === undefined) return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : Number.POSITIVE_INFINITY;
}

type PendingTaskIndex = Map<string, Task>;

function taskIndex(tasks: Task[]): PendingTaskIndex {
  const map = new Map<string, Task>();
  for (const t of tasks) {
    const k = recipeKey(t.a, t.b, t.child);
    if (!map.has(k)) map.set(k, t);
  }
  return map;
}

function layoutParentPositions(ctx: Ctx, allowPending: boolean): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [key, occ] of ctx.occ) {
    if (ctx.locks.has(key) && occ.plant.stage === 'plant') {
      // 锁定花株仍可作为实际亲本。
    }
    const tile = ctx.g.tiles[key];
    if (tile !== undefined) continue;
    const p = policyOf(ctx, occ.field);
    if (!isBreedField(p)) continue;
    const stageOk = allowPending
      ? currentParentStage(ctx.g.rules, occ.plant.stage) || pendingParentStage(ctx.g.rules, occ.plant.stage)
      : currentParentStage(ctx.g.rules, occ.plant.stage);
    if (!stageOk) continue;
    const arr = index.get(occ.plant.id);
    if (arr) arr.push(key);
    else index.set(occ.plant.id, [key]);
  }
  for (const list of index.values()) list.sort(coordCompare);
  return index;
}

function findPhysicalGroups(
  g: Garden,
  mode: 'current' | 'pending',
  currentGroupsInput?: Group[],
  precomputedTasks?: Task[],
): Group[] {
  const ctx = makeCtx(g);
  const tasks = precomputedTasks ?? buildTasks(g, []);
  const ti = taskIndex(tasks);
  const allowPending = mode === 'pending';
  const index = layoutParentPositions(ctx, allowPending);
  const occupied = new Set<string>(Object.keys(g.layout));
  const usedParents = new Set<string>();
  const usedSpaces = new Set<string>();
  if (mode === 'pending' && currentGroupsInput) {
    for (const grp of currentGroupsInput) {
      usedParents.add(grp.a);
      usedParents.add(grp.b);
      usedSpaces.add(grp.space);
    }
  }
  const out: Group[] = [];
  const fieldSpecies = new Map<string, Set<string>>();
  const fieldRecipes = new Map<string, Set<string>>();
  const limit = limitOf(g);
  const pendingLimit =
    mode === 'pending' && currentGroupsInput
      ? Number.isFinite(limit)
        ? Math.max(0, Math.floor(limit) - currentGroupsInput.length)
        : Number.POSITIVE_INFINITY
      : limit;

  const distinctFields = (fa: Field, fb: Field, fs: Field): Field[] => {
    const out: Field[] = [fa];
    if (fb.id !== fa.id) out.push(fb);
    if (fs.id !== fa.id && fs.id !== fb.id) out.push(fs);
    return out;
  };
  const recordCtxPolicies = (
    fa: Field,
    fb: Field,
    fs: Field,
    taskSpecies: string,
    recipeId: string,
  ): void => {
    for (const f of distinctFields(fa, fb, fs)) {
      let spSet = fieldSpecies.get(f.id);
      if (!spSet) {
        spSet = new Set<string>();
        fieldSpecies.set(f.id, spSet);
      }
      if (taskSpecies) spSet.add(taskSpecies);
      let rSet = fieldRecipes.get(f.id);
      if (!rSet) {
        rSet = new Set<string>();
        fieldRecipes.set(f.id, rSet);
      }
      rSet.add(recipeId);
    }
  };
  const ruleD = Math.max(0, ctx.g.rules.distance);
  const ruleDiag = ctx.g.rules.diagonal;
  const occAdjacent = (oa: Occ, ob: Occ): boolean => {
    const dx = Math.abs(oa.x - ob.x);
    const dy = Math.abs(oa.y - ob.y);
    if (ruleD === 0 || (dx === 0 && dy === 0)) return false;
    if (!ruleDiag && dx !== 0 && dy !== 0) return false;
    return dx <= ruleD && dy <= ruleD;
  };

  if (mode === 'pending' && currentGroupsInput) {
    for (const grp of currentGroupsInput) {
      const oa = ctx.occ.get(grp.a);
      const ob = ctx.occ.get(grp.b);
      const fs = ctx.fieldAt.get(grp.space);
      if (!oa || !ob || !fs) continue;
      recordCtxPolicies(
        oa.field,
        ob.field,
        fs,
        speciesOf(oa.plant.id),
        recipeKey(oa.plant.id, ob.plant.id, grp.child),
      );
    }
  }
  // 生花位同样占用品种分区。沿用当前组的预留，待成熟组不能单独再分一次隔离带。
  const reserved = new Map<string, Group[]>();
  const reserve = (field: Field, group: Group) => {
    const previous = reserved.get(field.id) ?? [];
    previous.push(group);
    reserved.set(field.id, previous);
  };
  for (const group of currentGroupsInput ?? []) {
    const field = ctx.fieldAt.get(group.space);
    if (field) reserve(field, group);
  }

  const fieldAcceptsGroupPolicy = (field: Field, sp: string, recipeId: string, candidate?: Group): boolean => {
    const p = policyOf(ctx, field);
    if (!isBreedField(p)) return false;
    if (hasHardPolicy(p) && !policyAllowsItem(p, sp)) return false;
    if (!p.mix) {
      if (allowsPartitionedMix(field, p)) {
        const planted = ctx.fieldLayoutSpecies.get(field.id);
        if (candidate && ((planted?.size ?? 0) > 1 || !planted?.has(sp) || (fieldSpecies.get(field.id)?.size ?? 0) > 1 ||
          [...(fieldSpecies.get(field.id) ?? [])].some((s) => s !== sp))) {
          const check = validateFieldPartitionedMix(field, ctx.g.layout, [...(reserved.get(field.id) ?? []), candidate]);
          if (!check.ok) return false;
        }
      } else {
        const laySp = ctx.fieldLayoutSpecies.get(field.id);
        if (laySp && [...laySp].some((x) => x !== sp)) return false;
        const seenSp = fieldSpecies.get(field.id);
        if (seenSp && [...seenSp].some((x) => x !== sp)) return false;
      }
    }
    if (p.maxTasks !== null && p.maxTasks !== undefined) {
      const rawMax = Number(p.maxTasks);
      const max = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : Number.POSITIVE_INFINITY;
      const used = fieldRecipes.get(field.id);
      if ((!used || !used.has(recipeId)) && (used ? used.size : 0) >= max) return false;
    }
    return true;
  };

  const tryAddPair = (
    paKey: string,
    pbKey: string,
    task: Task,
  ): boolean => {
    if (paKey === pbKey) return false;
    if (usedParents.has(paKey) || usedParents.has(pbKey)) return false;
    const oa = ctx.occ.get(paKey);
    const ob = ctx.occ.get(pbKey);
    if (!oa || !ob) return false;
    if (!occAdjacent(oa, ob)) return false;
    if (allowPending) {
      const aStageOk =
        currentParentStage(g.rules, oa.plant.stage) || pendingParentStage(g.rules, oa.plant.stage);
      const bStageOk =
        currentParentStage(g.rules, ob.plant.stage) || pendingParentStage(g.rules, ob.plant.stage);
      if (!aStageOk || !bStageOk) return false;
      const hasPending =
        pendingParentStage(g.rules, oa.plant.stage) || pendingParentStage(g.rules, ob.plant.stage);
      if (!hasPending) return false;
    } else {
      if (!currentParentStage(g.rules, oa.plant.stage) || !currentParentStage(g.rules, ob.plant.stage)) {
        return false;
      }
    }
    if (!parentIsolated(ctx, paKey, pbKey)) return false;
    const spaces = sharedSpaceCandidates(ctx, paKey, pbKey, occupied, usedSpaces, {
      taskSpecies: task.species,
      recipeId: task.recipeId,
      fieldSpecies,
      fieldRecipes,
    });
    if (spaces.length === 0) return false;
    const space = spaces.find((key) => {
      const field = ctx.fieldAt.get(key);
      const group = { a: paKey, b: pbKey, space: key, child: task.child };
      return field && distinctFields(oa.field, ob.field, field).every((f) =>
        fieldAcceptsGroupPolicy(f, task.species, task.recipeId, group));
    });
    if (!space) return false;
    const fs = ctx.fieldAt.get(space);
    if (!fs) return false;
    const nextGrp: Group = { a: paKey, b: pbKey, space, child: task.child };
    usedParents.add(paKey);
    usedParents.add(pbKey);
    usedSpaces.add(space);
    recordCtxPolicies(oa.field, ob.field, fs, task.species, task.recipeId);
    reserve(fs, nextGrp);
    out.push(nextGrp);
    return true;
  };

  if (mode === 'current') {
    for (const grp of g.confirmedGroups ?? []) {
      if (out.length >= limit) break;
      const pa = ctx.occ.get(grp.a);
      const pb = ctx.occ.get(grp.b);
      if (!pa || !pb || g.tiles[grp.a] !== undefined || g.tiles[grp.b] !== undefined) continue;
      if (!currentParentStage(g.rules, pa.plant.stage) || !currentParentStage(g.rules, pb.plant.stage)) {
        continue;
      }
      const task = ti.get(recipeKey(pa.plant.id, pb.plant.id, grp.child));
      if (!task) continue;
      const sp = parseKey(grp.space);
      if (!sp) continue;
      if (occupied.has(grp.space) || usedSpaces.has(grp.space) || ctx.locks.has(grp.space)) continue;
      const field = ctx.fieldAt.get(grp.space);
      if (!field) continue;
      const p = policyOf(ctx, field);
      const skipBlank = ctx.allowDefaultPartition && !hasExplicitSpeciesScope(field, p) && !hasHardPolicy(p);
      if (!isBreedField(p) || !spaceCellAllows(g, field, p, codeOf(ctx, field), sp.x, sp.y, skipBlank)) continue;
      const nA = neighbors(g, grp.space, grp.a);
      const nB = neighbors(g, grp.space, grp.b);
      if (!(g.rules.spawn === 'either' ? nA || nB : nA && nB)) continue;
      if (!neighbors(g, grp.a, grp.b) || !parentIsolated(ctx, grp.a, grp.b)) continue;
      if (usedParents.has(grp.a) || usedParents.has(grp.b)) continue;
      const resolved = resolveGroupContexts(g, grp);
      if (!resolved.ok) continue;
      if (!distinctFields(pa.field, pb.field, field).every((f) =>
        fieldAcceptsGroupPolicy(f, task.species, task.recipeId, grp))) continue;
      reserve(field, grp);
      usedParents.add(grp.a);
      usedParents.add(grp.b);
      usedSpaces.add(grp.space);
      recordGroupFieldPolicies(resolved.cells, task.species, task.recipeId, fieldSpecies, fieldRecipes);
      out.push({ ...grp });
    }
  }

  const cap = mode === 'pending' ? pendingLimit : limit;
  outer: for (const task of tasks) {
    if (out.length >= cap) break;
    const listA = index.get(task.a) ?? [];
    const listB = task.a === task.b ? listA : index.get(task.b) ?? [];
    if (listA.length === 0 || listB.length === 0) continue;
    const bSet = new Set(listB);
    for (const paKey of listA) {
      if (out.length >= cap) break outer;
      if (usedParents.has(paKey)) continue;
      const oa = ctx.occ.get(paKey);
      if (!oa) continue;
      const neigh = recenterNeighbors(ctx, paKey).filter((k) => bSet.has(k));
      neigh.sort(coordCompare);
      for (const pbKey of neigh) {
        if (out.length >= cap) break outer;
        if (task.a === task.b && coordCompare(paKey, pbKey) >= 0) continue;
        if (usedParents.has(pbKey)) continue;
        // 不同品类不得混组（双重保护）。
        const ob = ctx.occ.get(pbKey);
        if (!ob || speciesOf(oa.plant.id) !== speciesOf(ob.plant.id)) continue;
        if (tryAddPair(paKey, pbKey, task)) break;
      }
    }
  }
  return out;
}

/** 只统计当前有效（默认成熟 plant）的独立组；按真实物理布局重算，不受旧模板未执行影响。 */
export function currentGroups(g: Garden): Group[] {
  return findPhysicalGroups(normalizeGardenV2(g), 'current');
}

/** 保守统计待成熟独立组，与当前组互斥亲本与生花空位。 */
export function pendingGroups(g: Garden, current?: Group[]): Group[] {
  const ng = normalizeGardenV2(g);
  if (!Array.isArray(ng.rules.eligible) || !ng.rules.eligible.includes('plant')) return [];
  return findPhysicalGroups(ng, 'pending', current ?? currentGroups(ng));
}

type HardCheck =
  | { ok: true; task: Task }
  | { ok: false; field: string; pos: string; kind: string; message: string };

function locate(ctx: Ctx, pos: string): { field: string; pos: string } {
  const pt = parseKey(pos);
  if (!pt) return { field: '', pos: '' };
  const f = ctx.fieldAt.get(pos);
  return { field: f ? f.id : '', pos: pos };
}

function checkPlanGroupHard(
  ctx: Ctx,
  ti: PendingTaskIndex,
  group: Group,
  legacyCell?: (key: string, plant: Plant) => boolean,
  keptGroup = false,
): HardCheck {
  const oa = ctx.occ.get(group.a);
  const ob = ctx.occ.get(group.b);
  const keepA = Boolean(legacyCell && oa && legacyCell(group.a, oa.plant));
  const keepB = Boolean(legacyCell && ob && legacyCell(group.b, ob.plant));
  const resolved = resolveGroupContexts(ctx.g, group);
  if (!resolved.ok) {
    const f = resolved.failure;
    return { ok: false, field: f.fieldId, pos: f.pos, kind: f.kind, message: f.message };
  }
  const cells = resolved.cells;
  const strictRows = groupRequiresStrictRows(ctx.g, cells);
  const skipBlank = skipSpaceBlankFor(ctx.allowDefaultPartition, cells.space);
  const checked = checkGroupHard(ctx.g, group, {
    layout: ctx.g.layout,
    allowDefaultPartition: ctx.allowDefaultPartition,
    legacyA: keepA,
    legacyB: keepB,
    requireHorizontal: strictRows && !keptGroup,
    skipSpaceBlank: skipBlank,
    forbidLockedField: !keptGroup,
    checkIsolation: true,
  });
  if (!checked.ok) {
    const f = checked.failure;
    return { ok: false, field: f.fieldId, pos: f.pos, kind: f.kind, message: f.message };
  }
  const oa2 = ctx.occ.get(group.a);
  const ob2 = ctx.occ.get(group.b);
  if (!oa2 || !ob2) {
    const bad = !oa2 ? group.a : group.b;
    const l = locate(ctx, bad);
    return { ok: false, field: l.field, pos: l.pos, kind: '计划组无效', message: '亲本坐标缺少花株' };
  }
  const task = ti.get(recipeKey(oa2.plant.id, ob2.plant.id, group.child));
  if (!task) {
    return {
      ok: false,
      field: cells.a.field.id,
      pos: group.a,
      kind: '计划组无效',
      message: `组内 ${oa2.plant.id} × ${ob2.plant.id} → ${group.child} 无可用任务`,
    };
  }
  return { ok: true, task };
}

function validatePlanGroupsHard(
  ctx: Ctx,
  baseTasks: Task[],
  rawGroups: Group[],
  sink: IssueSink,
  originGarden?: Garden,
  sourcePlan?: Plan,
): Group[] {
  const ti = taskIndex(baseTasks);
  const touched = new Set<string>();
  if (sourcePlan) {
    for (const st of sourcePlan.steps) {
      if (st.from !== undefined) touched.add(st.from);
      if (st.to !== undefined) touched.add(st.to);
    }
  }
  const legacyMode = Boolean(originGarden && sourcePlan && sourcePlan.phase !== 'initial');
  const legacyCell = legacyMode && originGarden
    ? (key: string, plant: Plant): boolean => {
        if (!isKeptParent(originGarden, ctx.g.layout, sourcePlan?.phase, touched, key)) return false;
        const old = originGarden.layout[key];
        return old !== undefined && old.id === plant.id && old.stage === plant.stage;
      }
    : undefined;
  const items = rawGroups
    .map((group, index) => {
      let priority = -Infinity;
      const oa = ctx.occ.get(group.a);
      const ob = ctx.occ.get(group.b);
      if (oa && ob) {
        const t = ti.get(recipeKey(oa.plant.id, ob.plant.id, group.child));
        if (t) priority = t.priority;
      }
      return { group, index, priority };
    })
    .sort((a, b) => (a.priority === b.priority ? a.index - b.index : b.priority - a.priority));
  const keptSet = new Set<number>();
  const used = new Set<string>();
  const fieldSpecies = new Map<string, Set<string>>();
  const fieldRecipes = new Map<string, Set<string>>();
  const limit = limitOf(ctx.g);
  let accepted = 0;
  for (const item of items) {
    const gp = item.group;
    const keptGroup = Boolean(
      legacyMode && originGarden && isKeptGroup(originGarden, ctx.g.layout, sourcePlan?.phase, touched, gp),
    );
    const chk = checkPlanGroupHard(ctx, ti, gp, legacyCell, keptGroup);
    if (!chk.ok) {
      sink.add(chk.field, chk.pos, chk.kind, chk.message);
      continue;
    }
    const conflict = [gp.a, gp.b, gp.space].find((k) => used.has(k));
    if (conflict) {
      const l = locate(ctx, conflict);
      sink.add(l.field, l.pos, '重复占用', `计划组重复占用坐标/资源 ${conflict}（亲本与生花位须独占）`);
      continue;
    }
    const resolved = resolveGroupContexts(ctx.g, gp);
    if (!resolved.ok) continue;
    const cells = resolved.cells;
    const policyFail = checkGroupFieldPolicies(
      ctx.g,
      ctx.g.layout,
      cells,
      gp,
      chk.task.species,
      chk.task.recipeId,
      fieldSpecies,
      fieldRecipes,
      { keptGroup, legacyCell },
    );
    if (policyFail) {
      sink.add(policyFail.fieldId, policyFail.pos, policyFail.kind, policyFail.message);
      continue;
    }
    if (accepted >= limit) {
      sink.add(cells.a.field.id, gp.a, '容量', `超过规则并发上限 ${limit}`);
      continue;
    }
    used.add(gp.a);
    used.add(gp.b);
    used.add(gp.space);
    recordGroupFieldPolicies(cells, chk.task.species, chk.task.recipeId, fieldSpecies, fieldRecipes);
    keptSet.add(item.index);
    accepted++;
  }
  return rawGroups.filter((_g, i) => keptSet.has(i)).map((g) => ({ ...g }));
}

function diagnoseGeometry(ctx: Ctx, sink: IssueSink): void {
  const valid: { f: Field; idx: number }[] = [];
  ctx.g.fields.forEach((f, idx) => {
    if (![f.x, f.y, f.w, f.h].every(Number.isFinite) || f.w <= 0 || f.h <= 0) {
      sink.add(f.id, '', '坐标异常', `花田 ${f.name} 坐标或尺寸无效`);
      return;
    }
    valid.push({ f, idx });
  });
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i]?.f;
      const b = valid[j]?.f;
      if (!a || !b) continue;
      const ax2 = a.x + a.w - 1;
      const ay2 = a.y + a.h - 1;
      const bx2 = b.x + b.w - 1;
      const by2 = b.y + b.h - 1;
      if (a.x <= bx2 && b.x <= ax2 && a.y <= by2 && b.y <= ay2) {
        sink.add(a.id, keyOf(Math.max(a.x, b.x), Math.max(a.y, b.y)), '坐标异常', `花田 ${a.name} 与 ${b.name} 重叠`);
      }
    }
  }
  const sorted = [...valid].sort((u, v) => u.f.x - v.f.x || u.idx - v.idx);
  const cols: { minX: number; maxX: number; right: Field }[] = [];
  for (const { f } of sorted) {
    const minX = f.x;
    const maxX = f.x + f.w - 1;
    const last = cols[cols.length - 1];
    if (last && minX <= last.maxX) {
      last.maxX = Math.max(last.maxX, maxX);
      const rMax = last.right.x + last.right.w - 1;
      if (maxX >= rMax && f.x + f.w - 1 > rMax) last.right = f;
    } else {
      cols.push({ minX, maxX, right: f });
    }
  }
  if (ctx.g.fields.length === 11 && valid.length === 11 && cols.length === 2) {
    const left = cols[0];
    const right = cols[1];
    if (left && right) {
      const gap = right.minX - (left.maxX + 1);
      if (gap !== 3) {
        const lf = left.right;
        sink.add(lf.id, keyOf(lf.x + lf.w - 1, lf.y), '间隔异常', `左右花田列主道宽为 ${gap} 格，典型布局应为 3 格且主道不属于花田`);
      }
    }
  }
}

function diagnoseInventory(g: Garden, ctx: Ctx, plan: Plan, sink: IssueSink): void {
  const oldCount = new Map<string, number>();
  const newCount = new Map<string, number>();
  const add = (m: Map<string, number>, plant: Plant): void => {
    const k = `${plant.id}\u0000${plant.stage}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  };
  for (const plant of Object.values(g.layout)) add(oldCount, plant);
  for (const plant of Object.values(plan.layout)) add(newCount, plant);
  const keys = new Set<string>([...oldCount.keys(), ...newCount.keys()]);
  for (const [id, stages] of Object.entries(g.stock)) {
    for (const stage of STAGES) {
      if ((stages[stage] ?? 0) !== 0) keys.add(`${id}\u0000${stage}`);
    }
  }
  for (const k of keys) {
    const sep = k.indexOf('\u0000');
    const id = k.slice(0, sep);
    const stage = k.slice(sep + 1) as Stage;
    const stock = g.stock[id]?.[stage] ?? 0;
    const available = stock + (oldCount.get(k) ?? 0) - (newCount.get(k) ?? 0);
    if (available >= 0) continue;
    const deficit = -available;
    let pos = '';
    for (const [coord, plant] of Object.entries(plan.layout)) {
      if (plant.id !== id || plant.stage !== stage) continue;
      const old = g.layout[coord];
      if (old && old.id === id && old.stage === stage) continue;
      pos = coord;
      break;
    }
    if (!pos) {
      for (const [coord, plant] of Object.entries(plan.layout)) {
        if (plant.id === id && plant.stage === stage) {
          pos = coord;
          break;
        }
      }
    }
    const l = pos ? locate(ctx, pos) : { field: '', pos: '' };
    sink.add(l.field, l.pos, '库存透支', `库存透支：${id}（${stage}）还缺 ${deficit} 株（原背包+原布局-新布局）`);
  }
}

function diagnoseSteps(ctx: Ctx, plan: Plan, sink: IssueSink): void {
  const fromSeen = new Set<string>();
  const toSeen = new Set<string>();
  for (const s of plan.steps) {
    if (s.kind === 'move' || s.kind === 'remove') {
      if (s.from) {
        if (fromSeen.has(s.from)) {
          const l = locate(ctx, s.from);
          sink.add(l.field, l.pos, '重复占用', `计划重复移动/移除同一坐标 ${s.from}`);
        } else fromSeen.add(s.from);
      }
    }
    if (s.kind === 'add' || s.kind === 'move') {
      if (s.to) {
        if (toSeen.has(s.to)) {
          const l = locate(ctx, s.to);
          sink.add(l.field, l.pos, '重复占用', `计划重复放置到同一坐标 ${s.to}`);
        } else toSeen.add(s.to);
      }
    }
  }
}

function analyzeCells(
  ctx: Ctx,
  groups: Group[],
  pending: Group[],
  sink: IssueSink,
  confirmedOrigin?: Garden,
): Record<string, string> {
  const cells: Record<string, string> = {};
  const parentGroup = new Map<string, number>();
  const spaceGroup = new Map<string, number>();
  groups.forEach((g, i) => {
    parentGroup.set(g.a, i);
    parentGroup.set(g.b, i);
    spaceGroup.set(g.space, i);
  });
  const pendingParent = new Set<string>();
  const pendingSpace = new Set<string>();
  for (const g of pending) {
    pendingParent.add(g.a);
    pendingParent.add(g.b);
    pendingSpace.add(g.space);
  }
  const speciesAt = new Map<string, Map<string, string>>();
  for (const f of ctx.g.fields) {
    if (![f.x, f.y, f.w, f.h].every(Number.isFinite) || f.w <= 0 || f.h <= 0) continue;
    const p = policyOf(ctx, f);
    const code = codeOf(ctx, f);
    const breed = isBreedField(p);
    const spMap = new Map<string, string>();
    const partCheck =
      breed && !p.mix && allowsPartitionedMix(f, p)
        ? validateFieldPartitionedMix(f, ctx.g.layout, [...groups, ...pending])
        : null;
    const partIsoCols = partCheck && partCheck.ok ? partCheck.isolationCols : null;
    for (let y = f.y; y < f.y + f.h; y++) {
      for (let x = f.x; x < f.x + f.w; x++) {
        const key = keyOf(x, y);
        if (ctx.fieldAt.get(key)?.id !== f.id) continue;
        const tile = ctx.g.tiles[key];
        const locked = ctx.locks.has(key);
        const occ = ctx.occ.get(key);
        let cat = '';
        if (tile === 'road' || tile === 'block' || tile === 'off') {
          cat = tile === 'road' ? '道路' : '障碍物';
          if (occ) sink.add(f.id, key, '非法占用', `${f.name} 的 ${key} 是${cat}却种有 ${occ.plant.id}`);
        } else if (occ) {
          const plant = occ.plant;
          const old = confirmedOrigin?.layout[key];
          const inheritDefault = ctx.allowDefaultPartition || (f.policy === undefined && old?.id === plant.id && old.stage === plant.stage);
          if (!breed) {
            cat = p.role === 'nursery' ? '育苗' : '备用';
            if (!policyAllowsItem(p, plant.id)) {
              sink.add(f.id, key, '区域用途冲突', `${f.name} 的 ${key} 的 ${plant.id} 不符合该区域允许/用途设置`);
            }
          } else if (parentGroup.has(key)) {
            cat = '亲本';
            if (!plantCellAllowsWithOverflow(ctx.g, f, p, code, x, y, plant.id, inheritDefault) && !locked) {
              sink.add(f.id, key, '区域用途冲突', `${f.name} 的 ${key} 的 ${plant.id} 不符合模板或区域品类`);
            }
          } else if (pendingParent.has(key)) {
            cat = plant.stage === 'plant' ? '待成熟亲本' : '待成熟花苞';
          } else if (plant.stage !== 'plant') {
            cat = '待成熟';
          } else {
            cat = '备用';
            if (!plantCellAllowsWithOverflow(ctx.g, f, p, code, x, y, plant.id, inheritDefault) && !locked) {
              sink.add(f.id, key, '区域用途冲突', `${f.name} 的 ${key} 的 ${plant.id} 不符合模板或区域品类`);
            }
          }
          if (breed) spMap.set(key, speciesOf(plant.id));
        } else if (spaceGroup.has(key)) {
          cat = '目标繁育位';
        } else if (pendingSpace.has(key)) {
          cat = '待成熟繁育位';
        } else if (locked) {
          cat = '锁定空位';
        } else if (!breed) {
          cat = p.role === 'reserve' ? '备用' : '育苗';
        } else {
          const lx = x - f.x;
          const ly = y - f.y;
          if ((p.gap > 0 && lx === f.w - 1) || (partIsoCols && partIsoCols.has(lx)) || (!ctx.allowDefaultPartition && isTypicalCode(code) && typicalBlankColumn(code, lx))) {
            cat = '隔离位';
          } else if (!parentGeometry(f, p, code, x, y, effectiveFormation(ctx.g, f, p), ctx.allowDefaultPartition)) {
            cat = '预留行';
          } else if (tile === 'reserve') {
            cat = '备用';
          } else {
            cat = '普通空地';
          }
        }
        cells[key] = cat;
      }
    }
    if (breed && spMap.size > 0) {
      const list = new Set(spMap.values());
      if (partCheck && !partCheck.ok) {
        sink.add(f.id, partCheck.badCoord, '区域用途冲突', partCheck.message);
      } else if (!p.mix && list.size > 1) {
        if (!partCheck) {
          const first = spMap.values().next().value ?? '';
          let badKey = '';
          let badSp = '';
          for (const [k, sp] of spMap) {
            if (sp !== first) {
              badKey = k;
              badSp = sp;
              break;
            }
          }
          sink.add(f.id, badKey, '区域用途冲突', `${f.name} 未允许混种，却混有 ${first} 与 ${badSp}`);
        }
      }
      speciesAt.set(f.id, spMap);
    }
  }
  for (const [key, plant] of Object.entries(ctx.g.layout)) {
    const pt = parseKey(key);
    if (!pt) {
      sink.add('', '', '坐标异常', `布局坐标 ${key} 非法`);
      cells[key] = '坐标异常';
      continue;
    }
    if (!ctx.fieldAt.has(key)) {
      sink.add('', key, '坐标异常', `${key} 位于田外`);
      cells[key] = plant.stage === 'plant' ? '田外亲本' : '待成熟';
    }
  }
  for (const [key, tile] of Object.entries(ctx.g.tiles)) {
    if (ctx.fieldAt.has(key) || cells[key] !== undefined) continue;
    if (!parseKey(key)) continue;
    if (tile === 'road') cells[key] = '道路';
    else if (tile === 'block' || tile === 'off') cells[key] = '障碍物';
    else if (tile === 'reserve') cells[key] = '备用';
  }
  for (const key of ctx.g.locks) {
    const pt = parseKey(key);
    if (!pt || ctx.fieldAt.has(key)) continue;
    if (cells[key] === undefined) cells[key] = '锁定空位';
    sink.add('', key, '坐标异常', `锁定坐标 ${key} 位于田外`);
  }
  return cells;
}

function groupMatchSignature(grp: Group): string {
  const a = grp.a < grp.b ? grp.a : grp.b;
  const b = grp.a < grp.b ? grp.b : grp.a;
  return `${a}\u0000${b}\u0000${grp.space}\u0000${grp.child}`;
}

/**
 * 已确认组已定义时：confirmed 非空则每条都须在实际物理有效组（父母、子代、空格）中命中，
 * 允许后续花苞成熟新增组；双方均为空也允许；confirmed 为 undefined 或空但实际非空保持严格。
 */
function confirmedMatchesCurrent(confirmed: Group[] | undefined, actual: Group[]): boolean {
  if (!Array.isArray(confirmed)) return false;
  if (confirmed.length === 0) return actual.length === 0;
  const actualSet = new Set(actual.map(groupMatchSignature));
  if (actualSet.size !== actual.length) return false;
  const confirmedSet = new Set(confirmed.map(groupMatchSignature));
  if (confirmedSet.size !== confirmed.length) return false;
  for (const sig of confirmedSet) if (!actualSet.has(sig)) return false;
  return true;
}

/** 布局/方案检查：当前组与待成熟独立组分开，指标从真实网格与剩余库存计算。 */
export function inspectGarden(g: Garden, plan?: Plan): Report {
  const gBase = normalizeGardenV2(g);
  const layout = plan ? plan.layout : gBase.layout;
  const stock = plan ? leftoverStock(gBase, layout) : cloneStock(gBase.stock);
  const gEff: Garden = { ...gBase, layout, stock };
  const dynamicDefault = (gBase.mode === 'balanced' || gBase.mode === 'album') && !gBase.rules.isolate;
  const actualCurrent = plan ? undefined : findPhysicalGroups(gEff, 'current');
  const confirmed = gBase.confirmedGroups ?? g.confirmedGroups;
  const allowDefault = dynamicDefault && (
    plan ? plan.phase === 'initial' : confirmedMatchesCurrent(confirmed, actualCurrent ?? [])
  );
  const ctx = makeCtx(gEff, allowDefault);
  const sink = makeIssues();
  const baseTasks = buildTasks(gEff, []);
  const groups = plan
    ? validatePlanGroupsHard(ctx, baseTasks, plan.groups, sink, gBase, plan)
    : actualCurrent ?? findPhysicalGroups(gEff, 'current', undefined, baseTasks);
  const tasks = buildTasks(gEff, groups);
  const pending = findPhysicalGroups(gEff, 'pending', groups, baseTasks);
  diagnoseGeometry(ctx, sink);

  const inherited = dynamicDefault && plan?.phase === 'daily' && confirmed?.length &&
    confirmedMatchesCurrent(confirmed, findPhysicalGroups(gBase, 'current')) ? gBase : undefined;
  const cells = analyzeCells(ctx, groups, pending, sink, inherited);
  const parentGroup = new Set<string>();
  const pendingParent = new Set<string>();
  for (const grp of groups) {
    parentGroup.add(grp.a);
    parentGroup.add(grp.b);
  }
  for (const grp of pending) {
    pendingParent.add(grp.a);
    pendingParent.add(grp.b);
  }

  const moves = plan ? plan.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length : 0;
  if (plan) {
    diagnoseSteps(ctx, plan, sink);
    diagnoseInventory(gBase, ctx, plan, sink);
  }

  const album = new Set(g.album);
  const activeRecipes = new Set<string>();
  const unlockedSet = new Set<string>();
  const goldRecipes = new Set<string>();
  const purpleRecipes = new Set<string>();
  for (const t of tasks) {
    if (t.current <= 0) continue;
    activeRecipes.add(t.recipeId);
    if (!album.has(t.child)) unlockedSet.add(t.child);
    const q = quality(t.child);
    if (q === 'gold') goldRecipes.add(t.recipeId);
    else if (q === 'purple') purpleRecipes.add(t.recipeId);
  }

  let isolated = 0;
  let reserve = 0;
  let immature = 0;
  for (const [key, occ] of ctx.occ) {
    const p = policyOf(ctx, occ.field);
    const breed = isBreedField(p);
    if (occ.plant.stage !== 'plant') immature++;
    if (breed) {
      if (occ.plant.stage === 'plant' && !parentGroup.has(key) && !pendingParent.has(key)) isolated++;
    } else {
      reserve++;
    }
  }

  return {
    metrics: {
      tasks: activeRecipes.size,
      unlocked: unlockedSet.size,
      gold: goldRecipes.size,
      purple: purpleRecipes.size,
      parents: groups.length * 2,
      spaces: groups.length,
      isolated,
      reserve,
      immature,
      moves,
      remaining: stockTotal(stock),
    },
    tasks,
    groups,
    pending,
    issues: sink.list,
    cells,
  };
}
