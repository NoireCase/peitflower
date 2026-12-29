import { stages } from './data';
import type { Garden, Plan, Stage, Step } from './model';
import { fieldCode } from './tasks';

export type AdjustmentAction = '新增' | '移除' | '移动';

export type AdjustmentGroup = {
  key: string;
  fieldLabel: string;
  action: AdjustmentAction;
  flower: string;
  stageLabel: string;
  count: number;
  positions: string;
  purpose: string;
  stepIndexes: number[];
};

type Coord = { x: number; y: number };

function parseCoord(key?: string): Coord | null {
  if (!key) return null;
  const match = /^(-?\d+),(-?\d+)$/.exec(key.trim());
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function fieldOf(garden: Garden, key?: string): Garden['fields'][number] | undefined {
  const coord = parseCoord(key);
  if (!coord) return undefined;
  return garden.fields.find(
    (field) =>
      coord.x >= field.x &&
      coord.x < field.x + field.w &&
      coord.y >= field.y &&
      coord.y < field.y + field.h,
  );
}

function formatRange(values: number[]): string {
  const sorted = Array.from(new Set(values)).sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const parts: string[] = [];
  let start = sorted[0] as number;
  let prev = start;
  for (let index = 1; index <= sorted.length; index += 1) {
    const current = sorted[index];
    if (current !== undefined && current === prev + 1) {
      prev = current;
      continue;
    }
    if (prev - start >= 1) parts.push(`${start}～${prev}`);
    else parts.push(String(start));
    if (current !== undefined) {
      start = current;
      prev = current;
    }
  }
  return parts.join('、');
}

function positionText(garden: Garden, field: Garden['fields'][number] | undefined, coords: Coord[]): string {
  if (coords.length === 0) return '';
  if (!field) return coords.map((coord) => `(${coord.x},${coord.y})`).join('、');
  const rows = coords.map((coord) => coord.y - field.y + 1);
  const cols = coords.map((coord) => coord.x - field.x + 1);
  const rowText = formatRange(rows);
  const colText = formatRange(cols);
  if (!rowText || !colText) return '';
  return `第${rowText}行，第${colText}列`;
}

function actionOf(step: Step): AdjustmentAction {
  if (step.kind === 'add') return '新增';
  if (step.kind === 'remove') return '移除';
  return '移动';
}

function targetKey(step: Step): string | undefined {
  if (step.kind === 'remove') return step.from;
  return step.to ?? step.from;
}

function purposeFor(
  garden: Garden,
  plan: Plan | undefined,
  step: Step,
  flower: string,
  key: string | undefined,
): string {
  const children: string[] = [];
  const addChild = (child: string): void => {
    if (child && child !== flower && !children.includes(child)) children.push(child);
  };
  if (plan) {
    for (const group of plan.groups) {
      const atTarget = Boolean(key && (group.a === key || group.b === key || group.space === key));
      const parentIsFlower =
        plan.layout[group.a]?.id === flower || plan.layout[group.b]?.id === flower;
      if (atTarget) addChild(group.child);
      else if (parentIsFlower && children.length < 2) addChild(group.child);
    }
  }
  if (step.kind === 'remove') {
    return children.length > 0 ? `为${children.join('、')}让位` : '收回背包';
  }
  if (children.length > 0) return `用于培育${children.join('、')}`;
  if (garden.album.includes(flower)) return '补充繁育储备';
  return '推进图鉴收录';
}

/**
 * 把方案步骤汇总成玩家可读的简明调整清单：
 * 田块 / 动作与花名数量 / 局部行与列范围 / 培育目标。
 */
export function summarizeAdjustments(garden: Garden, plan: Plan | undefined): AdjustmentGroup[] {
  if (!plan || plan.steps.length === 0) return [];
  const buckets = new Map<
    string,
    {
      field: Garden['fields'][number] | undefined;
      fieldKey: string;
      action: AdjustmentAction;
      flower: string;
      stage: Stage;
      coords: Coord[];
      steps: Array<{ step: Step; index: number }>;
    }
  >();
  plan.steps.forEach((step, index) => {
    const key = targetKey(step);
    const field = fieldOf(garden, key);
    const fieldKey = field?.id ?? '';
    const action = actionOf(step);
    const bucketKey = `${fieldKey}|${action}|${step.plant.id}|${step.plant.stage}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        field,
        fieldKey,
        action,
        flower: step.plant.id,
        stage: step.plant.stage,
        coords: [],
        steps: [],
      };
      buckets.set(bucketKey, bucket);
    }
    const coord = parseCoord(key);
    if (coord) bucket.coords.push(coord);
    bucket.steps.push({ step, index });
  });

  const groups: AdjustmentGroup[] = [];
  for (const bucket of buckets.values()) {
    const field = bucket.field;
    const code = field ? fieldCode(garden, field) : '';
    const fieldLabel = field ? (code === field.name ? field.name : `${code} ${field.name}`) : '田外';
    const positions = positionText(garden, field, bucket.coords);
    const first = bucket.steps[0];
    const firstKey = first ? targetKey(first.step) : undefined;
    const purposes = new Set<string>();
    for (const entry of bucket.steps) {
      purposes.add(purposeFor(garden, plan, entry.step, bucket.flower, targetKey(entry.step)));
    }
    const purpose = Array.from(purposes).slice(0, 2).join('，');
    const key = `${bucket.fieldKey}|${bucket.action}|${bucket.flower}|${bucket.stage}`;
    groups.push({
      key,
      fieldLabel,
      action: bucket.action,
      flower: bucket.flower,
      stageLabel: stages[bucket.stage],
      count: bucket.steps.length,
      positions,
      purpose,
      stepIndexes: bucket.steps.map((entry) => entry.index),
    });
    void firstKey;
  }
  groups.sort((a, b) => a.stepIndexes[0]! - b.stepIndexes[0]!);
  return groups;
}
