import { describe, expect, it } from 'vitest';
import { flowers, fresh, modes, quality, recipes } from '../src/data';
import type {
  Field,
  Garden,
  Group,
  Layout,
  Mode,
  Plan,
  Plant,
  Policy,
  Recipe,
  Save,
  Stage,
  Template,
} from '../src/model';
import {
  affinity,
  buildTasks,
  fieldCode,
  neighbors,
  policyFor,
  recipeKey,
  slot,
  speciesOf,
  type Task,
} from '../src/tasks';
import { planGarden } from '../src/placement';
import { currentGroups, inspectGarden, pendingGroups } from '../src/inspection';
import { applyPlan, optimize } from '../src/engine';
import { applyShare } from '../src/share';
import { backupInitial, confirmPlan, gardenKey, parseSave } from '../src/store';

const ROAD = ['18,1', '19,1', '20,1'] as const;
const TEMPLATES: Template[] = ['auto', 'rows', 'checker', 'dense', 'rare', 'storage'];

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function field(
  id: string,
  name: string,
  x: number,
  y: number,
  w: number,
  h: number,
  p?: Policy,
): Field {
  return { id, name, x, y, w, h, locked: false, ...(p ? { policy: p } : {}) };
}

function policy(preferred: string[], allowed: string[] = preferred, extra: Partial<Policy> = {}): Policy {
  return {
    preferred,
    allowed,
    mix: true,
    role: 'breed',
    maxTasks: null,
    template: 'dense',
    purposeLocked: false,
    gap: 0,
    ...extra,
  };
}

function emptyGarden(): Garden {
  const g = fresh().garden;
  g.fields = [];
  g.tiles = {};
  g.locks = [];
  g.layout = {};
  g.stock = {};
  g.album = [];
  g.mode = 'album';
  g.target = '炽橙向日葵';
  g.budget = 5;
  g.rules = { ...g.rules, diagonal: true, distance: 1, eligible: ['plant'], isolate: false };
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
  for (const key of ROAD) g.tiles[key] = 'road';
  return g;
}

