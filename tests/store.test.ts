import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Garden, Plan, Save, Snapshot, Stock } from '../src/model';
import { fresh, today } from '../src/data';
import {
  changed,
  checkpoint,
  confirmPlan,
  gardenKey,
  load,
  parseSave,
  parseText,
  record,
  restore,
  save,
} from '../src/store';

const engine = vi.hoisted(() => ({
  applyPlan: vi.fn(),
}));

const inspection = vi.hoisted(() => ({
  currentGroups: vi.fn(),
}));

vi.mock('../src/engine', () => ({
  applyPlan: engine.applyPlan,
}));

vi.mock('../src/inspection', () => ({
  currentGroups: inspection.currentGroups,
}));

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeGarden(): Garden {
  const garden = copy(fresh().garden);
  garden.fields = [
    { id: 'field-1', name: '一号田', x: 1, y: 1, w: 4, h: 4, locked: false },
  ];
  garden.tiles = {};
  garden.locks = [];
  garden.layout = {
    '1,1': { id: '红向日葵', stage: 'plant' },
    '1,2': { id: '黄向日葵', stage: 'plant' },
  };
  garden.stock = {
    红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 },
    黄向日葵: { seed: 0, seedling: 0, bud: 0, plant: 1 },
  };
  garden.album = ['红向日葵', '黄向日葵'];
  return garden;
}

function makeSave(): Save {
  return changed(fresh(), makeGarden());
}

function makePlan(garden: Garden, name = '补种方案'): Plan {
  return {
    name,
    layout: copy(garden.layout),
    groups: [],
    steps: [],
    warnings: ['测试方案'],
  };
}

beforeEach(() => {
  inspection.currentGroups.mockReset();
  engine.applyPlan.mockReset();
  inspection.currentGroups.mockImplementation(() => []);
});

