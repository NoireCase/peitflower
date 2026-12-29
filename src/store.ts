import {
  LEGACY_RECIPE_SOURCE,
  defaultDailyCaps,
  flowers,
  fresh,
  modes,
  recipes as builtinRecipes,
  resolveFlowerId,
  stages,
  today,
} from './data';
import { applyPlan } from './engine';
import { currentGroups } from './inspection';
import type {
  BoundaryMode,
  DailyCaps,
  Entry,
  ExcludedFlower,
  Field,
  Formation,
  Garden,
  Group,
  Item,
  Layout,
  Mode,
  Phase,
  Plan,
  PlanSummary,
  Plant,
  Policy,
  Recipe,
  Rules,
  Save,
  Snapshot,
  Stage,
  Step,
  Stock,
  Tile,
} from './model';

/* -------------------------------------------------------------------------- */
/* 基础常量                                                                    */
/* -------------------------------------------------------------------------- */

const DB_NAME = 'peitflower-store';
const DB_VERSION = 1;
const STORE_NAME = 'save';
const RECORD_KEY = 'current';
const BEFORE_WIZARD = 'before-wizard';
const BEFORE_REORDER = 'before-reorder';

const STAGE_KEYS: readonly Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const STAGE_KEY_SET = new Set<string>(STAGE_KEYS);
// yield/balance/album 隐藏但保留旧存档兼容。
const MODE_SET = new Set<string>([...Object.keys(modes), 'yield', 'balance', 'album']);
const SPECIES_SET = new Set<string>(flowers.map((flower) => flower.species));
const PHASE_SET = new Set<string>(['initial', 'daily']);
const TEMPLATE_SET = new Set<string>(['auto', 'rows', 'channels', 'checker', 'dense', 'rare', 'storage']);
const FORMATION_SET = new Set<string>(['optimal', 'rows', 'channels', 'checker', 'dense']);
const BOUNDARY_SET = new Set<string>(['closed', 'open_grass']);
const EXCLUDED_REASON_SET = new Set<string>(['terminal', 'unpaired', 'capacity']);
const ROLE_SET = new Set<string>(['breed', 'reserve', 'nursery']);
const TILE_SET = new Set<string>(['road', 'block', 'off', 'reserve']);
const RECIPE_STATUS_SET = new Set<string>(['community', 'custom', 'unknown', 'verified']);
const STEP_KIND_SET = new Set<string>(['add', 'move', 'remove']);
const SPAWN_SET = new Set<string>(['both', 'either']);
const BAD_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

const MAX_FIELD_SIZE = 100;
const MAX_JSON_LENGTH = 64 * 1024 * 1024;
const MAX_NODES = 2_000_000;
const MAX_DEPTH = 64;
const MAX_FIELDS = 2_000;
const MAX_MAP_KEYS = 50_000;
const MAX_ARRAY = 50_000;
const MAX_HISTORY = 20_000;
const MAX_LOG = 200_000;
const MAX_PLANS = 500;
const MAX_STEPS = 20_000;
const MAX_GROUPS = 50_000;
const MAX_RECIPES = 20_000;
const MAX_WARNINGS = 10_000;
const MAX_TASKS = 10_000;

const FLOWER_IDS = new Set<string>(flowers.map((flower) => flower.id));

type Coord = readonly [number, number];

/* -------------------------------------------------------------------------- */
/* 通用工具                                                                    */
/* -------------------------------------------------------------------------- */

function hasOwn(object: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => clone(item)) as unknown as T;
  }
  const source = value as unknown as Record<string, unknown>;
  const target: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (BAD_KEYS.has(key)) throw new Error(`数据包含非法字段名“${key}”`);
    target[key] = clone(source[key]);
  }
  return target as T;
}

function parseCoord(value: unknown): Coord | null {
  if (typeof value !== 'string') return null;
  const match = /^([1-9]\d*),([1-9]\d*)$/.exec(value);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
  return [x, y];
}

function rectContains(field: Field, x: number, y: number): boolean {
  return x >= field.x && x < field.x + field.w && y >= field.y && y < field.y + field.h;
}

function fieldAt(fields: Field[], x: number, y: number): Field | undefined {
  return fields.find((field) => rectContains(field, x, y));
}

function stockTotal(garden: Garden): number {
  let total = 0;
  for (const row of Object.values(garden.stock)) {
    for (const value of Object.values(row)) {
      if (typeof value === 'number') total += value;
    }
  }
  return total;
}

/* -------------------------------------------------------------------------- */
/* 存档校验                                                                    */
/* -------------------------------------------------------------------------- */

interface CheckContext {
  nodes: number;
}

function invalid(message: string): never {
  throw new Error(`存档数据无效：${message}`);
}

function guard(context: CheckContext, depth: number, path: string): void {
  context.nodes += 1;
  if (context.nodes > MAX_NODES) invalid(`数据节点过多（${path}）`);
  if (depth > MAX_DEPTH) invalid(`嵌套层级过深（${path}）`);
}

