import { DEFAULT_GOAL_GROUPS, flowers, quality } from './data';
import type { Field, Garden, Group, Policy, Recipe } from './model';
import { buildDeps, currentParentStage, isGoldPath, pendingParentStage, type DepGraph } from './breeding';
import {
  capacityFor,
  fieldAllowsId,
  parentGeometry,
  spaceCellAllows,
  speciesOfFlower,
} from './zones';

export type Task = {
  id: string;
  recipeId: string;
  species: string;
  child: string;
  a: string;
  b: string;
  self: boolean;
  adultA: number;
  adultB: number;
  pendingA: number;
  pendingB: number;
  invest: number;
  spaces: number;
  unlocked: boolean;
  priority: number;
  fields: string[];
  current: number;
  /** 是否属于通往未解锁金花的蓝/紫前置任务。 */
  goldPath?: boolean;
  /** 中文任务状态。 */
  state?: string;
  /** 缺少的直接亲本全名。 */
  missingParents?: string[];
  /** 均衡繁育下该任务争取达到的总组数（含现有组）；未启用时缺省。 */
  goal?: number;
};

/** 读取均衡繁育的目标组数，缺省 5，范围 1–30。 */
export function goalGroupsOf(g: Garden): number {
  const raw = g.goalGroups;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_GOAL_GROUPS;
  return Math.max(1, Math.min(30, Math.floor(raw)));
}

const flowerById = new Map(flowers.map((f) => [f.id, f] as const));
const knownSpecies = [...new Set(flowers.map((f) => f.species))].sort((a, b) => b.length - a.length);

/** 由花卉 id 取品种；未知 id 回退到品种后缀。 */
export function speciesOf(id: string): string {
  const direct = flowerById.get(id)?.species;
  if (direct) return direct;
  const sp = speciesOfFlower(id);
  if (sp) return sp;
  return knownSpecies.find((s) => id.endsWith(s)) ?? '';
}

function isBase(id: string): boolean {
  return flowerById.get(id)?.base ?? false;
}

/** 亲本无序的稳定配方 ID。 */
export function recipeKey(a: string, b: string, child: string): string {
  const [p, q] = a <= b ? [a, b] : [b, a];
  return `${p}×${q}→${child}`;
}

type Point = { x: number; y: number };

function parsePoint(key: string): Point | null {
  const comma = key.indexOf(',');
  if (comma <= 0 || comma === key.length - 1 || key.indexOf(',', comma + 1) >= 0) return null;
  const x = Number(key.slice(0, comma));
  const y = Number(key.slice(comma + 1));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function inField(f: Field, x: number, y: number): boolean {
  return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
}

/** 全局坐标键是否相邻；按规则的 distance 与 diagonal 判定。 */
export function neighbors(g: Garden, a: string, b: string): boolean {
  const ca = a.indexOf(',');
  if (ca <= 0 || ca === a.length - 1) return false;
  const cb = b.indexOf(',');
  if (cb <= 0 || cb === b.length - 1) return false;
  const ax = Number(a.slice(0, ca));
  const ay = Number(a.slice(ca + 1));
  const bx = Number(b.slice(0, cb));
  const by = Number(b.slice(cb + 1));
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(bx) || !Number.isFinite(by)) return false;
  const dx = Math.abs(ax - bx);
  const dy = Math.abs(ay - by);
  const d = Math.max(0, g.rules.distance);
  if (d === 0 || (dx === 0 && dy === 0)) return false;
  if (!g.rules.diagonal && dx !== 0 && dy !== 0) return false;
  return dx <= d && dy <= d;
}

/** 绝对坐标是否可放花：仅判断田内与模板/末列隔离，不判断 tiles/locks。 */
export function slot(f: Field, p: Policy, x: number, y: number): boolean {
  if (!parentGeometry(f, p, '', x, y)) return false;
  const lx = x - f.x;
  const ly = y - f.y;
  if (!Number.isInteger(lx) || !Number.isInteger(ly) || lx < 0 || lx >= f.w || ly < 0 || ly >= f.h) return false;
  if (p.gap > 0 && lx === f.w - 1) return false;
  if (p.template === 'rows') return ly % 2 === 0;
  if (p.template === 'channels') {
    if (f.h <= 2) return f.boundary === 'open_grass' ? true : ly % 2 === 0;
    return ly % 3 !== 2;
  }
  if (p.template === 'checker') return (lx + ly) % 2 === 0;
  return true;
}

function byPosition(a: Field, b: Field): number {
  return a.y - b.y || a.x - b.x;
}

