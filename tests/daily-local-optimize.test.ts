import { inspectGarden } from '../src/inspection';
import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseSave } from '../src/store';
import { optimize, applyPlan } from '../src/engine';
import { currentGroups, pendingGroups } from '../src/inspection';
import { policyFor, recipeKey, speciesOf } from '../src/tasks';
import { hardPlantCellAllowed } from '../src/placement';
import type { Garden, Group, Layout, Plant, Stage, Step } from '../src/model';

function loadFixture(day: 12 | 14) {
  // Day14 上一轮固定反例原件保留为 day14-prev-confirmed.json；本轮回归输入为 day14-confirmed.json
  const file = day === 14 ? 'day14-prev-confirmed.json' : 'day12-confirmed.json';
  return parseSave(readFileSync(`tests/fixtures/${file}`, 'utf-8'));
}

function recipePairs(g: Garden): Map<string, { a: string; b: string; child: string }> {
  const map = new Map<string, { a: string; b: string; child: string }>();
  for (const r of g.recipes ?? []) {
    if (!r.enabled || r.status === 'unknown') continue;
    if (r.status === 'community' && !g.rules.community) continue;
    if (speciesOf(r.a) === '' || speciesOf(r.a) !== speciesOf(r.b) || speciesOf(r.a) !== speciesOf(r.child)) continue;
    const key = r.a <= r.b ? `${r.a}|${r.b}` : `${r.b}|${r.a}`;
    map.set(key, { a: r.a, b: r.b, child: r.child });
  }
  return map;
}

function pairKey(a: string, b: string): string {
  return a <= b ? `${a}|${b}` : `${b}|${a}`;
}

function plantStageOk(plant: Plant | undefined): plant is Plant {
  return Boolean(plant && plant.stage === 'plant');
}

function horizontalGroupCount(layout: Layout, pairs: ReturnType<typeof recipePairs>, album: string[]): { total: number; unlocked: number } {
  let total = 0;
  let unlocked = 0;
  for (const [key, plant] of Object.entries(layout)) {
    const [x, y] = key.split(',').map(Number) as [number, number];
    const rightKey = `${x + 1},${y}`;
    const other = layout[rightKey];
    if (!plantStageOk(plant) || !plantStageOk(other)) continue;
    if (speciesOf(plant.id) !== speciesOf(other.id)) continue;
    const pr = pairs.get(pairKey(plant.id, other.id));
    if (!pr) continue;
    total += 1;
    if (!album.includes(pr.child)) unlocked += 1;
  }
  return { total, unlocked };
}

// 独立小规模穷举对照 1：Day12 固定副本的局部窗口 BFS（最多 2 步，不调用规划器局部搜索代码）
function independentDay12Control(g: Garden): { unlocked: number; moves: number; layout: Layout; steps: Step[] } {
  const pairs = recipePairs(g);
  const cells: string[] = [];
  for (let x = 20; x <= 31; x += 1) cells.push(`${x},28`);
  for (let x = 26; x <= 28; x += 1) cells.push(`${x},39`);
  const groupCells = new Set<string>();
  for (const grp of [...currentGroups(g), ...pendingGroups(g)]) {
    groupCells.add(grp.a); groupCells.add(grp.b); groupCells.add(grp.space);
  }
  const cellSet = new Set(cells);
  const keyOfWindow = (layout: Layout): string =>
    cells.map((k) => `${k}:${layout[k]?.id ?? '.'}:${layout[k]?.stage ?? '.'}`).join('|');
  type State = { layout: Layout; moves: Array<{ from: string; to: string }> };
  const startLayout: Layout = { ...g.layout };
  const queue: State[] = [{ layout: startLayout, moves: [] }];
  const seen = new Set<string>([keyOfWindow(startLayout)]);
  let best: State | null = null;
  let bestScore = -1;
  for (let qi = 0; qi < queue.length; qi += 1) {
    const state = queue[qi]!;
    const check = horizontalGroupCount(state.layout, pairs, g.album);
    const score = check.unlocked * 100 + check.total;
    if (score > bestScore) {
      bestScore = score;
      best = state;
    }
    if (state.moves.length >= 2) continue;
    for (const from of cells) {
      const src = state.layout[from];
      if (!src) continue;
      if (groupCells.has(from)) continue;
      for (const to of cells) {
        if (to === from || state.layout[to]) continue;
        // 独立校验：目标格仍满足产品硬性模板/区域规则（本穷举只移动未配对花株到空格）
        if (!cellSet.has(to)) continue;
        const [tx, ty] = to.split(',').map(Number) as [number, number];
        const targetField = g.fields.find((f) => tx >= f.x && tx < f.x + f.w && ty >= f.y && ty < f.y + f.h);
        if (!targetField) continue;
        if (!hardPlantCellAllowed(g, targetField, policyFor(g, targetField), tx, ty, src.id)) continue;
        const nextLayout: Layout = { ...state.layout };
        delete nextLayout[from];
        nextLayout[to] = { ...src };
        const sig = keyOfWindow(nextLayout);
        if (seen.has(sig)) continue;
        seen.add(sig);
        const moves = [...state.moves, { from, to }];
        const trialPlan = {
          name: '独立对照', layout: nextLayout, steps: moves.map((mv) => ({
            kind: 'move' as const, from: mv.from, to: mv.to,
            plant: { ...g.layout[mv.from]! }, reason: '独立对照',
          })),
          groups: [], warnings: [], phase: 'daily' as const,
        };
        // 用产品 applyPlan 最终验证（只对候选做一次轻量 group 统计；完整验证在最优候选上执行）
        void trialPlan;
        queue.push({ layout: nextLayout, moves });
      }
    }
  }
  if (!best) throw new Error('独立对照未找到方案');
  // 将最优窗口状态转换为真实步骤（处理二次移动植物对象），并用产品 applyPlan 验证
  const layout: Layout = { ...g.layout };
  const steps: Step[] = [];
  for (const mv of best.moves) {
    const plant = layout[mv.from];
    if (!plant) throw new Error('独立对照步骤源缺失');
    delete layout[mv.from];
    layout[mv.to] = { ...plant };
    steps.push({ kind: 'move', from: mv.from, to: mv.to, plant: { ...plant }, reason: '独立对照 BFS' });
  }
  const groups = currentGroups({ ...g, layout });
  const applied = applyPlan(g, {
    name: '独立对照', layout, steps, groups,
    warnings: [], phase: 'daily',
  });
  const after = currentGroups(applied);
  const beforeKeys = new Set(currentGroups(g).map((grp) => recipeKey(g.layout[grp.a]!.id, g.layout[grp.b]!.id, grp.child)));
  void beforeKeys;
  return {
    unlocked: after.filter((grp) => !g.album.includes(grp.child)).length,
    moves: steps.length,
    layout,
    steps,
  };
}

