import { test, assert } from 'vitest';
import { fresh, modes, quality, today } from '../src/data';
import { currentGroups } from '../src/inspection';
import type { Field, Plan, Policy, Save } from '../src/model';
import { hasExplicitSpeciesScope, plantCellAllowsWithOverflow } from '../src/zones';
import { backupInitial, checkpoint, confirmPlan, gardenKey, parseSave, restore } from '../src/store';

const PLANT = { id: '炽橙向日葵', stage: 'plant' as const };

function withField(): Save {
  const s = fresh();
  s.garden.fields = [{ id: 'f1', name: 'A', x: 1, y: 1, w: 3, h: 1, locked: false }];
  s.garden.layout = { '1,1': { ...PLANT } };
  s.garden.stock = { 炽橙向日葵: { seed: 0, seedling: 0, bud: 0, plant: 1 } };
  s.garden.album = ['炽橙向日葵'];
  return s;
}

function validPolicy(): Policy {
  return {
    preferred: ['冰凌花', '紫罗兰'],
    allowed: ['向日葵', '冰凌花'],
    mix: true,
    role: 'breed',
    maxTasks: 100,
    template: 'rows',
    purposeLocked: false,
    gap: 1,
  };
}

function saveRecord(): { root: Record<string, unknown>; garden: Record<string, unknown> } {
  const root = JSON.parse(JSON.stringify(withField())) as Record<string, unknown>;
  return { root, garden: root.garden as Record<string, unknown> };
}

function firstField(garden: Record<string, unknown>): Record<string, unknown> {
  const fields = garden.fields as Record<string, unknown>[];
  return fields[0] as Record<string, unknown>;
}

test('v1 旧存档往返保持缺少可选字段', () => {
  const s = withField();
  s.plans = [{ name: '旧方案', layout: { '1,1': { ...PLANT } }, groups: [], steps: [], warnings: [] }];
  s.selected = 0;

  const parsed = parseSave(JSON.stringify(s));
  assert.isFalse('targets' in parsed.garden);
  assert.isFalse('confirmedGroups' in parsed.garden);
  assert.isFalse('policy' in (parsed.garden.fields[0] as Field));
  assert.isFalse('phase' in (parsed.plans[0] as Plan));
  assert.deepEqual(parseSave(JSON.stringify(parsed)), parsed);
});

test('新可选字段与新模式往返保留', () => {
  const s = withField();
  s.garden.fields[0]!.policy = validPolicy();
  s.garden.targets = ['炽橙向日葵', '寒霜冰凌花'];
  s.garden.mode = 'multi';
  s.plans = [
    {
      name: '新方案',
      layout: { '1,1': { ...PLANT } },
      groups: [],
      steps: [],
      warnings: [],
      phase: 'initial',
    },
  ];
  s.selected = 0;
  const parsed = parseSave(JSON.stringify(s));
  assert.deepEqual(parsed, s);
  assert.deepEqual(parsed.garden.targets, ['炽橙向日葵', '寒霜冰凌花']);
  assert.strictEqual(parsed.plans[0]?.phase, 'initial');
});

test('旧模式兼容隐藏，新模式展示', () => {
  for (const mode of ['yield', 'balance'] as const) {
    const s = withField();
    s.garden.mode = mode;
    assert.strictEqual(parseSave(JSON.stringify(s)).garden.mode, mode);
    assert.strictEqual(typeof modes[mode], 'string');
    assert.isFalse(Object.keys(modes).includes(mode));
  }
  for (const mode of ['gold', 'purple', 'multi'] as const) {
    assert.isTrue(Object.keys(modes).includes(mode));
  }
  assert.strictEqual(modes.balanced, '均衡繁育(默认)');
  assert.strictEqual(modes.album, '全图鉴补全');
  assert.strictEqual(modes.gold, '金色品质优先');
  assert.strictEqual(modes.purple, '紫色品质优先');
  assert.strictEqual(modes.target, '指定花卉繁育');
  assert.strictEqual(modes.rare, '稀有花卉扩繁');
  assert.strictEqual(modes.least, '最少调整');
  assert.strictEqual(modes.multi, '自定义多目标');
});

test('quality 标注金紫蓝基础与未知', () => {
  assert.strictEqual(quality('寒霜冰凌花'), 'gold');
  assert.strictEqual(quality('香槟美人蕉'), 'gold');
  assert.strictEqual(quality('星漫风铃草'), 'gold');
  assert.strictEqual(quality('黑绒月季'), 'purple');
  assert.strictEqual(quality('绯粉风铃草'), 'purple');
  assert.strictEqual(quality('炽橙向日葵'), 'blue');
  assert.strictEqual(quality('奶桃大花马齿苋'), 'purple');
  assert.strictEqual(quality('黄向日葵'), 'base');
  assert.strictEqual(quality('紫罗兰'), 'base');
  assert.strictEqual(quality('不存在花'), 'unknown');
});