function isLeft(f: Field): boolean {
  return f.w === 17 && f.h === 4;
}

function isRight(f: Field): boolean {
  return f.w === 23 && (f.h === 11 || f.h === 19 || f.h === 5);
}

/** 仅完整左 8 条或右 3 块时识别 L1..L8 / R1..R3；否则回退田名。 */
export function fieldCode(g: Garden, f: Field): string {
  if (isLeft(f)) {
    const list = g.fields.filter(isLeft).sort(byPosition);
    if (list.length === 8) {
      const i = list.findIndex((x) => x.id === f.id);
      if (i >= 0) return `L${i + 1}`;
    }
  }
  if (isRight(f)) {
    const list = g.fields.filter(isRight);
    const sizes = new Set(list.map((x) => x.h));
    const complete = list.length === 3 && sizes.size === 3 && sizes.has(11) && sizes.has(19) && sizes.has(5);
    if (complete && list.some((x) => x.id === f.id)) {
      if (f.h === 11) return 'R1';
      if (f.h === 19) return 'R2';
      return 'R3';
    }
  }
  return f.name;
}

const RECOMMENDED: Record<string, string[]> = {
  L1: ['百合'],
  L2: ['雏菊'],
  L3: ['月季'],
  L4: ['向日葵'],
  L5: ['向日葵'],
  L6: ['帝王花'],
  L7: ['朱顶红'],
  L8: ['冰凌花'],
  R1: ['百合', '雏菊'],
  R2: ['月季', '向日葵', '帝王花', '朱顶红'],
  R3: ['小丽花', '风铃草', '紫罗兰', '美人蕉', '大花马齿苋'],
};

/** 用户默认偏好与田当前设置合并后的策略。 */
export function policyFor(g: Garden, f: Field): Policy {
  const code = fieldCode(g, f);
  const base: Policy = {
    preferred: [...(RECOMMENDED[code] ?? [])],
    allowed: [],
    mix: f.w * f.h >= 200 || code === 'R3',
    role: 'breed',
    maxTasks: null,
    template: 'auto',
    purposeLocked: false,
    gap: 0,
  };
  const p = f.policy;
  if (!p) return base;
  return {
    preferred: [...(p.preferred ?? base.preferred)],
    allowed: [...(p.allowed ?? base.allowed)],
    mix: p.mix ?? base.mix,
    role: p.role ?? base.role,
    maxTasks: p.maxTasks === undefined ? base.maxTasks : p.maxTasks,
    template: p.template ?? base.template,
    purposeLocked: p.purposeLocked ?? base.purposeLocked,
    gap: p.gap ?? base.gap,
  };
}

function matches(items: string[], t: Task): boolean {
  return items.some(
    (x) => x === t.species || x === t.id || x === t.recipeId || x === t.child || x === t.a || x === t.b,
  );
}

function layoutSpecies(g: Garden, f: Field): Set<string> {
  const set = new Set<string>();
  for (const [key, plant] of Object.entries(g.layout)) {
    const pos = parsePoint(key);
    if (!pos || !inField(f, pos.x, pos.y)) continue;
    const s = speciesOf(plant.id);
    if (s) set.add(s);
  }
  return set;
}

function recipeFit(code: string, t: Task): number {
  if (!(RECOMMENDED[code] ?? []).includes(t.species)) return 0;
  if (code === 'R1' || code === 'R2') return !t.self && isBase(t.a) && isBase(t.b) ? 20 : 0;
  if (code === 'R3') return 0;
  if (code === 'L4') return t.child === '炽橙向日葵' ? 30 : -10;
  if (code === 'L5') {
    const greenSelf = t.self && t.a === '绿向日葵';
    const alt = t.child === '奶黄向日葵' || t.child === '淡粉向日葵';
    return greenSelf ? 30 : alt ? 20 : -10;
  }
  if (code === 'L1' || code === 'L2' || code === 'L3' || code === 'L6' || code === 'L7') {
    return t.self || !isBase(t.a) || !isBase(t.b) ? 30 : 0;
  }
  if (code[0] === 'L') return !isBase(t.a) || !isBase(t.b) ? 20 : 0;
  return 0;
}

