import { describe, expect, it } from 'vitest';
import { quality, recipes } from '../src/data';
import type { Field, Garden, Policy, Stage } from '../src/model';
import { affinity, buildTasks, fieldCode, neighbors, policyFor, recipeKey, slot } from '../src/tasks';

function policy(over: Partial<Policy> = {}): Policy {
  return {
    preferred: [],
    allowed: [],
    mix: true,
    role: 'breed',
    maxTasks: null,
    template: 'auto',
    purposeLocked: false,
    gap: 0,
    ...over,
  };
}

function field(id: string, x: number, y: number, w: number, h: number, p?: Policy): Field {
  return { id, name: id, x, y, w, h, locked: false, ...(p ? { policy: p } : {}) };
}

function stock(plant = 0, other: Partial<Record<Stage, number>> = {}): Record<Stage, number> {
  return { seed: 0, seedling: 0, bud: 0, plant, ...other };
}

function garden(over: Partial<Garden> = {}): Garden {
  return {
    fields: [],
    tiles: {},
    locks: [],
    layout: {},
    stock: {},
    album: [],
    mode: 'album',
    target: '炽橙向日葵',
    budget: null,
    rules: { diagonal: true, distance: 1, spawn: 'both', eligible: ['plant'], limit: null, isolate: false, community: true },
    recipes: recipes.map((r) => ({ ...r })),
    ...over,
  };
}

function typical(): Field[] {
  const left = Array.from({ length: 8 }, (_, i) => field(`l${8 - i}`, 0, (7 - i) * 4, 17, 4));
  return [
    field('r3', 20, 30, 23, 5),
    field('r1', 20, 0, 23, 11),
    field('r2', 20, 11, 23, 19),
    ...left,
  ];
}

function countSlots(f: Field, p: Policy): number {
  let n = 0;
  for (let y = f.y; y < f.y + f.h; y += 1) {
    for (let x = f.x; x < f.x + f.w; x += 1) if (slot(f, p, x, y)) n += 1;
  }
  return n;
}

describe('空间基础', () => {
  it('按坐标和尺寸识别 L1..L8 / R1..R3', () => {
    const g = garden({ fields: typical() });
    expect(fieldCode(g, g.fields.find((f) => f.id === 'l1')!)).toBe('L1');
    expect(fieldCode(g, g.fields.find((f) => f.id === 'l8')!)).toBe('L8');
    expect(fieldCode(g, g.fields.find((f) => f.id === 'r1')!)).toBe('R1');
    expect(fieldCode(g, g.fields.find((f) => f.id === 'r2')!)).toBe('R2');
    expect(fieldCode(g, g.fields.find((f) => f.id === 'r3')!)).toBe('R3');
    expect(fieldCode(g, field('other', 0, 100, 5, 5))).toBe('other');
  });

  it('fieldCode 仅完整左8条或右3块时绑定，否则回退名称', () => {
    const single = field('x', 0, 0, 17, 4);
    expect(fieldCode(garden({ fields: [single] }), single)).toBe('x');
    const named = field('L1', 0, 0, 17, 4);
    expect(fieldCode(garden({ fields: [named] }), named)).toBe('L1');
    const seven = Array.from({ length: 7 }, (_, i) => field(`f${i}`, 0, i * 4, 17, 4));
    expect(fieldCode(garden({ fields: seven }), seven[0])).toBe('f0');
    const oneRight = field('rr', 20, 0, 23, 11);
    expect(fieldCode(garden({ fields: [oneRight] }), oneRight)).toBe('rr');
    const wrong = [field('a', 20, 0, 23, 11), field('b', 20, 11, 23, 11), field('c', 20, 22, 23, 11)];
    expect(fieldCode(garden({ fields: wrong }), wrong[0])).toBe('a');
    const three = [field('a', 20, 0, 23, 11), field('b', 20, 11, 23, 19), field('c', 20, 30, 23, 5)];
    const g3 = garden({ fields: three });
    expect(fieldCode(g3, three[0])).toBe('R1');
    expect(fieldCode(g3, three[1])).toBe('R2');
    expect(fieldCode(g3, three[2])).toBe('R3');
  });

  it('rows 模板容量 34 / 138 / 132，gap=1 保留末列', () => {
    expect(countSlots(field('a', 0, 0, 17, 4), policy({ template: 'rows', gap: 0 }))).toBe(34);
    expect(countSlots(field('b', 0, 0, 23, 11), policy({ template: 'rows', gap: 0 }))).toBe(138);
    expect(countSlots(field('c', 0, 0, 23, 11), policy({ template: 'rows', gap: 1 }))).toBe(132);
    expect(countSlots(field('d', 0, 0, 17, 4), policy({ template: 'checker', gap: 0 }))).toBe(34);
  });

  it('slot 使用绝对坐标并遵守 rows / gap', () => {
    const f = field('f', 10, 5, 17, 4);
    const p = policy({ template: 'rows', gap: 1 });
    expect(slot(f, p, 10, 5)).toBe(true);
    expect(slot(f, p, 10, 6)).toBe(false);
    expect(slot(f, p, 26, 5)).toBe(false);
    expect(slot(f, policy({ template: 'auto', gap: 0 }), 26, 5)).toBe(true);
    expect(slot(f, p, 9, 5)).toBe(false);
  });

  it('neighbors 遵循 distance 与 diagonal', () => {
    const g = garden();
    expect(neighbors(g, '0,0', '1,1')).toBe(true);
    expect(neighbors(g, '0,0', '2,0')).toBe(false);
    expect(neighbors(g, '0,0', '0,0')).toBe(false);
    const ortho = garden({ rules: { ...g.rules, diagonal: false, distance: 2 } });
    expect(neighbors(ortho, '0,0', '1,1')).toBe(false);
    expect(neighbors(ortho, '0,0', '0,2')).toBe(true);
  });

  it('recipeKey 对亲本无序且区分后代', () => {
    expect(recipeKey('黄向日葵', '红向日葵', '炽橙向日葵')).toBe(recipeKey('红向日葵', '黄向日葵', '炽橙向日葵'));
    expect(recipeKey('黄向日葵', '红向日葵', '炽橙向日葵')).not.toBe(recipeKey('黄向日葵', '红向日葵', '奶黄向日葵'));
  });
});

