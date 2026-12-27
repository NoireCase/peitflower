import { describe, expect, it, vi } from 'vitest';
import { fresh, today } from '../src/data';
import { applyPlan } from '../src/engine';
import { bloomFieldBuds } from '../src/HarvestBar';
import { compilePaintedGridToFields, makePresetGardenFields, mergeWizardStock } from '../src/OnboardingWizard';
import { planGarden } from '../src/placement';
import { backupInitial, changed, gardenKey, load, parseSave, restore, save } from '../src/store';

describe('重新开园', () => {
  it('更换为空田前备份原布局、地形、锁、历史、日志和待确认方案', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 12));
    try {
      const original = fresh();
      original.ready = true;
      original.garden.fields = makePresetGardenFields('3x3').fields;
      original.garden.fields[0].locked = true;
      original.garden.locks = ['1,1'];
      original.garden.tiles = { '3,3': 'road' };
      original.garden.layout = { '1,1': { id: '白百合', stage: 'plant' } };
      original.garden.stock = { 白百合: { plant: 2, bud: 0, seed: 0, seedling: 0 } };
      original.log.push({ id: 'check', date: '2026-12-19', text: '盘点', delta: 2 });
      original.plans = [{ name: '保留', layout: original.garden.layout, groups: [], steps: [], warnings: [] }];
      original.planKey = gardenKey(original.garden);
      original.checked = [0];
      const source = backupInitial(original);
      const before = JSON.stringify(source);
      const next = backupInitial(changed(source, fresh().garden), source);
      expect(next.history).toHaveLength(2);
      expect(next.history[1].garden).toEqual(original.garden);
      expect(restore(next, 1).garden).toEqual(original.garden);
      expect(JSON.stringify(source)).toBe(before);
      await save(next, source);
      await save(next);
      expect(await load('before-wizard')).toEqual(parseSave(before));
      expect((await load()).garden.layout).toEqual({});
      await expect(save(source, { ...next, selected: 4 })).rejects.toThrow();
      expect(await load('before-wizard')).toEqual(parseSave(before));
      expect((await load()).garden.layout).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it('草稿保留田间数、手填花色和其他阶段，重复切换不累加', () => {
    const row = { plant: 3, bud: 0, seed: 1, seedling: 2 };
    const draft = { 白百合: { ...row, plant: 5, bud: 6 }, 黄百合: row };
    const incoming = { 白百合: { ...row, plant: 1 } };
    const merged = mergeWizardStock(draft, { 白百合: row }, incoming);
    expect(merged).toEqual({ 白百合: { ...row, plant: 3, bud: 6 }, 黄百合: row });
    expect(mergeWizardStock(merged, incoming, incoming)).toEqual(merged);
    expect(draft.白百合.plant).toBe(5);
  });
});

