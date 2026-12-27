import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import { applyPlan } from '../src/engine';
import { currentGroups, inspectGarden, pendingGroups } from '../src/inspection';
import type { Field, Formation, Garden, Layout, Policy, Stage } from '../src/model';
import { makePresetGardenFields } from '../src/OnboardingWizard';
import { clearPlanCache, planGarden } from '../src/placement';
import { summarizeProduction } from '../src/production';
import { speciesOf } from '../src/tasks';
import { allowsPartitionedMix, validateFieldPartitionedMix } from '../src/zones';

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

function explicitPolicy(overrides?: Partial<Policy>): Policy {
  return {
    preferred: [],
    allowed: [],
    mix: false,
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
  const placedPB = Object.values(plan.layout).filter((p) => p.stage === 'plant' || p.stage === 'bud').length;
  const exPB = (plan.excluded ?? []).reduce((s, e) => s + e.qty, 0);
  expect(placedPB + exPB).toBe(totalPB(g));
}

function assertAllPartitionsValid(g: Garden, layout: Layout, groups: ReturnType<typeof currentGroups>): void {
  for (const f of g.fields) {
    if (f.locked) continue;
    if (f.policy?.mix) continue;
    if (f.policy?.role === 'reserve' || f.policy?.role === 'nursery' || f.policy?.template === 'storage') continue;
    const chk = validateFieldPartitionedMix(f, layout, groups);
    expect(chk.ok, f.name).toBe(true);
    if (chk.ok && chk.speciesCount > 1) {
      expect(f.policy === undefined, `${f.name} 仅系统默认单品种田可分区混种`).toBe(true);
      expect(chk.isolationCols.size, `${f.name} 两列完整隔离`).toBeGreaterThanOrEqual(2);
    }
  }
}

describe('第四阶段：每日规划性能缓存与不同花种两列隔离分区混种', () => {
  it('场景1 & 2：重建23块田与 big24（942 株）分区混种提升种植与日产、严格守恒且通过校验', () => {
    for (const [label, fields] of [
      ['reconstructed23', reconstructed23Fields()],
      ['big24', makePresetGardenFields('big24').fields],
    ] as const) {
      const g = emptyGarden('optimal');
      g.fields = fields.map((f) => ({ ...f }));
      reconstructed942Stock(g);
      clearPlanCache();
      const plan = planGarden(g, 'initial')[0]!;
      expect(() => applyPlan(g, plan), label).not.toThrow();
      assertConservation(g, plan);
      const cur = currentGroups({ ...g, layout: plan.layout });
      const pend = pendingGroups({ ...g, layout: plan.layout }, cur);
      assertAllPartitionsValid(g, plan.layout, [...cur, ...pend]);
      expect(cur.length, `${label} cur`).toBeGreaterThanOrEqual(227);
      expect(Object.keys(plan.layout).length, `${label} placed`).toBeGreaterThan(800);
      expect(summarizeProduction(g, plan.layout).ordinaryDailyYield, `${label} ord`).toBeGreaterThan(720);
      expect(inspectGarden(g, plan).issues.length, `${label} issues`).toBe(0);
    }
  });

  it('场景3：21×2 默认田允许双品种分区混种，且精确保留两列贯穿整田高度的完整空地', () => {
    const g = emptyGarden('dense');
    const f: Field = { id: 'f21', name: '长条田', x: 1, y: 1, w: 21, h: 2, locked: false };
    g.fields = [f];
    // 左端放置百子莲繁育组（占第 1-4 列），其余空闲列引入白百合生产
    g.layout = {
      '1,1': { id: '白百子莲', stage: 'plant' },
      '2,1': { id: '蓝百子莲', stage: 'plant' },
      '1,2': { id: '白百子莲', stage: 'plant' },
      '2,2': { id: '蓝百子莲', stage: 'plant' },
    };
    putStock(g, '白百合', 'plant', 12);
    const plan = planGarden(g, 'daily')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    const cur = currentGroups({ ...g, layout: plan.layout });
    const chk = validateFieldPartitionedMix(f, plan.layout, cur);
    expect(chk.ok).toBe(true);
    if (chk.ok) {
      expect(chk.speciesCount).toBe(2);
      expect(chk.isolationCols.size).toBeGreaterThanOrEqual(2);
      for (const lx of chk.isolationCols) {
        expect(plan.layout[`${f.x + lx},1`]).toBeUndefined();
        expect(plan.layout[`${f.x + lx},2`]).toBeUndefined();
      }
    }
    expect(Object.values(plan.layout).filter((p) => p.id === '白百合').length).toBe(12);
    expect(inspectGarden(g, plan).issues.length).toBe(0);
    assertConservation(g, plan);
  });

  it('场景4：17×4 及更高田块必须保留贯穿全部 4 行的完整两列空地', () => {
    const g = emptyGarden('dense');
    const f: Field = { id: 'f17', name: '高田', x: 1, y: 1, w: 17, h: 4, locked: false };
    g.fields = [f];
    // 左侧 1-3 列种植大花马齿苋，右侧空出大量列供橙美人蕉分区
    for (let y = 1; y <= 4; y += 1) {
      g.layout[`1,${y}`] = { id: '白大花马齿苋', stage: 'plant' };
      g.layout[`2,${y}`] = { id: '白大花马齿苋', stage: 'plant' };
    }
    putStock(g, '橙美人蕉', 'plant', 20);
    const plan = planGarden(g, 'daily')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    const chk = validateFieldPartitionedMix(f, plan.layout, currentGroups({ ...g, layout: plan.layout }));
    expect(chk.ok).toBe(true);
    if (chk.ok) {
      expect(chk.speciesCount).toBe(2);
      expect(chk.isolationCols.size).toBeGreaterThanOrEqual(2);
      for (const lx of chk.isolationCols) {
        for (let y = 1; y <= 4; y += 1) {
          expect(plan.layout[`${f.x + lx},${y}`]).toBeUndefined();
        }
      }
    }
    expect(Object.values(plan.layout).filter((p) => p.id === '橙美人蕉').length).toBe(20);
    assertConservation(g, plan);
  });

  it('场景5：宽度不足以保留两列隔离的小型田块保持单品种布局', () => {
    const f3: Field = { id: 's3', name: '窄3列', x: 1, y: 1, w: 3, h: 5, locked: false };
    expect(allowsPartitionedMix(f3, explicitPolicy({ mix: false }))).toBe(false);

    const g = emptyGarden('dense');
    const f4: Field = { id: 's4', name: '宽4列', x: 1, y: 1, w: 4, h: 2, locked: false };
    g.fields = [f4];
    g.layout = {
      '1,1': { id: '白百合', stage: 'plant' },
      '2,1': { id: '白百合', stage: 'plant' },
    };
    putStock(g, '橙美人蕉', 'plant', 5);
    const plan = planGarden(g, 'daily')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    // 已占 2 列，剩 2 列无法再留出 2 列隔离+至少 1 列异种，必须保持单品种
    expect(Object.values(plan.layout).some((p) => p.id === '橙美人蕉')).toBe(false);
  });

  it('场景6：同一品种不同花色沿用原有规则，不额外强制两列品种隔离', () => {
    const g = emptyGarden('rows');
    const f: Field = { id: 'same', name: '同种田', x: 1, y: 1, w: 10, h: 2, locked: false };
    g.fields = [f];
    putStock(g, '红向日葵', 'plant', 1);
    putStock(g, '黄向日葵', 'plant', 1);
    putStock(g, '绿向日葵', 'plant', 2);
    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    const chk = validateFieldPartitionedMix(f, plan.layout, plan.groups);
    expect(chk.ok).toBe(true);
    if (chk.ok) {
      expect(chk.speciesCount).toBe(1);
      expect(chk.isolationCols.size).toBe(0);
    }
    expect(plan.groups.length).toBe(2);
  });

  it('场景7 & 8：用户显式 mix:false、锁定格/田、专用田及储备/育苗田继续严格禁止分区混种', () => {
    const basePolicy = explicitPolicy({ mix: false });
    const explicitField: Field = { id: 'e1', name: '禁混田', x: 1, y: 1, w: 12, h: 2, locked: false, policy: basePolicy };
    expect(allowsPartitionedMix(explicitField, basePolicy)).toBe(false);

    const gExp = emptyGarden('dense');
    gExp.fields = [explicitField];
    gExp.layout = { '1,1': { id: '白百合', stage: 'plant' } };
    putStock(gExp, '橙美人蕉', 'plant', 6);
    const pExp = planGarden(gExp, 'daily')[0]!;
    expect(() => applyPlan(gExp, pExp)).not.toThrow();
    expect(Object.values(pExp.layout).some((p) => p.id === '橙美人蕉')).toBe(false);

    // 显式 allowed / purposeLocked / reserve / nursery 全部禁止
    const allowedPol = explicitPolicy({ allowed: ['百合'] });
    expect(allowsPartitionedMix({ id: 'a1', name: '专用', x: 1, y: 1, w: 12, h: 2, locked: false, policy: allowedPol }, allowedPol)).toBe(false);
    const lockPol = explicitPolicy({ preferred: ['百合'], purposeLocked: true });
    expect(allowsPartitionedMix({ id: 'l1', name: '锁用途', x: 1, y: 1, w: 12, h: 2, locked: false, policy: lockPol }, lockPol)).toBe(false);
    const resPol = explicitPolicy({ role: 'reserve' });
    expect(allowsPartitionedMix({ id: 'r1', name: '储备', x: 1, y: 1, w: 12, h: 2, locked: false, policy: resPol }, resPol)).toBe(false);
    const nurPol = explicitPolicy({ role: 'nursery' });
    expect(allowsPartitionedMix({ id: 'n1', name: '育苗', x: 1, y: 1, w: 12, h: 2, locked: false, policy: nurPol }, nurPol)).toBe(false);
    expect(allowsPartitionedMix({ id: 'lf', name: '锁田', x: 1, y: 1, w: 12, h: 2, locked: true }, explicitPolicy())).toBe(false);
  });

  it('场景9：连续多日包含新库存、花苞成熟、图鉴解锁及自然生长进入隔离带诊断', () => {
    const f: Field = { id: 'f21', name: '宽田', x: 1, y: 1, w: 16, h: 2, locked: false };
    let g = emptyGarden('dense');
    g.budget = 5;
    g.fields = [f];
    g.layout = {
      '1,1': { id: '白百子莲', stage: 'plant' },
      '2,1': { id: '蓝百子莲', stage: 'bud' },
    };
    putStock(g, '白百合', 'plant', 4);
    putStock(g, '橙美人蕉', 'bud', 2);

    // Day 1: 形成分区混种（百子莲 | 2列空 | 白百合）
    const d1 = planGarden(g, 'daily')[0]!;
    expect(() => applyPlan(g, d1)).not.toThrow();
    g = applyPlan(g, d1);
    g.budget = 5;
    const chk1 = validateFieldPartitionedMix(f, g.layout);
    expect(chk1.ok).toBe(true);
    if (chk1.ok) expect(chk1.speciesCount).toBeGreaterThanOrEqual(2);

    // Day 2: 花苞成熟 + 新增白百合股票 + 解锁图鉴
    const mat: Layout = {};
    for (const [k, pl] of Object.entries(g.layout)) {
      mat[k] = pl.stage === 'bud' ? { id: pl.id, stage: 'plant' } : { ...pl };
    }
    g = { ...g, layout: mat, album: ['蓝白百子莲'] };
    putStock(g, '白百合', 'plant', 2);
    const d2 = planGarden(g, 'daily')[0]!;
    expect(() => applyPlan(g, d2)).not.toThrow();
    g = applyPlan(g, d2);
    expect(currentGroups(g).some((grp) => grp.child === '蓝白百子莲')).toBe(true);

    // 模拟游戏自然长出一株新花落入两列隔离带 -> inspectGarden 应清晰告警
    const chk2 = validateFieldPartitionedMix(f, g.layout);
    expect(chk2.ok).toBe(true);
    if (chk2.ok && chk2.isolationCols.size >= 2) {
      const isoCol = [...chk2.isolationCols][0]!;
      const polluted: Garden = {
        ...g,
        layout: { ...g.layout, [`${f.x + isoCol},1`]: { id: '红向日葵', stage: 'plant' } },
      };
      const rep = inspectGarden(polluted);
      expect(rep.issues.some((it) => it.kind === '区域用途冲突')).toBe(true);
    }
  });

  it('场景10：分区混种田满载时，每日新增繁育需求仍可按预算回收生产位', () => {
    const f: Field = { id: 'f12', name: '分区满载田', x: 1, y: 1, w: 12, h: 2, locked: false };
    const g = emptyGarden('rows');
    g.budget = 3;
    g.fields = [f];
    // 左侧百子莲，第 3-4 列为空隔离带，右侧白百合填满第 5-10 列
    g.layout = {
      '1,1': { id: '白百子莲', stage: 'plant' },
      '5,1': { id: '白百合', stage: 'plant' },
      '6,1': { id: '白百合', stage: 'plant' },
      '7,1': { id: '白百合', stage: 'plant' },
      '8,1': { id: '白百合', stage: 'plant' },
      '9,1': { id: '白百合', stage: 'plant' },
      '10,1': { id: '白百合', stage: 'plant' },
    };
    g.album = ['白百合', '黄百合', '白百子莲'];
    putStock(g, '黄百合', 'plant', 1);
    const plan = planGarden(g, 'daily')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(plan.groups.some((grp) => grp.child === '灿黄百合')).toBe(true);
    const cost = plan.steps.filter((s) => s.kind === 'move' || s.kind === 'remove').length;
    expect(cost).toBeLessThanOrEqual(g.budget);
  });

  it('场景11, 12 & 13：全状态缓存命中极速、同总量不同花色必须失效、调用方修改返回对象不污染缓存', () => {
    clearPlanCache();
    const g = emptyGarden('optimal');
    g.fields = [{ id: 'f', name: '测试田', x: 1, y: 1, w: 8, h: 4, locked: false }];
    putStock(g, '红向日葵', 'plant', 10);
    putStock(g, '黄向日葵', 'plant', 0);

    // 首次求解 & 重复命中
    const p1 = planGarden(g, 'initial');
    const t0 = performance.now();
    const p2 = planGarden(g, 'initial');
    const hitMs = performance.now() - t0;
    expect(hitMs).toBeLessThan(500);
    expect(JSON.stringify(p2)).toBe(JSON.stringify(p1));

    // 污染防护：修改返回对象不得影响下一次缓存命中
    p2[0]!.warnings.push('MUTATED');
    p2[0]!.layout['99,99'] = { id: '白百合', stage: 'plant' };
    const p3 = planGarden(g, 'initial');
    expect(p3[0]!.warnings).not.toContain('MUTATED');
    expect(p3[0]!.layout['99,99']).toBeUndefined();

    // 总库存同为 10，但具体花色不同（5红+5黄 vs 10红+0黄）-> 必须失效重算
    const gDiff = emptyGarden('optimal');
    gDiff.fields = [{ id: 'f', name: '测试田', x: 1, y: 1, w: 8, h: 4, locked: false }];
    putStock(gDiff, '红向日葵', 'plant', 5);
    putStock(gDiff, '黄向日葵', 'plant', 5);
    const pDiff = planGarden(gDiff, 'initial')[0]!;
    expect(pDiff.groups.length).toBeGreaterThanOrEqual(4);
    expect(p1[0]!.groups.length).toBe(0);

    // 图鉴、锁定、预算、策略变化均须失效
    const gAlbum = { ...gDiff, album: ['炽橙向日葵'] };
    const pAlbum = planGarden(gAlbum, 'initial')[0]!;
    expect(pAlbum.summary?.coveredUnlocked).toBe(0);
    expect(pDiff.summary?.coveredUnlocked).toBeGreaterThanOrEqual(1);
    const gLock = { ...gDiff, locks: ['1,1'] };
    expect(planGarden(gLock, 'initial')[0]!.layout['1,1']).toBeUndefined();
    const gExplicit = {
      ...gDiff,
      fields: [{ ...gDiff.fields[0]!, policy: explicitPolicy({ mix: false }) }],
    };
    expect(() => applyPlan(gExplicit, planGarden(gExplicit, 'initial')[0]!)).not.toThrow();
  });

  it('场景14：非法分区混种（仅1列空、按行混种、A-B-A打散、生花位侵入隔离带）均被执行与诊断拒绝', () => {
    const f: Field = { id: 'f1', name: '测试宽田', x: 1, y: 1, w: 10, h: 2, locked: false };
    const g = emptyGarden('dense');
    g.fields = [f];
    putStock(g, '白百合', 'plant', 4);
    putStock(g, '橙美人蕉', 'plant', 4);

    // 1) 仅 1 列空地（第 2 列空）
    const badGap: Layout = { '1,1': { id: '白百合', stage: 'plant' }, '3,1': { id: '橙美人蕉', stage: 'plant' } };
    expect(validateFieldPartitionedMix(f, badGap).ok).toBe(false);
    expect(() => applyPlan(g, {
      name: 'bad1', phase: 'initial', layout: badGap, groups: [], warnings: [],
      steps: [
        { kind: 'add', to: '1,1', plant: badGap['1,1']!, reason: 't' },
        { kind: 'add', to: '3,1', plant: badGap['3,1']!, reason: 't' },
      ],
    })).toThrow(/至少两列完整空地/);

    // 2) 同列不同品种（按行混种）
    const badCol: Layout = { '1,1': { id: '白百合', stage: 'plant' }, '1,2': { id: '橙美人蕉', stage: 'plant' } };
    expect(validateFieldPartitionedMix(f, badCol).ok).toBe(false);
    expect(inspectGarden({ ...g, layout: badCol }).issues.some((i) => i.kind === '区域用途冲突')).toBe(true);

    // 3) A-B-A 碎片
    const badABA: Layout = {
      '1,1': { id: '白百合', stage: 'plant' },
      '4,1': { id: '橙美人蕉', stage: 'plant' },
      '7,1': { id: '白百合', stage: 'plant' },
    };
    expect(validateFieldPartitionedMix(f, badABA).ok).toBe(false);

    // 4) 繁育组生花位侵入隔离列（百合在 1,1 & 2,1，生花位放在 3,1，而美人蕉在 5,1 -> 隔离带仅剩 4,1 一列）
    const badSpace: Layout = {
      '1,1': { id: '白百合', stage: 'plant' },
      '2,1': { id: '黄百合', stage: 'plant' },
      '5,1': { id: '橙美人蕉', stage: 'plant' },
    };
    const badGrp = [{ a: '1,1', b: '2,1', space: '3,1', child: '灿黄百合' }];
    expect(validateFieldPartitionedMix(f, badSpace, badGrp).ok).toBe(false);
  });

  it('场景15：无混种收益（所有物种均可在各自田放满）时保持原有单品种布局', () => {
    const g = emptyGarden('dense');
    g.fields = [
      { id: 'f1', name: '田1', x: 1, y: 1, w: 10, h: 2, locked: false },
      { id: 'f2', name: '田2', x: 1, y: 5, w: 10, h: 2, locked: false },
    ];
    putStock(g, '白百合', 'plant', 4);
    putStock(g, '橙美人蕉', 'plant', 4);
    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    for (const f of g.fields) {
      const sp = new Set<string>();
      for (let y = f.y; y < f.y + f.h; y += 1) {
        for (let x = f.x; x < f.x + f.w; x += 1) {
          const pl = plan.layout[`${x},${y}`];
          if (pl) sp.add(speciesOf(pl.id));
        }
      }
      expect(sp.size).toBeLessThanOrEqual(1);
    }
  });
});
