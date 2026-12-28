import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCAN_HOTKEY,
  applyScanPage,
  createScanSession,
  getScanPreview,
  hotkeyFromKeyboard,
  normalizeHotkey,
  parseScanPage,
  parseWorkerEvent,
  scanWriteLabel,
  type ScanCard,
  type ScanPage,
} from '../src/flowerScan';
import type { Stock } from '../src/model';

const A = '白百合';
const B = '黄百合';
const C = '灿黄百合';
const D = '青百合';
const E = '紫霞百合';
const PETUNIA = '白矮牵牛';

function page(left: number, right: number, cards: ScanCard[], unidentified = 0): ScanPage {
  const parsed = parseScanPage({ progress: { left, right }, cards, unidentified });
  if (!parsed) throw new Error('test page did not parse');
  return parsed;
}

function card(flower: string, stage: 'bud' | 'plant', count: number | null): ScanCard {
  return { flower, stage, count };
}

describe('模式一快捷键规范化', () => {
  it('规范化并保持默认 Ctrl+Alt+H', () => {
    expect(DEFAULT_SCAN_HOTKEY).toBe('Ctrl+Alt+H');
    expect(normalizeHotkey('ctrl+alt+h')).toBe('Ctrl+Alt+H');
    expect(normalizeHotkey('H + alt + Ctrl')).toBe('Ctrl+Alt+H');
    expect(normalizeHotkey('Alt+F8')).toBe('Alt+F8');
    expect(normalizeHotkey('Shift+Win+C')).toBe('Shift+Win+C');
  });

  it('拒绝无修饰键或非法主键', () => {
    expect(normalizeHotkey('H+C')).toBeNull();
    expect(normalizeHotkey('Ctrl+Alt')).toBeNull();
    expect(normalizeHotkey('Ctrl+Alt+HH')).toBeNull();
    expect(normalizeHotkey('Ctrl+Alt+Delete')).toBeNull();
    expect(normalizeHotkey('Ctrl+Alt+F13')).toBeNull();
    expect(normalizeHotkey(null)).toBeNull();
  });

  it('从键盘事件录制修饰键加主键，拒绝裸按键', () => {
    expect(
      hotkeyFromKeyboard({ ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, code: 'KeyH' }),
    ).toBe('Ctrl+Alt+H');
    expect(
      hotkeyFromKeyboard({ ctrlKey: true, altKey: false, shiftKey: true, metaKey: false, code: 'Digit7' }),
    ).toBe('Ctrl+Shift+7');
    expect(
      hotkeyFromKeyboard({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, code: 'KeyH' }),
    ).toBeNull();
  });
});

