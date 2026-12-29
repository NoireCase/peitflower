import { describe, expect, it } from 'vitest';
import { fresh, isTerminalFlower, speciesCategory } from '../src/data';
import type { Field, Formation, Garden, Stage } from '../src/model';
import { planGarden } from '../src/placement';
import { applyPlan } from '../src/engine';
import { inspectGarden } from '../src/inspection';
import { confirmPlan, gardenKey, parseSave } from '../src/store';
import { speciesOf } from '../src/tasks';
import { formationCellAllows, requiresStrictRows } from '../src/zones';
import { FORMATION_CARDS } from '../src/FormationPicker';
import { placeIsolatedInSubGrid } from '../src/formations';
import { analyzeFieldHeatmap } from '../src/FieldInspector';

function makeGarden(fields: Field[], formation: Formation = 'optimal'): Garden {
  const g = fresh().garden;
  g.fields = fields;
  g.tiles = {};
  g.locks = [];
  g.layout = {};
  g.stock = {};
  g.album = [];
  g.mode = 'balanced';
  g.formation = formation;
  return g;
}

function putStock(g: Garden, id: string, stage: Stage, qty: number): void {
  const row = g.stock[id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
  row[stage] += qty;
  g.stock[id] = row;
}

describe('多阵型自动规划核心契约', () => {
  it('默认全园阵型为 optimal，且正确区分终产物与中间紫花及来源大类', () => {
    const s = fresh();
    expect(s.garden.formation).toBe('optimal');

    // 终点紫/金花
    expect(isTerminalFlower('淡粉向日葵')).toBe(true);
    expect(isTerminalFlower('黑绒百合')).toBe(true);
    expect(isTerminalFlower('寒霜冰凌花')).toBe(true);
    expect(isTerminalFlower('香槟美人蕉')).toBe(true);
    expect(isTerminalFlower('星漫风铃草')).toBe(true);
    // 仍作为更高阶亲本的中间紫花不能被当成终产物
    expect(isTerminalFlower('浅蓝冰凌花')).toBe(false);
    expect(isTerminalFlower('嫣夜紫罗兰')).toBe(false);
    expect(isTerminalFlower('玉金美人蕉')).toBe(false);
    expect(isTerminalFlower('绯粉风铃草')).toBe(false);
    expect(isTerminalFlower('奶桃大花马齿苋')).toBe(false);
    expect(isTerminalFlower('紫霞百合')).toBe(false);

    // 来源大类
    expect(speciesCategory('冰凌花')).toBe('limited');
    expect(speciesCategory('小丽花')).toBe('islet');
    expect(speciesCategory('百子莲')).toBe('islet');
    expect(speciesCategory('风铃草')).toBe('islet');
    expect(speciesCategory('向日葵')).toBe('planet');
    expect(speciesCategory('百合')).toBe('planet');
  });

  it('8×4 向日葵田：全部 5 种阵型均可执行，dense 精确复现高密效果且触发远高于 rows', () => {
    const f: Field = { id: 'f1', name: '8x4', x: 1, y: 1, w: 8, h: 4, locked: false };
    const rowsG = makeGarden([f], 'rows');
    const channelsG = makeGarden([f], 'channels');
    const checkerG = makeGarden([f], 'checker');
    const denseG = makeGarden([f], 'dense');
    const optG = makeGarden([f], 'optimal');

    for (const g of [rowsG, channelsG, checkerG, denseG, optG]) {
      putStock(g, '黄向日葵', 'plant', 12);
      putStock(g, '红向日葵', 'plant', 12);
    }

    const pRows = planGarden(rowsG, 'initial')[0]!;
    const pChannels = planGarden(channelsG, 'initial')[0]!;
    const pChecker = planGarden(checkerG, 'initial')[0]!;
    const pDense = planGarden(denseG, 'initial')[0]!;
    const pOpt = planGarden(optG, 'initial')[0]!;

    expect(() => applyPlan(rowsG, pRows)).not.toThrow();
    expect(() => applyPlan(channelsG, pChannels)).not.toThrow();
    expect(() => applyPlan(checkerG, pChecker)).not.toThrow();
    expect(() => applyPlan(denseG, pDense)).not.toThrow();
    expect(() => applyPlan(optG, pOpt)).not.toThrow();

    // rows 严格偶数行留空、整段连续无碎段
    for (const k of Object.keys(pRows.layout)) {
      const y = Number(k.split(',')[1]);
      expect((y - f.y) % 2).toBe(0);
    }
    expect(requiresStrictRows(rowsG, f, { preferred: [], allowed: [], mix: true, role: 'breed', maxTasks: null, template: 'auto', purposeLocked: false, gap: 0 })).toBe(true);

    // channels 严格留空第 3 行（local y = 2）
    for (const k of Object.keys(pChannels.layout)) {
      const y = Number(k.split(',')[1]);
      expect((y - f.y) % 3).not.toBe(2);
    }

    // checker 严格仅占 (lx+ly)%2===0，且同色零正交相邻
    for (const [k, pl] of Object.entries(pChecker.layout)) {
      const [x, y] = k.split(',').map(Number) as [number, number];
      expect((x - f.x + y - f.y) % 2).toBe(0);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nb = pChecker.layout[`${x + dx},${y + dy}`];
        expect(nb?.id).not.toBe(pl.id);
      }
    }

    // dense 在 8×4 达到 24 株、96 触发、0 受阻，显著优于 rows
    expect(Object.keys(pDense.layout).length).toBe(24);
    expect(pDense.summary?.triggerPairs).toBe(96);
    expect(pDense.summary?.activeParents).toBe(24);
    expect(pDense.summary!.triggerPairs).toBeGreaterThan(pRows.summary!.triggerPairs);
    expect(pOpt.summary?.triggerPairs).toBe(pDense.summary?.triggerPairs);
  });

  it('终点紫/金花不抢占繁育位，安全空地可补充利用且严格守恒，中间紫花正常参与繁育', () => {
    const f: Field = {
      id: 'f1',
      name: '混种大田',
      x: 1,
      y: 1,
      w: 12,
      h: 8,
      locked: false,
      policy: {
        preferred: [],
        allowed: [],
        mix: true,
        role: 'breed',
        maxTasks: null,
        template: 'auto',
        purposeLocked: false,
        gap: 0,
      },
    };
    const g = makeGarden([f], 'optimal');
    // 终点紫/金花（繁育完成后可利用剩余安全空地）
    putStock(g, '淡粉向日葵', 'plant', 3);
    putStock(g, '黑绒百合', 'plant', 2);
    putStock(g, '寒霜冰凌花', 'bud', 1);
    // 中间紫花（应正常下地繁育）
    putStock(g, '紫霞百合', 'plant', 2);
    putStock(g, '浅蓝冰凌花', 'plant', 1);
    putStock(g, '白冰凌花', 'plant', 1);
    // 锁定格上的终产物不动
    g.layout['12,8'] = { id: '淡粉向日葵', stage: 'plant' };
    g.locks = ['12,8'];

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();

    // 锁定格保持原位
    expect(plan.layout['12,8']).toEqual({ id: '淡粉向日葵', stage: 'plant' });
    // 中间紫花已正常下地参与繁育
    const plantedIds = Object.values(plan.layout).map((p) => p.id);
    expect(plantedIds.filter((id) => id === '紫霞百合').length).toBe(2);
    expect(plantedIds).toContain('浅蓝冰凌花');
    expect(plantedIds).toContain('白冰凌花');
    // 终点花不抢占繁育组或破坏其生花位
    const groupSpaces = new Set(plan.groups.map((grp) => grp.space));
    for (const sp of groupSpaces) expect(plan.layout[sp]).toBeUndefined();
    for (const grp of plan.groups) {
      expect(isTerminalFlower(plan.layout[grp.a]?.id ?? '')).toBe(false);
      expect(isTerminalFlower(plan.layout[grp.b]?.id ?? '')).toBe(false);
    }
    // 严格守恒：已种植（扣除锁定）+ excluded = 背包总数
    for (const [id, stage, total] of [
      ['淡粉向日葵', 'plant', 3],
      ['黑绒百合', 'plant', 2],
      ['寒霜冰凌花', 'bud', 1],
    ] as const) {
      const placed = Object.entries(plan.layout).filter(
        ([k, pl]) => k !== '12,8' && pl.id === id && pl.stage === stage,
      ).length;
      const exQty = (plan.excluded ?? [])
        .filter((e) => e.id === id && e.stage === stage)
        .reduce((sum, e) => sum + e.qty, 0);
      expect(placed + exQty).toBe(total);
    }
  });

  it('空间不足时优先保未解锁最高产物序列（向日葵优先保淡粉序列）', () => {
    const f: Field = { id: 'f1', name: '小田', x: 1, y: 1, w: 3, h: 3, locked: false };
    const g = makeGarden([f], 'dense');
    g.album = ['炽橙向日葵', '奶黄向日葵'];
    putStock(g, '炽橙向日葵', 'plant', 3);
    putStock(g, '奶黄向日葵', 'plant', 3);
    putStock(g, '红向日葵', 'plant', 4);
    putStock(g, '黄向日葵', 'plant', 4);
    putStock(g, '绿向日葵', 'plant', 6);

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    // 必须覆盖未解锁终产物「淡粉向日葵」
    expect(plan.summary?.coveredUnlocked).toBeGreaterThanOrEqual(1);
    const ids = Object.values(plan.layout).map((p) => p.id);
    expect(ids).toContain('炽橙向日葵');
    expect(ids).toContain('奶黄向日葵');
  });

  it('未配对普通花可在安全空位补种且不破坏或虚增繁育组；纯函数 placeIsolatedInSubGrid 保持可用', () => {
    const f: Field = { id: 'f1', name: '宽田', x: 1, y: 1, w: 12, h: 7, locked: false };
    const g = makeGarden([f], 'rows');
    putStock(g, '红向日葵', 'plant', 2);
    putStock(g, '黄向日葵', 'plant', 2);
    putStock(g, '绿向日葵', 'plant', 1); // 未配对普通花

    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(plan.groups.length).toBe(2);
    expect(Object.keys(plan.layout).length).toBe(5);
    for (const k of Object.keys(plan.layout)) {
      const wy = Number(k.split(',')[1]);
      expect((wy - f.y) % 2).toBe(0);
    }
    const greenPlaced = Object.values(plan.layout).filter((pl) => pl.id === '绿向日葵').length;
    const greenEx = (plan.excluded ?? []).filter((e) => e.id === '绿向日葵').reduce((s, e) => s + e.qty, 0);
    expect(greenPlaced + greenEx).toBe(1);

    // 异色悬殊库存（20 白 + 2 红）：繁育组保持完整，多余普通白冰凌花可利用安全 checker 空位且不虚增/破坏繁育组
    const iceField: Field = { id: 'f-ice', name: '冰田', x: 1, y: 1, w: 17, h: 4, locked: false };
    const gIce = makeGarden([iceField], 'checker');
    putStock(gIce, '白冰凌花', 'plant', 20);
    putStock(gIce, '红冰凌花', 'plant', 2);
    const pIce = planGarden(gIce, 'initial')[0]!;
    expect(() => applyPlan(gIce, pIce)).not.toThrow();
    expect(pIce.groups.length).toBe(2);
    for (const [k, pl] of Object.entries(pIce.layout)) {
      const [wx, wy] = k.split(',').map(Number) as [number, number];
      expect((wx - iceField.x + (wy - iceField.y)) % 2).toBe(0);
      void pl;
    }
    const icePlaced = Object.keys(pIce.layout).length;
    const iceEx = (pIce.excluded ?? []).reduce((s, e) => s + e.qty, 0);
    expect(icePlaced + iceEx).toBe(22);

    // placeIsolatedInSubGrid 纯函数契约回归
    const subGrid = { x: 1, y: 1, w: 6, h: 4, blocked: new Array<boolean>(24).fill(false), openGrass: false };
    const cells = new Array(24).fill(null);
    cells[0] = { id: '红向日葵', stage: 'plant' as const };
    const remStock = new Map([['绿向日葵', { plant: 1, bud: 0 }]]);
    const iso = placeIsolatedInSubGrid(subGrid, cells, 'dense', remStock, g.recipes);
    expect(iso.length).toBe(1);
    const [ix, iy] = iso[0]!.split(',').map(Number) as [number, number];
    expect(Math.max(Math.abs(ix - 1), Math.abs(iy - 1))).toBeGreaterThan(1);

    // analyzeFieldHeatmap 纯函数校验：判定次数与目标配方汇总正确
    const hm = analyzeFieldHeatmap(gIce, iceField, pIce.layout);
    expect(hm.maxChecks).toBeGreaterThan(0);
    expect(hm.recipes.some((r) => r.child === '奶桃冰凌花')).toBe(true);
  });

  it('支持开放草地 vs 封闭边界与 L 形障碍花田', () => {
    const openF: Field = { id: 'f1', name: '开放3x3', x: 1, y: 1, w: 3, h: 3, locked: false, boundary: 'open_grass' };
    const closedF: Field = { id: 'f1', name: '封闭3x3', x: 1, y: 1, w: 3, h: 3, locked: false, boundary: 'closed' };
    const gOpen = makeGarden([openF], 'optimal');
    const gClosed = makeGarden([closedF], 'optimal');
    for (const g of [gOpen, gClosed]) {
      putStock(g, '红向日葵', 'plant', 4);
      putStock(g, '黄向日葵', 'plant', 4);
    }
    const pOpen = planGarden(gOpen, 'initial')[0]!;
    const pClosed = planGarden(gClosed, 'initial')[0]!;
    expect(() => applyPlan(gOpen, pOpen)).not.toThrow();
    expect(() => applyPlan(gClosed, pClosed)).not.toThrow();
    // 开放草地外缘可出苗，触发判定不少于封闭边界
    expect(pOpen.summary!.triggerPairs).toBeGreaterThanOrEqual(pClosed.summary!.triggerPairs);

    // L 形带障碍不规则田
    const lField: Field = { id: 'l1', name: 'L形', x: 1, y: 1, w: 5, h: 5, locked: false };
    const gL = makeGarden([lField], 'dense');
    gL.tiles = { '4,1': 'block', '5,1': 'block', '4,2': 'block', '5,2': 'block' };
    putStock(gL, '红向日葵', 'plant', 6);
    putStock(gL, '黄向日葵', 'plant', 6);
    const pL = planGarden(gL, 'initial')[0]!;
    expect(() => applyPlan(gL, pL)).not.toThrow();
    for (const k of Object.keys(gL.tiles)) {
      expect(pL.layout[k]).toBeUndefined();
    }
  });

  it('parseSave / confirmPlan 完整支持新字段往返与旧 v1 存档兼容', () => {
    const f: Field = { id: 'f1', name: '测试田', x: 1, y: 1, w: 6, h: 4, locked: false, boundary: 'open_grass' };
    const g = makeGarden([f], 'channels');
    putStock(g, '红向日葵', 'plant', 4);
    putStock(g, '黄向日葵', 'plant', 4);
    const plans = planGarden(g, 'initial');
    const save = fresh();
    save.garden = g;
    save.plans = plans;
    save.planKey = gardenKey(g);
    save.checked = plans[0]!.steps.map((_, i) => i);

    // 往返校验
    const roundtrip = parseSave(JSON.stringify(save));
    expect(roundtrip.garden.formation).toBe('channels');
    expect(roundtrip.garden.fields[0]?.boundary).toBe('open_grass');
    expect(roundtrip.plans[0]?.formation).toBe('channels');
    expect(roundtrip.plans[0]?.summary).toBeDefined();

    // 旧 v1 无 formation / boundary 字段仍可解析
    const legacyRaw = JSON.parse(JSON.stringify(save)) as Record<string, unknown>;
    const lg = legacyRaw.garden as Record<string, unknown>;
    delete lg.formation;
    delete (lg.fields as Array<Record<string, unknown>>)[0]!.boundary;
    const parsedLegacy = parseSave(JSON.stringify(legacyRaw));
    expect(parsedLegacy.garden.formation).toBeUndefined();
    const baselineSame = makeGarden([{ ...f, boundary: 'closed' }], 'optimal');
    putStock(baselineSame, '红向日葵', 'plant', 4);
    putStock(baselineSame, '黄向日葵', 'plant', 4);
    expect(gardenKey(parsedLegacy.garden)).toBe(gardenKey(baselineSame));

    // 确认执行并校验报告
    const confirmed = confirmPlan(roundtrip);
    expect(confirmed.plans).toEqual([]);
    const rep = inspectGarden(confirmed.garden);
    expect(rep.groups.length).toBeGreaterThan(0);
    expect(Object.keys(confirmed.garden.layout).length).toBe(8);
    expect(formationCellAllows(f, { preferred: [], allowed: [], mix: true, role: 'breed', maxTasks: null, template: 'channels', purposeLocked: false, gap: 0 }, '', 1, 3, 'channels')).toBe(false);
    expect(speciesOf('红向日葵')).toBe('向日葵');
  });

  it('FORMATION_CARDS 完整覆盖 5 档阵型、字段齐全、无 emoji', () => {
    const ids = FORMATION_CARDS.map((card) => card.id);
    expect(new Set(ids)).toEqual(new Set(['optimal', 'rows', 'channels', 'checker', 'dense']));
    expect(ids.length).toBe(5);
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const card of FORMATION_CARDS) {
      for (const field of [card.name, card.shortName, card.tagline, ...card.tags.map((t) => t.label)]) {
        expect(field.trim().length).toBeGreaterThan(0);
        expect(emojiRe.test(field)).toBe(false);
      }
      expect(card.tags.some((t) => t.tone === 'pro')).toBe(true);
      expect(card.tags.some((t) => t.tone === 'con')).toBe(true);
    }
    expect(FORMATION_CARDS.filter((card) => card.recommended).map((card) => card.id)).toEqual(['optimal']);
  });

  it('稀缺亲本星形包围阵：1 株稀缺亲本配 6 株常见亲本在 optimal/dense 下零受阻并最大化触发', () => {
    const f: Field = { id: 'star', name: '星形田', x: 1, y: 1, w: 5, h: 3, locked: false };
    const g = makeGarden([f], 'optimal');
    putStock(g, '浅蓝冰凌花', 'plant', 1);
    putStock(g, '白冰凌花', 'plant', 6);
    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    expect(Object.keys(plan.layout).length).toBe(7);
    expect(plan.summary?.triggerPairs).toBeGreaterThanOrEqual(10);
    expect(plan.summary?.spawnSpaces).toBeGreaterThanOrEqual(2);
  });

  it('共享亲本无冲突联合混排：冰凌花白枢纽同时驱动多条未解锁路线且零副产物', () => {
    const f: Field = { id: 'hub', name: '冰凌枢纽田', x: 1, y: 1, w: 6, h: 4, locked: false };
    const g = makeGarden([f], 'optimal');
    g.album = [];
    putStock(g, '白冰凌花', 'plant', 6);
    putStock(g, '橙冰凌花', 'plant', 2);
    putStock(g, '奶黄冰凌花', 'plant', 2);
    putStock(g, '浅蓝冰凌花', 'plant', 2);
    const plan = planGarden(g, 'initial')[0]!;
    expect(() => applyPlan(g, plan)).not.toThrow();
    const children = new Set(plan.groups.map((grp) => grp.child));
    expect(children.has('寒霜冰凌花')).toBe(true);
    expect(children.size).toBeGreaterThanOrEqual(2);
    expect(plan.summary?.spawnSpaces).toBeGreaterThanOrEqual(2);
  });
});
