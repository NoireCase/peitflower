import { flowers, resolveFlowerId } from './data';
import { record } from './store';
import type { Field, Garden, Item, Save, Stage } from './model';

type Row = {
  id: string;
  stage: Stage;
  qty: number;
};

type Zone = {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  count: number;
  rows: Row[];
  seen: Set<string>;
};

type Rect = Pick<Field, 'x' | 'y' | 'w' | 'h'>;

export type AllocationZone = {
  name: string;
  w: number;
  h: number;
  count: number;
  qty: number;
};

export type AllocationPreview = {
  fields: Field[];
  items: Item[];
  total: number;
  changes: number;
  zones: AllocationZone[];
  planned: number;
  warnings?: string[];
};

type Built = {
  fields: Field[];
  items: Item[];
  total: number;
  changes: number;
  zones: AllocationZone[];
  diffItems: Item[];
  zoneNames: string[];
  warnings: string[];
};

const STAGE_BY_LABEL = new Map<string, Stage>([
  ['种子', 'seed'],
  ['花苗', 'seedling'],
  ['花苞', 'bud'],
  ['花株', 'plant'],
]);

const FLOWER_BY_NAME = new Map<string, string>();
for (const flower of flowers) FLOWER_BY_NAME.set(flower.id, flower.id);
for (const flower of flowers) {
  for (const alias of flower.aliases ?? []) {
    if (!FLOWER_BY_NAME.has(alias)) FLOWER_BY_NAME.set(alias, flower.id);
  }
}

const RIGHT_HEIGHTS = new Map<string, number>([
  ['R1', 11],
  ['R2', 19],
  ['R3', 5],
  ['右上花田', 11],
  ['右中花田', 19],
  ['右下花田', 5],
]);

type PolicyField = Field & { policy?: { purposeLocked?: boolean } };

function hasPolicy(field: Field): boolean {
  return (field as PolicyField).policy !== undefined;
}

