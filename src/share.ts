import { flowers, resolveFlowerId } from './data';
import type { Field, Item, Save, Stage, Stock } from './model';
import { record } from './store';

const MAX_TEXT = 20000;
const MAX_LINES = 400;
const MAX_REPORT = 30;
const MAX_QTY = 999999;
const MAX_FIELDS = 8;
const MAX_COORD = 9999;
const MAX_FIELD_NAME = 24;
const MAX_WIDTH = 100;

const STAGE_ORDER: readonly Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const STAGE_BY_LABEL = new Map<string, Stage>([
  ['种子', 'seed'],
  ['花苗', 'seedling'],
  ['花苞', 'bud'],
  ['花株', 'plant'],
]);
const STAGE_LABELS = new Map<string, string>([
  ['seed', '种子'],
  ['seedling', '花苗'],
  ['bud', '花苞'],
  ['plant', '花株'],
]);
const FLOWER_IDS: ReadonlySet<string> = new Set(flowers.map((f) => f.id));
const FENCE_LINE = /^(`{3,}|~{3,})/;

export type SharePreview = {
  items: Item[];
  fields: Field[];
  fromCode: boolean;
  errors: string[];
  total: number;
  changes: number;
  planted: { field: string; id: string; stage: Stage; qty: number }[];
};

type SourceLine = { text: string; line: number };

type ParsedFieldLine = {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  line: number;
};

type ParseResult = {
  items: Item[];
  fields: ParsedFieldLine[];
  errors: string[];
};

function isStage(value: string): value is Stage {
  return value === 'seed' || value === 'seedling' || value === 'bud' || value === 'plant';
}

function stageLabel(stage: Stage): string {
  return STAGE_LABELS.get(stage) ?? stage;
}

function limitErrors(errors: string[]): string[] {
  if (errors.length <= MAX_REPORT) return errors;
  return [...errors.slice(0, MAX_REPORT), `……另有 ${errors.length - MAX_REPORT} 处错误未列出`];
}

function integerOf(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function isClosingFence(text: string, mark: string): boolean {
  const ch = mark.charAt(0);
  if (text.length < mark.length) return false;
  for (const c of text) {
    if (c !== ch) return false;
  }
  return true;
}

function extractLines(text: string): { rows: SourceLine[]; errors: string[] } {
  if (text.length > MAX_TEXT) {
    return { rows: [], errors: [`分享码过长（最多 ${MAX_TEXT} 个字符）`] };
  }
  const normalized = text.replace(/\r\n?/g, '\n').replace(/[\u3000\t]/g, ' ');
  const rawLines = normalized.split('\n');
  if (rawLines.length > MAX_LINES) {
    return { rows: [], errors: [`分享码行数过多（最多 ${MAX_LINES} 行）`] };
  }
  const lines: SourceLine[] = rawLines.map((raw, index) => ({ text: raw.trim(), line: index + 1 }));
  const nonEmpty = lines.filter((line) => line.text !== '');
  if (nonEmpty.length === 0) return { rows: [], errors: ['分享码为空'] };

  const first = nonEmpty[0];
  const last = nonEmpty[nonEmpty.length - 1];
  if (!first || !last) return { rows: [], errors: ['分享码为空'] };

  const open = /^(`{3,}|~{3,})(.*)$/.exec(first.text);
  if (open) {
    const mark = open[1] ?? '```';
    const info = open[2] ?? '';
    if (info.includes(mark.charAt(0))) {
      return { rows: [], errors: [`第 ${first.line} 行：代码块起始标记不合法`] };
    }
    if (first.line === last.line || !isClosingFence(last.text, mark)) {
      return {
        rows: [],
        errors: [
          `代码块未闭合（可能被截断）：最后一行应为 ${mark} 结束代码块，且代码块外不能有其它内容`,
        ],
      };
    }
    const inner = nonEmpty.filter((line) => line.line > first.line && line.line < last.line);
    const innerFence = inner.find((line) => FENCE_LINE.test(line.text));
    if (innerFence) {
      return { rows: [], errors: [`第 ${innerFence.line} 行：只能包含一个代码块，代码块内不能有其它围栏标记`] };
    }
    if (inner.length === 0) return { rows: [], errors: ['分享码为空'] };
    return { rows: inner, errors: [] };
  }

  const strayFence = nonEmpty.find((line) => FENCE_LINE.test(line.text));
  if (strayFence) {
    return {
      rows: [],
      errors: [`第 ${strayFence.line} 行：代码块标记不完整；请用单个完整的 Markdown 代码块包裹，或直接输出纯文本码`],
    };
  }
  return { rows: nonEmpty, errors: [] };
}