describe('任务排序与模式', () => {
  it('album 模式缺图鉴优先，已有成熟亲本优先分配', () => {
    const g = garden({
      fields: [field('l1', 0, 0, 17, 4, policy({ preferred: ['向日葵'] }))],
      stock: { 黄向日葵: stock(1), 红向日葵: stock(1), 绿向日葵: stock(2) },
      album: ['炽橙向日葵'],
    });
    const tasks = buildTasks(g);
    const nai = tasks.find((t) => t.child === '奶黄向日葵')!;
    const cheng = tasks.find((t) => t.child === '炽橙向日葵')!;
    expect(nai.priority).toBeGreaterThan(cheng.priority);
    expect(tasks[0].id).toBe(nai.id);
    expect(nai.unlocked).toBe(false);
    expect(cheng.unlocked).toBe(true);
    expect(nai.spaces).toBe(1);
    expect(nai.invest).toBe(2);
    expect(nai.fields).toEqual(['l1']);
    for (let i = 1; i < tasks.length; i += 1) expect(tasks[i - 1].priority).toBeGreaterThanOrEqual(tasks[i].priority);
  });

  it('target 模式只保留选中后代', () => {
    const g = garden({
      mode: 'target',
      target: '奶黄向日葵',
      fields: [field('l1', 0, 0, 17, 4, policy({ preferred: ['向日葵'] }))],
      stock: { 绿向日葵: stock(2) },
    });
    const tasks = buildTasks(g);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].child).toBe('奶黄向日葵');
    expect(tasks[0].species).toBe('向日葵');
  });

  it('multi 空目标不取旧 target，选中后代按 targets 过滤', () => {
    const fields = [field('l1', 0, 0, 17, 4, policy({ preferred: ['向日葵'] }))];
    const g = garden({ mode: 'multi', target: '奶黄向日葵', targets: [], fields, stock: { 绿向日葵: stock(4) } });
    expect(buildTasks(g)).toHaveLength(0);
    const picked = buildTasks({ ...g, targets: ['奶黄向日葵'] });
    expect(picked.map((t) => t.child)).toEqual(['奶黄向日葵']);
  });

  it('gold / rare 模式仍全部列出并按优先级降序，rare 优先已解锁金紫', () => {
    const fields = [field('r1', 20, 0, 23, 11, policy({ mix: true, template: 'rows' }))];
    const stockMap = { 青百合: stock(20), 绿向日葵: stock(20), 黄向日葵: stock(1), 红向日葵: stock(1) };
    const gold = buildTasks(garden({ mode: 'gold', fields, stock: stockMap }));
    expect(gold.length).toBeGreaterThan(0);
    for (let i = 1; i < gold.length; i += 1) expect(gold[i - 1].priority).toBeGreaterThanOrEqual(gold[i].priority);
    const children = [...new Set(recipes.map((r) => r.child))];
    const goldChild = children.find((id) => {
      const q = quality(id);
      return q === 'gold' || q === 'purple';
    });
    const blueChild = children.find((id) => quality(id) === 'blue' && id !== goldChild);
    const rare = buildTasks(garden({ mode: 'rare', fields, stock: { 青百合: stock(20) }, album: goldChild ? [goldChild] : [] }));
    expect(rare.length).toBeGreaterThan(0);
    for (let i = 1; i < rare.length; i += 1) expect(rare[i - 1].priority).toBeGreaterThanOrEqual(rare[i].priority);
    if (goldChild && blueChild) {
      const goldTask = rare.find((t) => t.child === goldChild)!;
      const blueTask = rare.find((t) => t.child === blueChild)!;
      expect(goldTask.unlocked).toBe(true);
      expect(blueTask.unlocked).toBe(false);
      expect(goldTask.priority).toBeGreaterThan(blueTask.priority);
    }
  });

  it('不重复占用库存：同一亲本只够高优先级任务', () => {
    const r3 = field('r3', 20, 30, 23, 5, policy({ preferred: ['紫罗兰'] }));
    const g = garden({
      mode: 'album',
      album: ['雾绒紫罗兰'],
      fields: [...typical().filter((f) => f.id !== 'r3'), r3],
      stock: { 嫣夜紫罗兰: stock(2), 鹅黄紫罗兰: stock(1) },
    });
    const tasks = buildTasks(g);
    const xing = tasks.find((t) => t.child === '星什紫罗兰')!;
    const wu = tasks.find((t) => t.child === '雾绒紫罗兰')!;
    expect(xing.priority).toBeGreaterThan(wu.priority);
    expect(xing.spaces).toBe(1);
    expect(xing.fields).toEqual(['r3']);
    expect(wu.spaces).toBe(0);
    expect(wu.invest).toBe(0);
    expect(wu.fields).toEqual([]);
  });
});