function positiveInt(text: string | undefined, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (text === undefined || !/^[1-9]\d*$/.test(text)) {
    throw new Error(`${label}必须为正整数`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${label}超出有效范围`);
  if (value > max) throw new Error(`${label}不能超过 ${max}`);
  return value;
}

function coordInRect(key: string, rect: Rect): boolean {
  const comma = key.indexOf(',');
  if (comma < 0) return false;
  const x = Number(key.slice(0, comma));
  const y = Number(key.slice(comma + 1));
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return false;
  return x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
}

function rectHit(garden: Garden, rect: Rect): string | null {
  for (const key of garden.locks) {
    if (coordInRect(key, rect)) return `锁定格 ${key}`;
  }
  for (const key of Object.keys(garden.tiles)) {
    if (coordInRect(key, rect)) return `地形 ${key}`;
  }
  for (const key of Object.keys(garden.layout)) {
    if (coordInRect(key, rect)) return `布局 ${key}`;
  }
  return null;
}

function rectOverlap(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w - 1 && b.x <= a.x + a.w - 1 && a.y <= b.y + b.h - 1 && b.y <= a.y + a.h - 1;
}

function hitError(zoneName: string, hit: string): Error {
  const kind = hit.startsWith('地形') ? '地形' : hit.startsWith('布局') ? '布局' : '锁';
  return new Error(`分区 ${zoneName} 的田块与已有${kind}冲突（${hit}），不允许覆盖`);
}

function stockQty(save: Save, id: string, stage: Stage): number {
  let total = 0;
  for (const [rawId, entry] of Object.entries(save.garden.stock)) {
    if (resolveFlowerId(rawId) !== id) continue;
    const value = entry[stage];
    if (typeof value === 'number') total += value;
  }
  return total;
}

function splitLines(text: string): string[] {
  const raw = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim());
  while (raw.length > 0 && raw[0] === '') raw.shift();
  while (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
  if (raw.length === 0) throw new Error('分享码为空');

  let lines = raw;
  const first = raw[0] ?? '';
  if (first.startsWith('```')) {
    if (!/^```[ \t]*[A-Za-z0-9_-]*$/.test(first)) {
      throw new Error('Markdown 代码块起始行格式无效');
    }
    if (raw.length < 3 || raw[raw.length - 1] !== '```') {
      throw new Error('Markdown 代码块被截断，缺少内容或结尾 ```');
    }
    lines = raw.slice(1, -1).map((line) => line.trim());
    if (lines.some((line) => line.includes('```'))) {
      throw new Error('只允许单个完整的 Markdown 代码块');
    }
    while (lines.length > 0 && lines[0] === '') lines.shift();
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  } else if (raw.some((line) => line.includes('```'))) {
    throw new Error('只允许单个完整的 Markdown 代码块');
  }
  if (lines.length === 0) throw new Error('分享码为空');
  return lines;
}

function parseShareCode(text: string): { zones: Zone[]; bag: Row[] } {
  const lines = splitLines(text);
  if (lines[0] !== 'PF2') throw new Error('分享码首行必须为 PF2');
  if (lines[lines.length - 1] !== 'END') {
    if (lines.includes('END')) throw new Error('END 必须是最后一行，其后不能再有内容');
    throw new Error('分享码内容被截断，缺少最后一行 END');
  }

  const zones: Zone[] = [];
  const zoneNames = new Set<string>();
  const bag: Row[] = [];
  const bagSeen = new Set<string>();
  let current: Zone | null = null;
  let inBag = false;
  let totalStrips = 0;

  for (let i = 1; i < lines.length - 1; i += 1) {
    const line = lines[i] ?? '';
    if (line === '') continue;
    const parts = line.split(/\s+/);
    const head = parts[0] ?? '';

    if (head === 'PF2') throw new Error('PF2 只能出现在首行');
    if (head === 'END') throw new Error('END 必须是最后一行');

    if (head === '区') {
      if (inBag) throw new Error('“背包”留存段必须位于最后，之后不能再声明分区');
      if (parts.length !== 6 && parts.length !== 7) {
        throw new Error('分区声明不完整或格式错误，应为：区 区名 X Y 宽 高 [条数]');
      }
      const name = parts[1] ?? '';
      if (name === '' || name === '背包') throw new Error('分区名称无效');
      if ([...name].length > 20) throw new Error('分区名称不能超过 20 个字符');
      if (zoneNames.has(name)) throw new Error(`分区名称重复：${name}`);
      const x = positiveInt(parts[2], 'X 坐标');
      const y = positiveInt(parts[3], 'Y 坐标');
      const w = positiveInt(parts[4], '宽', 100);
      const h = positiveInt(parts[5], '高', 100);
      const count = parts[6] === undefined ? 1 : positiveInt(parts[6], '条数');
      totalStrips += count;
      if (totalStrips > 32) throw new Error(`总田条数不能超过 32（当前声明合计 ${totalStrips} 条）`);
      if (!Number.isSafeInteger(x + w - 1) || !Number.isSafeInteger(y + (count - 1) * (h + 1) + h - 1)) {
        throw new Error(`分区 ${name} 的坐标超出有效范围`);
      }
      const zone: Zone = { name, x, y, w, h, count, rows: [], seen: new Set() };
      zones.push(zone);
      zoneNames.add(name);
      current = zone;
      continue;
    }

    if (head === '背包') {
      if (parts.length !== 1) throw new Error('“背包”必须单独占一行');
      if (inBag) throw new Error('“背包”留存段重复');
      if (zones.length === 0) throw new Error('“背包”留存段必须位于至少一个分区之后');
      inBag = true;
      current = null;
      continue;
    }

    if (!current && !inBag) throw new Error('花行必须位于分区声明或“背包”之后');
    if (parts.length !== 3) {
      if (parts.length < 3) throw new Error(`花行不完整（可能被截断）：${line}`);
      throw new Error(`花行格式错误：${line}`);
    }
    const rawName = parts[0] ?? '';
    const label = parts[1] ?? '';
    const qtyText = parts[2] ?? '';
    const id = FLOWER_BY_NAME.get(rawName);
    if (id === undefined) throw new Error(`未知花名：${rawName}`);
    const stage = STAGE_BY_LABEL.get(label);
    if (stage === undefined) throw new Error(`未知阶段：${label}（应为 种子、花苗、花苞 或 花株）`);
    const qty = positiveInt(qtyText, '数量', 999999);
    const key = `${id}\u0000${stage}`;

    if (inBag) {
      if (bagSeen.has(key)) throw new Error(`背包留存段内重复：${id} ${label}`);
      bagSeen.add(key);
      bag.push({ id, stage, qty });
    } else {
      const zone = current;
      if (zone === null) throw new Error('花行必须位于分区声明或“背包”之后');
      if (zone.seen.has(key)) throw new Error(`分区 ${zone.name} 内重复：${id} ${label}`);
      zone.seen.add(key);
      zone.rows.push({ id, stage, qty });
    }
  }

  if (zones.length === 0) throw new Error('至少需要声明一个分区');
  return { zones, bag };
}

function canCorrectTypical(save: Save): boolean {
  const g = save.garden;
  if (
    Object.keys(g.layout).length > 0 ||
    Object.keys(g.tiles).length > 0 ||
    g.locks.length > 0
  ) {
    return false;
  }
  return g.fields.every((field) => !field.locked && !hasPolicy(field));
}

function isTypicalLegacy(zones: Zone[]): boolean {
  const left: Zone[] = [];
  const rightHeights = new Set<number>();
  let rightCount = 0;
  for (const zone of zones) {
    const expectedH = RIGHT_HEIGHTS.get(zone.name);
    if (expectedH !== undefined) {
      if (zone.count !== 1 || zone.x !== 20 || zone.w !== 23 || zone.h !== expectedH) return false;
      rightHeights.add(zone.h);
      rightCount += 1;
    } else {
      left.push(zone);
    }
  }
  if (rightCount !== 3 || rightHeights.size !== 3) return false;
  if (!rightHeights.has(11) || !rightHeights.has(19) || !rightHeights.has(5)) return false;
  const oneGroup = left.length === 1 && left[0]?.count === 8;
  const eightGroups = left.length === 8 && left.every((zone) => zone.count === 1);
  if (!oneGroup && !eightGroups) return false;
  return left.every((zone) => zone.x === 1 && zone.w === 17 && zone.h === 4);
}

function matchesShiftedTypical(save: Save, zones: Zone[]): boolean {
  const g = save.garden;
  if (
    Object.keys(g.layout).length > 0 ||
    Object.keys(g.tiles).length > 0 ||
    g.locks.length > 0
  ) {
    return false;
  }
  const expected = zones.flatMap((zone) =>
    Array.from({ length: zone.count }, (_, i) => ({
      name: zone.count > 1 ? `${zone.name}·${i + 1}` : zone.name,
      x: zone.x + 1,
      y: zone.y + i * (zone.h + 1),
      w: zone.w,
      h: zone.h,
    })),
  );
  if (g.fields.length !== expected.length) return false;
  return expected.every((item, index) => {
    const field = g.fields[index];
    return (
      field !== undefined &&
      field.name === item.name &&
      field.x === item.x &&
      field.y === item.y &&
      field.w === item.w &&
      field.h === item.h &&
      !field.locked
    );
  });
}

function sameShape(a: Field, b: Field): boolean {
  return (
    a.name === b.name &&
    a.x === b.x &&
    a.y === b.y &&
    a.w === b.w &&
    a.h === b.h
  );
}

function buildAllocation(save: Save, text: string): Built {
  if (Object.keys(save.garden.layout).length > 0) {
    throw new Error('当前已有布局，初始田地布局必须为空，不允许覆盖');
  }

  const { zones, bag } = parseShareCode(text);
  const warnings: string[] = [];
  if (isTypicalLegacy(zones) && (canCorrectTypical(save) || matchesShiftedTypical(save, zones))) {
    for (const zone of zones) {
      if (RIGHT_HEIGHTS.has(zone.name)) zone.x = 21;
    }
    warnings.push(
      '检测到典型旧版 PF2 布局：左侧 8 条 17×4 田与右侧 R1/R2/R3（右上花田/右中花田/右下花田，宽 23、高 11/19/5）原为 2 列间距，已修正为 3 列间距：右侧 x21（由 20 改为 21），其它布局不变。',
    );
  }

  const zoneQty: number[] = [];
  for (const zone of zones) {
    zoneQty.push(zone.rows.reduce((sum, row) => sum + row.qty, 0));
  }

  const newByZone: Field[][] = [];
  const newFields: Field[] = [];
  for (const zone of zones) {
    const strips: Field[] = [];
    for (let i = 0; i < zone.count; i += 1) {
      const field: Field = {
        id: '',
        name: zone.count > 1 ? `${zone.name}·${i + 1}` : zone.name,
        x: zone.x,
        y: zone.y + i * (zone.h + 1),
        w: zone.w,
        h: zone.h,
        locked: false,
      };
      strips.push(field);
      newFields.push(field);
    }
    newByZone.push(strips);
  }

  for (let i = 0; i < newFields.length; i += 1) {
    const a = newFields[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < newFields.length; j += 1) {
      const b = newFields[j];
      if (b === undefined) continue;
      if (rectOverlap(a, b)) {
        throw new Error(`分区 ${a.name}（${a.x},${a.y}）与分区 ${b.name}（${b.x},${b.y}）的田块重叠，不允许跨区重叠`);
      }
    }
  }

  for (const field of newFields) {
    const hit = rectHit(save.garden, field);
    if (hit !== null) throw hitError(field.name, hit);
  }

  let fields: Field[];
  if (save.garden.fields.some(hasPolicy)) {
    const used = new Set<number>();
    const preserved: Field[] = [];
    let allMatch = save.garden.fields.length === newFields.length;
    if (allMatch) {
      for (const next of newFields) {
        const index = save.garden.fields.findIndex(
          (field, i) => !used.has(i) && !field.locked && sameShape(field, next),
        );
        const match = index >= 0 ? save.garden.fields[index] : undefined;
        if (match === undefined) {
          allMatch = false;
          break;
        }
        used.add(index);
        preserved.push(match);
      }
    }
    if (!allMatch) {
      throw new Error('当前已有带手工 policy / 自设用途的花田，导入会变更田形，不允许覆盖');
    }
    fields = preserved;
  } else {
    const kept: Field[] = [];
    for (const field of save.garden.fields) {
      const clash = newFields.find((next) => rectOverlap(next, field));
      if (clash === undefined) {
        kept.push(field);
        continue;
      }
      if (field.locked) {
        throw new Error(`分区 ${clash.name} 与已锁定的已有田“${field.name}”冲突，不允许覆盖`);
      }
      const hit = rectHit(save.garden, field);
      if (hit !== null) {
        throw new Error(`分区 ${clash.name} 与已有田“${field.name}”冲突（${hit}），不是纯空田，不允许覆盖`);
      }
    }

    const usedIds = new Set(kept.map((field) => field.id));
    let fieldSeq = 0;
    for (const strips of newByZone) {
      for (const field of strips) {
        fieldSeq += 1;
        let id = `pf2-${fieldSeq}`;
        let suffix = 2;
        while (usedIds.has(id)) {
          id = `pf2-${fieldSeq}-${suffix}`;
          suffix += 1;
        }
        field.id = id;
        usedIds.add(id);
      }
    }
    fields = [...kept, ...newFields];
  }

  const merged: Row[] = [];
  const mergedIndex = new Map<string, number>();
  const addRow = (row: Row): void => {
    const key = `${row.id}\u0000${row.stage}`;
    const found = mergedIndex.get(key);
    if (found === undefined) {
      mergedIndex.set(key, merged.length);
      merged.push({ ...row });
      return;
    }
    const target = merged[found];
    if (target !== undefined) target.qty += row.qty;
  };
  for (const zone of zones) {
    for (const row of zone.rows) addRow(row);
  }
  for (const row of bag) addRow(row);

  const items: Item[] = [];
  const diffItems: Item[] = [];
  let total = 0;
  for (const row of merged) {
    items.push({ id: row.id, stage: row.stage, qty: row.qty });
    total += row.qty;
    const delta = row.qty - stockQty(save, row.id, row.stage);
    if (delta !== 0) diffItems.push({ id: row.id, stage: row.stage, qty: delta });
  }

  const zonesOut: AllocationZone[] = zones.map((zone, index) => ({
    name: zone.name,
    w: zone.w,
    h: zone.h,
    count: zone.count,
    qty: zoneQty[index] ?? 0,
  }));

  return {
    fields,
    items,
    total,
    changes: diffItems.length,
    zones: zonesOut,
    diffItems,
    zoneNames: zones.map((zone) => zone.name),
    warnings,
  };
}

export function previewAllocation(save: Save, text: string): AllocationPreview {
  const built = buildAllocation(save, text);
  const preview: AllocationPreview = {
    fields: built.fields,
    items: built.items,
    total: built.total,
    changes: built.changes,
    zones: built.zones,
    planned: 0,
  };
  if (built.warnings.length > 0) preview.warnings = built.warnings;
  return preview;
}

function sameFields(a: Field[], b: Field[]): boolean {
  return (
    a.length === b.length &&
    a.every((field, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        field.id === other.id &&
        field.name === other.name &&
        field.x === other.x &&
        field.y === other.y &&
        field.w === other.w &&
        field.h === other.h &&
        field.locked === other.locked &&
        (field as PolicyField).policy === (other as PolicyField).policy
      );
    })
  );
}

