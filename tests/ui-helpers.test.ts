import { describe, expect, it } from 'vitest';
import { fresh } from '../src/data';
import { summarizeAdjustments } from '../src/adjustments';
import { analyzeFieldHeatmap } from '../src/FieldInspector';
import { FORMATION_CARDS } from '../src/FormationPicker';
import { predictSpawnSlots } from '../src/spawnPredict';
import {
  TOUR_REPLAY_KEY,
  TOUR_STORAGE_KEY,
  clearTourReplay,
  isTourDone,
  isTourReplayRequested,
  markTourDone,
  resetTour,
} from '../src/tour';
import {
  DEFAULT_VIEW_PREFS,
  VIEW_PREFS_STORAGE_KEY,
  loadViewPrefs,
  parseViewPrefs,
  patchViewPrefs,
  saveViewPrefs,
} from '../src/viewPrefs';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('predictSpawnSlots 出苗位预测', () => {
  it('正交空位优先并去重，标注未解锁/金花与贡献亲本', () => {
    const g = fresh().garden;
    g.fields = [{ id: 'f1', name: '测试田', x: 1, y: 1, w: 3, h: 3, locked: false }];
    const layout = {
      '1,1': { id: '红向日葵', stage: 'plant' as const },
      '2,1': { id: '黄向日葵', stage: 'plant' as const },
    };
    const map = predictSpawnSlots(g, layout, new Set(['红向日葵', '黄向日葵']));
    expect(map.has('1,2')).toBe(true);
    expect(map.has('2,2')).toBe(true);
    expect(map.has('3,1')).toBe(true);
    const slot = map.get('1,2')!;
    expect(slot.predictions.some((p) => p.child === '炽橙向日葵' && !p.pending)).toBe(true);
    expect(slot.hasRareOrNew).toBe(true);
    expect(slot.parentKeys).toContain('1,1');
    expect(slot.parentKeys).toContain('2,1');
    const mapUnlocked = predictSpawnSlots(g, layout, new Set(['红向日葵', '黄向日葵', '炽橙向日葵']));
    expect(mapUnlocked.get('1,2')?.hasRareOrNew).toBe(false);
  });

  it('花苞组合标记 pending，且正交无空位时回退对角空位', () => {
    const g = fresh().garden;
    g.fields = [{ id: 'f1', name: '测试田', x: 1, y: 1, w: 2, h: 2, locked: false }];
    g.tiles = { '1,2': 'block' };
    const layout = {
      '1,1': { id: '红向日葵', stage: 'bud' as const },
      '2,1': { id: '黄向日葵', stage: 'plant' as const },
    };
    const map = predictSpawnSlots(g, layout);
    expect(map.has('1,2')).toBe(false);
    const diag = map.get('2,2')!;
    expect(diag.predictions.some((p) => p.child === '炽橙向日葵' && p.pending)).toBe(true);
  });

  it('不同田块相邻不产生跨田出苗预测', () => {
    const g = fresh().garden;
    g.fields = [
      { id: 'f1', name: '左田', x: 1, y: 1, w: 1, h: 2, locked: false },
      { id: 'f2', name: '右田', x: 2, y: 1, w: 1, h: 2, locked: false },
    ];
    const layout = {
      '1,1': { id: '红向日葵', stage: 'plant' as const },
      '2,1': { id: '黄向日葵', stage: 'plant' as const },
    };
    const map = predictSpawnSlots(g, layout);
    expect(map.size).toBe(0);
  });
});

describe('analyzeFieldHeatmap 分区角色与隔离带统计', () => {
  it('区分杂交花、普通染色采集花、育苗花苞与两列隔离带', () => {
    const g = fresh().garden;
    const field = { id: 'f1', name: '混种田', x: 1, y: 1, w: 6, h: 2, locked: false };
    g.fields = [field];
    const layout = {
      // 第 1-2 列：红×黄向日葵杂交
      '1,1': { id: '红向日葵', stage: 'plant' as const },
      '2,1': { id: '黄向日葵', stage: 'plant' as const },
      // 第 3-4 列：两列完整空地隔离带
      // 第 5-6 列：白百合（普通染色采集花）+ 白雏菊花苞（育苗）
      '5,1': { id: '白百合', stage: 'plant' as const },
      '6,2': { id: '白雏菊', stage: 'bud' as const },
    };
    const report = analyzeFieldHeatmap(g, field, layout);
    expect(report.isolationCols).toBe(2);
    expect(report.dyeSummary).toEqual([{ id: '白百合', count: 1 }]);
    expect(report.nurseryCount).toBe(1);
    const dyeCell = report.cells.find((c) => c.key === '5,1');
    const nurseryCell = report.cells.find((c) => c.key === '6,2');
    expect(dyeCell?.cellRole).toBe('dye');
    expect(nurseryCell?.cellRole).toBe('nursery');
    expect(report.cells.find((c) => c.key === '1,1')?.cellRole).toBe('breed');
  });
});