describe('成熟、未成熟与现有组合', () => {
  it('只计 plant 且规则 eligible 含 plant；unlocked 仅由图鉴决定', () => {
    const g = garden({
      mode: 'target',
      target: '炽橙向日葵',
      fields: [field('l1', 0, 0, 17, 4, policy({ preferred: ['向日葵'] }))],
      layout: {
        '0,0': { id: '黄向日葵', stage: 'plant' },
        '0,1': { id: '红向日葵', stage: 'plant' },
      },
    });
    const t = buildTasks(g)[0];
    expect(t.adultA).toBe(1);
    expect(t.adultB).toBe(1);
    expect(t.unlocked).toBe(false);
    expect(t.spaces).toBe(1);
    expect(t.invest).toBe(2);
    const owned = buildTasks({ ...g, album: ['炽橙向日葵'] })[0];
    expect(owned.unlocked).toBe(true);
    const blocked = buildTasks({ ...g, album: ['炽橙向日葵'], rules: { ...g.rules, eligible: ['bud'] } })[0];
    expect(blocked.adultA).toBe(0);
    expect(blocked.adultB).toBe(0);
    expect(blocked.pendingA).toBe(0);
    expect(blocked.unlocked).toBe(true);
    expect(blocked.spaces).toBe(0);
    const missing = buildTasks({ ...g, layout: {}, album: ['炽橙向日葵'] })[0];
    expect(missing.adultA).toBe(0);
    expect(missing.unlocked).toBe(true);
    expect(missing.spaces).toBe(0);
    expect(missing.fields).toEqual([]);
  });

  it('自交同一亲本需 2 份，未成熟单独计入 pending', () => {
    const base = garden({
      mode: 'target',
      target: '紫霞百合',
      fields: [field('l1', 0, 0, 17, 4, policy({ preferred: ['百合'] }))],
      album: ['紫霞百合'],
    });
    const one = buildTasks({ ...base, stock: { 青百合: stock(1) } })[0];
    expect(one.self).toBe(true);
    expect(one.adultA).toBe(1);
    expect(one.unlocked).toBe(true);
    expect(one.spaces).toBe(0);
    const two = buildTasks({
      ...base,
      stock: { 青百合: stock(1) },
      layout: { '0,0': { id: '青百合', stage: 'plant' } },
    })[0];
    expect(two.adultA).toBe(2);
    expect(two.unlocked).toBe(true);
    expect(two.spaces).toBe(1);
    expect(two.invest).toBe(2);
    const unripe = buildTasks({ ...base, stock: { 青百合: stock(0, { seedling: 2 }) } })[0];
    expect(unripe.adultA).toBe(0);
    expect(unripe.pendingA).toBe(2);
    expect(unripe.unlocked).toBe(true);
    expect(unripe.spaces).toBe(0);
    const locked = buildTasks({ ...base, album: [], stock: { 青百合: stock(2) } })[0];
    expect(locked.unlocked).toBe(false);
    expect(locked.spaces).toBe(1);
  });

  it('现有有效组合计入 current：真实坐标亲本且 space 可在隔行', () => {
    const f = field('l1', 0, 0, 17, 4, policy({ preferred: ['百合'], template: 'rows', gap: 0 }));
    const layout: Garden['layout'] = {
      '0,0': { id: '青百合', stage: 'plant' },
      '1,0': { id: '青百合', stage: 'plant' },
    };
    const base = garden({ mode: 'target', target: '紫霞百合', fields: [f], layout });
    const group = { a: '0,0', b: '1,0', space: '0,1', child: '紫霞百合' };
    expect(slot(f, f.policy!, 0, 1)).toBe(false);
    const valid = buildTasks(base, [group])[0];
    expect(valid.current).toBe(1);
    expect(valid.spaces).toBe(1);
    expect(valid.invest).toBe(2);
    expect(valid.fields).toEqual(['l1']);
    const missing = buildTasks({ ...base, layout: {} }, [group])[0];
    expect(missing.current).toBe(0);
    expect(missing.spaces).toBe(0);
    expect(missing.fields).toEqual([]);
    const bud: Garden['layout'] = {
      '0,0': { id: '青百合', stage: 'plant' },
      '1,0': { id: '青百合', stage: 'bud' },
    };
    const immature = buildTasks({ ...base, layout: bud }, [group])[0];
    expect(immature.current).toBe(0);
    expect(immature.spaces).toBe(0);
  });
});