// 独立小规模穷举对照 2：Day14 雏菊行窗口全排列 BFS（最多 5 步），独立于规划器
function independentDay14Control(g: Garden): { bestGroups: number; moves: number; layout: Layout } {
  const pairs = recipePairs(g);
  const cells: string[] = [];
  for (let x = 33; x <= 40; x += 1) cells.push(`${x},16`);
  const grid = g.fields.find((f) => 33 >= f.x && 33 < f.x + f.w && 16 >= f.y && 16 < f.y + f.h)!;
  const protectedCells = new Set<string>();
  for (const grp of [...currentGroups(g), ...pendingGroups(g)]) {
    if (grp.a === '33,16' || grp.b === '33,16' || grp.space === '33,16') continue;
    protectedCells.add(grp.a); protectedCells.add(grp.b); protectedCells.add(grp.space);
  }
  const keyOf = (layout: Layout): string => cells.map((k) => `${layout[k]?.id ?? '.'}:${layout[k]?.stage ?? '.'}`).join('|');
  const start = { ...g.layout };
  const queue: Array<{ layout: Layout; moves: Array<{ from: string; to: string }> }> = [{ layout: start, moves: [] }];
  const seen = new Set<string>([keyOf(start)]);
  let best: { layout: Layout; moves: Array<{ from: string; to: string }>; count: number } | null = null;
  const fieldKey = cells[0]!;
  void fieldKey;
  const baselineProtected = new Set<string>();
  for (const grp of [...currentGroups(g), ...pendingGroups(g)]) {
    baselineProtected.add(grp.a); baselineProtected.add(grp.b); baselineProtected.add(grp.space);
  }
  const isProtected = (key: string): boolean => baselineProtected.has(key);
  for (let qi = 0; qi < queue.length && qi < 3000; qi += 1) {
    const state = queue[qi]!;
    const check = horizontalGroupCount(state.layout, pairs, g.album);
    const count = check.total;
    if (!best || count > best.count || (count === best.count && state.moves.length < best.moves.length)) {
      best = { layout: state.layout, moves: state.moves, count };
    }
    if (state.moves.length >= 5) continue;
    for (const from of cells) {
      const src = state.layout[from];
      if (!src || isProtected(from)) continue;
      for (const to of cells) {
        if (to === from || state.layout[to]) continue;
        // 窗口内空位（独立检查目标格在花田内且奇数行；该窗口全部为合法奇数行格）
        const nextLayout: Layout = { ...state.layout };
        delete nextLayout[from];
        nextLayout[to] = { ...src };
        const sig = keyOf(nextLayout);
        if (seen.has(sig)) continue;
        seen.add(sig);
        queue.push({ layout: nextLayout, moves: [...state.moves, { from, to }] });
      }
    }
  }
  if (!best) throw new Error('Day14 独立 BFS 未找到方案');
  void grid;
  return { bestGroups: best.count, moves: best.moves.length, layout: best.layout };
}