function modeFit(g: Garden, t: Task): number {
  switch (g.mode) {
    case 'album':
      return g.album.includes(t.child) ? 0 : 30;
    case 'gold':
      return quality(t.child) === 'gold' ? 30 : 0;
    case 'purple':
      return quality(t.child) === 'purple' ? 30 : 0;
    case 'target':
    case 'multi':
      return 20;
    case 'rare': {
      const q = quality(t.child);
      const owned = g.album.includes(t.child);
      if (owned && (q === 'gold' || q === 'purple')) return 30;
      if (q === 'blue') return 20;
      return owned ? 10 : 0;
    }
    case 'least':
      return t.current > 0 || t.adultA > 0 ? 10 : 0;
    case 'balanced':
      if (!g.album.includes(t.child)) return 30;
      return t.goal !== undefined && t.goal > t.current ? 14 : 0;
    default:
      return 0;
  }
}

function affinityFast(
  g: Garden,
  f: Field,
  p: Policy,
  code: string,
  existing: ReadonlySet<string>,
  t: Task,
  capCache?: Map<string, number>,
): number {
  if (p.role !== 'breed' || p.template === 'storage') return -Infinity;
  if (p.allowed.length > 0 && !matches(p.allowed, t)) return -Infinity;
  if (p.purposeLocked && p.allowed.length === 0 && p.preferred.length > 0 && !matches(p.preferred, t)) {
    return -Infinity;
  }
  // 硬区域约束：具体亲本花名必须能在该田找到合法种植区域。
  if (!fieldAllowsId(g, f, p, code, t.a) || !fieldAllowsId(g, f, p, code, t.b)) {
    return -Infinity;
  }
  let capA: number;
  if (capCache) {
    const cached = capCache.get(t.a);
    if (cached !== undefined) capA = cached;
    else {
      capA = capacityFor(g, f, p, code, t.a);
      capCache.set(t.a, capA);
    }
  } else {
    capA = capacityFor(g, f, p, code, t.a);
  }
  if (capA < 1) return -Infinity;
  let score = 0;
  if (p.preferred.length > 0) {
    if (matches(p.preferred, t)) score += 100;
    else score -= 20;
  }
  if (p.allowed.length > 0 && matches(p.allowed, t)) score += 40;
  score += recipeFit(code, t);
  score += modeFit(g, t);
  if (existing.has(t.species)) score += 5;
  return score;
}

/** 田与任务的适配度；硬禁配返回 -Infinity，越大越适合。 */
export function affinity(g: Garden, f: Field, t: Task): number {
  const p = policyFor(g, f);
  const code = fieldCode(g, f);
  return affinityFast(g, f, p, code, layoutSpecies(g, f), t);
}

function usable(g: Garden, r: Recipe): boolean {
  if (!r.enabled || r.status === 'unknown') return false;
  if (r.status === 'community' && !g.rules.community) return false;
  const sa = speciesOf(r.a);
  return sa !== '' && sa === speciesOf(r.b) && sa === speciesOf(r.child);
}

/** 当前可用配方列表（按 garden 规则过滤）。 */
export function usableRecipes(g: Garden): Recipe[] {
  return (g.recipes ?? []).filter((r) => usable(g, r));
}

function targetIds(g: Garden): string[] {
  if (g.mode === 'target') {
    if (g.target) return [g.target];
    return g.targets ?? [];
  }
  if (g.mode === 'multi') return g.targets ?? [];
  return [];
}

function addCount(map: Map<string, number>, id: string, n: number): void {
  if (n > 0) map.set(id, (map.get(id) ?? 0) + n);
}

/** 当前有效亲本：库存与布局中符合规则的有效阶段各一份。 */
function matureCounts(g: Garden): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(g.rules.eligible) || !g.rules.eligible.includes('plant')) return map;
  for (const [id, stages] of Object.entries(g.stock)) {
    const p = currentParentStage(g.rules, 'plant') ? stages.plant ?? 0 : 0;
    const b = currentParentStage(g.rules, 'bud') ? stages.bud ?? 0 : 0;
    addCount(map, id, p + b);
  }
  for (const plant of Object.values(g.layout)) {
    if (currentParentStage(g.rules, plant.stage)) addCount(map, plant.id, 1);
  }
  return map;
}

/** 尚未成熟/待生效：库存种子花苗与未生效花苞 + 布局中非当前阶段。 */
function pendingCounts(g: Garden): Map<string, number> {
  const map = new Map<string, number>();
  for (const [id, stages] of Object.entries(g.stock)) {
    const seed = stages.seed ?? 0;
    const seedling = stages.seedling ?? 0;
    const bud = currentParentStage(g.rules, 'bud') ? 0 : stages.bud ?? 0;
    addCount(map, id, seed + seedling + bud);
  }
  for (const plant of Object.values(g.layout)) {
    if (plant.stage === 'plant') continue;
    if (currentParentStage(g.rules, plant.stage)) continue;
    addCount(map, plant.id, 1);
  }
  return map;
}

