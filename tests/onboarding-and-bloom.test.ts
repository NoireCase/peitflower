import { describe, expect, it } from 'vitest';
import { fresh, today } from '../src/data';
import { applyPlan } from '../src/engine';
import { bloomFieldBuds } from '../src/HarvestBar';
import { compilePaintedGridToFields, makePresetGardenFields } from '../src/OnboardingWizard';
import { planGarden } from '../src/placement';
import { gardenKey, parseSave } from '../src/store';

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
