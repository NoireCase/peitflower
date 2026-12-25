import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import type { Field, Garden, Policy, Stage } from '../src/model';
import { buildTasks, fieldCode, goalGroupsOf, policyFor } from '../src/tasks';
import { planGarden } from '../src/placement';
import { applyPlan } from '../src/engine';
import { currentGroups } from '../src/inspection';
import { changed, confirmPlan, gardenKey, parseSave, record } from '../src/store';
import { plantCellAllowsWithOverflow, parentCellAllows } from '../src/zones';

function field(id: string, name: string, x: number, y: number, w: number, h: number): Field {
  return { id, name, x, y, w, h, locked: false };
}

function policy(preferred: string[], allowed: string[] = preferred): Policy {
  return {
    preferred,
    allowed,
    mix: true,
    role: 'breed',
    maxTasks: null,
    template: 'rows',
    purposeLocked: false,
    gap: 0,
  };
}

function emptyGarden(): Garden {
  const g = fresh().garden;
  g.formation = 'rows';
  g.fields = [];
  g.tiles = {};
  g.locks = [];
  g.layout = {};
  g.stock = {};
  g.album = [];
  g.mode = 'balanced';
  g.goalGroups = 5;
  g.target = '炽橙向日葵';
  g.budget = 5;
  g.rules = {
    ...g.rules,
    diagonal: true,
    distance: 1,
    eligible: ['plant'],
    limit: null,
    isolate: false,
    community: true,
  };
  return g;
}

function typicalFields(): Field[] {
  const left = Array.from({ length: 8 }, (_, i) =>
    field(`f${i + 1}`, `左${i + 1}`, 1, 1 + i * 5, 17, 4),
  );
  const right: Array<[number, number, number]> = [
    [1, 23, 11],
    [14, 23, 19],
    [35, 23, 5],
  ];
  return [
    ...left,
    ...right.map(([y, w, h], i) => field(`f${9 + i}`, `右${i + 1}`, 21, y, w, h)),
  ];
}

function typicalGarden(): Garden {
  const g = emptyGarden();
  g.fields = typicalFields();
  for (const key of ['18,1', '19,1', '20,1']) g.tiles[key] = 'road';
  return g;
}

