import { afterEach, describe, expect, it, vi } from 'vitest';
import { empty, fresh } from '../src/data';
import { applyPlan } from '../src/engine';
import { currentGroups, inspectGarden, pendingGroups } from '../src/inspection';
import type { Garden, Group, Mode, Plan, Save } from '../src/model';
import { makePresetGardenFields } from '../src/OnboardingWizard';
import { clearPlanCache, planGarden } from '../src/placement';
import { fillProductionLayout, summarizeProduction } from '../src/production';
import {
  confirmPlan, createImportReader, executeRecommendation, gardenKey, load, parseImportedSave, save,
} from '../src/store';
import { policyFor } from '../src/tasks';
import { validateFieldPartitionedMix } from '../src/zones';
import { synthetic945Stock } from './syntheticGarden';

function garden(w = 2, h = 2): Garden {
  return { ...fresh().garden, formation: 'dense',
    fields: [{ id: 'a', name: '试验田', x: 1, y: 1, w, h, locked: false }] };
}

function plant(g: Garden, key: string, id: string, stage: 'plant' | 'bud' = 'plant') {
  g.layout[key] = { id, stage };
}

function add(g: Garden, ...ids: string[]) {
  for (const id of ids) g.stock[id] = { ...empty(), plant: 1 };
}

function totals(g: Garden) {
  const t: Record<string, number> = {};
  for (const [id, row] of Object.entries(g.stock)) {
    for (const [stage, n] of Object.entries(row)) if (n) t[id + stage] = n;
  }
  for (const { id, stage } of Object.values(g.layout)) t[id + stage] = (t[id + stage] ?? 0) + 1;
  return t;
}

function verified(g: Garden, p: Plan) {
  const after = applyPlan(g, p);
  expect(totals(after)).toEqual(totals(g));
  expect(after.layout).toEqual(p.layout);
  return after;
}

function preview(): Save {
  const g = garden();
  add(g, '红向日葵', '黄向日葵');
  g.album = ['白百合'];
  g.locks = ['2,2'];
  const s = fresh();
  s.ready = true;
  s.garden = g;
  s.history.push({ date: '2026-01-01', garden: structuredClone(g), groups: [], moves: 0 });
  s.plans = planGarden(g, 'initial');
  s.planKey = gardenKey(g);
  return s;
}

afterEach(() => vi.useRealTimers());

