import { describe, expect, it } from 'vitest';
import { applyAllocation, previewAllocation } from '../src/allocation';
import {
  LEGACY_RECIPE_SOURCE,
  defaultDailyCaps,
  flowers,
  fresh,
  quality,
  recipes,
  resolveFlowerId,
} from '../src/data';
import type { DailyCaps, Entry, Item, Recipe } from '../src/model';
import { applyShare, exportShare, previewShare } from '../src/share';
import { parseSave, parseText, record } from '../src/store';

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function recipeIdentity(a: string, b: string, child: string): string {
  const [p, q] = a <= b ? [a, b] : [b, a];
  return `${p}×${q}→${child}`;
}

function code(header: string, ...lines: string[]): string {
  return [header, ...lines, 'END'].join('\n');
}

const LEGACY_LOG: Entry[] = [
  { id: 'pf2-legacy-1', date: '2026-12-16', text: '分区计划：左侧花田', delta: 597 },
  { id: '确认-2026-12-16-1', date: '2026-12-16', text: '确认方案：旧布局搬运', delta: -596 },
];

describe('配方与数据事实', () => {
  it('内置配方共 49 条，含风铃草第二条金花路线，全部保留来源与社区状态', () => {
    expect(recipes).toHaveLength(49);

    const bySpecies = new Map<string, number>();
    const speciesOf = new Map(flowers.map((flower) => [flower.id, flower.species] as const));
    for (const recipe of recipes) {
      const species = speciesOf.get(recipe.child) ?? '';
      bySpecies.set(species, (bySpecies.get(species) ?? 0) + 1);
      expect(recipe.enabled).toBe(true);
      expect(recipe.status).toBe('community');
      expect(recipe.probability).toBeNull();
      expect(recipe.source).toContain('BWIKI');
      expect(recipe.source).toContain('CC BY-SA 4.0');
      expect(recipe.source).toContain('https://wiki.biligame.com/xbgd/杂交');
      expect(recipe.source).toContain('https://wiki.biligame.com/xbgd/杂交图谱');
      expect(recipe.source).toContain('https://xbgd.pid.im/gardening/cultivation/');
      expect(recipe.note).toContain('社区');
    }
    expect(Object.fromEntries(bySpecies)).toEqual({
      向日葵: 3,
      雏菊: 3,
      冰凌花: 4,
      帝王花: 3,
      月季: 3,
      朱顶红: 3,
      百合: 3,
      小丽花: 4,
      大花马齿苋: 5,
      百子莲: 4,
      紫罗兰: 5,
      美人蕉: 4,
      风铃草: 5,
    });

    const keys = new Set(recipes.map((recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child)));
    expect(keys.size).toBe(49);
    expect(keys.has(recipeIdentity('绯粉风铃草', '绯粉风铃草', '星漫风铃草'))).toBe(true);
    expect(keys.has(recipeIdentity('绯粉风铃草', '淡蓝风铃草', '星漫风铃草'))).toBe(true);

    // 奶桃冰凌花不能出现在寒霜冰凌花配方中。
    expect(
      recipes.some(
        (recipe) =>
          recipe.child === '寒霜冰凌花' &&
          (recipe.a === '奶桃冰凌花' || recipe.b === '奶桃冰凌花'),
      ),
    ).toBe(false);
  });

  it('炽橙向日葵兼容赤橙向日葵别名，品质展示按标准花名计算', () => {
    const orange = flowers.find((flower) => flower.id === '炽橙向日葵');
    expect(orange?.aliases).toContain('赤橙向日葵');
    expect(flowers.some((flower) => flower.id === '赤橙向日葵')).toBe(false);
    expect(resolveFlowerId('赤橙向日葵')).toBe('炽橙向日葵');
    expect(resolveFlowerId('炽橙向日葵')).toBe('炽橙向日葵');
    expect(quality('赤橙向日葵')).toBe('blue');
    expect(quality('淡粉向日葵')).toBe('purple');
    expect(quality('寒霜冰凌花')).toBe('gold');
    expect(quality('白百合')).toBe('base');
    expect(quality('未知花')).toBe('unknown');
  });
});

