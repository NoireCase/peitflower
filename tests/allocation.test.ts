import { describe, expect, it } from 'vitest';
import { allocationPrompt, applyAllocation, previewAllocation } from '../src/allocation';
import { flowers, fresh } from '../src/data';
import type { Field, Save, Stage } from '../src/model';

function setStock(save: Save, id: string, stage: Stage, qty: number): void {
  const row = save.garden.stock[id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
  row[stage] = qty;
  save.garden.stock[id] = row;
}

function getStock(save: Save, id: string, stage: Stage): number {
  const row = save.garden.stock[id] as Partial<Record<Stage, number>> | undefined;
  return row?.[stage] ?? 0;
}

type PolicyShape = {
  preferred: string[];
  allowed: string[];
  mix: boolean;
  role: 'breed' | 'reserve' | 'nursery';
  maxTasks: number | null;
  template: 'auto' | 'rows' | 'checker' | 'dense' | 'rare' | 'storage';
  purposeLocked: boolean;
  gap: number;
};

type PolicyField = Field & { policy?: PolicyShape };

function withPolicy(field: Field, purposeLocked: boolean): Field {
  (field as PolicyField).policy = {
    preferred: [],
    allowed: [],
    mix: false,
    role: 'reserve',
    maxTasks: null,
    template: 'auto',
    purposeLocked,
    gap: 1,
  };
  return field;
}

function withLockedPurpose(field: Field): Field {
  return withPolicy(field, true);
}

const EXAMPLE = [
  'PF2',
  '区 西区 1 1 10 4 3',
  '红向日葵 花株 5',
  '区 东区 14 1 12 6 1',
  '红向日葵 花株 2',
  '背包',
  '黄百合 花苗 1',
  'END',
].join('\n');

const code = (...lines: string[]): string => ['PF2', ...lines, 'END'].join('\n');

const TYPICAL = [
  'PF2',
  '区 左区 1 1 17 4 8',
  '红向日葵 花株 2',
  '区 R1 20 1 23 11',
  '黄百合 花苗 1',
  '区 R2 20 13 23 19',
  '紫罗兰 种子 3',
  '区 R3 20 33 23 5',
  '红向日葵 花株 4',
  'END',
].join('\n');

const TYPICAL_CN = [
  'PF2',
  '区 左侧花田 1 1 17 4 8',
  '红向日葵 花株 2',
  '区 右上花田 20 1 23 11',
  '黄百合 花苗 1',
  '区 右中花田 20 13 23 19',
  '紫罗兰 种子 3',
  '区 右下花田 20 33 23 5',
  '红向日葵 花株 4',
  'END',
].join('\n');

describe('allocationPrompt', () => {
  it('动态包含全部花名、示例与规则说明，并说明不再生成方案', () => {
    const prompt = allocationPrompt();
    for (const flower of flowers) expect(prompt).toContain(flower.id);
    for (const word of [
      'PF2',
      'END',
      '区 西区 1 1 10 4 3',
      '区 东区 14 1 12 6 1',
      '背包',
      '黄百合 花苗 1',
      '单条',
      '条数',
      '种子 seed',
      '花苗 seedling',
      '花苞 bud',
      '花株 plant',
      '32',
      '20',
      '100',
      '999999',
      '已种',
      '真实布局',
      '不生成种植方案',
      '分区只是库存分组参考',
      '全局初始化规划',
      '不受田面积限制',
    ]) {
      expect(prompt).toContain(word);
    }
    expect(prompt).not.toContain('待执行');
    expect(prompt).not.toContain('计划种植总量');
  });
});

describe('previewAllocation', () => {
  it('解析示例的多个田块、库存合计与分区参考统计，planned 兼容为 0', () => {
    const save = fresh();
    setStock(save, '红向日葵', 'plant', 3);
    setStock(save, '黄百合', 'seedling', 1);
    setStock(save, '紫罗兰', 'seed', 9);

    const preview = previewAllocation(save, EXAMPLE);
    expect(preview.fields.map((field) => [field.name, field.x, field.y, field.w, field.h])).toEqual([
      ['西区·1', 1, 1, 10, 4],
      ['西区·2', 1, 6, 10, 4],
      ['西区·3', 1, 11, 10, 4],
      ['东区', 14, 1, 12, 6],
    ]);
    expect(preview.zones).toEqual([
      { name: '西区', w: 10, h: 4, count: 3, qty: 5 },
      { name: '东区', w: 12, h: 6, count: 1, qty: 2 },
    ]);
    expect(preview.items).toEqual([
      { id: '红向日葵', stage: 'plant', qty: 7 },
      { id: '黄百合', stage: 'seedling', qty: 1 },
    ]);
    expect(preview.total).toBe(8);
    expect(preview.planned).toBe(0);
    expect(preview.changes).toBe(1);

    setStock(save, '红向日葵', 'plant', 7);
    expect(previewAllocation(save, EXAMPLE).changes).toBe(0);
  });

  it('支持 Markdown 代码块与 CRLF，并区分分区汇总与背包留存', () => {
    const fenced = '```text\r\n' + EXAMPLE.replace(/\n/g, '\r\n') + '\r\n```';
    const preview = previewAllocation(fresh(), fenced);
    expect(preview.planned).toBe(0);
    expect(preview.total).toBe(8);

    const bagMerge = code('区 甲 1 1 2 2', '红向日葵 花株 1', '背包', '红向日葵 花株 2', '红向日葵 花苗 3');
    const merged = previewAllocation(fresh(), bagMerge);
    expect(merged.planned).toBe(0);
    expect(merged.total).toBe(6);
    expect(merged.items).toEqual([
      { id: '红向日葵', stage: 'plant', qty: 3 },
      { id: '红向日葵', stage: 'seedling', qty: 3 },
    ]);
  });

  it('多条田自上而下隔 1 行空白，创建多块空田但绝不生成方案', () => {
    const text = code('区 西区 1 1 2 1 3', '红向日葵 花株 5');
    const preview = previewAllocation(fresh(), text);
    expect(preview.fields.map((field) => [field.name, field.x, field.y, field.w, field.h])).toEqual([
      ['西区·1', 1, 1, 2, 1],
      ['西区·2', 1, 3, 2, 1],
      ['西区·3', 1, 5, 2, 1],
    ]);
    expect(preview.zones).toEqual([{ name: '西区', w: 2, h: 1, count: 3, qty: 5 }]);
    expect(preview.planned).toBe(0);
    expect(new Set(preview.fields.map((field) => field.id)).size).toBe(3);

    const next = applyAllocation(fresh(), text);
    expect(next.garden.fields).toEqual(preview.fields);
    expect(next.garden.layout).toEqual({});
    expect(next.plans).toEqual([]);
    expect(getStock(next, '红向日葵', 'plant')).toBe(5);
  });

  it('支持花苗与已知别名，并汇总到标准花名', () => {
    const target = flowers.find((flower) => (flower.aliases ?? []).some((alias) => !/\s/.test(alias)));
    const alias = target?.aliases.find((name) => !/\s/.test(name));
    const id = target?.id ?? '红向日葵';
    const text = code('区 甲 1 1 2 2', `${alias ?? id} 花苗 2`);
    const preview = previewAllocation(fresh(), text);
    expect(preview.items).toEqual([{ id, stage: 'seedling', qty: 2 }]);
    if (target && alias) {
      const duplicate = code('区 甲 1 1 2 2', `${id} 花苗 1`, `${alias} 花苗 1`);
      expect(() => previewAllocation(fresh(), duplicate)).toThrow(/重复/);
    }
  });

  it('拒绝未知花名、重复、重叠、越界、截断、超上限与非法格式', () => {
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '蓝月亮 花株 1'))).toThrow(/未知花名/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株 1', '红向日葵 花株 2'))).toThrow(/重复/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2 2', '红向日葵 花株 1', '区 甲 5 1 2 2', '红向日葵 花株 1'))).toThrow(/重复/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 4 4', '红向日葵 花株 1', '区 乙 3 3 4 4', '红向日葵 花株 1'))).toThrow(/重叠/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株 1', '背包', '红向日葵 花株 1', '红向日葵 花株 1'))).toThrow(/重复/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 未知 1'))).toThrow(/未知阶段/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株 0'))).toThrow(/正整数/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株 01'))).toThrow(/正整数/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株 1000000'))).toThrow(/999999/);
    expect(() => previewAllocation(fresh(), code('区 甲 0 1 2 2', '红向日葵 花株 1'))).toThrow(/正整数/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 101 2', '红向日葵 花株 1'))).toThrow(/100/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 101', '红向日葵 花株 1'))).toThrow(/100/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2 33', '红向日葵 花株 1'))).toThrow(/32/);
    expect(() => previewAllocation(fresh(), 'PF2\n区 甲 1 1 2 2\n红向日葵 花株 1')).toThrow(/截断|END/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株'))).toThrow(/不完整|截断/);
    expect(() => previewAllocation(fresh(), '```text\n' + EXAMPLE)).toThrow(/截断|代码块/);
    expect(() => previewAllocation(fresh(), EXAMPLE + '\n红向日葵 花株 1')).toThrow(/END 必须是最后一行/);
    expect(() => previewAllocation(fresh(), EXAMPLE.replace('PF2', 'PF1'))).toThrow(/PF2/);
    expect(() => previewAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株 1', '背包', '黄百合 花苗 1', '区 乙 5 1 2 2', '红向日葵 花株 1'))).toThrow(/背包/);
    const name20 = '名'.repeat(20);
    expect(previewAllocation(fresh(), code(`区 ${name20} 1 1 2 2`, '红向日葵 花株 1')).fields[0]?.name).toBe(name20);
    expect(() => previewAllocation(fresh(), code(`区 ${'名'.repeat(21)} 1 1 2 2`, '红向日葵 花株 1'))).toThrow(/20/);
  });

  it('库存超过田面积或超过旧计划总量上限也只入背包不报错', () => {
    const overArea = previewAllocation(
      fresh(),
      code('区 甲 1 1 2 1 2', '红向日葵 花株 5', '背包', '黄百合 花苗 1'),
    );
    expect(overArea.fields).toHaveLength(2);
    expect(overArea.planned).toBe(0);
    expect(overArea.total).toBe(6);
    expect(overArea.items).toEqual([
      { id: '红向日葵', stage: 'plant', qty: 5 },
      { id: '黄百合', stage: 'seedling', qty: 1 },
    ]);

    const large = code('区 大 1 1 100 100 1', '红向日葵 花株 10001');
    const huge = previewAllocation(fresh(), large);
    expect(huge.planned).toBe(0);
    expect(huge.total).toBe(10001);
    expect(huge.fields).toHaveLength(1);
    const next = applyAllocation(fresh(), large);
    expect(getStock(next, '红向日葵', 'plant')).toBe(10001);
    expect(next.plans).toEqual([]);
    expect(next.garden.layout).toEqual({});
  });

  it('拒绝覆盖已有布局、地形、锁、锁定用途与非空田；纯空田可替换', () => {
    const withLayout = fresh();
    withLayout.garden.layout['1,1'] = { id: '红向日葵', stage: 'plant' };
    expect(() => previewAllocation(withLayout, EXAMPLE)).toThrow(/布局/);

    const withTile = fresh();
    withTile.garden.tiles['2,2'] = 'road';
    expect(() => previewAllocation(withTile, EXAMPLE)).toThrow(/地形/);

    const withLock = fresh();
    withLock.garden.locks.push('3,3');
    expect(() => previewAllocation(withLock, EXAMPLE)).toThrow(/锁/);

    const lockedField = fresh();
    lockedField.garden.fields = [{ id: 'locked', name: '锁定田', x: 1, y: 1, w: 2, h: 2, locked: true }];
    expect(() => previewAllocation(lockedField, EXAMPLE)).toThrow(/锁/);

    const purposeField = fresh();
    purposeField.garden.fields = [
      withLockedPurpose({ id: 'purpose', name: '自设用途田', x: 1, y: 1, w: 10, h: 4, locked: false }),
    ];
    const before = JSON.stringify(purposeField);
    expect(() => previewAllocation(purposeField, EXAMPLE)).toThrow(/用途/);
    expect(() => applyAllocation(purposeField, EXAMPLE)).toThrow(/不允许覆盖/);
    expect(JSON.stringify(purposeField)).toBe(before);

    const manualField = fresh();
    manualField.garden.fields = [
      withPolicy({ id: 'manual', name: '手工田', x: 1, y: 1, w: 10, h: 4, locked: false }, false),
    ];
    const manualBefore = JSON.stringify(manualField);
    expect(() => previewAllocation(manualField, EXAMPLE)).toThrow(/policy/);
    expect(() => applyAllocation(manualField, EXAMPLE)).toThrow(/不允许覆盖/);
    expect(JSON.stringify(manualField)).toBe(manualBefore);

    const small = code('区 甲 1 1 2 1', '红向日葵 花株 1');
    const nonEmpty = fresh();
    nonEmpty.garden.fields = [{ id: 'old', name: '旧田', x: 1, y: 1, w: 10, h: 4, locked: false }];
    nonEmpty.garden.tiles['9,4'] = 'block';
    expect(() => previewAllocation(nonEmpty, small)).toThrow(/不是纯空田|不允许覆盖/);

    const empty = fresh();
    empty.garden.fields = [
      { id: 'old', name: '旧空田', x: 1, y: 1, w: 10, h: 4, locked: false },
      { id: 'far', name: '远处空田', x: 50, y: 50, w: 3, h: 3, locked: false },
    ];
    const preview = previewAllocation(empty, EXAMPLE);
    expect(preview.fields).toHaveLength(5);
    expect(preview.fields.map((field) => field.id)).toContain('far');
    expect(preview.fields.map((field) => field.id)).not.toContain('old');
    expect(new Set(preview.fields.map((field) => field.id)).size).toBe(5);
    expect(empty.garden.fields).toHaveLength(2);
  });

  it('典型 PF2 仅在空园将右侧 x20 修正为 3 列间距 x21 并提示，其它自定义地形不动', () => {
    const preview = previewAllocation(fresh(), TYPICAL);
    expect(preview.planned).toBe(0);
    expect(preview.warnings?.join('')).toContain('3 列');
    expect(preview.warnings?.join('')).toContain('x21');
    expect(preview.fields.map((field) => [field.name, field.x, field.y, field.w, field.h])).toEqual([
      ['左区·1', 1, 1, 17, 4],
      ['左区·2', 1, 6, 17, 4],
      ['左区·3', 1, 11, 17, 4],
      ['左区·4', 1, 16, 17, 4],
      ['左区·5', 1, 21, 17, 4],
      ['左区·6', 1, 26, 17, 4],
      ['左区·7', 1, 31, 17, 4],
      ['左区·8', 1, 36, 17, 4],
      ['R1', 21, 1, 23, 11],
      ['R2', 21, 13, 23, 19],
      ['R3', 21, 33, 23, 5],
    ]);
    expect(preview.items).toEqual([
      { id: '红向日葵', stage: 'plant', qty: 6 },
      { id: '黄百合', stage: 'seedling', qty: 1 },
      { id: '紫罗兰', stage: 'seed', qty: 3 },
    ]);

    const next = applyAllocation(fresh(), TYPICAL);
    expect(next.garden.fields.map((field) => [field.name, field.x])).toContainEqual(['R1', 21]);
    expect(next.garden.layout).toEqual({});
    expect(next.plans).toEqual([]);
    expect(getStock(next, '红向日葵', 'plant')).toBe(6);
    expect(next.log).toHaveLength(1);
    expect(applyAllocation(next, TYPICAL)).toBe(next);
    expect(previewAllocation(next, TYPICAL).fields.find((field) => field.name === 'R1')?.x).toBe(21);

    const separateLines: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      separateLines.push(`区 左${i + 1} 1 ${1 + i * 5} 17 4`);
    }
    const separate = code(
      ...separateLines,
      '区 R1 20 1 23 11',
      '区 R2 20 13 23 19',
      '区 R3 20 33 23 5',
      '红向日葵 花株 1',
    );
    const separatePreview = previewAllocation(fresh(), separate);
    expect(separatePreview.fields.filter((field) => field.x === 21)).toHaveLength(3);
    expect(separatePreview.warnings?.length).toBeGreaterThan(0);

    const customR = code(
      '区 左区 1 1 17 4 8',
      '区 R1 20 1 23 11',
      '区 R2 20 13 23 19',
      '区 R3 20 33 23 6',
      '红向日葵 花株 1',
    );
    const customPreview = previewAllocation(fresh(), customR);
    expect(customPreview.warnings).toBeUndefined();
    expect(customPreview.fields.find((field) => field.name === 'R1')?.x).toBe(20);
    expect(customPreview.fields.find((field) => field.name === 'R3')?.x).toBe(20);

    const occupied = fresh();
    occupied.garden.fields = [{ id: 'far', name: '远处空田', x: 80, y: 80, w: 2, h: 2, locked: true }];
    const occupiedPreview = previewAllocation(occupied, TYPICAL);
    expect(occupiedPreview.warnings).toBeUndefined();
    expect(occupiedPreview.fields.find((field) => field.name === 'R1')?.x).toBe(20);
  });

  it('真实中文区名典型 PF2 同样修正为 x21，且右侧高度集合必须齐全', () => {
    const preview = previewAllocation(fresh(), TYPICAL_CN);
    expect(preview.warnings?.join('')).toContain('3 列');
    expect(preview.warnings?.join('')).toContain('x21');
    expect(preview.warnings?.join('')).toContain('右上花田');
    expect(preview.fields.map((field) => [field.name, field.x, field.y, field.w, field.h])).toEqual([
      ['左侧花田·1', 1, 1, 17, 4],
      ['左侧花田·2', 1, 6, 17, 4],
      ['左侧花田·3', 1, 11, 17, 4],
      ['左侧花田·4', 1, 16, 17, 4],
      ['左侧花田·5', 1, 21, 17, 4],
      ['左侧花田·6', 1, 26, 17, 4],
      ['左侧花田·7', 1, 31, 17, 4],
      ['左侧花田·8', 1, 36, 17, 4],
      ['右上花田', 21, 1, 23, 11],
      ['右中花田', 21, 13, 23, 19],
      ['右下花田', 21, 33, 23, 5],
    ]);

    const next = applyAllocation(fresh(), TYPICAL_CN);
    expect(next.garden.fields.find((field) => field.name === '右上花田')?.x).toBe(21);
    expect(applyAllocation(next, TYPICAL_CN)).toBe(next);

    const incomplete = code(
      '区 左侧花田 1 1 17 4 8',
      '区 右上花田 20 1 23 11',
      '区 右中花田 20 13 23 19',
      '区 R1 20 33 23 11',
      '红向日葵 花株 1',
    );
    const incompletePreview = previewAllocation(fresh(), incomplete);
    expect(incompletePreview.warnings).toBeUndefined();
    expect(incompletePreview.fields.find((field) => field.name === '右上花田')?.x).toBe(20);
    expect(incompletePreview.fields.find((field) => field.name === 'R1')?.x).toBe(20);
  });

  it('开局向导默认一块无policy空田时，典型中文 PF2 仍可导入修正', () => {
    const save = fresh();
    save.garden.fields = [
      { id: 'wizard-default', name: '默认田', x: 1, y: 1, w: 6, h: 3, locked: false },
    ];
    const preview = previewAllocation(save, TYPICAL_CN);
    expect(preview.warnings?.length).toBeGreaterThan(0);
    expect(preview.fields.filter((field) => field.x === 21).map((field) => field.name)).toEqual([
      '右上花田',
      '右中花田',
      '右下花田',
    ]);
    expect(preview.fields.some((field) => field.id === 'wizard-default')).toBe(false);

    const next = applyAllocation(save, TYPICAL_CN);
    expect(next.garden.fields.find((field) => field.name === '右上花田')?.x).toBe(21);
    expect(save.garden.fields[0]?.name).toBe('默认田');

    const withDefaultPolicy = fresh();
    withDefaultPolicy.garden.fields = [
      withPolicy({ id: 'wizard-policy', name: '默认田', x: 1, y: 1, w: 6, h: 3, locked: false }, false),
    ];
    const policyBefore = JSON.stringify(withDefaultPolicy);
    expect(() => previewAllocation(withDefaultPolicy, TYPICAL_CN)).toThrow(/policy/);
    expect(JSON.stringify(withDefaultPolicy)).toBe(policyBefore);
  });
});

