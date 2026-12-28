/**
 * 模式一（手动翻页 + 快捷键）的纯函数：
 * - 校验识别进程事件、规范化快捷键
 * - 累积并验证逐页识别结果（起始页、连续性、重叠、重复、冲突）
 * - 计算待写入库存的差异（仅花苞/花株，种子与花苗不动）
 *
 * 本模块不访问 DOM、Tauri 或持久化，便于独立测试。
 */
import { flowers, resolveFlowerId, stages } from './data';
import type { Item, Stock } from './model';

export type ScanStage = 'bud' | 'plant';
export const DEFAULT_SCAN_HOTKEY = 'Ctrl+Alt+H';
export const LEFT_END = 39;
export const RIGHT_END = 1240;

const PF_FLOWER_IDS = new Set(flowers.map((flower) => flower.id));
const STAGE_KEYS: readonly ScanStage[] = ['plant', 'bud'];

export type ScanCard = {
  flower: string;
  stage: ScanStage;
  count: number | null;
};

export type ScanPage = {
  progress: {
    left: number;
    right: number;
    /** 花朵较少时游戏没有滚动条，整页既是起点也是终点。 */
    singlePage: boolean;
    atLeft: boolean;
    atRight: boolean;
  };
  cards: ScanCard[];
  unidentified: number;
  unreadable: number;
  recognizedCards: number;
  capture?: { width: number; height: number };
};

export type ScanObservation = {
  flower: string;
  stage: ScanStage;
  count: number;
};

export type ScanSession = {
  hotkey: string;
  pages: number;
  complete: boolean;
  /** key = `${flower}|${stage}`，值为可靠读到的数量；重复卡片不重复累加。 */
  observations: Record<string, ScanObservation>;
  /** 见过但数量未读清、且尚无可靠读数的键。 */
  uncertainKeys: string[];
  /** 未读清卡片出现次数（跨页重复的坏卡可能重复计）。 */
  unreadableCards: number;
  /** 识别到但不在 PF 图鉴内的花色名（目前是矮牵牛）。 */
  unsupported: string[];
  unsupportedCards: number;
  lastProgress: { left: number; right: number; singlePage: boolean } | null;
  lastPageSignature: string | null;
  lastIdentifiedKeys: string[];
};

export type ScanPageResult = {
  session: ScanSession;
  status: 'accepted' | 'duplicate' | 'rejected';
  message: string;
};

export type ScanPreviewRow = {
  key: string;
  flower: string;
  stage: ScanStage;
  before: number;
  after: number;
  delta: number;
};

export type ScanPreview = {
  rows: ScanPreviewRow[];
  items: Item[];
  changed: ScanPreviewRow[];
  unresolved: Array<{ key: string; flower: string; stage: ScanStage; label: string }>;
  unsupported: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function normalizeHotkey(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const parts = input
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2 || parts.length > 5) return null;
  const mods = new Set<string>();
  let mainKey: string | null = null;
  for (const part of parts) {
    const upper = part.toUpperCase();
    const alias: Record<string, string> = {
      CTRL: 'Ctrl',
      CONTROL: 'Ctrl',
      ALT: 'Alt',
      SHIFT: 'Shift',
      WIN: 'Win',
      META: 'Win',
      SUPER: 'Win',
    };
    if (alias[upper]) {
      mods.add(alias[upper]);
      continue;
    }
    if (mainKey !== null) return null;
    if (/^[A-Z]$/.test(upper) || /^[0-9]$/.test(upper)) mainKey = upper;
    else if (/^F([1-9]|1[0-2])$/.test(upper)) mainKey = upper;
    else return null;
  }
  if (!mainKey || mods.size === 0) return null;
  const ordered = ['Ctrl', 'Alt', 'Shift', 'Win'].filter((name) => mods.has(name));
  return [...ordered, mainKey].join('+');
}

export function hotkeyFromKeyboard(e: {
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  code: string;
}): string | null {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Win');
  if (mods.length === 0) return null;
  let key: string | null = null;
  let m = /^Key([A-Z])$/.exec(e.code);
  if (m) key = m[1];
  if (!key) {
    m = /^Digit([0-9])$/.exec(e.code);
    if (m) key = m[1];
  }
  if (!key) {
    m = /^F([1-9]|1[0-2])$/.exec(e.code);
    if (m) key = m[0];
  }
  return key ? normalizeHotkey([...mods, key].join('+')) : null;
}