describe('规则配置与旧 JSON 兼容', () => {
  it('默认花苞不具备繁育资格，每日上限默认蓝 10、紫金未确认', () => {
    const rules = fresh().garden.rules;
    expect(rules.budEligible).toBe(false);
    expect(rules.dailyCaps).toEqual({ blue: 10, purple: null, gold: null });

    const first = defaultDailyCaps();
    first.blue = 1;
    expect(defaultDailyCaps()).toEqual({ blue: 10, purple: null, gold: null });
  });

  it('新规则字段可 JSON 往返，旧 JSON 缺少新字段时通过校验并补默认值', () => {
    const custom = copy(fresh());
    custom.garden.rules.eligible = ['plant', 'bud'];
    custom.garden.rules.budEligible = true;
    custom.garden.rules.dailyCaps = { blue: 3, purple: 4, gold: null };
    const parsed = parseSave(JSON.stringify(custom));
    expect(parsed.garden.rules.budEligible).toBe(true);
    expect(parsed.garden.rules.dailyCaps).toEqual({ blue: 3, purple: 4, gold: null });
    expect(parsed.garden.rules.eligible).toEqual(['plant', 'bud']);
    expect(parseSave(JSON.stringify(parsed))).toEqual(parsed);

    const old = copy(fresh());
    const rulesRecord = old.garden.rules as unknown as Record<string, unknown>;
    delete rulesRecord['budEligible'];
    delete rulesRecord['dailyCaps'];
    const snapGarden = copy(fresh().garden);
    const snapRules = snapGarden.rules as unknown as Record<string, unknown>;
    delete snapRules['budEligible'];
    delete snapRules['dailyCaps'];
    old.history = [{ date: '2026-12-16', garden: snapGarden, groups: [], moves: 0 }];

    const parsedOld = parseSave(JSON.stringify(old));
    expect(parsedOld.garden.rules.budEligible).toBe(false);
    expect(parsedOld.garden.rules.dailyCaps).toEqual({ blue: 10, purple: null, gold: null });
    expect(parsedOld.history[0]?.garden.rules.budEligible).toBe(false);
    expect(parsedOld.history[0]?.garden.rules.dailyCaps).toEqual({
      blue: 10,
      purple: null,
      gold: null,
    });
    expect(parseSave(JSON.stringify(parsedOld))).toEqual(parsedOld);
  });

  it('拒绝非法花苞资格与每日上限', () => {
    const noPlant = copy(fresh());
    noPlant.garden.rules.eligible = [];
    noPlant.garden.rules.budEligible = true;
    expect(() => parseSave(JSON.stringify(noPlant))).toThrow(/budEligible/);

    const negative = copy(fresh());
    const negativeCaps = negative.garden.rules.dailyCaps;
    expect(negativeCaps).toBeDefined();
    if (negativeCaps) negativeCaps.blue = -1;
    expect(() => parseSave(JSON.stringify(negative))).toThrow(/范围/);

    const missing = copy(fresh());
    const missingCaps = missing.garden.rules.dailyCaps;
    expect(missingCaps).toBeDefined();
    if (missingCaps) delete (missingCaps as unknown as Record<string, unknown>)['gold'];
    expect(() => parseSave(JSON.stringify(missing))).toThrow(/gold/);

    const extra = copy(fresh());
    const extraCaps = extra.garden.rules.dailyCaps as (DailyCaps & Record<string, unknown>) | undefined;
    if (extraCaps) extraCaps['pink'] = 1;
    expect(() => parseSave(JSON.stringify(extra))).toThrow(/未知字段/);
  });
});