function putStock(g: Garden, id: string, stage: Stage, qty: number): void {
  const row = g.stock[id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
  row[stage] += qty;
  g.stock[id] = row;
}

function putPlants(g: Garden, id: string, keys: string[], stage: Stage = 'plant'): void {
  for (const key of keys) g.layout[key] = { id, stage };
}

function total(g: Garden): number {
  let n = Object.keys(g.layout).length;
  for (const row of Object.values(g.stock)) {
    for (const qty of Object.values(row)) n += qty;
  }
  return n;
}

/** 597 份合成库存：87 个花色，成熟与未成熟混装，全部来自内置配方。 */
function bigGarden(): Garden {
  const g = typicalGarden();
  flowers.forEach((f, i) => {
    putStock(g, f.id, 'plant', 4 + (i % 2));
    putStock(g, f.id, 'seed', 1);
    if (i < 44) putStock(g, f.id, 'seedling', 1);
    if (i < 75) putStock(g, f.id, 'bud', 1);
  });
  return g;
}

function findRecipe(a: string, b: string, child: string): Recipe {
  const r = recipes.find(
    (x) => x.child === child && ((x.a === a && x.b === b) || (x.a === b && x.b === a)),
  );
  if (!r) throw new Error(`缺少配方 ${a} + ${b} -> ${child}`);
  return r;
}

function recipeOfChild(child: string): Recipe {
  const r = recipes.find((x) => x.child === child && x.enabled);
  if (!r) throw new Error(`缺少后代配方 ${child}`);
  return r;
}

function matches(t: Task, r: Recipe): boolean {
  return t.child === r.child && ((t.a === r.a && t.b === r.b) || (t.a === r.b && t.b === r.a));
}

function taskFor(tasks: Task[], r: Recipe): Task {
  const t = tasks.find((x) => matches(x, r));
  if (!t) throw new Error(`缺少任务 ${r.child}`);
  return t;
}

function groupMatches(layout: Layout, group: Group, r: Recipe): boolean {
  const a = layout[group.a]?.id;
  const b = layout[group.b]?.id;
  return group.child === r.child && ((a === r.a && b === r.b) || (a === r.b && b === r.a));
}

function taskMatchesGroup(layout: Layout, task: Task, group: Group): boolean {
  const a = layout[group.a]?.id;
  const b = layout[group.b]?.id;
  return task.child === group.child && ((task.a === a && task.b === b) || (task.a === b && task.b === a));
}

function inside(f: Field, x: number, y: number): boolean {
  return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
}

function coord(key: string): [number, number] {
  const parts = key.split(',');
  return [Number(parts[0]), Number(parts[1])];
}

function fieldAt(g: Garden, key: string): Field | undefined {
  const [x, y] = coord(key);
  return g.fields.find((f) => inside(f, x, y));
}

function adjustments(plan: Plan): number {
  return plan.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length;
}

function firstPlan(g: Garden, phase: 'initial' | 'daily'): Plan {
  const plan = planGarden(g, phase)[0];
  if (!plan) throw new Error('没有生成方案');
  return plan;
}

function assertGroupsValid(g: Garden, layout: Layout, groups: Group[]): void {
  const used = new Set<string>();
  for (const group of groups) {
    for (const key of [group.a, group.b, group.space]) {
      expect(key).toMatch(/^\d+,\d+$/);
      expect(fieldAt(g, key)).toBeDefined();
      expect(g.tiles[key]).not.toBe('road');
      expect(g.locks).not.toContain(key);
      expect(used.has(key)).toBe(false);
      used.add(key);
    }
    const pa = layout[group.a];
    const pb = layout[group.b];
    expect(pa).toBeDefined();
    expect(pb).toBeDefined();
    expect(pa?.stage).toBe('plant');
    expect(pb?.stage).toBe('plant');
    expect(layout[group.space]).toBeUndefined();
    expect(neighbors(g, group.a, group.b)).toBe(true);
    if (g.rules.spawn === 'both') {
      expect(neighbors(g, group.space, group.a)).toBe(true);
      expect(neighbors(g, group.space, group.b)).toBe(true);
    } else {
      expect(neighbors(g, group.space, group.a) || neighbors(g, group.space, group.b)).toBe(true);
    }
    const fa = fieldAt(g, group.a);
    const fb = fieldAt(g, group.b);
    const fs = fieldAt(g, group.space);
    expect(fa?.id).toBe(fb?.id);
    expect(fa?.id).toBe(fs?.id);
    const known = g.recipes.some(
      (r) =>
        r.enabled &&
        r.child === group.child &&
        ((r.a === pa?.id && r.b === pb?.id) || (r.a === pb?.id && r.b === pa?.id)),
    );
    expect(known).toBe(true);
  }
}

function assertPlanCellsValid(g: Garden, plan: Plan): void {
  for (const key of Object.keys(plan.layout)) {
    const f = fieldAt(g, key);
    expect(f).toBeDefined();
    if (!f) continue;
    expect(g.tiles[key]).not.toBe('road');
    if (g.locks.includes(key)) {
      expect(plan.layout[key]).toEqual(g.layout[key]);
      continue;
    }
    const [x, y] = coord(key);
    expect(slot(f, policyFor(g, f), x, y)).toBe(true);
  }
  assertGroupsValid(g, plan.layout, plan.groups);
  for (const space of plan.groups.map((x) => x.space)) {
    const f = fieldAt(g, space);
    expect(f).toBeDefined();
    if (!f) continue;
    expect(plan.layout[space]).toBeUndefined();
    expect(['road', 'block', 'off']).not.toContain(g.tiles[space]);
    expect(g.locks).not.toContain(space);
    const [x] = coord(space);
    if (policyFor(g, f).gap === 1) expect(x).toBeLessThan(f.x + f.w - 1);
  }
}

function samePlant(a: Plant | undefined, b: Plant | undefined): boolean {
  if (!a || !b) return a === b;
  return a.id === b.id && a.stage === b.stage;
}

function verifySteps(g: Garden, plan: Plan): void {
  const sim: Layout = copy(g.layout);
  for (const step of plan.steps) {
    expect(typeof step.reason).toBe('string');
    if (step.kind === 'remove') {
      expect(step.from).toBeDefined();
      const from = step.from ?? '';
      expect(sim[from]).toEqual(step.plant);
      delete sim[from];
    } else if (step.kind === 'move') {
      expect(step.from).toBeDefined();
      expect(step.to).toBeDefined();
      const from = step.from ?? '';
      const to = step.to ?? '';
      expect(from).not.toBe(to);
      expect(sim[from]).toEqual(step.plant);
      expect(sim[to]).toBeUndefined();
      delete sim[from];
      sim[to] = step.plant;
    } else {
      expect(step.to).toBeDefined();
      const to = step.to ?? '';
      expect(sim[to]).toBeUndefined();
      sim[to] = step.plant;
    }
  }
  expect(sim).toEqual(plan.layout);

  const keys = new Set([...Object.keys(g.layout), ...Object.keys(plan.layout)]);
  const changed = new Set<string>();
  for (const key of keys) {
    if (!samePlant(g.layout[key], plan.layout[key])) changed.add(key);
  }
  const touched = new Set<string>();
  for (const step of plan.steps) {
    if (step.from) touched.add(step.from);
    if (step.to) touched.add(step.to);
  }
  expect([...touched].sort()).toEqual([...changed].sort());
}

function gardenForRecipe(r: Recipe, mode: Mode, gap = 0): Garden {
  const species = speciesOf(r.child);
  const g = emptyGarden();
  g.fields = [field('box', '实验田', 1, 1, 23, 11, policy([species], [species], { gap }))];
  g.mode = mode;
  g.target = r.child;
  g.targets = [r.child];
  putStock(g, r.a, 'plant', 4);
  if (r.b !== r.a) putStock(g, r.b, 'plant', 4);
  return g;
}

function multiGarden(mode: Mode): Garden {
  const g = emptyGarden();
  g.fields = [
    field('box', '实验田', 1, 1, 23, 11, policy(['向日葵', '百合', '雏菊'], ['向日葵', '百合', '雏菊'])),
  ];
  g.mode = mode;
  putStock(g, '黄向日葵', 'plant', 4);
  putStock(g, '红向日葵', 'plant', 4);
  putStock(g, '青百合', 'plant', 4);
  putStock(g, '青雏菊', 'plant', 4);
  return g;
}

/** 8 株未锁的百合在严格隔行的偶数行上，B 田只许雏菊；另有一株锁定雏菊原样保留。 */
function reorderGarden(): { g: Garden; oldKeys: string[]; lockedKey: string; lockedPlant: Plant } {
  const g = emptyGarden();
  const a = field('a', '百合田', 1, 1, 17, 7, policy(['百合'], ['百合']));
  const b = field('b', '雏菊田', 21, 1, 17, 7, policy(['雏菊'], ['雏菊'], { purposeLocked: true }));
  g.fields = [a, b];
  for (const y of [1, 3, 5, 7]) {
    for (let x = 21; x <= 37; x += 1) g.locks.push(`${x},${y}`);
  }
  const oldKeys = ['21,2', '22,2', '23,2', '21,4', '22,4', '23,4', '21,6', '22,6'];
  putPlants(g, '青百合', oldKeys);
  const lockedKey = '21,1';
  const lockedPlant: Plant = { id: '白雏菊', stage: 'plant' };
  g.layout[lockedKey] = lockedPlant;
  g.mode = 'target';
  g.target = '紫霞百合';
  g.budget = 5;
  return { g, oldKeys, lockedKey, lockedPlant };
}

describe('PF1 导入', () => {
  it('01 PF1 只把物品放入背包，不直接种到田里', () => {
    const save = fresh();
    const next = applyShare(save, 'PF1\n红向日葵 花株 8\nEND');
    expect(next.garden.layout).toEqual({});
    expect(next.garden.stock['红向日葵']?.plant).toBe(8);
    expect(total(next.garden)).toBe(8);
    expect(next.version).toBe(1);
  });
});

describe('规划与引擎', () => {
  it('02 597 份大样本下各阶段方案都保持总数守恒且分组可追溯', () => {
    const g = bigGarden();
    expect(total(g)).toBe(597);
    const before = total(g);
    const plans = optimize(g, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans.length).toBeLessThanOrEqual(3);
    expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
    for (const plan of plans) {
      expect(plan.phase).toBe('initial');
      assertGroupsValid(g, plan.layout, plan.groups);
      const next = applyPlan(g, plan);
      expect(total(next)).toBe(before);
    }
  });

  it('03 同类集中：偏好田位把同品种分组聚在一起', () => {
    const g = emptyGarden();
    const a = field('a', '甲', 1, 1, 17, 4, policy(['百合'], ['百合', '雏菊']));
    const b = field('b', '乙', 21, 1, 23, 11, policy(['雏菊'], ['百合', '雏菊']));
    g.fields = [a, b];
    g.mode = 'album';
    putStock(g, '青百合', 'plant', 8);
    putStock(g, '青雏菊', 'plant', 8);

    const plan = firstPlan(g, 'initial');
    assertGroupsValid(g, plan.layout, plan.groups);
    expect(plan.groups.some((x) => speciesOf(x.child) === '百合')).toBe(true);
    expect(plan.groups.some((x) => speciesOf(x.child) === '雏菊')).toBe(true);
    for (const group of plan.groups) {
      const expected = speciesOf(group.child) === '百合' ? 'a' : 'b';
      expect(fieldAt(g, group.a)?.id).toBe(expected);
      expect(fieldAt(g, group.b)?.id).toBe(expected);
      expect(fieldAt(g, group.space)?.id).toBe(expected);
    }
    for (const key of Object.keys(plan.layout)) {
      const plant = plan.layout[key];
      const expected = speciesOf(plant.id) === '百合' ? 'a' : 'b';
      expect(fieldAt(g, key)?.id).toBe(expected);
    }
  });

  it('04 不同任务明确亲本；自交与杂交分开，每组独占空位', () => {
    const g = emptyGarden();
    g.fields = [field('box', '实验田', 1, 1, 23, 5, policy(['向日葵'], ['向日葵']))];
    g.mode = 'album';
    putStock(g, '黄向日葵', 'plant', 4);
    putStock(g, '红向日葵', 'plant', 4);
    putStock(g, '绿向日葵', 'plant', 6);

    const plan = firstPlan(g, 'initial');
    assertGroupsValid(g, plan.layout, plan.groups);
    const crossR = findRecipe('黄向日葵', '红向日葵', '炽橙向日葵');
    const selfR = findRecipe('绿向日葵', '绿向日葵', '奶黄向日葵');
    const cross = plan.groups.filter((x) => groupMatches(plan.layout, x, crossR));
    const self = plan.groups.filter((x) => groupMatches(plan.layout, x, selfR));
    expect(cross.length).toBeGreaterThan(0);
    expect(self.length).toBeGreaterThan(0);
    expect(
      cross.every((x) => {
        const a = plan.layout[x.a]?.id;
        const b = plan.layout[x.b]?.id;
        return (a === '黄向日葵' && b === '红向日葵') || (a === '红向日葵' && b === '黄向日葵');
      }),
    ).toBe(true);
    expect(
      self.every(
        (x) =>
          plan.layout[x.a]?.id === '绿向日葵' && plan.layout[x.b]?.id === '绿向日葵',
      ),
    ).toBe(true);
    expect(Object.keys(plan.layout).length).toBeGreaterThanOrEqual(2 * plan.groups.length);

    const applied = applyPlan(g, plan);
    expect(applied.layout).toEqual(plan.layout);
    const tasks = buildTasks(applied, plan.groups);
    expect(taskFor(tasks, crossR).current).toBe(cross.length);
    expect(taskFor(tasks, selfR).current).toBe(self.length);
  });

  it('06 任务与分组只来自启用配方，不虚构，停用后不参与', () => {
    const g = emptyGarden();
    g.fields = [field('box', '实验田', 1, 1, 23, 11, policy(['百合', '向日葵'], ['百合', '向日葵']))];
    putStock(g, '青百合', 'plant', 4);
    putStock(g, '绿向日葵', 'plant', 4);
    const plan = firstPlan(g, 'initial');
    expect(plan.groups.length).toBeGreaterThan(0);
    assertGroupsValid(g, plan.layout, plan.groups);
    const applied = applyPlan(g, plan);
    expect(applied.layout).toEqual(plan.layout);
    const tasks = buildTasks(applied, plan.groups);
    for (const task of tasks) {
      const known = g.recipes.some(
        (r) =>
          r.enabled &&
          r.child === task.child &&
          ((r.a === task.a && r.b === task.b) || (r.a === task.b && r.b === task.a)),
      );
      expect(known).toBe(true);
      expect(
        task.current,
      ).toBe(plan.groups.filter((x) => taskMatchesGroup(applied.layout, task, x)).length);
    }
    for (const group of plan.groups) {
      expect(
        tasks.some((task) => task.current > 0 && taskMatchesGroup(applied.layout, task, group)),
      ).toBe(true);
    }

    const g2 = typicalGarden();
    const disabled = findRecipe('青百合', '青百合', '紫霞百合');
    g2.recipes = g2.recipes.map((r) =>
      r.a === disabled.a && r.b === disabled.b && r.child === disabled.child ? { ...r, enabled: false } : r,
    );
    g2.mode = 'target';
    g2.target = '紫霞百合';
    putStock(g2, '青百合', 'plant', 4);
    expect(buildTasks(g2).some((t) => t.child === '紫霞百合')).toBe(false);
    for (const p of planGarden(g2, 'initial')) {
      expect(p.groups.some((x) => x.child === '紫霞百合')).toBe(false);
    }
  });

  it('07 初始旧布局超过预算上限也强制重排 8 株未锁花，锁定的花原位不动', () => {
    const { g, oldKeys, lockedKey, lockedPlant } = reorderGarden();
    const a = g.fields[0] as Field;
    const plan = firstPlan(g, 'initial');
    expect(adjustments(plan)).toBeGreaterThan(5);
    assertPlanCellsValid(g, plan);
    expect(plan.layout[lockedKey]).toEqual(lockedPlant);
    expect(plan.steps.every((s) => s.from !== lockedKey && s.to !== lockedKey)).toBe(true);

    const applied = applyPlan(g, plan);
    expect(total(applied)).toBe(9);
    expect(applied.layout[lockedKey]).toEqual(lockedPlant);
    expect(applied.layout).toEqual(plan.layout);
    expect(oldKeys.every((key) => applied.layout[key]?.id !== '青百合')).toBe(true);
    for (const [key, plant] of Object.entries(applied.layout)) {
      if (plant.id === '青百合') expect(fieldAt(g, key)?.id).toBe(a.id);
    }
    expect(plan.groups.length).toBeGreaterThan(0);
    expect(currentGroups(applied).length).toBeGreaterThan(0);
  });

  it('08 图鉴补齐多品类含自交；目标、多选与金紫模式生效', () => {
    const albumGarden = multiGarden('album');
    const albumTasks = buildTasks(albumGarden);
    for (let i = 1; i < albumTasks.length; i += 1) {
      expect(albumTasks[i - 1].priority).toBeGreaterThanOrEqual(albumTasks[i].priority);
    }
    const albumPlan = firstPlan(albumGarden, 'initial');
    assertGroupsValid(albumGarden, albumPlan.layout, albumPlan.groups);
    const children = new Set(albumPlan.groups.map((x) => x.child));
    expect(children.has('炽橙向日葵')).toBe(true);
    expect(children.has('紫霞百合')).toBe(true);
    expect(children.has('青夏雏菊')).toBe(true);
    expect(new Set(albumPlan.groups.map((x) => speciesOf(x.child))).size).toBeGreaterThanOrEqual(2);
    expect(
      albumPlan.groups.some((x) => albumPlan.layout[x.a]?.id === albumPlan.layout[x.b]?.id),
    ).toBe(true);

    const targetGarden = multiGarden('target');
    targetGarden.target = '炽橙向日葵';
    const targetTasks = buildTasks(targetGarden);
    expect(targetTasks.length).toBeGreaterThan(0);
    expect(targetTasks.every((t) => t.child === '炽橙向日葵')).toBe(true);
    const targetPlan = firstPlan(targetGarden, 'initial');
    expect(targetPlan.groups.length).toBeGreaterThan(0);
    assertGroupsValid(targetGarden, targetPlan.layout, targetPlan.groups);
    expect(targetPlan.groups.every((x) => x.child === '炽橙向日葵')).toBe(true);

    const multi = multiGarden('multi');
    multi.targets = ['紫霞百合', '青夏雏菊'];
    const multiTasks = buildTasks(multi);
    expect(new Set(multiTasks.map((t) => t.child))).toEqual(new Set(['紫霞百合', '青夏雏菊']));
    const multiPlan = firstPlan(multi, 'initial');
    assertGroupsValid(multi, multiPlan.layout, multiPlan.groups);
    expect(new Set(multiPlan.groups.map((x) => x.child))).toEqual(new Set(['紫霞百合', '青夏雏菊']));

    const emptyMulti = multiGarden('multi');
    emptyMulti.targets = [];
    expect(buildTasks(emptyMulti)).toEqual([]);
    for (const p of planGarden(emptyMulti, 'initial')) expect(p.groups).toEqual([]);

    const goldRecipe = recipes.find((r) => r.enabled && quality(r.child) === 'gold');
    const purpleRecipe = recipes.find((r) => r.enabled && quality(r.child) === 'purple');
    expect(goldRecipe).toBeDefined();
    expect(purpleRecipe).toBeDefined();
    if (!goldRecipe || !purpleRecipe) return;

    for (const [mode, r] of [
      ['gold', goldRecipe],
      ['purple', purpleRecipe],
    ] as const) {
      const g = gardenForRecipe(r, mode);
      const tasks = buildTasks(g);
      expect(taskFor(tasks, r)).toBeDefined();
      expect(tasks.some((t) => quality(t.child) !== mode)).toBe(true);
      const plan = firstPlan(g, 'initial');
      assertGroupsValid(g, plan.layout, plan.groups);
      expect(plan.groups.some((x) => groupMatches(plan.layout, x, r))).toBe(true);
      expect(plan.groups.some((x) => quality(x.child) === mode)).toBe(true);
    }

    const allowed = ['gold', 'purple', 'blue', 'base', 'unknown'];
    for (const f of flowers) expect(allowed).toContain(quality(f.id));
    expect(quality('不存在的花')).toBe('unknown');
    const base = flowers.find((f) => f.base);
    expect(base).toBeDefined();
    expect(quality(base?.id ?? '')).toBe('base');
    expect(modes.album).toMatch(/图鉴/);
    expect(modes.gold).toMatch(/金/);
    expect(modes.purple).toMatch(/紫/);
    expect(modes.target).toMatch(/指定|目标/);
    expect(modes.rare).toMatch(/稀有/);
    expect(modes.least).toMatch(/最少|少/);
    expect(modes.multi).toMatch(/多/);
    expect(modes.yield.length).toBeGreaterThan(0);
    expect(modes.balance.length).toBeGreaterThan(0);
  });

  it('08b 同田同品类 mix=false 时 maxTasks 限制配方数，同配方多组仍可行', () => {
    const make = (maxTasks: number): Garden => {
      const g = emptyGarden();
      g.fields = [
        field('box', '实验田', 1, 1, 23, 11, policy(['向日葵'], ['向日葵'], { mix: false, maxTasks })),
      ];
      g.mode = 'album';
      putStock(g, '黄向日葵', 'plant', 4);
      putStock(g, '红向日葵', 'plant', 4);
      putStock(g, '绿向日葵', 'plant', 6);
      return g;
    };

    const g1 = make(1);
    const p1 = firstPlan(g1, 'initial');
    assertGroupsValid(g1, p1.layout, p1.groups);
    expect(p1.groups.length).toBeGreaterThanOrEqual(2);
    const children = new Set(p1.groups.map((x) => x.child));
    expect(children.size).toBe(1);
    expect(['炽橙向日葵', '奶黄向日葵']).toContain([...children][0]);
    const a1 = applyPlan(g1, p1);
    const r1 = [...children][0] === '炽橙向日葵'
      ? findRecipe('黄向日葵', '红向日葵', '炽橙向日葵')
      : findRecipe('绿向日葵', '绿向日葵', '奶黄向日葵');
    expect(taskFor(buildTasks(a1, p1.groups), r1).current).toBe(p1.groups.length);

    const g2 = make(2);
    const p2 = firstPlan(g2, 'initial');
    assertGroupsValid(g2, p2.layout, p2.groups);
    expect(new Set(p2.groups.map((x) => x.child))).toEqual(
      new Set(['炽橙向日葵', '奶黄向日葵']),
    );
    const a2 = applyPlan(g2, p2);
    const t2 = buildTasks(a2, p2.groups);
    expect(taskFor(t2, findRecipe('黄向日葵', '红向日葵', '炽橙向日葵')).current).toBe(
      p2.groups.filter((x) => x.child === '炽橙向日葵').length,
    );
    expect(taskFor(t2, findRecipe('绿向日葵', '绿向日葵', '奶黄向日葵')).current).toBe(
      p2.groups.filter((x) => x.child === '奶黄向日葵').length,
    );
  });

  it('09 行模板加隔离：奇数行种花、末列隔离、空位在空行且相邻双方，锁格不占', () => {
    const g = emptyGarden();
    const f = field(
      'box',
      '实验田',
      1,
      1,
      17,
      6,
      policy(['百合'], ['百合'], { template: 'rows', gap: 1, purposeLocked: true }),
    );
    g.fields = [f];
    g.locks = ['1,1', '5,3', '9,5', '2,2', '6,4', '10,6'];
    g.rules = { ...g.rules, spawn: 'both', distance: 1, diagonal: true, isolate: true };
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'plant', 12);
    const p = policyFor(g, f);
    expect(p.template).toBe('rows');
    expect(p.gap).toBe(1);
    expect(p.purposeLocked).toBe(true);
    for (let y = f.y; y < f.y + f.h; y += 1) {
      expect(slot(f, p, f.x + f.w - 1, y)).toBe(false);
    }

    const plan = firstPlan(g, 'initial');
    expect(plan.groups.length).toBeGreaterThan(0);
    assertPlanCellsValid(g, plan);
    for (const key of Object.keys(plan.layout)) {
      const [x, y] = coord(key);
      expect(y % 2).toBe(1);
      expect(x).toBeLessThan(f.x + f.w - 1);
      expect(g.locks).not.toContain(key);
      expect(slot(f, p, x, y)).toBe(true);
    }
    for (const group of plan.groups) {
      const [ax, ay] = coord(group.a);
      const [bx, by] = coord(group.b);
      const [sx, sy] = coord(group.space);
      expect(ay % 2).toBe(1);
      expect(by % 2).toBe(1);
      expect(ax).toBeLessThan(f.x + f.w - 1);
      expect(bx).toBeLessThan(f.x + f.w - 1);
      expect(sy % 2).toBe(0);
      expect(sx).toBeLessThan(f.x + f.w - 1);
      expect(g.locks).not.toContain(group.a);
      expect(g.locks).not.toContain(group.b);
      expect(g.locks).not.toContain(group.space);
      expect(neighbors(g, group.space, group.a)).toBe(true);
      expect(neighbors(g, group.space, group.b)).toBe(true);
    }
    const applied = applyPlan(g, plan);
    expect(currentGroups(applied).length).toBeGreaterThan(0);
  });

  it('10 超容量库存仍遵守格子、道路、锁定与模板上限', () => {
    const g = typicalGarden();
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'plant', 2000);
    const plan = firstPlan(g, 'initial');
    expect(plan.groups.length).toBeGreaterThan(0);
    expect(3 * plan.groups.length).toBeLessThanOrEqual(1349);
    expect(Object.keys(plan.layout).length).toBeLessThanOrEqual(1349);
    assertPlanCellsValid(g, plan);
    for (const key of ROAD) expect(plan.layout[key]).toBeUndefined();
    const applied = applyPlan(g, plan);
    expect(total(applied)).toBe(2000);
    const lily = findRecipe('青百合', '青百合', '紫霞百合');
    expect(taskFor(buildTasks(applied, plan.groups), lily).current).toBe(plan.groups.length);
  });

  it('11 每日增量加花能继续扩组，且统计实际调整', () => {
    const g = emptyGarden();
    g.fields = [field('box', '实验田', 1, 1, 17, 4, policy(['百合'], ['百合']))];
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'plant', 2);
    const lily = findRecipe('青百合', '青百合', '紫霞百合');

    const initialPlan = firstPlan(g, 'initial');
    const afterInitial = applyPlan(g, initialPlan);
    const beforeCurrent = taskFor(buildTasks(afterInitial, currentGroups(afterInitial)), lily).current;
    const beforeGroups = currentGroups(afterInitial).length;
    expect(beforeCurrent).toBeGreaterThan(0);

    const dailyGarden = copy(afterInitial);
    dailyGarden.budget = 1;
    putStock(dailyGarden, '青百合', 'plant', 2);
    const dailyPlans = optimize(dailyGarden, 'daily');
    expect(dailyPlans.length).toBeGreaterThan(0);
    for (const p of dailyPlans) {
      expect(p.phase).toBe('daily');
      expect(inspectGarden(dailyGarden, p).metrics.moves).toBe(adjustments(p));
    }
    const daily = dailyPlans[0];
    if (!daily) throw new Error('缺少每日方案');
    const afterDaily = applyPlan(dailyGarden, daily);
    expect(total(afterDaily)).toBe(total(dailyGarden));
    const afterCurrent = taskFor(buildTasks(afterDaily, currentGroups(afterDaily)), lily).current;
    expect(afterCurrent).toBeGreaterThan(beforeCurrent);
    expect(currentGroups(afterDaily).length).toBeGreaterThan(beforeGroups);
  });

  it('12 预览不改动原花园；备份初始后可确认执行，且保留历史', () => {
    const g = bigGarden();
    const text = JSON.stringify(g);
    const plans = optimize(g, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans.length).toBeLessThanOrEqual(3);
    expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
    expect(JSON.stringify(g)).toBe(text);
    for (const plan of plans) {
      expect(plan.phase).toBe('initial');
      const next = applyPlan(g, plan);
      expect(JSON.stringify(g)).toBe(text);
      expect(next.layout).toEqual(plan.layout);
      expect(total(next)).toBe(total(g));
    }

    const save: Save = {
      ...fresh(),
      garden: copy(g),
      plans: copy(plans),
      selected: 0,
      checked: [],
      ready: true,
    };
    const saveText = JSON.stringify(save);
    const backed = backupInitial(save);
    expect(JSON.stringify(save)).toBe(saveText);
    expect(backed.history.length).toBeGreaterThan(0);
    expect(backed.history.some((h) => JSON.stringify(h.garden) === JSON.stringify(g))).toBe(true);

    backed.planKey = gardenKey(backed.garden);
    const confirmed = confirmPlan(backed);
    expect(backed.garden).toEqual(g);
    const expected = applyPlan(g, plans[0] as Plan);
    expect(confirmed.garden.layout).toEqual(expected.layout);
    expect(confirmed.garden.stock).toEqual(expected.stock);
    expect(confirmed.history.some((h) => JSON.stringify(h.garden) === JSON.stringify(g))).toBe(true);
    expect(confirmed.version).toBe(1);
  });

  it('13 步骤准确对应真实布局变化集合', () => {
    const big = bigGarden();
    for (const plan of planGarden(big, 'initial')) verifySteps(big, plan);

    const { g } = reorderGarden();
    const plan = firstPlan(g, 'initial');
    expect(adjustments(plan)).toBeGreaterThan(0);
    verifySteps(g, plan);
  });

  it('14/15 典型 11 田共 1349 格，主道 3 格不可种且识别不硬编码', () => {
    const g = typicalGarden();
    expect(g.fields).toHaveLength(11);
    expect(g.fields.reduce((sum, f) => sum + f.w * f.h, 0)).toBe(1349);
    expect(g.fields.map((f) => fieldCode(g, f))).toEqual([
      'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'R1', 'R2', 'R3',
    ]);
    expect(new Set(ROAD).size).toBe(3);
    for (const key of ROAD) {
      expect(g.tiles[key]).toBe('road');
      const [x, y] = coord(key);
      for (const f of g.fields) {
        expect(inside(f, x, y)).toBe(false);
        expect(slot(f, policyFor(g, f), x, y)).toBe(false);
      }
    }

    putStock(g, '青百合', 'plant', 8);
    putStock(g, '黄向日葵', 'plant', 4);
    putStock(g, '红向日葵', 'plant', 4);
    for (const plan of planGarden(g, 'initial')) {
      for (const key of ROAD) {
        expect(plan.layout[key]).toBeUndefined();
        expect(plan.groups.some((x) => x.space === key)).toBe(false);
      }
    }
  });

  it('placement 方案顺序固定、相同方案去重且保持可执行', () => {
    const g = typicalGarden();
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'plant', 8);
    const plans = planGarden(g, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans.length).toBeLessThanOrEqual(3);
    expect(plans[0]?.name).toContain('推荐');
    expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
    expect(plans.every((p) => p.phase === 'initial')).toBe(true);
    expect(plans.every((p) => p.name.length > 0 && Array.isArray(p.warnings))).toBe(true);
    const seenLayouts = new Set<string>();
    for (const p of plans) {
      const sig = JSON.stringify(p.layout) + JSON.stringify(p.groups);
      expect(seenLayouts.has(sig)).toBe(false);
      seenLayouts.add(sig);
      assertGroupsValid(g, p.layout, p.groups);
      expect(applyPlan(g, p).layout).toEqual(p.layout);
    }
    const least = plans.find((p) => p.name.includes('最少调整'));
    if (least) {
      for (const p of plans) expect(adjustments(least)).toBeLessThanOrEqual(adjustments(p));
    }
  });
});