/** 仅未生效花苞可作为未来亲本判断；种子与花苗不计入建组/状态/缺亲本。 */
function budPendingCounts(g: Garden): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(g.rules.eligible) || !g.rules.eligible.includes('plant')) return map;
  for (const [id, stages] of Object.entries(g.stock)) {
    if (!currentParentStage(g.rules, 'bud')) addCount(map, id, stages.bud ?? 0);
  }
  for (const plant of Object.values(g.layout)) {
    if (pendingParentStage(g.rules, plant.stage)) addCount(map, plant.id, 1);
  }
  return map;
}

function canAfford(counts: Map<string, number>, t: Pick<Task, 'a' | 'b' | 'self'>): boolean {
  if (t.self) return (counts.get(t.a) ?? 0) >= 2;
  return (counts.get(t.a) ?? 0) >= 1 && (counts.get(t.b) ?? 0) >= 1;
}

function consume(counts: Map<string, number>, t: Pick<Task, 'a' | 'b' | 'self'>): void {
  if (t.self) {
    counts.set(t.a, (counts.get(t.a) ?? 0) - 2);
  } else {
    counts.set(t.a, (counts.get(t.a) ?? 0) - 1);
    counts.set(t.b, (counts.get(t.b) ?? 0) - 1);
  }
}

type BalancedGoalResult = {
  depthByFlower: Map<string, number>;
};

function routePotential(task: Task, supply: Map<string, number>): number {
  if (task.self) return Math.floor((supply.get(task.a) ?? 0) / 2);
  return Math.min(supply.get(task.a) ?? 0, supply.get(task.b) ?? 0);
}

function consumeRouteSupply(task: Task, supply: Map<string, number>, take: number): void {
  if (take <= 0) return;
  if (task.self) {
    supply.set(task.a, Math.max(0, (supply.get(task.a) ?? 0) - take * 2));
    return;
  }
  supply.set(task.a, Math.max(0, (supply.get(task.a) ?? 0) - take));
  supply.set(task.b, Math.max(0, (supply.get(task.b) ?? 0) - take));
}

type RouteAllocation = { alloc: Map<string, number>; filled: number; tie: number };

/**
 * 为同一子代的多条产出路线分配新增组数。
 * 供应池是扣掉现有组亲本后的成熟亲本数量；枚举路线顺序求可形成的最大组数，
 * 同分时优先复用已有组路线，其次优先使用非自交路线，避免只保留一条主路线饿死其他真实配方。
 */
function allocateRouteGoals(routes: Task[], extra: number, supply: Map<string, number>): Map<string, number> {
  const allocation = new Map<string, number>();
  for (const t of routes) allocation.set(t.id, 0);
  if (routes.length === 0 || extra <= 0) return allocation;

  const simulate = (order: Task[]): RouteAllocation => {
    const rem = new Map(supply);
    const alloc = new Map<string, number>();
    let left = extra;
    let tie = 0;
    for (const t of order) {
      if (left <= 0) break;
      const take = Math.min(left, routePotential(t, rem));
      if (take <= 0) continue;
      consumeRouteSupply(t, rem, take);
      alloc.set(t.id, take);
      left -= take;
      tie += take * ((t.current > 0 ? 1_000_000 : 0) + (t.self ? 0 : 10_000));
    }
    return { alloc, filled: extra - left, tie };
  };

  const orders: Task[][] = [];
  if (routes.length <= 6) {
    const permute = (prefix: Task[], rest: Task[]): void => {
      if (rest.length === 0) {
        orders.push(prefix);
        return;
      }
      for (let i = 0; i < rest.length; i += 1) {
        permute([...prefix, rest[i] as Task], [...rest.slice(0, i), ...rest.slice(i + 1)]);
      }
    };
    permute([], routes);
  } else {
    orders.push(routes, [...routes].sort((a, b) => routePotential(b, supply) - routePotential(a, supply)));
  }

  let best: RouteAllocation | null = null;
  for (const order of orders) {
    const result = simulate(order);
    if (
      !best ||
      result.filled > best.filled ||
      (result.filled === best.filled && result.tie > best.tie)
    ) {
      best = result;
    }
  }
  if (best) {
    for (const [id, count] of best.alloc) allocation.set(id, count);
    // 目标总量可能大于现有亲本能立即形成的组数（前置亲本还能通过扩繁补足）。
    // 剩余目标是“期望组数”，交给当前最能承接的路线，后续需求迭代会为它扩繁前置亲本。
    const leftover = extra - best.filled;
    if (leftover > 0) {
      let primary: Task | null = null;
      let primaryScore = Number.NEGATIVE_INFINITY;
      for (let index = 0; index < routes.length; index += 1) {
        const t = routes[index] as Task;
        const got = best.alloc.get(t.id) ?? 0;
        if (best.filled > 0 && got === 0) continue;
        const score =
          (t.current > 0 ? 1_000_000 : 0) + (t.self ? 0 : 10_000) + got * 100 - index;
        if (score > primaryScore) {
          primaryScore = score;
          primary = t;
        }
      }
      if (primary) allocation.set(primary.id, (allocation.get(primary.id) ?? 0) + leftover);
    }
  }
  return allocation;
}