describe('赤橙别名覆盖库存、布局、文本与分享码', () => {
  it('parseText 将赤橙向日葵归一为炽橙向日葵并与标准花名合并数量', () => {
    const result = parseText('2个赤橙向日葵花苞，炽橙向日葵花苞×3');
    expect(result.errors).toEqual([]);
    expect(result.items).toEqual([{ id: '炽橙向日葵', stage: 'bud', qty: 5 }]);

    const aliasOnly = parseText('今天新出了1个赤橙向日葵花苞');
    expect(aliasOnly.errors).toEqual([]);
    expect(aliasOnly.items).toEqual([{ id: '炽橙向日葵', stage: 'bud', qty: 1 }]);
  });

  it('parseSave 归一历史库存、布局、方案、图鉴、目标与快照中的赤橙别名', () => {
    const raw = copy(fresh());
    raw.garden.fields = [{ id: 'f1', name: '旧花田', x: 1, y: 1, w: 2, h: 2, locked: false }];
    raw.garden.layout = {
      '1,1': { id: '赤橙向日葵', stage: 'plant' },
      '1,2': { id: '炽橙向日葵', stage: 'bud' },
    };
    raw.garden.stock = {
      赤橙向日葵: { seed: 0, seedling: 0, bud: 1, plant: 2 },
      炽橙向日葵: { seed: 1, seedling: 0, bud: 2, plant: 3 },
    };
    raw.garden.album = ['赤橙向日葵', '炽橙向日葵', '红向日葵'];
    raw.garden.target = '赤橙向日葵';
    raw.garden.targets = ['赤橙向日葵', '炽橙向日葵', '红向日葵'];
    raw.plans = [
      {
        name: '旧别名方案',
        layout: { '1,2': { id: '赤橙向日葵', stage: 'plant' } },
        groups: [{ a: '1,1', b: '1,2', space: '2,1', child: '赤橙向日葵' }],
        steps: [
          {
            kind: 'add',
            to: '1,2',
            plant: { id: '赤橙向日葵', stage: 'plant' },
            reason: '旧方案',
          },
        ],
        warnings: ['旧方案'],
        phase: 'daily',
      },
    ];
    raw.checked = [0];
    raw.history = [
      {
        date: '2026-12-16',
        garden: copy(raw.garden),
        groups: [{ a: '1,1', b: '1,2', space: '2,1', child: '赤橙向日葵' }],
        moves: 0,
      },
    ];

    const parsed = parseSave(JSON.stringify(raw));
    expect(parsed.garden.stock).toEqual({
      炽橙向日葵: { seed: 1, seedling: 0, bud: 3, plant: 5 },
    });
    expect(parsed.garden.layout['1,1']).toEqual({ id: '炽橙向日葵', stage: 'plant' });
    expect(parsed.garden.layout['1,2']).toEqual({ id: '炽橙向日葵', stage: 'bud' });
    expect(parsed.garden.album).toEqual(['炽橙向日葵', '红向日葵']);
    expect(parsed.garden.target).toBe('炽橙向日葵');
    expect(parsed.garden.targets).toEqual(['炽橙向日葵', '红向日葵']);
    expect(parsed.plans[0]?.layout['1,2']).toEqual({ id: '炽橙向日葵', stage: 'plant' });
    expect(parsed.plans[0]?.groups[0]?.child).toBe('炽橙向日葵');
    expect(parsed.plans[0]?.steps[0]?.plant.id).toBe('炽橙向日葵');
    expect(parsed.history[0]?.garden.stock).toEqual({
      炽橙向日葵: { seed: 1, seedling: 0, bud: 3, plant: 5 },
    });
    expect(parsed.history[0]?.garden.layout['1,1']?.id).toBe('炽橙向日葵');
    expect(parsed.history[0]?.groups[0]?.child).toBe('炽橙向日葵');
    expect(parseSave(JSON.stringify(parsed))).toEqual(parsed);
  });

  it('record 接受别名入库并解锁标准花名图鉴，重复事件幂等', () => {
    const once = record(
      fresh(),
      [{ id: '赤橙向日葵', stage: 'bud', qty: 2 }],
      'alias-bud',
      '别名花苞入库',
    );
    expect(once.garden.stock).toEqual({
      炽橙向日葵: { seed: 0, seedling: 0, bud: 2, plant: 0 },
    });
    expect(once.garden.album).toEqual(['炽橙向日葵']);
    expect(once.log[0]?.delta).toBe(2);

    const twice = record(
      once,
      [{ id: '赤橙向日葵', stage: 'bud', qty: 9 }],
      'alias-bud',
      '重复别名事件',
    );
    expect(twice.garden.stock).toEqual(once.garden.stock);
    expect(twice.garden.album).toEqual(once.garden.album);
    expect(twice.log).toEqual(once.log);

    const legacy = fresh();
    legacy.garden.stock = {
      赤橙向日葵: { seed: 0, seedling: 0, bud: 1, plant: 2 },
    };
    const deducted = record(
      legacy,
      [{ id: '炽橙向日葵', stage: 'plant', qty: -1 }],
      'legacy-alias',
      '旧别名库存扣减',
    );
    expect(deducted.garden.stock).toEqual({
      炽橙向日葵: { seed: 0, seedling: 0, bud: 1, plant: 1 },
    });
  });

  it('PF1 导入、导出与重复校验均按标准花名处理别名，且只改库存不自动种植', () => {
    const aliasSave = fresh();
    aliasSave.garden.stock = {
      赤橙向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 },
      炽橙向日葵: { seed: 1, seedling: 0, bud: 0, plant: 0 },
    };
    expect(exportShare(aliasSave)).toBe(code('PF1', '炽橙向日葵 种子 1', '炽橙向日葵 花株 2'));

    const imported = previewShare(fresh(), code('PF1', '赤橙向日葵 花苞 2'));
    expect(imported.errors).toEqual([]);
    expect(imported.items).toEqual([{ id: '炽橙向日葵', stage: 'bud', qty: 2 }]);
    const importedSave = applyShare(fresh(), code('PF1', '赤橙向日葵 花苞 2'));
    expect(importedSave.garden.stock).toEqual({
      炽橙向日葵: { seed: 0, seedling: 0, bud: 2, plant: 0 },
    });
    expect(importedSave.garden.album).toEqual(['炽橙向日葵']);
    expect(importedSave.garden.layout).toEqual({});

    const compact = previewShare(fresh(), code('PF1', '赤橙向日葵花苞×2'));
    expect(compact.errors).toEqual([]);
    expect(compact.items).toEqual([{ id: '炽橙向日葵', stage: 'bud', qty: 2 }]);
    const compactSave = applyShare(
      fresh(),
      code('PF1', '赤橙向日葵花苞×2', '赤橙向日葵花株x1', '赤橙向日葵花苗*3'),
    );
    expect(compactSave.garden.stock).toEqual({
      炽橙向日葵: { seed: 0, seedling: 3, bud: 2, plant: 1 },
    });
    expect(compactSave.garden.layout).toEqual({});
    const compactDuplicate = previewShare(
      fresh(),
      code('PF1', '赤橙向日葵花苞×2', '炽橙向日葵 花苞 1'),
    );
    expect(compactDuplicate.errors.join('')).toContain('重复');
    expect(compactDuplicate.items).toEqual([]);

    const duplicate = previewShare(
      fresh(),
      code('PF1', '赤橙向日葵 花苞 1', '炽橙向日葵 花苞 1'),
    );
    expect(duplicate.errors.join('')).toContain('重复');
    expect(duplicate.items).toEqual([]);

    const legacy = fresh();
    legacy.garden.stock = {
      赤橙向日葵: { seed: 0, seedling: 0, bud: 0, plant: 5 },
    };
    const preview = previewShare(legacy, code('PF1', '赤橙向日葵 花株 2'));
    expect(preview.errors).toEqual([]);
    expect(preview.changes).toBe(1);
    const overwritten = applyShare(legacy, code('PF1', '赤橙向日葵 花株 2'));
    expect(overwritten.garden.stock).toEqual({
      炽橙向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 },
    });

    const actual = fresh();
    actual.garden.fields = [
      { id: 'real', name: '真实花田', x: 31, y: 7, w: 2, h: 2, locked: false },
    ];
    actual.garden.layout = { '31,7': { id: '红向日葵', stage: 'plant' } };
    actual.garden.tiles = { '32,8': 'road' };
    actual.garden.locks = ['31,7'];
    const actualPreview = previewShare(actual, code('PF1', '赤橙向日葵 花株 2'));
    expect(actualPreview.fromCode).toBe(false);
    expect(actualPreview.planted).toEqual([]);
    const nextActual = applyShare(actual, code('PF1', '赤橙向日葵 花株 2'));
    expect(nextActual.garden.fields).toEqual(actual.garden.fields);
    expect(nextActual.garden.layout).toEqual(actual.garden.layout);
    expect(nextActual.garden.tiles).toEqual(actual.garden.tiles);
    expect(nextActual.garden.locks).toEqual(actual.garden.locks);
    expect(nextActual.garden.stock['炽橙向日葵']?.plant).toBe(2);

    const fieldOnly = applyShare(fresh(), code('PF1', '田 新区 1 1 17 4', '赤橙向日葵 花株 2'));
    expect(fieldOnly.garden.layout).toEqual({});
    expect(fieldOnly.garden.fields.map((field) => [field.name, field.w, field.h])).toEqual([
      ['新区', 17, 4],
    ]);
  });

  it('PF2 导入别名归一、重复拒绝，只建田与汇总库存并保留旧田坐标、日志与历史', () => {
    const pf2 = code('PF2', '区 自定义 5 7 3 4', '赤橙向日葵 花株 2');
    const preview = previewAllocation(fresh(), pf2);
    expect(preview.planned).toBe(0);
    expect(preview.items).toEqual([{ id: '炽橙向日葵', stage: 'plant', qty: 2 }]);
    expect(preview.fields.map((field) => [field.name, field.x, field.y, field.w, field.h])).toEqual([
      ['自定义', 5, 7, 3, 4],
    ]);
    const applied = applyAllocation(fresh(), pf2);
    expect(applied.garden.layout).toEqual({});
    expect(applied.plans).toEqual([]);
    expect(applied.garden.fields[0]?.x).toBe(5);
    expect(applied.garden.stock).toEqual({
      炽橙向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 },
    });

    const duplicate = code(
      'PF2',
      '区 甲 1 1 2 2',
      '赤橙向日葵 花株 1',
      '炽橙向日葵 花株 1',
    );
    expect(() => previewAllocation(fresh(), duplicate)).toThrow(/重复/);

    const legacy = fresh();
    legacy.garden.stock = {
      赤橙向日葵: { seed: 0, seedling: 0, bud: 0, plant: 5 },
    };
    const legacyPreview = previewAllocation(legacy, pf2);
    expect(legacyPreview.items).toEqual([{ id: '炽橙向日葵', stage: 'plant', qty: 2 }]);
    expect(legacyPreview.changes).toBe(1);
    const overwritten = applyAllocation(legacy, pf2);
    expect(overwritten.garden.stock).toEqual({
      炽橙向日葵: { seed: 0, seedling: 0, bud: 0, plant: 2 },
    });

    const keep = fresh();
    keep.garden.fields = [
      { id: 'far', name: '远处空田', x: 50, y: 50, w: 2, h: 2, locked: false },
    ];
    keep.log = copy(LEGACY_LOG);
    keep.history = [
      { date: '2026-12-16', garden: copy(fresh().garden), groups: [], moves: 0 },
    ];
    const nextKeep = applyAllocation(keep, pf2);
    expect(nextKeep.garden.fields.find((field) => field.id === 'far')).toMatchObject({
      x: 50,
      y: 50,
      w: 2,
      h: 2,
    });
    expect(nextKeep.garden.fields.find((field) => field.name === '自定义')).toMatchObject({
      x: 5,
      y: 7,
      w: 3,
      h: 4,
    });
    expect(nextKeep.garden.layout).toEqual({});
    expect(nextKeep.plans).toEqual([]);
    expect(nextKeep.history).toEqual(keep.history);
    expect(nextKeep.log.slice(0, LEGACY_LOG.length)).toEqual(LEGACY_LOG);
    expect(nextKeep.log).toHaveLength(LEGACY_LOG.length + 1);

    const actual = fresh();
    actual.garden.fields = [
      { id: 'real', name: '真实花田', x: 1, y: 1, w: 2, h: 2, locked: false },
    ];
    actual.garden.layout = { '1,1': { id: '赤橙向日葵', stage: 'plant' } };
    const beforeActual = JSON.stringify(actual);
    expect(() =>
      applyAllocation(actual, code('PF2', '区 甲 1 1 2 2', '炽橙向日葵 花株 1')),
    ).toThrow(/布局/);
    expect(JSON.stringify(actual)).toBe(beforeActual);
  });
});

