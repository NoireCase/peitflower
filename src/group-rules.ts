import { currentParentStage } from './breeding';
import type { Field, Garden, Group, Layout, Phase, Plant, Policy } from './model';
import { fieldCode, neighbors, policyFor, speciesOf } from './tasks';
import {
  allowsPartitionedMix,
  effectiveFormation,
  hasExplicitSpeciesScope,
  hasHardPolicy,
  plantCellAllowsWithOverflow,
  policyAllowsItem,
  requiresStrictRows,
  spaceCellAllows,
  validateFieldPartitionedMix,
} from './zones';

/** 一个组单元格所属的田、有效策略与田代号。跨田组按每个格各自归属取策略。 */
export type GroupCellContext = {
  field: Field;
  policy: Policy;
  code: string;
};

export type GroupFieldContexts = {
  a: GroupCellContext;
  b: GroupCellContext;
  space: GroupCellContext;
  /** a/b/space 涉及的不重复田块（按首次出现顺序）。 */
  distinct: GroupCellContext[];
};

export type GroupHardFailure = {
  kind: string;
  message: string;
  pos: string;
  fieldId: string;
};

export type GroupContextResolution =
  | { ok: true; cells: GroupFieldContexts }
  | { ok: false; failure: GroupHardFailure };

export type GroupHardOptions = {
  layout: Layout;
  /** 允许初始多花系布局的默认分区放宽（传给亲本格校验）。 */
  allowDefaultPartition?: boolean;
  /** 既有且未被方案触碰的亲本格，跳过模板/区域品类校验。 */
  legacyA?: boolean;
  legacyB?: boolean;
  /** 强制两亲本同行左右相邻（严格隔行/横排模板）。 */
  requireHorizontal?: boolean;
  /** 生花位允许跳过典型田固有隔离列（传 spaceCellAllows 的 skipTypicalBlank）。 */
  skipSpaceBlank?: boolean;
  /** 检查用：亲本或生花位所在田整块锁定也判为失败（inspectGarden 的口径）。 */
  forbidLockedField?: boolean;
  /** 是否检查 isolate 规则，默认 true。 */
  checkIsolation?: boolean;
};

export type GroupHardResult =
  | { ok: true; cells: GroupFieldContexts }
  | { ok: false; failure: GroupHardFailure };

function parsePoint(key: string): { x: number; y: number } | null {
  if (typeof key !== 'string') return null;
  const match = /^(-?\d+),(-?\d+)$/.exec(key);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
  return { x, y };
}

function fieldAtPoint(g: Garden, x: number, y: number): Field | undefined {
  return (g.fields ?? []).find((field) => x >= field.x && x < field.x + field.w && y >= field.y && y < field.y + field.h);
}

function cellContext(g: Garden, field: Field): GroupCellContext {
  return { field, policy: policyFor(g, field), code: fieldCode(g, field) };
}

/** 繁育田：角色 breed 且模板不是 storage。 */
export function isBreedingField(policy: Policy): boolean {
  return policy.role === 'breed' && policy.template !== 'storage';
}

/** 跳过典型隔离列仅在默认动态分区且生花位所在田无显式硬限制时生效。 */
export function skipSpaceBlankFor(allowDefaultPartition: boolean, spaceCell: GroupCellContext): boolean {
  return (
    allowDefaultPartition &&
    !hasExplicitSpeciesScope(spaceCell.field, spaceCell.policy) &&
    !hasHardPolicy(spaceCell.policy)
  );
}

/** 既有且未被方案触碰的亲本格（仅非 initial 阶段豁免模板/区域品类）。 */
export function isKeptParent(
  g: Garden,
  layout: Layout,
  phase: Phase | undefined,
  touched: ReadonlySet<string>,
  key: string,
): boolean {
  if (phase === 'initial' || touched.has(key)) return false;
  const old = g.layout[key];
  const cur = layout[key];
  return old !== undefined && cur !== undefined && old.id === cur.id && old.stage === cur.stage;
}

/** 既有且三格均未被方案触碰的保留组。 */
export function isKeptGroup(
  g: Garden,
  layout: Layout,
  phase: Phase | undefined,
  touched: ReadonlySet<string>,
  group: Group,
): boolean {
  return (
    isKeptParent(g, layout, phase, touched, group.a) &&
    isKeptParent(g, layout, phase, touched, group.b) &&
    !touched.has(group.space)
  );
}