let eventSeq = 0;

function nextEventId(): string {
  eventSeq += 1;
  const rand = Math.floor(Math.random() * 0x100000000).toString(36);
  return `pf2-${Date.now().toString(36)}-${eventSeq.toString(36)}-${rand}`;
}

export function applyAllocation(save: Save, text: string): Save {
  const built = buildAllocation(save, text);
  const fieldsChanged = !sameFields(save.garden.fields, built.fields);
  if (built.diffItems.length === 0 && !fieldsChanged) return save;
  const name = `PF2 导入：${built.zoneNames.join('、')}`;
  const base = built.diffItems.length > 0 ? record(save, built.diffItems, nextEventId(), name) : save;
  if (!fieldsChanged) return { ...base, ready: save.ready };
  return {
    ...base,
    garden: { ...base.garden, fields: built.fields },
    plans: [],
    checked: [],
    selected: 0,
    ready: save.ready,
  };
}

export function allocationPrompt(): string {
  const names = flowers.map((flower) => flower.id).join('、');
  return `你是花田导入码助手。请把用户的分配清单整理成一个完整的 PF2 分享码，只输出纯文本或单个 Markdown 代码块，不要输出其它内容。

格式要求：
1. 首行必须是 PF2，末行必须是 END，不得截断或追加内容。
2. 分区行：区 区名 X Y 宽 高 条数
   - 区名无空格、不可重复且最长 20 个字符；X Y 是单条田的全局起点（一基正整数坐标）。
   - 宽 高 是单条尺寸（正整数，均不超过 100），不是整个分区的总宽高；条数可省略，默认 1。
   - 条数是该区内自上而下排列的等尺寸田条数；条数>1 时每条之间留 1 行空白（不计面积），每条各有单独 Field。
   - 所有分区的总田条数合计不超过 32。
   - 分区行会按名称和尺寸创建空花田，不会铺花；分区只是库存分组参考，不生成种植方案，导入后请在花田规划全局初始化规划。
3. 花行：完整花名 阶段 数量
   - 完整花名必须从下方全花名中原样选取，禁止简称、自造名称或猜测未知名称（已知别名可解析为标准花名）。
   - 阶段对应：种子 seed、花苗 seedling、花苞 bud、花株 plant。
   - 数量为正整数且不超过 999999；同一花名同一阶段可在不同区出现，但区内不可重复。
   - 花行数量只是背包库存的分区参考汇总，不受田面积限制，超出面积也全部进入背包。
4. 最后可用单独一行“背包”开始可选留存段，花行格式相同；背包行也只计入库存。
5. 全部区加背包后按花名与阶段合计库存绝对量：涉及的行按合计绝对量覆盖背包，未涉及的背包保持；导入不会铺花或生成方案。
6. 只统计用户清单中的现有库存数量，已种下的花不要算入；不要输出“已种”或坐标布局。
7. 已有真实布局、地形、锁、非纯空田、已锁定或用户自设用途的花田不能被覆盖；只有纯空田可被新建花田替换。

全花名（必须原样使用）：
${names}

输出示例：
\`\`\`text
PF2
区 西区 1 1 10 4 3
红向日葵 花株 5
区 东区 14 1 12 6 1
红向日葵 花株 2
背包
黄百合 花苗 1
END
\`\`\`

请严格按以上格式与约束，根据用户清单输出 PF2 分享码。`;
}
