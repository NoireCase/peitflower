import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import { analyze, applyPlan, available, missing, optimize } from '../src/engine';
import type { Garden, Layout, Mode, Plan, Plant, Recipe, Stage, Step } from '../src/model';

function testRecipe(a: string, b: string, child: string): Recipe {
  return {
    a,
    b,
    child,
    enabled: true,
    status: 'community',
    source: '测试重新整理',
    probability: null,
    note: '社区共识，非官方实测',
  };
}

function basicGarden(w = 5, h = 5): Garden {
  const g = fresh().garden;
  g.fields = [{ id: 'field-a', name: '测试田', x: 0, y: 0, w, h, locked: false }];
  g.tiles = {};
  g.locks = [];
  g.layout = {};
  g.stock = {};
  g.album = [];
  g.mode = 'album';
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
  g.recipes = [
    testRecipe('红向日葵', '黄向日葵', '炽橙向日葵'),
    testRecipe('绿向日葵', '绿向日葵', '奶黄向日葵'),
  ];
  return g;
}

function put(g: Garden, x: number, y: number, id: string, stage: Stage = 'plant'): void {
  g.layout[`${x},${y}`] = { id, stage };
}

function setStock(g: Garden, id: string, stage: Stage, qty: number): void {
  const rec = g.stock[id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
  rec[stage] = qty;
  g.stock[id] = rec;
}

function totalPlants(g: Garden): number {
  let total = Object.keys(g.layout).length;
  for (const id of Object.keys(g.stock)) {
    const rec = g.stock[id];
    if (!rec) continue;
    total += (rec.seed ?? 0) + (rec.seedling ?? 0) + (rec.bud ?? 0) + (rec.plant ?? 0);
  }
  return total;
}

function makePlan(steps: Step[], layout: Layout): Plan {
  return { name: '坏方案', layout, groups: [], steps, warnings: [] };
}

describe('分析、推荐与执行', () => {
  it('识别现有组合，始终返回三套可执行方案，applyPlan 保持纯函数', () => {
    const g = basicGarden();
    put(g, 1, 1, '红向日葵');
    put(g, 2, 1, '黄向日葵');

    const groups = analyze(g);
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.child).toBe('炽橙向日葵');
    expect([group.a, group.b].sort()).toEqual(['1,1', '2,1']);
    expect(g.layout[group.space]).toBeUndefined();

    const [sx, sy] = group.space.split(',').map(Number) as [number, number];
    expect(Math.max(Math.abs(sx - 1), Math.abs(sy - 1))).toBe(1);
    expect(Math.max(Math.abs(sx - 2), Math.abs(sy - 1))).toBe(1);

    const snapshot = JSON.stringify(g);
    const plans = optimize(g);
    expect(JSON.stringify(g)).toBe(snapshot);
    expect(plans).toHaveLength(3);
    expect(plans[0]!.name).toContain('推荐');
    expect(plans[1]!.name).toContain('繁育机会');
    expect(plans[2]!.name).toContain('最少移动');

    for (const plan of plans) {
      expect(plan.groups).toContainEqual(group);
      expect(plan.steps).toEqual([]);
      const next = applyPlan(g, plan);
      expect(JSON.stringify(g)).toBe(snapshot);
      expect(next.layout).toEqual(plan.layout);
      expect(next.stock).toEqual(g.stock);
    }
  });

  it('支持跨田全局坐标相邻', () => {
    const g = basicGarden();
    g.fields = [
      { id: 'west', name: '西田', x: 0, y: 0, w: 3, h: 3, locked: false },
      { id: 'east', name: '东田', x: 3, y: 0, w: 3, h: 3, locked: false },
    ];
    put(g, 2, 1, '红向日葵');
    put(g, 3, 1, '黄向日葵');

    const groups = analyze(g);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.child).toBe('炽橙向日葵');
    expect([groups[0]!.a, groups[0]!.b].sort()).toEqual(['2,1', '3,1']);
    expect(() => applyPlan(g, optimize(g)[1]!)).not.toThrow();
  });

  it('区分四邻域/八邻域距离，并支持 spawn both/either', () => {
    const diagonal = basicGarden(4, 4);
    put(diagonal, 1, 1, '红向日葵');
    put(diagonal, 2, 2, '黄向日葵');
    expect(analyze(diagonal).some((gr) => gr.child === '炽橙向日葵')).toBe(true);

    diagonal.rules.diagonal = false;
    diagonal.rules.distance = 1;
    expect(analyze(diagonal).some((gr) => gr.child === '炽橙向日葵')).toBe(false);

    diagonal.rules.distance = 2;
    expect(analyze(diagonal).some((gr) => gr.child === '炽橙向日葵')).toBe(true);

    const either = basicGarden(3, 3);
    put(either, 1, 1, '红向日葵');
    put(either, 2, 1, '黄向日葵');
    either.tiles['1,0'] = 'road';
    either.tiles['1,2'] = 'road';
    either.tiles['2,0'] = 'road';
    either.tiles['2,2'] = 'road';
    expect(analyze(either)).toHaveLength(0);

    either.rules.spawn = 'either';
    const groups = analyze(either);
    expect(groups).toHaveLength(1);
    expect(['0,0', '0,1', '0,2']).toContain(groups[0]!.space);
  });

  it('道路/阻挡/关闭格禁用，reserve 可作为子代空位但不能种花', () => {
    const g = basicGarden(3, 3);
    put(g, 1, 1, '红向日葵');
    put(g, 2, 1, '黄向日葵');
    g.tiles['1,0'] = 'road';
    g.tiles['1,2'] = 'block';
    g.tiles['2,0'] = 'off';
    g.tiles['2,2'] = 'road';
    expect(analyze(g)).toHaveLength(0);

    g.tiles['1,2'] = 'reserve';
    const groups = analyze(g);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.space).toBe('1,2');

    const g2 = basicGarden(4, 4);
    setStock(g2, '红向日葵', 'plant', 1);
    g2.tiles['2,1'] = 'reserve';
    const plan = makePlan(
      [{ kind: 'add', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '测试' }],
      { '2,1': { id: '红向日葵', stage: 'plant' } },
    );
    expect(() => applyPlan(g2, plan)).toThrow(/不可种植|保留/);
  });

  it('锁定亲本可用，空锁不用，锁定区域及格子不可改动', () => {
    const g = basicGarden(5, 5);
    put(g, 1, 1, '红向日葵');
    put(g, 2, 1, '黄向日葵');
    g.locks = ['1,1'];
    expect(analyze(g).some((gr) => gr.child === '炽橙向日葵')).toBe(true);

    const lockedSpace = basicGarden(3, 3);
    put(lockedSpace, 1, 1, '红向日葵');
    put(lockedSpace, 2, 1, '黄向日葵');
    lockedSpace.tiles['1,0'] = 'road';
    lockedSpace.tiles['2,0'] = 'block';
    lockedSpace.tiles['2,2'] = 'off';
    lockedSpace.locks = ['1,2'];
    expect(analyze(lockedSpace)).toHaveLength(0);

    const addToLock = basicGarden(4, 4);
    setStock(addToLock, '红向日葵', 'plant', 1);
    addToLock.locks = ['2,1'];
    const addPlan = makePlan(
      [{ kind: 'add', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '测试' }],
      { '2,1': { id: '红向日葵', stage: 'plant' } },
    );
    expect(() => applyPlan(addToLock, addPlan)).toThrow(/锁定/);

    const lockedField = basicGarden(3, 3);
    lockedField.fields = [{ id: 'f', name: '锁定田', x: 0, y: 0, w: 3, h: 3, locked: true }];
    lockedField.layout['1,1'] = { id: '红向日葵', stage: 'plant' };
    const moveOut = makePlan(
      [{ kind: 'move', from: '1,1', to: '1,2', plant: { id: '红向日葵', stage: 'plant' }, reason: '测试' }],
      { '1,2': { id: '红向日葵', stage: 'plant' } },
    );
    expect(() => applyPlan(lockedField, moveOut)).toThrow(/锁定/);

    const planning = basicGarden(2, 2);
    planning.fields.push({ id: 'locked', name: '锁定田', x: 2, y: 0, w: 2, h: 2, locked: true });
    setStock(planning, '红向日葵', 'plant', 1);
    setStock(planning, '黄向日葵', 'plant', 1);
    const plans = optimize(planning);
    expect(plans[1]!.steps.length).toBeGreaterThan(0);
    for (const plan of plans) {
      for (const step of plan.steps) {
        if (!step.to) continue;
        const [x, y] = step.to.split(',').map(Number) as [number, number];
        expect(x >= 2 && x < 4 && y >= 0 && y < 2).toBe(false);
      }
      expect(plan.layout['2,0']).toBeUndefined();
      expect(plan.layout['2,1']).toBeUndefined();
      expect(plan.layout['3,0']).toBeUndefined();
      expect(plan.layout['3,1']).toBeUndefined();
    }
  });

  it('状态资格、缺口计算与配方过滤', () => {
    const g = basicGarden();
    put(g, 1, 1, '红向日葵', 'bud');
    put(g, 2, 1, '黄向日葵', 'plant');
    expect(analyze(g)).toHaveLength(0);

    const targetRecipe = g.recipes.find((r) => r.child === '炽橙向日葵')!;
    expect(missing(g, targetRecipe)).toEqual([{ id: '红向日葵', stage: 'plant', qty: 1 }]);

    setStock(g, '红向日葵', 'seed', 5);
    expect(missing(g, targetRecipe)).toEqual([{ id: '红向日葵', stage: 'plant', qty: 1 }]);

    g.rules.eligible = ['bud', 'plant'];
    expect(analyze(g).some((gr) => gr.child === '炽橙向日葵')).toBe(true);
    expect(missing(g, targetRecipe)).toEqual([]);

    const milkRecipe = g.recipes.find((r) => r.child === '奶黄向日葵')!;
    const g2 = basicGarden();
    setStock(g2, '绿向日葵', 'plant', 1);
    expect(missing(g2, milkRecipe)).toEqual([{ id: '绿向日葵', stage: 'plant', qty: 1 }]);
    setStock(g2, '绿向日葵', 'plant', 2);
    expect(missing(g2, milkRecipe)).toEqual([]);

    const custom: Recipe = {
      a: '红向日葵',
      b: '黄向日葵',
      child: '测试花',
      enabled: true,
      status: 'custom',
      source: '测试',
      probability: null,
      note: '',
    };
    const unknown: Recipe = { ...custom, child: '未知花', status: 'unknown' };
    const disabled: Recipe = { ...custom, child: '停用花', enabled: false };
    const g3 = basicGarden();
    g3.recipes.push(custom, unknown, disabled);
    g3.rules.community = false;
    const list = available(g3);
    expect(list).toContain(custom);
    expect(list).not.toContain(unknown);
    expect(list).not.toContain(disabled);
    expect(list.some((r) => r.status === 'community')).toBe(false);
    expect(available(g)).toHaveLength(2);
  });
});