function parseShare(text: string): ParseResult {
  const extracted = extractLines(text);
  if (extracted.errors.length > 0) return { items: [], fields: [], errors: extracted.errors };

  const rows = extracted.rows;
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return { items: [], fields: [], errors: ['分享码为空'] };

  const errors: string[] = [];
  const items: Item[] = [];
  const fields: ParsedFieldLine[] = [];
  const seenItems = new Set<string>();
  const seenNames = new Set<string>();
  let stockLines = 0;
  let fieldLines = 0;
  let plantedLines = 0;
  let maxBottom = 0;

  if (first.text !== 'PF1') errors.push(`第 ${first.line} 行：首行必须是 PF1`);
  if (last.text !== 'END') {
    errors.push(`第 ${last.line} 行：末行必须是 END（分享码可能被截断或末尾有多余内容）`);
  }

  for (const row of rows.slice(1, rows.length - 1)) {
    const parts = row.text.split(/\s+/);
    const head = parts[0] ?? '';

    if (head === 'PF1') {
      errors.push(`第 ${row.line} 行：PF1 只能作为首行出现，不能有额外内容`);
      continue;
    }
    if (head === 'END') {
      errors.push(`第 ${row.line} 行：END 只能作为末行出现，其后不能有额外内容`);
      continue;
    }

    if (head === '已种') {
      plantedLines += 1;
      errors.push(
        `第 ${row.line} 行：旧「已种」行没有坐标，明确拒绝导入，绝不铺花或计入背包；实际布局须手工或通过 JSON 恢复；若这些数量属于背包库存，请改成普通库存行（普通行：花名 阶段 数量）`,
      );
      continue;
    }

    if (head === '田') {
      fieldLines += 1;
      if (fieldLines > MAX_FIELDS) {
        errors.push(`第 ${row.line} 行：田最多 ${MAX_FIELDS} 块`);
        continue;
      }
      if (parts.length !== 3 && parts.length !== 4 && parts.length !== 6) {
        errors.push(
          `第 ${row.line} 行：田行格式错误，应为「田 名称 宽 高」「田 名称 宽×高」或「田 名称 X Y 宽 高」，名称不能含空格且不能有多余内容`,
        );
        continue;
      }

      const name = parts[1] ?? '';
      let ok = true;
      const nameLen = Array.from(name).length;
      if (nameLen < 1 || nameLen > MAX_FIELD_NAME) {
        errors.push(`第 ${row.line} 行：田名「${name}」长度应为 1-${MAX_FIELD_NAME} 个字符`);
        ok = false;
      }
      if (seenNames.has(name)) {
        errors.push(`第 ${row.line} 行：田名「${name}」重复`);
        ok = false;
      } else {
        seenNames.add(name);
      }

      let x: number | null;
      let y: number | null;
      let w: number | null;
      let h: number | null;
      let short = false;
      if (parts.length === 6) {
        x = integerOf(parts[2] ?? '');
        y = integerOf(parts[3] ?? '');
        w = integerOf(parts[4] ?? '');
        h = integerOf(parts[5] ?? '');
        if (x === null || x < 1 || x > MAX_COORD) {
          errors.push(`第 ${row.line} 行：田「${name}」的 X 坐标必须是 1-${MAX_COORD} 的正整数`);
          ok = false;
        }
        if (y === null || y < 1 || y > MAX_COORD) {
          errors.push(`第 ${row.line} 行：田「${name}」的 Y 坐标必须是 1-${MAX_COORD} 的正整数`);
          ok = false;
        }
      } else if (parts.length === 4) {
        short = true;
        x = 1;
        y = 1;
        w = integerOf(parts[2] ?? '');
        h = integerOf(parts[3] ?? '');
      } else {
        short = true;
        x = 1;
        y = 1;
        const dim = /^([0-9]+)[×xX*]([0-9]+)$/.exec(parts[2] ?? '');
        if (!dim) {
          errors.push(`第 ${row.line} 行：田「${name}」尺寸格式错误，应为「宽×高」（如 6×3）`);
          continue;
        }
        w = integerOf(dim[1] ?? '');
        h = integerOf(dim[2] ?? '');
      }
      if (w === null || w < 1 || w > MAX_WIDTH) {
        errors.push(`第 ${row.line} 行：田「${name}」的宽必须是 1-${MAX_WIDTH} 的整数`);
        ok = false;
      }
      if (h === null || h < 1 || h > MAX_WIDTH) {
        errors.push(`第 ${row.line} 行：田「${name}」的高必须是 1-${MAX_WIDTH} 的整数`);
        ok = false;
      }
      if (!ok || x === null || y === null || w === null || h === null) continue;

      const fw = w;
      const fh = h;
      const fx = short ? 1 : x;
      const fy = short ? (fields.length === 0 ? 1 : maxBottom + 3) : y;
      const hits = fields.filter(
        (f) => fx < f.x + f.w && f.x < fx + fw && fy < f.y + f.h && f.y < fy + fh,
      );
      if (hits.length > 0) {
        errors.push(
          `第 ${row.line} 行：田「${name}」与田${hits.map((f) => `「${f.name}」`).join('、')}重叠`,
        );
        continue;
      }
      fields.push({ name, x: fx, y: fy, w: fw, h: fh, line: row.line });
      maxBottom = Math.max(maxBottom, fy + fh - 1);
      continue;
    }

    stockLines += 1;
    let rawName: string;
    let rawStage: string;
    let rawQty: string;
    if (parts.length === 3) {
      rawName = parts[0] ?? '';
      rawStage = parts[1] ?? '';
      rawQty = parts[2] ?? '';
    } else if (parts.length === 1) {
      const compact = /^(.+?)(种子|花苗|花苞|花株)[×xX*]([0-9]+)$/.exec(parts[0] ?? '');
      if (!compact) {
        errors.push(
          `第 ${row.line} 行：格式错误，应为「花名 阶段 数量」或「花名阶段×数量」（如 黄百合花苗×1），不能有多余内容`,
        );
        continue;
      }
      rawName = compact[1] ?? '';
      rawStage = compact[2] ?? '';
      rawQty = compact[3] ?? '';
    } else {
      errors.push(
        `第 ${row.line} 行：格式错误，应为「花名 阶段 数量」或「花名阶段×数量」（如 黄百合花苗×1），不能有多余内容`,
      );
      continue;
    }

    const id = resolveFlowerId(rawName);
    const nameOk = FLOWER_IDS.has(id);
    if (!nameOk) errors.push(`第 ${row.line} 行：未知花名「${rawName}」`);
    const stage = STAGE_BY_LABEL.get(rawStage);
    if (!stage) errors.push(`第 ${row.line} 行：未知阶段「${rawStage}」（仅支持 种子、花苗、花苞、花株）`);

    let duplicate = false;
    if (nameOk && stage) {
      const key = `${id} ${stage}`;
      if (seenItems.has(key)) {
        errors.push(
          `第 ${row.line} 行：重复的库存行「${rawName} ${rawStage}」，同一花名阶段只能出现一次`,
        );
        duplicate = true;
      } else {
        seenItems.add(key);
      }
    }

    const qty = integerOf(rawQty);
    let qtyOk = true;
    if (qty === null) {
      errors.push(`第 ${row.line} 行：数量「${rawQty}」非法，应为 0..${MAX_QTY} 的整数`);
      qtyOk = false;
    } else if (qty > MAX_QTY) {
      errors.push(`第 ${row.line} 行：数量 ${qty} 超出范围（0..${MAX_QTY}）`);
      qtyOk = false;
    }

    if (nameOk && stage && !duplicate && qtyOk && qty !== null) {
      items.push({ id, stage, qty });
    }
  }

  if (stockLines === 0 && fieldLines === 0 && plantedLines === 0) {
    errors.push('至少需要一行库存或田行（格式：花名 阶段 数量 或 田 名称 宽×高）');
  }
  return { items, fields, errors };
}