describe('策略、适配度与容量上限', () => {
  it('policyFor 提供默认偏好并合并田设置', () => {
    const g = garden({ fields: typical() });
    const l1 = g.fields.find((f) => f.id === 'l1')!;
    const p = policyFor(g, l1);
    expect(p.preferred).toContain('百合');
    expect(p.allowed).toEqual([]);
    expect(p.role).toBe('breed');
    expect(p.template).toBe('auto');
    expect(p.maxTasks).toBeNull();
    expect(p.purposeLocked).toBe(false);
    expect(p.gap).toBe(0);
    expect(p.mix).toBe(false);
    const r2 = g.fields.find((f) => f.id === 'r2')!;
    expect(policyFor(g, r2).preferred).toEqual(['月季', '向日葵', '帝王花', '朱顶红']);
    expect(policyFor(g, r2).mix).toBe(true);
    const r3 = g.fields.find((f) => f.id === 'r3')!;
    expect(policyFor(g, r3).preferred).toContain('小丽花');
    expect(policyFor(g, r3).mix).toBe(true);
    const custom = policyFor(g, field('x', 0, 0, 17, 4, policy({ preferred: ['月季'], allowed: ['月季'], template: 'rows' })));
    expect(custom.preferred).toEqual(['月季']);
    expect(custom.template).toBe('rows');
  });

  it('affinity 硬限制 allowed / 锁用途 preferred，并容忍原乱混布局', () => {
    const f = field('l1', 0, 0, 17, 4, policy({ preferred: ['百合'], allowed: ['百合'] }));
    const g = garden({
      mode: 'target',
      target: '紫霞百合',
      fields: [f],
      stock: { 青百合: stock(2) },
    });
    const t = buildTasks(g)[0];
    expect(affinity(g, f, t)).toBeGreaterThan(-Infinity);
    const blocked = field('l2', 0, 4, 17, 4, policy({ preferred: [], allowed: ['月季'], purposeLocked: false }));
    expect(affinity(g, blocked, t)).toBe(-Infinity);
    const lockedPreferred = field('l3', 0, 8, 17, 4, policy({ preferred: ['月季'], allowed: [], purposeLocked: true }));
    expect(affinity(g, lockedPreferred, t)).toBe(-Infinity);
    const softPreferred = field('l4', 0, 12, 17, 4, policy({ preferred: ['月季'], allowed: [], purposeLocked: false }));
    expect(Number.isFinite(affinity(g, softPreferred, t))).toBe(true);
    const reserve = field('l5', 0, 16, 17, 4, policy({ role: 'reserve', preferred: ['百合'] }));
    expect(affinity(g, reserve, t)).toBe(-Infinity);
    const mixed = field('m1', 0, 0, 17, 4, policy({ preferred: ['百合'], gap: 0, template: 'rows' }));
    const gMixed = garden({
      mode: 'target',
      target: '紫霞百合',
      fields: [mixed],
      layout: {
        '0,0': { id: '黄向日葵', stage: 'plant' },
        '1,0': { id: '青百合', stage: 'plant' },
        '2,0': { id: '青百合', stage: 'plant' },
      },
    });
    const reflow = buildTasks(gMixed)[0];
    expect(affinity(gMixed, mixed, reflow)).toBeGreaterThan(-Infinity);
    expect(reflow.spaces).toBe(1);
    expect(reflow.fields).toEqual(['m1']);
  });

  it('推荐组数不突破模板容量：34/138/132，支持 2×2 隔行', () => {
    const run = (f: Field, cap: number): { spaces: number; invest: number } => {
      const g = garden({
        mode: 'target',
        target: '紫霞百合',
        fields: [f],
        stock: { 青百合: stock(1000) },
      });
      const t = buildTasks(g)[0];
      expect(t.spaces).toBe(cap);
      expect(t.invest).toBe(cap * 2);
      expect(t.fields).toEqual([f.id]);
      return { spaces: t.spaces, invest: t.invest };
    };
    const a = field('a', 0, 0, 17, 4, policy({ preferred: ['百合'], template: 'rows', gap: 0 }));
    const b = field('b', 0, 0, 17, 4, policy({ preferred: ['百合'], template: 'rows', gap: 1 }));
    const c = field('c', 20, 0, 23, 11, policy({ preferred: ['百合'], template: 'rows', gap: 0 }));
    const d = field('d', 20, 0, 23, 11, policy({ preferred: ['百合'], template: 'rows', gap: 1 }));
    const e = field('e', 0, 0, 2, 2, policy({ preferred: ['百合'], template: 'rows', gap: 0 }));
    expect(countSlots(a, a.policy!)).toBe(34);
    expect(countSlots(c, c.policy!)).toBe(138);
    expect(countSlots(d, d.policy!)).toBe(132);
    expect(run(a, 17)).toEqual({ spaces: 17, invest: 34 });
    expect(run(b, 16)).toEqual({ spaces: 16, invest: 32 });
    expect(run(c, 69)).toEqual({ spaces: 69, invest: 138 });
    expect(run(d, 66)).toEqual({ spaces: 66, invest: 132 });
    expect(run(e, 1)).toEqual({ spaces: 1, invest: 2 });
  });

  it('R1/R2 更适配两个不同基础亲本杂交，L 更适配进阶与指定配方', () => {
    const gR = garden({
      mode: 'album',
      fields: typical(),
      stock: { 白百合: stock(1), 黄百合: stock(1), 青百合: stock(2), 紫霞百合: stock(2) },
    });
    const r1 = gR.fields.find((f) => f.id === 'r1')!;
    const l1 = gR.fields.find((f) => f.id === 'l1')!;
    const rTasks = buildTasks(gR);
    const rBasic = rTasks.find((t) => t.child === '灿黄百合')!;
    const lSelf = rTasks.find((t) => t.child === '紫霞百合')!;
    const rAdv = rTasks.find((t) => t.child === '黑绒百合')!;
    expect(affinity(gR, r1, rBasic)).toBeGreaterThan(affinity(gR, r1, rAdv));
    expect(affinity(gR, l1, lSelf)).toBeGreaterThan(affinity(gR, r1, lSelf));
    const gR2 = garden({
      mode: 'album',
      fields: typical(),
      stock: { 蓝月季: stock(1), 粉月季: stock(1), 青月季: stock(2), 紫霞月季: stock(2) },
    });
    const r2 = gR2.fields.find((f) => f.id === 'r2')!;
    const l3 = gR2.fields.find((f) => f.id === 'l3')!;
    const r2Tasks = buildTasks(gR2);
    const r2Basic = r2Tasks.find((t) => t.child === '紫霞月季')!;
    const l3Self = r2Tasks.find((t) => t.child === '奶黄月季')!;
    const r2Adv = r2Tasks.find((t) => t.child === '黑绒月季')!;
    expect(affinity(gR2, r2, r2Basic)).toBeGreaterThan(affinity(gR2, r2, r2Adv));
    expect(affinity(gR2, l3, l3Self)).toBeGreaterThan(affinity(gR2, r2, l3Self));
    const gS = garden({
      mode: 'album',
      fields: typical(),
      stock: { 黄向日葵: stock(1), 红向日葵: stock(1), 绿向日葵: stock(2), 炽橙向日葵: stock(1), 奶黄向日葵: stock(1) },
    });
    const l4 = gS.fields.find((f) => f.id === 'l4')!;
    const l5 = gS.fields.find((f) => f.id === 'l5')!;
    const r2s = gS.fields.find((f) => f.id === 'r2')!;
    const sTasks = buildTasks(gS);
    const redYellow = sTasks.find((t) => t.child === '炽橙向日葵')!;
    const greenSelf = sTasks.find((t) => t.child === '奶黄向日葵')!;
    const alt = sTasks.find((t) => t.child === '淡粉向日葵')!;
    expect(affinity(gS, l4, redYellow)).toBeGreaterThan(affinity(gS, r2s, redYellow));
    expect(affinity(gS, l5, greenSelf)).toBeGreaterThan(affinity(gS, r2s, greenSelf));
    expect(affinity(gS, l5, alt)).toBeGreaterThan(affinity(gS, r2s, alt));
  });

  it('亲本可用时 L1/L2/L3/L6/L7 自交优先落入 L，基础杂交入 R，R2 接溢出', () => {
    const g = garden({
      mode: 'album',
      fields: typical(),
      stock: {
        青百合: stock(2),
        白百合: stock(1),
        黄百合: stock(1),
        青雏菊: stock(2),
        白雏菊: stock(1),
        黄雏菊: stock(1),
        青月季: stock(2),
        蓝月季: stock(1),
        粉月季: stock(1),
        红帝王花: stock(2),
        紫帝王花: stock(1),
        白帝王花: stock(1),
        橘朱顶红: stock(2),
        白朱顶红: stock(1),
        红朱顶红: stock(1),
      },
    });
    const tasks = buildTasks(g);
    const where = (child: string): string[] => tasks.find((t) => t.child === child)!.fields;
    expect(where('紫霞百合')).toEqual(['l1']);
    expect(where('灿黄百合')).toEqual(['r1']);
    expect(where('青夏雏菊')).toEqual(['l2']);
    expect(where('淡粉雏菊')).toEqual(['r1']);
    expect(where('奶黄月季')).toEqual(['l3']);
    expect(where('紫霞月季')).toEqual(['r2']);
    expect(where('瑰茶帝王花')).toEqual(['l6']);
    expect(where('奶桃帝王花')).toEqual(['r2']);
    expect(where('雀黄朱顶红')).toEqual(['l7']);
    expect(where('奶桃朱顶红')).toEqual(['r2']);
    const overflow = buildTasks(garden({ mode: 'album', fields: typical(), stock: { 红帝王花: stock(100) } }));
    const rose = overflow.find((t) => t.child === '瑰茶帝王花')!;
    expect(rose.spaces).toBe(50);
    expect(rose.invest).toBe(100);
    expect(rose.fields).toEqual(['l6', 'r2']);
  });
});