/** 严格校验 worker 传入的一页，任何字段不合法都整页拒绝，不信任外部消息。 */
export function parseScanPage(value: unknown): ScanPage | null {
  if (!isRecord(value) || !isRecord(value.progress) || !Array.isArray(value.cards)) return null;
  const progress = value.progress;
  const left = progress.left;
  const right = progress.right;
  const singlePage = progress.singlePage === true;
  if (!isFiniteNumber(left) || !isFiniteNumber(right) || !Number.isInteger(left) || !Number.isInteger(right)
    || left < 0 || right > 1280 || right <= left || !value.cards.length) return null;
  if (progress.width !== undefined && progress.width !== 1280) return null;
  if (progress.singlePage !== undefined && typeof progress.singlePage !== 'boolean') return null;
  if (singlePage && (left !== 0 || right !== 1280)) return null;
  if (progress.atLeft !== undefined && progress.atLeft !== (left <= LEFT_END)) return null;
  if (progress.atRight !== undefined && progress.atRight !== (right >= RIGHT_END)) return null;
  const unidentified = value.unidentified;
  if (!Number.isSafeInteger(unidentified) || (unidentified as number) < 0) return null;
  const cards: ScanCard[] = [];
  for (const raw of value.cards) {
    if (!isRecord(raw)) return null;
    const flower = raw.flower;
    const stage = raw.stage;
    const count = raw.count;
    if (typeof flower !== 'string' || flower.trim() === '' || flower.length > 64) return null;
    if (stage !== 'bud' && stage !== 'plant') return null;
    if (count !== null) {
      if (!Number.isSafeInteger(count) || (count as number) <= 0) return null;
    }
    cards.push({ flower, stage, count: count as number | null });
  }
  if (singlePage && !cards.some((card) => card.count !== null)) return null;
  return {
    progress: {
      left,
      right,
      singlePage,
      atLeft: singlePage || left <= LEFT_END,
      atRight: singlePage || right >= RIGHT_END,
    },
    cards,
    unidentified: unidentified as number,
    unreadable: (unidentified as number) + cards.filter((card) => card.count === null).length,
    recognizedCards: cards.length,
    capture:
      isRecord(value.capture) &&
      Number.isSafeInteger(value.capture.width) &&
      Number.isSafeInteger(value.capture.height) &&
      (value.capture.width as number) > 0 &&
      (value.capture.height as number) > 0
        ? { width: value.capture.width as number, height: value.capture.height as number }
        : undefined,
  };
}

export function parseWorkerEvent(value: unknown): ScanWorkerEvent | null {
  if (!isRecord(value) || typeof value.event !== 'string') return null;
  switch (value.event) {
    case 'ready':
      return { event: 'ready' };
    case 'armed':
      return typeof value.hotkey === 'string'
        ? { event: 'armed', hotkey: normalizeHotkey(value.hotkey) ?? value.hotkey }
        : null;
    case 'triggered':
      return { event: 'triggered' };
    case 'disarmed':
      return { event: 'disarmed' };
    case 'pong':
      return { event: 'pong' };
    case 'page': {
      const page = parseScanPage(value.page);
      return page ? { event: 'page', page } : null;
    }
    case 'error':
      if (typeof value.code !== 'string' || typeof value.message !== 'string') return null;
      return { event: 'error', code: value.code, message: value.message, fatal: value.fatal === true };
    default:
      return null;
  }
}

export type ScanWorkerEvent =
  | { event: 'ready' }
  | { event: 'armed'; hotkey: string }
  | { event: 'triggered' }
  | { event: 'disarmed' }
  | { event: 'pong' }
  | { event: 'page'; page: unknown }
  | { event: 'error'; code: string; message: string; fatal: boolean };

export function createScanSession(hotkey: string): ScanSession {
  return {
    hotkey,
    pages: 0,
    complete: false,
    observations: {},
    uncertainKeys: [],
    unreadableCards: 0,
    unsupported: [],
    unsupportedCards: 0,
    lastProgress: null,
    lastPageSignature: null,
    lastIdentifiedKeys: [],
  };
}