type PolicyField = Field & { policy?: { purposeLocked?: boolean } };

function hasPolicy(field: Field): boolean {
  return (field as PolicyField).policy !== undefined;
}

function baseReplaceable(s: Save): boolean {
  const g = s.garden;
  return (
    Object.keys(g.layout).length === 0 &&
    Object.keys(g.tiles).length === 0 &&
    g.locks.length === 0 &&
    !g.fields.some((f) => f.locked)
  );
}

type FieldShape = { name: string; x: number; y: number; w: number; h: number };

function matchesShapes(fields: FieldShape[], parsed: FieldShape[]): boolean {
  if (fields.length !== parsed.length) return false;
  const used = new Set<number>();
  for (const p of parsed) {
    const index = fields.findIndex(
      (f, i) =>
        !used.has(i) &&
        f.name === p.name &&
        f.x === p.x &&
        f.y === p.y &&
        f.w === p.w &&
        f.h === p.h,
    );
    if (index < 0) return false;
    used.add(index);
  }
  return true;
}

function buildFields(parsed: ParsedFieldLine[]): Field[] {
  return parsed.map((f, index) => ({
    id: `share-field-${index + 1}`,
    name: f.name,
    x: f.x,
    y: f.y,
    w: f.w,
    h: f.h,
    locked: false,
  }));
}