describe('worker 事件和页面校验', () => {
  it('解析页面并计算未读清和端点', () => {
    const parsed = parseScanPage({
      progress: { left: 35, right: 400 },
      cards: [card(A, 'plant', 4), card(B, 'bud', null)],
      unidentified: 2,
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.progress.atLeft).toBe(true);
    expect(parsed?.progress.atRight).toBe(false);
    expect(parsed?.unreadable).toBe(3);
    expect(parsed?.recognizedCards).toBe(2);
  });

  it('拒绝结构异常的页面与无效事件', () => {
    expect(parseScanPage(null)).toBeNull();
    expect(parseScanPage({ progress: { left: 35, right: 400 }, cards: {}, unidentified: 0 })).toBeNull();
    expect(parseScanPage({ progress: { left: 35, right: 400 }, cards: [{ flower: A, stage: 'seed', count: 1 }], unidentified: 0 })).toBeNull();
    expect(parseScanPage({ progress: { left: 35, right: 400 }, cards: [{ flower: A, stage: 'bud', count: 0 }], unidentified: 0 })).toBeNull();
    expect(parseScanPage({ progress: { left: 35, right: 400 }, cards: [], unidentified: -1 })).toBeNull();
    expect(parseWorkerEvent({ event: 'error', code: 'x', message: '出错了', fatal: true })).toEqual({
      event: 'error', code: 'x', message: '出错了', fatal: true,
    });
    expect(parseWorkerEvent({ event: 'armed', hotkey: 'ctrl+alt+h' })).toEqual({ event: 'armed', hotkey: 'Ctrl+Alt+H' });
    expect(parseWorkerEvent({ event: 'unknown' })).toBeNull();
    expect(parseWorkerEvent({ event: 'error', code: 1 })).toBeNull();
  });
  it('拒绝空页、越界进度及单页端点矛盾', () => {
    const valid = { left: 0, right: 1280, singlePage: true };
    for (const progress of [{ ...valid, right: 9999 }, { ...valid, left: 300, right: 400 },
      { ...valid, atRight: false }, { ...valid, width: 1920 }, { left: 20.1, right: 500 },
      { left: 100, right: 100 }, { left: 300, right: 400, atLeft: true }]) {
      expect(parseWorkerEvent({ event: 'page', page: { progress, cards: [card(A, 'bud', 1)], unidentified: 0 } })).toBeNull();
    }
    expect(parseScanPage({ progress: valid, cards: [], unidentified: 0 })).toBeNull();
  });
});

describe('模式一会话：从左到右的手动翻页', () => {
  it('单页缺少可靠数量或多页中途丢失进度条时禁止完成', () => {
    const session = createScanSession(DEFAULT_SCAN_HOTKEY);
    const single = page(0, 1280, [card(A, 'plant', null)]);
    single.progress.singlePage = true;
    expect(applyScanPage(session, single).status).toBe('rejected');
    const first = applyScanPage(session, page(35, 410, [card(A, 'plant', 4)])).session;
    single.cards = [card(A, 'plant', 4)];
    expect(applyScanPage(first, single).status).toBe('rejected');
    expect(applyScanPage(first, page(36, 409, single.cards)).status).toBe('duplicate');
  });

  it('手动改过的同色同阶段优先，识图仍可补入另一阶段', () => {
    const only = page(35, 1245, [card(A, 'plant', 1), card(A, 'bud', 3)]);
    const result = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), only);
    const preview = getScanPreview({}, result.session, new Set([A + '|plant']));
    expect(preview.items).toEqual([{ id: A, stage: 'bud', qty: 3 }]);
  });

  it('第一页必须在最左端', () => {
    const session = createScanSession(DEFAULT_SCAN_HOTKEY);
    const mid = page(200, 600, [card(A, 'plant', 4)]);
    const result = applyScanPage(session, mid);
    expect(result.status).toBe('rejected');
    expect(result.message).toContain('最左页');
    expect(result.session).toBe(session);
  });

  it('接受最左页；同一页重复按是幂等的，不重复累加', () => {
    const first = page(35, 400, [card(A, 'plant', 12), card(A, 'bud', 4), card(B, 'plant', 7)]);
    const r1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first);
    expect(r1.status).toBe('accepted');
    expect(r1.session.pages).toBe(1);
    expect(r1.session.complete).toBe(false);
    expect(Object.keys(r1.session.observations)).toHaveLength(3);
    const r2 = applyScanPage(r1.session, first);
    expect(r2.status).toBe('duplicate');
    expect(r2.session.pages).toBe(1);
    expect(r2.session.observations).toEqual(r1.session.observations);
    expect(r2.message).toContain('已经识别过');
  });

  it('向右翻页要求与上一页有重叠，重叠旧读数不重复计数', () => {
    const first = page(35, 400, [card(A, 'plant', 12), card(B, 'plant', 7)]);
    const s1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const skipped = page(260, 700, [card(C, 'plant', 5), card(D, 'plant', 3)]);
    const rejected = applyScanPage(s1, skipped);
    expect(rejected.status).toBe('rejected');
    expect(rejected.message).toContain('重叠');
    expect(rejected.session).toBe(s1);

    const second = page(260, 700, [card(B, 'plant', 7), card(B, 'bud', 3), card(C, 'plant', 5)]);
    const accepted = applyScanPage(s1, second);
    expect(accepted.status).toBe('accepted');
    expect(accepted.session.pages).toBe(2);
    expect(accepted.session.observations[`${B}|plant`].count).toBe(7);
    expect(Object.keys(accepted.session.observations)).toHaveLength(4);
  });

  it('拒绝倒退或同一进度但内容变化', () => {
    const first = page(35, 400, [card(A, 'plant', 12), card(B, 'plant', 7)]);
    const s1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const backward = applyScanPage(s1, page(30, 398, [card(A, 'plant', 12)]));
    expect(backward.status).toBe('rejected');
    expect(backward.message).toContain('向右推进');

    const sameProgressDifferent = applyScanPage(s1, page(35, 400, [card(A, 'plant', 12), card(B, 'plant', 8)]));
    expect(sameProgressDifferent.status).toBe('rejected');
    expect(sameProgressDifferent.message).toContain('不一致');
  });

  it('同花色同阶段两次可靠读数冲突时拒绝并入', () => {
    const first = page(35, 400, [card(A, 'plant', 12), card(B, 'plant', 7)]);
    const s1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const conflict = applyScanPage(
      s1,
      page(260, 700, [card(B, 'plant', 8), card(C, 'plant', 5)]),
    );
    expect(conflict.status).toBe('rejected');
    expect(conflict.message).toContain('两次读数不一致');
    expect(conflict.message).toContain('7 → 8');
    expect(conflict.session).toBe(s1);
  });

  it('未读清不猜测：暂不更新该花色，之后读到可靠值可解除', () => {
    const first = page(35, 400, [card(A, 'plant', 12), card(B, 'plant', 7)]);
    const s1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const secondRaw = { progress: { left: 260, right: 700 }, cards: [card(B, 'plant', 7), card(C, 'plant', null)], unidentified: 0 };
    const second = parseScanPage(secondRaw)!;
    const accepted = applyScanPage(s1, second);
    expect(accepted.status).toBe('accepted');
    expect(accepted.session.uncertainKeys).toEqual([`${C}|plant`]);
    expect(accepted.session.unreadableCards).toBe(1);
    expect(accepted.session.observations[`${C}|plant`]).toBeUndefined();
    expect(accepted.message).toContain('未读清');

    const last = page(500, 1245, [card(B, 'plant', 7), card(C, 'plant', 5), card(C, 'bud', 2)]);
    const resolved = applyScanPage(accepted.session, last);
    expect(resolved.status).toBe('accepted');
    expect(resolved.session.complete).toBe(true);
    expect(resolved.session.uncertainKeys).toEqual([]);
    expect(resolved.session.observations[`${C}|plant`].count).toBe(5);
  });

  it('未识别的矮牵牛不影响 PF 库存，但会被记录为忽略', () => {
    const first = page(35, 400, [card(A, 'plant', 12)]);
    const s1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const second = page(260, 700, [
      card(A, 'plant', 12),
      card(PETUNIA, 'plant', 6),
      card(PETUNIA, 'bud', 3),
    ]);
    const accepted = applyScanPage(s1, second);
    expect(accepted.status).toBe('accepted');
    expect(accepted.session.observations[`${PETUNIA}|plant`]).toBeUndefined();
    expect(accepted.session.unsupported).toEqual([PETUNIA]);
    expect(accepted.session.unsupportedCards).toBe(2);
    expect(Object.keys(accepted.session.observations)).toHaveLength(1);
  });

  it('最右页后完成；再按快捷键不再并入', () => {
    const first = page(35, 400, [card(A, 'plant', 12), card(B, 'plant', 7)]);
    const s1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const last = page(500, 1245, [card(B, 'plant', 7), card(C, 'plant', 5), card(E, 'bud', 1)]);
    const done = applyScanPage(s1, last);
    expect(done.status).toBe('accepted');
    expect(done.session.complete).toBe(true);
    expect(done.message).toContain('采集完成');
    const after = applyScanPage(done.session, page(540, 1245, [card(C, 'plant', 5)]));
    expect(after.status).toBe('rejected');
    expect(after.message).toContain('已完成');
    expect(after.session).toBe(done.session);
  });

  it('单页库存同时在左右端时一页即完成', () => {
    const only = page(35, 1245, [card(A, 'plant', 3)]);
    const result = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), only);
    expect(result.status).toBe('accepted');
    expect(result.session.complete).toBe(true);
    expect(result.session.pages).toBe(1);
  });

  it('花朵较少、没有滚动条的单页库存一次识别即完成', () => {
    const only = parseScanPage({
      progress: { left: 0, right: 1280, singlePage: true },
      cards: [card(A, 'plant', 3), card(A, 'bud', 1), card(B, 'plant', 2)],
      unidentified: 0,
    });
    expect(only).not.toBeNull();
    expect(only?.progress.singlePage).toBe(true);
    expect(only?.progress.atLeft).toBe(true);
    expect(only?.progress.atRight).toBe(true);
    const result = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), only!);
    expect(result.status).toBe('accepted');
    expect(result.session.complete).toBe(true);
    expect(result.session.pages).toBe(1);
    expect(result.session.observations[`${A}|plant`].count).toBe(3);
    // 即使进度数字看起来普通，没有 singlePage 标记时仍按正常页规则判断。
    const ordinaryMid = page(200, 600, [card(A, 'plant', 3)]);
    expect(ordinaryMid.progress.singlePage).toBe(false);
    expect(ordinaryMid.progress.atLeft).toBe(false);
  });
});