test('拒绝非法 policy 配置', () => {
  const invalidValues: unknown[] = [
    { ...validPolicy(), preferred: ['冰凌花', '冰凌花'] },
    { ...validPolicy(), preferred: ['不存在品种'] },
    { ...validPolicy(), allowed: ['向日葵', '向日葵'] },
    { ...validPolicy(), allowed: '向日葵' },
    { ...validPolicy(), mix: 'yes' },
    { ...validPolicy(), role: 'other' },
    { ...validPolicy(), template: 'grid' },
    { ...validPolicy(), purposeLocked: 1 },
    { ...validPolicy(), gap: 2 },
    { ...validPolicy(), gap: -1 },
    { ...validPolicy(), gap: 1.5 },
    { ...validPolicy(), maxTasks: 10001 },
    { ...validPolicy(), maxTasks: -1 },
    { ...validPolicy(), maxTasks: '5' },
    { ...validPolicy(), extra: true },
  ];
  const missing = { ...validPolicy() } as Record<string, unknown>;
  delete missing.gap;
  invalidValues.push(missing);

  for (const policy of invalidValues) {
    const { root, garden } = saveRecord();
    firstField(garden).policy = policy;
    assert.throws(() => parseSave(JSON.stringify(root)), /存档数据无效/);
  }
});

test('拒绝非法 targets 与 plan.phase', () => {
  for (const targets of [['炽橙向日葵', '炽橙向日葵'], ['不存在花'], '炽橙向日葵', [1]]) {
    const { root, garden } = saveRecord();
    garden.targets = targets;
    assert.throws(() => parseSave(JSON.stringify(root)), /存档数据无效/);
  }
  for (const phase of ['weekly', '', 1, null]) {
    const { root } = saveRecord();
    root.plans = [{ name: 'p', layout: {}, groups: [], steps: [], warnings: [], phase }];
    root.selected = 0;
    assert.throws(() => parseSave(JSON.stringify(root)), /存档数据无效/);
  }
});

test('backupInitial 追加独立快照且不覆盖旧记录', () => {
  const s = withField();
  const frozen = JSON.stringify(s);
  const next = backupInitial(s);
  assert.strictEqual(JSON.stringify(s), frozen);
  assert.strictEqual(next.history.length, 1);
  const snap = next.history[0];
  if (!snap) throw new Error('缺少备份快照');
  assert.strictEqual(snap.date, `${today()} 恢复前备份`);
  assert.deepEqual(snap.garden, s.garden);
  assert.notStrictEqual(snap.garden, s.garden);
  assert.notStrictEqual(snap.garden.layout, s.garden.layout);
  assert.notStrictEqual(snap.garden.stock, s.garden.stock);
  assert.deepEqual(snap.groups, currentGroups(snap.garden));
  assert.strictEqual(snap.moves, 0);
  assert.deepEqual(next.garden, s.garden);
  assert.deepEqual(next.log, s.log);
  assert.deepEqual(parseSave(JSON.stringify(next)), next);

  const again = backupInitial(next);
  assert.strictEqual(again.history.length, 2);
  assert.deepEqual(again.history[0], snap);
  assert.strictEqual(again.history[1]?.date, `${today()} 恢复前备份 #2`);
  assert.deepEqual(again.history[1]?.garden, s.garden);
  assert.notStrictEqual(again.history[1]?.garden, s.garden);
  assert.deepEqual(parseSave(JSON.stringify(again)), again);
});

test('备份与恢复不覆盖当天快照', () => {
  const daily = checkpoint(withField());
  assert.strictEqual(daily.history.length, 1);
  assert.strictEqual(daily.history[0]?.date, today());

  const backed = backupInitial(daily);
  assert.strictEqual(backed.history.length, 2);
  assert.strictEqual(backed.history[0]?.date, today());
  assert.strictEqual(backed.history[1]?.date, `${today()} 恢复前备份`);

  const refreshed = checkpoint(backed);
  assert.strictEqual(refreshed.history.length, 2);
  assert.strictEqual(refreshed.history[0]?.date, today());
  assert.strictEqual(refreshed.history[1]?.date, `${today()} 恢复前备份`);

  const restored = restore(backed, 0);
  assert.strictEqual(restored.history.length, 3);
  assert.strictEqual(restored.history[0]?.date, today());
  assert.strictEqual(restored.history[1]?.date, `${today()} 恢复前备份`);
  assert.strictEqual(restored.history[2]?.date, `${today()} 恢复前备份 #2`);
  assert.deepEqual(parseSave(JSON.stringify(restored)), restored);
});