function stageLabel(stage: ScanStage): string {
  return stages[stage];
}

function scanKey(flower: string, stage: ScanStage): string {
  return `${flower}|${stage}`;
}

function pageFingerprint(page: ScanPage): string {
  const cards = page.cards
    .map((card) => `${card.flower}:${card.stage}:${card.count ?? '?'}`)
    .sort()
    .join(',');
  return `${page.progress.singlePage}|${page.unidentified}|${cards}`;
}

function sameProgress(a: { left: number; right: number }, b: { left: number; right: number }): boolean {
  return Math.abs(a.left - b.left) <= 2 && Math.abs(a.right - b.right) <= 2;
}

function rejected(session: ScanSession, message: string): ScanPageResult {
  return { session, status: 'rejected', message };
}

/**
 * 将识别进程返回的一页并入会话。
 *
 * 模式一的方向固定为“最左页 → 逐页向右 → 最右页”。新页必须：
 * 1) 页面稳定（同一进度/内容重复按不重复计数；同进度不同内容拒绝）；
 * 2) 比上一页更靠右；
 * 3) 与上一页至少有一张相同的已识别花卡，防止一次翻过多页造成漏页；
 * 4) 与已有可靠读数不冲突（同花色同阶段必须数量一致）。
 * 未读清的卡不猜测，相关花色保留原库存并在预览中提示。
 */
export function applyScanPage(session: ScanSession, page: ScanPage): ScanPageResult {
  if (!parseScanPage(page) || (page.progress.singlePage && session.pages > 0)) {
    return rejected(session, '无法确认单页库存，请将鼠标移出花卡，等画面稳定后重试。');
  }
  const fingerprint = pageFingerprint(page);

  if (session.pages === 0) {
    if (!page.progress.atLeft) {
      return rejected(session, '请先把游戏里的花卉栏翻到最左页，再按快捷键识别第一页。');
    }
  } else {
    if (session.complete) {
      return rejected(session, '已到达最右页，本次采集已完成。请回客户端预览并写入库存。');
    }
    const last = session.lastProgress;
    if (!last || !session.lastPageSignature || session.lastIdentifiedKeys.length === 0) {
      return rejected(session, '本次会话状态异常，请放弃并重新开始采集。');
    }
    if (sameProgress(last, page.progress)) {
      if (fingerprint === session.lastPageSignature) {
        return {
          session,
          status: 'duplicate',
          message: '这一页已经识别过，请向右翻到下一页后再按快捷键。',
        };
      }
      return rejected(session, '这一页与上次识别结果不一致，请等页面稳定后再按一次；本次不计入。');
    }
    if (page.progress.left <= last.left + 2) {
      return rejected(session, '当前页没有向右推进（可能回退了），请翻回下一页后重试。');
    }
    const currentIdentified = page.cards.map((card) => scanKey(card.flower, card.stage));
    const previousIdentified = new Set(session.lastIdentifiedKeys);
    if (!currentIdentified.some((key) => previousIdentified.has(key))) {
      return rejected(
        session,
        '无法确认这一页与上一页有重叠（可能翻多了，或重叠区没有识别出花卡）。请翻回上一页后重试，或重新开始采集。',
      );
    }
  }

  const known = PF_FLOWER_IDS;
  const nextObservations: Record<string, ScanObservation> = { ...session.observations };
  const resolvedKeys = new Set<string>();
  const pageNullKeys = new Set<string>();
  const pageUnsupported = new Set<string>();
  let pageUnsupportedCards = 0;

  for (const card of page.cards) {
    const canon = resolveFlowerId(card.flower);
    if (!known.has(canon)) {
      pageUnsupported.add(card.flower);
      pageUnsupportedCards += 1;
      continue;
    }
    const key = scanKey(canon, card.stage);
    if (card.count === null) {
      pageNullKeys.add(key);
      continue;
    }
    const existing = nextObservations[key];
    if (existing && existing.count !== card.count) {
      return rejected(
        session,
        `「${canon}${stageLabel(card.stage)}」两次读数不一致（${existing.count} → ${card.count}）。请保持库存不变后重试；若库存已变化，请放弃并重新开始采集。`,
      );
    }
    // 同页里同一键若出现两次，上面已通过 nextObservations 的 existing 校验。
    nextObservations[key] = { flower: canon, stage: card.stage, count: card.count };
    resolvedKeys.add(key);
  }

  const uncertain = new Set(session.uncertainKeys);
  for (const key of resolvedKeys) uncertain.delete(key);
  for (const key of pageNullKeys) {
    if (!nextObservations[key]) uncertain.add(key);
  }

  const unsupportedSet = new Set(session.unsupported);
  for (const name of pageUnsupported) unsupportedSet.add(name);

  const accepted: ScanSession = {
    ...session,
    pages: session.pages + 1,
    complete: page.progress.atRight,
    observations: nextObservations,
    uncertainKeys: [...uncertain],
    unreadableCards: session.unreadableCards + page.unreadable,
    unsupported: [...unsupportedSet],
    unsupportedCards: session.unsupportedCards + pageUnsupportedCards,
    lastProgress: {
      left: page.progress.left,
      right: page.progress.right,
      singlePage: page.progress.singlePage,
    },
    lastPageSignature: fingerprint,
    lastIdentifiedKeys: page.cards.map((card) => scanKey(card.flower, card.stage)),
  };

  let message: string;
  if (accepted.complete) {
    message = page.progress.singlePage
      ? '单页库存识别完成。请回客户端核对并写入库存。'
      : `已读到最右页，采集完成（共 ${accepted.pages} 页）。请回客户端核对并写入库存。`;
  } else if (page.unreadable > 0) {
    message = `已记录第 ${accepted.pages} 页；本页有 ${page.unreadable} 张卡未读清，相关花色将保留原库存。请向右翻一页后再按快捷键。`;
  } else {
    message = `已记录第 ${accepted.pages} 页。请向右翻一页后再按快捷键。`;
  }
  return { session: accepted, status: 'accepted', message };
}