describe('applyAllocation', () => {
  it('按绝对量覆盖涉及库存、保留未涉及背包与 ready，只建空田且绝不生成方案', () => {
    const save = fresh();
    setStock(save, '红向日葵', 'plant', 3);
    setStock(save, '紫罗兰', 'seed', 9);
    save.ready = true;
    const before = JSON.stringify(save);

    const next = applyAllocation(save, EXAMPLE);
    expect(JSON.stringify(save)).toBe(before);
    expect(next.ready).toBe(true);
    expect(next.garden.layout).toEqual({});
    expect(next.garden.fields).toHaveLength(4);
    expect(next.garden.fields.map((field) => field.name)).toEqual(['西区·1', '西区·2', '西区·3', '东区']);
    expect(getStock(next, '红向日葵', 'plant')).toBe(7);
    expect(getStock(next, '黄百合', 'seedling')).toBe(1);
    expect(getStock(next, '紫罗兰', 'seed')).toBe(9);
    expect(next.plans).toEqual([]);
    expect(next.checked).toEqual([]);
    expect(next.selected).toBe(0);
    expect(next.history).toEqual(save.history);
    expect(next.log).toHaveLength(1);

    expect(applyAllocation(fresh(), EXAMPLE).ready).toBe(false);
  });

  it('替换纯空田、保留远处空田且重新校验失败输入', () => {
    const save = fresh();
    save.garden.fields = [
      { id: 'old', name: '旧空田', x: 1, y: 1, w: 10, h: 4, locked: false },
      { id: 'far', name: '远处空田', x: 50, y: 50, w: 3, h: 3, locked: false },
    ];
    const next = applyAllocation(save, EXAMPLE);
    expect(next.garden.fields).toHaveLength(5);
    expect(next.garden.fields.map((field) => field.id)).toContain('far');
    expect(next.garden.fields.filter((field) => field.name.startsWith('西区'))).toHaveLength(3);
    expect(next.garden.fields.filter((field) => field.name.startsWith('西区')).map((field) => field.name)).toEqual([
      '西区·1',
      '西区·2',
      '西区·3',
    ]);
    expect(next.garden.layout).toEqual({});
    expect(next.plans).toEqual([]);
    expect(save.garden.fields).toHaveLength(2);
    expect(() => applyAllocation(fresh(), code('区 甲 1 1 2 2', '不存在 花株 1'))).toThrow(/未知花名/);
  });

  it('重复导入相同方案直接返回原存档，保留勾选且不重复记日志', () => {
    const first = applyAllocation(fresh(), EXAMPLE);
    first.checked = [0];
    const logLength = first.log.length;
    const repeated = applyAllocation(first, EXAMPLE);
    expect(repeated).toBe(first);
    expect(repeated.checked).toEqual([0]);
    expect(repeated.log).toHaveLength(logLength);
    expect(repeated.plans).toEqual([]);
    expect(repeated.garden.layout).toEqual({});
  });

  it('差额为空但田不同时不调用 record，仍替换田、清空旧推荐且不生成方案', () => {
    const first = applyAllocation(fresh(), EXAMPLE);
    first.checked = [0];
    first.plans = [{ name: '旧方案', layout: {}, groups: [], steps: [], warnings: [] }];
    const logLength = first.log.length;
    const different = code('区 北区 30 1 10 2 1', '红向日葵 花株 7', '背包', '黄百合 花苗 1');
    const next = applyAllocation(first, different);
    expect(next.log).toHaveLength(logLength);
    expect(next.plans).toEqual([]);
    expect(next.checked).toEqual([]);
    expect(next.selected).toBe(0);
    expect(next.garden.fields.map((field) => field.name)).toContain('北区');
    expect(next.garden.fields.filter((field) => field.name === '北区')).toHaveLength(1);
    expect(next.garden.fields).toHaveLength(5);
    expect(next.garden.layout).toEqual({});
    expect(next.ready).toBe(first.ready);
    expect(next.history).toEqual(first.history);
  });

  it('PF2完全匹配时保留手工policy，变更田形时拒绝且不丢policy', () => {
    const base = applyAllocation(fresh(), code('区 甲 1 1 2 2', '红向日葵 花株 1'));
    const target = base.garden.fields[0];
    expect(target).toBeDefined();
    if (!target) return;
    const field = withPolicy(target, false);
    base.garden.fields = [field];

    const same = applyAllocation(base, code('区 甲 1 1 2 2', '红向日葵 花株 1'));
    expect(same).toBe(base);
    expect((same.garden.fields[0] as PolicyField).policy?.purposeLocked).toBe(false);

    const stockChanged = applyAllocation(base, code('区 甲 1 1 2 2', '红向日葵 花株 2'));
    expect(stockChanged.garden.fields[0]?.id).toBe('pf2-1');
    expect((stockChanged.garden.fields[0] as PolicyField).policy?.role).toBe('reserve');
    expect(getStock(stockChanged, '红向日葵', 'plant')).toBe(2);

    const before = JSON.stringify(base);
    const moved = code('区 甲 1 1 3 2', '红向日葵 花株 1');
    expect(() => previewAllocation(base, moved)).toThrow(/policy/);
    expect(() => applyAllocation(base, moved)).toThrow(/不允许覆盖/);
    expect(JSON.stringify(base)).toBe(before);

    const added = code('区 甲 1 1 2 2', '红向日葵 花株 1', '区 乙 20 1 2 2', '黄百合 花苗 1');
    expect(() => previewAllocation(base, added)).toThrow(/policy/);
  });
});