describe('3 步开园向导纯函数与一键开花', () => {
  it('makePresetGardenFields 正确生成标准 11 块花田与主道，以及 3x3/4x4/5x5 方田', () => {
    const std = makePresetGardenFields('typical11', { boundary: 'open_grass' });
    expect(std.fields.length).toBe(11);
    const left = std.fields.filter((f) => f.x === 1 && f.w === 17 && f.h === 4);
    const right = std.fields.filter((f) => f.x === 21 && f.w === 23);
    expect(left.length).toBe(8);
    expect(right.length).toBe(3);
    expect(right.map((f) => f.h)).toEqual([11, 19, 5]);
    expect(left.every((f) => f.policy?.mix === false && f.boundary === 'open_grass')).toBe(true);
    expect(right.every((f) => f.policy?.mix === true && f.boundary === 'open_grass')).toBe(true);
    expect(std.tiles['18,1']).toBe('road');
    expect(std.tiles['19,1']).toBe('road');
    expect(std.tiles['20,1']).toBe('road');

    const f3 = makePresetGardenFields('3x3');
    expect(f3.fields).toEqual([
      expect.objectContaining({ x: 1, y: 1, w: 3, h: 3, boundary: 'closed' }),
    ]);
    const f4 = makePresetGardenFields('4x4');
    expect(f4.fields[0]).toMatchObject({ w: 4, h: 4 });
    const f5 = makePresetGardenFields('5x5');
    expect(f5.fields[0]).toMatchObject({ w: 5, h: 5 });
  });

  it('makePresetGardenFields 支持超大 24 块大田（左 8 条 17×4，右 16 条 20×2）并可保存', () => {
    const big = makePresetGardenFields('big24', { boundary: 'open_grass' });
    expect(big.fields).toHaveLength(24);
    const left = big.fields.filter((f) => f.x === 1);
    const right = big.fields.filter((f) => f.x === 21);
    expect(left).toHaveLength(8);
    expect(right).toHaveLength(16);
    expect(left.every((f) => f.w === 17 && f.h === 4 && f.boundary === 'open_grass')).toBe(true);
    expect(right.every((f) => f.w === 20 && f.h === 2 && f.boundary === 'open_grass')).toBe(true);
    expect(Math.max(...left.map((f) => f.y + f.h - 1))).toBe(39);
    expect(Math.max(...right.map((f) => f.y + f.h - 1))).toBe(47);
    expect(Math.max(...big.fields.map((f) => f.x + f.w - 1))).toBe(40);
    expect(big.fields.reduce((sum, f) => sum + f.w * f.h, 0)).toBe(1184);
    // 不重叠
    for (let i = 0; i < big.fields.length; i += 1) {
      for (let j = i + 1; j < big.fields.length; j += 1) {
        const a = big.fields[i]!;
        const b = big.fields[j]!;
        const overlap =
          a.x <= b.x + b.w - 1 && a.x + a.w - 1 >= b.x &&
          a.y <= b.y + b.h - 1 && a.y + a.h - 1 >= b.y;
        expect(overlap).toBe(false);
      }
    }
    const s = fresh();
    s.garden.fields = big.fields;
    s.garden.tiles = big.tiles;
    const parsed = parseSave(JSON.stringify(s));
    expect(parsed.garden.fields).toHaveLength(24);

    // 48×50 手绘画布足以容纳同一布局，并应被编译为 24 块独立矩形。
    const painted = new Set<string>();
    for (let y = 1; y <= 47; y += 1) {
      for (let x = 1; x <= 40; x += 1) painted.add(`${x},${y}`);
    }
    // 用块间空格切开 24 块田地
    for (let y = 1; y <= 47; y += 1) {
      for (let x = 18; x <= 20; x += 1) painted.delete(`${x},${y}`);
    }
    for (let i = 0; i < 8; i += 1) {
      const gapY = 5 + i * 5;
      for (let x = 1; x <= 17; x += 1) painted.delete(`${x},${gapY}`);
    }
    for (let y = 40; y <= 47; y += 1) {
      for (let x = 1; x <= 17; x += 1) painted.delete(`${x},${y}`);
    }
    for (let i = 0; i < 16; i += 1) {
      const gapY = 3 + i * 3;
      for (let x = 21; x <= 40; x += 1) painted.delete(`${x},${gapY}`);
    }
    const compiled = compilePaintedGridToFields(painted, 'closed');
    expect(compiled.fields).toHaveLength(24);
    expect(compiled.fields.reduce((sum, f) => sum + f.w * f.h, 0)).toBe(1184);
  });

  it('compilePaintedGridToFields 将 L 形与多岛合并为严格不重叠矩形并挖空 off，且可通过 parseSave/planGarden/applyPlan', () => {
    // 1) L 形 + 右下独立 2x2 小岛
    const painted = new Set<string>([
      '2,2', '2,3', '2,4', '2,5',
      '3,5', '4,5', '5,5',
      '8,2', '9,2', '8,3', '9,3',
    ]);
    const compiled = compilePaintedGridToFields(painted, 'open_grass');
    expect(compiled.fields.length).toBe(2);
    // L 形外接矩形 4x4 (2..5, 2..5) 中未涂抹格必须标记 off
    expect(compiled.tiles['3,2']).toBe('off');
    expect(compiled.tiles['4,3']).toBe('off');
    expect(compiled.tiles['5,4']).toBe('off');
    expect(compiled.tiles['2,2']).toBeUndefined();
    expect(compiled.tiles['5,5']).toBeUndefined();

    // 2) 外接矩形会重叠的两块斜角/C 形区域必须自动合并，不能产生重叠 Field
    const overlappingPainted = new Set<string>([
      '1,1', '2,1', '3,1', '1,2', '1,3', // 包围 (2,2)..(3,3)
      '3,3', '4,3', '3,4', // 外接矩形与上面重叠
    ]);
    const merged = compilePaintedGridToFields(overlappingPainted, 'closed');
    expect(merged.fields.length).toBe(1);
    expect(merged.fields[0]).toMatchObject({ x: 1, y: 1, w: 4, h: 4 });
    expect(merged.tiles['4,1']).toBe('off');
    expect(merged.tiles['1,4']).toBe('off');
    expect(merged.tiles['3,3']).toBeUndefined();

    // 3) 端到端通过 parseSave -> planGarden -> applyPlan
    const s = fresh();
    s.ready = true;
    s.garden.fields = compiled.fields;
    s.garden.tiles = compiled.tiles;
    s.garden.formation = 'optimal';
    s.garden.stock = {
      红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 4 },
      黄向日葵: { seed: 0, seedling: 0, bud: 0, plant: 4 },
    };
    const parsed = parseSave(JSON.stringify(s));
    expect(parsed.garden.fields.length).toBe(2);
    const plans = planGarden(parsed.garden, 'initial');
    expect(plans.length).toBeGreaterThanOrEqual(1);
    const plan = plans[0]!;
    expect(() => applyPlan(parsed.garden, plan)).not.toThrow();
    // 挖空 off 格严禁被种植
    for (const [k, tile] of Object.entries(compiled.tiles)) {
      if (tile === 'off') expect(plan.layout[k]).toBeUndefined();
    }
  });

  it('bloomFieldBuds 只将指定/全部在田花苞转为成熟花株，点亮图鉴，不污染日志且不改 ready', () => {
    const s = fresh();
    s.ready = true;
    s.garden.fields = [{ id: 'f1', name: '测试田', x: 1, y: 1, w: 4, h: 4, locked: false }];
    s.garden.layout = {
      '1,1': { id: '红向日葵', stage: 'bud' },
      '2,1': { id: '炽橙向日葵', stage: 'bud' },
      '3,1': { id: '黄向日葵', stage: 'plant' },
    };
    s.garden.album = ['红向日葵', '黄向日葵'];
    s.plans = [];
    s.planKey = gardenKey(s.garden);
    const logLenBefore = s.log.length;

    // 部分开花
    const part = bloomFieldBuds(s, ['1,1']);
    expect(part.count).toBe(1);
    expect(part.next.garden.layout['1,1']).toEqual({ id: '红向日葵', stage: 'plant' });
    expect(part.next.garden.layout['2,1']).toEqual({ id: '炽橙向日葵', stage: 'bud' });
    expect(part.next.garden.album).not.toContain('炽橙向日葵');
    expect(part.next.log.length).toBe(logLenBefore);
    expect(part.next.ready).toBe(true);
    expect(part.next.planKey).toBeUndefined();
    // 原对象不被修改
    expect(s.garden.layout['1,1']?.stage).toBe('bud');

    // 全部开花
    const all = bloomFieldBuds(part.next);
    expect(all.count).toBe(1);
    expect(all.next.garden.layout['2,1']).toEqual({ id: '炽橙向日葵', stage: 'plant' });
    expect(all.next.garden.album).toContain('炽橙向日葵');
    expect(all.next.log.length).toBe(logLenBefore);
    expect(all.next.ready).toBe(true);
    expect(all.next.log.filter((e) => e.date === today()).length).toBe(0);

    // 没有花苞时直接返回原对象、count=0
    const none = bloomFieldBuds(all.next);
    expect(none.count).toBe(0);
    expect(none.next).toBe(all.next);
  });
});