describe('parseSave 导入导出与严格校验', () => {
  it('接受 fresh() 的空花田空库存，并完成 JSON 往返', () => {
    const empty = fresh();
    const parsed = parseSave(JSON.stringify(empty));
    expect(parsed).toEqual(empty);
    expect(parsed.garden.fields).toEqual([]);
    expect(parsed.garden.stock).toEqual({});
    expect(parsed.version).toBe(1);
  });

  it('导入稀疏库存时把缺失阶段补为 0，返回完整四阶段行', () => {
    const sparse = copy(fresh());
    sparse.garden.stock = { 淡粉雏菊: { bud: 2 } } as unknown as Stock;
    const parsed = parseSave(JSON.stringify(sparse));
    expect(parsed.garden.stock).toEqual({ 淡粉雏菊: { seed: 0, seedling: 0, bud: 2, plant: 0 } });
  });

  it('旧版 v1 存档与快照缺 seedling 时自动补零，版本保持 1', () => {
    const old = copy(fresh());
    old.garden.stock = {
      红向日葵: { seed: 1, bud: 2, plant: 3 },
      黄百合: { plant: 1 },
    } as unknown as Stock;
    old.history = [{ date: '2026-01-01', garden: copy(old.garden), groups: [], moves: 0 }];
    const parsed = parseSave(JSON.stringify(old));
    expect(parsed.version).toBe(1);
    expect(parsed.garden.stock).toEqual({
      红向日葵: { seed: 1, seedling: 0, bud: 2, plant: 3 },
      黄百合: { seed: 0, seedling: 0, bud: 0, plant: 1 },
    });
    expect(parsed.history[0]?.garden.stock).toEqual(parsed.garden.stock);
  });

  it('完整存档往返：田地、布局、库存、历史、日志、方案和勾选', () => {
    inspection.currentGroups.mockReturnValue([{ a: '1,1', b: '1,2', space: '2,1', child: '淡粉雏菊' }]);
    let s = makeSave();
    s.plans = [makePlan(s.garden)];
    s.selected = 0;
    s.checked = [0];
    s = checkpoint(s);
    s = record(s, [{ id: '淡粉雏菊', stage: 'bud', qty: 4 }], 'evt-roundtrip', '收获');
    const parsed = parseSave(JSON.stringify(s));
    expect(parsed).toEqual(s);
    expect(parsed.history).toHaveLength(1);
    expect(parsed.history[0]?.garden.stock['红向日葵']?.plant).toBe(2);
  });

  it('拒绝非法 JSON、错误版本、缺字段、未知字段和原型污染字段', () => {
    expect(() => parseSave('not json')).toThrow(/存档数据/);
    expect(() => parseSave('')).toThrow(/存档数据/);

    const wrongVersion = copy(fresh()) as unknown as Record<string, unknown>;
    wrongVersion['version'] = 2;
    expect(() => parseSave(JSON.stringify(wrongVersion))).toThrow(/version/);

    const missing = copy(fresh()) as unknown as Record<string, unknown>;
    delete missing['history'];
    expect(() => parseSave(JSON.stringify(missing))).toThrow(/history/);

    const extra = copy(fresh()) as unknown as Record<string, unknown>;
    extra['extra'] = true;
    expect(() => parseSave(JSON.stringify(extra))).toThrow(/未知字段/);

    const polluted = JSON.stringify(fresh()).replace('{', '{"__proto__":{"polluted":true},');
    expect(() => parseSave(polluted)).toThrow(/非法字段/);
  });

  it('拒绝非法库存数量、未知花名和未知阶段', () => {
    const withStock = (stock: unknown): string => {
      const s = copy(fresh());
      s.garden.stock = stock as Stock;
      return JSON.stringify(s);
    };
    expect(() => parseSave(withStock({ 淡粉雏菊: { bud: 1.5 } }))).toThrow(/有限整数/);
    expect(() => parseSave(withStock({ 淡粉雏菊: { bud: -1 } }))).toThrow(/范围/);
    expect(() => parseSave(withStock({ 淡粉雏菊: { bud: '2' } }))).toThrow(/有限整数/);
    expect(() => parseSave(withStock({ 不存在花: { bud: 1 } }))).toThrow(/未知花名/);
    expect(() => parseSave(withStock({ 淡粉雏菊: { leaf: 1 } }))).toThrow(/未知阶段/);
  });

  it('拒绝重叠田地、非法坐标、无效布局和非法锁定', () => {
    const overlap = makeSave();
    overlap.garden.fields.push({ id: 'field-2', name: '二号田', x: 3, y: 3, w: 2, h: 2, locked: false });
    expect(() => parseSave(JSON.stringify(overlap))).toThrow(/重叠/);

    const outside = makeSave();
    outside.garden.layout['9,9'] = { id: '红向日葵', stage: 'plant' };
    expect(() => parseSave(JSON.stringify(outside))).toThrow(/不在任何田地内/);

    const badCoord = makeSave();
    badCoord.garden.layout = { '0,1': { id: '红向日葵', stage: 'plant' } };
    expect(() => parseSave(JSON.stringify(badCoord))).toThrow(/格坐标/);

    const badFlower = makeSave();
    badFlower.garden.layout = { '1,1': { id: '不存在花', stage: 'plant' } };
    expect(() => parseSave(JSON.stringify(badFlower))).toThrow(/未知花名/);

    const badStage = makeSave();
    badStage.garden.layout = {
      '1,1': { id: '红向日葵', stage: 'tree' } as unknown as Garden['layout'][string],
    };
    expect(() => parseSave(JSON.stringify(badStage))).toThrow(/seed、seedling、bud 或 plant/);

    const tiled = makeSave();
    tiled.garden.tiles = { '1,1': 'block' };
    expect(() => parseSave(JSON.stringify(tiled))).toThrow(/不可种植/);

    const badTile = makeSave();
    badTile.garden.tiles = { '1,1': 'water' as unknown as Garden['tiles'][string] };
    expect(() => parseSave(JSON.stringify(badTile))).toThrow(/road、block、off 或 reserve/);

    const badTileCoord = makeSave();
    badTileCoord.garden.tiles = { '0,0': 'road' };
    expect(() => parseSave(JSON.stringify(badTileCoord))).toThrow(/格坐标/);

    const badLock = makeSave();
    badLock.garden.locks = ['9,9'];
    expect(() => parseSave(JSON.stringify(badLock))).toThrow(/锁定坐标/);
  });

  it('限制单田宽高为 1..100、distance 只能为 1 或 2、tiles 必须位于田地内', () => {
    const wide = makeSave();
    wide.garden.fields = [{ id: 'f', name: '超宽田', x: 1, y: 1, w: 101, h: 4, locked: false }];
    wide.garden.layout = {};
    wide.garden.locks = [];
    wide.garden.tiles = {};
    expect(() => parseSave(JSON.stringify(wide))).toThrow(/范围/);

    const tall = makeSave();
    tall.garden.fields = [{ id: 'f', name: '超高田', x: 1, y: 1, w: 4, h: 101, locked: false }];
    tall.garden.layout = {};
    tall.garden.locks = [];
    tall.garden.tiles = {};
    expect(() => parseSave(JSON.stringify(tall))).toThrow(/范围/);

    const maxField = makeSave();
    maxField.garden.fields = [
      { id: 'f', name: '最大田', x: 1, y: 1, w: 100, h: 100, locked: false },
    ];
    expect(() => parseSave(JSON.stringify(maxField))).not.toThrow();

    const badDistance = makeSave();
    badDistance.garden.rules.distance = 3;
    expect(() => parseSave(JSON.stringify(badDistance))).toThrow(/distance/);

    const zeroDistance = makeSave();
    zeroDistance.garden.rules.distance = 0;
    expect(() => parseSave(JSON.stringify(zeroDistance))).toThrow(/distance/);

    const distanceTwo = makeSave();
    distanceTwo.garden.rules.distance = 2;
    expect(() => parseSave(JSON.stringify(distanceTwo))).not.toThrow();

    const tileOutside = makeSave();
    tileOutside.garden.tiles = { '5,1': 'road' };
    expect(() => parseSave(JSON.stringify(tileOutside))).toThrow(/不在任何田地内/);
  });

  it('拒绝畸形嵌套历史、非法日期、重复日志、非法方案与越界勾选', () => {
    const nested = makeSave();
    nested.history = [
      {
        date: '2026-01-01',
        garden: { ...copy(nested.garden), history: [] } as unknown as Garden,
        groups: [],
        moves: 0,
      },
    ];
    expect(() => parseSave(JSON.stringify(nested))).toThrow(/未知字段/);

    const badDate = makeSave();
    badDate.history = [{ date: '2026-02-30', garden: copy(badDate.garden), groups: [], moves: 0 }];
    expect(() => parseSave(JSON.stringify(badDate))).toThrow(/日期/);

    const duplicateLog = makeSave();
    duplicateLog.log = [
      { id: 'same', date: '2026-01-01', text: 'a', delta: 1 },
      { id: 'same', date: '2026-01-01', text: 'b', delta: 1 },
    ];
    expect(() => parseSave(JSON.stringify(duplicateLog))).toThrow(/重复事件/);

    const plan = makePlan(makeGarden());
    const badStep = makeSave();
    badStep.plans = [
      {
        ...plan,
        steps: [
          {
            kind: 'move',
            to: '2,2',
            plant: { id: '红向日葵', stage: 'plant' },
            reason: '缺少来源',
          },
        ],
      } as unknown as Plan,
    ];
    expect(() => parseSave(JSON.stringify(badStep))).toThrow(/from/);

    const badSelected = makeSave();
    badSelected.plans = [plan];
    badSelected.selected = 1;
    expect(() => parseSave(JSON.stringify(badSelected))).toThrow(/selected/);

    const duplicateChecked = makeSave();
    duplicateChecked.checked = [1, 1];
    expect(() => parseSave(JSON.stringify(duplicateChecked))).toThrow(/checked/);
  });
});