describe('目标、容量与整田隔离', () => {
  it.each(['target', 'multi'] as Mode[])('%s 共享白冰凌花时优先奶桃', mode => {
    const g = garden();
    g.mode = mode;
    g.target = '奶桃冰凌花';
    g.targets = [g.target];
    add(g, '白冰凌花', '红冰凌花', '橙冰凌花');
    for (const phase of ['initial', 'daily'] as const) {
      const p = planGarden(g, phase)[0]!;
      expect(p.groups.map(gr => gr.child)).toEqual([g.target]);
      verified(g, p);
    }
  });

  it.each(['balanced','gold','purple','rare','least','target','multi'] as Mode[])('%s 允许落单花留库', mode => {
    const g = garden(4, 4);
    g.formation = 'optimal';
    g.mode = mode;
    g.target = '炽橙向日葵';
    g.targets = [g.target];
    add(g, '红向日葵', '黄向日葵', '白百合');
    for (const isolate of [false, true]) {
      g.rules.isolate = isolate;
      const p = planGarden(g, 'initial')[0]!;
      expect(p.groups.map(gr => gr.child)).toContain(g.target);
      verified(g, p);
    }
  });

  it('5×2 组与等待组不能分别占用第二列隔离带，确认不可绕过', () => {
    const g = garden(5);
    plant(g,'1,1','白百合'); plant(g,'1,2','黄百合');
    plant(g,'5,1','红向日葵'); plant(g,'5,2','黄向日葵');
    const groups: Group[] = [
      { a:'1,1', b:'1,2', space:'2,1', child:'灿黄百合' },
      { a:'5,1', b:'5,2', space:'4,1', child:'炽橙向日葵' },
    ];
    for (const gr of groups) expect(validateFieldPartitionedMix(g.fields[0]!, g.layout, [gr]).ok).toBe(true);
    expect(validateFieldPartitionedMix(g.fields[0]!, g.layout, groups).ok).toBe(false);
    g.confirmedGroups = groups;
    expect(currentGroups(g)).toHaveLength(1);
    for (const p of planGarden(g,'daily')) verified(g,p);
    const start = garden(5);
    add(start, ...Object.values(g.layout).map(p => p.id));
    for (const phase of ['initial','daily'] as const) {
      const p: Plan = { phase, groups, layout: g.layout, warnings: [], name: '侵入隔离带',
        steps: Object.entries(g.layout).map(([to, pl]) => ({ kind:'add', plant:pl, to, reason:'补种' })) };
      expect(inspectGarden(start, p).issues.length).toBeGreaterThan(0);
      expect(() => applyPlan(start, p)).toThrow(/两列|隔离/);
      expect(() => confirmPlan({ ...fresh(), garden:start, plans:[p], planKey:gardenKey(start) })).toThrow(/两列|隔离/);
    }
    plant(g, '5,2', '黄向日葵', 'bud');
    expect(currentGroups(g)).toHaveLength(1);
    expect(pendingGroups(g, currentGroups(g))).toHaveLength(0);
  });

  it('已确认组不能绕过 maxTasks 和道路', () => {
    const g = garden(3);
    plant(g,'1,1','白百合'); plant(g,'2,1','黄百合');
    g.confirmedGroups = currentGroups(g);
    const space = g.confirmedGroups[0]!.space;
    g.tiles[space] = 'road';
    expect(currentGroups(g).some(gr => gr.space === space)).toBe(false);
    delete g.tiles[space];
    const f = g.fields[0]!;
    f.policy = { ...policyFor(g,f), maxTasks: 0 };
    expect(currentGroups(g)).toEqual([]);
    expect(() => applyPlan(g, { layout:g.layout, groups:g.confirmedGroups!, phase:'daily',
      name:'回放', steps:[], warnings:[] })).toThrow();
  });

  it('4×2 既有混种田在没有其他田时可补种并正确报告可用格', () => {
    const g = garden(4);
    plant(g,'1,1','橙美人蕉'); plant(g,'4,1','黄向日葵');
    add(g,'黄向日葵');
    const fill = fillProductionLayout(g,g.layout,[],{phase:'daily',allowDefaultPartition:false});
    expect(fill.addedCount).toBe(1);
    expect(summarizeProduction(g,g.layout).safeEmptyRemaining).toBe(1);
    const after = verified(g,planGarden(g,'daily')[0]!);
    expect(after.layout['4,2']?.id).toBe('黄向日葵');
    expect(summarizeProduction(after,after.layout).safeEmptyRemaining).toBe(0);
    expect(validateFieldPartitionedMix(g.fields[0]!,after.layout,[]).ok).toBe(true);
  });

  it('缓存区分确认顺序且深拷贝，冷算与命中完全相同', () => {
    const g = garden(6);
    plant(g,'1,1','白百合'); plant(g,'2,1','黄百合');
    plant(g,'5,1','红向日葵'); plant(g,'6,1','黄向日葵');
    g.confirmedGroups = currentGroups(g);
    g.rules.limit = 1;
    const b = { ...g, confirmedGroups:[...g.confirmedGroups].reverse() };
    const a = planGarden(g,'daily');
    const warm = planGarden(b,'daily');
    expect(warm[0]!.groups[0]!.child).not.toBe(a[0]!.groups[0]!.child);
    planGarden(b,'daily')[0]!.groups.length = 0;
    expect(planGarden(b,'daily')).toEqual(warm);
    clearPlanCache();
    expect(planGarden(b,'daily')).toEqual(warm);
  });

  it('公开合成样例为945株，big24确认次日保留位不误报，真实道路仍报错', () => {
    const g = fresh().garden;
    g.fields = makePresetGardenFields('big24').fields;
    synthetic945Stock(g);
    expect(Object.values(totals(g)).reduce((a,b) => a+b,0)).toBe(945);
    const p = planGarden(g,'initial')[0]!;
    const after = verified(g,p);
    after.confirmedGroups = p.groups;
    const day = planGarden(after,'daily')[0]!;
    verified(after,day);
    expect(inspectGarden(after,day).issues).toEqual([]);
    after.tiles[Object.keys(day.layout)[0]!] = 'road';
    expect(inspectGarden(after,day).issues.length).toBeGreaterThan(0);
  }, 60000);

  it('极端账面库存按容量参与求解，余量与执行仍用原账', () => {
    const g = garden();
    add(g,'黄向日葵','红向日葵');
    g.stock['黄向日葵']!.plant = 100_000_000;
    for (const phase of ['initial','daily'] as const) {
      const p = planGarden(g,phase)[0]!;
      expect(p.excluded?.find(x => x.id === '黄向日葵')?.qty).toBeGreaterThan(99_999_995);
      verified(g,p);
    }
  });
});