/**
 * 均衡繁育：从每个未解锁目标反推前置亲本需求。
 * - 未解锁且可生产的目标：每个花种争取 goalGroups 组（含现有组），同子代多条产出路线共享这个目标总量。
 * - 已解锁但有下游需求的前置：按缺口反推生产组数，库存足够后不再扩繁。
 * - 已完成且无后续用途：目标仅保留现有组，不新增。
 */
function applyBalancedGoals(
  g: Garden,
  tasks: Task[],
  mature: Map<string, number>,
  _deps: DepGraph,
  _groups: Group[],
): BalancedGoalResult {
  const goalCap = goalGroupsOf(g);
  const maxPrecursor = goalCap * 2;

  const tasksByChild = new Map<string, Task[]>();
  for (const t of tasks) {
    const list = tasksByChild.get(t.child);
    if (list) list.push(t);
    else tasksByChild.set(t.child, [t]);
  }

  // 现有组已经占用的成熟亲本不能再次用于新增组。
  const baseSupply = new Map(mature);
  for (const t of tasks) {
    if (t.current > 0) consumeRouteSupply(t, baseSupply, t.current);
  }

  const targetByTask = new Map<string, number>();
  for (const t of tasks) targetByTask.set(t.id, t.current);

  // 迭代：已安排组数 → 成熟亲本需求 → 前置生产缺口 → 更新目标组数 → 重新汇总需求。
  // 每组后续视为最终提供 1 株可用后代（保守估计），因此已有的组也计入未来供给；
  // 已完成且无下游缺口的花种目标保持 current，不再占用新增容量。
  for (let round = 0; round < 40; round += 1) {
    const demand = new Map<string, number>();
    const addDemand = (id: string, n: number): void => {
      if (n > 0) demand.set(id, (demand.get(id) ?? 0) + n);
    };
    for (const t of tasks) {
      const total = targetByTask.get(t.id) ?? 0;
      if (total <= 0) continue;
      if (t.self) addDemand(t.a, total * 2);
      else {
        addDemand(t.a, total);
        addDemand(t.b, total);
      }
    }
    let changed = false;
    for (const [flower, routes] of tasksByChild) {
      const isTarget = !g.album.includes(flower);
      const currentTotal = routes.reduce((sum, t) => sum + t.current, 0);
      const shortage = Math.max(0, (demand.get(flower) ?? 0) - (mature.get(flower) ?? 0));
      // 目标花种至少争取 goalCap 组；已解锁前置按下游缺口补足生产组数，
      // 但总规模不超过 2×目标组数，避免前置无限扩张。同子代所有路线共享这个总量。
      const desiredTotal = Math.max(
        currentTotal,
        isTarget ? goalCap : 0,
        Math.min(maxPrecursor, shortage),
      );
      const extra = Math.max(0, desiredTotal - currentTotal);
      const allocation = allocateRouteGoals(routes, extra, baseSupply);
      for (const t of routes) {
        const next = t.current + (allocation.get(t.id) ?? 0);
        const prev = targetByTask.get(t.id) ?? t.current;
        if (next !== prev) {
          targetByTask.set(t.id, next);
          if (next > prev) changed = true;
        }
      }
    }
    if (!changed) break;
  }

  for (const t of tasks) {
    t.goal = Math.max(t.current, targetByTask.get(t.id) ?? t.current);
  }

  // 目标/前置层级：0 为未解锁目标，1 为直接亲本，依次递增；多路线的亲本都计入 BFS。
  const depthByFlower = new Map<string, number>();
  const queue: string[] = [];
  for (const flower of tasksByChild.keys()) {
    if (!g.album.includes(flower)) {
      depthByFlower.set(flower, 0);
      queue.push(flower);
    }
  }
  let head = 0;
  while (head < queue.length && head < 500) {
    const flower = queue[head] as string;
    head += 1;
    const depth = depthByFlower.get(flower) ?? 0;
    if (depth > 12) break;
    for (const route of tasksByChild.get(flower) ?? []) {
      for (const parent of route.self ? [route.a] : [route.a, route.b]) {
        if (!depthByFlower.has(parent)) {
          depthByFlower.set(parent, depth + 1);
          queue.push(parent);
        }
      }
    }
  }
  return { depthByFlower };
}

