import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import { applyPlan } from '../src/engine';
import { planGarden } from '../src/placement';
import { currentGroups, inspectGarden } from '../src/inspection';
import { makePresetGardenFields } from '../src/OnboardingWizard';
import type { Field, Formation, Garden, Policy, Stage } from '../src/model';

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

function reconstructed942Stock(g: Garden): void {
  // 重建样例（非真实存档）：匹配 942 株花株+花苞的数量结构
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

describe('第二阶段规划算法回归', () => {
  it('共享亲本紫罗兰：5粉+5青+20p4b紫 不再饿死嫣红紫罗兰，且同时激活鹅黄与嫣红', () => {
    const g = emptyGarden('dense');
    g.fields = [{ id: 'v1', name: '紫罗兰田', x: 1, y: 1, w: 17, h: 4, locked: false }];
    putStock(g, '粉紫罗兰', 'plant', 5);
    putStock(g, '青紫罗兰', 'plant', 5);
    putStock(g, '紫罗兰', 'plant', 20);
    putStock(g, '紫罗兰', 'bud', 4);
    g.album = ['粉紫罗兰', '青紫罗兰', '紫罗兰'];

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    const children = new Set(plan.groups.map((grp) => grp.child));
    expect(children.has('嫣红紫罗兰')).toBe(true);
    expect(children.has('鹅黄紫罗兰')).toBe(true);
    const placedViolet = Object.values(plan.layout).filter((p) => p.id === '紫罗兰').length;
    expect(placedViolet).toBeGreaterThanOrEqual(2);
  });

  it('库存严重不均衡时按需求匹配田块尺寸（小需求用小田、大需求用大田）', () => {
    const g = emptyGarden('dense');
    g.fields = [
      { id: 'L1', name: '大1', x: 1, y: 1, w: 17, h: 4, locked: false },
      { id: 'L2', name: '大2', x: 1, y: 6, w: 17, h: 4, locked: false },
      { id: 'L3', name: '大3', x: 1, y: 11, w: 17, h: 4, locked: false },
      { id: 'S1', name: '小1', x: 20, y: 1, w: 21, h: 2, locked: false },
      { id: 'S2', name: '小2', x: 20, y: 4, w: 21, h: 2, locked: false },
      { id: 'S3', name: '小3', x: 20, y: 7, w: 21, h: 2, locked: false },
      { id: 'S4', name: '小4', x: 20, y: 10, w: 21, h: 2, locked: false },
    ];
    putStock(g, '红向日葵', 'plant', 60);
    putStock(g, '黄向日葵', 'plant', 60);
    putStock(g, '白百合', 'plant', 2);
    putStock(g, '黄百合', 'plant', 2);
    putStock(g, '白雏菊', 'plant', 2);
    putStock(g, '黄雏菊', 'plant', 2);
    putStock(g, '蓝月季', 'plant', 2);
    putStock(g, '粉月季', 'plant', 2);

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(Object.keys(plan.layout).length).toBe(132);
    expect((plan.excluded ?? []).filter((e) => e.reason === 'capacity')).toEqual([]);
  });

  it('重建23块田与big24基准：优于旧702株/206组且全部5阵型可执行、蓝白百子莲不漏覆盖', () => {
    for (const [label, fields] of [
      ['reconstructed23', reconstructed23Fields()],
      ['big24', makePresetGardenFields('big24').fields],
    ] as const) {
      for (const fm of ['optimal', 'dense', 'channels', 'checker', 'rows'] as Formation[]) {
        const g = emptyGarden(fm);
        g.fields = fields.map((f) => ({ ...f }));
        reconstructed942Stock(g);
        const t0 = Date.now();
        const plans = planGarden(g, 'initial');
        const elapsed = Date.now() - t0;
        const plan = plans[0]!;
        expect(() => applyPlan(g, plan), `${label}-${fm}`).not.toThrow();
        const placed = Object.keys(plan.layout).length;
        const cur = currentGroups({ ...g, layout: plan.layout });
        const unlocked = new Set(cur.map((x) => x.child).filter((c) => !g.album.includes(c)));
        if (fm === 'optimal' || fm === 'dense') {
          expect(placed, `${label}-${fm} placed`).toBeGreaterThanOrEqual(702);
          expect(cur.length, `${label}-${fm} groups`).toBeGreaterThanOrEqual(206);
          expect(unlocked.has('嫣红紫罗兰'), `${label}-${fm} 嫣红紫罗兰`).toBe(true);
          expect(unlocked.has('蓝白百子莲'), `${label}-${fm} 蓝白百子莲`).toBe(true);
          expect(unlocked.size, `${label}-${fm} unlocked`).toBeGreaterThanOrEqual(8);
        }
        expect(elapsed, `${label}-${fm} runtime`).toBeLessThan(8000);
      }
    }
  });

  it('goalGroups 在空间受限均衡初始化中影响目标配比，在空间充足时仍充分利用多余库存', () => {
    // 空间受限 + 共享亲本：调整 goalGroups 改变 嫣红紫罗兰 vs 鹅黄紫罗兰 组数
    const makeViolet = (goalGroups: number): Garden => {
      const g = emptyGarden('rows');
      g.goalGroups = goalGroups;
      g.fields = [{ id: 'f', name: '限宽田', x: 1, y: 1, w: 12, h: 4, locked: false }];
      g.album = ['粉紫罗兰', '青紫罗兰', '紫罗兰'];
      putStock(g, '粉紫罗兰', 'plant', 6);
      putStock(g, '青紫罗兰', 'plant', 6);
      putStock(g, '紫罗兰', 'plant', 6);
      return g;
    };
    const p1 = planGarden(makeViolet(1), 'initial')[0]!;
    const p5 = planGarden(makeViolet(5), 'initial')[0]!;
    expect(() => applyPlan(makeViolet(1), p1)).not.toThrow();
    expect(() => applyPlan(makeViolet(5), p5)).not.toThrow();
    const countChild = (p: ReturnType<typeof planGarden>[number], child: string) =>
      p.groups.filter((x) => x.child === child).length;
    expect(countChild(p1, '嫣红紫罗兰')).toBeGreaterThanOrEqual(1);
    expect(countChild(p1, '鹅黄紫罗兰')).toBeGreaterThanOrEqual(1);
    expect(countChild(p5, '嫣红紫罗兰')).toBeGreaterThanOrEqual(1);
    expect(countChild(p5, '鹅黄紫罗兰')).toBeGreaterThanOrEqual(1);

    // 空间充足时仍利用剩余库存（不截断为 goalGroups=1）
    const abundant = emptyGarden('rows');
    abundant.goalGroups = 1;
    abundant.fields = [{ id: 'f', name: '宽田', x: 1, y: 1, w: 17, h: 4, locked: false }];
    abundant.album = ['青百合'];
    putStock(abundant, '青百合', 'plant', 10);
    const pa = planGarden(abundant, 'initial')[0]!;
    expect(Object.keys(pa.layout).length).toBe(10);
  });

  it('P2-05：储备田已放入的花不进入 excluded，总库存=已种植+留库且原因互斥', () => {
    const reservePolicy: Policy = {
      preferred: [],
      allowed: [],
      mix: true,
      role: 'reserve',
      maxTasks: null,
      template: 'auto',
      purposeLocked: false,
      gap: 0,
    };
    const g = emptyGarden('dense');
    g.fields = [
      { id: 'b', name: '繁育田', x: 1, y: 1, w: 2, h: 2, locked: false },
      { id: 'r', name: '储备田', x: 5, y: 1, w: 4, h: 2, locked: false, policy: reservePolicy },
    ];
    // 2红+2黄（超出 2x2 容量 -> capacity），3淡粉（终点花 -> terminal，部分进储备田），1绿（unpaired）
    putStock(g, '红向日葵', 'plant', 2);
    putStock(g, '黄向日葵', 'plant', 2);
    putStock(g, '淡粉向日葵', 'plant', 3);
    putStock(g, '绿向日葵', 'plant', 1);
    putStock(g, '红向日葵', 'seed', 5);

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    const rep = inspectGarden(g, plan);
    const ex = plan.excluded ?? [];

    // 同一 (id, stage) 不得出现重复条目
    const seenPairs = new Set<string>();
    for (const item of ex) {
      const k = `${item.id}|${item.stage}`;
      expect(seenPairs.has(k)).toBe(false);
      seenPairs.add(k);
    }

    // 储备田中的淡粉向日葵不得出现在 excluded 中
    const plantedTerm = Object.values(plan.layout).filter((p) => p.id === '淡粉向日葵').length;
    const exTerm = ex.filter((e) => e.id === '淡粉向日葵').reduce((s, e) => s + e.qty, 0);
    expect(plantedTerm).toBeGreaterThan(0);
    expect(plantedTerm + exTerm).toBe(3);

    // 花株+花苞总量守恒：total = planted + sum(excluded)
    const plantedPB = Object.values(plan.layout).filter((p) => p.stage === 'plant' || p.stage === 'bud').length;
    const exPB = ex.reduce((s, e) => s + e.qty, 0);
    expect(plantedPB + exPB).toBe(8);

    // 含种子/花苗全阶段总量守恒
    expect(Object.keys(plan.layout).length + rep.metrics.remaining).toBe(13);

    // daily 方案也必须保留 excluded
    const daily = planGarden({ ...g, layout: plan.layout, stock: applyPlan(g, plan).stock }, 'daily')[0]!;
    expect(daily.excluded).toBeDefined();
    const dPlantedPB = Object.values(daily.layout).filter((p) => p.stage === 'plant' || p.stage === 'bud').length;
    const dExPB = (daily.excluded ?? []).reduce((s, e) => s + e.qty, 0);
    expect(dPlantedPB + dExPB).toBe(8);
  });
});