describe('日常实际收益', () => {
  it.each([7,11,21])('必须先移动 %i 株才有新路线，无旧预算限制，无重复搬动', n => {
    const g = garden(n);
    const f = g.fields[0]!;
    f.policy = { ...policyFor(g,f), mix:false };
    g.fields.push({ ...f, y:5, id:'b', name:'百合田', policy:{ ...f.policy, allowed:['百合'] } });
    for (let x = 1; x <= n; x++) plant(g,x+',1','白百合');
    if (n === 11) add(g,'红向日葵','黄向日葵');
    else add(g,'白冰凌花','浅蓝冰凌花');
    const p = planGarden(g,'daily')[0]!;
    for (const budget of [0,5]) {
      clearPlanCache();
      expect(planGarden({ ...g,budget },'daily')[0]).toEqual(p);
    }
    expect(p.steps.filter(s => s.kind === 'move')).toHaveLength(n);
    expect(p.groups[0]?.child).toBe(n === 11 ? '炽橙向日葵' : '寒霜冰凌花');
    expect(inspectGarden(g,p).metrics.moves).toBe(n);
    const after = verified({ ...g,budget:0 },p);
    after.confirmedGroups = p.groups;
    for (let day = 0; day < 4; day++) {
      clearPlanCache();
      expect(planGarden(after,'daily')[0]!.steps).toEqual([]);
    }
  });

  it('仅普通生产均衡差异不腾田', () => {
    const g = garden(20);
    for (let i=1; i<=20; i++) for (const y of [1,2]) plant(g,i+','+y,'白百合');
    add(g,'黄向日葵');
    expect(planGarden(g,'daily')[0]!.steps).toEqual([]);
  });

  const gold = '寒霜冰凌花';
  it.each(['balanced','gold','target'] as Mode[])('初始 %s 模式终点金花也应优先育苗', mode => {
    const g = garden();
    g.mode = mode;
    g.stock[gold] = { ...empty(), bud:1 };
    g.stock['白冰凌花'] = { ...empty(), plant:4 };
    const after = verified(g,planGarden(g,'initial')[0]!);
    expect(Object.values(after.layout)).toContainEqual({id:gold,stage:'bud'});
  });

  it('满田金花花苞回收普通生产株，锁定与原账保留，空育苗田优先', () => {
    const g = garden();
    g.stock[gold] = { ...empty(), bud:1 };
    for (const k of ['1,1','1,2','2,1','2,2']) plant(g,k,'白冰凌花');
    g.locks = ['1,1'];
    const p = planGarden(g,'daily')[0]!;
    expect(p.steps.map(x => x.kind)).toEqual(['remove','add']);
    expect(p.layout['1,1']).toEqual(g.layout['1,1']);
    const after = verified(g,p);
    expect(after.stock['白冰凌花']?.plant).toBe(1);
    expect(Object.values(after.layout)).toContainEqual({id:gold,stage:'bud'});
    const f = g.fields[0]!;
    g.fields.push({ ...f, x:6, id:'育苗', name:'育苗', policy:{ ...policyFor(g,f), role:'nursery',template:'storage' } });
    const q = planGarden(g,'daily')[0]!;
    expect(q.steps.map(x => x.kind)).toEqual(['add']);
    expect(q.layout['6,1']?.id).toBe(gold);
    verified(g,q);
  });

  it.each(['plant','bud'] as const)('关键亲本 %s 与唯一生花位受保护，金花暂存原因可见', stage => {
    const g = garden();
    plant(g,'1,1','白冰凌花'); plant(g,'2,1','橙冰凌花',stage);
    g.tiles['1,2'] = 'block';
    g.stock[gold] = { ...empty(), bud:1 };
    const p = planGarden(g,'daily')[0]!;
    const after = verified(g,p);
    expect(after.stock[gold]?.bud).toBe(1);
    expect(currentGroups(after).length + pendingGroups(after).length).toBe(1);
    expect(p.warnings.join('')).toMatch(/寒霜冰凌花.*暂留背包/);
  });
});