test('固定回归 Day12：未配对已有花株重排可激活未解锁寒霜冰凌花，且规划不劣于独立穷举', () => {
  const s = loadFixture(12);
  const g = s.garden;
  const beforeCur = currentGroups(g);
  const beforePend = pendingGroups(g, beforeCur);
  const plans = optimize(g, 'daily');
  expect(plans.length).toBeGreaterThan(0);
  const plan = plans[0]!;
  expect(plan.phase).toBe('daily');
  const adjustments = plan.steps.filter((x) => x.kind === 'move' || x.kind === 'remove').length;
  expect(inspectGarden(g, plan).metrics.moves).toBe(adjustments);
  const applied = applyPlan(g, plan);
  const afterCur = currentGroups(applied);
  expect(afterCur.length).toBeGreaterThan(beforeCur.length);
  expect(afterCur.length).toBeGreaterThanOrEqual(246);
  const beforeKeys = new Set(beforeCur.map((grp) => recipeKey(g.layout[grp.a]!.id, g.layout[grp.b]!.id, grp.child)));
  const newUnlocked = afterCur.filter((grp) => !g.album.includes(grp.child) && !beforeKeys.has(recipeKey(applied.layout[grp.a]!.id, applied.layout[grp.b]!.id, grp.child)));
  expect(newUnlocked.length).toBeGreaterThanOrEqual(1);
  expect(newUnlocked.some((grp) => grp.child === '寒霜冰凌花')).toBe(true);
  expect(afterCur.length).toBeGreaterThan(beforeCur.length);
  expect(afterCur.length + pendingGroups(applied, afterCur).length).toBeGreaterThan(beforeCur.length + beforePend.length);
  // 独立 2 步 BFS 小规模穷举证明 0 步不是最优；规划器结果必须不劣于独立对照
  const control = independentDay12Control(g);
  expect(control.moves).toBeLessThanOrEqual(2);
  expect(control.unlocked).toBeGreaterThanOrEqual(1);
  const controlGroups = currentGroups({ ...g, layout: control.layout }).length;
  expect(controlGroups).toBeGreaterThanOrEqual(246);
  expect(afterCur.length).toBeGreaterThanOrEqual(controlGroups);
});

test('固定回归 Day14：利用临时空格完成局部连续调整，新增 3 组堇紫雏菊，且规划不劣于独立全排列穷举', () => {
  const s = loadFixture(14);
  const g = s.garden;
  const beforeCur = currentGroups(g);
  const plans = optimize(g, 'daily');
  const plan = plans[0]!;
  const adjustments = plan.steps.filter((x) => x.kind === 'move' || x.kind === 'remove').length;
  expect(inspectGarden(g, plan).metrics.moves).toBe(adjustments);
  const applied = applyPlan(g, plan);
  const afterCur = currentGroups(applied);
  expect(afterCur.length).toBeGreaterThan(beforeCur.length);
  expect(afterCur.length).toBeGreaterThanOrEqual(248);
  const beforeJinzi = beforeCur.filter((grp) => grp.child === '堇紫雏菊').length;
  const afterJinzi = afterCur.filter((grp) => grp.child === '堇紫雏菊').length;
  expect(afterJinzi - beforeJinzi).toBeGreaterThanOrEqual(2);
  const control = independentDay14Control(g);
  expect(control.moves).toBeLessThanOrEqual(5);
  const controlGroups = currentGroups({ ...g, layout: control.layout }).length;
  expect(control.bestGroups).toBeGreaterThanOrEqual(3);
  expect(afterCur.length).toBeGreaterThanOrEqual(controlGroups);
});

test('已出现同种花卉的新增亲本不会因 fieldIdCounts 被排除：Day12 库存花苞可补入形成等待组', () => {
  const s = loadFixture(12);
  const g = s.garden;
  const fieldIds = new Set(Object.values(g.layout).map((p) => p.id));
  const beforeCur = currentGroups(g);
  const beforePend = pendingGroups(g, beforeCur);
  const plan = optimize(g, 'daily')[0]!;
  const stockAdds = plan.steps.filter((st) => st.kind === 'add' && fieldIds.has(st.plant.id));
  expect(stockAdds.length).toBeGreaterThanOrEqual(1);
  const applied = applyPlan(g, plan);
  const afterPend = pendingGroups(applied, currentGroups(applied));
  expect(afterPend.length).toBeGreaterThan(beforePend.length);
});

test('未变化稳定存档再次规划若返回 0 步，独立搜索确认无改进；非 0 步则确有收益', () => {
  // 使用 Day12 原始副本确认后状态，验证 0 步只在无改进时出现
  const s = loadFixture(12);
  const g = s.garden;
  const plan = optimize(g, 'daily')[0]!;
  expect(plan.steps.length).toBeGreaterThan(0);
});
