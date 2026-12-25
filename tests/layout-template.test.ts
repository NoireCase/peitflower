import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import type { Field, Garden, Group, Layout, Mode, Policy, Stage } from '../src/model';
import { buildTasks, fieldCode, policyFor, recipeKey, speciesOf } from '../src/tasks';
import { planGarden } from '../src/placement';
import { applyPlan } from '../src/engine';
import { currentGroups, inspectGarden, pendingGroups } from '../src/inspection';
import { confirmPlan, gardenKey, parseSave } from '../src/store';

function makePolicy(preferred: string[], extra: Partial<Policy> = {}): Policy {
  return {
    preferred,
    allowed: preferred,
    mix: true,
    role: 'breed',
    maxTasks: null,
    template: 'rows',
    purposeLocked: false,
    gap: 0,
    ...extra,
  };
}

function makeField(id: string, name: string, x: number, y: number, w: number, h: number, p: Policy): Field {
  return { id, name, x, y, w, h, locked: false, policy: p };
}

function garden(field: Field, mode: Mode): Garden {
  const g = fresh().garden;
  g.fields = [field];
  g.tiles = {};
  g.locks = [];
  g.layout = {};
  g.stock = {};
  g.album = [];
  g.mode = mode;
  g.goalGroups = 5;
  g.target = '炽橙向日葵';
  g.budget = 5;
  g.rules = {
    ...g.rules,
    diagonal: true,
    distance: 1,
    spawn: 'both',
    eligible: ['plant'],
    limit: null,
    isolate: false,
    community: true,
  };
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

function coord(key: string): [number, number] {
  const [x, y] = key.split(',').map(Number) as [number, number];
  return [x, y];
}

function rowString(layout: Layout, field: Field, y: number): string {
  let out = '';
  for (let x = field.x; x < field.x + field.w; x += 1) {
    const pl = layout[`${x},${y}`];
    if (!pl) out += '.';
    else {
      const sp = speciesOf(pl.id);
      out += sp === '向日葵' ? pl.id.slice(0, 1) : pl.id.slice(0, 1);
    }
  }
  return out;
}

describe('横排连续种植模板与繁育判定', () => {
  it('8 株同色成熟亲本横排为 4 组，连续种植且不重复使用亲本', () => {
    const f = makeField('f', '向日葵田', 1, 1, 17, 4, makePolicy(['向日葵']));
    const g = garden(f, 'target');
    g.target = '奶黄向日葵';
    putStock(g, '绿向日葵', 'plant', 8);
    const plan = planGarden(g, 'initial')[0]!;
    expect(plan.groups).toHaveLength(4);
    expect(plan.groups.every((grp) => grp.child === '奶黄向日葵')).toBe(true);
    const plants = Object.entries(plan.layout).map(([k, pl]) => ({ ...coord(k), id: pl.id }));
    expect(plants).toHaveLength(8);
    expect(plants.every((p) => p.id === '绿向日葵')).toBe(true);
    // 同一奇数行连续 8 格，偶数行留空。
    const ys = new Set(plants.map((p) => p[1]));
    expect(ys.size).toBe(1);
    const y = [...ys][0]!;
    expect((y - f.y) % 2).toBe(0);
    const xs = plants.map((p) => p[0]).sort((a, b) => a - b);
    for (let i = 0; i < 8; i += 1) expect(xs[i]).toBe(f.x + i);
    expect(Object.keys(plan.layout).filter((k) => (coord(k)[1] - f.y) % 2 !== 0)).toHaveLength(0);
    const usedParents = new Set<string>();
    const usedSpaces = new Set<string>();
    for (const grp of plan.groups) {
      for (const p of [grp.a, grp.b]) {
        expect(usedParents.has(p)).toBe(false);
        usedParents.add(p);
      }
      expect(usedSpaces.has(grp.space)).toBe(false);
      usedSpaces.add(grp.space);
      expect(plan.layout[grp.space]).toBeUndefined();
    }
    expect(currentGroups({ ...g, layout: plan.layout })).toHaveLength(4);
  });

  it('ABABABAB 横排为 4 组，杂交双亲严格交替且不复用亲本', () => {
    const f = makeField('f', '向日葵田', 1, 1, 17, 4, makePolicy(['向日葵']));
    const g = garden(f, 'target');
    g.target = '炽橙向日葵';
    putStock(g, '红向日葵', 'plant', 4);
    putStock(g, '黄向日葵', 'plant', 4);
    const plan = planGarden(g, 'initial')[0]!;
    expect(plan.groups).toHaveLength(4);
    expect(plan.groups.every((grp) => grp.child === '炽橙向日葵')).toBe(true);
    const y = f.y;
    const row = Array.from({ length: 8 }, (_, i) => plan.layout[`${f.x + i},${y}`]?.id ?? '');
    expect(row.filter((id) => id === '红向日葵')).toHaveLength(4);
    expect(row.filter((id) => id === '黄向日葵')).toHaveLength(4);
    for (let i = 1; i < row.length; i += 1) expect(row[i]).not.toBe(row[i - 1]);
    expect(Object.keys(plan.layout)).toHaveLength(8);
    expect(currentGroups({ ...g, layout: plan.layout })).toHaveLength(4);
    expect(pendingGroups({ ...g, layout: plan.layout }, currentGroups({ ...g, layout: plan.layout }))).toEqual([]);
  });

  it('上排 AAAA、空一行、下排 BBBB：异色杂交为 0 组', () => {
    const f = makeField('f', '向日葵田', 1, 1, 17, 5, makePolicy(['向日葵']));
    const g = garden(f, 'target');
    g.target = '炽橙向日葵';
    for (let i = 0; i < 4; i += 1) putPlant(g, `${f.x + i},${f.y}`, '红向日葵');
    for (let i = 0; i < 4; i += 1) putPlant(g, `${f.x + i},${f.y + 2}`, '黄向日葵');
    expect(currentGroups(g)).toEqual([]);
    expect(pendingGroups(g)).toEqual([]);
  });

  it('5 组杂交需求使用 5 株 A 和 5 株 B，按 ABAB 连续排列', () => {
    const f = makeField('f', '向日葵田', 1, 1, 17, 4, makePolicy(['向日葵']));
    const g = garden(f, 'target');
    g.target = '炽橙向日葵';
    putStock(g, '红向日葵', 'plant', 5);
    putStock(g, '黄向日葵', 'plant', 5);
    const plan = planGarden(g, 'initial')[0]!;
    expect(plan.groups).toHaveLength(5);
    const ids = Object.values(plan.layout).map((p) => p.id);
    expect(ids.filter((id) => id === '红向日葵')).toHaveLength(5);
    expect(ids.filter((id) => id === '黄向日葵')).toHaveLength(5);
    expect(Object.keys(plan.layout)).toHaveLength(10);
    let nonHorizontal = 0;
    for (const grp of plan.groups) {
      const [ax, ay] = coord(grp.a);
      const [bx, by] = coord(grp.b);
      if (ay !== by || Math.abs(ax - bx) !== 1) nonHorizontal += 1;
    }
    expect(nonHorizontal).toBe(0);
    expect(currentGroups({ ...g, layout: plan.layout })).toHaveLength(5);
  });

  it('每组亲本和繁育位独占，当前组与等待开花组也不重复占用', () => {
    const f = makeField('f', '向日葵田', 1, 1, 21, 5, makePolicy(['向日葵']));
    const g = garden(f, 'balanced');
    g.album = ['红向日葵', '黄向日葵', '绿向日葵', '炽橙向日葵', '淡粉向日葵'];
    g.mode = 'balanced';
    g.goalGroups = 5;
    putStock(g, '绿向日葵', 'plant', 4);
    putStock(g, '绿向日葵', 'bud', 4);
    const plan = planGarden(g, 'initial')[0]!;
    const applied = applyPlan(g, plan);
    const cur = currentGroups(applied);
    const pend = pendingGroups(applied, cur);
    expect(cur.length).toBeGreaterThan(0);
    expect(pend.length).toBeGreaterThan(0);
    const all: Group[] = [...plan.groups, ...pend];
    const parents = new Set<string>();
    const spaces = new Set<string>();
    for (const grp of all) {
      for (const p of [grp.a, grp.b]) {
        expect(parents.has(p)).toBe(false);
        parents.add(p);
      }
      expect(spaces.has(grp.space)).toBe(false);
      spaces.add(grp.space);
      expect(applied.layout[grp.space]).toBeUndefined();
      const [ax, ay] = coord(grp.a);
      const [bx, by] = coord(grp.b);
      if (ay === by && Math.abs(ax - bx) === 1) {
        const [sx, sy] = coord(grp.space);
        expect(Math.max(Math.abs(sx - ax), Math.abs(sy - ay))).toBe(1);
        expect(Math.max(Math.abs(sx - bx), Math.abs(sy - by))).toBe(1);
      }
    }
    expect(plan.groups.every((grp) => plan.layout[grp.a]?.stage === 'plant' && plan.layout[grp.b]?.stage === 'plant')).toBe(true);
    expect(pend.every((grp) => plan.layout[grp.a]?.stage === 'bud' || plan.layout[grp.b]?.stage === 'bud')).toBe(true);
  });

  it('同品种不同配方之间至少留一列空格，多配方按 ABAB.CCCC 分隔且无相邻干扰', () => {
    const f = makeField('f', '百合田', 1, 1, 17, 4, makePolicy(['百合']));
    const g = garden(f, 'balanced');
    // 青百合自交产紫霞 + 白百合×黄百合产灿黄，同属百合。
    putStock(g, '青百合', 'plant', 4);
    putStock(g, '白百合', 'plant', 2);
    putStock(g, '黄百合', 'plant', 2);
    const plan = planGarden(g, 'initial')[0]!;
    expect(plan.groups).toHaveLength(4);
    const recipeAt = new Map<string, string>();
    for (const grp of plan.groups) {
      const pa = plan.layout[grp.a];
      const pb = plan.layout[grp.b];
      if (!pa || !pb) continue;
      const key = recipeKey(pa.id, pb.id, grp.child);
      recipeAt.set(grp.a, key);
      recipeAt.set(grp.b, key);
    }
    expect(new Set(recipeAt.values()).size).toBe(2);
    for (const key of Object.keys(plan.layout)) {
      const [x, y] = coord(key);
      expect((y - f.y) % 2).toBe(0);
      const right = `${x + 1},${y}`;
      if (!plan.layout[right]) continue;
      expect(recipeAt.get(key)).toBe(recipeAt.get(right));
    }
    // 同一行中两个配方的 4 株各自连续，中间至少隔 1 个空列。
    const rows = new Map<number, Array<{ x: number; recipe: string }>>();
    for (const [key, recipe] of recipeAt) {
      const [x, y] = coord(key);
      const list = rows.get(y) ?? [];
      list.push({ x, recipe });
      rows.set(y, list);
    }
    for (const list of rows.values()) {
      list.sort((a, b) => a.x - b.x);
      for (let i = 1; i < list.length; i += 1) {
        const prev = list[i - 1]!;
        const cur = list[i]!;
        if (prev.recipe === cur.recipe) continue;
        expect(cur.x - prev.x).toBeGreaterThanOrEqual(2);
      }
    }
    // 自交块同色连续；杂交块双亲严格交替。
    const selfCols = [...recipeAt.entries()]
      .filter(([, r]) => r.includes('紫霞百合'))
      .map(([k]) => k)
      .sort((a, b) => coord(a)[0] - coord(b)[0]);
    expect(selfCols).toHaveLength(4);
    expect(new Set(selfCols.map((k) => plan.layout[k]?.id)).size).toBe(1);
    const crossCols = [...recipeAt.entries()]
      .filter(([, r]) => r.includes('灿黄百合'))
      .map(([k]) => k)
      .sort((a, b) => coord(a)[0] - coord(b)[0]);
    expect(crossCols).toHaveLength(4);
    for (let i = 1; i < crossCols.length; i += 1) {
      expect(plan.layout[crossCols[i]!]?.id).not.toBe(plan.layout[crossCols[i - 1]!]?.id);
    }
    const applied = applyPlan(g, plan);
    const cur = currentGroups(applied);
    expect(cur).toHaveLength(plan.groups.length);
    expect(cur.every((grp) => grp.child === '紫霞百合' || grp.child === '灿黄百合')).toBe(true);
  });

  it('正确布局上的每日建议仅做局部补种/调整，并继续遵守横排与奇数行模板', () => {
    const f = makeField('f', '向日葵田', 1, 1, 17, 4, makePolicy(['向日葵']));
    const g = garden(f, 'target');
    g.target = '炽橙向日葵';
    g.budget = 5;
    putStock(g, '红向日葵', 'plant', 5);
    putStock(g, '黄向日葵', 'plant', 5);
    const plan = planGarden(g, 'initial')[0]!;
    const clean = applyPlan(g, plan);
    putStock(clean, '红向日葵', 'plant', 1);
    putStock(clean, '黄向日葵', 'plant', 1);
    const daily = planGarden(clean, 'daily')[0]!;
    expect(daily.steps.length).toBeGreaterThan(0);
    expect(daily.groups).toHaveLength(6);
    for (const grp of daily.groups) {
      const [ax, ay] = coord(grp.a);
      const [bx, by] = coord(grp.b);
      expect(ay).toBe(by);
      expect(Math.abs(ax - bx)).toBe(1);
    }
    for (const key of Object.keys(daily.layout)) {
      const [x, y] = coord(key);
      expect((y - f.y) % 2).toBe(0);
      void x;
    }
    expect(currentGroups({ ...clean, layout: daily.layout })).toHaveLength(6);
    expect(() => applyPlan(clean, daily)).not.toThrow();
  });

  it('尽可能安排全部成熟花株与花苞下地，图鉴完成和达到目标组数不限制继续种植', () => {
    const f = makeField('f', '向日葵田', 1, 1, 21, 4, makePolicy(['向日葵']));
    const g = garden(f, 'balanced');
    g.album = ['红向日葵', '黄向日葵', '绿向日葵', '炽橙向日葵', '奶黄向日葵', '淡粉向日葵'];
    putStock(g, '红向日葵', 'plant', 6);
    putStock(g, '黄向日葵', 'plant', 6);
    putStock(g, '绿向日葵', 'plant', 10);
    putStock(g, '绿向日葵', 'bud', 2);
    const plan = planGarden(g, 'initial')[0]!;
    expect(Object.keys(plan.layout)).toHaveLength(24);
    expect(plan.steps.filter((st) => st.kind === 'add')).toHaveLength(24);
    expect(plan.steps.some((st) => st.kind === 'remove' || st.kind === 'move')).toBe(false);
    // 红×黄→炽橙 6 组，绿自交 5 组 + 2 个花苞作为额外库存继续下地。
    expect(plan.groups.filter((x) => x.child === '炽橙向日葵').length).toBe(6);
    expect(plan.groups.filter((x) => x.child === '奶黄向日葵').length).toBe(5);
    const applied = applyPlan(g, plan);
    expect(Object.values(applied.layout).filter((p) => p.stage === 'bud')).toHaveLength(2);
    expect(currentGroups(applied).length).toBe(11);
    expect(Object.values(applied.stock).reduce((n, r) => n + r.seed + r.seedling + r.bud + r.plant, 0)).toBe(0);
  });

  it('预览、确认后的实际布局与统计一致', () => {
    const f = makeField('f', '向日葵田', 1, 1, 17, 4, makePolicy(['向日葵']));
    const g = garden(f, 'target');
    g.target = '炽橙向日葵';
    putStock(g, '红向日葵', 'plant', 4);
    putStock(g, '黄向日葵', 'plant', 4);
    putPlant(g, '1,2', '红向日葵');
    const plan = planGarden(g, 'initial')[0]!;
    const draft = { ...g, layout: plan.layout };
    const preview = inspectGarden(g, plan);
    const previewCur = currentGroups(draft);
    expect(preview.groups.length).toBe(plan.groups.length);
    expect(previewCur.length).toBe(plan.groups.length);
    expect(preview.pending.length).toBe(pendingGroups(draft, previewCur).length);
    const applied = applyPlan(g, plan);
    expect(applied.layout).toEqual(plan.layout);
    expect(currentGroups(applied).length).toBe(plan.groups.length);
    expect(pendingGroups(applied).length).toBe(preview.pending.length);
    const save = { ...fresh(), garden: g, plans: [plan], selected: 0, checked: plan.steps.map((_, i) => i), planKey: gardenKey(g) };
    const parsed = parseSave(JSON.stringify(save));
    const confirmed = confirmPlan(parsed);
    expect(confirmed.garden.layout).toEqual(plan.layout);
    expect(currentGroups(confirmed.garden).length).toBe(plan.groups.length);
    const todaySnapshot = confirmed.history[confirmed.history.length - 1];
    expect(todaySnapshot?.groups.length).toBe(plan.groups.length);
  });
});