describe('完整备份与导入', () => {
  it('二次确认取消不写任何数据，失败不覆盖，成功可恢复原存档', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026,0,2));
    const s = preview();
    const before = structuredClone(s);
    const commit = vi.fn(async () => true);
    const ask = vi.fn(() => false);
    expect(await executeRecommendation(s,ask,commit)).toBe(false);
    expect(ask).toHaveBeenCalledWith(expect.stringMatching(/全园重排[\s\S]*新增 2 株，移动 0 株，回收 0 株[\s\S]*完整原始存档/));
    expect(commit).not.toHaveBeenCalled();
    await save(s);
    await expect(executeRecommendation(s,() => true,async (next,original) => {
      await save(next,undefined,{ ...original!, version: 2 } as unknown as Save);
      return true;
    })).rejects.toThrow();
    expect(await load()).toEqual(before);
    expect(s).toEqual(before);
    expect(await executeRecommendation(s,() => true,async (next,original) => {
      await save(next,undefined,original);
      return true;
    })).toBe(true);
    expect(await load('before-reorder')).toEqual(before);
    const after = await load();
    expect(after.history.some(h => h.date.includes('恢复前备份'))).toBe(true);
    expect(after.garden.layout).toEqual(s.plans[0]!.layout);
    s.plans = planGarden(s.garden,'daily');
    await executeRecommendation(s,ask,commit);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(expect.anything(),undefined);
  });

  it('IndexedDB 备份写入抛错时终止事务且不发出主档写入', async () => {
    const p = preview();
    const put = vi.fn((_data: string, _key: string) => { throw new Error('模拟存储空间不足'); });
    const abort = vi.fn();
    const db = { transaction: () => ({ abort, objectStore: () => ({ put }) }), close: vi.fn() };
    vi.stubGlobal('indexedDB', { open: () => {
      const request = { result: db, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    } });
    try {
      await expect(executeRecommendation(p,() => true,async (next,original) => {
        await save(next,undefined,original);
        return true;
      })).rejects.toThrow(/不足/);
      expect(put).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledWith(JSON.stringify(p), 'before-reorder');
      expect(abort).toHaveBeenCalledTimes(1);
      expect(db.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('无指纹和过期方案清理，confirmPlan 也独立拒绝', async () => {
    for (const key of [undefined, 'expired']) {
      const s = preview();
      s.planKey = key;
      expect(() => confirmPlan(s)).toThrow(/过期/);
      const clean = parseImportedSave(JSON.stringify(s));
      expect(clean.plans).toEqual([]);
      expect(clean.planKey).toBeUndefined();
      expect(clean.garden).toEqual(s.garden);
      expect(clean.history).toEqual(s.history);
      await save(s);
      expect(await load()).toEqual(clean);
    }
  });

  it('有效文件后选坏文件立即撤销旧预览，过时异步结果也不得恢复它', async () => {
    const read = createImportReader();
    const display = vi.fn();
    const notify = vi.fn();
    const json = JSON.stringify(preview());
    const bad = { text: async () => '{' };
    await read({ text: async () => json },display,notify);
    expect(display).toHaveBeenLastCalledWith(expect.objectContaining({ ready:true }));
    await read(bad,display,notify);
    expect(display).toHaveBeenLastCalledWith(null);
    let release!: (value:string) => void;
    const slow = read({ text: () => new Promise<string>(resolve => { release = resolve; }) },display,notify);
    await read(bad,display,notify);
    release(json);
    await slow;
    expect(display).toHaveBeenLastCalledWith(null);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