function firstCoordInField(group: Group, cells: GroupFieldContexts, fieldId: string): string {
  if (cells.a.field.id === fieldId) return group.a;
  if (cells.b.field.id === fieldId) return group.b;
  return group.space;
}

/**
 * 校验组涉及的每块花田（含跨田生花位所在田）的品类硬限制、混种禁令与 maxTasks 上限。
 * 配方合法性、坐标独占、全局 limit 由调用方继续检查。
 */
export function checkGroupFieldPolicies(
  g: Garden,
  layout: Layout,
  cells: GroupFieldContexts,
  group: Group,
  taskSpecies: string,
  recipeId: string,
  fieldSpecies: ReadonlyMap<string, ReadonlySet<string>>,
  fieldRecipes: ReadonlyMap<string, ReadonlySet<string>>,
  options?: {
    keptGroup?: boolean;
    legacyCell?: (key: string, plant: Plant) => boolean;
  },
): GroupHardFailure | null {
  const keptGroup = Boolean(options?.keptGroup);
  const legacyCell = options?.legacyCell;
  if (keptGroup) return null;

  for (const cell of cells.distinct) {
    const f = cell.field;
    const p = cell.policy;
    if (f.id === cells.space.field.id && hasHardPolicy(p) && !policyAllowsItem(p, taskSpecies)) {
      return {
        kind: '区域用途冲突',
        message: `花田 ${f.name} 不允许该品类繁育`,
        pos: group.space,
        fieldId: f.id,
      };
    }
    if (!p.mix) {
      if (allowsPartitionedMix(f, p)) {
        const partCheck = validateFieldPartitionedMix(f, layout, [group]);
        if (!partCheck.ok) {
          return {
            kind: '区域用途冲突',
            message: partCheck.message,
            pos: partCheck.badCoord || firstCoordInField(group, cells, f.id),
            fieldId: f.id,
          };
        }
      } else {
        const seen = fieldSpecies.get(f.id);
        if (seen) {
          for (const sp of seen) {
            if (sp !== taskSpecies) {
              return {
                kind: '区域用途冲突',
                message: `花田 ${f.name} 未允许混种`,
                pos: firstCoordInField(group, cells, f.id),
                fieldId: f.id,
              };
            }
          }
        }
        for (const [k, plant] of Object.entries(layout)) {
          if (!plant || k === group.a || k === group.b) continue;
          const pt = parsePoint(k);
          if (!pt || pt.x < f.x || pt.x >= f.x + f.w || pt.y < f.y || pt.y >= f.y + f.h) continue;
          if (legacyCell && legacyCell(k, plant)) continue;
          const sp = speciesOf(plant.id);
          if (sp && sp !== taskSpecies) {
            return {
              kind: '区域用途冲突',
              message: `花田 ${f.name} 未允许混种`,
              pos: k,
              fieldId: f.id,
            };
          }
        }
      }
    }
    if (p.maxTasks !== null && p.maxTasks !== undefined) {
      const rawMax = Number(p.maxTasks);
      const max = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : Number.POSITIVE_INFINITY;
      const used = fieldRecipes.get(f.id);
      const known = used ? used.has(recipeId) : false;
      if (!known && (used ? used.size : 0) >= max) {
        return {
          kind: '容量',
          message: `花田 ${f.name} 超过花田配方数上限（${max}）`,
          pos: firstCoordInField(group, cells, f.id),
          fieldId: f.id,
        };
      }
    }
  }
  return null;
}

/** 在组通过全部校验后登记涉及各田的品类与配方集合。 */
export function recordGroupFieldPolicies(
  cells: GroupFieldContexts,
  taskSpecies: string,
  recipeId: string,
  fieldSpecies: Map<string, Set<string>>,
  fieldRecipes: Map<string, Set<string>>,
): void {
  for (const cell of cells.distinct) {
    const fid = cell.field.id;
    let spSet = fieldSpecies.get(fid);
    if (!spSet) {
      spSet = new Set<string>();
      fieldSpecies.set(fid, spSet);
    }
    if (taskSpecies) spSet.add(taskSpecies);

    let rSet = fieldRecipes.get(fid);
    if (!rSet) {
      rSet = new Set<string>();
      fieldRecipes.set(fid, rSet);
    }
    rSet.add(recipeId);
  }
}