function stockQty(stock: Stock, id: string, stage: Stage): number {
  let total = 0;
  for (const [rawId, row] of Object.entries(stock)) {
    if (resolveFlowerId(rawId) !== id) continue;
    const value = row[stage];
    if (typeof value === 'number') total += value;
  }
  return total;
}

function fail(errors: string[]): SharePreview {
  return {
    items: [],
    fields: [],
    fromCode: false,
    errors: limitErrors(errors),
    total: 0,
    changes: 0,
    planted: [],
  };
}

function nextEventId(s: Save): string {
  const used = new Set(s.log.map((entry) => entry.id));
  let seq = s.log.length + 1;
  while (used.has(`share-${seq}`)) seq += 1;
  return `share-${seq}`;
}

export function sharePrompt(allowFields: boolean): string {
  const names = flowers.map((f) => f.id).join('、');
  const lines = [
    allowFields
      ? '请把我们聊天中截至目前最新、明确的背包库存和可选空花田尺寸，整理成一份「花田手记」PF1 分享码，我会直接导入。'
      : '请把我们聊天中截至目前最新、明确的背包库存，整理成一份「花田手记」PF1 分享码，我会直接导入。',
    '',
    '核心口径：只依据最新明确记录；不猜测、不累计重复历史；背包只填现有数量；未知事项另列在代码块外“待确认”，不要混入码中。',
    '',
    '整理规则：',
    '1. 只依据聊天里最新且明确的记录，不要猜测或补全没有写明的数量。',
    '2. 同一花名和阶段出现多次记录时，以最新明确数量为准；不要累计历史记录，也不要把不同时间的数字相加。',
    '3. 只填背包中现有的数量；已经种下或已经用掉的花不算背包数量。',
    allowFields
      ? '4. 无法确认的花名、阶段、数量或花田尺寸，请另列在代码块外的“待确认”里，不要写进码中；宁可不写，也不要编造。'
      : '4. 无法确认的花名、阶段或数量，请另列在代码块外的“待确认”里，不要写进码中；宁可不写，也不要编造。',
    '',
    '输出要求：只输出单个可复制的 Markdown 代码块（用 ``` 包裹），代码块外除“待确认”外不要输出其它内容；代码块内不要有任何解释、标题、空话或额外行。',
    '代码块格式：',
    '```',
    'PF1',
    '花名 阶段 数量',
    'END',
    '```',
    '- 首行必须是 PF1，末行必须是 END，中间每行一项，用空格分隔。',
    '- 阶段只能是：种子、花苗、花苞、花株（四阶段各自独立，花苗不要漏）。',
    `- 背包库存行：花名 阶段 数量，数量是背包现有数量，必须是 0 到 ${MAX_QTY} 的整数（不是增减量）；同一花名和阶段只能出现一行。也接受紧凑写法（如 黄百合花苗×1，乘号可为 x 或 *），但推荐用空格分隔。`,
    '- 花名只能使用下面的标准花名，不能用简称、别名或自造名称（旧别名“赤橙向日葵”导入时会按“炽橙向日葵”兼容归一，但请使用标准花名）：',
    names,
  ];

  if (allowFields) {
    lines.push(
      '',
      '花田（可选，仅显式创建空田）：',
      `- 花田行：有几块就分别写几行田（每块田一行，不能合并），不同尺寸的田必须各自成行。支持「田 名称 宽 高」「田 名称 宽×高」或「田 名称 X Y 宽 高」；简写会自动从 X=1 起依次纵排，每块之间留 2 行空白，完整写法按给定坐标放置。名称 1-${MAX_FIELD_NAME} 个字符、不能含空格、不能重名；坐标与宽高为正整数，宽高 1-${MAX_WIDTH}，田之间不能重叠，最多 ${MAX_FIELDS} 块。`,
      '- 三块不同尺寸田的示范（仅为格式示例，不要照抄名称和尺寸）：',
      '```',
      'PF1',
      '田 东区 1 1 19 4',
      '田 西区 4×2',
      '田 南区 2×2',
      '红向日葵 花株 5',
      'END',
      '```',
      '- 田行只用于显式创建空花田的尺寸与坐标，不会铺花，也不会写入任何植株布局。',
      '- 不要输出“已种”行：旧版已种行没有真实坐标，会被明确拒绝。已有真实布局须手工或通过 JSON 恢复；若种下的数量其实属于背包库存，请改写成普通库存行（普通行：花名 阶段 数量）。',
      '- 尺寸未知的花田不要编造，放到“待确认”；没有田行时只更新背包库存。',
      '- 代码至少包含一行背包库存，或至少一行田行（可以有田无库存，或只有库存）。',
      '- 花苗是独立阶段，不要漏掉花苗，也不要把它并进种子、花苞或花株。',
    );
  } else {
    lines.push(
      '',
      '本次只整理库存：代码块中只能有 PF1、背包库存行和 END，至少写一行背包库存；不要输出任何花田行或种植布局信息。',
      '不确定的库存信息同样放到代码块外“待确认”，不要写进码中。',
    );
  }

  return lines.join('\n');
}