function priorityBase(g: Garden, t: Task, deps: DepGraph, depthByFlower?: Map<string, number>): number {
  const owned = g.album.includes(t.child);
  const q = quality(t.child);
  const reachGold = deps.reachGold.has(t.child);
  const goldPath = isGoldPath(deps, t.child, g.album);
  switch (g.mode) {
    case 'balanced': {
      const goal = t.goal ?? t.current;
      if (!owned) {
        if (q === 'gold') return 1_000_000;
        if (q === 'purple') return 900_000;
        if (q === 'blue') return 800_000;
        return 700_000;
      }
      const depth = depthByFlower?.get(t.child);
      if (goal > t.current && depth !== undefined) {
        const base = Math.max(430_000, 680_000 - depth * 50_000);
        return base + (goldPath ? 30_000 : 0);
      }
      if (goal > t.current) return 400_000;
      return 20_000;
    }
    case 'target':
    case 'multi':
      return 1000000;
    case 'gold':
      if (q === 'gold') return owned ? 200000 : 1000000;
      if (reachGold || goldPath) return 900000;
      if (q === 'purple') return owned ? 120000 : 300000;
      return owned ? 60000 : 180000;
    case 'purple':
      if (q === 'purple') return owned ? 200000 : 1000000;
      if (q === 'gold') return 800000;
      if (reachGold || goldPath) return 500000;
      if (q === 'blue') return owned ? 100000 : 300000;
      return owned ? 50000 : 160000;
    case 'rare': {
      if (owned && (q === 'gold' || q === 'purple')) return 100000;
      if (q === 'blue') return 60000;
      if (owned) return 40000;
      return 0;
    }
    case 'least':
      return t.current > 0 ? 100000 : 0;
    default: {
      // album / yield / balance：按繁育依赖分层。
      if (!owned && q === 'gold') return 1000000;
      if (!owned && q === 'purple') return 800000;
      if (goldPath) return 600000;
      if (!owned && (q === 'blue' || q === 'base')) return 400000;
      if (deps.reachGold.has(t.child)) return 500000;
      if (owned && deps.neededParents.has(t.child)) return 300000;
      return 100000;
    }
  }
}

function priorityOf(
  g: Garden,
  t: Task,
  mature: Map<string, number>,
  deps: DepGraph,
  budPending: Map<string, number>,
  depthByFlower?: Map<string, number>,
): number {
  let n = priorityBase(g, t, deps, depthByFlower);
  // 先区分可执行任务（当前成熟或仅未生效花苞），种子/花苗不计入补齐。
  if (canAfford(mature, t)) {
    n += 20000000;
  } else {
    const both = new Map<string, number>(mature);
    for (const [id, cnt] of budPending) both.set(id, (both.get(id) ?? 0) + cnt);
    if (canAfford(both, t)) n += 10000000;
  }
  n += t.current * 200;
  if (canAfford(mature, t)) n += 500;
  if (t.adultA + t.adultB > 0) n += 50;
  if ((budPending.get(t.a) ?? 0) + (budPending.get(t.b) ?? 0) > 0) n += 20;
  return n;
}

function missingParentsOf(t: Task, mature: Map<string, number>, budPending: Map<string, number>): string[] {
  const avail = (id: string): number => (mature.get(id) ?? 0) + (budPending.get(id) ?? 0);
  const out: string[] = [];
  if (t.self) {
    if (avail(t.a) < 2) out.push(t.a);
    return out;
  }
  if (avail(t.a) < 1) out.push(t.a);
  if (t.b !== t.a && avail(t.b) < 1) out.push(t.b);
  return out;
}

function taskState(
  g: Garden,
  t: Task,
  mature: Map<string, number>,
  budPending: Map<string, number>,
  missing: string[],
): string {
  if (g.album.includes(t.child)) {
    if (g.mode === 'balanced' && (t.goal ?? 0) > (t.current ?? 0)) return '前置扩繁';
    return '已完成图鉴';
  }
  if (canAfford(mature, t)) return '可立即执行';
  const both = new Map<string, number>(mature);
  for (const [id, n] of budPending) both.set(id, (both.get(id) ?? 0) + n);
  if (canAfford(both, t)) return '待花苞成熟后可执行';
  if (missing.some((id) => !isBase(id))) return '缺少前置后代';
  return '缺少基础亲本';
}

