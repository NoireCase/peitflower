import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fresh } from '../src/data';
import { parseSave, confirmPlan, dailyRemainingBudget, gardenKey } from '../src/store';
import { optimize, applyPlan } from '../src/engine';
import {
  recipeRuleViolations,
  type RecipeRuleViolation,
} from '../src/placement';
import type { Garden, Plan, Save } from '../src/model';

function loadSave(file: string): Save {
  return parseSave(readFileSync(`tests/fixtures/${file}`, 'utf-8'));
}
function lastDailyDate(s: Save): string {
  for (let i = s.history.length - 1; i >= 0; i -= 1) {
    const d = s.history[i]?.date ?? '';
    if (!d.includes('恢复前备份')) return d;
  }
  return '2026-12-24';
}
function setFakeDay(date: string): void {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  vi.useFakeTimers();
  vi.setSystemTime(new Date(y, m - 1, d, 9, 0, 0));
}
function adjustmentsOf(plan: Plan): number {
  return plan.steps.filter((x) => x.kind === 'move' || x.kind === 'remove').length;
}
function attach(s: Save, plans: Plan[]): Save {
  return { ...s, plans, selected: 0, checked: [], planKey: gardenKey(s.garden) };
}
function rulesAfter(applied: Garden, base: Garden): RecipeRuleViolation[] {
  const allowed = new Set(recipeRuleViolations(base, base.layout).map((x) => x.key));
  return recipeRuleViolations(applied, applied.layout).filter((x) => !allowed.has(x.key));
}
function pruneTodaySnapshot(s: Save, date: string): Save {
  const next = JSON.parse(JSON.stringify(s)) as Save;
  next.history = next.history.filter((h) => h.date !== date);
  return next;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('每日累计调整预算', () => {
  it('Day06 / Day08 / Day13 确认后同模拟日期：剩余预算为 0，生成建议不再含搬动/回收，再次确认不增加累计', () => {
    for (const file of ['day06-confirmed.json', 'day08-confirmed.json', 'day13-confirmed.json']) {
      const s = loadSave(file);
      const date = lastDailyDate(s);
      setFakeDay(date);
      expect(s.garden.budget).toBe(5);
      expect(dailyRemainingBudget(s)).toBe(0);
      const remaining = dailyRemainingBudget(s)!;
      const plans = optimize({ ...s.garden, budget: remaining }, 'daily');
      expect(plans.length).toBeGreaterThan(0);
      const plan = plans[0]!;
      expect(adjustmentsOf(plan)).toBe(0);
      expect(plan.steps.every((step) => step.kind === 'add')).toBe(true);
      const confirmed = confirmPlan(attach(s, plans));
      const todaySnap = confirmed.history.find((h) => h.date === date);
      expect(todaySnap?.moves).toBe(5);
      expect(dailyRemainingBudget(confirmed)).toBe(0);
      // 超出剩余预算的直接建议必须被确认执行拒绝，库存/历史不变
      const fullPlans = optimize(s.garden, 'daily');
      const over = fullPlans.find((p) => adjustmentsOf(p) > 0);
      expect(over).toBeDefined();
      expect(() => confirmPlan(attach(s, [over!]))).toThrow(/剩余调整预算/);
      expect(() => confirmPlan(attach(s, [over!]))).toThrow(/move\/remove|调整/);
      vi.useRealTimers();
    }
  });

  it('move 与 remove 都计入调整预算：多份方案同日累计不超过 5，add 不计入；次日自动恢复', () => {
    const base = loadSave('day13-confirmed.json');
    const date = lastDailyDate(base);
    setFakeDay(date);
    const s = pruneTodaySnapshot(base, date);
    expect(dailyRemainingBudget(s)).toBe(5);

    const firstPlans = optimize({ ...s.garden, budget: dailyRemainingBudget(s)! }, 'daily');
    const first = firstPlans[0]!;
    const firstAdj = adjustmentsOf(first);
    expect(firstAdj).toBeGreaterThan(0);
    expect(firstAdj).toBeLessThanOrEqual(5);
    expect(first.steps.some((x) => x.kind === 'remove')).toBe(true);
    const afterFirst = confirmPlan(attach(s, firstPlans));
    const snap1 = afterFirst.history.find((h) => h.date === date);
    expect(snap1?.moves).toBe(firstAdj);
    expect(dailyRemainingBudget(afterFirst)).toBe(5 - firstAdj);

    // 剩余预算内再生成并确认（move/remove 合计 <= 剩余）
    const remaining2 = dailyRemainingBudget(afterFirst)!;
    const secondPlans = optimize({ ...afterFirst.garden, budget: remaining2 }, 'daily');
    const second = secondPlans[0]!;
    const secondAdj = adjustmentsOf(second);
    expect(secondAdj).toBeLessThanOrEqual(remaining2);
    const afterSecond = confirmPlan(attach(afterFirst, secondPlans));
    const snap2 = afterSecond.history.find((h) => h.date === date);
    expect(snap2?.moves).toBeLessThanOrEqual(5);
    expect(snap2?.moves).toBe(firstAdj + secondAdj);
    const remaining3 = dailyRemainingBudget(afterSecond)!;
    expect(remaining3).toBe(5 - firstAdj - secondAdj);

    // 已用完预算仍允许只含 add 的方案确认
    const thirdPlans = optimize({ ...afterSecond.garden, budget: remaining3 }, 'daily');
    const third = thirdPlans[0]!;
    expect(adjustmentsOf(third)).toBe(0);
    const afterThird = confirmPlan(attach(afterSecond, thirdPlans));
    expect(afterThird.history.find((h) => h.date === date)?.moves).toBe(firstAdj + secondAdj);

    // 次日预算自动恢复
    const nextDay = new Date(date + 'T09:00:00');
    nextDay.setDate(nextDay.getDate() + 1);
    vi.setSystemTime(nextDay);
    expect(dailyRemainingBudget(afterThird)).toBe(5);
  });

  it('初始重排不占用每日预算（store 层语义由 store.test 同时覆盖）', () => {
    const base = loadSave('day06-confirmed.json');
    const date = lastDailyDate(base);
    setFakeDay(date);
    expect(dailyRemainingBudget(base)).toBe(0);
    // 初始规划不受每日预算限制：直接构造带预算的 Garden 调用 optimize(initial) 不抛预算错误
    const tiny = fresh().garden;
    tiny.fields = [{ id: 'f', name: '田', x: 1, y: 1, w: 4, h: 2, locked: false }];
    tiny.layout = {};
    tiny.stock = { 红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 } };
    tiny.budget = 0;
    tiny.rules = { ...tiny.rules, eligible: ['plant'], community: true };
    const plans = optimize(tiny, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
  });
});

describe('配方隔离与连续杂交交替', () => {
  it('所有配置的确认后回归存档（Day06/08/13/14 及 Day12）应用规划后不新增配方隔离或交替违规', () => {
    for (const file of ['day06-confirmed.json', 'day08-confirmed.json', 'day13-confirmed.json', 'day14-confirmed.json', 'day12-confirmed.json']) {
      const s = loadSave(file);
      setFakeDay(lastDailyDate(s));
      // 用完整设置预算生成规划，模拟“满载时继续提高利用率/安置花苞”的最激进场景
      for (const budget of [5, dailyRemainingBudget(s) ?? 5]) {
        const plans = optimize({ ...s.garden, budget }, 'daily');
        const plan = plans[0]!;
        const applied = applyPlan(s.garden, plan);
        expect(applied).toBeTruthy();
        expect(rulesAfter(applied, s.garden)).toEqual([]);
        // 规划结果每行均无新增隔离/交替违规；计划步骤中的 move/remove 不超过该预算
        expect(adjustmentsOf(plan)).toBeLessThanOrEqual(budget);
      }
      vi.useRealTimers();
    }
  });

  it('满载极限场景不允许为了填空破坏同品种不同配方隔离或 ABAB 交替', () => {
    const field = { id: 'f', name: 'A', x: 1, y: 1, w: 12, h: 2, locked: false };
    const mk = (layout: Garden['layout'], stock: Garden['stock']): Garden => {
      const g = fresh().garden;
      g.formation = 'rows';
      g.fields = [field];
      g.layout = layout;
      g.stock = stock;
      g.album = ['白冰凌花', '红冰凌花', '白雏菊', '黄雏菊', '青雏菊'];
      g.rules = { ...g.rules, eligible: ['plant'], community: true };
      g.budget = 5;
      return g;
    };
    // 两个不同配方同种相邻（白雏菊×黄雏菊→淡粉雏菊 | 青雏菊×青雏菊→青夏雏菊）应被 applyPlan 拒绝
    const isoBase = mk({}, {
      白雏菊: { seed: 0, seedling: 0, bud: 0, plant: 1 },
      黄雏菊: { seed: 0, seedling: 0, bud: 0, plant: 1 },
      青雏菊: { seed: 0, seedling: 0, bud: 0, plant: 2 },
    });
    const isoLayout: Garden['layout'] = {
      '1,1': { id: '白雏菊', stage: 'plant' },
      '2,1': { id: '黄雏菊', stage: 'plant' },
      '3,1': { id: '青雏菊', stage: 'plant' },
      '4,1': { id: '青雏菊', stage: 'plant' },
    };
    const isoPlan: Plan = {
      name: '破坏隔离', layout: isoLayout, warnings: [], phase: 'daily',
      groups: [
        { a: '1,1', b: '2,1', space: '1,2', child: '淡粉雏菊' },
        { a: '3,1', b: '4,1', space: '3,2', child: '青夏雏菊' },
      ],
      steps: [
        { kind: 'add', to: '1,1', plant: { id: '白雏菊', stage: 'plant' }, reason: 't' },
        { kind: 'add', to: '2,1', plant: { id: '黄雏菊', stage: 'plant' }, reason: 't' },
        { kind: 'add', to: '3,1', plant: { id: '青雏菊', stage: 'plant' }, reason: 't' },
        { kind: 'add', to: '4,1', plant: { id: '青雏菊', stage: 'plant' }, reason: 't' },
      ],
    };
    expect(() => applyPlan(isoBase, isoPlan)).toThrow(/同品种不同配方.*空格/);

    // 隔离空格存在时合法：把 x3 留空，两组分别在 1-2 与 4-5
    const isoOkLayout: Garden['layout'] = {
      '1,1': { id: '白雏菊', stage: 'plant' },
      '2,1': { id: '黄雏菊', stage: 'plant' },
      '4,1': { id: '青雏菊', stage: 'plant' },
      '5,1': { id: '青雏菊', stage: 'plant' },
    };
    const isoOkPlan: Plan = {
      name: '保留隔离空格', layout: isoOkLayout, warnings: [], phase: 'daily',
      groups: [
        { a: '1,1', b: '2,1', space: '1,2', child: '淡粉雏菊' },
        { a: '4,1', b: '5,1', space: '4,2', child: '青夏雏菊' },
      ],
      steps: [
        { kind: 'add', to: '1,1', plant: { id: '白雏菊', stage: 'plant' }, reason: 't' },
        { kind: 'add', to: '2,1', plant: { id: '黄雏菊', stage: 'plant' }, reason: 't' },
        { kind: 'add', to: '4,1', plant: { id: '青雏菊', stage: 'plant' }, reason: 't' },
        { kind: 'add', to: '5,1', plant: { id: '青雏菊', stage: 'plant' }, reason: 't' },
      ],
    };
    expect(applyPlan(isoBase, isoOkPlan)).toBeTruthy();

    // 连续杂交 ABBA（白红红白）应被 applyPlan 拒绝；ABAB 或 BABA 合法
    const altBase = mk({}, {
      白冰凌花: { seed: 0, seedling: 0, bud: 0, plant: 2 },
      红冰凌花: { seed: 0, seedling: 0, bud: 0, plant: 2 },
    });
    const altGroups = [
      { a: '1,1', b: '2,1', space: '1,2', child: '奶桃冰凌花' },
      { a: '3,1', b: '4,1', space: '4,2', child: '奶桃冰凌花' },
    ];
    const abba: Garden['layout'] = {
      '1,1': { id: '白冰凌花', stage: 'plant' },
      '2,1': { id: '红冰凌花', stage: 'plant' },
      '3,1': { id: '红冰凌花', stage: 'plant' },
      '4,1': { id: '白冰凌花', stage: 'plant' },
    };
    const altPlan = (layout: Garden['layout']): Plan => ({
      name: '交替检查', layout, warnings: [], phase: 'daily', groups: altGroups,
      steps: Object.entries(layout).map(([to, plant]) => ({ kind: 'add' as const, to, plant: { ...plant }, reason: 't' })),
    });
    expect(() => applyPlan(altBase, altPlan(abba))).toThrow(/交替排列/);
    const abab: Garden['layout'] = {
      '1,1': { id: '白冰凌花', stage: 'plant' },
      '2,1': { id: '红冰凌花', stage: 'plant' },
      '3,1': { id: '白冰凌花', stage: 'plant' },
      '4,1': { id: '红冰凌花', stage: 'plant' },
    };
    expect(applyPlan(altBase, altPlan(abab))).toBeTruthy();
    const baba: Garden['layout'] = {
      '1,1': { id: '红冰凌花', stage: 'plant' },
      '2,1': { id: '白冰凌花', stage: 'plant' },
      '3,1': { id: '红冰凌花', stage: 'plant' },
      '4,1': { id: '白冰凌花', stage: 'plant' },
    };
    expect(applyPlan(altBase, altPlan(baba))).toBeTruthy();
  });
});