function asRecord(value: unknown, path: string, context: CheckContext, depth: number): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${path} 必须是对象`);
  }
  guard(context, depth, path);
  const record = value as Record<string, unknown>;
  const prototype = Object.getPrototypeOf(record);
  if (prototype !== Object.prototype && prototype !== null) {
    invalid(`${path} 必须是普通对象`);
  }
  return record;
}

function asArray(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
  maxLength: number,
): unknown[] {
  if (!Array.isArray(value)) invalid(`${path} 必须是数组`);
  guard(context, depth, path);
  if (value.length > maxLength) invalid(`${path} 数量超出上限`);
  for (let index = 0; index < value.length; index += 1) {
    if (!hasOwn(value, index)) invalid(`${path}[${index}] 不能为空位`);
  }
  return value;
}

function checkKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (BAD_KEYS.has(key)) invalid(`${path} 含非法字段名 ${key}`);
    if (!allowed.includes(key)) invalid(`${path} 含未知字段 ${key}`);
  }
  for (const key of required) {
    if (!hasOwn(record, key)) invalid(`${path} 缺少字段 ${key}`);
  }
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== 'string') invalid(`${path} 必须是文本`);
  return value;
}

function expectNonEmptyString(value: unknown, path: string): string {
  const text = expectString(value, path);
  if (text.trim() === '') invalid(`${path} 不能为空`);
  return text;
}

function expectBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') invalid(`${path} 必须是布尔值`);
  return value;
}

function expectInt(
  value: unknown,
  path: string,
  min = -Number.MAX_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    invalid(`${path} 必须是有限整数`);
  }
  if (value < min || value > max) invalid(`${path} 超出允许范围`);
  return value;
}

function expectCoord(value: unknown, path: string): string {
  const text = expectString(value, path);
  if (parseCoord(text) === null) invalid(`${path} 必须是有效的“x,y”整数坐标`);
  return text;
}

function asStage(value: unknown, path: string): Stage {
  if (typeof value !== 'string' || !STAGE_KEY_SET.has(value)) {
    invalid(`${path} 必须是 seed、seedling、bud 或 plant`);
  }
  return value as Stage;
}

function asTile(value: unknown, path: string): Tile {
  if (typeof value !== 'string' || !TILE_SET.has(value)) {
    invalid(`${path} 必须是 road、block、off 或 reserve`);
  }
  return value as Tile;
}

function asMode(value: unknown, path: string): Mode {
  if (typeof value !== 'string' || !MODE_SET.has(value)) {
    invalid(`${path} 不是有效模式`);
  }
  return value as Mode;
}

function isDateString(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function isSnapshotDate(value: string): boolean {
  if (isDateString(value)) return true;
  const match = /^(\d{4}-\d{2}-\d{2}) 恢复前备份(?: #([1-9]\d*))?$/.exec(value);
  return match !== null && isDateString(match[1] as string);
}

function validatePolicy(value: unknown, path: string, context: CheckContext, depth: number): Policy {
  const record = asRecord(value, path, context, depth);
  const keys = ['preferred', 'allowed', 'mix', 'role', 'maxTasks', 'template', 'purposeLocked', 'gap'];
  checkKeys(record, keys, keys, path);
  const preferred = validateSpeciesList(record.preferred, `${path}.preferred`, context, depth + 1);
  const allowed = validateSpeciesList(record.allowed, `${path}.allowed`, context, depth + 1);
  const mix = expectBoolean(record.mix, `${path}.mix`);
  const roleRaw = record.role;
  if (typeof roleRaw !== 'string' || !ROLE_SET.has(roleRaw)) {
    invalid(`${path}.role 必须是 breed、reserve 或 nursery`);
  }
  const role = roleRaw as Policy['role'];
  let maxTasks: number | null = null;
  if (record.maxTasks !== null) maxTasks = expectInt(record.maxTasks, `${path}.maxTasks`, 0, MAX_TASKS);
  const templateRaw = record.template;
  if (typeof templateRaw !== 'string' || !TEMPLATE_SET.has(templateRaw)) {
    invalid(`${path}.template 必须是 auto、rows、channels、checker、dense、rare 或 storage`);
  }
  const template = templateRaw as Policy['template'];
  const purposeLocked = expectBoolean(record.purposeLocked, `${path}.purposeLocked`);
  const gap = expectInt(record.gap, `${path}.gap`, 0, 1);
  return { preferred, allowed, mix, role, maxTasks, template, purposeLocked, gap };
}

function validateSpeciesList(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
): string[] {
  const array = asArray(value, path, context, depth, MAX_ARRAY);
  const seen = new Set<string>();
  const list: string[] = [];
  for (let index = 0; index < array.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const species = expectNonEmptyString(array[index], itemPath);
    if (!SPECIES_SET.has(species)) invalid(`${itemPath} 是未知品种“${species}”`);
    if (seen.has(species)) invalid(`${path} 含重复品种“${species}”`);
    seen.add(species);
    list.push(species);
  }
  return list;
}

function validateField(value: unknown, path: string, context: CheckContext, depth: number): Field {
  const record = asRecord(value, path, context, depth);
  const keys = ['id', 'name', 'x', 'y', 'w', 'h', 'locked'];
  checkKeys(record, [...keys, 'policy', 'boundary'], keys, path);
  const id = expectNonEmptyString(record.id, `${path}.id`);
  const name = expectString(record.name, `${path}.name`);
  const x = expectInt(record.x, `${path}.x`, 1);
  const y = expectInt(record.y, `${path}.y`, 1);
  const w = expectInt(record.w, `${path}.w`, 1, MAX_FIELD_SIZE);
  const h = expectInt(record.h, `${path}.h`, 1, MAX_FIELD_SIZE);
  if (!Number.isSafeInteger(x + w - 1) || !Number.isSafeInteger(y + h - 1)) {
    invalid(`${path} 的田地范围超出安全整数`);
  }
  const locked = expectBoolean(record.locked, `${path}.locked`);
  const field: Field = { id, name, x, y, w, h, locked };
  if (hasOwn(record, 'policy')) {
    field.policy = validatePolicy(record.policy, `${path}.policy`, context, depth + 1);
  }
  if (hasOwn(record, 'boundary')) {
    const boundaryRaw = record.boundary;
    if (typeof boundaryRaw !== 'string' || !BOUNDARY_SET.has(boundaryRaw)) {
      invalid(`${path}.boundary 必须是 closed 或 open_grass`);
    }
    field.boundary = boundaryRaw as BoundaryMode;
  }
  return field;
}

function validateFields(value: unknown, path: string, context: CheckContext, depth: number): Field[] {
  const array = asArray(value, path, context, depth, MAX_FIELDS);
  const fields: Field[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < array.length; index += 1) {
    const field = validateField(array[index], `${path}[${index}]`, context, depth + 1);
    if (ids.has(field.id)) invalid(`${path} 含重复田地 id：${field.id}`);
    ids.add(field.id);
    fields.push(field);
  }
  for (let i = 0; i < fields.length; i += 1) {
    const a = fields[i] as Field;
    for (let j = i + 1; j < fields.length; j += 1) {
      const b = fields[j] as Field;
      const overlapX = a.x < b.x + b.w && b.x < a.x + a.w;
      const overlapY = a.y < b.y + b.h && b.y < a.y + a.h;
      if (overlapX && overlapY) invalid(`田地“${a.id}”与“${b.id}”重叠`);
    }
  }
  return fields;
}

function validateTiles(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
  fields: Field[],
): Record<string, Tile> {
  const record = asRecord(value, path, context, depth);
  const keys = Object.keys(record);
  if (keys.length > MAX_MAP_KEYS) invalid(`${path} 数量超出上限`);
  const tiles: Record<string, Tile> = {};
  for (const key of keys) {
    if (BAD_KEYS.has(key)) invalid(`${path} 含非法字段名 ${key}`);
    const parsed = parseCoord(key);
    if (parsed === null) invalid(`${path} 含无效格坐标 ${key}`);
    if (!fieldAt(fields, parsed[0], parsed[1])) invalid(`${path} 的坐标 ${key} 不在任何田地内`);
    tiles[key] = asTile(record[key], `${path}.${key}`);
  }
  return tiles;
}

function validateLocks(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
  fields: Field[],
): string[] {
  const array = asArray(value, path, context, depth, MAX_ARRAY);
  const locks: string[] = [];
  const seen = new Set<string>();
  const fieldIds = new Set(fields.map((field) => field.id));
  for (let index = 0; index < array.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const lock = expectNonEmptyString(array[index], itemPath);
    if (seen.has(lock)) invalid(`${path} 含重复锁定条目 ${lock}`);
    const parsed = parseCoord(lock);
    if (parsed !== null) {
      if (!fieldAt(fields, parsed[0], parsed[1])) {
        invalid(`${itemPath} 的锁定坐标 ${lock} 不在任何田地内`);
      }
    } else if (!fieldIds.has(lock)) {
      invalid(`${itemPath} 必须是田地内锁定坐标或有效田地 id`);
    }
    seen.add(lock);
    locks.push(lock);
  }
  return locks;
}

function validatePlant(value: unknown, path: string, context: CheckContext, depth: number): Plant {
  const record = asRecord(value, path, context, depth);
  checkKeys(record, ['id', 'stage'], ['id', 'stage'], path);
  const rawId = expectNonEmptyString(record.id, `${path}.id`);
  const id = resolveFlowerId(rawId);
  if (!FLOWER_IDS.has(id)) invalid(`${path}.id 是未知花名“${rawId}”`);
  const stage = asStage(record.stage, `${path}.stage`);
  return { id, stage };
}

function validateLayout(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
  fields: Field[],
  tiles: Record<string, Tile>,
): Layout {
  const record = asRecord(value, path, context, depth);
  const keys = Object.keys(record);
  if (keys.length > MAX_MAP_KEYS) invalid(`${path} 数量超出上限`);
  const layout: Layout = {};
  for (const coord of keys) {
    if (BAD_KEYS.has(coord)) invalid(`${path} 含非法字段名 ${coord}`);
    const parsed = parseCoord(coord);
    if (parsed === null) invalid(`${path} 含无效格坐标 ${coord}`);
    if (!fieldAt(fields, parsed[0], parsed[1])) invalid(`${path} 的坐标 ${coord} 不在任何田地内`);
    if (hasOwn(tiles, coord)) invalid(`${path} 的坐标 ${coord} 位于不可种植地块`);
    layout[coord] = validatePlant(record[coord], `${path}.${coord}`, context, depth + 1);
  }
  return layout;
}

function validateStock(value: unknown, path: string, context: CheckContext, depth: number): Stock {
  const record = asRecord(value, path, context, depth);
  const flowerIds = Object.keys(record);
  if (flowerIds.length > MAX_MAP_KEYS) invalid(`${path} 数量超出上限`);
  const stock: Stock = {};
  for (const flowerId of flowerIds) {
    if (BAD_KEYS.has(flowerId)) invalid(`${path} 含非法字段名 ${flowerId}`);
    const canonical = resolveFlowerId(flowerId);
    if (!FLOWER_IDS.has(canonical)) invalid(`${path} 含未知花名“${flowerId}”`);
    const rowPath = `${path}.${flowerId}`;
    const rowRecord = asRecord(record[flowerId], rowPath, context, depth + 1);
    const row: Record<Stage, number> = stock[canonical] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
    for (const key of Object.keys(rowRecord)) {
      if (!STAGE_KEY_SET.has(key)) invalid(`${rowPath} 含未知阶段 ${key}`);
      const stage = key as Stage;
      const qty = expectInt(rowRecord[key], `${rowPath}.${stage}`, 0);
      const total = row[stage] + qty;
      if (!Number.isSafeInteger(total)) invalid(`${rowPath}.${stage} 数量合计超出安全整数`);
      row[stage] = total;
    }
    // 导入时允许稀疏行（含旧版缺 seedling 的 v1 存档），统一补零为完整四阶段，保证内部状态严格完整。
    // 别名（如“赤橙向日葵”）归并到标准花名，避免同一品种出现两套库存。
    stock[canonical] = row;
  }
  return stock;
}

function validateAlbum(value: unknown, path: string, context: CheckContext, depth: number): string[] {
  const array = asArray(value, path, context, depth, MAX_ARRAY);
  const seen = new Set<string>();
  const seenRaw = new Set<string>();
  const album: string[] = [];
  for (let index = 0; index < array.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const rawId = expectNonEmptyString(array[index], itemPath);
    if (seenRaw.has(rawId)) invalid(`${path} 含重复花名“${rawId}”`);
    seenRaw.add(rawId);
    const id = resolveFlowerId(rawId);
    if (!FLOWER_IDS.has(id)) invalid(`${itemPath} 是未知花名“${rawId}”`);
    if (seen.has(id)) continue;
    seen.add(id);
    album.push(id);
  }
  return album;
}

function validateTargets(value: unknown, path: string, context: CheckContext, depth: number): string[] {
  const array = asArray(value, path, context, depth, MAX_ARRAY);
  const seen = new Set<string>();
  const seenRaw = new Set<string>();
  const targets: string[] = [];
  for (let index = 0; index < array.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const rawId = expectNonEmptyString(array[index], itemPath);
    if (seenRaw.has(rawId)) invalid(`${path} 含重复花名“${rawId}”`);
    seenRaw.add(rawId);
    const id = resolveFlowerId(rawId);
    if (!FLOWER_IDS.has(id)) invalid(`${itemPath} 是未知花名“${rawId}”`);
    if (seen.has(id)) continue;
    seen.add(id);
    targets.push(id);
  }
  return targets;
}

function validateDailyCaps(value: unknown, path: string, context: CheckContext, depth: number): DailyCaps {
  const record = asRecord(value, path, context, depth);
  const keys = ['blue', 'purple', 'gold'];
  checkKeys(record, keys, keys, path);
  const cap = (key: 'blue' | 'purple' | 'gold'): number | null => {
    const raw = record[key];
    if (raw === null) return null;
    return expectInt(raw, `${path}.${key}`, 0);
  };
  return { blue: cap('blue'), purple: cap('purple'), gold: cap('gold') };
}

function validateRules(value: unknown, path: string, context: CheckContext, depth: number): Rules {
  const record = asRecord(value, path, context, depth);
  const keys = ['diagonal', 'distance', 'spawn', 'eligible', 'limit', 'isolate', 'community'];
  checkKeys(record, [...keys, 'budEligible', 'dailyCaps'], keys, path);
  const diagonal = expectBoolean(record.diagonal, `${path}.diagonal`);
  const distance = expectInt(record.distance, `${path}.distance`);
  if (distance !== 1 && distance !== 2) invalid(`${path}.distance 必须为 1 或 2`);
  const spawnRaw = record.spawn;
  if (typeof spawnRaw !== 'string' || !SPAWN_SET.has(spawnRaw)) {
    invalid(`${path}.spawn 必须是 both 或 either`);
  }
  const spawn = spawnRaw as Rules['spawn'];
  const eligibleRaw = asArray(record.eligible, `${path}.eligible`, context, depth + 1, STAGE_KEYS.length);
  const eligible: Stage[] = [];
  const eligibleSeen = new Set<Stage>();
  for (let index = 0; index < eligibleRaw.length; index += 1) {
    const stage = asStage(eligibleRaw[index], `${path}.eligible[${index}]`);
    if (eligibleSeen.has(stage)) invalid(`${path}.eligible 含重复阶段 ${stage}`);
    eligibleSeen.add(stage);
    eligible.push(stage);
  }
  let limit: number | null = null;
  if (record.limit !== null) limit = expectInt(record.limit, `${path}.limit`, 0);
  const isolate = expectBoolean(record.isolate, `${path}.isolate`);
  const community = expectBoolean(record.community, `${path}.community`);
  const budEligible = hasOwn(record, 'budEligible')
    ? expectBoolean(record.budEligible, `${path}.budEligible`)
    : false;
  if (budEligible && !eligible.includes('plant')) {
    invalid(`${path}.budEligible 仅在 eligible 包含 plant 时可开启`);
  }
  const dailyCaps = hasOwn(record, 'dailyCaps')
    ? validateDailyCaps(record.dailyCaps, `${path}.dailyCaps`, context, depth + 1)
    : defaultDailyCaps();
  return { diagonal, distance, spawn, eligible, limit, isolate, community, budEligible, dailyCaps };
}

function validateRecipe(value: unknown, path: string, context: CheckContext, depth: number): Recipe {
  const record = asRecord(value, path, context, depth);
  const keys = ['a', 'b', 'child', 'enabled', 'status', 'source', 'probability', 'note'];
  checkKeys(record, [...keys, 'conflict'], keys, path);
  const a = resolveFlowerId(expectNonEmptyString(record.a, `${path}.a`));
  const b = resolveFlowerId(expectNonEmptyString(record.b, `${path}.b`));
  const child = resolveFlowerId(expectNonEmptyString(record.child, `${path}.child`));
  const enabled = expectBoolean(record.enabled, `${path}.enabled`);
  const statusRaw = record.status;
  if (typeof statusRaw !== 'string' || !RECIPE_STATUS_SET.has(statusRaw)) {
    invalid(`${path}.status 必须是 community、custom、unknown 或 verified`);
  }
  const status = statusRaw as Recipe['status'];
  const source = expectString(record.source, `${path}.source`);
  let probability: number | null = null;
  if (record.probability !== null) {
    if (typeof record.probability !== 'number' || !Number.isFinite(record.probability) || record.probability < 0) {
      invalid(`${path}.probability 必须是非负有限数字或 null`);
    }
    probability = record.probability;
  }
  const note = expectString(record.note, `${path}.note`);
  const recipe: Recipe = { a, b, child, enabled, status, source, probability, note };
  if (hasOwn(record, 'conflict')) {
    recipe.conflict = expectNonEmptyString(record.conflict, `${path}.conflict`);
  }
  return recipe;
}

function recipeIdentity(a: string, b: string, child: string): string {
  const [p, q] = a <= b ? [a, b] : [b, a];
  return `${p}\u0000${q}\u0000${child}`;
}

function pairIdentity(a: string, b: string): string {
  const [p, q] = a <= b ? [a, b] : [b, a];
  return `${p}\u0000${q}`;
}

const BUILTIN_BY_IDENTITY = new Map<string, Recipe>(
  builtinRecipes.map((recipe) => [recipeIdentity(recipe.a, recipe.b, recipe.child), recipe]),
);

type BuiltinPair = {
  children: Set<string>;
  description: string;
};

const BUILTIN_PAIRS = new Map<string, BuiltinPair>();
for (const recipe of builtinRecipes) {
  const pair = pairIdentity(recipe.a, recipe.b);
  const current = BUILTIN_PAIRS.get(pair);
  if (current) {
    current.children.add(recipe.child);
    current.description = `${current.description}、${recipe.a}×${recipe.b}→${recipe.child}`;
  } else {
    BUILTIN_PAIRS.set(pair, {
      children: new Set([recipe.child]),
      description: `${recipe.a}×${recipe.b}→${recipe.child}`,
    });
  }
}

// 上一版内置库为 48 条；后来新增的是风铃草第二条金花路线（绯粉×淡蓝→星漫）。
const LEGACY_BUILTIN_IDENTITIES = builtinRecipes
  .filter(
    (recipe) =>
      recipeIdentity(recipe.a, recipe.b, recipe.child) !==
      recipeIdentity('绯粉风铃草', '淡蓝风铃草', '星漫风铃草'),
  )
  .map((recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child));

/**
 * 规范化存档配方：
 * - 仅当存档确实包含完整旧 48 条内置库时迁移，补入缺失的新内置配方，并把旧内置社区条目来源同步为当前三来源说明；
 *   不禁用/启用用户设置、不改自定义配方来源；任意小型自定义配方集原样保留，不强行注入 49 条内置配方。
 * - 任何与内置配方亲本相同但后代不同的旧条目，保留原条目并单独标记冲突说明、暂停自动参与（enabled=false）。
 */
function completeRecipes(recipes: Recipe[]): Recipe[] {
  const present = new Set(recipes.map((recipe) => recipeIdentity(recipe.a, recipe.b, recipe.child)));
  const legacyBuiltinLibrary = LEGACY_BUILTIN_IDENTITIES.every((key) => present.has(key));
  const result: Recipe[] = [];

  for (const stored of recipes) {
    let recipe: Recipe = { ...stored };
    if (legacyBuiltinLibrary && recipe.status === 'community' && recipe.source === LEGACY_RECIPE_SOURCE) {
      const builtin = BUILTIN_BY_IDENTITY.get(recipeIdentity(recipe.a, recipe.b, recipe.child));
      if (builtin) recipe.source = builtin.source;
    }

    const pair = BUILTIN_PAIRS.get(pairIdentity(recipe.a, recipe.b));
    if (pair && !pair.children.has(recipe.child)) {
      const legacyConflict = `与内置配方“${pair.description}”亲本相同但后代不同（旧后代“${recipe.child}”），已暂停自动参与，请核对。`;
      const conflict = `配方冲突：${legacyConflict}`;
      // 兼容上一版无“配方冲突：”前缀的标记，避免同一提示在重复加载时重复追加到 note。
      const alreadyMarked =
        recipe.conflict === conflict ||
        recipe.conflict === legacyConflict ||
        recipe.note.includes(`冲突提示：${conflict}`) ||
        recipe.note.includes(`冲突提示：${legacyConflict}`);
      const baseNote = recipe.note;
      recipe = {
        ...recipe,
        enabled: false,
        conflict,
        note: alreadyMarked ? baseNote : `${baseNote}${baseNote ? '；' : ''}冲突提示：${conflict}`,
      };
    }
    result.push(recipe);
  }

  if (legacyBuiltinLibrary) {
    for (const builtin of builtinRecipes) {
      const key = recipeIdentity(builtin.a, builtin.b, builtin.child);
      if (present.has(key)) continue;
      present.add(key);
      result.push({ ...builtin });
    }
  }
  return result;
}

function validateRecipes(value: unknown, path: string, context: CheckContext, depth: number): Recipe[] {
  const array = asArray(value, path, context, depth, MAX_RECIPES);
  const recipes: Recipe[] = [];
  for (let index = 0; index < array.length; index += 1) {
    recipes.push(validateRecipe(array[index], `${path}[${index}]`, context, depth + 1));
  }
  return recipes;
}

function validateGarden(value: unknown, path: string, context: CheckContext, depth: number): Garden {
  const record = asRecord(value, path, context, depth);
  const keys = [
    'fields',
    'tiles',
    'locks',
    'layout',
    'stock',
    'album',
    'mode',
    'target',
    'budget',
    'rules',
    'recipes',
  ];
  checkKeys(record, [...keys, 'targets', 'goalGroups', 'formation', 'confirmedGroups'], keys, path);

  const fields = validateFields(record.fields, `${path}.fields`, context, depth + 1);
  const tiles = validateTiles(record.tiles, `${path}.tiles`, context, depth + 1, fields);
  const locks = validateLocks(record.locks, `${path}.locks`, context, depth + 1, fields);
  const layout = validateLayout(record.layout, `${path}.layout`, context, depth + 1, fields, tiles);
  const stock = validateStock(record.stock, `${path}.stock`, context, depth + 1);
  const album = validateAlbum(record.album, `${path}.album`, context, depth + 1);
  // 旧默认模式 album 迁移为新默认 balanced；其余旧模式保持兼容。
  const rawMode = asMode(record.mode, `${path}.mode`);
  const mode: Mode = rawMode === 'album' ? 'balanced' : rawMode;
  const rawTarget = expectNonEmptyString(record.target, `${path}.target`);
  const target = resolveFlowerId(rawTarget);
  if (!FLOWER_IDS.has(target)) invalid(`${path}.target 是未知花名“${rawTarget}”`);
  let budget: number | null = null;
  if (record.budget !== null) budget = expectInt(record.budget, `${path}.budget`, 0);
  const rules = validateRules(record.rules, `${path}.rules`, context, depth + 1);
  const recipes = completeRecipes(validateRecipes(record.recipes, `${path}.recipes`, context, depth + 1));

  const garden: Garden = { fields, tiles, locks, layout, stock, album, mode, target, budget, rules, recipes };
  if (hasOwn(record, 'targets')) {
    garden.targets = validateTargets(record.targets, `${path}.targets`, context, depth + 1);
  }
  if (hasOwn(record, 'goalGroups')) {
    const goal = expectInt(record.goalGroups, `${path}.goalGroups`, 1);
    if (goal > 30) invalid(`${path}.goalGroups 必须在 1 到 30 之间`);
    garden.goalGroups = goal;
  }
  if (hasOwn(record, 'formation')) {
    const formationRaw = record.formation;
    if (typeof formationRaw !== 'string' || !FORMATION_SET.has(formationRaw)) {
      invalid(`${path}.formation 必须是 optimal、rows、channels、checker 或 dense`);
    }
    garden.formation = formationRaw as Formation;
  }
  if (hasOwn(record, 'confirmedGroups')) {
    garden.confirmedGroups = validateGroups(record.confirmedGroups, `${path}.confirmedGroups`, context, depth + 1);
  }
  return garden;
}

function validateGroups(value: unknown, path: string, context: CheckContext, depth: number): Group[] {
  const array = asArray(value, path, context, depth, MAX_GROUPS);
  const groups: Group[] = [];
  for (let index = 0; index < array.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const record = asRecord(array[index], itemPath, context, depth + 1);
    checkKeys(record, ['a', 'b', 'space', 'child'], ['a', 'b', 'space', 'child'], itemPath);
    const a = expectCoord(record.a, `${itemPath}.a`);
    const b = expectCoord(record.b, `${itemPath}.b`);
    const space = expectCoord(record.space, `${itemPath}.space`);
    const child = resolveFlowerId(expectNonEmptyString(record.child, `${itemPath}.child`));
    groups.push({ a, b, space, child });
  }
  return groups;
}

function validateSnapshot(value: unknown, path: string, context: CheckContext, depth: number): Snapshot {
  const record = asRecord(value, path, context, depth);
  checkKeys(record, ['date', 'garden', 'groups', 'moves'], ['date', 'garden', 'groups', 'moves'], path);
  const date = expectString(record.date, `${path}.date`);
  if (!isSnapshotDate(date)) invalid(`${path}.date 不是有效的本地日期`);
  const garden = validateGarden(record.garden, `${path}.garden`, context, depth + 1);
  const groups = validateGroups(record.groups, `${path}.groups`, context, depth + 1);
  const moves = expectInt(record.moves, `${path}.moves`, 0);
  return { date, garden, groups, moves };
}

function validateEntry(value: unknown, path: string, context: CheckContext, depth: number): Entry {
  const record = asRecord(value, path, context, depth);
  checkKeys(record, ['id', 'date', 'text', 'delta'], ['id', 'date', 'text', 'delta'], path);
  const id = expectNonEmptyString(record.id, `${path}.id`);
  const date = expectString(record.date, `${path}.date`);
  if (!isDateString(date)) invalid(`${path}.date 不是有效的本地日期`);
  const text = expectString(record.text, `${path}.text`);
  const delta = expectInt(record.delta, `${path}.delta`);
  return { id, date, text, delta };
}

function validateStep(value: unknown, path: string, context: CheckContext, depth: number): Step {
  const record = asRecord(value, path, context, depth);
  checkKeys(record, ['kind', 'from', 'to', 'plant', 'reason'], ['kind', 'plant', 'reason'], path);
  const kindRaw = record.kind;
  if (typeof kindRaw !== 'string' || !STEP_KIND_SET.has(kindRaw)) {
    invalid(`${path}.kind 必须是 add、move 或 remove`);
  }
  const kind = kindRaw as Step['kind'];
  const plant = validatePlant(record.plant, `${path}.plant`, context, depth + 1);
  const reason = expectString(record.reason, `${path}.reason`);
  let from: string | undefined;
  let to: string | undefined;
  if (hasOwn(record, 'from')) from = expectCoord(record.from, `${path}.from`);
  if (hasOwn(record, 'to')) to = expectCoord(record.to, `${path}.to`);
  if (kind === 'add' && to === undefined) invalid(`${path} 是新增步骤，缺少目标坐标 to`);
  if (kind === 'move' && (from === undefined || to === undefined)) {
    invalid(`${path} 是移动步骤，必须包含 from 与 to`);
  }
  if (kind === 'remove' && from === undefined) invalid(`${path} 是移除步骤，缺少来源坐标 from`);
  const step: Step = { kind, plant, reason };
  if (from !== undefined) step.from = from;
  if (to !== undefined) step.to = to;
  return step;
}

function validateExcluded(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
): ExcludedFlower[] {
  const array = asArray(value, path, context, depth, MAX_ARRAY);
  const out: ExcludedFlower[] = [];
  for (let index = 0; index < array.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const record = asRecord(array[index], itemPath, context, depth + 1);
    const req = ['id', 'stage', 'qty', 'reason'];
    checkKeys(record, req, req, itemPath);
    const rawId = expectNonEmptyString(record.id, `${itemPath}.id`);
    const id = resolveFlowerId(rawId);
    if (!FLOWER_IDS.has(id)) invalid(`${itemPath}.id 是未知花名“${rawId}”`);
    const stage = asStage(record.stage, `${itemPath}.stage`);
    const qty = expectInt(record.qty, `${itemPath}.qty`, 1);
    const reasonRaw = record.reason;
    if (typeof reasonRaw !== 'string' || !EXCLUDED_REASON_SET.has(reasonRaw)) {
      invalid(`${itemPath}.reason 必须是 terminal、unpaired 或 capacity`);
    }
    out.push({ id, stage, qty, reason: reasonRaw as ExcludedFlower['reason'] });
  }
  return out;
}

function validatePlanSummary(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
): PlanSummary {
  const record = asRecord(value, path, context, depth);
  const req = [
    'formation',
    'activeParents',
    'triggerPairs',
    'coveredTargets',
    'coveredUnlocked',
    'coveredTerminal',
    'spawnSpaces',
  ];
  checkKeys(record, req, req, path);
  const formationRaw = record.formation;
  if (typeof formationRaw !== 'string' || !FORMATION_SET.has(formationRaw)) {
    invalid(`${path}.formation 必须是 optimal、rows、channels、checker 或 dense`);
  }
  return {
    formation: formationRaw as Formation,
    activeParents: expectInt(record.activeParents, `${path}.activeParents`, 0),
    triggerPairs: expectInt(record.triggerPairs, `${path}.triggerPairs`, 0),
    coveredTargets: expectInt(record.coveredTargets, `${path}.coveredTargets`, 0),
    coveredUnlocked: expectInt(record.coveredUnlocked, `${path}.coveredUnlocked`, 0),
    coveredTerminal: expectInt(record.coveredTerminal, `${path}.coveredTerminal`, 0),
    spawnSpaces: expectInt(record.spawnSpaces, `${path}.spawnSpaces`, 0),
  };
}

function validatePlan(
  value: unknown,
  path: string,
  context: CheckContext,
  depth: number,
  fields: Field[],
  tiles: Record<string, Tile>,
): Plan {
  const record = asRecord(value, path, context, depth);
  const keys = ['name', 'layout', 'groups', 'steps', 'warnings'];
  checkKeys(record, [...keys, 'phase', 'formation', 'excluded', 'isolatedCoords', 'summary'], keys, path);
  const name = expectString(record.name, `${path}.name`);
  const layout = validateLayout(record.layout, `${path}.layout`, context, depth + 1, fields, tiles);
  const groups = validateGroups(record.groups, `${path}.groups`, context, depth + 1);
  const stepsRaw = asArray(record.steps, `${path}.steps`, context, depth + 1, MAX_STEPS);
  const steps: Step[] = [];
  for (let index = 0; index < stepsRaw.length; index += 1) {
    steps.push(validateStep(stepsRaw[index], `${path}.steps[${index}]`, context, depth + 2));
  }
  const warningsRaw = asArray(record.warnings, `${path}.warnings`, context, depth + 1, MAX_WARNINGS);
  const warnings: string[] = [];
  for (let index = 0; index < warningsRaw.length; index += 1) {
    warnings.push(expectString(warningsRaw[index], `${path}.warnings[${index}]`));
  }
  const plan: Plan = { name, layout, groups, steps, warnings };
  if (hasOwn(record, 'phase')) {
    const phaseRaw = record.phase;
    if (typeof phaseRaw !== 'string' || !PHASE_SET.has(phaseRaw)) {
      invalid(`${path}.phase 必须是 initial 或 daily`);
    }
    plan.phase = phaseRaw as Phase;
  }
  if (hasOwn(record, 'formation')) {
    const formationRaw = record.formation;
    if (typeof formationRaw !== 'string' || !FORMATION_SET.has(formationRaw)) {
      invalid(`${path}.formation 必须是 optimal、rows、channels、checker 或 dense`);
    }
    plan.formation = formationRaw as Formation;
  }
  if (hasOwn(record, 'excluded')) {
    plan.excluded = validateExcluded(record.excluded, `${path}.excluded`, context, depth + 1);
  }
  if (hasOwn(record, 'isolatedCoords')) {
    const coordsRaw = asArray(record.isolatedCoords, `${path}.isolatedCoords`, context, depth + 1, MAX_MAP_KEYS);
    const coords: string[] = [];
    for (let index = 0; index < coordsRaw.length; index += 1) {
      coords.push(expectCoord(coordsRaw[index], `${path}.isolatedCoords[${index}]`));
    }
    plan.isolatedCoords = coords;
  }
  if (hasOwn(record, 'summary')) {
    plan.summary = validatePlanSummary(record.summary, `${path}.summary`, context, depth + 1);
  }
  return plan;
}

function validateSave(value: unknown): Save {
  const context: CheckContext = { nodes: 0 };
  const record = asRecord(value, '存档', context, 0);
  const keys = ['version', 'garden', 'history', 'log', 'plans', 'selected', 'checked', 'ready'];
  checkKeys(record, [...keys, 'planKey'], keys, '存档');
  if (record.version !== 1) invalid('version 必须为 1');

  const garden = validateGarden(record.garden, 'garden', context, 1);

  const historyRaw = asArray(record.history, 'history', context, 1, MAX_HISTORY);
  const history: Snapshot[] = [];
  const historyDates = new Set<string>();
  for (let index = 0; index < historyRaw.length; index += 1) {
    const snapshot = validateSnapshot(historyRaw[index], `history[${index}]`, context, 2);
    if (historyDates.has(snapshot.date)) invalid(`history 含重复日期条目：${snapshot.date}`);
    historyDates.add(snapshot.date);
    history.push(snapshot);
  }

  const logRaw = asArray(record.log, 'log', context, 1, MAX_LOG);
  const log: Entry[] = [];
  const logIds = new Set<string>();
  for (let index = 0; index < logRaw.length; index += 1) {
    const entry = validateEntry(logRaw[index], `log[${index}]`, context, 2);
    if (logIds.has(entry.id)) invalid(`log 含重复事件 id：${entry.id}`);
    logIds.add(entry.id);
    log.push(entry);
  }

  const plansRaw = asArray(record.plans, 'plans', context, 1, MAX_PLANS);
  const plans: Plan[] = [];
  for (let index = 0; index < plansRaw.length; index += 1) {
    plans.push(validatePlan(plansRaw[index], `plans[${index}]`, context, 2, garden.fields, garden.tiles));
  }

  const selected = expectInt(record.selected, 'selected', 0);
  if (plans.length === 0) {
    if (selected !== 0) invalid('selected 在无方案时必须为 0');
  } else if (selected >= plans.length) {
    invalid('selected 超出方案索引范围');
  }

  const checkedRaw = asArray(record.checked, 'checked', context, 1, MAX_ARRAY);
  const checked: number[] = [];
  const checkedSeen = new Set<number>();
  for (let index = 0; index < checkedRaw.length; index += 1) {
    const item = expectInt(checkedRaw[index], `checked[${index}]`, 0);
    if (checkedSeen.has(item)) invalid(`checked 含重复索引 ${item}`);
    checkedSeen.add(item);
    checked.push(item);
  }

  const ready = expectBoolean(record.ready, 'ready');

  const save: Save = { version: 1, garden, history, log, plans, selected, checked, ready };
  if (hasOwn(record, 'planKey')) {
    save.planKey = expectString(record.planKey, 'planKey');
  }
  return save;
}

/** 稳定花园指纹，用于判断推荐方案缓存是否仍对应当前花园。 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function gardenKey(garden: Garden): string {
  const normalized: Garden = {
    ...garden,
    formation: garden.formation ?? 'optimal',
    fields: garden.fields.map((field) => ({
      ...field,
      boundary: field.boundary ?? 'closed',
    })),
  };
  const text = stableStringify(normalized);
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
    b = ((b << 13) | (b >>> 19)) >>> 0;
  }
  return `${text.length.toString(36)}-${a.toString(36)}-${b.toString(36)}`;
}

/**
 * 严格解析并校验 JSON 存档。任何结构、类型、坐标、田地、布局或方案问题都会抛出中文 Error。
 * 返回全新的对象，不与 JSON.parse 之外的输入共享引用。
 */
export function parseSave(json: string): Save {
  if (typeof json !== 'string') throw new Error('存档数据无效：输入必须是 JSON 文本');
  if (json.trim() === '') throw new Error('存档数据无效：内容为空');
  if (json.length > MAX_JSON_LENGTH) throw new Error('存档数据无效：内容过大');
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch (error) {
    throw new Error(`存档数据不是有效的 JSON：${errorText(error)}`);
  }
  return validateSave(raw);
}

/** 所有恢复入口共用，保留合法旧数据，只丢弃不能验证的建议。 */
export function withoutStalePlans(s: Save): Save {
  if (!s.plans.length || (s.planKey !== undefined && s.planKey === gardenKey(s.garden))) return s;
  const next = { ...s, plans: [], selected: 0, checked: [] };
  delete next.planKey;
  return next;
}

/** 每次选文件都立即撤销旧预览，异步读取只接受最后一次选择。 */
export function createImportReader() {
  let sequence = 0;
  return async (file: Pick<File, 'text'>, display: (value: Save | null) => void, notify: (message: string) => void) => {
    const id = ++sequence;
    display(null);
    try {
      const parsed = parseImportedSave(await file.text());
      if (id === sequence) display(parsed);
    } catch (error) {
      if (id === sequence) notify(error instanceof Error ? error.message : '存档解析失败');
    }
  };
}

export function parseImportedSave(json: string): Save {
  return withoutStalePlans(parseSave(json));
}


/* -------------------------------------------------------------------------- */
/* 文本解析                                                                    */
/* -------------------------------------------------------------------------- */

interface FlowerTerm {
  name: string;
  id: string;
}

const FLOWER_TERMS: FlowerTerm[] = (() => {
  const terms: FlowerTerm[] = [];
  const usedNames = new Set<string>();
  // 正式花名优先于别名，避免别名遮蔽其他花的正式名称。
  for (const flower of flowers) {
    if (typeof flower.id !== 'string') continue;
    const name = flower.id.trim();
    if (!name || usedNames.has(name)) continue;
    usedNames.add(name);
    terms.push({ name, id: flower.id });
  }
  for (const flower of flowers) {
    if (typeof flower.id !== 'string' || !Array.isArray(flower.aliases)) continue;
    for (const alias of flower.aliases) {
      if (typeof alias !== 'string') continue;
      const name = alias.trim();
      if (!name || usedNames.has(name)) continue;
      usedNames.add(name);
      terms.push({ name, id: flower.id });
    }
  }
  return terms.sort((a, b) => b.name.length - a.name.length || a.name.localeCompare(b.name));
})();

const STAGE_STATUSES: { key: Stage; value: string }[] = STAGE_KEYS.map((key) => ({
  key,
  value: stages[key],
}));

const LEADING_PHRASES = [
  '今天新出了',
  '今天新增了',
  '今天新收了',
  '今天收获',
  '今天有',
  '我今天',
  '我有',
  '我的',
  '目前有',
  '现在有',
  '当前有',
  '新出了',
  '新出的',
  '新增了',
  '新增的',
  '新收了',
  '新收的',
  '收获了',
  '收获',
  '获得了',
  '获得',
  '入库了',
  '入库',
  '库存有',
  '库存',
  '背包有',
  '背包',
  '仓库有',
  '仓库',
  '一共有',
  '共有',
  '共计',
  '目前',
  '现在',
  '当前',
  '今天',
  '今日',
  '还有',
  '另外',
  '以及',
  '和',
  '有',
].sort((a, b) => b.length - a.length);

const SEGMENT_SPLIT = /[\n\r,，、;；。.!！?？．]+/;
const COMPOUND_SPLIT = /(?:以及|还有|另外|和)|(?:\s+)/;

const CN_DIGIT: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const CN_UNIT: Record<string, number> = {
  十: 10,
  百: 100,
  千: 1000,
};

const QTY_UNIT_PATTERN = [
  '个',
  '株',
  '棵',
  '颗',
  '粒',
  '朵',
  '支',
  '枚',
  '份',
  '包',
  '袋',
  '盒',
  '盆',
  '束',
  '把',
  '根',
  '条',
  '片',
  '只',
  '瓶',
  '罐',
  '箱',
  '篮',
  '捧',
  '串',
  '盘',
  '筐',
].join('|');

const QTY_RE = new RegExp(`^(?:[×xX✕✖*])?(\\d+|[零〇一二两三四五六七八九十百千]+)(?:${QTY_UNIT_PATTERN})?$`);

function normalizeInput(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/[\uFF10-\uFF19]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[Ｘｘ]/g, 'x')
    .replace(/＊/g, '*')
    .replace(/\u3000/g, ' ')
    .replace(/\r\n?/g, '\n');
}

function parseChineseNumber(text: string): number | null {
  if (!/^[零〇一二两三四五六七八九十百千]+$/.test(text)) return null;
  let total = 0;
  let current = 0;
  let lastDigit = false;
  let lastUnit = Number.MAX_SAFE_INTEGER;
  for (const char of text) {
    if (char === '零' || char === '〇') {
      lastDigit = false;
      continue;
    }
    const unit = CN_UNIT[char];
    if (unit !== undefined) {
      if (unit >= lastUnit) return null;
      const factor = current === 0 ? 1 : current;
      total += factor * unit;
      current = 0;
      lastDigit = false;
      lastUnit = unit;
      continue;
    }
    const digit = CN_DIGIT[char];
    if (digit === undefined) return null;
    if (lastDigit) return null;
    current = digit;
    lastDigit = true;
  }
  const result = total + current;
  if (!Number.isSafeInteger(result) || result <= 0) return null;
  return result;
}

function parseQuantity(text: string): number | null {
  const compact = text.replace(/\s+/g, '');
  if (!compact) return null;
  const match = QTY_RE.exec(compact);
  if (!match) return null;
  const rawNumber = match[1] as string;
  const value = /^\d+$/.test(rawNumber) ? Number(rawNumber) : parseChineseNumber(rawNumber);
  if (value === null || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function stripLeadingPhrases(text: string): string {
  let current = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const phrase of LEADING_PHRASES) {
      if (current.startsWith(phrase)) {
        current = current.slice(phrase.length).trimStart();
        changed = true;
        break;
      }
    }
  }
  return current;
}

type PieceResult = { ok: true; item: Item } | { ok: false; reason: string };

function parsePiece(raw: string): PieceResult {
  const text = stripLeadingPhrases(raw);
  if (!text) return { ok: false, reason: '缺少花名、数量和状态' };

  interface Candidate {
    term: FlowerTerm;
    start: number;
    end: number;
  }
  const candidates: Candidate[] = [];
  for (const term of FLOWER_TERMS) {
    let from = 0;
    while (from <= text.length - term.name.length) {
      const index = text.indexOf(term.name, from);
      if (index < 0) break;
      candidates.push({ term, start: index, end: index + term.name.length });
      from = index + 1;
    }
  }
  if (candidates.length === 0) {
    return { ok: false, reason: '未识别到有效花名（可能是未知花名或缺少名称）' };
  }
  candidates.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const flower = candidates[0] as Candidate;
  const conflict = candidates.some((candidate) => {
    if (candidate === flower) return false;
    // 被完整长花名包含的别名/短名不算第二个花名。
    if (candidate.start >= flower.start && candidate.end <= flower.end) return false;
    return true;
  });
  if (conflict) return { ok: false, reason: '同一片段中出现多个花名或含义不明确' };

  interface StatusHit {
    key: Stage;
    start: number;
    end: number;
  }
  const statusHits: StatusHit[] = [];
  for (const status of STAGE_STATUSES) {
    let from = 0;
    while (from <= text.length - status.value.length) {
      const index = text.indexOf(status.value, from);
      if (index < 0) break;
      const end = index + status.value.length;
      const overlapsFlower = index < flower.end && end > flower.start;
      if (!overlapsFlower) statusHits.push({ key: status.key, start: index, end });
      from = index + status.value.length;
    }
  }
  statusHits.sort((a, b) => a.start - b.start);
  if (statusHits.length === 0) {
    return { ok: false, reason: '缺少有效状态（种子、花苗、花苞或花株）' };
  }
  if (statusHits.length > 1) return { ok: false, reason: '同一片段中出现多个状态' };
  const status = statusHits[0] as StatusHit;

  let blockStart: number;
  let blockEnd: number;
  if (flower.end <= status.start) {
    if (text.slice(flower.end, status.start).trim() !== '') {
      return { ok: false, reason: '花名与状态之间存在无法识别的内容' };
    }
    blockStart = flower.start;
    blockEnd = status.end;
  } else if (status.end <= flower.start) {
    if (text.slice(status.end, flower.start).trim() !== '') {
      return { ok: false, reason: '状态与花名之间存在无法识别的内容' };
    }
    blockStart = status.start;
    blockEnd = flower.end;
  } else {
    return { ok: false, reason: '花名与状态重叠，无法解析' };
  }

  let prefix = text.slice(0, blockStart).trim().replace(/[:：]\s*$/, '').trim();
  let suffix = text.slice(blockEnd).trim().replace(/^[:：]\s*/, '').trim();
  if (prefix !== '' && suffix !== '') {
    return { ok: false, reason: '数量位置不明确，存在多余内容' };
  }
  prefix = prefix.trim();
  suffix = suffix.trim();
  const quantityText = prefix || suffix;
  if (!quantityText) return { ok: false, reason: '缺少数量' };
  const qty = parseQuantity(quantityText);
  if (qty === null) return { ok: false, reason: `无法识别的数量或存在多余内容“${quantityText}”` };

  return {
    ok: true,
    item: { id: flower.term.id, stage: status.key, qty },
  };
}

function mergeItem(items: Item[], item: Item): string | null {
  const existing = items.find((entry) => entry.id === item.id && entry.stage === item.stage);
  if (!existing) {
    items.push(item);
    return null;
  }
  const total = existing.qty + item.qty;
  if (!Number.isSafeInteger(total)) return '数量过大';
  existing.qty = total;
  return null;
}

function splitCompound(raw: string): string[] | null {
  const parts = raw
    .split(COMPOUND_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length >= 2 ? parts : null;
}

/**
 * 解析自然语言库存文本。每个片段必须完整对应“花名 + 状态 + 数量”，
 * 不猜测未知花名、不补全省略状态，也不静默丢弃无法识别的片段。
 */
export function parseText(text: string): { items: Item[]; errors: string[] } {
  const items: Item[] = [];
  const errors: string[] = [];
  if (typeof text !== 'string') {
    return { items, errors: ['输入文本无效'] };
  }
  const normalized = normalizeInput(text);
  const segments = normalized.split(SEGMENT_SPLIT);
  for (const segment of segments) {
    const raw = segment.trim();
    if (!raw) continue;
    const direct = parsePiece(raw);
    if (direct.ok) {
      const error = mergeItem(items, direct.item);
      if (error) errors.push(`无法解析“${raw}”：${error}`);
      continue;
    }

    const parts = splitCompound(raw);
    if (parts) {
      const temp: Item[] = [];
      const partErrors: string[] = [];
      let validParts = 0;
      for (const part of parts) {
        const result = parsePiece(part);
        if (!result.ok) {
          partErrors.push(`无法解析“${part}”：${result.reason}`);
          continue;
        }
        const mergeError = mergeItem(temp, result.item);
        if (mergeError) partErrors.push(`无法解析“${part}”：${mergeError}`);
        else validParts += 1;
      }
      if (validParts > 0) {
        for (const item of temp) {
          const mergeError = mergeItem(items, item);
          if (mergeError) partErrors.push(`无法解析“${raw}”：${mergeError}`);
        }
        errors.push(...partErrors);
        continue;
      }
      // 所有子片段都无效时保留整段错误，避免碎片化报错丢失上下文。
    }

    errors.push(`无法解析“${raw}”：${direct.reason}`);
  }
  return { items, errors };
}

/* -------------------------------------------------------------------------- */
/* 纯函数状态操作                                                              */
/* -------------------------------------------------------------------------- */

function dayMoves(history: Snapshot[], date: string): number {
  const daily = history.find((item) => item.date === date);
  if (daily) return daily.moves;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index];
    if (item && item.date.startsWith(`${date} 恢复前备份`)) return item.moves;
  }
  return 0;
}


function makeSnapshot(garden: Garden, date: string, moves: number): Snapshot {
  const snapshotGarden = clone(garden);
  const groups = clone(currentGroups(snapshotGarden));
  return {
    date,
    garden: snapshotGarden,
    groups,
    moves,
  };
}

function upsertDailySnapshot(history: Snapshot[], snapshot: Snapshot): Snapshot[] {
  const index = history.findIndex((item) => item.date === snapshot.date);
  if (index < 0) return [...history, snapshot];
  const result = history.slice();
  result[index] = snapshot;
  return result;
}

function backupSnapshotDate(history: Snapshot[], date: string): string {
  const used = new Set(history.map((item) => item.date));
  const base = `${date} 恢复前备份`;
  if (!used.has(base)) return base;
  let sequence = 2;
  while (used.has(`${base} #${sequence}`)) sequence += 1;
  return `${base} #${sequence}`;
}