type FieldState = {
  field: Field;
  code: string;
  policy: Policy;
  capAny: number;
  used: number;
  speciesUsed: Map<string, number>;
  taskIds: Set<string>;
  existingSpecies: Set<string>;
  capCache: Map<string, number>;
};

function fieldTaskCapacity(g: Garden, s: FieldState, t: Task): number {
  if (s.field.locked) return 0;
  if (s.policy.role !== 'breed' || s.policy.template === 'storage') return 0;
  let capA = s.capCache.get(t.a);
  if (capA === undefined) {
    capA = capacityFor(g, s.field, s.policy, s.code, t.a);
    s.capCache.set(t.a, capA);
  }
  if (capA <= 0) return 0;
  if (t.a === t.b) return capA;
  let capB = s.capCache.get(t.b);
  if (capB === undefined) {
    capB = capacityFor(g, s.field, s.policy, s.code, t.b);
    s.capCache.set(t.b, capB);
  }
  return Math.min(capA, capB);
}

function stateCanTake(g: Garden, s: FieldState, t: Task): boolean {
  if (s.field.locked) return false;
  if (s.used >= s.capAny) return false;
  const cap = fieldTaskCapacity(g, s, t);
  if (cap <= 0) return false;
  const usedSpecies = s.speciesUsed.get(t.species) ?? 0;
  if (usedSpecies >= cap) return false;
  if (s.policy.maxTasks !== null && !s.taskIds.has(t.id) && s.taskIds.size >= s.policy.maxTasks) return false;
  return true;
}