/** 同子代的两条产出路线（自交/杂交）只要任一亲本所在田要求严格隔行，就要求同行左右相邻。 */
export function groupRequiresStrictRows(g: Garden, cells: GroupFieldContexts): boolean {
  return requiresStrictRows(g, cells.a.field, cells.a.policy) || requiresStrictRows(g, cells.b.field, cells.b.policy);
}

/**
 * 解析组三格的坐标与各自所属田/策略。跨田组按全局坐标统计，三格允许位于不同但相邻的田块。
 */
export function resolveGroupContexts(g: Garden, group: Group): GroupContextResolution {
  const fail = (message: string, pos: string, fieldId = ''): GroupContextResolution => ({
    ok: false,
    failure: { kind: '计划组无效', message, pos, fieldId },
  });
  const pa = parsePoint(group.a);
  const pb = parsePoint(group.b);
  const sp = parsePoint(group.space);
  if (!pa) return fail('计划组坐标格式非法', '', '');
  if (!pb) return fail('计划组坐标格式非法', '', '');
  if (!sp) return fail('计划组坐标格式非法', '', '');
  const fa = fieldAtPoint(g, pa.x, pa.y);
  if (!fa) return fail(`坐标 ${group.a} 不在花田内`, group.a);
  const fb = fieldAtPoint(g, pb.x, pb.y);
  if (!fb) return fail(`坐标 ${group.b} 不在花田内`, group.b);
  const fs = fieldAtPoint(g, sp.x, sp.y);
  if (!fs) return fail(`坐标 ${group.space} 不在花田内`, group.space);
  const a = cellContext(g, fa);
  const b = cellContext(g, fb);
  const space = cellContext(g, fs);
  const distinct: GroupCellContext[] = [];
  for (const ctx of [a, b, space]) {
    if (!distinct.some((item) => item.field.id === ctx.field.id)) distinct.push(ctx);
  }
  return { ok: true, cells: { a, b, space, distinct } };
}

function isPlantCellAllowed(
  g: Garden,
  ctx: GroupCellContext,
  x: number,
  y: number,
  id: string,
  allowDefaultPartition: boolean,
): boolean {
  const formation = effectiveFormation(g, ctx.field, ctx.policy);
  return plantCellAllowsWithOverflow(
    g,
    ctx.field,
    ctx.policy,
    ctx.code,
    x,
    y,
    id,
    allowDefaultPartition,
    formation,
  );
}

/** 隔离规则下两亲本附近是否只有彼此，没有其他花株。 */
export function groupIsIsolated(g: Garden, layout: Layout, aKey: string, bKey: string): boolean {
  if (!g.rules.isolate) return true;
  const raw = Number.isFinite(g.rules.distance) ? Math.floor(g.rules.distance) : 1;
  const d = Math.max(1, Math.min(8, raw));
  for (const self of [aKey, bKey]) {
    const p = parsePoint(self);
    if (!p) return false;
    for (let dy = -d; dy <= d; dy += 1) {
      for (let dx = -d; dx <= d; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const nk = `${p.x + dx},${p.y + dy}`;
        if (nk === aKey || nk === bKey) continue;
        if (layout[nk] && neighbors(g, self, nk)) return false;
      }
    }
  }
  return true;
}

/**
 * 方案组硬约束的唯一共享校验：坐标/花田归属、各格各自的繁育田策略、亲本与阶段、
 * 亲本格模板、无向八邻域相邻（可选严格隔行同行左右）、生花空位、spawn、隔离。
 * 配方/任务与 maxTasks、混种等状态性检查由调用方基于返回的 cells 继续完成。
 */