export function exportShare(s: Save): string {
  const stock = s.garden.stock;
  const merged = new Map<string, Record<Stage, number>>();
  for (const id of Object.keys(stock)) {
    const entry = stock[id];
    if (!entry) continue;
    const canonical = resolveFlowerId(id);
    if (!FLOWER_IDS.has(canonical)) {
      if (Object.values(entry).some((n) => n !== 0)) {
        throw new Error(`库存含未知花名「${id}」，无法导出可重新导入的分享码`);
      }
      continue;
    }
    const row = merged.get(canonical) ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
    for (const [stage, qty] of Object.entries(entry)) {
      if (!isStage(stage)) {
        if (qty !== 0) throw new Error(`库存含未知阶段「${stage}」，无法导出可重新导入的分享码`);
        continue;
      }
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 0) {
        throw new Error(`库存「${id}」的「${stageLabel(stage)}」数量非法，无法导出分享码`);
      }
      if (qty > MAX_QTY) {
        throw new Error(
          `库存「${id}」的「${stageLabel(stage)}」数量 ${qty} 超过分享码上限 ${MAX_QTY}，无法导出`,
        );
      }
      const total = row[stage] + qty;
      if (total > MAX_QTY) {
        throw new Error(
          `库存「${canonical}」的「${stageLabel(stage)}」数量合计 ${total} 超过分享码上限 ${MAX_QTY}，无法导出`,
        );
      }
      row[stage] = total;
    }
    merged.set(canonical, row);
  }

  const lines = ['PF1'];
  for (const flower of flowers) {
    const entry = merged.get(flower.id);
    if (!entry) continue;
    for (const stage of STAGE_ORDER) {
      const qty = entry[stage] ?? 0;
      if (qty > 0) lines.push(`${flower.id} ${stageLabel(stage)} ${qty}`);
    }
  }
  if (lines.length === 1) return '';
  lines.push('END');
  return lines.join('\n');
}

