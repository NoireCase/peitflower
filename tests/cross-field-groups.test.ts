import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import { applyPlan, optimize } from '../src/engine';
import { currentGroups, inspectGarden } from '../src/inspection';
import { buildTasks, recipeKey } from '../src/tasks';
import type { Formation, Garden, Plan, Policy } from '../src/model';

function adjacentFieldsGarden(): Garden {
  const g = fresh().garden;
  g.formation = 'optimal';
  g.fields = [
    { id: 'west', name: '西田', x: 1, y: 1, w: 2, h: 2, locked: false },
    { id: 'east', name: '东田', x: 3, y: 1, w: 2, h: 2, locked: false },
  ];
  g.tiles = {};
  g.locks = [];
  g.layout = {
    '2,1': { id: '红向日葵', stage: 'plant' },
    '3,1': { id: '黄向日葵', stage: 'plant' },
  };
  g.stock = {};
  g.album = ['红向日葵', '黄向日葵'];
  g.mode = 'balanced';
  g.goalGroups = 5;
  g.budget = 5;
  g.rules = { ...g.rules, eligible: ['plant'], isolate: false, community: true, limit: null };
  return g;
}

describe('跨田全局坐标相邻组的统计、诊断与执行一致性', () => {
  it('currentGroups、buildTasks、inspectGarden、applyPlan 对同一跨田组给出一致结果', () => {
    const g = adjacentFieldsGarden();
    const before = JSON.stringify(g);
    const groups = currentGroups(g);
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.child).toBe('炽橙向日葵');
    expect([group.a, group.b].sort()).toEqual(['2,1', '3,1']);
    expect(group.space).toBe('3,2');

    const task = buildTasks(g, groups).find(
      (t) => t.id === recipeKey('红向日葵', '黄向日葵', '炽橙向日葵'),
    );
    expect(task?.current).toBe(1);

    const reportWithoutPlan = inspectGarden(g);
    expect(reportWithoutPlan.groups).toHaveLength(1);
    expect(reportWithoutPlan.issues.some((issue) => issue.message.includes('同一块田'))).toBe(false);

    const plan: Plan = {
      name: '保留跨田组合',
      layout: { ...g.layout },
      groups: groups.map((item) => ({ ...item })),
      steps: [],
      warnings: [],
      phase: 'daily',
    };
    const report = inspectGarden(g, plan);
    expect(report.groups).toHaveLength(1);
    expect(report.issues.filter((issue) => issue.kind === '计划组无效')).toEqual([]);
    expect(report.issues.some((issue) => issue.message.includes('同一块田'))).toBe(false);

    const applied = applyPlan(g, plan);
    expect(applied.layout).toEqual(g.layout);
    expect(applied.stock).toEqual(g.stock);
    expect(JSON.stringify(g)).toBe(before);
  });

  it('optimize(g, daily) 保留跨田现有组，不再静默返回 0 组 0 步', () => {
    const g = adjacentFieldsGarden();
    const before = JSON.stringify(g);
    const plans = optimize(g, 'daily');
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.groups).toHaveLength(1);
      expect(plan.groups[0]?.child).toBe('炽橙向日葵');
      expect(plan.steps).toHaveLength(0);
      expect(() => applyPlan(g, plan)).not.toThrow();
    }
    expect(JSON.stringify(g)).toBe(before);
  });

  it('跨田组校验的 issues.field 归属到出错格所在的田，而不是一律归到亲本 A 的田', () => {
    const g = adjacentFieldsGarden();
    g.fields = g.fields.map((field) =>
      field.id === 'east'
        ? {
            ...field,
            policy: {
              preferred: [],
              allowed: [],
              mix: false,
              role: 'reserve' as const,
              maxTasks: null,
              template: 'auto' as const,
              purposeLocked: false,
              gap: 0,
            },
          }
        : field,
    );
    const plan: Plan = {
      name: '东田不是繁育区',
      layout: { ...g.layout },
      groups: [{ a: '2,1', b: '3,1', space: '3,2', child: '炽橙向日葵' }],
      steps: [],
      warnings: [],
      phase: 'daily',
    };
    const report = inspectGarden(g, plan);
    const issue = report.issues.find((item) => item.message.includes('不是繁育区'));
    expect(issue).toBeDefined();
    expect(issue?.field).toBe('east');
    expect(issue?.pos).toBe('3,1');
    expect(() => applyPlan(g, plan)).toThrow(/东田.*不是繁育区/);
  });

  it('相邻禁止混种且种植不同花系时，生花位不得跨入异种田，且规划/检查/执行一致', () => {
    const g = fresh().garden;
    g.formation = 'optimal';
    const basePolicy: Policy = {
      preferred: [],
      allowed: [],
      mix: false,
      role: 'breed',
      maxTasks: null,
      template: 'auto',
      purposeLocked: false,
      gap: 0,
    };
    g.fields = [
      { id: 'west', name: '向日葵田', x: 1, y: 1, w: 2, h: 2, locked: false, policy: { ...basePolicy, preferred: ['向日葵'] } },
      { id: 'east', name: '百合田', x: 3, y: 1, w: 2, h: 2, locked: false, policy: { ...basePolicy, preferred: ['百合'] } },
    ];
    g.layout = {
      '2,1': { id: '红向日葵', stage: 'plant' },
      '2,2': { id: '黄向日葵', stage: 'plant' },
      '3,1': { id: '白百合', stage: 'plant' },
    };
    g.stock = {};
    g.rules = { ...g.rules, eligible: ['plant'], isolate: false, community: true, limit: null };

    // 2,1 与 2,2 唯一相邻空位在西田的 1,1 / 1,2，不得跨入东田 3,2（东田 !mix 且含百合）
    const groups = currentGroups(g);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.space.startsWith('1,')).toBe(true);

    // 故意构造跨入异种 !mix 田的非法生花位计划：applyPlan 必须拒绝
    const illegal: Plan = {
      name: '非法跨田生花位',
      layout: { ...g.layout },
      groups: [{ a: '2,1', b: '2,2', space: '3,2', child: '炽橙向日葵' }],
      steps: [],
      warnings: [],
      phase: 'initial',
    };
    expect(() => applyPlan(g, illegal)).toThrow(/百合田.*未允许混种/);

    for (const phase of ['daily', 'initial'] as const) {
      const plans = optimize(g, phase);
      expect(plans.length).toBeGreaterThan(0);
      for (const plan of plans) {
        expect(() => applyPlan(g, plan)).not.toThrow();
        const report = inspectGarden(g, plan);
        expect(report.issues.filter((i) => i.kind === '区域用途冲突')).toEqual([]);
      }
    }
  });

  it('相邻禁止混种但同花系时允许跨田成组，并遵守跨田 maxTasks=1 上限', () => {
    const g = fresh().garden;
    g.formation = 'optimal';
    const basePolicy: Policy = {
      preferred: ['向日葵'],
      allowed: [],
      mix: false,
      role: 'breed',
      maxTasks: 1,
      template: 'auto',
      purposeLocked: false,
      gap: 0,
    };
    g.fields = [
      { id: 'west', name: '西向日葵田', x: 1, y: 1, w: 2, h: 2, locked: false, policy: { ...basePolicy } },
      { id: 'east', name: '东向日葵田', x: 3, y: 1, w: 2, h: 2, locked: false, policy: { ...basePolicy } },
    ];
    g.layout = {
      '2,1': { id: '红向日葵', stage: 'plant' },
      '3,1': { id: '黄向日葵', stage: 'plant' },
      '1,1': { id: '绿向日葵', stage: 'plant' },
      '1,2': { id: '绿向日葵', stage: 'plant' },
    };
    g.stock = {};
    g.rules = { ...g.rules, eligible: ['plant'], isolate: false, community: true, limit: null };

    // maxTasks=1 时西田不能同时登记两个不同配方
    const groups = currentGroups(g);
    expect(groups.length).toBe(1);
    const badPlan: Plan = {
      name: '超限跨田配方',
      layout: { ...g.layout },
      groups: [
        { a: '2,1', b: '3,1', space: '3,2', child: '炽橙向日葵' },
        { a: '1,1', b: '1,2', space: '2,2', child: '奶黄向日葵' },
      ],
      steps: [],
      warnings: [],
      phase: 'initial',
    };
    expect(() => applyPlan(g, badPlan)).toThrow(/配方数上限/);

    const plans = optimize(g, 'daily');
    for (const plan of plans) {
      expect(() => applyPlan(g, plan)).not.toThrow();
    }
  });

  it('相邻锁定田不会成为跨田生花位，reserve 储备田在全部 5 阵型下均可 applyPlan', () => {
    const g = fresh().garden;
    g.formation = 'optimal';
    g.fields = [
      { id: 'west', name: '西田', x: 1, y: 1, w: 2, h: 2, locked: false },
      { id: 'locked', name: '锁定东田', x: 3, y: 1, w: 2, h: 2, locked: true },
    ];
    g.layout = {
      '2,1': { id: '红向日葵', stage: 'plant' },
      '2,2': { id: '黄向日葵', stage: 'plant' },
    };
    g.stock = {};
    g.rules = { ...g.rules, eligible: ['plant'], isolate: false, community: true, limit: null };
    const groups = currentGroups(g);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.space.startsWith('1,')).toBe(true);
    expect(() => applyPlan(g, {
      name: '锁定边界检查',
      layout: { ...g.layout },
      groups,
      steps: [],
      warnings: [],
      phase: 'daily',
    })).not.toThrow();

    // 储备田在 5 种阵型下均应通过 applyPlan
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
    for (const fm of ['optimal', 'dense', 'channels', 'checker', 'rows'] as Formation[]) {
      const rg = fresh().garden;
      rg.formation = fm;
      rg.fields = [
        { id: 'breed', name: '繁育田', x: 1, y: 1, w: 4, h: 4, locked: false },
        { id: 'res', name: '储备田', x: 7, y: 1, w: 4, h: 4, locked: false, policy: reservePolicy },
      ];
      rg.stock = {
        红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 },
        黄向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 },
        淡粉向日葵: { seed: 0, seedling: 0, bud: 0, plant: 3 },
      };
      const plans = optimize(rg, 'initial');
      expect(plans.length).toBeGreaterThan(0);
      for (const plan of plans) {
        expect(() => applyPlan(rg, plan)).not.toThrow();
      }
    }
  });
});