function nextLogId(log: Entry[], prefix: string): string {
  const used = new Set(log.map((entry) => entry.id));
  let sequence = 1;
  while (used.has(`${prefix}-${sequence}`)) sequence += 1;
  return `${prefix}-${sequence}`;
}

/**
 * 是否为首页/今日手账应展示的每日新增事件。
 * 沿用历史日志口径：排除盘点、导入、分享码、恢复、方案/初始化等非每日收获记录，
 * 优先识别 daily: 事件，其次按中文文案关键词判断；Planner 与 HarvestBar 共用这一份实现。
 */
export function isDailyGainEntry(entry: Pick<Entry, 'id' | 'date' | 'text' | 'delta'>): boolean {
  if (!Number.isFinite(entry.delta) || entry.delta <= 0) return false;
  const id = entry.id.trim();
  const text = entry.text.trim();
  if (id.startsWith('harvest-') || id.startsWith('确认-')) return false;
  if (/^(pf1|pf2|pf|import|share|calibrate)[-_]/i.test(id)) return false;
  if (/导入|分区计划|恢复|初始化|快照|方案|搬运|分享码|基线|校准|盘点|PF[12]|库存基线|初始库存/.test(text)) {
    return false;
  }
  if (id.startsWith('daily:')) return true;
  return /新增|新购|花苞|收获|获得|入库/.test(text);
}

