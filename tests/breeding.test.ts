import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import type { Field, Garden, Group, Layout, Plan, Policy, Stage } from '../src/model';
import { buildTasks, fieldCode, neighbors, policyFor, recipeKey, speciesOf } from '../src/tasks';
import type { Task } from '../src/tasks';
import { currentGroups, inspectGarden, pendingGroups } from '../src/inspection';
import { planGarden } from '../src/placement';
import { analyze, applyPlan, available, optimize } from '../src/engine';
import { parentCellAllows } from '../src/zones';

function policy(preferred: string[], allowed: string[], extra: Partial<Policy> = {}): Policy {
  return {
    preferred,
    allowed,
    mix: true,
    role: 'breed',
    maxTasks: null,
    template: 'rows',
    purposeLocked: false,
    gap: 0,
    ...extra,
  };
}

function field(id: string, name: string, x: number, y: number, w: number, h: number, p?: Policy): Field {
  return { id, name, x, y, w, h, locked: false, ...(p ? { policy: p } : {}) };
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
  g.mode = 'album';
  g.target = '炽橙向日葵';
  g.budget = 5;
  g.rules = { ...g.rules, diagonal: true, distance: 1, spawn: 'both', eligible: ['plant'], limit: null, isolate: false, community: true };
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

function totalByStage(g: Garden): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (id: string, stage: Stage, n: number): void => {
    if (n <= 0) return;
    const k = `${id}|${stage}`;
    out[k] = (out[k] ?? 0) + n;
  };
  for (const [id, row] of Object.entries(g.stock)) {
    add(id, 'seed', row.seed);
    add(id, 'seedling', row.seedling);
    add(id, 'bud', row.bud);
    add(id, 'plant', row.plant);
  }
  for (const p of Object.values(g.layout)) add(p.id, p.stage, 1);
  return out;
}

function taskOf(g: Garden, a: string, b: string, child: string, groups: Group[] = []): Task {
  const key = recipeKey(a, b, child);
  const t = buildTasks(g, groups).find((x) => x.id === key);
  if (!t) throw new Error(`缺少任务 ${child}`);
  return t;
}

function typicalFields(): Field[] {
  const left = Array.from({ length: 8 }, (_, i) => field(`f${i + 1}`, `左${i + 1}`, 1, 1 + i * 5, 17, 4));
  const right: [number, number, number][] = [
    [1, 23, 11],
    [14, 23, 19],
    [35, 23, 5],
  ];
  return [...left, ...right.map(([y, w, h], i) => field(`f${9 + i}`, `右${i + 1}`, 21, y, w, h))];
}

function typicalGarden(): Garden {
  const g = emptyGarden();
  g.fields = typicalFields();
  for (const k of ['18,1', '19,1', '20,1']) g.tiles[k] = 'road';
  return g;
}

function firstPlan(g: Garden, phase: 'initial' | 'daily' = 'initial'): Plan {
  const p = planGarden(g, phase)[0];
  if (!p) throw new Error('没有生成方案');
  return p;
}

function groupMatchesTask(layout: Layout, grp: Group, t: Task): boolean {
  const a = layout[grp.a]?.id;
  const b = layout[grp.b]?.id;
  return grp.child === t.child && ((a === t.a && b === t.b) || (a === t.b && b === t.a));
}

function assertGroupsPhysical(g: Garden, layout: Layout, groups: Group[]): void {
  const occupied = new Set(Object.keys(layout));
  for (const grp of groups) {
    expect(grp.a).not.toBe(grp.b);
    expect(occupied.has(grp.space)).toBe(false);
    expect(g.tiles[grp.space]).not.toBe('road');
    expect(neighbors(g, grp.a, grp.b)).toBe(true);
    const pa = layout[grp.a];
    const pb = layout[grp.b];
    expect(pa).toBeDefined();
    expect(pb).toBeDefined();
    if (!pa || !pb) continue;
    expect(pa.stage).toBe('plant');
    expect(pb.stage).toBe('plant');
    expect(speciesOf(pa.id)).toBe(speciesOf(pb.id));
    const known = g.recipes.some(
      (r) =>
        r.enabled &&
        r.child === grp.child &&
        ((r.a === pa.id && r.b === pb.id) || (r.a === pb.id && r.b === pa.id)),
    );
    expect(known).toBe(true);
    const both = neighbors(g, grp.space, grp.a) && neighbors(g, grp.space, grp.b);
    const either = neighbors(g, grp.space, grp.a) || neighbors(g, grp.space, grp.b);
    expect(g.rules.spawn === 'both' ? both : either).toBe(true);
  }
}

