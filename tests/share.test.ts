import { describe, expect, it } from 'vitest';
import { flowers, fresh } from '../src/data';
import type { Field, Item, Save } from '../src/model';
import { applyShare, exportShare, previewShare, sharePrompt } from '../src/share';

function code(...lines: string[]): string {
  return ['PF1', ...lines, 'END'].join('\n');
}

function put(s: Save, id: string, stage: Item['stage'], qty: number): void {
  const cur = s.garden.stock[id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
  cur[stage] = qty;
  s.garden.stock[id] = cur;
}

function withStock(items: Item[]): Save {
  const s = fresh();
  for (const item of items) put(s, item.id, item.stage, item.qty);
  return s;
}

function qty(s: Save, id: string, stage: Item['stage']): number {
  return s.garden.stock[id]?.[stage] ?? 0;
}

const draftFields: Field[] = [
  { id: 'draft-west', name: '西区', x: 30, y: 1, w: 2, h: 2, locked: true },
];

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

describe('PF1 分享码', () => {
  it('exportShare 只导出背包正数行，并可往返导入', () => {
    const src = fresh();
    src.garden.stock = {
      红向日葵: { seed: 2, seedling: 0, bud: 0, plant: 12 },
      紫罗兰: { seed: 0, seedling: 0, bud: 1, plant: 0 },
    };
    const text = exportShare(src);
    expect(text).toBe(
      ['PF1', '红向日葵 种子 2', '红向日葵 花株 12', '紫罗兰 花苞 1', 'END'].join('\n'),
    );

    const dst = fresh();
    const p = previewShare(dst, text);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(false);
    expect(p.fields).toEqual(dst.garden.fields);
    expect(p.total).toBe(15);
    expect(p.changes).toBe(3);
    expect(dst.garden.stock).toEqual({});
    expect(dst.log).toEqual([]);

    const next = applyShare(dst, text);
    expect(qty(next, '红向日葵', 'seed')).toBe(2);
    expect(qty(next, '红向日葵', 'plant')).toBe(12);
    expect(qty(next, '紫罗兰', 'bud')).toBe(1);
    expect(next.log).toHaveLength(1);
    expect(next.garden.album).toContain('红向日葵');
    expect(next.ready).toBe(false);
  });

  it('exportShare 无正数库存时返回空串', () => {
    expect(exportShare(fresh())).toBe('');
    const s = fresh();
    s.garden.stock = { 红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 0 } };
    expect(exportShare(s)).toBe('');
  });

  it('exportShare 不静默漏数：未知花名、超上限、非法数量都会报错', () => {
    const over = fresh();
    over.garden.stock = { 红向日葵: { seed: 0, seedling: 0, bud: 0, plant: 1000000 } };
    expect(() => exportShare(over)).toThrow(/999999/);

    const unknown = fresh();
    unknown.garden.stock = { 魔法花: { seed: 0, seedling: 0, bud: 0, plant: 1 } };
    expect(() => exportShare(unknown)).toThrow(/未知花名/);

    const negative = fresh();
    negative.garden.stock = { 红向日葵: { seed: -1, seedling: 0, bud: 0, plant: 0 } };
    expect(() => exportShare(negative)).toThrow(/非法/);
  });

  it('按行覆盖为绝对数量，不累加，未提到的库存保留', () => {
    const s = withStock([
      { id: '红向日葵', stage: 'seed', qty: 5 },
      { id: '红向日葵', stage: 'bud', qty: 4 },
      { id: '黄向日葵', stage: 'plant', qty: 3 },
    ]);
    const text = code('红向日葵 种子 2', '红向日葵 花株 1');
    const p = previewShare(s, text);
    expect(p.errors).toEqual([]);
    expect(p.items).toEqual([
      { id: '红向日葵', stage: 'seed', qty: 2 },
      { id: '红向日葵', stage: 'plant', qty: 1 },
    ]);
    expect(p.total).toBe(3);
    expect(p.changes).toBe(2);

    const next = applyShare(s, text);
    expect(qty(next, '红向日葵', 'seed')).toBe(2);
    expect(qty(next, '红向日葵', 'bud')).toBe(4);
    expect(qty(next, '红向日葵', 'plant')).toBe(1);
    expect(qty(next, '黄向日葵', 'plant')).toBe(3);
    expect(next.log).toHaveLength(1);
    expect(qty(s, '红向日葵', 'seed')).toBe(5);
  });

  it('数量 0 可覆盖清空，未变化的行不计入 changes', () => {
    const s = withStock([
      { id: '红向日葵', stage: 'seed', qty: 3 },
      { id: '红向日葵', stage: 'bud', qty: 2 },
    ]);
    const text = code('红向日葵 种子 0', '红向日葵 花苞 2', '黄向日葵 种子 0');
    const p = previewShare(s, text);
    expect(p.errors).toEqual([]);
    expect(p.total).toBe(2);
    expect(p.changes).toBe(1);

    const next = applyShare(s, text);
    expect(qty(next, '红向日葵', 'seed')).toBe(0);
    expect(qty(next, '红向日葵', 'bud')).toBe(2);
    expect(qty(next, '黄向日葵', 'seed')).toBe(0);
    expect(next.log).toHaveLength(1);

    const again = applyShare(next, text);
    expect(again.log).toHaveLength(1);
    expect(previewShare(next, text).changes).toBe(0);
  });

  it('重复导入幂等，连续不同导入使用唯一事件 id 并传入差额', () => {
    const base = fresh();
    base.ready = true;
    const text = code('红向日葵 花株 2');
    const once = applyShare(base, text);
    const twice = applyShare(once, text);
    expect(twice.log).toHaveLength(1);
    expect(qty(twice, '红向日葵', 'plant')).toBe(2);
    expect(twice.ready).toBe(true);
    expect(base.log).toHaveLength(0);

    const third = applyShare(twice, code('红向日葵 花株 3'));
    expect(third.log).toHaveLength(2);
    expect(new Set(third.log.map((entry) => entry.id)).size).toBe(2);
    expect(third.log[1]?.delta).toBe(1);
  });

  it('支持单个 Markdown 代码块、空行、全角空格、制表符与 CRLF', () => {
    const text =
      '\r\n```text\r\n\r\nPF1\r\n红向日葵\u3000花株\t4\r\n\r\n黄向日葵　种子　7\r\nEND\r\n```\r\n';
    const p = previewShare(fresh(), text);
    expect(p.errors).toEqual([]);
    expect(p.items).toEqual([
      { id: '红向日葵', stage: 'plant', qty: 4 },
      { id: '黄向日葵', stage: 'seed', qty: 7 },
    ]);
    expect(p.total).toBe(11);
    expect(p.changes).toBe(2);

    const next = applyShare(fresh(), text);
    expect(qty(next, '红向日葵', 'plant')).toBe(4);
    expect(qty(next, '黄向日葵', 'seed')).toBe(7);
  });

  it('未知花名、未知阶段、非法数、多余内容按行列错且整码不入账', () => {
    const s = withStock([{ id: '黄向日葵', stage: 'plant', qty: 1 }]);
    const before = JSON.stringify(s);
    const text = code(
      '魔法花 花株 1',
      '红向日葵 幼苗 2',
      '红向日葵 花株 -1',
      '黄向日葵 种子 1 多余',
      '黄向日葵 种子 1000000',
      '黄向日葵 种子 1.5',
    );
    const p = previewShare(s, text);
    expect(p.items).toEqual([]);
    expect(p.fields).toEqual([]);
    expect(p.total).toBe(0);
    expect(p.changes).toBe(0);
    const joined = p.errors.join('\n');
    expect(joined).toContain('第 2 行');
    expect(joined).toContain('未知花名「魔法花」');
    expect(joined).toContain('第 3 行');
    expect(joined).toContain('未知阶段「幼苗」');
    expect(joined).toContain('第 4 行');
    expect(joined).toContain('数量「-1」非法');
    expect(joined).toContain('第 5 行');
    expect(joined).toContain('多余内容');
    expect(joined).toContain('第 6 行');
    expect(joined).toContain('超出范围');
    expect(joined).toContain('第 7 行');
    expect(joined).toContain('数量「1.5」非法');

    expect(() => applyShare(s, text)).toThrow();
    expect(JSON.stringify(s)).toBe(before);
  });

  it('重复花名阶段、额外 PF1/END 与空内容都严格拒绝，仅有田允许', () => {
    const dup = previewShare(fresh(), code('红向日葵 花株 1', '红向日葵 花株 1'));
    expect(dup.errors.join('')).toContain('重复');
    expect(dup.errors.join('')).toContain('第 3 行');

    const extraHead = previewShare(fresh(), code('PF1', '红向日葵 种子 1'));
    expect(extraHead.errors.join('')).toContain('第 2 行');
    expect(extraHead.errors.join('')).toContain('PF1');

    const extraEnd = previewShare(fresh(), code('红向日葵 种子 1', 'END', '红向日葵 花苞 1'));
    expect(extraEnd.errors.join('')).toContain('第 3 行');
    expect(extraEnd.errors.join('')).toContain('额外内容');

    const onlyField = previewShare(fresh(), code('田 东区 1 1 2 2'), []);
    expect(onlyField.errors).toEqual([]);
    expect(onlyField.fromCode).toBe(true);
    expect(onlyField.fields).toHaveLength(1);
    expect(onlyField.planted).toEqual([]);
    expect(onlyField.items).toEqual([]);

    const emptyBody = previewShare(fresh(), code());
    expect(emptyBody.errors.join('')).toContain('至少需要一行库存或田行');
  });

  it('空码、缺头尾、截断和代码块不完整都报中文错', () => {
    expect(previewShare(fresh(), ' \n\u3000\n').errors.join('')).toContain('为空');

    const noHead = previewShare(fresh(), '红向日葵 种子 1\nEND');
    expect(noHead.errors.join('')).toContain('首行必须是 PF1');

    const noEnd = previewShare(fresh(), 'PF1\n红向日葵 种子 1');
    expect(noEnd.errors.join('')).toContain('末行必须是 END');
    expect(noEnd.errors.join('')).toContain('截断');

    const openOnly = previewShare(fresh(), '```text\nPF1\n红向日葵 种子 1\nEND');
    expect(openOnly.errors.join('')).toContain('代码块未闭合');

    const trailing = previewShare(fresh(), '```text\nPF1\n红向日葵 种子 1\nEND\n```\n额外的话');
    expect(trailing.errors.length).toBeGreaterThan(0);

    const twoBlocks = previewShare(
      fresh(),
      '```\nPF1\n红向日葵 种子 1\nEND\n```\n```\nPF1\nEND\n```',
    );
    expect(twoBlocks.errors.join('')).toContain('代码块');
  });

  it('文本过长或行数过多有上限保护', () => {
    expect(previewShare(fresh(), 'x'.repeat(20001)).errors.join('')).toContain('过长');
    const manyLines = Array.from({ length: 401 }, () => 'x').join('\n');
    expect(previewShare(fresh(), manyLines).errors.join('')).toContain('行数过多');
  });

  it('previewShare 只读，不修改存档、草稿或返回的田被外部改动也不影响草稿', () => {
    const s = withStock([{ id: '红向日葵', stage: 'seed', qty: 3 }]);
    s.garden.fields = [{ id: 'f1', name: '东区', x: 1, y: 1, w: 2, h: 2, locked: true }];
    const draft: Field[] = draftFields.map((f) => ({ ...f }));
    const before = JSON.stringify(s);
    const draftBefore = JSON.stringify(draft);

    const setupText = code('田 南区 1 10 3 3', '红向日葵 花株 2');
    const blocked = previewShare(s, setupText, draft);
    expect(blocked.errors.length).toBeGreaterThan(0);

    const stockText = code('红向日葵 种子 1', '黄向日葵 花苞 2');
    const p = previewShare(s, stockText);
    expect(p.errors).toEqual([]);
    expect(JSON.stringify(s)).toBe(before);
    expect(JSON.stringify(draft)).toBe(draftBefore);

    const blank = fresh();
    const blankBefore = JSON.stringify(blank);
    const ok = previewShare(blank, setupText, draft);
    expect(ok.errors).toEqual([]);
    const renamed = ok.fields[0];
    if (renamed) renamed.name = '改名';
    expect(JSON.stringify(blank)).toBe(blankBefore);
    expect(JSON.stringify(draft)).toBe(draftBefore);
  });

  it('开局带田使用码内田、生成独立 id，并忽略无效草稿', () => {
    const text = code('田 东区 1 1 19 4', '田 南区 1 10 5 5', '红向日葵 花株 12');
    const p = previewShare(fresh(), text, draftFields);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(true);
    expect(p.items).toEqual([{ id: '红向日葵', stage: 'plant', qty: 12 }]);
    expect(p.fields.map((f) => [f.name, f.x, f.y, f.w, f.h, f.locked])).toEqual([
      ['东区', 1, 1, 19, 4, false],
      ['南区', 1, 10, 5, 5, false],
    ]);
    expect(new Set(p.fields.map((f) => f.id)).size).toBe(2);
    expect(p.fields.some((f) => f.id === 'draft-west')).toBe(false);

    const viaNull = previewShare(fresh(), text, null);
    expect(viaNull.errors).toEqual([]);
    expect(viaNull.fromCode).toBe(true);
    expect(viaNull.fields).toEqual(p.fields);

    const base = fresh();
    base.ready = true;
    const next = applyShare(base, text, draftFields);
    expect(next.garden.fields).toEqual(p.fields);
    expect(next.ready).toBe(true);
    expect(qty(next, '红向日葵', 'plant')).toBe(12);
    expect(next.garden.layout).toEqual({});
    expect(base.garden.fields).toEqual([]);
  });

  it('开局无田采用有效草稿，草稿无效且码内无田时报错', () => {
    const draft: Field[] = draftFields.map((f) => ({ ...f }));
    const text = code('红向日葵 花株 1');
    const p = previewShare(fresh(), text, draft);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(false);
    expect(p.fields).toEqual(draft);
    expect(p.fields[0]).not.toBe(draft[0]);

    const next = applyShare(fresh(), text, draft);
    expect(next.garden.fields).toEqual(draft);
    expect(qty(next, '红向日葵', 'plant')).toBe(1);

    const empty = previewShare(fresh(), text, []);
    expect(empty.errors).toEqual([]);
    expect(empty.fields).toEqual([]);

    const none = previewShare(fresh(), text, null);
    expect(none.errors.length).toBeGreaterThan(0);
    expect(none.errors.join('')).toContain('草稿');
    expect(() => applyShare(fresh(), text, null)).toThrow(/草稿/);
  });

  it('库存入口带田码替换未种花、无地形且无锁的空田并清空过期推荐', () => {
    const s = fresh();
    s.ready = true;
    s.garden.fields = [{ id: 'f-default', name: '默认田', x: 1, y: 1, w: 2, h: 2, locked: false }];
    s.plans = [{ name: '旧方案', layout: {}, groups: [], steps: [], warnings: [] }];
    s.checked = [0];
    const text = code('田 新区 3×2', '红向日葵 花株 1', '黄百合 花苗 2');

    const p = previewShare(s, text);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(true);
    expect(p.fields.map((f) => [f.name, f.x, f.y, f.w, f.h])).toEqual([['新区', 1, 1, 3, 2]]);
    expect(s.garden.fields[0]?.name).toBe('默认田');

    const setupPreview = previewShare(s, text, draftFields);
    expect(setupPreview.errors).toEqual([]);
    expect(setupPreview.fields).toEqual(p.fields);

    const next = applyShare(s, text);
    expect(next.ready).toBe(true);
    expect(next.garden.fields).toEqual(p.fields);
    expect(next.plans).toEqual([]);
    expect(next.checked).toEqual([]);
    expect(next.selected).toBe(0);
    expect(qty(next, '红向日葵', 'plant')).toBe(1);
    expect(qty(next, '黄百合', 'seedling')).toBe(2);
    expect(next.log).toHaveLength(1);
    expect(s.garden.fields[0]?.name).toBe('默认田');

    const again = applyShare(next, text);
    expect(again.log).toHaveLength(1);
    expect(qty(again, '红向日葵', 'plant')).toBe(1);
    expect(again.garden.fields).toEqual(p.fields);
  });

  it('库存入口无田码保留花田、布局、地形、锁定与 ready', () => {
    const s = fresh();
    s.ready = true;
    s.garden.fields = [{ id: 'f-east', name: '东区', x: 1, y: 1, w: 19, h: 4, locked: false }];
    s.garden.layout = { '3,3': { id: 'p1', stage: 'plant' } };
    s.garden.tiles = { '5,5': 'road' };
    s.garden.locks = ['5,5'];
    const stockCode = code('红向日葵 花株 2');
    const p = previewShare(s, stockCode);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(false);
    expect(p.fields).toEqual(s.garden.fields);
    expect(p.planted).toEqual([]);

    const next = applyShare(s, stockCode);
    expect(next.ready).toBe(true);
    expect(next.garden.fields).toEqual(s.garden.fields);
    expect(next.garden.layout).toEqual(s.garden.layout);
    expect(next.garden.tiles).toEqual(s.garden.tiles);
    expect(next.garden.locks).toEqual(s.garden.locks);
    expect(qty(next, '红向日葵', 'plant')).toBe(2);
  });

  it('带田码绝不能覆盖已有布局、地形、锁定或锁定花田', () => {
    const text = code('田 东区 1 1 19 4', '红向日葵 花株 1');
    const patches: Array<[string, (s: Save) => void]> = [
      [
        '布局',
        (s) => {
          s.garden.fields = [{ id: 'f0', name: '旧区', x: 50, y: 1, w: 2, h: 2, locked: false }];
          s.garden.layout = { '3,3': { id: 'p1', stage: 'plant' } };
        },
      ],
      [
        '地形',
        (s) => {
          s.garden.tiles = { '5,5': 'road' };
        },
      ],
      [
        '锁定',
        (s) => {
          s.garden.locks = ['5,5'];
        },
      ],
      [
        '锁定花田',
        (s) => {
          s.garden.fields = [{ id: 'f0', name: '旧区', x: 50, y: 1, w: 2, h: 2, locked: true }];
        },
      ],
      [
        '锁定用途',
        (s) => {
          s.garden.fields = [
            withLockedPurpose({ id: 'f0', name: '旧区', x: 50, y: 1, w: 2, h: 2, locked: false }),
          ];
        },
      ],
      [
        '手工policy',
        (s) => {
          s.garden.fields = [
            withPolicy({ id: 'f0', name: '旧区', x: 50, y: 1, w: 2, h: 2, locked: false }, false),
          ];
        },
      ],
    ];
    for (const [label, patch] of patches) {
      for (const draft of [undefined, null] as (Field[] | null | undefined)[]) {
        const s = fresh();
        patch(s);
        const before = JSON.stringify(s);
        const p = previewShare(s, text, draft);
        expect(p.errors.length, label).toBeGreaterThan(0);
        expect(p.errors.join(''), label).toContain('不能覆盖');
        expect(p.planted, label).toEqual([]);
        expect(() => applyShare(s, text, draft), label).toThrow();
        expect(JSON.stringify(s), label).toBe(before);
      }
    }
  });

  it('PF1带田完全匹配时保留手工policy，田形不一致则拒绝', () => {
    const s = fresh();
    s.garden.fields = [
      withPolicy({ id: 'keep', name: '东区', x: 1, y: 1, w: 4, h: 2, locked: false }, false),
    ];
    const before = JSON.stringify(s);
    const text = code('田 东区 1 1 4 2', '红向日葵 花株 2');
    const p = previewShare(s, text);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(true);
    expect(p.fields).toHaveLength(1);
    expect(p.fields[0]?.id).toBe('keep');
    expect((p.fields[0] as PolicyField).policy?.role).toBe('reserve');
    expect(JSON.stringify(s)).toBe(before);

    const next = applyShare(s, text);
    expect(next.garden.fields).toHaveLength(1);
    expect(next.garden.fields[0]?.id).toBe('keep');
    expect((next.garden.fields[0] as PolicyField).policy?.purposeLocked).toBe(false);
    expect(qty(next, '红向日葵', 'plant')).toBe(2);
    expect(next.garden.layout).toEqual({});

    const changed = code('田 东区 1 1 5 2', '红向日葵 花株 2');
    const p2 = previewShare(s, changed);
    expect(p2.errors.join('')).toContain('policy');
    expect(p2.errors.join('')).toContain('不能覆盖');
    expect(() => applyShare(s, changed)).toThrow(/policy/);
    expect(JSON.stringify(s)).toBe(before);
  });

  it('田行校验坐标、宽高、名称、重名、重叠、数量与格式', () => {
    const err = (...lines: string[]): string =>
      previewShare(fresh(), code(...lines, '红向日葵 种子 1'), []).errors.join('\n');

    expect(err('田 东区 0 1 2 2')).toContain('X 坐标');
    expect(err('田 东区 1 10000 2 2')).toContain('Y 坐标');
    expect(err('田 东区 1.5 1 2 2')).toContain('X 坐标');
    expect(err('田 东区 1 1 0 2')).toContain('宽');
    expect(err('田 东区 1 1 2 101')).toContain('高');
    expect(err('田 东区 1 1 101 2')).toContain('宽');
    expect(err('田 东区 0×2')).toContain('宽');
    expect(err('田 东区 2×0')).toContain('高');
    expect(err('田 东区 101×2')).toContain('宽');
    expect(err('田 东区 abc')).toContain('尺寸格式错误');
    expect(err('田 一二三四五六七八九十一二三四五六七八九十一二三四五 1 1 2 2')).toContain('长度');
    expect(err('田 东区 1 1 2 2', '田 东区 10 10 2 2')).toContain('重复');
    expect(err('田 东区 1 1 4 4', '田 西区 4 4 2 2')).toContain('重叠');
    expect(err('田 东区 1 1 2 2 多余')).toContain('格式错误');
    expect(err('田 东 区 1 1 2 2')).toContain('格式错误');
    const nine = Array.from({ length: 9 }, (_, i) => `田 田${i + 1} ${1 + i * 2} 1 1 1`);
    expect(err(...nine)).toContain('最多 8 块');
    expect(err('田 东区 1 1 2 2', '田 西区 3 1 2 2')).toBe('');
    expect(err('田 东区 19×4')).toBe('');
  });

  it('四阶段支持花苗，库存行兼容紧凑写法 ×、x、* 且按绝对值覆盖', () => {
    const spaced = previewShare(fresh(), code('黄百合 花苗 1', '红向日葵 花苗 2'));
    expect(spaced.errors).toEqual([]);
    expect(spaced.items).toEqual([
      { id: '黄百合', stage: 'seedling', qty: 1 },
      { id: '红向日葵', stage: 'seedling', qty: 2 },
    ]);

    const variants: Array<[string, string, Item['stage'], number]> = [
      ['黄百合花苗×1', '黄百合', 'seedling', 1],
      ['红向日葵花苗x3', '红向日葵', 'seedling', 3],
      ['黄百合花苗*4', '黄百合', 'seedling', 4],
      ['红向日葵花株X2', '红向日葵', 'plant', 2],
    ];
    for (const [line, id, stage, count] of variants) {
      const p = previewShare(fresh(), code(line));
      expect(p.errors, line).toEqual([]);
      expect(p.items, line).toEqual([{ id, stage, qty: count }]);
    }

    const dup = previewShare(fresh(), code('黄百合 花苗 1', '黄百合花苗×1'));
    expect(dup.errors.join('')).toContain('重复的库存行');
    expect(dup.errors.join('')).toContain('第 3 行');
    expect(dup.items).toEqual([]);

    const noSign = previewShare(fresh(), code('黄百合花苗1'));
    expect(noSign.errors.length).toBeGreaterThan(0);

    const once = applyShare(fresh(), code('黄百合花苗×1'));
    expect(qty(once, '黄百合', 'seedling')).toBe(1);
    expect(once.garden.album).toContain('黄百合');
    expect(exportShare(once)).toBe(['PF1', '黄百合 花苗 1', 'END'].join('\n'));

    const twice = applyShare(once, code('黄百合 花苗 5'));
    expect(qty(twice, '黄百合', 'seedling')).toBe(5);
    expect(twice.log).toHaveLength(2);
    expect(twice.log[1]?.delta).toBe(4);
    expect(exportShare(twice)).toBe(['PF1', '黄百合 花苗 5', 'END'].join('\n'));
  });

  it('田简写按输入顺序自动纵排，尺寸独立，支持宽×高与宽 高', () => {
    const text = code(
      '田 东区 4×2',
      '田 西区 2 3',
      '田 南区 5×1',
      '田 北区 1 20 2 2',
      '田 中区 3×2',
      '红向日葵 种子 1',
    );
    const p = previewShare(fresh(), text, []);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(true);
    expect(p.fields.map((f) => [f.name, f.x, f.y, f.w, f.h])).toEqual([
      ['东区', 1, 1, 4, 2],
      ['西区', 1, 5, 2, 3],
      ['南区', 1, 10, 5, 1],
      ['北区', 1, 20, 2, 2],
      ['中区', 1, 24, 3, 2],
    ]);
    expect(new Set(p.fields.map((f) => f.id)).size).toBe(5);
    expect(p.planted).toEqual([]);

    const next = applyShare(fresh(), text, []);
    expect(next.garden.fields).toEqual(p.fields);
    expect(next.plans).toEqual([]);
    expect(qty(next, '红向日葵', 'seed')).toBe(1);
  });

  it('带田码只显式创建空田并绝对覆盖库存，绝不铺花或写入已种', () => {
    const text = code(
      '田 东区 6×3',
      '田 西区 4×2',
      '田 南区 2×2',
      '红向日葵 花株 5',
      '黄百合 花苗 2',
    );
    const empty = fresh();
    const p = previewShare(empty, text);
    expect(p.errors).toEqual([]);
    expect(p.fromCode).toBe(true);
    expect(p.fields.map((f) => [f.name, f.x, f.y, f.w, f.h])).toEqual([
      ['东区', 1, 1, 6, 3],
      ['西区', 1, 6, 4, 2],
      ['南区', 1, 10, 2, 2],
    ]);
    expect(p.items).toEqual([
      { id: '红向日葵', stage: 'plant', qty: 5 },
      { id: '黄百合', stage: 'seedling', qty: 2 },
    ]);
    expect(p.planted).toEqual([]);
    expect(p.total).toBe(7);
    expect(p.changes).toBe(2);
    expect(empty.garden.stock).toEqual({});
    expect(empty.garden.layout).toEqual({});

    const next = applyShare(empty, text);
    expect(next.garden.fields).toEqual(p.fields);
    expect(next.garden.layout).toEqual({});
    expect(qty(next, '红向日葵', 'plant')).toBe(5);
    expect(qty(next, '黄百合', 'seedling')).toBe(2);
    expect(next.log).toHaveLength(1);

    const repeatedPreview = previewShare(next, text);
    expect(repeatedPreview.errors).toEqual([]);
    expect(repeatedPreview.fromCode).toBe(true);
    expect(repeatedPreview.changes).toBe(0);
    const repeated = applyShare(next, text);
    expect(repeated.garden.layout).toEqual({});
    expect(qty(repeated, '红向日葵', 'plant')).toBe(5);
    expect(qty(repeated, '黄百合', 'seedling')).toBe(2);
    expect(repeated.log).toHaveLength(1);
    expect(repeated.garden.fields).toEqual(p.fields);

    const occupied = fresh();
    occupied.garden.fields = [{ id: 'f-real', name: '东区', x: 1, y: 1, w: 6, h: 3, locked: false }];
    occupied.garden.layout = { '2,2': { id: '红向日葵', stage: 'plant' } };
    const occupiedBefore = JSON.stringify(occupied);
    expect(previewShare(occupied, text).errors.join('')).toContain('不能覆盖');
    expect(() => applyShare(occupied, text)).toThrow(/不能覆盖/);
    expect(JSON.stringify(occupied)).toBe(occupiedBefore);
  });

  it('允许仅有田：只建空田，不改背包、不写日志、不改布局并清空推荐', () => {
    const s = fresh();
    s.ready = true;
    s.selected = 1;
    s.garden.stock = {
      红向日葵: { seed: 3, seedling: 0, bud: 0, plant: 0 },
      紫罗兰: { seed: 0, seedling: 5, bud: 0, plant: 0 },
    };
    s.garden.fields = [{ id: 'old', name: '旧区', x: 1, y: 1, w: 2, h: 2, locked: false }];
    s.plans = [{ name: '旧方案', layout: {}, groups: [], steps: [], warnings: [] }];
    s.checked = [0];

    const fieldsOnly = code('田 东区 3×2');
    const pOnly = previewShare(s, fieldsOnly);
    expect(pOnly.errors).toEqual([]);
    expect(pOnly.fromCode).toBe(true);
    expect(pOnly.items).toEqual([]);
    expect(pOnly.total).toBe(0);
    expect(pOnly.changes).toBe(0);
    expect(pOnly.planted).toEqual([]);

    const only = applyShare(s, fieldsOnly);
    expect(only.garden.fields.map((f) => f.name)).toEqual(['东区']);
    expect(only.ready).toBe(true);
    expect(only.plans).toEqual([]);
    expect(only.checked).toEqual([]);
    expect(only.selected).toBe(0);
    expect(only.log).toHaveLength(0);
    expect(only.garden.layout).toEqual({});
    expect(qty(only, '红向日葵', 'seed')).toBe(3);
    expect(qty(only, '紫罗兰', 'seedling')).toBe(5);
  });

  it('旧已种无坐标行被明确拒绝，不铺花、不计背包且整码不入账', () => {
    const s = fresh();
    s.garden.fields = [{ id: 'f1', name: '东区', x: 1, y: 1, w: 6, h: 3, locked: false }];
    s.garden.layout = { '2,2': { id: '紫罗兰', stage: 'bud' } };
    const before = JSON.stringify(s);
    const text = code(
      '田 东区 6×3',
      '已种 东区 红向日葵 花株 2',
      '已种 西区 黄百合 花苗 3',
      '白雏菊 种子 1',
    );
    const p = previewShare(s, text);
    const joined = p.errors.join('\n');
    expect(joined).toContain('已种');
    expect(joined).toContain('坐标');
    expect(joined).toContain('手工');
    expect(joined).toContain('JSON');
    expect(joined).toContain('普通库存行');
    expect(joined).toContain('第 3 行');
    expect(joined).toContain('第 4 行');
    expect(p.errors.length).toBeGreaterThanOrEqual(2);
    expect(p.items).toEqual([]);
    expect(p.fields).toEqual([]);
    expect(p.planted).toEqual([]);
    expect(p.total).toBe(0);
    expect(p.changes).toBe(0);
    expect(() => applyShare(s, text)).toThrow(/已种/);
    expect(JSON.stringify(s)).toBe(before);

    const only = previewShare(fresh(), code('已种 东区 红向日葵 花株 2'));
    expect(only.errors.join('')).toContain('已种');
    expect(only.errors.join('')).not.toContain('至少需要一行');
    expect(only.planted).toEqual([]);
    expect(only.items).toEqual([]);
  });

  it('sharePrompt 列出全部标准花名和规则，并区分是否允许花田', () => {
    const open = sharePrompt(true);
    const stockOnly = sharePrompt(false);
    for (const f of flowers) {
      expect(open).toContain(f.id);
      expect(stockOnly).toContain(f.id);
    }
    expect(open).toContain('PF1');
    expect(open).toContain('END');
    expect(open).toContain('花田（可选，仅显式创建空田）');
    expect(open).toContain('三块不同尺寸田的示范');
    expect(open).toContain('田 东区 1 1 19 4');
    expect(open).toContain('田 西区 4×2');
    expect(open).toContain('田 南区 2×2');
    expect(open).toContain('有几块就分别写几行田');
    expect(open).toContain('尺寸未知的花田不要编造');
    expect(open).toContain('田行只用于显式创建空花田');
    expect(open).toContain('不会铺花');
    expect(open).toContain('不要输出“已种”行');
    expect(open).toContain('手工');
    expect(open).toContain('JSON');
    expect(open).toContain('普通库存行');
    expect(open).not.toContain('已种 东区 红向日葵 花株 2');
    expect(open).not.toContain('已种 西区 黄百合 花苗 3');
    expect(open).not.toContain('按从左到右');
    expect(open).toContain('花苗不要漏');
    expect(stockOnly).not.toContain('田 东区 1 1 19 4');
    expect(stockOnly).not.toContain('已种');
    expect(stockOnly).not.toContain('宽×高');
    expect(stockOnly).toContain('只整理库存');
    expect(stockOnly).toContain('不要输出任何花田行');
    expect(stockOnly).toContain('花苗不要漏');
    expect(open).not.toBe(stockOnly);

    for (const text of [open, stockOnly]) {
      expect(text).toContain('最新');
      expect(text).toContain('不要累计');
      expect(text).toContain('已经种下');
      expect(text).toContain('待确认');
      expect(text).toContain('不要写进码中');
      expect(text).toContain('单个');
      expect(text).toContain('种子');
      expect(text).toContain('花苗');
      expect(text).toContain('花苞');
      expect(text).toContain('花株');
    }
  });
});