test('初始调整方案照实统计移动次数', () => {
  const s = withField();
  s.garden.budget = 5;
  s.plans = [
    {
      name: '初始调整',
      layout: { '2,1': { ...PLANT } },
      groups: [],
      steps: [{ kind: 'move', from: '1,1', to: '2,1', plant: { ...PLANT }, reason: '重新规划' }],
      warnings: [],
      phase: 'initial',
    },
  ];
  s.selected = 0;
  s.planKey = gardenKey(s.garden);
  const next = confirmPlan(s);
  const daily = next.history.find((item) => item.date === today());
  if (!daily) throw new Error('缺少今日快照');
  assert.strictEqual(daily.moves, 1);
  assert.strictEqual(next.garden.layout['2,1']?.id, '炽橙向日葵');
});

test('确认含 phase 的方案保存 confirmedGroups 并可往返', () => {
  const s = withField();
  const red = { id: '红向日葵', stage: 'plant' as const };
  const yellow = { id: '黄向日葵', stage: 'plant' as const };
  s.garden.fields = [{ id: 'f1', name: 'A', x: 1, y: 1, w: 2, h: 2, locked: false }];
  s.garden.layout = { '1,1': { ...red }, '2,1': { ...yellow } };
  s.garden.stock = {
    红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 1 },
    黄向日葵: { seed: 0, seedling: 0, bud: 0, plant: 1 },
  };
  s.garden.album = ['红向日葵', '黄向日葵'];
  const group = { a: '1,1', b: '2,1', space: '1,2', child: '炽橙向日葵' };
  s.plans = [
    {
      name: '保留亲本',
      layout: { '1,1': { ...red }, '2,1': { ...yellow } },
      groups: [group],
      steps: [],
      warnings: [],
      phase: 'daily',
    },
  ];
  s.selected = 0;
  s.planKey = gardenKey(s.garden);
  const next = confirmPlan(s);
  assert.deepEqual(next.garden.confirmedGroups, [group]);
  assert.notStrictEqual(next.garden.confirmedGroups, s.plans[0]?.groups);
  const daily = next.history.find((item) => item.date === today());
  if (!daily) throw new Error('缺少今日快照');
  assert.deepEqual(daily.garden.confirmedGroups, [group]);
  assert.deepEqual(parseSave(JSON.stringify(next)), next);

  const record = JSON.parse(JSON.stringify(withField())) as Record<string, unknown>;
  const garden = record.garden as Record<string, unknown>;
  garden.confirmedGroups = [{ a: '1,1', b: '2,1', space: 'bad', child: '炽橙向日葵' }];
  assert.throws(() => parseSave(JSON.stringify(record)), /存档数据无效/);
});

test('系统默认分类允许合法溢出到混种田，用户显式硬分区保持严格', () => {
  const s = fresh();
  const field: Field = { id: 'r1', name: '右上花田', x: 20, y: 1, w: 23, h: 11, locked: false };
  const autoPolicy: Policy = {
    preferred: ['百合', '雏菊'], allowed: [], mix: true, role: 'breed', maxTasks: null,
    template: 'auto', purposeLocked: false, gap: 0,
  };
  const rowsPolicy: Policy = { ...autoPolicy, template: 'rows' };
  const channelsPolicy: Policy = { ...autoPolicy, template: 'channels' };
  const checkerPolicy: Policy = { ...autoPolicy, template: 'checker' };
  // 默认 optimal / auto 允许偶数行种植。
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, autoPolicy, 'R1', 20, 1, '紫罗兰'), true);
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, autoPolicy, 'R1', 20, 2, '紫罗兰'), true);
  // 显式 rows 严格禁止偶数行。
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, rowsPolicy, 'R1', 20, 1, '紫罗兰'), true);
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, rowsPolicy, 'R1', 20, 2, '紫罗兰'), false);
  // channels 每三行留空第 3 行；checker 仅允许 (lx+ly)%2===0。
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, channelsPolicy, 'R1', 20, 2, '紫罗兰'), true);
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, channelsPolicy, 'R1', 20, 3, '紫罗兰'), false);
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, checkerPolicy, 'R1', 20, 1, '紫罗兰'), true);
  assert.equal(plantCellAllowsWithOverflow(s.garden, field, checkerPolicy, 'R1', 21, 1, '紫罗兰'), false);
  const explicit = { ...field, policy: { allowed: ['百合'] } } as Field;
  assert.equal(hasExplicitSpeciesScope(explicit, autoPolicy), true);
  assert.equal(plantCellAllowsWithOverflow(s.garden, explicit, autoPolicy, 'R1', 20, 1, '紫罗兰'), false);
  assert.equal(plantCellAllowsWithOverflow(s.garden, explicit, { ...autoPolicy, allowed: ['百合'] }, 'R1', 20, 1, '紫罗兰'), false);
});