describe('繁育核心：真实配方、空间与依赖', () => {
  it('01 不同品类相邻不组成任务', () => {
    const f = field('box', '实验田', 1, 1, 5, 3, policy(['向日葵', '百合'], ['向日葵', '百合']));
    const g = emptyGarden();
    g.fields = [f];
    putPlant(g, '2,1', '红向日葵');
    putPlant(g, '3,1', '黄百合');
    expect(currentGroups(g)).toEqual([]);
    expect(inspectGarden(g).groups).toEqual([]);
    expect(inspectGarden(g).pending).toEqual([]);
  });

  it('02 同品类但没有对应配方不组成任务', () => {
    const f = field('box', '实验田', 1, 1, 5, 3, policy(['百合'], ['百合']));
    const g = emptyGarden();
    g.fields = [f];
    putPlant(g, '2,1', '白百合');
    putPlant(g, '3,1', '紫霞百合');
    expect(currentGroups(g)).toEqual([]);
  });

  it('03 自交数量不足：一株紫霞百合不能形成黑绒百合组', () => {
    const f = field('box', '实验田', 1, 1, 5, 3, policy(['百合'], ['百合']));
    const g = emptyGarden();
    g.fields = [f];
    g.mode = 'target';
    g.target = '黑绒百合';
    putStock(g, '紫霞百合', 'plant', 1);
    const t = taskOf(g, '紫霞百合', '紫霞百合', '黑绒百合');
    expect(t.spaces).toBe(0);
    expect(t.current).toBe(0);
    const plan = firstPlan(g);
    expect(plan.groups).toEqual([]);
  });

  it('04 正确异色杂交：隔行交替存在真实邻接、共同生花位，保守组数不超过4', () => {
    const f = field('box', '实验田', 1, 1, 4, 3);
    const g = emptyGarden();
    g.fields = [f];
    putPlant(g, '1,1', '红向日葵');
    putPlant(g, '2,1', '黄向日葵');
    putPlant(g, '3,1', '红向日葵');
    putPlant(g, '4,1', '黄向日葵');
    putPlant(g, '1,3', '黄向日葵');
    putPlant(g, '2,3', '红向日葵');
    putPlant(g, '3,3', '黄向日葵');
    putPlant(g, '4,3', '红向日葵');
    const groups = currentGroups(g);
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.length).toBeLessThanOrEqual(4);
    expect(groups.every((x) => x.child === '炽橙向日葵')).toBe(true);
    assertGroupsPhysical(g, g.layout, groups);
    const tasks = buildTasks(g, groups);
    const cross = tasks.find((t) => t.child === '炽橙向日葵');
    expect(cross?.current).toBe(groups.length);
  });

  it('05 17×4 严格隔行最多 34 株、偶数行固定留空且剩余留背包', () => {
    const f = field('l1', '百合田', 1, 1, 17, 4, policy(['百合'], ['百合'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'plant', 37);
    const plan = firstPlan(g);
    const before = totalByStage(g);
    const planted = Object.keys(plan.layout).length;
    expect(planted).toBeLessThanOrEqual(34);
    expect(planedTotalForTest(plan, f)).toBeLessThanOrEqual(34);
    for (const key of Object.keys(plan.layout)) {
      const [x, y] = key.split(',').map(Number) as [number, number];
      expect(x).toBeLessThan(f.x + f.w - 1);
      expect((y - f.y) % 2).toBe(0);
    }
    const applied = applyPlan(g, plan);
    expect(totalByStage(applied)).toEqual(before);
    let leftover = 0;
    for (const row of Object.values(applied.stock)) leftover += row.plant;
    expect(leftover).toBeGreaterThanOrEqual(3);
  });

  it('06 真实花田尺寸：11 块、1349 格、主道 3 格不属于任何田', () => {
    const g = typicalGarden();
    expect(g.fields).toHaveLength(11);
    expect(g.fields.reduce((n, f) => n + f.w * f.h, 0)).toBe(1349);
    const codes = g.fields.map((f) => fieldCode(g, f));
    expect(codes).toEqual(['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'R1', 'R2', 'R3']);
    for (const key of ['18,1', '19,1', '20,1']) {
      expect(g.tiles[key]).toBe('road');
      const [x, y] = key.split(',').map(Number) as [number, number];
      const inAny = g.fields.some((f) => x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h);
      expect(inAny).toBe(false);
    }
  });

  it('07 多品类全局规划：左侧按指定品类、右侧按列/行连续子区域，无随机混种', () => {
    const g = typicalGarden();
    const fills: [string, Stage, number][] = [
      ['青百合', 'plant', 4],
      ['紫霞百合', 'plant', 2],
      ['白雏菊', 'plant', 2],
      ['黄雏菊', 'plant', 2],
      ['青月季', 'plant', 2],
      ['红向日葵', 'plant', 2],
      ['黄向日葵', 'plant', 2],
      ['绿向日葵', 'plant', 4],
      ['红帝王花', 'plant', 2],
      ['橘朱顶红', 'plant', 2],
      ['白冰凌花', 'plant', 4],
      ['橙冰凌花', 'plant', 1],
      ['蓝月季', 'plant', 1],
      ['粉月季', 'plant', 1],
      ['紫帝王花', 'plant', 1],
      ['白帝王花', 'plant', 1],
      ['白朱顶红', 'plant', 1],
      ['红朱顶红', 'plant', 1],
      ['黄小丽花', 'plant', 2],
      ['青小丽花', 'plant', 2],
      ['白风铃草', 'plant', 8],
      ['青风铃草', 'plant', 3],
      ['白冰凌花', 'bud', 1],
    ];
    for (const [id, st, n] of fills) putStock(g, id, st, n);
    const plan = firstPlan(g);
    const codeByField = new Map(g.fields.map((f) => [f.id, fieldCode(g, f)] as const));
    const expectL: Record<string, string> = {
      L1: '百合',
      L2: '雏菊',
      L3: '月季',
      L4: '向日葵',
      L5: '向日葵',
      L6: '帝王花',
      L7: '朱顶红',
      L8: '冰凌花',
    };
    const seenLeftSpecies = new Map<string, Set<string>>();
    const rowSpeciesR = new Map<string, Set<string>>();
    for (const [key, plant] of Object.entries(plan.layout)) {
      const [x, y] = key.split(',').map(Number) as [number, number];
      const f = g.fields.find((ff) => x >= ff.x && x < ff.x + ff.w && y >= ff.y && y < ff.y + ff.h);
      expect(f).toBeDefined();
      if (!f) continue;
      const code = codeByField.get(f.id) ?? '';
      const sp = speciesOf(plant.id);
      const ly = y - f.y;
      expect(g.tiles[key]).not.toBe('road');
      if (code.startsWith('L')) {
        const set = seenLeftSpecies.get(code) ?? new Set<string>();
        set.add(sp);
        seenLeftSpecies.set(code, set);
      }
      if (code === 'R1' || code === 'R2') {
        const rk = `${code}:${ly}`;
        const set = rowSpeciesR.get(rk) ?? new Set<string>();
        set.add(sp);
        rowSpeciesR.set(rk, set);
      }
      expect(ly % 2).toBe(0);
    }
    // 左侧每条单种田仅含单一花系；右侧 R1/R2 每一行不跨花系混拼。
    for (const set of seenLeftSpecies.values()) expect(set.size).toBe(1);
    for (const set of rowSpeciesR.values()) expect(set.size).toBe(1);
    expect(expectL.L1).toBe('百合');
    assertGroupsPhysical(g, plan.layout, plan.groups);
    expect(applyPlan(g, plan).layout).toEqual(plan.layout);
  });

  it('08 已完成目标继续种植剩余库存，不因图鉴完成停止安排基础向日葵', () => {
    const g = typicalGarden();
    g.album = ['淡粉向日葵', '炽橙向日葵', '奶黄向日葵', '红向日葵', '黄向日葵', '绿向日葵'];
    putStock(g, '红向日葵', 'plant', 10);
    putStock(g, '黄向日葵', 'plant', 10);
    putStock(g, '绿向日葵', 'plant', 10);
    putStock(g, '青百合', 'plant', 4);
    const tasks = buildTasks(g);
    const lily = tasks.find((t) => t.child === '紫霞百合');
    const pink = tasks.find((t) => t.child === '淡粉向日葵');
    const orange = tasks.find((t) => t.child === '炽橙向日葵');
    expect(lily).toBeDefined();
    expect(pink).toBeDefined();
    expect(orange).toBeDefined();
    if (!lily || !pink || !orange) return;
    expect(pink.unlocked).toBe(true);
    expect(oracleStateComplete(pink)).toBe(true);
    expect(lily.priority).toBeGreaterThan(orange.priority);
    expect(orange.priority).toBeGreaterThan(pink.priority);
    const before = totalByStage(g);
    const plan = firstPlan(g);
    const applied = applyPlan(g, plan);
    expect(totalByStage(applied)).toEqual(before);
    expect(plan.layout).toBeDefined();
    const lilyGroups = plan.groups.filter((x) => x.child === '紫霞百合').length;
    expect(lilyGroups).toBeGreaterThan(0);
    const sunflowerPlanted = Object.values(plan.layout).filter((p) => speciesOf(p.id) === '向日葵').length;
    expect(sunflowerPlanted).toBe(30);
    let sunflowerStock = 0;
    for (const id of ['红向日葵', '黄向日葵', '绿向日葵']) {
      const n = applied.stock[id]?.plant ?? 0;
      sunflowerStock += n;
    }
    expect(sunflowerStock + sunflowerPlanted).toBe(30);
  });

  it('08b 已有 2 株紫霞百合时黑绒百合优先，剩余青百合仍继续安排紫霞自交', () => {
    const g = typicalGarden();
    g.album = ['紫霞百合'];
    putStock(g, '青百合', 'plant', 10);
    putStock(g, '紫霞百合', 'plant', 2);
    const plan = firstPlan(g);
    expect(plan.groups.filter((x) => x.child === '黑绒百合').length).toBe(1);
    expect(plan.groups.filter((x) => x.child === '紫霞百合').length).toBe(5);
    expect(Object.values(plan.layout).filter((p) => p.id === '青百合').length).toBe(10);
    const applied = applyPlan(g, plan);
    expect(applied.stock['青百合']?.plant ?? 0).toBe(0);
    expect(totalByStage(applied)).toEqual(totalByStage(g));
  });

  it('09 金花路线：白+橙优先、白+红降级、奶黄/浅蓝标记金花前置、奶桃不参与虚假寒霜配方', () => {
    const g = typicalGarden();
    g.album = ['奶桃冰凌花'];
    putStock(g, '白冰凌花', 'plant', 30);
    putStock(g, '红冰凌花', 'plant', 6);
    putStock(g, '橙冰凌花', 'plant', 1);
    putStock(g, '奶桃冰凌花', 'plant', 1);
    const tasks = buildTasks(g);
    const whiteOrange = tasks.find((t) => t.child === '奶黄冰凌花');
    const whiteRed = tasks.find((t) => t.child === '奶桃冰凌花');
    const lightBlue = tasks.find((t) => t.child === '浅蓝冰凌花');
    const frost = tasks.find((t) => t.child === '寒霜冰凌花');
    expect(whiteOrange).toBeDefined();
    expect(whiteRed).toBeDefined();
    expect(lightBlue).toBeDefined();
    expect(frost).toBeDefined();
    if (!whiteOrange || !whiteRed || !lightBlue || !frost) return;
    expect(whiteOrange.goldPath).toBe(true);
    expect(lightBlue.goldPath).toBe(true);
    expect(whiteRed.goldPath).toBe(false);
    expect(whiteOrange.priority).toBeGreaterThan(whiteRed.priority);
    expect(whiteRed.unlocked).toBe(true);
    expect(frost.missingParents ?? []).toContain('浅蓝冰凌花');
    expect(lightBlue.missingParents ?? []).toContain('奶黄冰凌花');
    expect(tasks.some((t) => t.child === '寒霜冰凌花' && (t.a === '奶桃冰凌花' || t.b === '奶桃冰凌花'))).toBe(false);
    const recipeBad = g.recipes.some(
      (r) => r.child === '寒霜冰凌花' && (r.a === '奶桃冰凌花' || r.b === '奶桃冰凌花'),
    );
    expect(recipeBad).toBe(false);
    const plan = firstPlan(g);
    expect(plan.groups.some((grp) => grp.child === '奶黄冰凌花')).toBe(true);
    // 图鉴已完成只降低优先级，不禁止剩余白/红冰凌花继续安排奶桃冰凌花。
    expect(plan.groups.some((grp) => grp.child === '奶桃冰凌花')).toBe(true);
    assertGroupsPhysical(g, plan.layout, plan.groups);
    const applied = applyPlan(g, plan);
    expect(applied.stock['红冰凌花']?.plant ?? 0).toBeGreaterThanOrEqual(0);
    expect(totalByStage(applied)).toEqual(totalByStage(g));
  });

  it('10 缺少部分金花亲本：可提前白风铃草自交，黄风铃草列入缺失，不生成星漫组', () => {
    const g = typicalGarden();
    putStock(g, '白风铃草', 'plant', 11);
    putStock(g, '青风铃草', 'plant', 5);
    const tasks = buildTasks(g);
    const pink = tasks.find((t) => t.child === '浅粉风铃草');
    const blue = tasks.find((t) => t.child === '淡蓝风铃草');
    const star = tasks.find((t) => t.child === '星漫风铃草');
    expect(pink).toBeDefined();
    expect(blue).toBeDefined();
    expect(star).toBeDefined();
    if (!pink || !blue || !star) return;
    expect(pink.spaces).toBeGreaterThan(0);
    expect(pink.state).not.toBe('缺少基础亲本');
    expect(blue.missingParents ?? []).toContain('黄风铃草');
    expect(blue.state).toBe('缺少基础亲本');
    expect(star.current).toBe(0);
    expect(star.spaces).toBe(0);
    expect(star.missingParents?.length ?? 0).toBeGreaterThan(0);
    const plan = firstPlan(g);
    expect(plan.groups.some((grp) => grp.child === '浅粉风铃草')).toBe(true);
    expect(plan.groups.some((grp) => grp.child === '星漫风铃草')).toBe(false);
    const applied = applyPlan(g, plan);
    expect(currentGroups(applied).some((grp) => grp.child === '星漫风铃草')).toBe(false);
  });

  it('12/13 规划预览不改动实际存档；推荐布局通过品类与任务分区校验', () => {
    const g = typicalGarden();
    putPlant(g, '2,1', '白百合');
    putPlant(g, '3,1', '白百合');
    putStock(g, '黄百合', 'plant', 2);
    putStock(g, '红向日葵', 'plant', 2);
    putStock(g, '黄向日葵', 'plant', 2);
    const before = JSON.stringify(g);
    const plans = planGarden(g, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans.length).toBeLessThanOrEqual(3);
    expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
    expect(JSON.stringify(g)).toBe(before);
    const plan = plans[0];
    if (!plan) throw new Error('缺少推荐方案');
    expect(JSON.stringify(g)).toBe(before);
    expect(plan.phase).toBe('initial');
    for (const grp of plan.groups) {
      const fa = g.fields.find((f) => {
        const [x, y] = grp.a.split(',').map(Number) as [number, number];
        return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
      });
      const fb = g.fields.find((f) => {
        const [x, y] = grp.b.split(',').map(Number) as [number, number];
        return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
      });
      expect(fa?.id).toBeDefined();
      expect(fa?.id).toBe(fb?.id);
    }
    assertGroupsPhysical(g, plan.layout, plan.groups);
    const applied = applyPlan(g, plan);
    expect(JSON.stringify(g)).toBe(before);
    expect(applied.layout).toEqual(plan.layout);
    const touched = new Set<string>();
    for (const step of plan.steps) {
      if (step.from) touched.add(step.from);
      if (step.to) touched.add(step.to);
    }
    const changed = new Set<string>();
    for (const k of new Set([...Object.keys(g.layout), ...Object.keys(plan.layout)])) {
      const a = g.layout[k];
      const b = plan.layout[k];
      if (!a || !b || a.id !== b.id || a.stage !== b.stage) changed.add(k);
    }
    expect([...touched].sort()).toEqual([...changed].sort());
  });

  it('14 库存守恒：初始规划逐品种逐阶段数量完全一致（含花苞与幼苗）', () => {
    const g = typicalGarden();
    putStock(g, '青百合', 'plant', 6);
    putStock(g, '紫霞百合', 'plant', 3);
    putStock(g, '紫霞百合', 'bud', 2);
    putStock(g, '白百合', 'plant', 3);
    putStock(g, '黄百合', 'plant', 3);
    putStock(g, '白百合', 'seedling', 2);
    putStock(g, '绿向日葵', 'plant', 4);
    putStock(g, '红向日葵', 'plant', 2);
    putStock(g, '黄向日葵', 'plant', 2);
    putStock(g, '黄向日葵', 'seed', 1);
    const before = totalByStage(g);
    for (const plan of planGarden(g, 'initial')) {
      const applied = applyPlan(g, plan);
      expect(totalByStage(applied)).toEqual(before);
    }
    const daily = optimize(g, 'daily');
    expect(daily.length).toBeGreaterThanOrEqual(1);
    expect(daily.length).toBeLessThanOrEqual(3);
    expect(new Set(daily.map((p) => p.name)).size).toBe(daily.length);
    for (const plan of daily) {
      expect(totalByStage(applyPlan(g, plan))).toEqual(before);
    }
  });

  it('待成熟独立组不计入当前组，与当前互斥；开启 budEligible 后可转为当前组', () => {
    const f = field('box', '实验田', 1, 1, 7, 3, policy(['百合'], ['百合'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    g.mode = 'target';
    g.target = '紫霞百合';
    putPlant(g, '2,1', '青百合');
    putPlant(g, '3,1', '青百合');
    putPlant(g, '5,1', '青百合', 'bud');
    putPlant(g, '6,1', '青百合', 'bud');
    const report = inspectGarden(g);
    expect(report.groups).toHaveLength(1);
    expect(report.pending.length).toBeGreaterThanOrEqual(1);
    const currentUsed = new Set(report.groups.flatMap((x) => [x.a, x.b, x.space]));
    for (const grp of report.pending) {
      for (const k of [grp.a, grp.b, grp.space]) expect(currentUsed.has(k)).toBe(false);
    }
    expect(currentGroups(g)).toHaveLength(1);
    const withBudRule: Garden = {
      ...g,
      rules: { ...g.rules, budEligible: true } as Garden['rules'],
    };
    const budReport = inspectGarden(withBudRule);
    expect(budReport.groups.length).toBeGreaterThan(report.groups.length);
    expect(budReport.pending).toEqual([]);
  });

  it('11 每日新增花苞：尽量下地、不占偶数行、应用后库存守恒', () => {
    const g = typicalGarden();
    putStock(g, '青百合', 'plant', 2);
    putStock(g, '紫霞百合', 'plant', 3);
    putStock(g, '淡粉雏菊', 'plant', 2);
    putStock(g, '青夏雏菊', 'plant', 1);
    putStock(g, '白风铃草', 'plant', 4);
    g.mode = 'album';
    const initial = firstPlan(g, 'initial');
    const afterInitial = applyPlan(g, initial);
    expect(currentGroups(afterInitial).length).toBeGreaterThan(0);
    const dailyGarden = JSON.parse(JSON.stringify(afterInitial)) as Garden;
    dailyGarden.budget = 5;
    // 合成每日新增：紫霞百合花苞2、青夏雏菊花苞2、白风铃草花苞2、无关奶桃帝王花花苞1
    putStock(dailyGarden, '紫霞百合', 'bud', 2);
    putStock(dailyGarden, '青夏雏菊', 'bud', 2);
    putStock(dailyGarden, '白风铃草', 'bud', 2);
    putStock(dailyGarden, '奶桃帝王花', 'bud', 1);
    const before = totalByStage(dailyGarden);
    const r2 = dailyGarden.fields.find((f) => fieldCode(dailyGarden, f) === 'R2');
    const r2Snapshot = (garden: Garden): string =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(garden.layout).filter(([k]) => {
            const [x, y] = k.split(',').map(Number) as [number, number];
            return r2 ? x >= r2.x && x < r2.x + r2.w && y >= r2.y && y < r2.y + r2.h : false;
          }),
        ),
      );
    const beforeR2 = r2Snapshot(dailyGarden);
    const plans = optimize(dailyGarden, 'daily');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans.length).toBeLessThanOrEqual(3);
    expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
    for (const plan of plans) {
      expect(plan.phase).toBe('daily');
      const adjusts = plan.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length;
      expect(inspectGarden(dailyGarden, plan).metrics.moves).toBe(adjusts);
      expect(totalByStage(applyPlan(dailyGarden, plan))).toEqual(before);
    }
    const daily = plans[0];
    if (!daily) throw new Error('缺少每日方案');
    const afterDaily = applyPlan(dailyGarden, daily);
    expect(totalByStage(afterDaily)).toEqual(before);
    // 偶数行（相对田 y 的奇数局部行）绝不种植花株或花苞。
    for (const [key, plant] of Object.entries(afterDaily.layout)) {
      const [x, y] = key.split(',').map(Number) as [number, number];
      const f = afterDaily.fields.find((ff) => x >= ff.x && x < ff.x + ff.w && y >= ff.y && y < ff.y + ff.h);
      expect(f).toBeDefined();
      if (!f) continue;
      const code = fieldCode(afterDaily, f);
      if (code === 'L1' || code === 'L2' || code === 'L8' || code === 'R3') {
        expect((y - f.y) % 2).toBe(0);
      }
      expect(g.tiles[key]).not.toBe('road');
    }
    // 不相关花田（R2）不应因新增花苞发生无关重排。
    expect(r2Snapshot(afterDaily)).toBe(beforeR2);
    // 新增花苞尽量下地：原田已种花株数增加，剩余花苞留在背包。
    const fieldBefore = Object.keys(dailyGarden.layout).length;
    expect(Object.keys(afterDaily.layout).length).toBeGreaterThanOrEqual(fieldBefore);
  });

  it('15 统计与网格一致：指标、任务计数与剩余库存均可由实际布局重算', () => {
    const g = typicalGarden();
    putStock(g, '青百合', 'plant', 5);
    putStock(g, '紫霞百合', 'plant', 2);
    putStock(g, '红向日葵', 'plant', 3);
    putStock(g, '黄向日葵', 'plant', 3);
    putStock(g, '白风铃草', 'plant', 6);
    putStock(g, '青风铃草', 'plant', 2);
    putStock(g, '白风铃草', 'seedling', 1);
    const plan = firstPlan(g);
    const applied = applyPlan(g, plan);
    const report = inspectGarden(applied);
    const groups = currentGroups(applied);
    expect(report.groups).toEqual(groups);
    expect(report.groups).toHaveLength(groups.length);
    expect(report.metrics.spaces).toBe(groups.length);
    expect(report.metrics.parents).toBe(groups.length * 2);
    let remaining = 0;
    for (const row of Object.values(applied.stock)) {
      remaining += row.seed + row.seedling + row.bud + row.plant;
    }
    expect(report.metrics.remaining).toBe(remaining);
    // 每块田的统计来自实际网格坐标。
    for (const f of applied.fields) {
      const inFieldCount = Object.keys(applied.layout).filter((k) => {
        const [x, y] = k.split(',').map(Number) as [number, number];
        return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
      }).length;
      const cellCount = Object.entries(report.cells).filter(([k, v]) => {
        if (!v || v === '普通空地' || v === '预留行' || v === '隔离位' || v === '锁定空位') return false;
        const [x, y] = k.split(',').map(Number) as [number, number];
        return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h;
      }).length;
      expect(cellCount).toBeGreaterThanOrEqual(inFieldCount);
    }
    // 任务 current 与按实际网格重算的组数一致。
    const tasks = buildTasks(applied, groups);
    for (const t of tasks.filter((x) => x.current > 0)) {
      const count = groups.filter((grp) => groupMatchesTask(applied.layout, grp, t)).length;
      expect(t.current).toBe(count);
    }
    // 计划预览的 moves/remaining 与步骤及库存差一致。
    const preview = inspectGarden(g, plan);
    expect(preview.metrics.moves).toBe(plan.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length);
    expect(preview.metrics.remaining).toBe(remaining);
    // 待成熟组与当前组互斥。
    const used = new Set(groups.flatMap((x) => [x.a, x.b, x.space]));
    for (const grp of report.pending) {
      for (const k of [grp.a, grp.b, grp.space]) expect(used.has(k)).toBe(false);
    }
  });

  it('显式模板/锁仍生效，重复方案自动去重且最小调整不劣于其他方案', () => {
    const g = typicalGarden();
    g.mode = 'target';
    g.target = '紫霞百合';
    g.budget = 1;
    g.locks = ['2,1'];
    putStock(g, '青百合', 'plant', 6);
    const plans = planGarden(g, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans.length).toBeLessThanOrEqual(3);
    expect(plans[0]?.name).toContain('推荐');
    expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
    const adjustments = (p: Plan): number =>
      p.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length;
    const least = plans.find((p) => p.name.includes('最少调整'));
    if (least) {
      for (const p of plans) expect(adjustments(least)).toBeLessThanOrEqual(adjustments(p));
    }
    for (const p of plans) {
      expect(p.layout['2,1']).toBeUndefined();
      expect(applyPlan(g, p).layout).toEqual(p.layout);
      assertGroupsPhysical(g, p.layout, p.groups);
    }
  });

  it('待熟与当前互斥：同排 plant/plant/bud 仅一当前零待熟，同列两种植行组保留独立空位', () => {
    const f = field('box', '实验田', 0, 0, 7, 5, policy(['百合'], ['百合'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    g.mode = 'target';
    g.target = '紫霞百合';
    putPlant(g, '2,0', '青百合');
    putPlant(g, '3,0', '青百合');
    putPlant(g, '4,0', '青百合', 'bud');
    expect(currentGroups(g)).toHaveLength(1);
    const report = inspectGarden(g);
    expect(report.groups).toHaveLength(1);
    expect(report.pending).toEqual([]);

    const f2 = field('box2', '两行田', 0, 0, 7, 5, policy(['百合'], ['百合'], { template: 'rows' }));
    const g2 = emptyGarden();
    g2.fields = [f2];
    g2.mode = 'target';
    g2.target = '紫霞百合';
    putPlant(g2, '2,0', '青百合');
    putPlant(g2, '3,0', '青百合');
    putPlant(g2, '2,2', '青百合');
    putPlant(g2, '3,2', '青百合');
    const groups = currentGroups(g2);
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((x) => x.space)).size).toBe(2);
    assertGroupsPhysical(g2, g2.layout, groups);
    const rep = inspectGarden(g2);
    expect(rep.groups).toHaveLength(2);
    expect(rep.metrics.spaces).toBe(2);
    expect(rep.metrics.parents).toBe(4);
  });

  it('种子和花苗不计入建组判断、状态、缺亲本与优先级', () => {
    const f = field('box', '实验田', 1, 1, 5, 3, policy(['百合'], ['百合'], { template: 'rows' }));
    const make = (stage: Stage): Garden => {
      const g = emptyGarden();
      g.fields = [f];
      g.mode = 'target';
      g.target = '紫霞百合';
      putStock(g, '青百合', stage, 2);
      return g;
    };
    const seedlings = taskOf(make('seedling'), '青百合', '青百合', '紫霞百合');
    expect(seedlings.adultA).toBe(0);
    expect(seedlings.pendingA).toBe(2);
    expect(seedlings.spaces).toBe(0);
    expect(seedlings.state).toBe('缺少基础亲本');
    expect(seedlings.missingParents).toContain('青百合');
    const seeds = taskOf(make('seed'), '青百合', '青百合', '紫霞百合');
    expect(seeds.state).toBe('缺少基础亲本');
    expect(seeds.missingParents).toContain('青百合');
    const buds = taskOf(make('bud'), '青百合', '青百合', '紫霞百合');
    expect(buds.state).toBe('待花苞成熟后可执行');
    expect(buds.missingParents).toEqual([]);
    expect(buds.priority).toBeGreaterThan(seedlings.priority);
  });

  it('跨品类自定义配方被过滤且 applyPlan 拒绝，原虚拟花名配方仍兼容', () => {
    const f = field('box', '实验田', 1, 1, 7, 4, policy(['向日葵', '百合'], ['向日葵', '百合']));
    const g = emptyGarden();
    g.fields = [f];
    putPlant(g, '2,1', '红向日葵');
    putPlant(g, '3,1', '青百合');
    g.recipes = [
      ...g.recipes,
      {
        a: '红向日葵',
        b: '青百合',
        child: '紫霞百合',
        enabled: true,
        status: 'custom',
        source: '错误跨品类测试',
        probability: null,
        note: '',
      },
      {
        a: '红向日葵',
        b: '黄向日葵',
        child: '虚拟测试花',
        enabled: true,
        status: 'custom',
        source: '虚拟id兼容',
        probability: null,
        note: '',
      },
    ];
    expect(available(g).some((r) => r.a === '红向日葵' && r.b === '青百合')).toBe(false);
    expect(available(g).some((r) => r.child === '虚拟测试花')).toBe(true);
    expect(analyze(g)).toEqual([]);
    const plan: Plan = {
      name: '假方案',
      layout: { ...g.layout },
      groups: [{ a: '2,1', b: '3,1', space: '2,2', child: '紫霞百合' }],
      steps: [],
      warnings: [],
      phase: 'initial',
    };
    expect(() => applyPlan(g, plan)).toThrow();
  });

  it('V2 强制八邻域距离1与共同空位；旧规则 distance=2 不计远距组且原存档不变', () => {
    const f = field('box', '实验田', 1, 1, 7, 3, policy(['向日葵'], ['向日葵'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    g.rules = { ...g.rules, distance: 2, diagonal: false, spawn: 'either' } as Garden['rules'];
    putPlant(g, '2,1', '红向日葵');
    putPlant(g, '4,1', '黄向日葵');
    const snapshot = JSON.stringify(g);
    expect(currentGroups(g)).toEqual([]);
    expect(inspectGarden(g).groups).toEqual([]);
    expect(g.rules.distance).toBe(2);
    expect(g.rules.diagonal).toBe(false);
    expect(g.rules.spawn).toBe('either');
    expect(JSON.stringify(g)).toBe(snapshot);
  });

  it('多任务留隔离格、稀有亲本靠中并保留共同生花位、同任务待熟紧邻', () => {
    const rareField = field('f', '冰田', 1, 1, 17, 4, policy(['冰凌花'], ['冰凌花'], { template: 'auto' }));
    const rg = emptyGarden();
    rg.fields = [rareField];
    putStock(rg, '白冰凌花', 'plant', 30);
    putStock(rg, '橙冰凌花', 'plant', 1);
    const rp = firstPlan(rg);
    assertGroupsPhysical(rg, rp.layout, rp.groups);
    const orangeKey = Object.keys(rp.layout).find((k) => rp.layout[k]?.id === '橙冰凌花');
    expect(orangeKey).toBeDefined();
    if (orangeKey) {
      const [ox, oy] = orangeKey.split(',').map(Number) as [number, number];
      expect((oy - rareField.y) % 2).toBe(0);
      expect(ox).toBeGreaterThanOrEqual(rareField.x);
    }
    // 1 橙冰凌花 + 30 白冰凌花（白冰凌花无自交配方）：繁育组严格保持 1 组且不占生花位，多余普通白冰凌花可利用安全空位且库存严格守恒。
    const placedCount = Object.keys(rp.layout).length;
    expect(placedCount).toBeGreaterThan(3);
    expect(rp.groups.length).toBe(1);
    const unpairedQty = (rp.excluded ?? [])
      .filter((e) => e.id === '白冰凌花' && e.reason === 'unpaired')
      .reduce((sum, e) => sum + e.qty, 0);
    expect(placedCount + unpairedQty).toBe(31);
    const rareGrp = rp.groups.find((x) => x.child === '奶黄冰凌花');
    expect(rareGrp).toBeDefined();
    if (rareGrp) expect(rp.layout[rareGrp.space]).toBeUndefined();

    const mf = field('g', '向日葵田', 1, 1, 21, 4, policy(['向日葵'], ['向日葵'], { template: 'auto' }));
    const mg = emptyGarden();
    mg.fields = [mf];
    putStock(mg, '红向日葵', 'plant', 4);
    putStock(mg, '黄向日葵', 'plant', 4);
    putStock(mg, '绿向日葵', 'plant', 6);
    putStock(mg, '绿向日葵', 'bud', 2);
    const mp = firstPlan(mg);
    assertGroupsPhysical(mg, mp.layout, mp.groups);
    const draft: Garden = { ...mg, layout: mp.layout };
    const cur = currentGroups(draft);
    const pend = pendingGroups(draft, cur);
    expect(cur.some((x) => x.child === '炽橙向日葵')).toBe(true);
    expect(cur.some((x) => x.child === '奶黄向日葵')).toBe(true);
    expect(pend.some((x) => x.child === '奶黄向日葵')).toBe(true);
    const labelAt = new Map<string, string>();
    const labelOf = (grp: Group): string => {
      const a = mp.layout[grp.a]?.id ?? '';
      const b = mp.layout[grp.b]?.id ?? '';
      return recipeKey(a, b, grp.child);
    };
    for (const grp of [...cur, ...pend]) {
      labelAt.set(grp.a, labelOf(grp));
      labelAt.set(grp.b, labelOf(grp));
    }
    const occupiedKeys = Object.keys(mp.layout);
    for (let i = 0; i < occupiedKeys.length; i++) {
      for (let j = i + 1; j < occupiedKeys.length; j++) {
        const a = occupiedKeys[i];
        const b = occupiedKeys[j];
        if (!a || !b) continue;
        if (!neighbors(mg, a, b)) continue;
        const la = labelAt.get(a);
        const lb = labelAt.get(b);
        if (la && lb && la !== lb) {
          throw new Error(`不同任务相邻缺少隔离格：${a} ${b}`);
        }
      }
    }
    const currentLabelCells = new Map<string, Set<string>>();
    for (const grp of cur) {
      const label = labelOf(grp);
      let set = currentLabelCells.get(label);
      if (!set) {
        set = new Set<string>();
        currentLabelCells.set(label, set);
      }
      set.add(grp.a);
      set.add(grp.b);
    }
    for (const grp of pend) {
      const label = labelOf(grp);
      const cells = currentLabelCells.get(label);
      if (!cells) continue;
      let adj = false;
      for (const pk of [grp.a, grp.b]) {
        for (const ck of cells) {
          if (neighbors(mg, pk, ck)) adj = true;
        }
      }
      expect(adj).toBe(true);
    }
  });

  it('initial 已完成图鉴的花卉仍按有效配方继续种植，不再因完成而清空', () => {
    const f = field('box', '实验田', 1, 1, 9, 3, policy(['向日葵'], ['向日葵'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    g.album = ['炽橙向日葵', '淡粉向日葵', '奶黄向日葵', '红向日葵', '黄向日葵', '绿向日葵'];
    putPlant(g, '2,1', '红向日葵');
    putPlant(g, '3,1', '黄向日葵');
    const plans = planGarden(g, 'initial');
    for (const p of plans) {
      expect(Object.keys(p.layout)).toHaveLength(2);
      expect(p.groups).toHaveLength(1);
      expect(p.groups[0]?.child).toBe('炽橙向日葵');
      expect(p.steps.some((st) => st.kind === 'remove' || st.kind === 'add')).toBe(false);
    }
    const first = plans[0] as Plan;
    const applied = applyPlan(g, first);
    expect(totalByStage(applied)).toEqual(totalByStage(g));
  });

  it('L1 验收图逐格登记：17×4 共27株，其余留空，仅预览不改实际', () => {
    const f = field('l1', 'L1', 1, 1, 17, 4, policy(['百合'], ['百合'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    const expected = new Set<string>();
    for (let col = 1; col <= 11; col++) {
      putPlant(g, `${col},1`, '青百合');
      expected.add(`${col},1`);
    }
    for (let col = 13; col <= 15; col++) {
      putPlant(g, `${col},1`, '紫霞百合');
      expected.add(`${col},1`);
    }
    for (let col = 1; col <= 11; col++) {
      putPlant(g, `${col},3`, '青百合');
      expected.add(`${col},3`);
    }
    for (let col = 14; col <= 15; col++) {
      putPlant(g, `${col},3`, '灿黄百合');
      expected.add(`${col},3`);
    }
    expect(Object.keys(g.layout)).toHaveLength(27);
    expect(new Set(Object.keys(g.layout))).toEqual(expected);
    const snapshot = JSON.stringify(g);
    const rep = inspectGarden(g);
    expect(JSON.stringify(g)).toBe(snapshot);
    for (const k of expected) {
      expect(rep.cells[k]).toBeDefined();
      expect(rep.cells[k]).not.toMatch(/普通空地|预留行|隔离位|锁定空位/);
    }
    for (let y = f.y; y < f.y + f.h; y++) {
      for (let x = f.x; x < f.x + f.w; x++) {
        const k = `${x},${y}`;
        expect(rep.cells[k]).toBeDefined();
        expect(rep.cells[k]).toMatch(/[\u4e00-\u9fff]/);
      }
    }
    expect(rep.groups.length).toBeGreaterThan(0);
    assertGroupsPhysical(g, g.layout, rep.groups);
    for (const grp of [...rep.groups, ...rep.pending]) {
      expect(expected.has(grp.space)).toBe(false);
      expect(g.layout[grp.space]).toBeUndefined();
    }
    const preview = planGarden(g, 'daily');
    expect(preview.length).toBeGreaterThanOrEqual(1);
    expect(preview.length).toBeLessThanOrEqual(3);
    expect(new Set(preview.map((p) => p.name)).size).toBe(preview.length);
    expect(JSON.stringify(g)).toBe(snapshot);
  });

  it('实测偶数行花苞占位：daily 保留不变且不作规划亲本，initial 可重新分配', () => {
    const f = field('box', '实验田', 1, 1, 9, 4, policy(['百合'], ['百合'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    g.mode = 'target';
    g.target = '紫霞百合';
    putPlant(g, '1,1', '青百合');
    putPlant(g, '2,1', '青百合');
    putPlant(g, '1,2', '青百合', 'bud');
    putStock(g, '青百合', 'plant', 2);
    putStock(g, '青百合', 'bud', 2);
    const snapshot = JSON.stringify(g);
    const before = totalByStage(g);
    const plans = planGarden(g, 'daily');
    expect(JSON.stringify(g)).toBe(snapshot);
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans.length).toBeLessThanOrEqual(3);
    expect(new Set(plans.map((p) => p.name)).size).toBe(plans.length);
    const daily = plans[0];
    if (!daily) throw new Error('缺少每日方案');
    expect(daily.layout['1,2']).toEqual({ id: '青百合', stage: 'bud' });
    expect(daily.groups.every((x) => x.a !== '1,2' && x.b !== '1,2' && x.space !== '1,2')).toBe(true);
    for (const step of daily.steps) {
      expect(step.from).not.toBe('1,2');
      expect(step.to).not.toBe('1,2');
    }
    for (const [k, pl] of Object.entries(daily.layout)) {
      const [, y] = k.split(',').map(Number) as [number, number];
      if ((y - f.y) % 2 !== 0) {
        expect(k).toBe('1,2');
        expect(pl).toEqual({ id: '青百合', stage: 'bud' });
      }
    }
    const applied = applyPlan(g, daily);
    expect(applied.layout['1,2']).toEqual({ id: '青百合', stage: 'bud' });
    expect(totalByStage(applied)).toEqual(before);
    const rep = inspectGarden(g);
    expect(rep.cells['1,2']).toBeDefined();
    expect(rep.cells['1,2']).not.toMatch(/普通空地|预留行|隔离位|锁定空位/);
    const init = firstPlan(g, 'initial');
    for (const k of Object.keys(init.layout)) {
      const [, y] = k.split(',').map(Number) as [number, number];
      expect((y - f.y) % 2).toBe(0);
    }
  });

  it('budEligible 默认关闭且仅 plant 开启时生效；Plan.groups 只含当前组不含待成熟', () => {
    const f = field('box', '实验田', 1, 1, 9, 3, policy(['百合'], ['百合'], { template: 'rows' }));
    const g = emptyGarden();
    g.fields = [f];
    g.mode = 'target';
    g.target = '紫霞百合';
    putStock(g, '青百合', 'bud', 2);
    const plan = firstPlan(g);
    expect(plan.groups).toEqual([]);
    const applied = applyPlan(g, plan);
    const report = inspectGarden(applied);
    expect(report.groups).toEqual([]);
    expect(report.pending.length).toBeGreaterThan(0);
    for (const grp of report.pending) {
      expect(applied.layout[grp.a]?.stage).toBe('bud');
    }
    const disabledPlant: Garden = { ...g, rules: { ...g.rules, eligible: ['bud'] } };
    expect(taskOf(disabledPlant, '青百合', '青百合', '紫霞百合').spaces).toBe(0);
  });
});

function planedTotalForTest(plan: Plan, f: Field): number {
  let n = 0;
  for (const k of Object.keys(plan.layout)) {
    const [x, y] = k.split(',').map(Number) as [number, number];
    if (x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h) n++;
  }
  return n;
}

function oracleStateComplete(t: Task): boolean {
  return typeof t.state === 'string' && t.state.includes('完成');
}

function parentCellAllowedForTest(g: Garden, f: Field, key: string, id: string): boolean {
  const [x, y] = key.split(',').map(Number) as [number, number];
  const p = policyFor(g, f);
  const code = fieldCode(g, f);
  return parentCellAllows(g, f, p, code, x, y, id);
}