describe('任务与位置纯函数', () => {
  it('recipeKey 对亲本无序且区分后代；speciesOf 识别全部花色', () => {
    const r = findRecipe('黄向日葵', '红向日葵', '炽橙向日葵');
    expect(recipeKey(r.a, r.b, r.child)).toBe(recipeKey(r.b, r.a, r.child));
    expect(recipeKey(r.a, r.b, r.child)).not.toBe(recipeKey(r.a, '绿向日葵', r.child));
    expect(recipeKey(r.a, r.b, r.child)).not.toBe(
      recipeKey(r.a, r.b, '奶黄向日葵'),
    );
    for (const f of flowers) expect(speciesOf(f.id)).toBe(f.species);
    expect(speciesOf('紫罗兰')).toBe('紫罗兰');
  });

  it('fieldCode 按坐标尺寸识别 L/R，其它返回 f.name，policyFor 含默认偏好与自定义', () => {
    const g = typicalGarden();
    const expected: Record<string, string[]> = {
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
    for (const f of g.fields) {
      const code = fieldCode(g, f);
      const p = policyFor(g, f);
      expect(TEMPLATES).toContain(p.template);
      expect(['breed', 'reserve', 'nursery']).toContain(p.role);
      expect([0, 1]).toContain(p.gap);
      const merge = new Set([...p.preferred, ...p.allowed]);
      for (const sp of expected[code] ?? []) expect(merge.has(sp)).toBe(true);
    }
    const custom = field('x', '边角田', 100, 100, 3, 3);
    expect(fieldCode({ ...g, fields: [custom] }, custom)).toBe('边角田');
    const p = policy(['向日葵'], ['向日葵'], {
      mix: false,
      role: 'reserve',
      maxTasks: 2,
      template: 'rows',
      purposeLocked: true,
      gap: 1,
    });
    (g.fields[0] as Field).policy = p;
    expect(policyFor(g, g.fields[0] as Field)).toEqual(p);
  });

  it('affinity 硬禁配为 -Infinity，偏好是软加分', () => {
    const g = emptyGarden();
    const soft = field('soft', '偏好田', 1, 1, 23, 11, policy(['百合'], ['百合', '雏菊']));
    const hard = field('hard', '单种田', 1, 1, 23, 11, policy(['百合'], ['百合']));
    g.fields = [soft];
    putStock(g, '青百合', 'plant', 4);
    putStock(g, '青雏菊', 'plant', 4);
    const tasks = buildTasks(g);
    const lily = taskFor(tasks, findRecipe('青百合', '青百合', '紫霞百合'));
    const daisy = taskFor(tasks, findRecipe('青雏菊', '青雏菊', '青夏雏菊'));
    const lilyScore = affinity(g, soft, lily);
    const daisyScore = affinity(g, soft, daisy);
    expect(Number.isFinite(lilyScore)).toBe(true);
    expect(lilyScore).toBeGreaterThan(daisyScore);
    expect(affinity(g, hard, daisy)).toBe(-Infinity);
    expect(Number.isFinite(affinity(g, hard, lily))).toBe(true);
  });

  it('slot 用绝对坐标判断田内与模板，gap=1 保留末列，不检查锁和道路', () => {
    const g = typicalGarden();
    const f = g.fields[0] as Field;
    const dense = policy(['百合'], ['百合'], { template: 'dense', gap: 0 });
    expect(slot(f, dense, f.x, f.y)).toBe(true);
    expect(slot(f, dense, f.x + f.w - 1, f.y + f.h - 1)).toBe(true);
    expect(slot(f, dense, f.x - 1, f.y)).toBe(false);
    expect(slot(f, dense, f.x + f.w, f.y)).toBe(false);
    expect(slot(f, dense, 18, 1)).toBe(false);

    const isolated = policy(['百合'], ['百合'], { template: 'dense', gap: 1 });
    expect(slot(f, isolated, f.x + f.w - 1, f.y)).toBe(false);
    expect(slot(f, isolated, f.x + f.w - 2, f.y)).toBe(true);

    g.locks = [`${f.x},${f.y}`];
    g.tiles[`${f.x},${f.y}`] = 'road';
    expect(slot(f, dense, f.x, f.y)).toBe(true);

    for (const template of TEMPLATES) {
      const p = policy(['百合'], ['百合'], { template, gap: 0 });
      expect(slot(f, p, f.x - 1, f.y)).toBe(false);
      expect(slot(f, p, f.x + f.w, f.y)).toBe(false);
      let any = false;
      for (let y = f.y; y < f.y + f.h; y += 1) {
        for (let x = f.x; x < f.x + f.w; x += 1) {
          if (slot(f, p, x, y)) any = true;
        }
      }
      expect(any).toBe(true);
    }
  });

  it('neighbors 遵守 distance 与 diagonal', () => {
    const g = emptyGarden();
    g.rules = { ...g.rules, distance: 1, diagonal: true };
    expect(neighbors(g, '1,1', '2,2')).toBe(true);
    expect(neighbors(g, '1,1', '3,1')).toBe(false);
    g.rules = { ...g.rules, distance: 1, diagonal: false };
    expect(neighbors(g, '1,1', '2,2')).toBe(false);
    expect(neighbors(g, '1,1', '2,1')).toBe(true);
    g.rules = { ...g.rules, distance: 2, diagonal: false };
    expect(neighbors(g, '1,1', '3,1')).toBe(true);
    expect(neighbors(g, '1,1', '4,1')).toBe(false);
  });

  it('buildTasks 过滤、排序、亲本计数与未成熟隔离', () => {
    const g = emptyGarden();
    g.fields = [field('box', '实验田', 1, 1, 17, 4, policy(['百合'], ['百合']))];
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'plant', 2);
    putStock(g, '青百合', 'bud', 3);
    const lily = findRecipe('青百合', '青百合', '紫霞百合');

    const tasks = buildTasks(g);
    expect(tasks).toHaveLength(1);
    const task = taskFor(tasks, lily);
    expect(task.child).toBe('紫霞百合');
    expect(task.a).toBe('青百合');
    expect(task.b).toBe('青百合');
    expect(task.recipeId.length).toBeGreaterThan(0);
    expect(task.id.length).toBeGreaterThan(0);
    expect(task.self).toBe(true);
    expect(task.species).toBe('百合');
    expect(task.adultA).toBe(2);
    expect(task.adultB).toBe(2);
    expect(task.pendingA).toBe(3);
    expect(task.pendingB).toBe(3);
    expect(Number.isInteger(task.invest)).toBe(true);
    expect(task.invest).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(task.spaces)).toBe(true);
    expect(task.spaces).toBeGreaterThanOrEqual(task.current);
    expect(task.fields.every((id) => g.fields.some((f) => f.id === id))).toBe(true);
    expect(new Set(task.fields).size).toBe(task.fields.length);
    expect(task.unlocked).toBe(false);

    g.album = ['奶黄向日葵'];
    expect(taskFor(buildTasks(g), lily).unlocked).toBe(false);
    g.album = ['紫霞百合'];
    expect(taskFor(buildTasks(g), lily).unlocked).toBe(true);

    const ineligibleGarden = copy(g);
    ineligibleGarden.rules = { ...ineligibleGarden.rules, eligible: ['bud'] };
    const ineligible = taskFor(buildTasks(ineligibleGarden), lily);
    expect(ineligible.adultA).toBe(0);
    expect(ineligible.pendingA).toBe(3);

    putPlants(g, '青百合', ['1,1', '1,2']);
    const groups = currentGroups(g);
    expect(groups.length).toBeGreaterThan(0);
    assertGroupsValid(g, g.layout, groups);
    expect(taskFor(buildTasks(g, groups), lily).current).toBe(groups.length);
    expect(taskFor(buildTasks(g, groups), lily).spaces).toBeGreaterThanOrEqual(groups.length);
  });

  it('未成熟花株不计入当前可用亲本，花苞仍可下地并单独统计等待开花', () => {
    const g = emptyGarden();
    g.fields = [field('box', '实验田', 1, 1, 17, 4, policy(['百合', '雏菊'], ['百合'], { template: 'rows' }))];
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'plant', 2);
    putStock(g, '青百合', 'bud', 3);
    const plan = firstPlan(g, 'initial');
    expect(plan.groups).toHaveLength(1);
    expect(plan.groups.every((grp) => plan.layout[grp.a]?.stage === 'plant' && plan.layout[grp.b]?.stage === 'plant')).toBe(true);
    const applied = applyPlan(g, plan);
    expect(Object.keys(applied.layout)).toHaveLength(5);
    expect(Object.values(applied.layout).filter((p) => p.stage === 'bud')).toHaveLength(3);
    expect(total(applied)).toBe(5);
    const cur = currentGroups(applied);
    expect(cur).toHaveLength(1);
    expect(pendingGroups(applied, cur).length).toBeGreaterThanOrEqual(1);
    expect(taskFor(buildTasks(applied, cur), recipeOfChild('紫霞百合')).current).toBe(1);
  });
});