/**
 * 记录一次库存增量事件。正数增加库存并解锁图鉴，负数扣减库存但不得为负。
 * 相同 eventId 只生效一次。不修改输入对象。
 */
export function record(s: Save, items: Item[], eventId: string, label: string): Save {
  if (typeof eventId !== 'string' || eventId.trim() === '') {
    throw new Error('记录事件失败：eventId 不能为空');
  }
  if (typeof label !== 'string') throw new Error('记录事件失败：label 必须是文本');
  const next = clone(s);
  if (next.log.some((entry) => entry.id === eventId)) return next;

  if (!Array.isArray(items)) throw new Error('记录事件失败：items 必须是数组');
  const normalized: Item[] = [];
  for (const item of items as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('记录事件失败：物品条目必须是对象');
    }
    const candidate = item as Item;
    if (typeof candidate.id !== 'string') {
      throw new Error(`记录事件失败：未知花名“${String(candidate.id)}”`);
    }
    const id = resolveFlowerId(candidate.id);
    if (!FLOWER_IDS.has(id)) {
      throw new Error(`记录事件失败：未知花名“${candidate.id}”`);
    }
    if (!STAGE_KEY_SET.has(candidate.stage)) {
      throw new Error(`记录事件失败：无效阶段“${String(candidate.stage)}”`);
    }
    if (
      typeof candidate.qty !== 'number' ||
      !Number.isFinite(candidate.qty) ||
      !Number.isSafeInteger(candidate.qty)
    ) {
      throw new Error('记录事件失败：数量必须是有限整数');
    }
    normalized.push({ id, stage: candidate.stage, qty: candidate.qty });
  }

  // 兼容尚未经 parseSave 归一化的历史别名库存：合并到标准花名，避免同品种出现两套数量。
  const normalizedStock: Stock = {};
  for (const [rawId, row] of Object.entries(next.garden.stock)) {
    const canonical = resolveFlowerId(rawId);
    const target: Record<Stage, number> = normalizedStock[canonical] ?? {
      seed: 0,
      seedling: 0,
      bud: 0,
      plant: 0,
    };
    for (const stage of STAGE_KEYS) {
      const value = row[stage];
      if (typeof value !== 'number') continue;
      const total = target[stage] + value;
      if (!Number.isSafeInteger(total)) throw new Error('记录事件失败：库存数量超出安全整数范围');
      target[stage] = total;
    }
    normalizedStock[canonical] = target;
  }
  next.garden.stock = normalizedStock;

  const album = new Set(next.garden.album.map((id) => resolveFlowerId(id)));
  let delta = 0;
  for (const item of normalized) {
    if (item.qty === 0) continue;
    const previous = next.garden.stock[item.id];
    const row: Record<Stage, number> = {
      seed: previous?.seed ?? 0,
      seedling: previous?.seedling ?? 0,
      bud: previous?.bud ?? 0,
      plant: previous?.plant ?? 0,
    };
    next.garden.stock[item.id] = row;
    const current = row[item.stage];
    const value = current + item.qty;
    if (!Number.isSafeInteger(value)) throw new Error('记录事件失败：库存数量超出安全整数范围');
    if (value < 0) {
      throw new Error(
        `记录事件失败：库存不足，${item.id}的${stages[item.stage]}现有 ${current}，无法扣减 ${-item.qty}`,
      );
    }
    row[item.stage] = value;
    const nextDelta = delta + item.qty;
    if (!Number.isSafeInteger(nextDelta)) throw new Error('记录事件失败：事件总量超出安全整数范围');
    delta = nextDelta;
    if (item.qty > 0) album.add(item.id);
  }
  next.garden.album = Array.from(album);
  next.log.push({ id: eventId, date: today(), text: label, delta });
  // 新事件会改变库存/解锁状态，既有推荐方案与勾选立即失效；相同 eventId 已在上面提前返回。
  next.plans = [];
  next.checked = [];
  next.selected = 0;
  delete next.planKey;
  return next;
}