/** 生成繁育任务：过滤不可用配方，按依赖与图鉴优先级降序，并做保守组数分配。 */
export function buildTasks(g: Garden, groups: Group[] = []): Task[] {
  const mature = matureCounts(g);
  const pending = pendingCounts(g);
  const budPending = budPendingCounts(g);
  const targets = targetIds(g);
  const scoped = g.mode === 'target' || g.mode === 'multi';
  const usableList = usableRecipes(g);
  const deps = buildDeps(usableList, g.album);

  const tasks: Task[] = [];
  const seen = new Set<string>();
  for (const r of usableList) {
    const species = speciesOf(r.child);
    if (scoped && !targets.some((x) => x === r.child || x === species)) continue;
    const key = recipeKey(r.a, r.b, r.child);
    if (seen.has(key)) continue;
    seen.add(key);
    const self = r.a === r.b;
    const adultA = mature.get(r.a) ?? 0;
    const adultB = mature.get(r.b) ?? 0;
    tasks.push({
      id: key,
      recipeId: key,
      species,
      child: r.child,
      a: r.a,
      b: r.b,
      self,
      adultA,
      adultB,
      pendingA: pending.get(r.a) ?? 0,
      pendingB: pending.get(r.b) ?? 0,
      invest: 0,
      spaces: 0,
      unlocked: g.album.includes(r.child),
      priority: 0,
      fields: [],
      current: 0,
      goldPath: isGoldPath(deps, r.child, g.album),
      state: '',
      missingParents: [],
    });
  }

  // 一次遍历布局建立每块田已有品类索引（避免在 assignOne 中重复 O(|layout|) 扫描）。
  const stateById = new Map<string, FieldState>();
  const states: FieldState[] = g.fields.map((field) => {
    const policy = policyFor(g, field);
    const code = fieldCode(g, field);
    const st: FieldState = {
      field,
      code,
      policy,
      capAny: capacityFor(g, field, policy, code, null),
      used: 0,
      speciesUsed: new Map<string, number>(),
      taskIds: new Set<string>(),
      existingSpecies: new Set<string>(),
      capCache: new Map<string, number>(),
    };
    stateById.set(field.id, st);
    return st;
  });
  const fieldAtCoord = new Map<string, FieldState>();
  for (const st of states) {
    const f = st.field;
    if (f.w <= 0 || f.h <= 0) continue;
    for (let y = f.y; y < f.y + f.h; y += 1) {
      for (let x = f.x; x < f.x + f.w; x += 1) {
        const k = `${x},${y}`;
        if (!fieldAtCoord.has(k)) fieldAtCoord.set(k, st);
      }
    }
  }
  for (const [k, pl] of Object.entries(g.layout)) {
    const st = fieldAtCoord.get(k);
    if (!st) continue;
    const sp = speciesOf(pl.id);
    if (sp) st.existingSpecies.add(sp);
  }
  const byKey = new Map(tasks.map((t) => [t.id, t] as const));
  const remaining = new Map(mature);
  const usedCoords = new Set<string>();
  const taskFieldOrder = new Map<string, string[]>();
  const pushField = (taskId: string, fieldId: string): void => {
    const list = taskFieldOrder.get(taskId);
    if (!list) taskFieldOrder.set(taskId, [fieldId]);
    else if (!list.includes(fieldId)) list.push(fieldId);
  };

  // 现有有效组合优先计入 current：按真实布局物理位置与配方校验，不要求模板已执行。
  for (const grp of groups) {
    const pa = g.layout[grp.a];
    const pb = g.layout[grp.b];
    if (!pa || !pb) continue;
    if (!currentParentStage(g.rules, pa.stage) || !currentParentStage(g.rules, pb.stage)) continue;
    if (grp.a === grp.b || usedCoords.has(grp.a) || usedCoords.has(grp.b)) continue;
    const task = byKey.get(recipeKey(pa.id, pb.id, grp.child));
    if (!task) continue;
    const p1 = parsePoint(grp.a);
    const p2 = parsePoint(grp.b);
    const sp = parsePoint(grp.space);
    if (!p1 || !p2 || !sp) continue;
    if (!neighbors(g, grp.a, grp.b)) continue;
    const st = fieldAtCoord.get(grp.space);
    if (!st) continue;
    if (st.policy.role !== 'breed' || st.policy.template === 'storage') continue;
    if (!spaceCellAllows(g, st.field, st.policy, st.code, sp.x, sp.y)) continue;
    if (g.layout[grp.space] !== undefined) continue;
    if (!canAfford(remaining, task)) continue;
    consume(remaining, task);
    usedCoords.add(grp.a);
    usedCoords.add(grp.b);
    task.current += 1;
    task.spaces += 1;
    st.used += 1;
    st.speciesUsed.set(task.species, (st.speciesUsed.get(task.species) ?? 0) + 1);
    st.taskIds.add(task.id);
    pushField(task.id, st.field.id);
  }
  void stateById;

  let balancedDepth: Map<string, number> | undefined;
  if (g.mode === 'balanced') {
    balancedDepth = applyBalancedGoals(g, tasks, mature, deps, groups).depthByFlower;
  }
  for (const t of tasks) {
    const missing = missingParentsOf(t, mature, budPending);
    t.missingParents = missing;
    t.state = taskState(g, t, mature, budPending, missing);
    t.priority = priorityOf(g, t, mature, deps, budPending, balancedDepth);
  }
  tasks.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  const limitRaw = g.rules.limit;
  const limit =
    limitRaw === null || limitRaw === undefined
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(Number(limitRaw))
        ? Math.max(0, Math.floor(Number(limitRaw)))
        : Number.POSITIVE_INFINITY;
  let plannedTotal = tasks.reduce((sum, t) => sum + t.current, 0);

  const assignOne = (t: Task): boolean => {
    if (plannedTotal >= limit) return false;
    if (g.mode === 'balanced') {
      const goal = t.goal ?? t.current;
      if (t.spaces >= goal) return false;
    }
    if (!canAfford(remaining, t)) return false;
    let best: FieldState | null = null;
    let bestScore = -Infinity;
    for (const s of states) {
      if (!stateCanTake(g, s, t)) continue;
      const score = affinityFast(g, s.field, s.policy, s.code, s.existingSpecies, t, s.capCache);
      if (Number.isFinite(score) && score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    if (!best) return false;
    consume(remaining, t);
    best.used += 1;
    best.speciesUsed.set(t.species, (best.speciesUsed.get(t.species) ?? 0) + 1);
    best.taskIds.add(t.id);
    t.spaces += 1;
    plannedTotal += 1;
    pushField(t.id, best.field.id);
    return true;
  };

  // 先给每个尚无组的可行任务至少 1 组。
  for (const t of tasks) {
    if (t.current === 0 && canAfford(remaining, t)) assignOne(t);
  }
  // 余量按优先级分配，库存与田容量不重复占用。
  for (const t of tasks) {
    while (assignOne(t)) {
      // 容量与库存由 assignOne 保守约束。
    }
  }

  for (const t of tasks) {
    t.fields = [...(taskFieldOrder.get(t.id) ?? [])];
    t.invest = t.spaces * 2;
  }
  return tasks;
}