describe('现状检查', () => {
  it('currentGroups 只认成熟有效组，尊重目标、多选与限制，保守互斥', () => {
    const g = multiGarden('album');
    const plan = firstPlan(g, 'initial');
    const applied = applyPlan(g, plan);
    const all = currentGroups(applied);
    expect(all.length).toBeGreaterThanOrEqual(3);
    assertGroupsValid(applied, applied.layout, all);
    const children = new Set(all.map((x) => x.child));
    expect(children.has('炽橙向日葵')).toBe(true);
    expect(children.has('紫霞百合')).toBe(true);
    expect(children.has('青夏雏菊')).toBe(true);
    const mature = Object.values(applied.layout).filter((p) => p.stage === 'plant').length;
    expect(2 * all.length).toBeLessThanOrEqual(mature);

    const target = copy(applied);
    target.mode = 'target';
    target.target = '炽橙向日葵';
    const onlyTarget = currentGroups(target);
    expect(onlyTarget.length).toBeGreaterThan(0);
    expect(onlyTarget.every((x) => x.child === '炽橙向日葵')).toBe(true);

    const multi = copy(applied);
    multi.mode = 'multi';
    multi.targets = ['紫霞百合', '青夏雏菊'];
    const selected = currentGroups(multi);
    expect(selected.every((x) => x.child === '紫霞百合' || x.child === '青夏雏菊')).toBe(true);
    expect(new Set(selected.map((x) => x.child)).size).toBe(2);

    const emptyMulti = copy(applied);
    emptyMulti.mode = 'multi';
    emptyMulti.targets = [];
    expect(currentGroups(emptyMulti)).toEqual([]);

    const immature = copy(applied);
    for (const key of Object.keys(immature.layout)) {
      immature.layout[key] = { ...immature.layout[key], stage: 'bud' };
    }
    expect(currentGroups(immature)).toEqual([]);
  });

  it('16 inspectGarden 指标、单元格与诊断字段核查', () => {
    const goldRecipe = recipes.find((r) => r.enabled && quality(r.child) === 'gold');
    const purpleRecipe = recipes.find((r) => r.enabled && quality(r.child) === 'purple');
    expect(goldRecipe).toBeDefined();
    expect(purpleRecipe).toBeDefined();
    if (!goldRecipe || !purpleRecipe) return;

    const goldSpecies = speciesOf(goldRecipe.child);
    const lockedFlower = flowers.find((f) => f.base && f.species !== goldSpecies);
    expect(lockedFlower).toBeDefined();
    if (!lockedFlower) return;
    const lockedId = lockedFlower.id;
    const lockedSpecies = lockedFlower.species;
    const gold = (() => {
      const g = gardenForRecipe(goldRecipe, 'target', 1);
      const lockedKey = '1,1';
      const lockedPlant: Plant = { id: lockedId, stage: 'plant' };
      expect(speciesOf(lockedPlant.id)).not.toBe(goldSpecies);
      (g.fields[0] as Field).policy = policy(
        [goldSpecies],
        [goldSpecies, lockedSpecies],
        { gap: 1 },
      );
      g.layout[lockedKey] = lockedPlant;
      g.layout['23,11'] = { id: goldRecipe.a, stage: 'plant' };
      g.locks = [lockedKey];
      g.budget = 5;
      const plan = firstPlan(g, 'initial');
      return { g, plan, applied: applyPlan(g, plan), lockedKey, lockedPlant };
    })();
    const expectedMoves = adjustments(gold.plan);
    expect(expectedMoves).toBeGreaterThan(0);
    expect(inspectGarden(gold.g, gold.plan).metrics.moves).toBe(expectedMoves);
    assertPlanCellsValid(gold.g, gold.plan);
    expect(gold.plan.steps.every((s) => s.from !== gold.lockedKey && s.to !== gold.lockedKey)).toBe(
      true,
    );
    expect(gold.plan.layout[gold.lockedKey]).toEqual(gold.lockedPlant);
    expect(gold.applied.layout[gold.lockedKey]).toEqual(gold.lockedPlant);

    const report = inspectGarden(gold.applied);
    const groups = currentGroups(gold.applied);
    expect(groups.length).toBeGreaterThan(0);
    assertGroupsValid(gold.applied, gold.applied.layout, groups);
    expect(report.metrics.tasks).toBe(1);
    expect(report.metrics.unlocked).toBe(1);
    expect(report.metrics.gold).toBe(1);
    expect(report.metrics.purple).toBe(0);
    expect(report.groups.length).toBe(groups.length);
    expect(report.metrics.parents).toBeGreaterThanOrEqual(2 * groups.length);
    expect(Object.values(gold.applied.layout).some((p) => p.stage !== 'plant')).toBe(false);

    const unlocked = copy(gold.applied);
    unlocked.album = [goldRecipe.child];
    expect(inspectGarden(unlocked).metrics.unlocked).toBe(0);

    const purple = (() => {
      const g = gardenForRecipe(purpleRecipe, 'target');
      const plan = firstPlan(g, 'initial');
      return applyPlan(g, plan);
    })();
    const purpleReport = inspectGarden(purple);
    expect(purpleReport.metrics.tasks).toBe(1);
    expect(purpleReport.metrics.gold).toBe(0);
    expect(purpleReport.metrics.purple).toBe(1);
    expect(purpleReport.metrics.unlocked).toBe(1);

    const metricsKeys = [
      'tasks', 'unlocked', 'gold', 'purple', 'parents', 'spaces',
      'isolated', 'reserve', 'immature', 'moves', 'remaining',
    ] as const;
    for (const key of metricsKeys) {
      expect(Number.isInteger(report.metrics[key])).toBe(true);
      expect(report.metrics[key]).toBeGreaterThanOrEqual(0);
    }
    for (const key of Object.keys(gold.applied.layout)) {
      expect(report.cells[key]).toBeDefined();
      expect(report.cells[key]).toMatch(/[\u4e00-\u9fff]/);
    }
    const fieldIds = new Set(gold.applied.fields.map((f) => f.id));
    for (const issue of report.issues) {
      expect(issue.field === '' || fieldIds.has(issue.field)).toBe(true);
      expect(issue.pos === '' || /^\d+,\d+$/.test(issue.pos)).toBe(true);
      expect(issue.message.length).toBeGreaterThan(0);
      expect(issue.kind.length).toBeGreaterThan(0);
    }
  });

  it('17 nursery 只育未成熟、reserve 只放成熟花，二者无有效组且库存守恒', () => {
    const make = (role: 'nursery' | 'reserve'): Garden => {
      const g = emptyGarden();
      g.fields = [
        field('box', '实验田', 1, 1, 17, 4, policy(['百合'], ['百合'], { role, purposeLocked: true })),
      ];
      g.mode = 'target';
      g.target = '紫霞百合';
      putStock(g, '青百合', 'plant', 2);
      putStock(g, '青百合', 'seedling', 1);
      putStock(g, '青百合', 'bud', 3);
      return g;
    };
    const lily = findRecipe('青百合', '青百合', '紫霞百合');

    const nursery = make('nursery');
    const nPlan = firstPlan(nursery, 'initial');
    expect(nPlan.groups).toEqual([]);
    const nStages = Object.values(nPlan.layout).map((p) => p.stage);
    expect(nStages).toHaveLength(4);
    expect(nStages.filter((s) => s === 'seedling')).toHaveLength(1);
    expect(nStages.filter((s) => s === 'bud')).toHaveLength(3);
    expect(nStages).not.toContain('plant');
    const nApplied = applyPlan(nursery, nPlan);
    expect(Object.keys(nApplied.layout)).toHaveLength(4);
    expect(total(nApplied)).toBe(6);
    expect(Object.values(nApplied.layout).some((p) => p.stage === 'plant')).toBe(false);
    expect(currentGroups(nApplied)).toEqual([]);
    expect(inspectGarden(nApplied).groups).toEqual([]);
    expect(taskFor(buildTasks(nApplied, currentGroups(nApplied)), lily).current).toBe(0);

    const reserve = make('reserve');
    const rPlan = firstPlan(reserve, 'initial');
    expect(rPlan.groups).toEqual([]);
    const rLayout = Object.values(rPlan.layout);
    expect(rLayout).toHaveLength(2);
    expect(rLayout.every((p) => p.stage === 'plant')).toBe(true);
    const rApplied = applyPlan(reserve, rPlan);
    expect(Object.keys(rApplied.layout)).toHaveLength(2);
    expect(Object.values(rApplied.layout).every((p) => p.stage === 'plant')).toBe(true);
    expect(total(rApplied)).toBe(6);
    expect(currentGroups(rApplied)).toEqual([]);
    const rReport = inspectGarden(rApplied);
    expect(rReport.groups).toEqual([]);
    expect(rReport.metrics.reserve).toBe(2);
    expect(taskFor(buildTasks(rApplied, currentGroups(rApplied)), lily).current).toBe(0);
  });
});

describe('存档兼容', () => {
  it('parseSave 保留 v1 历史、日志和旧模式值', () => {
    const s = fresh();
    s.garden.mode = 'yield';
    s.history = [{ date: '2026-01-01', garden: copy(s.garden), groups: [], moves: 0 }];
    s.log = [{ id: 'l1', date: '2026-01-01', text: '旧记录', delta: 0 }];
    const parsed = parseSave(JSON.stringify(s));
    expect(parsed.version).toBe(1);
    expect(parsed.garden.mode).toBe('yield');
    expect(parsed.history).toHaveLength(1);
    expect(parsed.history[0]?.date).toBe('2026-01-01');
    expect(parsed.log).toEqual(s.log);
  });
});