/**
 * 更新今日快照：同一天覆盖当日普通快照，不触碰带“恢复前备份”标记的历史条目。
 * groups 由 analyze 计算，moves 保留本地当日已确认的移动步骤累计次数，不因刷新快照而归零。
 */
export function checkpoint(s: Save): Save {
  const next = clone(s);
  const date = today();
  const moves = dayMoves(next.history, date);
  const snapshot = makeSnapshot(next.garden, date, moves);
  next.history = upsertDailySnapshot(next.history, snapshot);
  return next;
}

/**
 * 确认当前选中方案：applyPlan 成功后保存今日快照，写入确认日志，并清空方案与勾选。
 */
export function confirmPlan(s: Save): Save {
  if (!s || !Array.isArray(s.plans) || s.plans.length === 0) {
    throw new Error('确认方案失败：当前没有可确认的方案');
  }
  const selected = s.selected;
  if (!Number.isSafeInteger(selected) || selected < 0 || selected >= s.plans.length) {
    throw new Error('确认方案失败：选中的方案索引无效');
  }
  const plan = s.plans[selected];
  if (!plan) throw new Error('确认方案失败：选中的方案不存在');
  if (!s.planKey || s.planKey !== gardenKey(s.garden)) {
    throw new Error('确认方案失败：推荐已过期，请重新规划');
  }

  const next = plan.phase === 'initial' ? backupInitial(s) : clone(s);
  const date = today();
  const usedMoves = dayMoves(next.history, date);
  const addedMoves = plan.steps.filter((step) => step.kind === 'move').length;
  const beforeTotal = stockTotal(next.garden);
  const applied = applyPlan(next.garden, clone(plan));
  if (applied === null || typeof applied !== 'object') {
    throw new Error('确认方案失败：方案应用未返回有效花园');
  }
  const newGarden = clone(applied);
  if (plan.phase !== undefined) {
    newGarden.confirmedGroups = clone(plan.groups);
  }
  const afterTotal = stockTotal(newGarden);
  const cumulativeMoves = usedMoves + addedMoves;
  if (!Number.isSafeInteger(cumulativeMoves)) {
    throw new Error('确认方案失败：当日调整次数超出安全整数范围');
  }

  next.garden = newGarden;
  next.history = upsertDailySnapshot(next.history, makeSnapshot(newGarden, date, cumulativeMoves));
  next.log.push({
    id: nextLogId(next.log, `确认-${date}`),
    date,
    text: `确认方案：${plan.name}`,
    delta: afterTotal - beforeTotal,
  });
  next.plans = [];
  next.checked = [];
  next.selected = 0;
  delete next.planKey;
  return next;
}