describe('旧 48 条配方数据库无损补全', () => {
  const SOURCE_URLS = [
    'https://wiki.biligame.com/xbgd/杂交',
    'https://wiki.biligame.com/xbgd/杂交图谱',
    'https://xbgd.pid.im/gardening/cultivation/',
  ];

  it('只补缺失的内置配方并同步旧内置来源，保留用户禁用、自定义、其他来源、日志与快照', () => {
    const newKey = recipeIdentity('绯粉风铃草', '淡蓝风铃草', '星漫风铃草');
    const disabledKey = recipeIdentity('红向日葵', '黄向日葵', '炽橙向日葵');
    const otherSourceKey = recipeIdentity('白百合', '黄百合', '灿黄百合');

    const old = copy(fresh());
    old.garden.recipes = old.garden.recipes
      .filter((recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) !== newKey)
      .map((recipe): Recipe => {
        const key = recipeIdentity(recipe.a, recipe.b, recipe.child);
        if (key === disabledKey) {
          return { ...recipe, enabled: false, source: LEGACY_RECIPE_SOURCE };
        }
        if (key === otherSourceKey) {
          return { ...recipe, source: '本地其他来源' };
        }
        return { ...recipe, source: LEGACY_RECIPE_SOURCE };
      });
    old.garden.recipes.push({
      a: '红向日葵',
      b: '红向日葵',
      child: '黄向日葵',
      enabled: false,
      status: 'custom',
      source: '用户自记',
      probability: null,
      note: '用户自定义',
    });
    expect(old.garden.recipes).toHaveLength(49);
    expect(old.garden.recipes.filter((recipe) => recipe.source === LEGACY_RECIPE_SOURCE)).toHaveLength(47);
    old.log = copy(LEGACY_LOG);
    old.history = [
      { date: '2026-12-16', garden: copy(old.garden), groups: [], moves: 0 },
    ];

    const parsed = parseSave(JSON.stringify(old));
    expect(parsed.garden.recipes).toHaveLength(50);
    const added = parsed.garden.recipes.filter(
      (recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) === newKey,
    );
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      a: '绯粉风铃草',
      b: '淡蓝风铃草',
      child: '星漫风铃草',
      enabled: true,
      status: 'community',
      probability: null,
    });
    for (const url of SOURCE_URLS) expect(added[0]?.source).toContain(url);
    expect(added[0]?.source).toContain('CC BY-SA 4.0');

    const disabled = parsed.garden.recipes.filter(
      (recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) === disabledKey,
    );
    expect(disabled).toHaveLength(1);
    expect(disabled[0]?.enabled).toBe(false);
    for (const url of SOURCE_URLS) expect(disabled[0]?.source).toContain(url);

    const otherSource = parsed.garden.recipes.find(
      (recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) === otherSourceKey,
    );
    expect(otherSource?.source).toBe('本地其他来源');
    expect(otherSource?.enabled).toBe(true);

    const custom = parsed.garden.recipes.filter((recipe) => recipe.note === '用户自定义');
    expect(custom).toHaveLength(1);
    expect(custom[0]).toMatchObject({
      a: '红向日葵',
      b: '红向日葵',
      child: '黄向日葵',
      enabled: false,
      status: 'custom',
      source: '用户自记',
      probability: null,
    });

    expect(parsed.log).toEqual(LEGACY_LOG);
    expect(parsed.history[0]?.garden.recipes).toHaveLength(50);
    expect(
      parsed.history[0]?.garden.recipes.some(
        (recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) === newKey,
      ),
    ).toBe(true);

    const again = parseSave(JSON.stringify(parsed));
    expect(again.garden.recipes).toEqual(parsed.garden.recipes);
    expect(
      again.garden.recipes.filter(
        (recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) === newKey,
      ),
    ).toHaveLength(1);
    expect(again.log).toEqual(LEGACY_LOG);
  });

  it('小型自定义配方集不被强塞 49 条内置配方，冲突旧配方单独标记并暂停自动参与', () => {
    const custom = copy(fresh());
    custom.garden.recipes = [
      {
        a: '红向日葵',
        b: '红向日葵',
        child: '黄向日葵',
        enabled: true,
        status: 'custom',
        source: '自定义来源甲',
        probability: null,
        note: '保留我自己的配方',
      },
      {
        a: '红向日葵',
        b: '黄向日葵',
        child: '淡粉向日葵',
        enabled: true,
        status: 'custom',
        source: '自定义来源乙',
        probability: null,
        note: '旧冲突配方',
      },
    ];

    const parsed = parseSave(JSON.stringify(custom));
    expect(parsed.garden.recipes).toHaveLength(2);
    expect(parsed.garden.recipes.some((recipe) => recipe.status === 'community')).toBe(false);

    const normal = parsed.garden.recipes.find(
      (recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) ===
        recipeIdentity('红向日葵', '红向日葵', '黄向日葵'),
    );
    expect(normal).toMatchObject({
      a: '红向日葵',
      b: '红向日葵',
      child: '黄向日葵',
      enabled: true,
      status: 'custom',
      source: '自定义来源甲',
      probability: null,
      note: '保留我自己的配方',
    });
    expect(normal?.conflict).toBeUndefined();

    const conflict = parsed.garden.recipes.find(
      (recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child) ===
        recipeIdentity('红向日葵', '黄向日葵', '淡粉向日葵'),
    );
    expect(conflict).toMatchObject({
      a: '红向日葵',
      b: '黄向日葵',
      child: '淡粉向日葵',
      enabled: false,
      status: 'custom',
      source: '自定义来源乙',
      probability: null,
    });
    expect(conflict?.conflict).toContain('冲突');
    expect(conflict?.conflict).toContain('炽橙向日葵');
    expect(conflict?.note).toContain('旧冲突配方');
    expect(conflict?.note).toContain('冲突');
    expect(conflict?.note).toContain('暂停');

    const again = parseSave(JSON.stringify(parsed));
    expect(again).toEqual(parsed);
    const conflicts = again.garden.recipes.filter(
      (recipe) => recipe.child === '淡粉向日葵',
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.note).toBe(conflict?.note);
  });
});