describe('parseText 文本解析', () => {
  it('解析“我有……”示例并得到正确阶段和数量', () => {
    const result = parseText('我有4个淡粉雏菊花苞、2个青夏雏菊花苞、3个奶黄向日葵花苞。');
    expect(result.errors).toEqual([]);
    expect(result.items).toHaveLength(3);
    expect(result.items).toEqual(
      expect.arrayContaining([
        { id: '淡粉雏菊', stage: 'bud', qty: 4 },
        { id: '青夏雏菊', stage: 'bud', qty: 2 },
        { id: '奶黄向日葵', stage: 'bud', qty: 3 },
      ]),
    );
  });

  it('解析“今天新出了……”示例，赤橙兼容归一为炽橙且标准花名可用', () => {
    const result = parseText('今天新出了2个奶黄向日葵花苞、1个赤橙向日葵花苞、3个白冰凌花花苞。');
    expect(result.errors).toEqual([]);
    expect(result.items).toHaveLength(3);
    expect(result.items).toEqual(
      expect.arrayContaining([
        { id: '奶黄向日葵', stage: 'bud', qty: 2 },
        { id: '炽橙向日葵', stage: 'bud', qty: 1 },
        { id: '白冰凌花', stage: 'bud', qty: 3 },
      ]),
    );
    expect(result.items.some((item) => item.id === '赤橙向日葵')).toBe(false);

    const correct = parseText('1个炽橙向日葵花苞');
    expect(correct.errors).toEqual([]);
    expect(correct.items).toEqual([{ id: '炽橙向日葵', stage: 'bud', qty: 1 }]);

    const merged = parseText('1个赤橙向日葵花苞和1个炽橙向日葵花苞');
    expect(merged.errors).toEqual([]);
    expect(merged.items).toEqual([{ id: '炽橙向日葵', stage: 'bud', qty: 2 }]);
  });

  it('解析“花名+状态+数量”和“×2”格式', () => {
    const result = parseText('红向日葵花株3，黄向日葵花株×2');
    expect(result.errors).toEqual([]);
    expect(result.items).toHaveLength(2);
    expect(result.items).toEqual(
      expect.arrayContaining([
        { id: '红向日葵', stage: 'plant', qty: 3 },
        { id: '黄向日葵', stage: 'plant', qty: 2 },
      ]),
    );
  });

  it('识别“黄百合花苗×1”和“1个黄百合花苗”', () => {
    const result = parseText('黄百合花苗×1，1个黄百合花苗');
    expect(result.errors).toEqual([]);
    expect(result.items).toEqual([{ id: '黄百合', stage: 'seedling', qty: 2 }]);
  });

  it('支持换行、常用量词、全角数字、中文数字和连接词', () => {
    const result = parseText(
      '淡粉雏菊种子两粒\n青夏雏菊花株 × ２ 株\n3朵奶黄向日葵花苞\n2个淡粉雏菊花苞和3个青夏雏菊花苞',
    );
    expect(result.errors).toEqual([]);
    expect(result.items).toEqual(
      expect.arrayContaining([
        { id: '淡粉雏菊', stage: 'seed', qty: 2 },
        { id: '青夏雏菊', stage: 'plant', qty: 2 },
        { id: '奶黄向日葵', stage: 'bud', qty: 3 },
        { id: '淡粉雏菊', stage: 'bud', qty: 2 },
        { id: '青夏雏菊', stage: 'bud', qty: 3 },
      ]),
    );
    expect(result.items).toHaveLength(5);
  });

  it('拒绝含糊未知、缺名称、缺数量、缺状态，且不静默丢弃任何片段', () => {
    const result = parseText(
      '4个淡粉雏菊花苞、乱七八糟\n淡粉雏菊4个\n4个花苞\n一些淡粉雏菊花苞\n蓝月亮花苞2',
    );
    expect(result.items).toEqual([{ id: '淡粉雏菊', stage: 'bud', qty: 4 }]);
    expect(result.errors).toHaveLength(5);
    const allErrors = result.errors.join('|');
    expect(allErrors).toContain('乱七八糟');
    expect(allErrors).toContain('蓝月亮');
    expect(allErrors).toContain('状态');
    expect(allErrors).toContain('花名');
    expect(allErrors).toContain('数量');
  });

  it('连接词混合有效与无效片段时保留有效项并报告无效片段', () => {
    const result = parseText('2个淡粉雏菊花苞和1个蓝月亮花苞');
    expect(result.items).toEqual([{ id: '淡粉雏菊', stage: 'bud', qty: 2 }]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('蓝月亮');
  });

  it('拒绝数量后的未知尾巴，不把模糊表达当成确定数量', () => {
    const result = parseText('淡粉雏菊花苞2个左右');
    expect(result.items).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('左右');

    const vague = parseText('约若干淡粉雏菊花苞');
    expect(vague.items).toEqual([]);
    expect(vague.errors).toHaveLength(1);
  });

  it('空文本返回空结果和空错误', () => {
    expect(parseText('')).toEqual({ items: [], errors: [] });
    expect(parseText(' \n ')).toEqual({ items: [], errors: [] });
  });
});

describe('record 库存事件', () => {
  it('正数入库、解锁图鉴并写本地日期日志，且不修改输入', () => {
    const before = fresh();
    const snapshot = copy(before);
    const out = record(before, [{ id: '淡粉雏菊', stage: 'bud', qty: 4 }], 'evt-1', '收获');
    expect(before).toEqual(snapshot);
    expect(out).not.toBe(before);
    expect(out.garden.stock).toEqual({ 淡粉雏菊: { seed: 0, seedling: 0, bud: 4, plant: 0 } });
    expect(out.garden.album).toContain('淡粉雏菊');
    expect(out.log).toHaveLength(1);
    expect(out.log[0]).toMatchObject({
      id: 'evt-1',
      date: today(),
      text: '收获',
      delta: 4,
    });
  });

  it('同一 eventId 幂等：重复调用不重复加库存、不重复解锁、不重复写日志', () => {
    const s1 = record(fresh(), [{ id: '淡粉雏菊', stage: 'bud', qty: 4 }], 'evt-dup', '第一次');
    const frozen = copy(s1);
    const s2 = record(s1, [{ id: '淡粉雏菊', stage: 'bud', qty: 9 }], 'evt-dup', '重复事件');
    expect(s1).toEqual(frozen);
    expect(s2).not.toBe(s1);
    expect(s2.garden.stock).toEqual(s1.garden.stock);
    expect(s2.garden.album).toEqual(s1.garden.album);
    expect(s2.log).toEqual(s1.log);
  });

  it('新事件成功后清空 plans、selected 和 checked；失败与重复 eventId 不清空', () => {
    const base = makeSave();
    const s: Save = {
      ...copy(base),
      plans: [
        makePlan(base.garden, '方案一'),
        makePlan(base.garden, '方案二'),
        makePlan(base.garden, '方案三'),
      ],
      selected: 1,
      checked: [0, 2],
    };
    const frozen = copy(s);
    expect(() =>
      record(s, [{ id: '绿向日葵', stage: 'bud', qty: -1 }], 'evt-fail', '失败事件'),
    ).toThrow(/库存不足/);
    expect(s).toEqual(frozen);

    const out = record(s, [{ id: '绿向日葵', stage: 'bud', qty: 1 }], 'evt2', '记录');
    expect(s).toEqual(frozen);
    expect(out.plans).toEqual([]);
    expect(out.selected).toBe(0);
    expect(out.checked).toEqual([]);
    expect(out.garden.stock['绿向日葵']).toEqual({ seed: 0, seedling: 0, bud: 1, plant: 0 });
    expect(out.log[out.log.length - 1]).toMatchObject({ id: 'evt2', delta: 1 });

    const stale = copy(out);
    stale.plans = [makePlan(stale.garden, '重放前方案')];
    stale.selected = 0;
    stale.checked = [0];
    const staleCopy = copy(stale);
    const duplicate = record(
      stale,
      [{ id: '绿向日葵', stage: 'bud', qty: 9 }],
      'evt2',
      '重复事件',
    );
    expect(stale).toEqual(staleCopy);
    expect(duplicate.garden.stock).toEqual(stale.garden.stock);
    expect(duplicate.log).toEqual(stale.log);
    expect(duplicate.plans).toEqual(stale.plans);
    expect(duplicate.selected).toBe(0);
    expect(duplicate.checked).toEqual([0]);
  });

  it('负数扣减库存，库存不足抛中文错误', () => {
    const s1 = record(fresh(), [{ id: '淡粉雏菊', stage: 'bud', qty: 4 }], 'evt-in', '入库');
    const s2 = record(s1, [{ id: '淡粉雏菊', stage: 'bud', qty: -3 }], 'evt-out', '使用');
    expect(s2.garden.stock['淡粉雏菊']?.bud).toBe(1);
    expect(s2.log[s2.log.length - 1]).toMatchObject({
      id: 'evt-out',
      date: today(),
      delta: -3,
    });
    const frozen = copy(s2);
    expect(() =>
      record(s2, [{ id: '淡粉雏菊', stage: 'bud', qty: -2 }], 'evt-too-much', '扣减'),
    ).toThrow(/库存不足/);
    expect(s2).toEqual(frozen);
  });

  it('支持同一次事件混合增减，并拒绝非法物品和空 eventId', () => {
    const out = record(
      fresh(),
      [
        { id: '淡粉雏菊', stage: 'bud', qty: 5 },
        { id: '淡粉雏菊', stage: 'bud', qty: -2 },
        { id: '青夏雏菊', stage: 'seed', qty: 1 },
      ],
      'evt-mixed',
      '混合事件',
    );
    expect(out.garden.stock['淡粉雏菊']).toEqual({ seed: 0, seedling: 0, bud: 3, plant: 0 });
    expect(out.garden.stock['青夏雏菊']).toEqual({ seed: 1, seedling: 0, bud: 0, plant: 0 });
    expect(out.garden.album).toContain('淡粉雏菊');
    expect(out.garden.album).toContain('青夏雏菊');
    expect(out.log[0]?.delta).toBe(4);

    expect(() =>
      record(fresh(), [{ id: '不存在花', stage: 'bud', qty: 1 }], 'evt-x', 'x'),
    ).toThrow(/未知花名/);
    expect(() =>
      record(fresh(), [{ id: '淡粉雏菊', stage: 'bud', qty: 1.5 }], 'evt-y', 'x'),
    ).toThrow(/有限整数/);
    expect(() => record(fresh(), [], '', 'x')).toThrow(/eventId/);
  });
});

describe('checkpoint、restore 与 confirmPlan 历史', () => {
  it('checkpoint 使用 currentGroups 生成 groups，同日覆盖而不追加，且不修改输入', () => {
    const groups = [{ a: '1,1', b: '1,2', space: '2,1', child: '淡粉雏菊' }];
    inspection.currentGroups.mockReturnValue(groups);
    const s = makeSave();
    const out = checkpoint(s);
    expect(inspection.currentGroups).toHaveBeenCalledTimes(1);
    expect(inspection.currentGroups.mock.calls[0][0]).toEqual(s.garden);
    expect(out.history).toHaveLength(1);
    expect(out.history[0]).toMatchObject({ date: today(), groups });
    expect(out.history[0]?.garden).toEqual(s.garden);
    expect(out.history[0]?.garden).not.toBe(s.garden);
    expect(out.garden).toEqual(s.garden);
    expect(s.history).toEqual([]);
    expect(typeof out.history[0]?.moves).toBe('number');

    const snapBefore = copy(out.history[0]);
    const nextGarden = copy(out.garden);
    nextGarden.budget = 2;
    const again = checkpoint(changed(out, nextGarden));
    expect(again.history).toHaveLength(1);
    expect(again.history[0]?.date).toBe(today());
    expect(again.history[0]?.garden.budget).toBe(2);
    expect(out.history[0]).toEqual(snapBefore);
  });

  it('moves 累计当日已确认方案的移动步骤数，checkpoint 保留且恢复备份沿用当日值', () => {
    const base = makeSave();
    const firstPlan = makePlan(base.garden, '移动方案一');
    firstPlan.steps = [
      { kind: 'move', from: '1,1', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '调整' },
      { kind: 'add', to: '2,2', plant: { id: '红向日葵', stage: 'plant' }, reason: '补种' },
      { kind: 'move', from: '1,2', to: '2,3', plant: { id: '黄向日葵', stage: 'plant' }, reason: '调整' },
    ];
    base.plans = [firstPlan];
    base.selected = 0;
    engine.applyPlan.mockImplementation((garden: Garden) => copy(garden));
    base.planKey = gardenKey(base.garden);
    const first = confirmPlan(base);
    expect(first.history.find((item) => item.date === today())?.moves).toBe(2);

    const refreshed = checkpoint(first);
    expect(refreshed.history.find((item) => item.date === today())?.moves).toBe(2);

    const secondPlan = makePlan(base.garden, '移动方案二');
    secondPlan.steps = [
      { kind: 'move', from: '1,1', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '调整' },
    ];
    const secondInput = copy(refreshed);
    secondInput.plans = [secondPlan];
    secondInput.selected = 0;
    secondInput.planKey = gardenKey(secondInput.garden);
    const second = confirmPlan(secondInput);
    expect(second.history.filter((item) => item.date === today())).toHaveLength(1);
    expect(second.history.find((item) => item.date === today())?.moves).toBe(3);

    const todaySnapshot = second.history.find((item) => item.date === today());
    expect(todaySnapshot).toBeTruthy();
    const older: Snapshot = {
      date: '1999-12-31',
      garden: copy(second.garden),
      groups: [],
      moves: 7,
    };
    second.history = [older, copy(todaySnapshot as Snapshot)];
    const restored = restore(second, 0);
    const backup = restored.history[restored.history.length - 1];
    expect(backup?.date).toContain('恢复前备份');
    expect(backup?.moves).toBe(3);
    expect(restored.history.find((item) => item.date === today())?.moves).toBe(3);

    const afterRestoreCheckpoint = checkpoint(restored);
    expect(afterRestoreCheckpoint.history.find((item) => item.date === today())?.moves).toBe(3);
  });

  it('旧预算不再拦截方案，快照按实际移动累计，回收和新增不计入', () => {
    const base = makeSave();
    base.garden.budget = 0;
    engine.applyPlan.mockImplementation((garden: Garden) => copy(garden));
    const firstPlan = makePlan(base.garden, '含回收的方案');
    firstPlan.steps = [
      { kind: 'move', from: '1,1', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '移动' },
      { kind: 'remove', from: '1,2', plant: { id: '黄向日葵', stage: 'plant' }, reason: '回收' },
      { kind: 'add', to: '3,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '补种' },
    ];
    base.plans = [firstPlan];
    base.selected = 0;
    base.planKey = gardenKey(base.garden);
    const first = confirmPlan(base);
    expect(first.history.find((h) => h.date === today())?.moves).toBe(1);
    const tooMuch = makePlan(first.garden, '继续调整');
    tooMuch.steps = [
      { kind: 'move', from: '1,1', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '移动' },
      { kind: 'remove', from: '1,2', plant: { id: '黄向日葵', stage: 'plant' }, reason: '回收' },
    ];
    const rejectedInput = copy(first);
    rejectedInput.plans = [tooMuch];
    rejectedInput.selected = 0;
    rejectedInput.planKey = gardenKey(first.garden);
    const accepted = confirmPlan(rejectedInput);
    expect(accepted.history.find((h) => h.date === today())?.moves).toBe(2);

    const addOnly = makePlan(first.garden, '只补种');
    addOnly.steps = [{ kind: 'add', to: '3,2', plant: { id: '红向日葵', stage: 'plant' }, reason: '补种' }];
    const addInput = copy(accepted);
    addInput.planKey = gardenKey(accepted.garden);
    addInput.plans = [addOnly];
    addInput.selected = 0;
    const afterAdd = confirmPlan(addInput);
    expect(afterAdd.history.find((h) => h.date === today())?.moves).toBe(2);

    const initial = makePlan(addInput.garden, '初始重排');
    initial.phase = 'initial';
    initial.steps = [
      { kind: 'move', from: '1,1', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '初始' },
      { kind: 'move', from: '2,1', to: '3,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '初始' },
    ];
    const initialInput = copy(afterAdd);
    initialInput.plans = [initial];
    initialInput.selected = 0;
    initialInput.planKey = gardenKey(initialInput.garden);
    const afterInitial = confirmPlan(initialInput);
    expect(afterInitial.history.find((h) => h.date === today())?.moves).toBe(4);
  });

  it('新增库存不污染已保存快照，恢复后同一事件不会重复收获', () => {
    const checked = checkpoint(makeSave());
    const snapCopy = copy(checked.history[0]);

    const harvested = record(
      checked,
      [{ id: '红向日葵', stage: 'plant', qty: 1 }],
      'harvest-1',
      '收获红向日葵',
    );
    expect(harvested.garden.stock['红向日葵']?.plant).toBe(3);
    expect(harvested.history).toHaveLength(1);
    expect(harvested.history[0]).toEqual(snapCopy);
    expect(checked.history[0]).toEqual(snapCopy);

    const restored = restore(harvested, 0);
    expect(restored.garden.stock['红向日葵']?.plant).toBe(2);
    expect(restored.log.some((entry) => entry.id === 'harvest-1')).toBe(true);

    const replayed = record(
      restored,
      [{ id: '红向日葵', stage: 'plant', qty: 1 }],
      'harvest-1',
      '重复收获',
    );
    expect(replayed.garden.stock['红向日葵']?.plant).toBe(2);
    expect(replayed.log).toHaveLength(restored.log.length);
  });

  it('restore 恢复目标快照，追加可区分的恢复前备份，清空方案勾选并保留日志', () => {
    const s = makeSave();
    const g1 = copy(s.garden);
    g1.budget = 1;
    const g2 = copy(s.garden);
    g2.budget = 2;
    const current = copy(s.garden);
    current.budget = 3;
    const snap = (date: string, garden: Garden): Snapshot => ({
      date,
      garden,
      groups: [],
      moves: 0,
    });
    s.history = [snap('2026-01-01', g1), snap('2026-01-02', g2)];
    s.garden = current;
    s.plans = [makePlan(current)];
    s.selected = 0;
    s.checked = [0];
    s.log = [{ id: 'evt-keep', date: '2026-01-03', text: '保留日志', delta: 0 }];
    expect(() => parseSave(JSON.stringify(s))).not.toThrow();

    const before = copy(s);
    const out = restore(s, 0);
    expect(s).toEqual(before);
    expect(out.garden).toEqual(g1);
    expect(out.garden).not.toBe(s.history[0]?.garden);
    expect(out.history).toHaveLength(3);
    expect(out.history[0]).toMatchObject({ date: '2026-01-01' });
    expect(out.history[1]).toMatchObject({ date: '2026-01-02' });
    expect(out.history[2]?.date).toContain('恢复前备份');
    expect(out.history[2]?.date).toContain(today());
    expect(out.history[2]?.garden).toEqual(current);
    expect(out.plans).toEqual([]);
    expect(out.checked).toEqual([]);
    expect(out.selected).toBe(0);
    expect(out.log).toEqual(s.log);

    const again = restore(out, 0);
    expect(again.history).toHaveLength(4);
    const dates = again.history.map((entry) => entry.date);
    expect(new Set(dates).size).toBe(dates.length);
    expect(again.history[3]?.date).toContain('恢复前备份');
    expect(again.history[3]?.date).not.toBe(out.history[2]?.date);
    expect(() => parseSave(JSON.stringify(again))).not.toThrow();

    expect(() => restore(s, 9)).toThrow(/索引/);
    expect(() => restore(s, -1)).toThrow(/索引/);
    expect(() => restore(s, 1.5)).toThrow(/索引/);
  });

  it('confirmPlan 调用 applyPlan，保存今日快照、写日志并清空方案与勾选', () => {
    const s = makeSave();
    const plan = makePlan(s.garden, '补种测试方案');
    s.plans = [plan];
    s.selected = 0;
    s.checked = [0];

    const applied = copy(s.garden);
    applied.budget = 2;
    applied.stock = {
      ...copy(s.garden.stock),
      红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 1 },
    };
    inspection.currentGroups.mockReturnValue([]);
    engine.applyPlan.mockReturnValue(applied);

    s.planKey = gardenKey(s.garden);
    const before = copy(s);
    const out = confirmPlan(s);
    expect(s).toEqual(before);
    expect(engine.applyPlan).toHaveBeenCalledTimes(1);
    expect(engine.applyPlan.mock.calls[0]?.[0]).toEqual(s.garden);
    expect(engine.applyPlan.mock.calls[0]?.[1]).toEqual(plan);
    expect(out.garden).toEqual(applied);
    expect(out.garden).not.toBe(applied);
    expect(out.plans).toEqual([]);
    expect(out.checked).toEqual([]);
    expect(out.selected).toBe(0);
    expect(out.history).toHaveLength(1);
    expect(out.history[0]?.date).toBe(today());
    expect(out.history[0]?.garden).toEqual(applied);
    expect(out.history[0]?.groups).toEqual([]);
    expect(out.log).toHaveLength(1);
    expect(out.log[0]?.date).toBe(today());
    expect(out.log[0]?.text).toContain('补种测试方案');
    expect(out.log[0]?.delta).toBe(-1);
    expect(out.log[0]?.id).toBeTruthy();
    expect(inspection.currentGroups).toHaveBeenCalledTimes(1);
    expect(inspection.currentGroups.mock.calls[0]?.[0]).toEqual(applied);
  });

  it('confirmPlan 在无方案或 applyPlan 失败时抛中文错误且不修改输入', () => {
    expect(() => confirmPlan(fresh())).toThrow(/方案/);

    const s = makeSave();
    s.plans = [makePlan(s.garden)];
    s.selected = 0;
    s.planKey = gardenKey(s.garden);
    const before = copy(s);
    engine.applyPlan.mockImplementation(() => {
      throw new Error('方案不可执行');
    });
    expect(() => confirmPlan(s)).toThrow('方案不可执行');
    expect(s).toEqual(before);

    const bad = copy(s);
    bad.selected = 5;
    expect(() => confirmPlan(bad)).toThrow(/索引/);
  });

  it('confirmPlan 同日确认覆盖当日快照，但保留带标记的恢复前备份', () => {
    const s = checkpoint(makeSave());
    s.history.push({
      date: `${today()} 恢复前备份`,
      garden: copy(s.garden),
      groups: [],
      moves: 0,
    });
    s.plans = [makePlan(s.garden, '同日方案')];
    s.selected = 0;
    const applied = copy(s.garden);
    applied.budget = 1;
    engine.applyPlan.mockReturnValue(applied);
    s.planKey = gardenKey(s.garden);
    const out = confirmPlan(s);
    expect(out.history).toHaveLength(2);
    expect(out.history.filter((entry) => entry.date === today())).toHaveLength(1);
    expect(out.history.find((entry) => entry.date === today())?.garden).toEqual(applied);
    expect(out.history.some((entry) => entry.date.includes('恢复前备份'))).toBe(true);
  });
});

describe('changed 与持久化', () => {
  it('changed 深拷贝更新花园，清空计划与勾选，保留历史和日志', () => {
    const s = makeSave();
    s.plans = [makePlan(s.garden)];
    s.selected = 0;
    s.checked = [0];
    s.log = [{ id: 'log-1', date: '2026-01-01', text: '旧日志', delta: 1 }];
    s.history = [{ date: '2026-01-01', garden: copy(s.garden), groups: [], moves: 0 }];
    const before = copy(s);
    const nextGarden = copy(s.garden);
    nextGarden.budget = 4;

    const out = changed(s, nextGarden);
    expect(s).toEqual(before);
    expect(out.garden).toEqual(nextGarden);
    expect(out.garden).not.toBe(nextGarden);
    nextGarden.budget = 0;
    expect(out.garden.budget).toBe(4);
    expect(out.plans).toEqual([]);
    expect(out.checked).toEqual([]);
    expect(out.selected).toBe(0);
    expect(out.history).toEqual(s.history);
    expect(out.log).toEqual(s.log);
  });

  it('save / load 完成往返，且非法存档不会覆盖已有数据', async () => {
    const s = makeSave();
    s.plans = [makePlan(s.garden)];
    s.selected = 0;
    s.checked = [0];
    const roundTrip = record(
      s,
      [{ id: '淡粉雏菊', stage: 'bud', qty: 2 }],
      'evt-persist',
      '入库',
    );
    await save(roundTrip);
    expect(await load()).toEqual(roundTrip);

    const bad = copy(fresh()) as unknown as Record<string, unknown>;
    bad['version'] = 9;
    await expect(save(bad as unknown as Save)).rejects.toThrow(/version/);
    expect(await load()).toEqual(roundTrip);
  });

  it('浏览器环境缺少 IndexedDB 时 load / save 抛中文错误，不走内存假成功', async () => {
    const s = makeSave();
    vi.stubGlobal('window', {});
    try {
      await expect(load()).rejects.toThrow(/本地存储不可用/);
      await expect(save(s)).rejects.toThrow(/本地存储不可用/);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await load()).toBeTruthy();
  });
});