describe('首次引导状态 persistence (tour.ts)', () => {
  it('默认未完成，支持重看标记、完成与清除，并容错损坏存储', () => {
    const store = memoryStorage();
    expect(isTourDone(store)).toBe(false);
    expect(isTourReplayRequested(store)).toBe(false);
    markTourDone(store);
    expect(store.map.get(TOUR_STORAGE_KEY)).toBe('1');
    expect(isTourDone(store)).toBe(true);
    resetTour(store);
    expect(isTourDone(store)).toBe(false);
    expect(store.map.get(TOUR_REPLAY_KEY)).toBe('1');
    expect(isTourReplayRequested(store)).toBe(true);
    clearTourReplay(store);
    expect(isTourReplayRequested(store)).toBe(false);

    const broken = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    expect(isTourDone(broken)).toBe(false);
    expect(isTourReplayRequested(broken)).toBe(false);
    expect(() => markTourDone(broken)).not.toThrow();
    expect(() => resetTour(broken)).not.toThrow();
    expect(() => clearTourReplay(broken)).not.toThrow();
  });
});

describe('阵型卡片元数据', () => {
  it('包含 5 种阵型，且均使用精简语义标签而非占位文案', () => {
    expect(FORMATION_CARDS).toHaveLength(5);
    for (const card of FORMATION_CARDS) {
      expect(card.tagline.length).toBeLessThanOrEqual(12);
      expect(card.tags.length).toBeGreaterThanOrEqual(2);
      expect(card.tags.every((t) => t.tone === 'pro' || t.tone === 'con')).toBe(true);
      expect(card.tagline).not.toContain('占位');
      expect(card.tags.every((t) => !t.label.includes('占位'))).toBe(true);
    }
  });
});

describe('视图偏好持久化 (viewPrefs.ts)', () => {
  it('默认值、读写往返、局部 patch 以及损坏/异常容错', () => {
    const store = memoryStorage();
    expect(loadViewPrefs(store)).toEqual(DEFAULT_VIEW_PREFS);

    saveViewPrefs(store, {
      focusedFieldId: 'field-2',
      view: 'plan',
      inspectorMode: 'heat',
      sideTab: 'targets',
      expandedSpecies: ['向日葵', '冰凌花', '向日葵', ''],
    });
    expect(store.map.has(VIEW_PREFS_STORAGE_KEY)).toBe(true);
    expect(loadViewPrefs(store)).toEqual({
      focusedFieldId: 'field-2',
      view: 'plan',
      inspectorMode: 'heat',
      sideTab: 'targets',
      expandedSpecies: ['向日葵', '冰凌花'],
    });

    const patched = patchViewPrefs(store, { focusedFieldId: 'field-9', inspectorMode: 'text' });
    expect(patched).toEqual({
      focusedFieldId: 'field-9',
      view: 'plan',
      inspectorMode: 'text',
      sideTab: 'targets',
      expandedSpecies: ['向日葵', '冰凌花'],
    });

    expect(parseViewPrefs('{broken json')).toEqual(DEFAULT_VIEW_PREFS);
    expect(parseViewPrefs(JSON.stringify({
      focusedFieldId: '   ',
      view: 'invalid',
      inspectorMode: 123,
      sideTab: 'nope',
      expandedSpecies: ['雏菊', 42, null, '  '],
    }))).toEqual({
      focusedFieldId: null,
      view: 'actual',
      inspectorMode: 'flowers',
      sideTab: 'overview',
      expandedSpecies: ['雏菊'],
    });

    const broken = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    };
    expect(loadViewPrefs(broken)).toEqual(DEFAULT_VIEW_PREFS);
    expect(() => saveViewPrefs(broken, DEFAULT_VIEW_PREFS)).not.toThrow();
    expect(patchViewPrefs(broken, { view: 'diff' }).view).toBe('diff');
  });
});

describe('summarizeAdjustments 田名去重', () => {
  it('非典型田 fieldCode 与 field.name 相同时不重复显示两次', () => {
    const g = fresh().garden;
    g.fields = [{ id: 'custom-3', name: '手绘花田·3', x: 1, y: 1, w: 6, h: 4, locked: false }];
    const rows = summarizeAdjustments(g, {
      name: '微调',
      phase: 'daily',
      layout: { '2,1': { id: '红帝王花', stage: 'plant' } },
      groups: [],
      warnings: [],
      steps: [{ kind: 'move', from: '1,1', to: '2,1', plant: { id: '红帝王花', stage: 'plant' }, reason: '调整' }],
    });
    expect(rows[0]?.fieldLabel).toBe('手绘花田·3');
  });
});