export type PulledFromItem = {
  fieldId: string;
  fieldName: string;
  id: string;
  stage: Stage;
  qty: number;
};

function parseSimpleCoord(key?: string): { x: number; y: number } | null {
  if (!key) return null;
  const idx = key.indexOf(',');
  if (idx <= 0 || idx >= key.length - 1) return null;
  const x = Number(key.slice(0, idx));
  const y = Number(key.slice(idx + 1));
  return Number.isInteger(x) && Number.isInteger(y) ? { x, y } : null;
}

function samePlantExact(a?: Plant, b?: Plant): boolean {
  if (!a && !b) return true;
  return Boolean(a && b && a.id === b.id && a.stage === b.stage);
}

function plantKeyExact(p: Plant): string {
  return `${p.id}\u0000${p.stage}`;
}

function fieldContaining(garden: Garden, key?: string): Field | undefined {
  const pt = parseSimpleCoord(key);
  if (!pt) return undefined;
  return garden.fields.find(
    (f) => pt.x >= f.x && pt.x < f.x + f.w && pt.y >= f.y && pt.y < f.y + f.h,
  );
}

function ensureStockRow(stock: Stock, id: string): Record<Stage, number> {
  let row = stock[id];
  if (!row) {
    row = { seed: 0, seedling: 0, bud: 0, plant: 0 };
    stock[id] = row;
  }
  return row;
}