describe('规划目标、预算与保留', () => {
  it('移动预算只限制搬动现有花株，预算为 0 时不搬动', () => {
    const g = basicGarden(7, 7);
    put(g, 1, 1, '红向日葵');
    put(g, 5, 5, '黄向日葵');
    g.budget = 0;
    g.mode = 'yield';

    const zeroPlans = optimize(g);
    for (const plan of zeroPlans) {
      expect(plan.steps.some((step) => step.kind === 'move')).toBe(false);
      expect(plan.groups).toHaveLength(0);
      expect(() => applyPlan(g, plan)).not.toThrow();
    }

    const withStock = basicGarden(5, 5);
    withStock.budget = 0;
    setStock(withStock, '绿向日葵', 'plant', 2);
    const stockPlans = optimize(withStock);
    expect(stockPlans[1]!.groups.some((gr) => gr.child === '奶黄向日葵')).toBe(true);
    expect(stockPlans[1]!.steps.every((step) => step.kind === 'add')).toBe(true);
    expect(() => applyPlan(withStock, stockPlans[1]!)).not.toThrow();

    g.budget = 1;
    const costed = optimize(g);
    const second = costed[1]!;
    expect(second.groups.length).toBeGreaterThan(0);
    expect(second.steps.filter((step) => step.kind === 'move')).toHaveLength(1);
    expect(second.steps.some((step) => step.kind === 'add')).toBe(false);

    const third = costed[2]!;
    expect(third.steps.some((step) => step.kind === 'move')).toBe(false);
    expect(third.groups).toHaveLength(0);

    const next = applyPlan(g, second);
    expect(next.layout).toEqual(second.layout);
    expect(next.stock).toEqual(g.stock);
  });

  it('纯库存方案守恒库存，applyPlan 扣减库存且不修改输入', () => {
    const g = basicGarden(6, 6);
    setStock(g, '红向日葵', 'plant', 1);
    setStock(g, '黄向日葵', 'plant', 1);
    g.mode = 'yield';

    const snapshot = JSON.stringify(g);
    const plans = optimize(g);
    expect(JSON.stringify(g)).toBe(snapshot);
    const plan = plans[1]!;
    expect(plan.groups.length).toBeGreaterThanOrEqual(1);
    expect(plan.steps.filter((step) => step.kind === 'add')).toHaveLength(2);

    const next = applyPlan(g, plan);
    expect(JSON.stringify(g)).toBe(snapshot);
    expect(next.stock['红向日葵']!.plant).toBe(0);
    expect(next.stock['黄向日葵']!.plant).toBe(0);
    expect(Object.keys(next.layout)).toHaveLength(2);
    expect(totalPlants(next)).toBe(totalPlants(g));
    expect(next.layout).toEqual(plan.layout);
  });

  it('花苗默认不参与繁育，规划执行后数量保留', () => {
    const g = basicGarden(6, 6);
    setStock(g, '红向日葵', 'seedling', 1);
    setStock(g, '黄向日葵', 'plant', 1);
    setStock(g, '绿向日葵', 'plant', 2);
    const targetRecipe = g.recipes[0]!;
    expect(missing(g, targetRecipe)).toEqual([{ id: '红向日葵', stage: 'plant', qty: 1 }]);
    const planted = basicGarden(4, 4);
    put(planted, 1, 1, '红向日葵', 'seedling');
    put(planted, 2, 1, '黄向日葵');
    expect(analyze(planted).some((gr) => gr.child === '炽橙向日葵')).toBe(false);

    const plan = optimize(g)[1]!;
    expect(plan.groups.length).toBeGreaterThan(0);
    expect(plan.steps.length).toBeGreaterThan(0);
    const next = applyPlan(g, plan);
    expect(next.stock['红向日葵']).toEqual({ seed: 0, seedling: 1, bud: 0, plant: 0 });
    expect(totalPlants(next)).toBe(totalPlants(g));
  });

  it('remove 步骤回收至库存并保持总量守恒', () => {
    const g = basicGarden(4, 4);
    put(g, 1, 1, '红向日葵');
    const plan = makePlan(
      [{ kind: 'remove', from: '1,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '测试回收' }],
      {},
    );
    const next = applyPlan(g, plan);
    expect(next.layout).toEqual({});
    expect(next.stock['红向日葵']!.plant).toBe(1);
    expect(totalPlants(next)).toBe(totalPlants(g));
  });

  it('重算保留有效旧组合，并避免占用旧子代空位', () => {
    const g = basicGarden(7, 7);
    put(g, 1, 1, '红向日葵');
    put(g, 2, 1, '黄向日葵');
    setStock(g, '绿向日葵', 'plant', 2);

    const oldGroups = analyze(g);
    expect(oldGroups).toHaveLength(1);
    const oldGroup = oldGroups[0]!;

    const plans = optimize(g);
    for (const plan of plans) {
      expect(plan.groups).toContainEqual(oldGroup);
      expect(plan.layout['1,1']).toEqual({ id: '红向日葵', stage: 'plant' });
      expect(plan.layout['2,1']).toEqual({ id: '黄向日葵', stage: 'plant' });
      expect(plan.layout[oldGroup.space]).toBeUndefined();
      expect(() => applyPlan(g, plan)).not.toThrow();
    }

    const second = plans[1]!;
    expect(second.groups.length).toBeGreaterThan(oldGroups.length);
    expect(
      second.groups.some(
        (gr) =>
          gr.child === '奶黄向日葵' &&
          !oldGroups.some((old) => old.a === gr.a && old.b === gr.b && old.space === gr.space),
      ),
    ).toBe(true);
    const next = applyPlan(g, second);
    expect(next.layout).toEqual(second.layout);
  });

  it('目标区分 album 与 target，limit 限制组数且 null 不设上限', () => {
    const make = (mode: Mode, limit: number | null = 1): Garden => {
      const g = basicGarden(8, 8);
      g.mode = mode;
      g.target = '炽橙向日葵';
      g.album = ['炽橙向日葵'];
      g.rules.limit = limit;
      setStock(g, '红向日葵', 'plant', 1);
      setStock(g, '黄向日葵', 'plant', 1);
      setStock(g, '绿向日葵', 'plant', 2);
      return g;
    };

    const albumPlan = optimize(make('album'))[0]!;
    expect(albumPlan.groups).toHaveLength(1);
    expect(albumPlan.groups[0]!.child).toBe('奶黄向日葵');

    const targetPlan = optimize(make('target'))[0]!;
    expect(targetPlan.groups).toHaveLength(1);
    expect(targetPlan.groups[0]!.child).toBe('炽橙向日葵');

    const gLimit = basicGarden(8, 8);
    gLimit.rules.limit = 1;
    setStock(gLimit, '红向日葵', 'plant', 2);
    setStock(gLimit, '黄向日葵', 'plant', 2);
    expect(optimize(gLimit)[1]!.groups).toHaveLength(1);

    const gNull = basicGarden(8, 8);
    gNull.rules.limit = null;
    setStock(gNull, '红向日葵', 'plant', 2);
    setStock(gNull, '黄向日葵', 'plant', 2);
    expect(optimize(gNull)[1]!.groups).toHaveLength(2);
  });

  it('analyze 与三方案均遵守 limit，现有花不动；空上限不限；target 模式优先已具备的目标组', () => {
    const zero = basicGarden(2, 2);
    put(zero, 0, 0, '红向日葵');
    put(zero, 1, 0, '黄向日葵');
    zero.rules.limit = 0;
    expect(analyze(zero)).toEqual([]);
    const zeroLayout = JSON.stringify(zero.layout);
    for (const plan of optimize(zero)) {
      expect(plan.groups).toHaveLength(0);
      expect(plan.steps).toEqual([]);
      expect(JSON.stringify(plan.layout)).toBe(zeroLayout);
    }

    const pair1 = basicGarden(5, 2);
    put(pair1, 0, 0, '红向日葵');
    put(pair1, 1, 0, '黄向日葵');
    put(pair1, 3, 0, '红向日葵');
    put(pair1, 4, 0, '黄向日葵');
    expect(analyze(pair1)).toHaveLength(2);
    pair1.rules.limit = 1;
    expect(analyze(pair1)).toHaveLength(1);
    const pairLayout = JSON.stringify(pair1.layout);
    for (const plan of optimize(pair1)) {
      expect(plan.groups).toHaveLength(1);
      expect(plan.steps).toEqual([]);
      expect(JSON.stringify(plan.layout)).toBe(pairLayout);
    }

    const targeted = basicGarden(6, 2);
    targeted.mode = 'target';
    targeted.target = '炽橙向日葵';
    targeted.rules.limit = 1;
    targeted.recipes = [...targeted.recipes].reverse();
    put(targeted, 0, 0, '绿向日葵');
    put(targeted, 1, 0, '绿向日葵');
    put(targeted, 3, 0, '红向日葵');
    put(targeted, 4, 0, '黄向日葵');
    const found = analyze(targeted);
    expect(found).toHaveLength(1);
    expect(found[0]!.child).toBe('炽橙向日葵');
    const targetLayout = JSON.stringify(targeted.layout);
    for (const plan of optimize(targeted)) {
      expect(plan.groups).toHaveLength(1);
      expect(plan.groups[0]!.child).toBe('炽橙向日葵');
      expect(plan.steps).toEqual([]);
      expect(JSON.stringify(plan.layout)).toBe(targetLayout);
    }
  });

  it('rare 模式优先高阶子代', () => {
    const g = basicGarden(8, 8);
    g.mode = 'rare';
    g.target = '不存在的目标花';
    g.album = [];
    g.rules.limit = 1;
    g.recipes.push({
      a: '奶黄向日葵',
      b: '奶黄向日葵',
      child: '高阶测试花',
      enabled: true,
      status: 'custom',
      source: '测试',
      probability: null,
      note: '',
    });
    setStock(g, '绿向日葵', 'plant', 2);
    setStock(g, '奶黄向日葵', 'plant', 2);

    const plans = optimize(g);
    expect(plans[0]!.groups).toHaveLength(1);
    expect(plans[0]!.groups[0]!.child).toBe('高阶测试花');
  });

  it('isolate 开启排除邻近干扰并约束新增摆放，关闭时提示干扰', () => {
    const g = basicGarden(6, 6);
    put(g, 1, 1, '红向日葵');
    put(g, 2, 1, '黄向日葵');
    put(g, 1, 2, '绿向日葵');
    g.rules.isolate = true;
    expect(analyze(g).some((gr) => gr.child === '炽橙向日葵')).toBe(false);

    delete g.layout['1,2'];
    put(g, 5, 5, '绿向日葵');
    expect(analyze(g).some((gr) => gr.child === '炽橙向日葵')).toBe(true);

    const g2 = basicGarden(7, 7);
    put(g2, 1, 1, '红向日葵');
    put(g2, 2, 1, '黄向日葵');
    setStock(g2, '绿向日葵', 'plant', 2);
    g2.rules.isolate = true;
    const oldGroup = analyze(g2)[0]!;
    const plans = optimize(g2);
    const plan = plans[1]!;
    expect(plan.groups.length).toBeGreaterThan(1);
    for (const p of plans) expect(() => applyPlan(g2, p)).not.toThrow();

    const next = applyPlan(g2, plan);
    expect(analyze(next).map((gr) => gr.child).sort()).toEqual(['奶黄向日葵', '炽橙向日葵'].sort());
    expect(next.layout[oldGroup.space]).toBeUndefined();

    const off = basicGarden(5, 5);
    put(off, 1, 1, '红向日葵');
    put(off, 2, 1, '黄向日葵');
    expect(optimize(off)[0]!.warnings.some((w) => w.includes('干扰'))).toBe(true);
  });
});

describe('警告与坏方案拒绝', () => {
  it('warnings 解释目标缺失花名数量、无变化与无空间', () => {
    const g = basicGarden(4, 4);
    setStock(g, '红向日葵', 'plant', 1);
    const plans = optimize(g);
    const text = plans[0]!.warnings.join('\n');
    expect(text).toContain('炽橙向日葵');
    expect(text).toMatch(/黄向日葵×1/);
    for (const plan of plans) expect(plan.steps).toEqual([]);

    const empty = basicGarden(4, 4);
    for (const plan of optimize(empty)) {
      expect(plan.steps).toEqual([]);
      expect(plan.warnings.some((w) => w.includes('无变化'))).toBe(true);
    }

    const full = basicGarden(2, 2);
    let i = 0;
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 2; x++) {
        put(full, x, y, i % 2 === 0 ? '绿向日葵' : '红向日葵');
        i++;
      }
    }
    expect(analyze(full)).toHaveLength(0);
    const fullPlans = optimize(full);
    expect(fullPlans[0]!.warnings.some((w) => w.includes('空位'))).toBe(true);
    for (const plan of fullPlans) expect(plan.steps).toEqual([]);
  });

  it('旧组存在且无变更时，不再给出“未能成组”的矛盾提示', () => {
    const g = basicGarden(4, 4);
    put(g, 1, 1, '红向日葵');
    put(g, 2, 1, '黄向日葵');
    for (const plan of optimize(g)) {
      expect(plan.steps).toEqual([]);
      expect(plan.groups).toHaveLength(1);
      const text = plan.warnings.join('\n');
      expect(text).toContain('保留现有有效组合');
      expect(text).not.toContain('未能成组');
    }
  });

  it('applyPlan 拒绝顺序错误、库存不足、锁定/保留格、超预算与结果不一致的方案', () => {
    const noStock = basicGarden(4, 4);
    const addAt = (to: string, plant: Plant = { id: '红向日葵', stage: 'plant' }): Step => ({
      kind: 'add',
      to,
      plant,
      reason: '测试',
    });

    expect(() =>
      applyPlan(noStock, makePlan([addAt('2,1')], { '2,1': { id: '红向日葵', stage: 'plant' } })),
    ).toThrow(/库存不足/);

    const orderGarden = basicGarden(4, 4);
    setStock(orderGarden, '红向日葵', 'plant', 1);
    const wrongOrder = makePlan(
      [
        { kind: 'move', from: '1,1', to: '1,2', plant: { id: '红向日葵', stage: 'plant' }, reason: '先移' },
        addAt('1,1'),
      ],
      { '1,2': { id: '红向日葵', stage: 'plant' } },
    );
    expect(() => applyPlan(orderGarden, wrongOrder)).toThrow(/没有花株|顺序/);

    expect(() => applyPlan(orderGarden, makePlan([addAt('2,1')], {}))).toThrow(/不一致/);

    const lockG = basicGarden(4, 4);
    setStock(lockG, '红向日葵', 'plant', 1);
    lockG.locks = ['2,1'];
    expect(() =>
      applyPlan(lockG, makePlan([addAt('2,1')], { '2,1': { id: '红向日葵', stage: 'plant' } })),
    ).toThrow(/锁定/);

    const reserveG = basicGarden(4, 4);
    setStock(reserveG, '红向日葵', 'plant', 1);
    reserveG.tiles['2,1'] = 'reserve';
    expect(() =>
      applyPlan(reserveG, makePlan([addAt('2,1')], { '2,1': { id: '红向日葵', stage: 'plant' } })),
    ).toThrow(/不可种植|保留/);

    const budgetG = basicGarden(4, 4);
    put(budgetG, 1, 1, '红向日葵');
    budgetG.budget = 0;
    const overBudget = makePlan(
      [{ kind: 'move', from: '1,1', to: '1,2', plant: { id: '红向日葵', stage: 'plant' }, reason: '测试' }],
      { '1,2': { id: '红向日葵', stage: 'plant' } },
    );
    expect(() => applyPlan(budgetG, overBudget)).toThrow(/预算/);

    const mismatchPlant = basicGarden(4, 4);
    put(mismatchPlant, 1, 1, '红向日葵');
    const badPlant = makePlan(
      [{ kind: 'move', from: '1,1', to: '1,2', plant: { id: '黄向日葵', stage: 'plant' }, reason: '测试' }],
      { '1,2': { id: '黄向日葵', stage: 'plant' } },
    );
    expect(() => applyPlan(mismatchPlant, badPlant)).toThrow(/不一致/);

    const collideG = basicGarden(4, 4);
    setStock(collideG, '红向日葵', 'plant', 2);
    const collide = makePlan([addAt('2,1'), addAt('2,1')], { '2,1': { id: '红向日葵', stage: 'plant' } });
    expect(() => applyPlan(collideG, collide)).toThrow(/占用/);
  });
});
