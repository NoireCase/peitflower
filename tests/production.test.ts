import { describe, expect, it } from 'vitest';
import { flowers, fresh, quality } from '../src/data';
import { applyPlan } from '../src/engine';
import { currentGroups, pendingGroups } from '../src/inspection';
import type { Field, Formation, Garden, Layout, Policy, Stage } from '../src/model';
import { makePresetGardenFields } from '../src/OnboardingWizard';
import { planGarden } from '../src/placement';
import {
  fillProductionLayout,
  isAdvancedFlower,
  isOrdinaryFlower,
  summarizeProduction,
  waterFillPlan,
} from '../src/production';
import { neighbors, usableRecipes } from '../src/tasks';

function emptyGarden(formation: Formation = 'optimal'): Garden {
  const g = fresh().garden;
  g.formation = formation;
  g.fields = [];
  g.tiles = {};
  g.locks = [];
  g.layout = {};
  g.stock = {};
  g.album = [];
  g.mode = 'balanced';
  g.goalGroups = 5;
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
  const row = g.stock[id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
  row[stage] += qty;
  g.stock[id] = row;
}

function mixPolicy(overrides?: Partial<Policy>): Policy {
  return {
    preferred: [],
    allowed: [],
    mix: true,
    role: 'breed',
    maxTasks: null,
    template: 'auto',
    purposeLocked: false,
    gap: 0,
    ...overrides,
  };
}

function totalPB(g: Garden): number {
  let n = 0;
  for (const row of Object.values(g.stock)) n += (row?.plant ?? 0) + (row?.bud ?? 0);
  for (const pl of Object.values(g.layout)) {
    if (pl.stage === 'plant' || pl.stage === 'bud') n += 1;
  }
  return n;
}

function assertConservation(g: Garden, plan: ReturnType<typeof planGarden>[number]): void {
  const total = totalPB(g);
  const placedPB = Object.values(plan.layout).filter((p) => p.stage === 'plant' || p.stage === 'bud').length;
  const exPB = (plan.excluded ?? []).reduce((s, e) => s + e.qty, 0);
  expect(placedPB + exPB).toBe(total);
}

function reconstructed942Stock(g: Garden): void {
  const entries: Array<[string, number, number]> = [
    ['黄向日葵', 50, 0], ['红向日葵', 53, 0], ['炽橙向日葵', 4, 0], ['绿向日葵', 56, 0], ['奶黄向日葵', 6, 0], ['淡粉向日葵', 3, 0],
    ['白雏菊', 26, 0], ['黄雏菊', 18, 0], ['淡粉雏菊', 6, 0], ['青雏菊', 28, 0], ['青夏雏菊', 10, 0], ['堇紫雏菊', 3, 0],
    ['白冰凌花', 40, 0], ['红冰凌花', 20, 15], ['奶桃冰凌花', 1, 0], ['橙冰凌花', 1, 0], ['奶黄冰凌花', 1, 0],
    ['紫帝王花', 33, 18], ['白帝王花', 24, 0], ['奶桃帝王花', 13, 0], ['红帝王花', 26, 0], ['瑰茶帝王花', 8, 0], ['炽霞帝王花', 2, 0],
    ['蓝月季', 31, 0], ['粉月季', 27, 0], ['紫霞月季', 7, 0], ['青月季', 25, 0], ['奶黄月季', 4, 0], ['黑绒月季', 1, 0],
    ['白朱顶红', 27, 0], ['红朱顶红', 31, 0], ['奶桃朱顶红', 4, 0], ['橘朱顶红', 32, 0], ['雀黄朱顶红', 3, 0],
    ['白百合', 101, 1], ['黄百合', 28, 0], ['灿黄百合', 6, 0], ['青百合', 26, 0], ['紫霞百合', 7, 0], ['黑绒百合', 2, 0],
    ['黄小丽花', 22, 0], ['青小丽花', 6, 0],
    ['紫大花马齿苋', 1, 0], ['白大花马齿苋', 5, 3],
    ['白百子莲', 1, 0], ['蓝百子莲', 1, 7],
    ['粉紫罗兰', 5, 0], ['青紫罗兰', 5, 0], ['紫罗兰', 20, 4],
    ['橙美人蕉', 10, 0],
    ['白风铃草', 14, 3], ['青风铃草', 10, 0],
  ];
  for (const [id, plant, bud] of entries) {
    putStock(g, id, 'plant', plant);
    putStock(g, id, 'bud', bud);
    g.album.push(id);
  }
}

function reconstructed23Fields(): Field[] {
  const fields: Field[] = [];
  for (let i = 0; i < 8; i += 1) {
    fields.push({ id: `L${i + 1}`, name: `左${i + 1}`, x: 1, y: 1 + i * 5, w: 17, h: i === 7 ? 5 : 4, locked: false });
  }
  for (let i = 0; i < 15; i += 1) {
    fields.push({ id: `R${i + 1}`, name: `右${i + 1}`, x: 19, y: 1 + i * 3, w: 21, h: 2, locked: false });
  }
  return fields;
}

describe('第三阶段：普通花染色生产与动态剩余土地利用', () => {
  it('品质识别严格依据 quality(id)（base=普通花 39 种，blue/purple/gold=高级花 48 种）', () => {
    const ordinary = flowers.filter((f) => isOrdinaryFlower(f.id));
    const advanced = flowers.filter((f) => isAdvancedFlower(f.id));
    expect(ordinary.length).toBe(39);
    expect(advanced.length).toBe(48);
    // 名称含紫/蓝/金但实际为基础花的品种必须识别为普通花
    expect(isOrdinaryFlower('紫罗兰')).toBe(true);
    expect(isOrdinaryFlower('紫帝王花')).toBe(true);
    expect(isOrdinaryFlower('蓝百子莲')).toBe(true);
    expect(isOrdinaryFlower('蓝月季')).toBe(true);
    // 实际为紫/金/蓝品质但名称不含对应字的品种必须识别为高级花
    expect(isAdvancedFlower('奶桃大花马齿苋')).toBe(true);
    expect(quality('奶桃大花马齿苋')).toBe('purple');
    expect(isAdvancedFlower('寒霜冰凌花')).toBe(true);
    expect(quality('寒霜冰凌花')).toBe('gold');
  });

  it('Water-filling 业务语义精确回归：[34,12,20,5,10,8] + [67,50,40,60,20,3] + 120 -> [42,42,42,42,30,11]', () => {
    const existing = { f1: 34, f2: 12, f3: 20, f4: 5, f5: 10, f6: 8 };
    const stock = { f1: 67, f2: 50, f3: 40, f4: 60, f5: 20, f6: 3 };
    const added = waterFillPlan(existing, stock, 120);
    const totalAdded = Object.values(added).reduce((s, v) => s + v, 0);
    expect(totalAdded).toBe(120);
    expect({
      f1: existing.f1 + (added.f1 ?? 0),
      f2: existing.f2 + (added.f2 ?? 0),
      f3: existing.f3 + (added.f3 ?? 0),
      f4: existing.f4 + (added.f4 ?? 0),
      f5: existing.f5 + (added.f5 ?? 0),
      f6: existing.f6 + (added.f6 ?? 0),
    }).toEqual({ f1: 42, f2: 42, f3: 42, f4: 42, f5: 30, f6: 11 });
  });

  it('场景1 & 2：重建23块田与big24均通过 applyPlan、库存守恒、不损失未解锁与繁育组且提升普通花日产', () => {
    for (const [label, fields] of [
      ['reconstructed23', reconstructed23Fields()],
      ['big24', makePresetGardenFields('big24').fields],
    ] as const) {
      const g = emptyGarden('optimal');
      g.fields = fields.map((f) => ({ ...f }));
      reconstructed942Stock(g);
      const plan = planGarden(g, 'initial')[0]!;
      expect(() => applyPlan(g, plan), label).not.toThrow();
      assertConservation(g, plan);
      const cur = currentGroups({ ...g, layout: plan.layout });
      const unlocked = new Set(cur.map((x) => x.child).filter((c) => !g.album.includes(c)));
      expect(cur.length, `${label} groups`).toBeGreaterThanOrEqual(206);
      expect(unlocked.has('嫣红紫罗兰'), `${label} 嫣红紫罗兰`).toBe(true);
      expect(unlocked.has('蓝白百子莲'), `${label} 蓝白百子莲`).toBe(true);
      expect(unlocked.size, `${label} unlocked`).toBeGreaterThanOrEqual(8);
      const sum = summarizeProduction(g, plan.layout);
      expect(sum.ordinaryDailyYield, `${label} ordinaryDailyYield`).toBeGreaterThan(500);
      expect(sum.breedingGroups, `${label} breedingGroups`).toBe(cur.length);
    }
  });

  it('场景3 & 7：普通花库存极端不均衡且低库存退出后动态重分配剩余空间', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'f', name: '混种生产田', x: 1, y: 1, w: 10, h: 4, locked: false, policy: mixPolicy() }];
    // 4 种互不交叉的普通花（均无自交配方）
    putStock(g, '白百合', 'plant', 80);
    putStock(g, '橙美人蕉', 'plant', 3);
    putStock(g, '青风铃草', 'plant', 4);
    putStock(g, '紫罗兰', 'plant', 5);

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(Object.keys(plan.layout).length).toBe(40);
    const sum = summarizeProduction(g, plan.layout);
    const byId = new Map(sum.ordinaryByFlower.map((r) => [r.id, r.matureTotal]));
    expect(byId.get('橙美人蕉')).toBe(3);
    expect(byId.get('青风铃草')).toBe(4);
    expect(byId.get('紫罗兰')).toBe(5);
    expect(byId.get('白百合')).toBe(28);
    expect(sum.ordinaryDailyYield).toBe(40);
    assertConservation(g, plan);
  });

  it('场景4：同品种不同花色均衡生产（避免无配方干扰前提下抬升低产花色）', () => {
    // 互不交叉的同品种花色：冰凌花「红」与「橙」不相互杂交，仅和白杂交
    // 容量 24 格（12×2），已有 4 株红冰凌花，库存红 15 + 橙 15（超过剩余 20 格）-> 应均衡到 12 : 12
    const g2 = emptyGarden('dense');
    g2.fields = [{ id: 'f', name: '冰凌花田', x: 1, y: 1, w: 12, h: 2, locked: false }];
    g2.layout = {
      '1,1': { id: '红冰凌花', stage: 'plant' },
      '2,1': { id: '红冰凌花', stage: 'plant' },
      '3,1': { id: '红冰凌花', stage: 'plant' },
      '4,1': { id: '红冰凌花', stage: 'plant' },
    };
    putStock(g2, '红冰凌花', 'plant', 15);
    putStock(g2, '橙冰凌花', 'plant', 15);
    const res = fillProductionLayout(g2, g2.layout, [], { phase: 'daily', allowDefaultPartition: false });
    expect(res.usedFallback).toBe(false);
    const sum = summarizeProduction(g2, res.layout);
    const byId = new Map(sum.ordinaryByFlower.map((r) => [r.id, r.matureTotal]));
    expect(byId.get('红冰凌花')).toBe(12);
    expect(byId.get('橙冰凌花')).toBe(12);
    expect(sum.ordinaryDailyYield).toBe(24);
    expect(sum.breedingGroups).toBe(0);
  });

  it('场景5：同颜色不同品种严禁合并统计', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'f', name: '混种田', x: 1, y: 1, w: 6, h: 2, locked: false, policy: mixPolicy() }];
    g.layout = {
      '1,1': { id: '白百合', stage: 'plant' },
      '2,1': { id: '白雏菊', stage: 'plant' },
      '3,1': { id: '白冰凌花', stage: 'plant' },
    };
    const sum = summarizeProduction(g, g.layout);
    expect(sum.ordinaryDailyYield).toBe(3);
    expect(sum.ordinaryByFlower.map((r) => r.id).sort()).toEqual(['白冰凌花', '白百合', '白雏菊'].sort());
    expect(sum.ordinaryByFlower.every((r) => r.matureTotal === 1)).toBe(true);
  });

  it('场景6：已有繁育亲本计入普通花日产量且仅统计一次，Water-filling 感知已有亲本产量', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'f', name: '向日葵混种', x: 1, y: 1, w: 8, h: 4, locked: false, policy: mixPolicy() }];
    // 2 组炽橙向日葵繁育（红2 + 黄2），另外还有库存红10、黄10、橙美人蕉10（与向日葵互不交叉）
    g.layout = {
      '1,1': { id: '红向日葵', stage: 'plant' },
      '2,1': { id: '黄向日葵', stage: 'plant' },
      '1,3': { id: '红向日葵', stage: 'plant' },
      '2,3': { id: '黄向日葵', stage: 'plant' },
    };
    const baseGroups = currentGroups(g);
    expect(baseGroups.length).toBe(2);
    putStock(g, '橙美人蕉', 'plant', 4);
    putStock(g, '青风铃草', 'plant', 4);
    const res = fillProductionLayout(g, g.layout, baseGroups, { phase: 'daily', allowDefaultPartition: false });
    const sum = summarizeProduction(g, res.layout);
    const byId = new Map(sum.ordinaryByFlower.map((r) => [r.id, r]));
    // 繁育亲本只计一次
    expect(byId.get('红向日葵')?.matureTotal).toBe(2);
    expect(byId.get('红向日葵')?.breedingMature).toBe(2);
    expect(byId.get('红向日葵')?.productionMature).toBe(0);
    expect(byId.get('黄向日葵')?.matureTotal).toBe(2);
    expect(sum.ordinaryDailyYield).toBe(
      sum.ordinaryByFlower.reduce((s, r) => s + r.matureTotal, 0),
    );
    expect(sum.breedingGroups).toBe(2);
  });

  it('场景8：无可用安全空间时保持原繁育结果完全不变', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'f', name: '小2x2', x: 1, y: 1, w: 2, h: 2, locked: false }];
    putStock(g, '红向日葵', 'plant', 1);
    putStock(g, '黄向日葵', 'plant', 1);
    putStock(g, '橙美人蕉', 'plant', 10);
    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(Object.keys(plan.layout).length).toBe(2);
    expect(plan.groups.length).toBe(1);
    assertConservation(g, plan);
  });

  it('场景9：全部花色均无繁育配方时仍按需求分配田块并均衡填充', () => {
    const g = emptyGarden('optimal');
    g.fields = [
      { id: 'f1', name: '田1', x: 1, y: 1, w: 6, h: 2, locked: false },
      { id: 'f2', name: '田2', x: 1, y: 5, w: 6, h: 2, locked: false },
    ];
    putStock(g, '橙美人蕉', 'plant', 10);
    putStock(g, '青风铃草', 'plant', 10);
    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(plan.groups.length).toBe(0);
    expect(Object.keys(plan.layout).length).toBe(20);
    const sum = summarizeProduction(g, plan.layout);
    expect(sum.ordinaryDailyYield).toBe(20);
    assertConservation(g, plan);
  });

  it('场景10：花苞不计入当前日产量、成熟花优先于花苞，且花苞模拟成熟后不产生非预期杂交', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'f', name: '混种田', x: 1, y: 1, w: 8, h: 3, locked: false, policy: mixPolicy() }];
    g.layout = { '1,1': { id: '白百合', stage: 'plant' } };
    // 黄百合花苞与白百合成熟株有配方，成熟后会产生灿黄百合 -> 绝不能紧邻放置
    putStock(g, '黄百合', 'bud', 6);
    putStock(g, '橙美人蕉', 'plant', 4);
    putStock(g, '橙美人蕉', 'bud', 4);

    const res = fillProductionLayout(g, g.layout, [], { phase: 'daily', allowDefaultPartition: false });
    expect(res.usedFallback).toBe(false);
    const sum = summarizeProduction(g, res.layout);
    // 橙美人蕉成熟株（4）全部先于花苞入田，花苞不计入当前日产量
    const orangeStat = sum.ordinaryByFlower.find((r) => r.id === '橙美人蕉');
    expect(orangeStat?.matureTotal).toBe(4);
    // 所有花苞模拟成熟后，不得触发白百合×黄百合或其他非预期杂交
    const maturedLayout: Layout = {};
    for (const [k, pl] of Object.entries(res.layout)) {
      maturedLayout[k] = { id: pl.id, stage: 'plant' };
    }
    expect(currentGroups({ ...g, layout: maturedLayout }).length).toBe(0);
    expect(pendingGroups({ ...g, layout: res.layout }, currentGroups({ ...g, layout: res.layout })).length).toBe(0);
  });

  it('场景11：普通成熟花优先于高级成熟花，高级花仅在剩余安全空间填充', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'f', name: '混种田', x: 1, y: 1, w: 5, h: 2, locked: false, policy: mixPolicy() }];
    // 容量 10 格：普通花 7 株 + 高级花 8 株 -> 应先放满 7 株普通花，剩 3 格给高级花
    putStock(g, '橙美人蕉', 'plant', 4);
    putStock(g, '青风铃草', 'plant', 3);
    putStock(g, '淡粉向日葵', 'plant', 4); // purple terminal
    putStock(g, '寒霜冰凌花', 'plant', 4); // gold terminal

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    const sum = summarizeProduction(g, plan.layout);
    expect(sum.ordinaryDailyYield).toBe(7);
    expect(sum.productionAdvancedMature).toBe(3);
    expect(Object.keys(plan.layout).length).toBe(10);
    assertConservation(g, plan);
  });

  it('场景12：禁止混种、跨田保护、锁定格、地形障碍、gap=1 与严格 rows 隔离均严格遵守', () => {
    const g = emptyGarden('rows');
    g.fields = [
      {
        id: 'f1',
        name: '严格单种田',
        x: 1,
        y: 1,
        w: 8,
        h: 4,
        locked: false,
        policy: {
          preferred: [],
          allowed: [],
          mix: false,
          role: 'breed',
          maxTasks: null,
          template: 'rows',
          purposeLocked: false,
          gap: 1,
        },
      },
      {
        id: 'f2',
        name: '邻田',
        x: 9,
        y: 1,
        w: 4,
        h: 4,
        locked: false,
        policy: {
          preferred: [],
          allowed: [],
          mix: false,
          role: 'breed',
          maxTasks: null,
          template: 'rows',
          purposeLocked: false,
          gap: 0,
        },
      },
    ];
    g.tiles = { '2,1': 'block' };
    g.locks = ['1,3'];
    g.layout = { '1,3': { id: '白百合', stage: 'plant' } };
    putStock(g, '白百合', 'plant', 10);
    putStock(g, '黄百合', 'plant', 1);
    putStock(g, '橙美人蕉', 'plant', 10);

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    // 障碍与锁定格严格保持
    expect(plan.layout['2,1']).toBeUndefined();
    expect(plan.layout['1,3']).toEqual({ id: '白百合', stage: 'plant' });
    // f1 gap=1 末列 x=8 不种，且严格奇数行 y=1/3
    for (const [k] of Object.entries(plan.layout)) {
      const [x, y] = k.split(',').map(Number) as [number, number];
      expect((y - 1) % 2).toBe(0);
      if (x <= 8) expect(x).not.toBe(8);
    }
    assertConservation(g, plan);
  });

  it('场景13：阻止生产花与同田亲本或自交花意外形成杂交或抢占生花位', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'f', name: '混种大田', x: 1, y: 1, w: 10, h: 5, locked: false, policy: mixPolicy() }];
    // 1 组白百合 × 黄百合（左上方），剩余大量白百合 + 自交花白风铃草
    g.layout = {
      '1,1': { id: '白百合', stage: 'plant' },
      '2,1': { id: '黄百合', stage: 'plant' },
    };
    const baseCur = currentGroups(g);
    expect(baseCur.length).toBe(1);
    putStock(g, '白百合', 'plant', 12);
    putStock(g, '黄百合', 'plant', 10);
    putStock(g, '白风铃草', 'plant', 12); // 自交：白风铃草×白风铃草→浅粉风铃草

    const res = fillProductionLayout(g, g.layout, baseCur, { phase: 'daily', allowDefaultPartition: false });
    expect(res.usedFallback).toBe(false);
    const afterCur = currentGroups({ ...g, layout: res.layout });
    expect(afterCur.length).toBe(1);
    // 确认任意两株白风铃草彼此不相邻；任意新增花不与已有繁育亲本相邻
    const usable = usableRecipes(g);
    const pairSet = new Set<string>();
    for (const r of usable) {
      pairSet.add(`${r.a}|${r.b}`);
      pairSet.add(`${r.b}|${r.a}`);
    }
    const addedKeys = new Set(res.addedSteps.map((s) => s.to).filter((k): k is string => Boolean(k)));
    for (const k of addedKeys) {
      const pl = res.layout[k]!;
      for (const [ok, opl] of Object.entries(res.layout)) {
        if (ok === k) continue;
        if (!neighbors(g, k, ok)) continue;
        expect(pairSet.has(`${pl.id}|${opl.id}`)).toBe(false);
      }
    }
  });

  it('场景14：每日新增繁育亲本可按预算回收满载生产位置并形成新繁育组', () => {
    const g = emptyGarden('rows');
    g.budget = 3;
    g.fields = [{ id: 'f', name: '满载田', x: 1, y: 1, w: 6, h: 2, locked: false, policy: mixPolicy({ template: 'rows' }) }];
    // 第 1 行（y=1）全部被无配对生产花填满（6 株橙美人蕉）
    g.layout = {
      '1,1': { id: '橙美人蕉', stage: 'plant' },
      '2,1': { id: '橙美人蕉', stage: 'plant' },
      '3,1': { id: '橙美人蕉', stage: 'plant' },
      '4,1': { id: '橙美人蕉', stage: 'plant' },
      '5,1': { id: '橙美人蕉', stage: 'plant' },
      '6,1': { id: '橙美人蕉', stage: 'plant' },
    };
    g.album = ['橙美人蕉', '红向日葵', '黄向日葵'];
    // 新到 1 组未解锁繁育亲本（红向日葵 + 黄向日葵 -> 炽橙向日葵）
    putStock(g, '红向日葵', 'plant', 1);
    putStock(g, '黄向日葵', 'plant', 1);

    const plan = planGarden(g, 'daily')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(plan.groups.some((grp) => grp.child === '炽橙向日葵')).toBe(true);
    const removes = plan.steps.filter((s) => s.kind === 'remove').length;
    const moves = plan.steps.filter((s) => s.kind === 'move').length;
    expect(removes + moves).toBeGreaterThan(0);
    expect(removes + moves).toBeLessThanOrEqual(g.budget);
    assertConservation(g, plan);
  });

  it('场景15 & 16：连续多日规划稳定（零无意义生产搬动）且同状态重复规划完全确定', () => {
    const g0 = emptyGarden('optimal');
    g0.budget = 5;
    g0.fields = [
      { id: 'f1', name: '主田', x: 1, y: 1, w: 12, h: 4, locked: false, policy: mixPolicy() },
      { id: 'f2', name: '副田', x: 1, y: 6, w: 12, h: 4, locked: false, policy: mixPolicy() },
    ];
    putStock(g0, '红向日葵', 'plant', 4);
    putStock(g0, '黄向日葵', 'plant', 4);
    putStock(g0, '白百合', 'plant', 4);
    putStock(g0, '黄百合', 'plant', 2);
    putStock(g0, '橙美人蕉', 'plant', 10);
    putStock(g0, '青风铃草', 'plant', 10);
    putStock(g0, '红向日葵', 'bud', 2);
    putStock(g0, '黄向日葵', 'bud', 2);

    const initPlan = planGarden(g0, 'initial')[0]!;
    expect(() => applyPlan(g0, initPlan)).not.toThrow();
    let curGarden = applyPlan(g0, initPlan);
    curGarden.budget = 5;

    // 重复规划确定性：同一状态连续调用两次 daily 结果完全一致
    const d1a = planGarden(curGarden, 'daily')[0]!;
    const d1b = planGarden(curGarden, 'daily')[0]!;
    expect(JSON.stringify(d1a.steps)).toBe(JSON.stringify(d1b.steps));
    expect(JSON.stringify(d1a.layout)).toBe(JSON.stringify(d1b.layout));

    // 连续 5 天模拟（含第 2 天花苞成熟）
    for (let day = 1; day <= 5; day += 1) {
      if (day === 2) {
        // 模拟花苞成熟
        const nextLayout: Layout = {};
        for (const [k, pl] of Object.entries(curGarden.layout)) {
          nextLayout[k] = pl.stage === 'bud' ? { id: pl.id, stage: 'plant' } : { ...pl };
        }
        curGarden = { ...curGarden, layout: nextLayout };
      }
      if (day === 3) {
        // 模拟少量日常新收获普通花（不会引发铲掉已有生产花）
        const row = curGarden.stock['橙美人蕉'] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
        curGarden = {
          ...curGarden,
          stock: { ...curGarden.stock, 橙美人蕉: { ...row, plant: row.plant + 2 } },
        };
      }
      const dp = planGarden(curGarden, 'daily')[0]!;
      expect(() => applyPlan(curGarden, dp), `day ${day}`).not.toThrow();
      assertConservation(curGarden, dp);
      if (day >= 4) {
        // 无新增状态变化时不得继续搬动或移除任何花株
        expect(dp.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length, `day ${day} churn`).toBe(0);
      }
      curGarden = applyPlan(curGarden, dp);
      curGarden.budget = 5;
    }
  });
});
