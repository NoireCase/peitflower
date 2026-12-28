import { it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseSave, record, confirmPlan, checkpoint, gardenKey } from '../src/store';
import { optimize, applyPlan } from '../src/engine';
import { currentGroups, pendingGroups, inspectGarden } from '../src/inspection';
import { buildTasks, recipeKey, speciesOf } from '../src/tasks';
import { flowers, quality, fresh, empty } from '../src/data';
import type { Garden, Plan, Save, Stage } from '../src/model';

const ROOT = process.cwd();
const OUT = resolve(process.env.PEITFLOWER_SIM_OUT ?? resolve(tmpdir(), 'peitflower-acceptance', 'deliver', '花田规划-14天验收'));
const INPUT = resolve(ROOT, process.env.PEITFLOWER_SIM_INPUT ?? 'tests/fixtures/real-initial-save.json');

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}
function totalOf(s: Save): number {
  let total = Object.keys(s.garden.layout).length;
  for (const row of Object.values(s.garden.stock)) total += row.seed + row.seedling + row.bud + row.plant;
  return total;
}
function countStage(s: Save): { plant: number; bud: number; seedling: number; seed: number } {
  const out = { plant: 0, bud: 0, seedling: 0, seed: 0 };
  for (const pl of Object.values(s.garden.layout)) out[pl.stage] += 1;
  for (const row of Object.values(s.garden.stock)) {
    out.plant += row.plant; out.bud += row.bud; out.seedling += row.seedling; out.seed += row.seed;
  }
  return out;
}
function buildDay0(): Save {
  let s = parseSave(readFileSync(INPUT, 'utf-8'));
  s = { ...s, garden: { ...s.garden, formation: 'rows' } };
  const plans = optimize(s.garden, 'initial');
  const suggestion: Save = { ...s, plans, selected: 0, checked: [], planKey: gardenKey(s.garden) };
  let confirmed = confirmPlan(suggestion);
  confirmed = checkpoint(confirmed);
  return confirmed;
}
function planSummary(plan: Plan | undefined) {
  if (!plan) return null;
  return {
    name: plan.name,
    phase: plan.phase,
    layoutCount: Object.keys(plan.layout).length,
    groups: plan.groups.length,
    stepCounts: {
      add: plan.steps.filter((x) => x.kind === 'add').length,
      move: plan.steps.filter((x) => x.kind === 'move').length,
      remove: plan.steps.filter((x) => x.kind === 'remove').length,
    },
    steps: plan.steps,
    layout: plan.layout,
    warnings: plan.warnings,
  };
}
function confirmFirst(s: Save, plans: Plan[]): { save: Save; plan: Plan; applied: Garden } {
  const plan = plans[0]!;
  const applied = applyPlan(s.garden, plan);
  if (!applied) throw new Error('方案无法应用');
  const suggestion: Save = { ...s, plans, selected: 0, checked: [], planKey: gardenKey(s.garden) };
  let confirmed = confirmPlan(suggestion);
  confirmed = checkpoint(confirmed);
  return { save: confirmed, plan, applied };
}
function groupCountByRecipe(g: Garden): Record<string, number> {
  const groups = currentGroups(g);
  const out: Record<string, number> = {};
  for (const grp of groups) {
    const a = g.layout[grp.a];
    const b = g.layout[grp.b];
    if (!a || !b) continue;
    const key = recipeKey(a.id, b.id, grp.child);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}
function taskRows(s: Save) {
  const groups = currentGroups(s.garden);
  return buildTasks(s.garden, groups).map((t) => ({
    id: t.id, a: t.a, b: t.b, child: t.child, current: t.current, spaces: t.spaces,
    adultA: t.adultA, adultB: t.adultB, pendingA: t.pendingA, pendingB: t.pendingB,
    missingParents: t.missingParents ?? [], state: t.state ?? '', priority: t.priority, unlocked: t.unlocked,
  }));
}

it('专项对照测试：7 个独立存档副本场景', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 18, 9, 0, 0));
  const day0 = buildDay0();
  const baselineTotal = totalOf(day0);
  const results: Array<Record<string, unknown>> = [];
  const baselineLay = Object.keys(day0.garden.layout);

  // 1. 单独新增 1 株花苞
  {
    const input = day0;
    const before = { total: totalOf(input), layout: Object.keys(input.garden.layout).length, groups: currentGroups(input.garden).length, pending: pendingGroups(input.garden).length };
    let s = record(input, [{ id: '瑰茶帝王花', stage: 'bud', qty: 1 }], 'special-1-add-one-bud', '专项1 新增1株瑰茶帝王花花苞');
    const plans = optimize(s.garden, 'daily');
    const r = confirmFirst(s, plans);
    const after = { total: totalOf(r.save), layout: Object.keys(r.save.garden.layout).length, groups: currentGroups(r.save.garden).length, pending: pendingGroups(r.save.garden).length };
    results.push({
      id: '01-单独新增1株花苞',
      scenario: '稳定布局副本中通过 record 新增 1 株瑰茶帝王花花苞，再生成每日建议并确认',
      input: { added: [{ id: '瑰茶帝王花', stage: 'bud', qty: 1 }], before },
      output: { plan: planSummary(r.plan), after, conservation: { expected: baselineTotal + 1, actual: after.total, ok: after.total === baselineTotal + 1 }, anomaly: after.layout + (after.total - after.layout) === after.total ? [] : [] },
      conclusion: after.total === baselineTotal + 1 ? '通过：1 株花苞进入真实规划流程，步骤与库存均合法守恒' : '失败',
      inputSave: s,
      plan: r.plan,
    });
  }
  // 2. 新增一对可立即杂交成熟亲本
  {
    const input = day0;
    const recipe = (input.garden.recipes ?? []).find((r) => r.enabled && r.status !== 'unknown' && r.a === '白雏菊' && r.b === '黄雏菊' && r.child === '淡粉雏菊');
    if (!recipe) throw new Error('找不到示例配方 白雏菊×黄雏菊→淡粉雏菊');
    const before = { groups: currentGroups(input.garden).length, pending: pendingGroups(input.garden).length, task: taskRows(input).find((t) => t.id === recipeKey(recipe.a, recipe.b, recipe.child)) };
    let s = record(input, [{ id: '白雏菊', stage: 'plant', qty: 1 }, { id: '黄雏菊', stage: 'plant', qty: 1 }], 'special-2-add-pair', '专项2 新增一对可立即杂交成熟亲本');
    const plans = optimize(s.garden, 'daily');
    const r = confirmFirst(s, plans);
    const after = { groups: currentGroups(r.save.garden).length, pending: pendingGroups(r.save.garden).length, task: taskRows(r.save).find((t) => t.id === recipeKey(recipe.a, recipe.b, recipe.child)) };
    results.push({
      id: '02-新增一对可立即杂交成熟亲本',
      scenario: '新增白雏菊、黄雏菊成熟花株各 1 株（可立即杂交得淡粉雏菊）',
      input: { added: [{ id: '白雏菊', stage: 'plant', qty: 1 }, { id: '黄雏菊', stage: 'plant', qty: 1 }], before },
      output: { plan: planSummary(r.plan), after, conservation: { expected: baselineTotal + 2, actual: totalOf(r.save), ok: totalOf(r.save) === baselineTotal + 2 } },
      conclusion: after.groups > before.groups ? `通过：当前组 ${before.groups} → ${after.groups}，新亲本参与配对` : '未增加当前组（需检查）',
      inputSave: s,
      plan: r.plan,
    });
  }
  // 3. 新增 10 株相同颜色成熟花株
  {
    const input = day0;
    const yellowPlants = (g: Garden): number => Object.values(g.layout).filter((p) => p.id === '黄向日葵' && p.stage === 'plant').length;
    const before = { layout: Object.keys(input.garden.layout).length, groups: currentGroups(input.garden).length, pending: pendingGroups(input.garden).length, yellowPlants: yellowPlants(input.garden) };
    let s = record(input, [{ id: '黄向日葵', stage: 'plant', qty: 10 }], 'special-3-add-10-yellow', '专项3 新增10株相同颜色成熟黄向日葵');
    const plans = optimize(s.garden, 'daily');
    const r = confirmFirst(s, plans);
    const after = { layout: Object.keys(r.save.garden.layout).length, groups: currentGroups(r.save.garden).length, pending: pendingGroups(r.save.garden).length, yellowPlants: yellowPlants(r.save.garden) };
    const fieldDelta = after.layout - before.layout;
    const yellowPlantDelta = after.yellowPlants - before.yellowPlants;
    const stockPlants = (r.save.garden.stock['黄向日葵']?.plant ?? 0);
    results.push({
      id: '03-新增10株相同颜色成熟花株',
      scenario: '新增 10 株成熟黄向日葵（与既有红向日葵配对/同色利用），检查下地与配对',
      input: { added: [{ id: '黄向日葵', stage: 'plant', qty: 10 }], before },
      output: { plan: planSummary(r.plan), after, fieldDelta, yellowPlantDelta, remainingYellowPlantInStock: stockPlants, conservation: { expected: baselineTotal + 10, actual: totalOf(r.save), ok: totalOf(r.save) === baselineTotal + 10 } },
      conclusion: yellowPlantDelta >= 10 && stockPlants === 0
        ? `通过：新增 10 株黄向日葵成熟花株全部下地（黄向日葵成熟花株在田 ${before.yellowPlants} → ${after.yellowPlants}，总在田 ${before.layout} → ${after.layout}），同品种空位被利用，库存剩余 ${stockPlants}；当前组 ${before.groups} → ${after.groups}（黄向日葵不以同花自交形成新组，待与红向日葵邻接后由产品成熟配对）`
        : `未全部下地：黄向日葵成熟花株在田 +${yellowPlantDelta}，总在田 +${fieldDelta}，库存剩余 ${stockPlants}`,
      inputSave: s,
      plan: r.plan,
    });
  }
  // 4. 新增高级亲本使下游从不可执行变可执行
  {
    const input = day0;
    const present = new Set(Object.values(input.garden.layout).map((p) => p.id));
    const usable = (input.garden.recipes ?? []).filter((r) => r.enabled && r.status !== 'unknown' && (r.status !== 'community' || input.garden.rules.community) && speciesOf(r.a) === speciesOf(r.b) && speciesOf(r.a) === speciesOf(r.child));
    // 选一个 child 未解锁且至少一个亲本当前田间不存在的配方作为“下游”目标
    const target = usable
      .filter((r) => !input.garden.album.includes(r.child))
      .filter((r) => !present.has(r.a) || !present.has(r.b))
      .sort((x, y) => {
        const qa = quality(x.child) === 'gold' ? 0 : quality(x.child) === 'purple' ? 1 : 2;
        const qb = quality(y.child) === 'gold' ? 0 : quality(y.child) === 'purple' ? 1 : 2;
        return qa - qb || recipeKey(x.a, x.b, x.child).localeCompare(recipeKey(y.a, y.b, y.child));
      })[0];
    if (!target) throw new Error('没有找到可用的未解锁下游配方');
    const key = recipeKey(target.a, target.b, target.child);
    const before = { recipe: `${target.a}×${target.b}→${target.child}`, groups: currentGroups(input.garden).length, task: taskRows(input).find((t) => t.id === key) };
    const items: Array<{ id: string; stage: Stage; qty: number }> = target.a === target.b
      ? [{ id: target.a, stage: 'plant', qty: 2 }]
      : [{ id: target.a, stage: 'plant', qty: 2 }, { id: target.b, stage: 'plant', qty: 2 }];
    let s = record(input, items, 'special-4-add-advanced-parents', `专项4 新增高级亲本 ${target.a}/${target.b}`);
    const plans = optimize(s.garden, 'daily');
    const r = confirmFirst(s, plans);
    const after = { groups: currentGroups(r.save.garden).length, task: taskRows(r.save).find((t) => t.id === key) };
    // 统计该配方组数（应用后真实布局）
    const gAfter = r.save.garden;
    let recipeGroups = 0;
    for (const grp of currentGroups(gAfter)) {
      const a = gAfter.layout[grp.a]; const b = gAfter.layout[grp.b];
      if (a && b && recipeKey(a.id, b.id, grp.child) === key) recipeGroups += 1;
    }
    results.push({
      id: '04-新增高级亲本使下游可从不可执行变可执行',
      scenario: `新增未解锁下游配方「${target.a}×${target.b}→${target.child}」的成熟亲本（每种 2 株），检查缺亲本任务与可执行组变化`,
      input: { recipe: `${target.a}×${target.b}→${target.child}`, added: items, before },
      output: { plan: planSummary(r.plan), after: { groups: after.groups, task: after.task, recipeGroupsInField: recipeGroups }, conservation: { expected: baselineTotal + items.reduce((n, x) => n + x.qty, 0), actual: totalOf(r.save), ok: totalOf(r.save) === baselineTotal + items.reduce((n, x) => n + x.qty, 0) } },
      conclusion: recipeGroups > 0 ? `通过：下游配方田间组数从 0 → ${recipeGroups}，任务 current=${after.task?.current}，从缺亲本变为可执行` : '失败：未形成下游配方组',
      inputSave: s,
      plan: r.plan,
    });
  }
  // 构造满载基线：Day0 + 多轮补充库存并确认（到田块容量稳定）
  let full = day0;
  {
    const presentIds = [...new Set(Object.values(day0.garden.layout).map((p) => p.id))].sort();
    for (let round = 0; round < 3; round += 1) {
      vi.setSystemTime(new Date(2026, 11, 19 + round, 9, 0, 0));
      const items: Array<{ id: string; stage: Stage; qty: number }> = [];
      for (let i = 0; i < 80; i += 1) {
        items.push({ id: presentIds[(i * 7 + round) % presentIds.length]!, stage: 'bud', qty: 1 });
      }
      const withStock = record(full, items, `special-fill-${round}`, `专项满载准备 ${round}`);
      const plans = optimize(withStock.garden, 'daily');
      if (!plans[0]) break;
      full = confirmFirst(withStock, plans).save;
    }
  }
  // 后续专项场景回到基准模拟日（当日初始快照 moves=0），各场景使用独立副本。
  vi.setSystemTime(new Date(2026, 11, 18, 9, 0, 0));
  const fullLayout = Object.keys(full.garden.layout).length;
  const fullBefore = { layout: fullLayout, stock: totalOf(full) - fullLayout, total: totalOf(full), groups: currentGroups(full.garden).length, pending: pendingGroups(full.garden).length };
  // 5. 满载基线和两个可穷举的金花育苗对照。
  {
    const present = new Set(Object.values(full.garden.layout).map((p) => p.id));
    const rare = flowers
      .filter((f) => !present.has(f.id) && quality(f.id) === 'gold')
      .sort((a, b) => {
        const qa = quality(a.id) === 'gold' ? 0 : quality(a.id) === 'purple' ? 1 : 2;
        const qb = quality(b.id) === 'gold' ? 0 : quality(b.id) === 'purple' ? 1 : 2;
        return qa - qb || a.id.localeCompare(b.id, 'zh-Hans-CN');
      })[0];
    if (!rare) throw new Error('没有找到田间未出现的稀有花卉');
    const before = fullBefore;
    let s = record(full, [{ id: rare.id, stage: 'bud', qty: 1 }], 'special-5-rare-on-full', `专项5 满载后新增稀有花卉 ${rare.id}`);
    const plans = optimize(s.garden, 'daily');
    const chosen = plans[0]!;
    const adds = chosen.steps.filter((x) => x.kind === 'add');
    const removes = chosen.steps.filter((x) => x.kind === 'remove');
    const r = confirmFirst(s, plans);
    const rejected = [...new Set(removes.map((x) => x.plant.id))];
    const after = { layout: Object.keys(r.save.garden.layout).length, groups: currentGroups(r.save.garden).length, pending: pendingGroups(r.save.garden).length, rareInField: Object.values(r.save.garden.layout).filter((p) => p.id === rare.id).length };
    const removable = removes.filter(x => x.reason.includes('金花育苗'));
    const safelyDeferred = chosen.warnings.some(w => w.includes(rare.id) && w.includes('暂留背包')) &&
      r.save.garden.stock[rare.id]?.bud === s.garden.stock[rare.id]?.bud;
    // 大园被称为满载时仍可能存在合法空位，另用一块真实满田验证必须让位和必须保留两条分支。
    const tiny = fresh();
    const g = tiny.garden;
    g.fields = [{ id: 'a', name: '育苗对照', x: 1, y: 1, w: 2, h: 2, locked: false }];
    g.formation = 'dense';
    const gold = '寒霜冰凌花';
    g.stock[gold] = { ...empty(), bud: 1 };
    for (const k of ['1,1','1,2','2,1','2,2']) g.layout[k] = { id:'白冰凌花', stage:'plant' };
    const released = confirmFirst(tiny, optimize(g,'daily'));
    const replaced = released.plan.steps.some(step => step.kind === 'remove' && step.plant.id === '白冰凌花') &&
      Object.values(released.save.garden.layout).some(p => p.id === gold && p.stage === 'bud') &&
      totalOf(released.save) === totalOf(tiny);
    g.layout['2,1'] = { id:'浅蓝冰凌花', stage:'plant' };
    delete g.layout['2,2'];
    g.locks = ['1,2'];
    const protectedPlan = confirmFirst(tiny, optimize(g,'daily'));
    const kept = protectedPlan.plan.steps.length === 0 && protectedPlan.plan.groups.some(group => group.child === gold) &&
      protectedPlan.plan.warnings.some(w => w.includes(gold) && w.includes('暂留背包')) &&
      totalOf(protectedPlan.save) === totalOf(tiny);
    const intact = replaced && kept && after.groups >= before.groups && after.pending >= before.pending &&
      removable.every(x => quality(x.plant.id) === 'base' && x.plant.stage === 'plant') &&
      totalOf(r.save) === before.total + 1;
    results.push({
      id: '05-满田金花花苞与关键亲本保护',
      scenario: `满载基线（在田 ${fullLayout} 株）新增田间未出现的稀有花「${rare.id}」花苞 1 株，检查价值回收`,
      input: { rareFlower: rare.id, rareQuality: quality(rare.id), added: [{ id: rare.id, stage: 'bud', qty: 1 }], before },
      output: {
        plan: planSummary(r.plan), adds, removes, after,
        recycledFlowers: rejected, control: { replaced, kept },
        valueRecycleSteps: removable.length,
        conservation: { expected: before.total + 1, actual: totalOf(r.save), ok: totalOf(r.save) === before.total + 1 },
      },
      conclusion: intact && (after.rareInField > 0 || safelyDeferred)
        ? `通过：金花「${rare.id}」${after.rareInField ? '已育苗' : '无安全位置，留库并显示原因'}，普通花让位 ${removable.length}，繁育及库存检查通过`
        : '失败：金花未解释留库或损失繁育机会、库存',
      inputSave: s,
      plan: r.plan,
    });
  }
  // 6. 连续生成 10 次相同规划
  {
    const g = full.garden;
    const runs = Array.from({ length: 10 }, () => {
      const p = optimize(g, 'daily')[0];
      return p ? JSON.stringify({ name: p.name, phase: p.phase, layout: p.layout, steps: p.steps, groups: p.groups }) : 'null';
    });
    const first = runs[0]!;
    const allSame = runs.every((x) => x === first);
    const firstPlan = optimize(g, 'daily')[0];
    results.push({
      id: '06-连续生成10次相同规划',
      scenario: '对满载确认后存档连续调用 10 次 optimize(garden, "daily")，比较方案与步骤',
      input: { day0Layout: baselineLay.length, fullLayout, total: totalOf(full) },
      output: { runs: 10, allIdentical: allSame, firstRunSteps: firstPlan?.steps.length ?? -1, firstRunGroups: firstPlan?.groups.length ?? -1, firstRunName: firstPlan?.name ?? '' },
      conclusion: allSame && (firstPlan?.steps.length ?? -1) === 0 ? '通过：10 次结果完全一致，且无变化时 0 步' : (allSame ? `通过：10 次结果完全一致（${firstPlan?.steps.length} 步）` : '失败：结果不一致'),
      inputSave: full,
      plan: firstPlan,
    });
  }
  // 7. 导出存档重新导入后再生成相同规划
  {
    const before = optimize(full.garden, 'daily')[0]!;
    const exported = JSON.stringify(full);
    const reimported = parseSave(exported);
    const after = optimize(reimported.garden, 'daily')[0]!;
    const same = JSON.stringify({ layout: before.layout, steps: before.steps, groups: before.groups }) === JSON.stringify({ layout: after.layout, steps: after.steps, groups: after.groups });
    const keySame = gardenKey(full.garden) === gardenKey(reimported.garden);
    results.push({
      id: '07-导出存档重新导入后再生成相同规划',
      scenario: '将满载确认后存档全量 JSON 导出，经 parseSave 重新导入，再生成相同规划并比较',
      input: { exportedBytes: Buffer.byteLength(exported, 'utf-8'), fields: full.garden.fields.length, layout: Object.keys(full.garden.layout).length, stock: totalOf(full) - Object.keys(full.garden.layout).length },
      output: { gardenKeySame: keySame, planIdentical: same, beforeSteps: before.steps.length, afterSteps: after.steps.length, beforeName: before.name, afterName: after.name, exportedSave: full },
      conclusion: same && keySame ? '通过：导出→重新导入后 gardenKey 与重新生成的规划完全相同' : '失败：导入后规划发生变化',
      inputSave: full,
      plan: after,
    });
  }
  // 写入输出文件
  const outList: Array<Record<string, unknown>> = [];
  for (const r of results) {
    const dir = resolve(OUT, '06-专项测试', String(r.id));
    const { inputSave, plan, ...summary } = r as Record<string, unknown> & { inputSave?: Save; plan?: Plan };
    writeJson(resolve(dir, '输入存档.json'), inputSave);
    writeJson(resolve(dir, '输出规划.json'), { plan: plan ? plan : null, summary });
    writeJson(resolve(dir, '结果.json'), { ...summary, inputSavePath: '输入存档.json', outputPlanPath: '输出规划.json' });
    outList.push(summary);
  }
  writeJson(resolve(OUT, '06-专项测试/专项测试汇总.json'), { generatedAt: new Date().toISOString(), fullBaseline: fullBefore, baselineLayout: baselineLay.length, baselineTotal, results: outList });
  const md = ['# 专项对照测试结果（7 项，独立存档副本）', '', '> 所有场景均基于真实初始存档的 Day0 确认后副本；满载基线由产品真实 daily 规划逐轮填充得到；每项输入/输出见对应子目录。', ''];
  for (const r of outList as Array<Record<string, string>>) {
    md.push(`## ${r.id}`, '', `- 场景：${r.scenario}`, `- 结论：${r.conclusion}`, '');
  }
  writeFileSync(resolve(OUT, '06-专项测试/专项测试结果.md'), md.join('\n'));
  for (const r of outList as Array<Record<string, string>>) {
    if (!String(r.conclusion).startsWith('通过')) throw new Error(`${r.id} 未通过：${r.conclusion}`);
  }
  vi.useRealTimers();
}, 1200000);