function rebuildDiffSteps(current: Layout, target: Layout): Step[] {
  const work: Layout = clone(current);
  const steps: Step[] = [];
  const allKeys = Array.from(new Set([...Object.keys(work), ...Object.keys(target)])).sort();

  const needsAdd = new Set<string>();
  const needsRemove = new Set<string>();
  for (const k of allKeys) {
    const cur = work[k];
    const dst = target[k];
    if (samePlantExact(cur, dst)) continue;
    if (cur) needsRemove.add(k);
    if (dst) needsAdd.add(k);
  }

  // 先移除不需要再留在田间（或无法直接配对移动）的旧花，避免占位阻挡
  const targetCount = new Map<string, number>();
  for (const k of needsAdd) {
    const dst = target[k]!;
    const pk = plantKeyExact(dst);
    targetCount.set(pk, (targetCount.get(pk) ?? 0) + 1);
  }
  const sourceCount = new Map<string, number>();
  for (const k of needsRemove) {
    const src = work[k]!;
    const pk = plantKeyExact(src);
    sourceCount.set(pk, (sourceCount.get(pk) ?? 0) + 1);
  }
  for (const k of Array.from(needsRemove)) {
    const src = work[k]!;
    const pk = plantKeyExact(src);
    const needed = targetCount.get(pk) ?? 0;
    const avail = sourceCount.get(pk) ?? 0;
    if (avail > needed) {
      steps.push({ kind: 'remove', from: k, plant: { id: src.id, stage: src.stage }, reason: '收回背包腾出位置' });
      delete work[k];
      needsRemove.delete(k);
      sourceCount.set(pk, avail - 1);
    }
  }

  // 贪心发出目标格当前为空的安全 move；若遇环状互换则临时 remove 一株破环
  let guard = 0;
  const maxGuard = (needsRemove.size + needsAdd.size) * 4 + 16;
  while (needsRemove.size > 0 && guard < maxGuard) {
    guard += 1;
    let moved = false;
    for (const from of Array.from(needsRemove)) {
      const src = work[from];
      if (!src) {
        needsRemove.delete(from);
        continue;
      }
      const pk = plantKeyExact(src);
      let dest: string | undefined;
      for (const to of needsAdd) {
        if (work[to]) continue;
        const dst = target[to];
        if (dst && plantKeyExact(dst) === pk) {
          dest = to;
          break;
        }
      }
      if (!dest) continue;
      steps.push({ kind: 'move', from, to: dest, plant: { id: src.id, stage: src.stage }, reason: '移至目标位置' });
      work[dest] = { id: src.id, stage: src.stage };
      delete work[from];
      needsRemove.delete(from);
      needsAdd.delete(dest);
      moved = true;
      break;
    }
    if (moved) continue;
    // 无空位可直接移入：取一株旧花先收回背包破环
    const pick = needsRemove.values().next().value;
    if (!pick) break;
    const src = work[pick]!;
    steps.push({ kind: 'remove', from: pick, plant: { id: src.id, stage: src.stage }, reason: '先收回背包以便换位' });
    delete work[pick];
    needsRemove.delete(pick);
  }

  // 最后从背包补入所有剩余目标格
  for (const to of Array.from(needsAdd).sort()) {
    const dst = target[to];
    if (!dst || work[to]) continue;
    steps.push({ kind: 'add', to, plant: { id: dst.id, stage: dst.stage }, reason: '按方案种下' });
    work[to] = { id: dst.id, stage: dst.stage };
  }

  return steps;
}

/**
 * 逐条确认当前方案中的某一步（用于「今日微调」一步步生效）。
 * 保持剩余方案步骤与指纹有效；最后一步完成后清空方案并写入 confirmedGroups。
 */
export function confirmPlanStep(
  s: Save,
  stepIndex: number,
  options?: { backup?: boolean },
): Save {
  if (!s || !Array.isArray(s.plans) || s.plans.length === 0) {
    throw new Error('确认步骤失败：当前没有可确认的方案');
  }
  const selected = s.selected;
  if (!Number.isSafeInteger(selected) || selected < 0 || selected >= s.plans.length) {
    throw new Error('确认步骤失败：选中的方案索引无效');
  }
  const plan = s.plans[selected];
  if (!plan) throw new Error('确认步骤失败：选中的方案不存在');
  if (!s.planKey || s.planKey !== gardenKey(s.garden)) {
    throw new Error('确认步骤失败：推荐已过期，请重新规划');
  }
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 || stepIndex >= plan.steps.length) {
    throw new Error('确认步骤失败：步骤编号无效');
  }
  const step = plan.steps[stepIndex]!;
  const next = options?.backup ? backupInitial(s) : clone(s);
  const g = next.garden;
  const locks = new Set(g.locks);
  const ensureEditable = (key: string | undefined, role: string): string => {
    if (!key) throw new Error(`确认步骤失败：缺少${role}坐标`);
    const field = fieldContaining(g, key);
    if (!field) throw new Error(`确认步骤失败：${role}坐标 ${key} 不在花田内`);
    if (field.locked || locks.has(key)) throw new Error(`确认步骤失败：${role}格 ${key} 已锁定`);
    return key;
  };
  const ensureEmptySpot = (key: string): void => {
    if (g.tiles[key] !== undefined) throw new Error(`确认步骤失败：目标格 ${key} 不可种植`);
    const existing = g.layout[key];
    if (existing) {
      throw new Error(`目标格（${key}）当前还有「${existing.id}」，请先确认移走该格的步骤`);
    }
  };

  if (step.kind === 'add') {
    const to = ensureEditable(step.to, '目标');
    ensureEmptySpot(to);
    const row = ensureStockRow(g.stock, step.plant.id);
    if (row[step.plant.stage] < 1) {
      throw new Error(`确认步骤失败：背包中「${step.plant.id}${stages[step.plant.stage]}」数量不足`);
    }
    row[step.plant.stage] -= 1;
    g.layout[to] = { id: step.plant.id, stage: step.plant.stage };
  } else if (step.kind === 'remove') {
    const from = ensureEditable(step.from, '起点');
    const source = g.layout[from];
    if (!source || source.id !== step.plant.id || source.stage !== step.plant.stage) {
      throw new Error(`确认步骤失败：起点格 ${from} 花株与步骤不一致`);
    }
    delete g.layout[from];
    const row = ensureStockRow(g.stock, step.plant.id);
    row[step.plant.stage] += 1;
  } else {
    const from = ensureEditable(step.from, '起点');
    const to = ensureEditable(step.to, '目标');
    if (from === to) throw new Error('确认步骤失败：起点与目标不能相同');
    const source = g.layout[from];
    if (!source || source.id !== step.plant.id || source.stage !== step.plant.stage) {
      throw new Error(`确认步骤失败：起点格 ${from} 花株与步骤不一致`);
    }
    ensureEmptySpot(to);
    delete g.layout[from];
    g.layout[to] = { id: step.plant.id, stage: step.plant.stage };
  }

  const remainingSteps = plan.steps.filter((_, idx) => idx !== stepIndex);
  const date = today();
  const usedMoves = dayMoves(next.history, date);
  const addedMove = step.kind === 'move' ? 1 : 0;
  next.history = upsertDailySnapshot(next.history, makeSnapshot(g, date, usedMoves + addedMove));
  const actionLabel = step.kind === 'add' ? '种下' : step.kind === 'remove' ? '收回' : '移动';
  next.log.push({
    id: nextLogId(next.log, `微调-${date}`),
    date,
    text: `确认微调：${actionLabel} ${step.plant.id}（${stages[step.plant.stage]}）`,
    delta: 0,
  });

  if (remainingSteps.length === 0) {
    if (plan.phase !== undefined) g.confirmedGroups = clone(plan.groups);
    next.plans = [];
    next.checked = [];
    next.selected = 0;
    delete next.planKey;
  } else {
    next.plans = [{ ...clone(plan), steps: clone(remainingSteps) }];
    next.checked = [];
    next.selected = 0;
    next.planKey = gardenKey(g);
  }
  return next;
}

/**
 * 逐田确认当前方案中的某一块农田（用于「全园重排」一块块确认生效）。
 * 先把该田需要更换的旧花收回背包，再优先从背包种入新花；背包不足时自动从其他未确认且需要调整的旧田调拨，
 * 确保任意顺序确认都不卡死且全园库存 100% 守恒。
 */
