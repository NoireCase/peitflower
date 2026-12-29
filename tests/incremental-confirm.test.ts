import { describe, expect, it } from 'vitest';
import { empty, fresh } from '../src/data';
import { applyPlan } from '../src/engine';
import type { Garden, Plan, Save } from '../src/model';
import { planGarden } from '../src/placement';
import {
  confirmPlan,
  confirmPlanField,
  confirmPlanStep,
  gardenKey,
} from '../src/store';

function totalInventory(g: Garden): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, row] of Object.entries(g.stock)) {
    for (const [st, qty] of Object.entries(row)) {
      if (qty > 0) out[`${id}|${st}`] = (out[`${id}|${st}`] ?? 0) + qty;
    }
  }
  for (const pl of Object.values(g.layout)) {
    out[`${pl.id}|${pl.stage}`] = (out[`${pl.id}|${pl.stage}`] ?? 0) + 1;
  }
  return out;
}

describe('confirmPlanStep 逐条确认微调', () => {
  it('按步执行 add / move / remove，库存严格守恒，最后一步自动收尾且保留备份', () => {
    const s: Save = fresh();
    s.ready = true;
    s.garden.fields = [{ id: 'f1', name: '试验田', x: 1, y: 1, w: 5, h: 2, locked: false }];
    s.garden.layout = {
      '1,1': { id: '红向日葵', stage: 'plant' },
      '5,1': { id: '白百合', stage: 'plant' },
    };
    s.garden.stock['黄向日葵'] = { ...empty(), plant: 1 };

    const targetLayout = {
      '2,1': { id: '红向日葵', stage: 'plant' as const },
      '1,1': { id: '黄向日葵', stage: 'plant' as const },
    };
    const plan: Plan = {
      name: '微调测试',
      phase: 'daily',
      layout: targetLayout,
      groups: [],
      warnings: [],
      steps: [
        { kind: 'move', from: '1,1', to: '2,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '让位' },
        { kind: 'add', to: '1,1', plant: { id: '黄向日葵', stage: 'plant' }, reason: '补种' },
        { kind: 'remove', from: '5,1', plant: { id: '白百合', stage: 'plant' }, reason: '收回' },
      ],
    };
    s.plans = [plan];
    s.planKey = gardenKey(s.garden);

    const beforeTotal = totalInventory(s.garden);
    const beforeHistory = s.history.length;

    // 冲突检测：直接先确认第 2 步（种入 1,1，此时 1,1 仍有红向日葵）必须抛中文错误
    expect(() => confirmPlanStep(s, 1)).toThrow(/红向日葵/);

    // 第 1 次确认带 backup: true
    const s1 = confirmPlanStep(s, 0, { backup: true });
    expect(s1.ready).toBe(true);
    expect(s1.history.length).toBeGreaterThan(beforeHistory);
    expect(s1.history.some((h) => h.date.includes('恢复前备份'))).toBe(true);
    expect(s1.garden.layout['2,1']).toEqual({ id: '红向日葵', stage: 'plant' });
    expect(s1.garden.layout['1,1']).toBeUndefined();
    expect(s1.plans[0]?.steps).toHaveLength(2);
    expect(s1.planKey).toBe(gardenKey(s1.garden));
    expect(totalInventory(s1.garden)).toEqual(beforeTotal);

    // 剩余方案仍可经 confirmPlan 一次性完成
    const whole = confirmPlan(s1);
    expect(whole.garden.layout).toEqual(targetLayout);
    expect(whole.plans).toEqual([]);
    expect(totalInventory(whole.garden)).toEqual(beforeTotal);

    // 也可以继续逐条确认至清空
    const s2 = confirmPlanStep(s1, 0);
    expect(s2.garden.layout['1,1']).toEqual({ id: '黄向日葵', stage: 'plant' });
    expect(s2.garden.stock['黄向日葵']?.plant).toBe(0);
    expect(totalInventory(s2.garden)).toEqual(beforeTotal);

    const s3 = confirmPlanStep(s2, 0);
    expect(s3.garden.layout).toEqual(targetLayout);
    expect(s3.garden.stock['白百合']?.plant).toBe(1);
    expect(s3.plans).toEqual([]);
    expect(s3.planKey).toBeUndefined();
    expect(s3.ready).toBe(true);
    expect(totalInventory(s3.garden)).toEqual(beforeTotal);
  });
});

describe('confirmPlanField 逐田确认全园重排', () => {
  it('跨田互换（田 A 需要田 B 的花、田 B 需要田 A 的花）任意顺序确认自动调拨且库存守恒', () => {
    const s: Save = fresh();
    s.ready = true;
    s.garden.fields = [
      { id: 'f1', name: '左田', x: 1, y: 1, w: 2, h: 2, locked: false },
      { id: 'f2', name: '右田', x: 5, y: 1, w: 2, h: 2, locked: false },
    ];
    s.garden.layout = {
      '1,1': { id: '红向日葵', stage: 'plant' },
      '5,1': { id: '黄向日葵', stage: 'plant' },
    };
    const targetLayout = {
      '1,1': { id: '黄向日葵', stage: 'plant' as const },
      '5,1': { id: '红向日葵', stage: 'plant' as const },
    };
    s.plans = [{
      name: '全园互换',
      phase: 'initial',
      layout: targetLayout,
      groups: [],
      warnings: [],
      steps: [
        { kind: 'remove', from: '1,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '破环' },
        { kind: 'move', from: '5,1', to: '1,1', plant: { id: '黄向日葵', stage: 'plant' }, reason: '换位' },
        { kind: 'add', to: '5,1', plant: { id: '红向日葵', stage: 'plant' }, reason: '摆入' },
      ],
    }];
    s.planKey = gardenKey(s.garden);
    const beforeTotal = totalInventory(s.garden);

    // 先确认左田 f1：自动从右田 f2 调拨黄向日葵，红向日葵退回背包
    const step1 = confirmPlanField(s, 'f1', { backup: true });
    expect(step1.pulledFrom).toEqual([
      { fieldId: 'f2', fieldName: '右田', id: '黄向日葵', stage: 'plant', qty: 1 },
    ]);
    expect(step1.save.garden.layout['1,1']).toEqual({ id: '黄向日葵', stage: 'plant' });
    expect(step1.save.garden.stock['红向日葵']?.plant).toBe(1);
    expect(step1.save.history.some((h) => h.date.includes('恢复前备份'))).toBe(true);
    expect(totalInventory(step1.save.garden)).toEqual(beforeTotal);
    expect(step1.save.planKey).toBe(gardenKey(step1.save.garden));
    // 剩余步骤必须可经 applyPlan 直接执行
    const remCheck = applyPlan(step1.save.garden, step1.save.plans[0]!);
    expect(remCheck.layout).toEqual(targetLayout);

    // 再确认右田 f2：直接从背包种下红向日葵，自动收尾清空方案
    const step2 = confirmPlanField(step1.save, 'f2');
    expect(step2.pulledFrom).toEqual([]);
    expect(step2.save.garden.layout).toEqual(targetLayout);
    expect(step2.save.plans).toEqual([]);
    expect(step2.save.planKey).toBeUndefined();
    expect(totalInventory(step2.save.garden)).toEqual(beforeTotal);
  });

  it('刚确认完 initial 且无新增库存时，daily 微调不产生无谓搬动', () => {
    const g: Garden = {
      ...fresh().garden,
      fields: [{ id: 'f1', name: '测试田', x: 1, y: 1, w: 6, h: 4, locked: false }],
    };
    g.stock['红向日葵'] = { ...empty(), plant: 2 };
    g.stock['黄向日葵'] = { ...empty(), plant: 2 };
    g.stock['白百合'] = { ...empty(), plant: 4 };
    const initPlan = planGarden(g, 'initial')[0]!;
    const afterInit = applyPlan(g, initPlan);
    afterInit.confirmedGroups = initPlan.groups;
    const dailyPlan = planGarden(afterInit, 'daily')[0]!;
    expect(dailyPlan.steps.filter((st) => st.kind === 'move' || st.kind === 'remove')).toEqual([]);
  });
});
