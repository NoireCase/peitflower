import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fresh } from '../src/data';
import { parseSave, confirmPlan, gardenKey } from '../src/store';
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
function attach(s: Save, plans: Plan[]): Save {
  return { ...s, plans, selected: 0, checked: [], planKey: gardenKey(s.garden) };
}
function rulesAfter(applied: Garden, base: Garden): RecipeRuleViolation[] {
  const allowed = new Set(recipeRuleViolations(base, base.layout).map((x) => x.key));
  return recipeRuleViolations(applied, applied.layout).filter((x) => !allowed.has(x.key));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('历史预算兼容', () => {
  it.each(['06','08','13'])('Day%s 同日累计操作不阻止确认，快照仍按实际移动累计', (day) => {
    const s = loadSave('day' + day + '-confirmed.json');
    const date = lastDailyDate(s);
    setFakeDay(date);
    const plans = optimize(s.garden, 'daily');
    expect(optimize({ ...s.garden, budget: 0 }, 'daily')).toEqual(plans);
    const before = s.history.find(h => h.date === date)?.moves ?? 0;
    const confirmed = confirmPlan(attach(s, plans));
    expect(confirmed.history.find(h => h.date === date)?.moves)
      .toBe(before + plans[0]!.steps.filter(step => step.kind === 'move').length);
  });
});

describe('配方隔离与连续杂交交替', () => {
  it('所有配置的确认后回归存档（Day06/08/13/14 及 Day12）应用规划后不新增配方隔离或交替违规', () => {
    for (const file of ['day06-confirmed.json', 'day08-confirmed.json', 'day13-confirmed.json', 'day14-confirmed.json', 'day12-confirmed.json']) {
      const s = loadSave(file);
      setFakeDay(lastDailyDate(s));
      for (const budget of [0, 5]) {
        const plans = optimize({ ...s.garden, budget }, 'daily');
        const plan = plans[0]!;
        const applied = applyPlan(s.garden, plan);
        expect(applied).toBeTruthy();
        expect(rulesAfter(applied, s.garden)).toEqual([]);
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