export function confirmPlanField(
  s: Save,
  fieldId: string,
  options?: { backup?: boolean },
): { save: Save; pulledFrom: PulledFromItem[] } {
  if (!s || !Array.isArray(s.plans) || s.plans.length === 0) {
    throw new Error('确认田块失败：当前没有可确认的方案');
  }
  const selected = s.selected;
  if (!Number.isSafeInteger(selected) || selected < 0 || selected >= s.plans.length) {
    throw new Error('确认田块失败：选中的方案索引无效');
  }
  const plan = s.plans[selected];
  if (!plan) throw new Error('确认田块失败：选中的方案不存在');
  if (!s.planKey || s.planKey !== gardenKey(s.garden)) {
    throw new Error('确认田块失败：推荐已过期，请重新规划');
  }
  const targetField = s.garden.fields.find((f) => f.id === fieldId);
  if (!targetField) throw new Error('确认田块失败：未找到指定农田');
  if (targetField.locked) throw new Error(`确认田块失败：「${targetField.name}」已锁定`);

  const next = options?.backup ? backupInitial(s) : clone(s);
  const g = next.garden;
  const locks = new Set(g.locks);
  const fieldKeys: string[] = [];
  for (let y = targetField.y; y < targetField.y + targetField.h; y += 1) {
    for (let x = targetField.x; x < targetField.x + targetField.w; x += 1) {
      fieldKeys.push(`${x},${y}`);
    }
  }
  const fieldKeySet = new Set(fieldKeys);
  const beforeMoves = new Map<string, number>();
  let changedCells = 0;

  // 1. 先把该田内需要改变的旧花退回背包
  for (const key of fieldKeys) {
    if (locks.has(key) || g.tiles[key] !== undefined) continue;
    const before = g.layout[key];
    const after = plan.layout[key];
    if (samePlantExact(before, after)) continue;
    changedCells += 1;
    if (before) {
      const row = ensureStockRow(g.stock, before.id);
      row[before.stage] += 1;
      delete g.layout[key];
      const pk = plantKeyExact(before);
      beforeMoves.set(pk, (beforeMoves.get(pk) ?? 0) + 1);
    }
  }

  if (changedCells === 0) {
    return { save: next, pulledFrom: [] };
  }

  // 2. 按目标摆法种入该田；背包不足时从其他尚未匹配目标的未锁旧田调拨
  const pulledMap = new Map<string, PulledFromItem>();
  const addPulled = (donorField: Field, plant: Plant): void => {
    const key = `${donorField.id}\u0000${plant.id}\u0000${plant.stage}`;
    const prev = pulledMap.get(key);
    if (prev) prev.qty += 1;
    else {
      pulledMap.set(key, {
        fieldId: donorField.id,
        fieldName: donorField.name,
        id: plant.id,
        stage: plant.stage,
        qty: 1,
      });
    }
  };

  for (const key of fieldKeys) {
    if (locks.has(key) || g.tiles[key] !== undefined) continue;
    const after = plan.layout[key];
    if (!after || g.layout[key]) continue;
    const row = ensureStockRow(g.stock, after.id);
    if (row[after.stage] > 0) {
      row[after.stage] -= 1;
      g.layout[key] = { id: after.id, stage: after.stage };
      continue;
    }
    let donorKey: string | undefined;
    let donorField: Field | undefined;
    for (const [k, pl] of Object.entries(g.layout)) {
      if (fieldKeySet.has(k) || locks.has(k)) continue;
      if (pl.id !== after.id || pl.stage !== after.stage) continue;
      if (samePlantExact(plan.layout[k], pl)) continue;
      const df = fieldContaining(g, k);
      if (!df || df.locked) continue;
      donorKey = k;
      donorField = df;
      break;
    }
    if (!donorKey || !donorField) {
      throw new Error(`确认田块失败：缺少「${after.id}${stages[after.stage]}」可供摆入`);
    }
    delete g.layout[donorKey];
    g.layout[key] = { id: after.id, stage: after.stage };
    addPulled(donorField, after);
  }

  // 3. 重新计算剩余无碰撞步骤；若全部格子均与方案一致则完成本次重排
  const remainingSteps = rebuildDiffSteps(g.layout, plan.layout);
  const date = today();
  const usedMoves = dayMoves(next.history, date);
  const addedMoves = remainingSteps.length === 0 ? 0 : Math.max(0, Array.from(pulledMap.values()).reduce((sum, it) => sum + it.qty, 0));
  next.history = upsertDailySnapshot(next.history, makeSnapshot(g, date, usedMoves + addedMoves));
  next.log.push({
    id: nextLogId(next.log, `确认田块-${date}`),
    date,
    text: `确认田块：${targetField.name}`,
    delta: 0,
  });

  if (remainingSteps.length === 0) {
    if (plan.phase !== undefined) g.confirmedGroups = clone(plan.groups);
    next.plans = [];
    next.checked = [];
    next.selected = 0;
    delete next.planKey;
  } else {
    next.plans = [{ ...clone(plan), steps: remainingSteps }];
    next.checked = [];
    next.selected = 0;
    next.planKey = gardenKey(g);
  }
  return { save: next, pulledFrom: Array.from(pulledMap.values()) };
}

/** 确认框之前不写入，提交回调在同一事务内先备份、再覆盖。 */
export async function executeRecommendation(
  s: Save,
  ask: (message: string) => boolean,
  commit: (next: Save, original?: Save) => Promise<boolean>,
): Promise<boolean> {
  const p = s.plans[s.selected];
  if (!p || !s.planKey || s.planKey !== gardenKey(s.garden)) throw new Error('推荐已过期，请重新规划');
  if (p.phase === 'initial') {
    const count = (kind: Step['kind']) => p.steps.filter((step) => step.kind === kind).length;
    if (!ask(`确认执行全园重排？\n新增 ${count('add')} 株，移动 ${count('move')} 株，回收 ${count('remove')} 株。\n将改变当前布局，执行前会自动保存完整原始存档。`)) return false;
  }
  return commit(confirmPlan(s), p.phase === 'initial' ? s : undefined);
}


/**
 * 恢复指定历史快照。恢复前先把当前状态追加为带“恢复前备份”标记的独立快照，
 * 保留完整日志以防同一事件在恢复后被重复收获。
 */
export function restore(s: Save, index: number): Save {
  if (!Number.isSafeInteger(index) || index < 0 || index >= s.history.length) {
    throw new Error('恢复历史失败：历史快照索引无效');
  }
  const target = s.history[index];
  if (!target) throw new Error('恢复历史失败：目标快照不存在');

  const next = clone(s);
  const date = today();
  const backupDate = backupSnapshotDate(next.history, date);
  const moves = dayMoves(next.history, date);
  const backup = makeSnapshot(next.garden, backupDate, moves);
  next.history.push(backup);
  next.garden = clone(target.garden);
  next.plans = [];
  next.checked = [];
  next.selected = 0;
  delete next.planKey;
  return next;
}

/**
 * 重新规划前备份当前状态：仅在 history 末尾追加独立快照（深拷贝花园并按当前布局 analyze），
 * 不改动布局、库存、日志、方案与勾选。沿用“恢复前备份”日期序列，重复调用不覆盖旧记录。
 */
export function backupInitial(s: Save, original: Save = s): Save {
  const next = clone(s);
  const date = today();
  const backupDate = backupSnapshotDate(next.history, date);
  const moves = dayMoves(next.history, date);
  next.history.push(makeSnapshot(original.garden, backupDate, moves));
  return next;
}

/**
 * 直接更新花园，并清空方案与勾选。
 */
export function changed(s: Save, g: Garden): Save {
  const next = clone(s);
  next.garden = clone(g);
  next.plans = [];
  next.checked = [];
  next.selected = 0;
  delete next.planKey;
  return next;
}

/* -------------------------------------------------------------------------- */
/* IndexedDB 持久化                                                            */
/* -------------------------------------------------------------------------- */

let memorySave: string | null = null;
let memoryBeforeWizard: string | null = null;
let memoryBeforeReorder: string | null = null;

function hasIndexedDB(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function isBrowserLike(): boolean {
  return typeof window !== 'undefined' || typeof document !== 'undefined';
}

function storageMode(): 'indexeddb' | 'memory' {
  if (hasIndexedDB()) return 'indexeddb';
  if (isBrowserLike()) {
    throw new Error('本地存储不可用：当前浏览器无法使用 IndexedDB，请检查隐私模式或站点存储权限');
  }
  return 'memory';
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(new Error(`无法打开本地存档数据库：${errorText(error)}`));
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(new Error(`无法打开本地存档数据库：${request.error?.message ?? '未知错误'}`));
    request.onblocked = () => reject(new Error('无法打开本地存档数据库：其他页面正在占用'));
  });
}

async function idbRead(key: string): Promise<string | null> {
  const db = await openDatabase();
  try {
    return await new Promise<string | null>((resolve, reject) => {
      let value: unknown;
      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(STORE_NAME, 'readonly');
      } catch (error) {
        reject(new Error(`读取本地存档失败：${errorText(error)}`));
        return;
      }
      transaction.oncomplete = () => {
        if (value === undefined || value === null) {
          resolve(null);
        } else if (typeof value === 'string') {
          resolve(value);
        } else {
          reject(new Error('本地存档格式无效：存储内容不是文本'));
        }
      };
      transaction.onerror = () =>
        reject(new Error(`读取本地存档失败：${transaction.error?.message ?? '未知错误'}`));
      transaction.onabort = () => reject(new Error('读取本地存档失败：事务中止'));
      try {
        const request = transaction.objectStore(STORE_NAME).get(key);
        request.onsuccess = () => {
          value = request.result;
        };
      } catch (error) {
        reject(new Error(`读取本地存档失败：${errorText(error)}`));
      }
    });
  } finally {
    db.close();
  }
}

async function idbWrite(raw: string, original?: string, reorder?: string): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(STORE_NAME, 'readwrite');
      } catch (error) {
        reject(new Error(`保存本地存档失败：${errorText(error)}`));
        return;
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () =>
        reject(new Error(`保存本地存档失败：${transaction.error?.message ?? '未知错误'}`));
      transaction.onabort = () => reject(new Error('保存本地存档失败：事务中止'));
      try {
        const store = transaction.objectStore(STORE_NAME);
        if (original !== undefined) store.put(original, BEFORE_WIZARD);
        if (reorder !== undefined) store.put(reorder, BEFORE_REORDER);
        store.put(raw, RECORD_KEY);
      } catch (error) {
        transaction.abort();
        reject(new Error(`保存本地存档失败：${errorText(error)}`));
      }
    });
  } finally {
    db.close();
  }
}

/**
 * 从独立 IndexedDB 数据库读取存档。无数据时返回 fresh()。
 * 在没有 IndexedDB 的运行环境（如纯 Node 测试）退回模块内存存储，保证接口可用。
 */
export async function load(source: 'current' | 'before-wizard' | 'before-reorder' = 'current'): Promise<Save> {
  if (source === BEFORE_REORDER) {
    const raw = storageMode() === 'memory' ? memoryBeforeReorder : await idbRead(BEFORE_REORDER);
    if (!raw) throw new Error('暂无全园重排前的完整备份');
    return parseImportedSave(raw);
  }
  if (source === BEFORE_WIZARD) {
    const original = storageMode() === 'memory' ? memoryBeforeWizard : await idbRead(BEFORE_WIZARD);
    if (!original) throw new Error('暂无重新开园前的完整备份');
    return parseImportedSave(original);
  }
  const mode = storageMode();
  if (mode === 'memory') {
    if (memorySave === null) return fresh();
    return parseImportedSave(memorySave);
  }
  const raw = await idbRead(RECORD_KEY);
  if (raw === null) return fresh();
  return parseImportedSave(raw);
}

/**
 * 校验存档后写入独立 IndexedDB 数据库。
 */
export async function save(s: Save, beforeWizard?: Save, beforeReorder?: Save): Promise<void> {
  const mode = storageMode();
  let raw: string | undefined;
  try {
    raw = JSON.stringify(s);
  } catch (error) {
    throw new Error(`保存存档失败：无法序列化为 JSON（${errorText(error)}）`);
  }
  if (typeof raw !== 'string') throw new Error('保存存档失败：存档必须是对象');
  parseSave(raw);
  const original = beforeWizard && JSON.stringify(beforeWizard);
  if (original !== undefined) parseSave(original);
  const reorder = beforeReorder && JSON.stringify(beforeReorder);
  if (reorder !== undefined) parseSave(reorder);
  if (mode === 'memory') {
    if (reorder !== undefined) memoryBeforeReorder = reorder;
    if (original !== undefined) memoryBeforeWizard = original;
    memorySave = raw;
    return;
  }
  await idbWrite(raw, original, reorder);
}