describe('模式一预览和写入差异', () => {
  const emptyRow = { seed: 0, seedling: 0, bud: 0, plant: 0 };

  it('只比较/写入花苞和花株，保留种子花苗与未读清花色', () => {
    const stock: Stock = {
      [A]: { ...emptyRow, seed: 9, seedling: 8, bud: 4, plant: 5 },
      [B]: { ...emptyRow, plant: 7 },
      [C]: { ...emptyRow, plant: 11 },
    };
    const first = page(35, 400, [card(A, 'plant', 12), card(A, 'bud', 4), card(B, 'plant', 7)]);
    const s1 = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const last = page(500, 1245, [
      card(B, 'plant', 7),
      card(C, 'plant', null),
      card(PETUNIA, 'plant', 6),
    ]);
    const done = applyScanPage(s1, last).session;
    const preview = getScanPreview(stock, done);
    expect(preview.changed).toEqual([
      { key: `${A}|plant`, flower: A, stage: 'plant', before: 5, after: 12, delta: 7 },
    ]);
    expect(preview.rows.map((row) => row.key)).toEqual([`${A}|plant`, `${A}|bud`, `${B}|plant`]);
    expect(preview.items).toEqual([
      { id: A, stage: 'plant', qty: 7 },
    ]);
    expect(preview.unresolved.map((row) => row.label)).toEqual([`${C}花株`]);
    expect(preview.unsupported).toEqual([PETUNIA]);
    expect(stock[A].seed).toBe(9);
    expect(stock[A].seedling).toBe(8);
    expect(stock[C].plant).toBe(11);
    expect(scanWriteLabel(preview)).toBe('识图盘点 更新 1 色 1 项');
  });

  it('多色同阶段与同色不同阶段的写入项彼此独立', () => {
    const stock: Stock = {
      [A]: { ...emptyRow, bud: 1, plant: 1 },
      [B]: { ...emptyRow, bud: 2, plant: 2 },
    };
    const first = page(35, 1245, [
      card(A, 'plant', 5), card(A, 'bud', 1), card(B, 'plant', 2), card(B, 'bud', 4),
    ]);
    const done = applyScanPage(createScanSession(DEFAULT_SCAN_HOTKEY), first).session;
    const preview = getScanPreview(stock, done);
    expect(preview.items).toEqual([
      { id: A, stage: 'plant', qty: 4 },
      { id: B, stage: 'bud', qty: 2 },
    ]);
    expect(scanWriteLabel(preview)).toBe('识图盘点 更新 2 色 2 项');
    // 输入库存不被修改
    expect(stock[A].plant).toBe(1);
    expect(stock[B].bud).toBe(2);
  });

  it('空会话没有变更', () => {
    const preview = getScanPreview({}, createScanSession(DEFAULT_SCAN_HOTKEY));
    expect(preview.rows).toEqual([]);
    expect(preview.items).toEqual([]);
    expect(preview.changed).toEqual([]);
  });
});