export function checkGroupHard(g: Garden, group: Group, options: GroupHardOptions): GroupHardResult {
  const resolved = resolveGroupContexts(g, group);
  if (!resolved.ok) return resolved;
  const cells = resolved.cells;
  const { a, b, space } = cells;
  const pa = parsePoint(group.a) as { x: number; y: number };
  const pb = parsePoint(group.b) as { x: number; y: number };
  const sp = parsePoint(group.space) as { x: number; y: number };
  const fail = (kind: string, message: string, pos: string, fieldId: string): GroupHardResult => ({
    ok: false,
    failure: { kind, message, pos, fieldId },
  });

  const roles: Array<{ ctx: GroupCellContext; coord: string }> = [
    { ctx: a, coord: group.a },
    { ctx: b, coord: group.b },
    { ctx: space, coord: group.space },
  ];
  if (options.forbidLockedField) {
    for (const { ctx, coord } of roles) {
      if (ctx.field.locked) return fail('锁定', `花田 ${ctx.field.name} 已锁定`, coord, ctx.field.id);
    }
  }
  for (const { ctx, coord } of roles) {
    if (!isBreedingField(ctx.policy)) {
      return fail('区域用途冲突', `花田 ${ctx.field.name} 不是繁育区`, coord, ctx.field.id);
    }
  }
  if (group.a === group.b) {
    return fail('重复占用', '两亲本不能共用同一坐标', group.a, a.field.id);
  }
  const plantA = options.layout[group.a];
  const plantB = options.layout[group.b];
  if (!plantA) return fail('计划组无效', '亲本位置没有花株', group.a, a.field.id);
  if (!plantB) return fail('计划组无效', '亲本位置没有花株', group.b, b.field.id);
  for (const [coord, ctx] of [
    [group.a, a],
    [group.b, b],
  ] as const) {
    if (g.tiles[coord] !== undefined) {
      return fail('计划组无效', '亲本格不可用', coord, ctx.field.id);
    }
  }
  if (!currentParentStage(g.rules, plantA.stage)) {
    return fail('计划组无效', '亲本必须为当前有效的成熟花株（或已开启的花苞规则）', group.a, a.field.id);
  }
  if (!currentParentStage(g.rules, plantB.stage)) {
    return fail('计划组无效', '亲本必须为当前有效的成熟花株（或已开启的花苞规则）', group.b, b.field.id);
  }
  if (!options.legacyA && !isPlantCellAllowed(g, a, pa.x, pa.y, plantA.id, options.allowDefaultPartition ?? false)) {
    return fail('区域用途冲突', '亲本位置不符合模板或区域品类', group.a, a.field.id);
  }
  if (!options.legacyB && !isPlantCellAllowed(g, b, pb.x, pb.y, plantB.id, options.allowDefaultPartition ?? false)) {
    return fail('区域用途冲突', '亲本位置不符合模板或区域品类', group.b, b.field.id);
  }
  const horizontal = pa.y === pb.y && Math.abs(pa.x - pb.x) === 1;
  if (options.requireHorizontal && !horizontal) {
    return fail('计划组无效', '规划亲本必须同行左右相邻', group.a, a.field.id);
  }
  if (!neighbors(g, group.a, group.b)) {
    return fail('计划组无效', '亲本不相邻', group.a, a.field.id);
  }
  if (options.layout[group.space] !== undefined) {
    return fail('计划组无效', '生花位已被占用', group.space, space.field.id);
  }
  if (g.locks.includes(group.space)) {
    return fail('计划组无效', '生花位被锁定', group.space, space.field.id);
  }
  const spaceTile = g.tiles[group.space];
  if (spaceTile === 'road' || spaceTile === 'block' || spaceTile === 'off') {
    return fail('计划组无效', '生花位是道路或障碍物', group.space, space.field.id);
  }
  if (!spaceCellAllows(g, space.field, space.policy, space.code, sp.x, sp.y, options.skipSpaceBlank ?? false)) {
    return fail('模板冲突', '生花位位于隔离列/末列或不可用区域', group.space, space.field.id);
  }
  const nA = neighbors(g, group.space, group.a);
  const nB = neighbors(g, group.space, group.b);
  if (!(g.rules.spawn === 'either' ? nA || nB : nA && nB)) {
    return fail('计划组无效', '生花位不满足 spawn 规则', group.space, space.field.id);
  }
  if ((options.checkIsolation ?? true) && g.rules.isolate && !groupIsIsolated(g, options.layout, group.a, group.b)) {
    return fail('隔离冲突', '隔离规则下亲本邻近其他花株', group.a, a.field.id);
  }
  return { ok: true, cells };
}