export function previewShare(
  s: Save,
  text: string,
  draftFields?: Field[] | null,
): SharePreview {
  const parsed = parseShare(text);
  if (parsed.errors.length > 0) return fail(parsed.errors);

  let fields: Field[];
  let fromCode = false;
  if (parsed.fields.length > 0) {
    if (!baseReplaceable(s)) {
      return fail([
        '带田的分享码不能覆盖已有布局（已种花株）、地形、锁定、锁定花田或带手工 policy（含用户锁定用途）的花田；仅能替换尚未种花、无地形、无锁且无手工 policy 的空田',
      ]);
    }
    if (s.garden.fields.some(hasPolicy)) {
      if (!matchesShapes(s.garden.fields, parsed.fields)) {
        return fail([
          '带田的分享码不能覆盖或变更已有带手工 policy 的花田；仅完全匹配时可保留原用途',
        ]);
      }
      fields = s.garden.fields.map((f) => ({ ...f }));
    } else {
      fields = buildFields(parsed.fields);
    }
    fromCode = true;
  } else if (draftFields !== undefined) {
    if (draftFields === null) {
      return fail(['当前花田草稿无效，且分享码不含田；请先修正草稿或改用带田的分享码']);
    }
    if (s.garden.fields.some(hasPolicy)) {
      if (!matchesShapes(s.garden.fields, draftFields)) {
        return fail([
          '带田的分享码不能覆盖或变更已有带手工 policy 的花田；仅完全匹配时可保留原用途',
        ]);
      }
      fields = s.garden.fields.map((f) => ({ ...f }));
    } else {
      fields = draftFields.map((f) => ({ ...f }));
    }
  } else {
    fields = s.garden.fields.map((f) => ({ ...f }));
  }

  const items: Item[] = parsed.items.map((item) => ({ ...item }));
  const stock = s.garden.stock;
  let total = 0;
  let changes = 0;
  for (const item of items) {
    total += item.qty;
    const old = stockQty(stock, item.id, item.stage);
    if (old !== item.qty) changes += 1;
  }
  return { items, fields, fromCode, errors: [], total, changes, planted: [] };
}

export function applyShare(s: Save, text: string, draftFields?: Field[] | null): Save {
  const preview = previewShare(s, text, draftFields);
  if (preview.errors.length > 0) throw new Error(preview.errors.join('；'));

  const deltas: Item[] = [];
  for (const item of preview.items) {
    const old = stockQty(s.garden.stock, item.id, item.stage);
    if (old !== item.qty) deltas.push({ id: item.id, stage: item.stage, qty: item.qty - old });
  }

  const baseGarden = { ...s.garden };
  if (draftFields !== undefined || preview.fromCode) baseGarden.fields = preview.fields;
  const base: Save = preview.fromCode
    ? { ...s, garden: baseGarden, plans: [], checked: [], selected: 0 }
    : { ...s, garden: baseGarden };
  const next = deltas.length > 0 ? record(base, deltas, nextEventId(s), '分享码导入') : base;
  return { ...next, ready: s.ready };
}