describe('12 个今日新增花苞确认、去重与图鉴', () => {
  const DAILY: Item[] = [
    { id: '紫霞百合', stage: 'bud', qty: 2 },
    { id: '青夏雏菊', stage: 'bud', qty: 2 },
    { id: '淡粉向日葵', stage: 'bud', qty: 2 },
    { id: '奶黄向日葵', stage: 'bud', qty: 1 },
    { id: '奶桃冰凌花', stage: 'bud', qty: 1 },
    { id: '奶桃帝王花', stage: 'bud', qty: 1 },
    { id: '紫霞月季', stage: 'bud', qty: 2 },
    { id: '灿黄百合', stage: 'bud', qty: 1 },
  ];

  it('一次记录 12 个花苞并解锁图鉴，重复事件不重复累加也不改旧日志', () => {
    expect(DAILY.reduce((sum, item) => sum + item.qty, 0)).toBe(12);

    const base = fresh();
    base.log = copy(LEGACY_LOG);
    const once = record(base, DAILY, 'daily-2026-12-17-buds', '今日新增花苞');
    expect(once.log).toHaveLength(LEGACY_LOG.length + 1);
    expect(once.log.slice(0, LEGACY_LOG.length)).toEqual(LEGACY_LOG);
    expect(once.log[once.log.length - 1]).toMatchObject({
      id: 'daily-2026-12-17-buds',
      delta: 12,
    });
    for (const item of DAILY) {
      expect(once.garden.stock[item.id]?.[item.stage]).toBe(item.qty);
      expect(once.garden.album).toContain(item.id);
    }
    expect(base.garden.stock).toEqual({});
    expect(base.garden.album).toEqual([]);

    const frozen = copy(once);
    const duplicated = record(
      once,
      DAILY.map((item) => ({ ...item, qty: item.qty + 5 })),
      'daily-2026-12-17-buds',
      '重复今日新增',
    );
    expect(once).toEqual(frozen);
    expect(duplicated.garden.stock).toEqual(once.garden.stock);
    expect(duplicated.garden.album).toEqual(once.garden.album);
    expect(duplicated.log).toEqual(once.log);
    const total = Object.values(duplicated.garden.stock).reduce(
      (sum, row) => sum + row.bud,
      0,
    );
    expect(total).toBe(12);
  });
});