function putStock(g: Garden, id: string, stage: Stage, qty: number): void {
  if (qty <= 0) return;
  const row = g.stock[id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
  row[stage] += qty;
  g.stock[id] = row;
}

function putPlant(g: Garden, key: string, id: string, stage: Stage = 'plant'): void {
  g.layout[key] = { id, stage };
}

function localRow(fields: Field[], key: string): number {
  const [x, y] = key.split(',').map(Number) as [number, number];
  const owner = fields.find((f) => x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h);
  return owner ? y - owner.y + 1 : NaN;
}

function lilyGarden(goalGroups: number, zixiaStock: number): Garden {
  const g = typicalGarden();
  g.fields[0] = { ...g.fields[0]!, policy: policy(['百合']) };
  g.goalGroups = goalGroups;
  g.album = ['白百合', '黄百合', '灿黄百合', '青百合'];
  putStock(g, '青百合', 'plant', 22);
  putStock(g, '紫霞百合', 'plant', zixiaStock);
  return g;
}

describe('均衡繁育算法', () => {
  it('默认模式为均衡繁育，目标组数默认 5 且可配置 1–30', () => {
    const s = fresh();
    expect(s.garden.mode).toBe('balanced');
    expect(s.garden.goalGroups).toBe(5);
    expect(goalGroupsOf(s.garden)).toBe(5);
    expect(goalGroupsOf({ ...s.garden, goalGroups: 3 })).toBe(3);
    expect(goalGroupsOf({ ...s.garden, goalGroups: 8 })).toBe(8);
    expect(goalGroupsOf({ ...s.garden, goalGroups: 0 })).toBe(1);
    expect(goalGroupsOf({ ...s.garden, goalGroups: 99 })).toBe(30);

    const legacy = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
    (legacy['garden'] as Record<string, unknown>)['mode'] = 'album';
    delete (legacy['garden'] as Record<string, unknown>)['goalGroups'];
    const parsed = parseSave(JSON.stringify(legacy));
    expect(parsed.garden.mode).toBe('balanced');
    expect(parsed.garden.goalGroups).toBeUndefined();
    expect(goalGroupsOf(parsed.garden)).toBe(5);
  });

  it('22 青百合 + 3 紫霞百合同时安排紫霞与黑绒繁育，并按目标组数反推前置规模', () => {
    for (const goal of [3, 5, 8]) {
      const g = lilyGarden(goal, 3);
      const before = JSON.stringify(g);
      const tasks = buildTasks(g);
      const black = tasks.find((t) => t.child === '黑绒百合');
      const purple = tasks.find((t) => t.child === '紫霞百合');
      expect(black).toBeDefined();
      expect(purple).toBeDefined();
      expect(black?.goal).toBe(goal);
      expect(purple?.goal).toBeGreaterThanOrEqual(goal);
      expect(purple?.goal).toBeLessThanOrEqual(goal * 2);

      const plans = planGarden(g, 'initial');
      expect(plans.length).toBeGreaterThanOrEqual(1);
      expect(plans.length).toBeLessThanOrEqual(3);
      expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
      expect(JSON.stringify(g)).toBe(before);
      for (const plan of plans) {
        expect(plan.phase).toBe('initial');
        expect(plan.groups.some((x) => x.child === '紫霞百合')).toBe(true);
        expect(plan.groups.some((x) => x.child === '黑绒百合')).toBe(true);
        expect(() => applyPlan(g, plan)).not.toThrow();
      }
    }

    const g3 = lilyGarden(3, 3);
    const g5 = lilyGarden(5, 3);
    const g8 = lilyGarden(8, 3);
    const purpleGoal = (g: Garden): number =>
      buildTasks(g).find((t) => t.child === '紫霞百合')?.goal ?? 0;
    expect(purpleGoal(g5)).toBeGreaterThan(purpleGoal(g3));
    expect(purpleGoal(g8)).toBeGreaterThanOrEqual(purpleGoal(g5));
  });

  it('紫霞百合增加时持续扩大黑绒百合规模，目标 5 组不作为最大组数上限', () => {
    const blackSpaces = (zixia: number): number => {
      const g = lilyGarden(5, zixia);
      const plan = planGarden(g, 'initial')[0]!;
      return plan.groups.filter((x) => x.child === '黑绒百合').length;
    };
    expect(blackSpaces(3)).toBe(1);
    expect(blackSpaces(6)).toBe(3);
    expect(blackSpaces(10)).toBe(5);
    expect(blackSpaces(12)).toBe(6);
  });

  it('前置库存达到储备后停止扩繁；图鉴已完成且无后续用途的花卉不再新增', () => {
    const need = lilyGarden(5, 3);
    need.album = [...need.album, '紫霞百合'];
    expect(buildTasks(need).find((t) => t.child === '紫霞百合')?.state).toBe('前置扩繁');

    const g = lilyGarden(5, 10);
    g.album = [...g.album, '紫霞百合'];
    const tasks = buildTasks(g);
    const purple = tasks.find((t) => t.child === '紫霞百合');
    expect(purple?.goal).toBe(0);
    expect(purple?.spaces).toBe(0);
    const plan = planGarden(g, 'initial')[0]!;
    // 图鉴完成不再停止继续种植：剩余青百合仍按自交配方安排，紫霞百合与黑绒百合均继续扩繁。
    expect(plan.groups.filter((x) => x.child === '黑绒百合').length).toBe(5);
    expect(plan.groups.filter((x) => x.child === '紫霞百合').length).toBe(11);
    expect(Object.keys(plan.layout).length).toBe(32);

    const done = typicalGarden();
    done.album = ['白百合', '黄百合', '灿黄百合', '青百合', '紫霞百合', '黑绒百合'];
    putStock(done, '青百合', 'plant', 22);
    putStock(done, '紫霞百合', 'plant', 3);
    const donePlan = planGarden(done, 'initial')[0]!;
    expect(donePlan.groups.some((x) => x.child === '紫霞百合')).toBe(true);
    expect(donePlan.groups.some((x) => x.child === '黑绒百合')).toBe(true);
    expect(Object.keys(donePlan.layout).length).toBe(25);
  });

  it('已解锁中间亲本储备足够时仍继续安排剩余库存的有效配方', () => {
    const g = lilyGarden(5, 10);
    g.album = ['白百合', '黄百合', '灿黄百合', '青百合', '紫霞百合'];
    const tasks = buildTasks(g);
    const purple = tasks.find((t) => t.child === '紫霞百合');
    const black = tasks.find((t) => t.child === '黑绒百合');
    expect(black?.goal).toBe(5);
    expect(purple?.goal).toBe(0);
    const plan = planGarden(g, 'initial')[0]!;
    expect(plan.groups.filter((x) => x.child === '紫霞百合').length).toBe(11);
    expect(plan.groups.filter((x) => x.child === '黑绒百合').length).toBe(5);
    expect(Object.keys(plan.layout).length).toBe(32);
  });

  it('initial 完整布局全部符合局部奇数行与区域规则，并可直接执行', () => {
    const g = typicalGarden();
    g.album = ['白百合', '黄百合', '灿黄百合', '青百合'];
    putStock(g, '青百合', 'plant', 22);
    putStock(g, '紫霞百合', 'plant', 3);
    // 原布局混有偶数行与错误分区花株，重新规划后完整布局必须全部合规。
    putPlant(g, '2,2', '青百合', 'bud');
    putPlant(g, '1,1', '红向日葵');
    const plans = planGarden(g, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    for (const p of plans) {
      for (const [k, pl] of Object.entries(p.layout)) {
        const [x, y] = k.split(',').map(Number) as [number, number];
        const f = g.fields.find((ff) => x >= ff.x && x < ff.x + ff.w && y >= ff.y && y < ff.y + ff.h);
        expect(f).toBeDefined();
        if (!f || f.locked || g.locks.includes(k)) continue;
        expect((y - f.y) % 2).toBe(0);
        expect(plantCellAllowsWithOverflow(g, f, policyFor(g, f), fieldCode(g, f), x, y, pl.id, true)).toBe(true);
      }
      expect(() => applyPlan(g, p)).not.toThrow();
    }
  });

  it('initial 尽可能安排全部可种植库存，不再按目标组数回收剩余亲本', () => {
    const g = lilyGarden(5, 3);
    g.stock = {};
    for (let i = 0; i < 17; i += 1) putPlant(g, `${i + 1},1`, '青百合');
    for (let i = 0; i < 5; i += 1) putPlant(g, `${i + 1},3`, '青百合');
    for (let i = 0; i < 3; i += 1) putPlant(g, `${i + 6},3`, '紫霞百合');
    const branchBefore = JSON.stringify(g);
    const plans = planGarden(g, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    const plan = plans[0]!;
    expect(JSON.stringify(g)).toBe(branchBefore);
    // 全部 25 株下地：22 青百合排成 11 组自交，3 紫霞排 1 组黑绒 + 1 单株。
    expect(Object.keys(plan.layout).length).toBe(25);
    expect(plan.groups.filter((x) => x.child === '紫霞百合').length).toBe(11);
    expect(plan.groups.filter((x) => x.child === '黑绒百合').length).toBe(1);
    expect(plan.steps.some((st) => st.kind === 'add' || st.kind === 'remove')).toBe(false);
    const applied = applyPlan(g, plan);
    expect(Object.keys(applied.layout).length).toBe(25);
    const stockSum = Object.values(applied.stock).reduce(
      (n, row) => n + row.seed + row.seedling + row.bud + row.plant,
      0,
    );
    expect(stockSum).toBe(0);
  });

  it('每日建议可保留历史位置上的既有有效组并成功确认', () => {
    const g = typicalGarden();
    g.album = ['白百合', '黄百合', '灿黄百合', '青百合', '紫霞百合'];
    putPlant(g, '1,2', '青百合');
    putPlant(g, '2,2', '青百合');
    putStock(g, '青百合', 'plant', 10);
    g.budget = 0;
    const f1 = g.fields[0]!;
    expect(parentCellAllows(g, f1, policyFor(g, f1), fieldCode(g, f1), 1, 2, '青百合')).toBe(false);
    expect(currentGroups(g).some((x) => x.child === '紫霞百合')).toBe(true);

    const plans = planGarden(g, 'daily');
    expect(plans.length).toBeGreaterThan(0);
    const plan = plans[0]!;
    expect(plan.groups.some((x) => (x.a === '1,2' && x.b === '2,2') || (x.a === '2,2' && x.b === '1,2'))).toBe(true);

    const save = fresh();
    save.garden = g;
    save.plans = plans;
    save.selected = 0;
    save.checked = plan.steps.map((_, i) => i);
    save.planKey = gardenKey(g);
    expect(() => confirmPlan(save)).not.toThrow();
    const confirmed = confirmPlan(save);
    expect(confirmed.garden.layout['1,2']).toEqual({ id: '青百合', stage: 'plant' });
    expect(confirmed.garden.layout['2,2']).toEqual({ id: '青百合', stage: 'plant' });
    expect(confirmed.plans).toEqual([]);
  });

  it('每日建议保留现有成熟组，只在预算内局部调整，且新增/移动落点保持奇数行', () => {
    const g = typicalGarden();
    g.fields[0] = { ...g.fields[0]!, policy: policy(['百合']) };
    g.album = ['白百合', '黄百合', '灿黄百合', '青百合', '紫霞百合'];
    putPlant(g, '1,1', '青百合');
    putPlant(g, '2,1', '青百合');
    putPlant(g, '5,1', '紫霞百合');
    putPlant(g, '6,1', '紫霞百合');
    putStock(g, '青百合', 'plant', 2);
    putStock(g, '紫霞百合', 'plant', 2);
    g.budget = 2;
    const beforeGroups = currentGroups(g);
    expect(beforeGroups.length).toBeGreaterThanOrEqual(2);
    expect(beforeGroups.some((x) => x.child === '紫霞百合')).toBe(true);
    expect(beforeGroups.some((x) => x.child === '黑绒百合')).toBe(true);
    const before = JSON.stringify(g);

    const plans = planGarden(g, 'daily');
    expect(plans.length).toBeGreaterThan(0);
    expect(JSON.stringify(g)).toBe(before);
    const recommended = plans[0]!;
    expect(recommended.phase).toBe('daily');
    const moves = recommended.steps.filter((step) => step.kind === 'move' || step.kind === 'remove').length;
    expect(moves).toBeLessThanOrEqual(g.budget ?? Infinity);
    expect(recommended.steps.length).toBeLessThanOrEqual(8);
    expect(recommended.groups.some((x) => x.child === '紫霞百合')).toBe(true);
    expect(recommended.groups.some((x) => x.child === '黑绒百合')).toBe(true);
    for (const step of recommended.steps) {
      const target = step.kind === 'move' ? step.to : step.kind === 'add' ? step.to : null;
      if (!target) continue;
      const row = localRow(g.fields, target);
      if (!Number.isNaN(row)) expect(row % 2).toBe(1);
    }
    const applied = applyPlan(g, recommended);
    expect(applied.layout).toEqual(recommended.layout);
    expect(JSON.stringify(g)).toBe(before);
  });
});

describe('推荐方案缓存与确认保护', () => {
  function saveForPlan(): { save: ReturnType<typeof fresh>; garden: Garden } {
    const g = lilyGarden(5, 3);
    g.tiles = {};
    const plans = planGarden(g, 'initial');
    expect(plans.length).toBeGreaterThan(0);
    const save = fresh();
    save.garden = g;
    save.plans = plans;
    save.selected = 0;
    save.checked = plans[0]!.steps.map((_, i) => i);
    save.planKey = gardenKey(g);
    return { save, garden: g };
  }

  it('planKey 随存档往返保留；花园变化后确认旧推荐会提示过期', () => {
    const { save, garden } = saveForPlan();
    const roundTrip = parseSave(JSON.stringify(save));
    expect(roundTrip.planKey).toBe(gardenKey(garden));

    const nextGarden = JSON.parse(JSON.stringify(garden)) as Garden;
    putStock(nextGarden, '青百合', 'plant', 1);
    const stale = { ...save, garden: nextGarden };
    expect(() => confirmPlan(stale)).toThrow(/推荐已过期/);
    expect(stale.plans.length).toBe(plansLength(save));

    const before = JSON.stringify(save);
    const confirmed = confirmPlan(save);
    expect(JSON.stringify(save)).toBe(before);
    expect(confirmed.plans).toEqual([]);
    expect(confirmed.checked).toEqual([]);
    expect(confirmed.planKey).toBeUndefined();
    expect(confirmed.garden.layout).toEqual(save.plans[0]!.layout);
  });

  it('changed 与 record 会清空待确认方案和 planKey', () => {
    const { save, garden } = saveForPlan();
    const changedSave = changed(save, { ...garden, budget: 3 });
    expect(changedSave.plans).toEqual([]);
    expect(changedSave.planKey).toBeUndefined();
    const recorded = record(save, [{ id: '青百合', stage: 'plant', qty: 1 }], 'evt-1', '新增');
    expect(recorded.plans).toEqual([]);
    expect(recorded.planKey).toBeUndefined();
  });
});

function plansLength(save: { plans: unknown[] }): number {
  return save.plans.length;
}