export function unresolvedUncertain(session: ScanSession): Array<{ key: string; flower: string; stage: ScanStage; label: string }> {
  return session.uncertainKeys
    .filter((key) => !session.observations[key])
    .map((key) => {
      const [flower, stage] = key.split('|');
      const safeStage: ScanStage = stage === 'bud' ? 'bud' : 'plant';
      return { key, flower, stage: safeStage, label: `${flower}${stageLabel(safeStage)}` };
    });
}

/** 计算预览与写入差异。只读入参，不修改库存或会话。 */
export function getScanPreview(stock: Stock, session: ScanSession, protectedKeys?: ReadonlySet<string>): ScanPreview {
  const flowerOrder = new Map(flowers.map((flower, index) => [flower.id, index]));
  const stageOrder = new Map(STAGE_KEYS.map((stage, index) => [stage, index]));
  const rows: ScanPreviewRow[] = Object.entries(session.observations)
    .filter(([key]) => !protectedKeys?.has(key))
    .map(([key, observation]) => {
      const before = stock[observation.flower]?.[observation.stage] ?? 0;
      return {
        key,
        flower: observation.flower,
        stage: observation.stage,
        before,
        after: observation.count,
        delta: observation.count - before,
      };
    })
    .sort((a, b) =>
      (flowerOrder.get(a.flower) ?? Number.MAX_SAFE_INTEGER) - (flowerOrder.get(b.flower) ?? Number.MAX_SAFE_INTEGER) ||
      (stageOrder.get(a.stage) ?? 0) - (stageOrder.get(b.stage) ?? 0),
    );
  const items: Item[] = rows
    .filter((row) => row.delta !== 0)
    .map((row) => ({ id: row.flower, stage: row.stage, qty: row.delta }));
  return {
    rows,
    items,
    changed: rows.filter((row) => row.delta !== 0),
    unresolved: unresolvedUncertain(session),
    unsupported: session.unsupported,
  };
}

/** 写入本地库存前的盘点日志文案；数量差异由 record() 统一处理。 */
export function scanWriteLabel(preview: ScanPreview): string {
  const colors = new Set(preview.changed.map((row) => row.flower)).size;
  return `识图盘点 更新 ${colors} 色 ${preview.items.length} 项`;
}