describe('旧历史日志保持原样', () => {
  it('parseSave 不改写旧 PF2 与确认日志的 id、文本和差值', () => {
    const raw = fresh();
    raw.log = copy(LEGACY_LOG);
    const parsed = parseSave(JSON.stringify(raw));
    expect(parsed.log).toEqual(LEGACY_LOG);
    expect(parsed.log[0]?.delta).toBe(597);
    expect(parsed.log[1]?.delta).toBe(-596);
  });
});

describe('PF1 基线 597 与今日新增 12 回归', () => {
  it('PF1 597 仅入背包不种田且不记日增，12 个花苞同一 eventId 记录两次仍为 609 且日增仅 12', () => {
    const baseline = applyShare(
      fresh(),
      code('PF1', '青百合 花株 596', '黄百合 花苗 1'),
    );
    const totalOf = (save: typeof baseline): number =>
      Object.values(save.garden.stock).reduce(
        (sum, row) => sum + row.seed + row.seedling + row.bud + row.plant,
        0,
      );

    expect(totalOf(baseline)).toBe(597);
    expect(baseline.garden.fields).toEqual([]);
    expect(baseline.garden.layout).toEqual({});
    expect(baseline.plans).toEqual([]);
    expect(baseline.log).toHaveLength(1);
    expect(baseline.log[0]).toMatchObject({ text: '分享码导入', delta: 597 });
    expect(baseline.log.filter((entry) => entry.text === '今日新增花苞')).toEqual([]);

    const daily: Item[] = [
      { id: '紫霞百合', stage: 'bud', qty: 2 },
      { id: '青夏雏菊', stage: 'bud', qty: 2 },
      { id: '淡粉向日葵', stage: 'bud', qty: 2 },
      { id: '奶黄向日葵', stage: 'bud', qty: 1 },
      { id: '奶桃冰凌花', stage: 'bud', qty: 1 },
      { id: '奶桃帝王花', stage: 'bud', qty: 1 },
      { id: '紫霞月季', stage: 'bud', qty: 2 },
      { id: '灿黄百合', stage: 'bud', qty: 1 },
    ];

    const once = record(baseline, daily, 'daily-baseline-12', '今日新增花苞');
    const twice = record(once, daily, 'daily-baseline-12', '今日新增花苞');

    expect(totalOf(once)).toBe(609);
    expect(totalOf(twice)).toBe(609);
    expect(twice.garden.layout).toEqual({});
    expect(twice.garden.fields).toEqual([]);
    expect(twice.garden.stock).toEqual(once.garden.stock);
    expect(twice.log).toEqual(once.log);

    const dailyEvents = twice.log.filter((entry) => entry.text === '今日新增花苞');
    expect(dailyEvents).toHaveLength(1);
    expect(dailyEvents[0]?.delta).toBe(12);
    expect(dailyEvents.reduce((sum, entry) => sum + entry.delta, 0)).toBe(12);
  });
});
