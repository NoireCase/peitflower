import { flowers, modes } from './data';
import type {
  Field,
  Garden,
  Group,
  Item,
  Layout,
  Mode,
  Phase,
  Plan,
  Plant,
  Policy,
  Recipe,
  Rules,
  Stage,
  Step,
  Stock,
} from './model';
import {
  hardParentStageAllowed,
  hardPlantCellAllowed,
  hardSpaceCellAllowed,
  newRecipeRuleViolations,
  normalizeGardenV2,
  planGarden,
  recipeSpeciesValid,
} from './placement';
import { neighbors, policyFor, recipeKey, speciesOf } from './tasks';
import { requiresStrictRows } from './zones';

/* ------------------------------------------------------------------ */
/* 基础常量与坐标工具                                                   */
/* ------------------------------------------------------------------ */

type Strategy = 'addFirst' | 'moveFirst';
type OptionKind = 'pair' | 'add' | 'pure' | 'movePair' | 'moveAdd' | 'moveBoth';
type LegacyMode = Exclude<Mode, 'gold' | 'purple' | 'multi' | 'balanced'>;

function legacyObjective(mode: Mode): LegacyMode {
  switch (mode) {
    case 'album':
    case 'yield':
    case 'target':
    case 'rare':
    case 'least':
    case 'balance':
      return mode;
    default:
      return 'album';
  }
}

const STAGE_PRIORITY: readonly Stage[] = ['plant', 'bud', 'seedling', 'seed'];
const ALL_STAGES: readonly Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const KIND_RANK: Record<OptionKind, number> = {
  pair: 0,
  add: 1,
  movePair: 2,
  pure: 3,
  moveAdd: 4,
  moveBoth: 5,
};

const MAX_PAIR_OPTIONS = 6;
const MAX_ADD_OPTIONS = 6;
const MAX_MOVE_OPTIONS = 4;
const MAX_MOVE_ADD_OPTIONS = 2;

interface CoordInfo {
  key: string;
  x: number;
  y: number;
}

interface Neighbor {
  anchorFlower: string;
  partnerFlower: string;
  anchorIsA: boolean;
}

function coordKey(x: number, y: number): string {
  return `${x},${y}`;
}

function parseCoord(coord: string): { x: number; y: number } | null {
  if (typeof coord !== 'string') return null;
  const match = /^(-?\d+),(-?\d+)$/.exec(coord);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
  if (coord !== `${x},${y}`) return null;
  return { x, y };
}

function compareXY(ax: number, ay: number, bx: number, by: number): number {
  if (ay !== by) return ay - by;
  return ax - bx;
}

function compareCoordInfo(a: CoordInfo, b: CoordInfo): number {
  return compareXY(a.x, a.y, b.x, b.y);
}

function isStage(value: unknown): value is Stage {
  return value === 'seed' || value === 'seedling' || value === 'bud' || value === 'plant';
}

function geometricDistance(dx: number, dy: number, diagonal: boolean): number {
  return diagonal ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.abs(dx) + Math.abs(dy);
}

const offsetCache = new Map<string, readonly [number, number][]>();

function offsetsFor(radius: number, diagonal: boolean): readonly [number, number][] {
  const cacheKey = `${radius}|${diagonal}`;
  const cached = offsetCache.get(cacheKey);
  if (cached) return cached;
  const list: [number, number][] = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      if (dx === 0 && dy === 0) continue;
      const distance = geometricDistance(dx, dy, diagonal);
      if (distance >= 1 && distance <= radius) list.push([dx, dy]);
    }
  }
  list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  offsetCache.set(cacheKey, list);
  return list;
}

/* ------------------------------------------------------------------ */
/* 库存与状态工具                                                       */
/* ------------------------------------------------------------------ */

function rawStockCount(stock: Stock, id: string, stage: Stage): number {
  const rec = stock[id];
  if (!rec) return 0;
  const value = rec[stage];
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function eligibleStockTotal(stock: Stock, id: string, eligible: ReadonlySet<Stage>): number {
  let total = 0;
  for (const stage of ALL_STAGES) {
    if (eligible.has(stage)) total += rawStockCount(stock, id, stage);
  }
  return total;
}

function preferredStage(rules: Rules): Stage {
  const eligible = Array.isArray(rules.eligible) ? rules.eligible : [];
  for (const stage of STAGE_PRIORITY) {
    if (eligible.includes(stage)) return stage;
  }
  return eligible[0] ?? 'plant';
}

function preferredStagesOf(rules: Rules): Stage[] {
  const eligible = Array.isArray(rules.eligible) ? rules.eligible : [];
  const set = new Set<Stage>(eligible);
  const preferred = STAGE_PRIORITY.filter((stage) => set.has(stage));
  if (preferred.length > 0) return preferred;
  return eligible.length > 0 ? [eligible[0] as Stage] : [];
}

/** 按首选状态优先，计算库存中能否凑出 qty 株可用亲本；返回每株使用的状态。 */
function planStockStages(stock: Stock, rules: Rules, id: string, qty: number): Stage[] | null {
  if (qty <= 0) return [];
  let remaining = qty;
  const chosen: Stage[] = [];
  for (const stage of preferredStagesOf(rules)) {
    const have = rawStockCount(stock, id, stage);
    const take = Math.min(have, remaining);
    for (let i = 0; i < take; i++) chosen.push(stage);
    remaining -= take;
    if (remaining <= 0) break;
  }
  return remaining <= 0 && chosen.length === qty ? chosen : null;
}

function cloneStock(stock: Stock): Stock {
  const out: Stock = {};
  for (const id of Object.keys(stock ?? {})) {
    out[id] = {
      seed: rawStockCount(stock, id, 'seed'),
      seedling: rawStockCount(stock, id, 'seedling'),
      bud: rawStockCount(stock, id, 'bud'),
      plant: rawStockCount(stock, id, 'plant'),
    };
  }
  return out;
}

function cloneLayout(layout: Layout): Layout {
  const out: Layout = {};
  for (const key of Object.keys(layout ?? {})) {
    const plant = layout[key];
    if (plant) out[key] = { id: plant.id, stage: plant.stage };
  }
  return out;
}

function cloneStep(step: Step): Step {
  const out: Step = {
    kind: step.kind,
    plant: { id: step.plant.id, stage: step.plant.stage },
    reason: step.reason,
  };
  if (step.from !== undefined) out.from = step.from;
  if (step.to !== undefined) out.to = step.to;
  return out;
}

function deductStockInternal(stock: Stock, id: string, stage: Stage, qty: number): void {
  let rec = stock[id];
  if (!rec) {
    rec = { seed: 0, seedling: 0, bud: 0, plant: 0 };
    stock[id] = rec;
  }
  if ((rec[stage] ?? 0) < qty) {
    throw new Error(`内部规划错误：库存不足 ${id}（${stage}）`);
  }
  rec[stage] = rec[stage] - qty;
}

/* ------------------------------------------------------------------ */
/* 棋盘：田、格子、锁定、距离与可种植格                                   */
/* ------------------------------------------------------------------ */

class Board {
  readonly g: Garden;
  readonly locks: Set<string>;
  readonly dist: number;
  readonly diagonal: boolean;
  readonly eligible: Set<Stage>;
  private placeable: CoordInfo[] | null = null;

  constructor(g: Garden) {
    this.g = g;
    this.locks = new Set<string>(Array.isArray(g.locks) ? g.locks : []);
    const rawDistance = Number(g.rules?.distance ?? 1);
    this.dist = Number.isFinite(rawDistance)
      ? Math.max(1, Math.min(2, Math.trunc(rawDistance) || 1))
      : 1;
    this.diagonal = Boolean(g.rules?.diagonal);
    const eligible = Array.isArray(g.rules?.eligible) ? g.rules.eligible : [];
    this.eligible = new Set<Stage>(eligible);
  }

  private inField(field: { x: number; y: number; w: number; h: number }, x: number, y: number): boolean {
    return x >= field.x && x < field.x + field.w && y >= field.y && y < field.y + field.h;
  }

  insideAnyField(x: number, y: number): boolean {
    return (this.g.fields ?? []).some((field) => this.inField(field, x, y));
  }

  insideLockedField(x: number, y: number): boolean {
    return (this.g.fields ?? []).some((field) => field.locked && this.inField(field, x, y));
  }

  isLockedCoord(coord: string, x?: number, y?: number): boolean {
    if (this.locks.has(coord)) return true;
    const pos = x !== undefined && y !== undefined ? { x, y } : parseCoord(coord);
    if (!pos) return true;
    return this.insideLockedField(pos.x, pos.y);
  }

  /** 新花株能否种在此格：田内、未锁定、非道路/阻挡/关闭/保留格。 */
  canPlaceFlower(coord: string, x?: number, y?: number): boolean {
    const pos = x !== undefined && y !== undefined ? { x, y } : parseCoord(coord);
    if (!pos) return false;
    if (!this.insideAnyField(pos.x, pos.y)) return false;
    if (this.insideLockedField(pos.x, pos.y)) return false;
    if (this.locks.has(coord)) return false;
    const tile = this.g.tiles?.[coord];
    return tile !== 'road' && tile !== 'block' && tile !== 'off' && tile !== 'reserve';
  }

  /** 子代空位能否使用：reserve 可作为子代空位；整田锁定不排除已有组合，显式锁定空位仍排除。 */
  canReserveSpace(coord: string, x?: number, y?: number): boolean {
    const pos = x !== undefined && y !== undefined ? { x, y } : parseCoord(coord);
    if (!pos) return false;
    if (!this.insideAnyField(pos.x, pos.y)) return false;
    if (this.locks.has(coord)) return false;
    const tile = this.g.tiles?.[coord];
    return tile !== 'road' && tile !== 'block' && tile !== 'off';
  }

  /** 现有花株能否移动/移除（不检查格子是否有花）。 */
  canModifyCell(coord: string, x?: number, y?: number): boolean {
    const pos = x !== undefined && y !== undefined ? { x, y } : parseCoord(coord);
    if (!pos) return false;
    if (!this.insideAnyField(pos.x, pos.y)) return false;
    if (this.insideLockedField(pos.x, pos.y)) return false;
    return !this.locks.has(coord);
  }

  offsets(): readonly [number, number][] {
    return offsetsFor(this.dist, this.diagonal);
  }

  nearOffsets(): readonly [number, number][] {
    return offsetsFor(1, this.diagonal);
  }

  /** 所有静态可种植格（忽略当前占用与预留），按 y、x 排序。 */
  getPlaceableCells(): CoordInfo[] {
    if (this.placeable) return this.placeable;
    const seen = new Set<string>();
    const cells: CoordInfo[] = [];
    for (const field of this.g.fields ?? []) {
      if (field.locked) continue;
      if (field.w <= 0 || field.h <= 0) continue;
      for (let y = field.y; y < field.y + field.h; y++) {
        for (let x = field.x; x < field.x + field.w; x++) {
          const key = coordKey(x, y);
          if (seen.has(key)) continue;
          seen.add(key);
          if (this.canPlaceFlower(key, x, y)) cells.push({ key, x, y });
        }
      }
    }
    cells.sort(compareCoordInfo);
    this.placeable = cells;
    return cells;
  }
}

function isOccupied(
  layout: Layout,
  key: string,
  overrides?: ReadonlyMap<string, Plant | null>,
): boolean {
  if (overrides && overrides.has(key)) return overrides.get(key) != null;
  return Boolean(layout[key]);
}

function isUsableParentAt(
  board: Board,
  layout: Layout,
  key: string,
  x: number,
  y: number,
  expectedId: string,
): boolean {
  const plant = layout[key];
  if (!plant || plant.id !== expectedId) return false;
  if (!board.eligible.has(plant.stage)) return false;
  if (!board.insideAnyField(x, y)) return false;
  const tile = board.g.tiles?.[key];
  if (tile === 'road' || tile === 'block' || tile === 'off' || tile === 'reserve') return false;
  return true;
}

function buildEligiblePlantIndex(
  board: Board,
  layout: Layout,
  used?: ReadonlySet<string>,
): Map<string, CoordInfo[]> {
  const index = new Map<string, CoordInfo[]>();
  for (const key of Object.keys(layout ?? {})) {
    const plant = layout[key];
    if (!plant) continue;
    if (used && used.has(key)) continue;
    if (!board.eligible.has(plant.stage)) continue;
    const pos = parseCoord(key);
    if (!pos) continue;
    if (!board.insideAnyField(pos.x, pos.y)) continue;
    const tile = board.g.tiles?.[key];
    if (tile === 'road' || tile === 'block' || tile === 'off' || tile === 'reserve') continue;
    const info: CoordInfo = { key, x: pos.x, y: pos.y };
    const list = index.get(plant.id);
    if (list) list.push(info);
    else index.set(plant.id, [info]);
  }
  for (const list of index.values()) list.sort(compareCoordInfo);
  return index;
}

/* ------------------------------------------------------------------ */
/* 隔离与子代空位                                                       */
/* ------------------------------------------------------------------ */

function groupIsIsolatedWith(
  board: Board,
  layout: Layout,
  pa: CoordInfo,
  pb: CoordInfo,
  overrides?: ReadonlyMap<string, Plant | null>,
): boolean {
  if (!board.g.rules.isolate) return true;
  const ignore = new Set<string>([pa.key, pb.key]);
  const near = board.nearOffsets();
  for (const parent of [pa, pb]) {
    for (const [dx, dy] of near) {
      const nx = parent.x + dx;
      const ny = parent.y + dy;
      const key = coordKey(nx, ny);
      if (ignore.has(key)) continue;
      if (isOccupied(layout, key, overrides)) return false;
    }
  }
  return true;
}

function isBetterSpace(board: Board, a: CoordInfo, b: CoordInfo): boolean {
  const reserveA = board.g.tiles?.[a.key] === 'reserve' ? 0 : 1;
  const reserveB = board.g.tiles?.[b.key] === 'reserve' ? 0 : 1;
  if (reserveA !== reserveB) return reserveA < reserveB;
  return compareCoordInfo(a, b) < 0;
}

function findSpaceForPair(
  board: Board,
  layout: Layout,
  reserved: ReadonlySet<string>,
  pa: CoordInfo,
  pb: CoordInfo,
  overrides?: ReadonlyMap<string, Plant | null>,
): CoordInfo | null {
  const candidates = new Map<string, CoordInfo>();
  const offsets = board.offsets();
  const spawnEither = board.g.rules.spawn === 'either';

  const tryAdd = (x: number, y: number): void => {
    const key = coordKey(x, y);
    if (candidates.has(key)) return;
    if (reserved.has(key)) return;
    if (isOccupied(layout, key, overrides)) return;
    if (!board.canReserveSpace(key, x, y)) return;
    candidates.set(key, { key, x, y });
  };

  if (spawnEither) {
    for (const [dx, dy] of offsets) tryAdd(pa.x + dx, pa.y + dy);
    for (const [dx, dy] of offsets) tryAdd(pb.x + dx, pb.y + dy);
  } else {
    for (const [dx, dy] of offsets) {
      const nx = pa.x + dx;
      const ny = pa.y + dy;
      const db = geometricDistance(nx - pb.x, ny - pb.y, board.diagonal);
      if (db < 1 || db > board.dist) continue;
      tryAdd(nx, ny);
    }
  }

  let best: CoordInfo | null = null;
  for (const candidate of candidates.values()) {
    if (!best || isBetterSpace(board, candidate, best)) best = candidate;
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* 导出：配方可用性、缺口与现有布局分析                                   */
/* ------------------------------------------------------------------ */

export function available(g: Garden): Recipe[] {
  const communityAllowed = Boolean(g.rules.community);
  return (g.recipes ?? []).filter(
    (recipe) =>
      recipe.enabled &&
      recipe.status !== 'unknown' &&
      (recipe.status !== 'community' || communityAllowed) &&
      recipeSpeciesValid(recipe.a, recipe.b, recipe.child),
  );
}

export function missing(g: Garden, r: Recipe): Item[] {
  const rules = g.rules;
  const eligible = new Set<Stage>(Array.isArray(rules.eligible) ? rules.eligible : []);
  const existing = new Map<string, number>();
  for (const key of Object.keys(g.layout ?? {})) {
    const plant = g.layout[key];
    if (!plant) continue;
    if (!eligible.has(plant.stage)) continue;
    existing.set(plant.id, (existing.get(plant.id) ?? 0) + 1);
  }

  const availableCount = (id: string): number => {
    return (existing.get(id) ?? 0) + eligibleStockTotal(g.stock ?? {}, id, eligible);
  };

  const stage = preferredStage(rules);
  const items: Item[] = [];
  if (r.a === r.b) {
    const deficit = 2 - availableCount(r.a);
    if (deficit > 0) items.push({ id: r.a, stage, qty: deficit });
    return items;
  }

  const deficitA = 1 - availableCount(r.a);
  if (deficitA > 0) items.push({ id: r.a, stage, qty: deficitA });
  const deficitB = 1 - availableCount(r.b);
  if (deficitB > 0) items.push({ id: r.b, stage, qty: deficitB });
  return items;
}

export function analyze(g: Garden): Group[] {
  const rawLimit = g.rules.limit;
  let cap = Infinity;
  if (rawLimit !== null && rawLimit !== undefined) {
    const numeric = Number(rawLimit);
    cap = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : Infinity;
  }
  if (cap <= 0) return [];

  const board = new Board(g);
  const usableRecipes = available(g);
  if (usableRecipes.length === 0) return [];
  // 指定目标模式且存在组数上限时，已具备的目标组优先占用上限名额。
  const recipes =
    Number.isFinite(cap) && g.mode === 'target' && g.target
      ? [
          ...usableRecipes.filter((recipe) => recipe.child === g.target),
          ...usableRecipes.filter((recipe) => recipe.child !== g.target),
        ]
      : usableRecipes;

  const index = buildEligiblePlantIndex(board, g.layout);
  const usedParents = new Set<string>();
  const reservedSpaces = new Set<string>();
  const groups: Group[] = [];

  recipeLoop: for (const recipe of recipes) {
    if (groups.length >= cap) break;
    const sameFlower = recipe.a === recipe.b;
    const listA = index.get(recipe.a);
    if (!listA || listA.length === 0) continue;

    for (const pa of listA) {
      if (groups.length >= cap) break recipeLoop;
      if (usedParents.has(pa.key)) continue;

      const partners: CoordInfo[] = [];
      for (const [dx, dy] of board.offsets()) {
        const nx = pa.x + dx;
        const ny = pa.y + dy;
        const key = coordKey(nx, ny);
        if (usedParents.has(key)) continue;

        if (sameFlower) {
          if (compareXY(pa.x, pa.y, nx, ny) >= 0) continue;
          if (!isUsableParentAt(board, g.layout, key, nx, ny, recipe.a)) continue;
        } else {
          if (!isUsableParentAt(board, g.layout, key, nx, ny, recipe.b)) continue;
        }
        partners.push({ key, x: nx, y: ny });
      }
      partners.sort(compareCoordInfo);

      for (const partner of partners) {
        if (usedParents.has(partner.key)) continue;
        if (!groupIsIsolatedWith(board, g.layout, pa, partner)) continue;
        const space = findSpaceForPair(board, g.layout, reservedSpaces, pa, partner);
        if (!space) continue;

        usedParents.add(pa.key);
        usedParents.add(partner.key);
        reservedSpaces.add(space.key);
        groups.push({
          a: pa.key,
          b: partner.key,
          space: space.key,
          child: recipe.child,
        });
        if (groups.length >= cap) break recipeLoop;
        break; // 同一亲本只计入一个组
      }
    }
  }

  return groups;
}

/* ------------------------------------------------------------------ */
/* 导出：严格校验并执行方案                                               */
/* ------------------------------------------------------------------ */

function requireCoord(value: string | undefined, label: string, stepNo: number): CoordInfo {
  if (typeof value !== 'string') {
    throw new Error(`第${stepNo}步非法：${label}坐标缺失`);
  }
  const pos = parseCoord(value);
  if (!pos) {
    throw new Error(`第${stepNo}步非法：${label}坐标「${value}」格式错误`);
  }
  return { key: value, x: pos.x, y: pos.y };
}

function requirePlant(value: unknown, label: string, stepNo: number): Plant {
  if (!value || typeof value !== 'object') {
    throw new Error(`第${stepNo}步非法：${label}植物数据缺失`);
  }
  const candidate = value as { id?: unknown; stage?: unknown };
  if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
    throw new Error(`第${stepNo}步非法：${label}花名无效`);
  }
  if (!isStage(candidate.stage)) {
    throw new Error(`第${stepNo}步非法：${label}生长阶段无效`);
  }
  return { id: candidate.id, stage: candidate.stage };
}

function validateStockNumber(value: unknown, id: string, stage: Stage): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new Error(`库存数量非法：${id}（${stage}）应为非负整数`);
  }
  return value;
}

function cloneStockForApply(stock: Stock): Stock {
  const out: Stock = {};
  for (const id of Object.keys(stock ?? {})) {
    const rec = stock[id];
    if (!rec || typeof rec !== 'object') throw new Error(`库存数据非法：${id}`);
    out[id] = {
      seed: validateStockNumber(rec.seed, id, 'seed'),
      seedling: validateStockNumber(rec.seedling, id, 'seedling'),
      bud: validateStockNumber(rec.bud, id, 'bud'),
      plant: validateStockNumber(rec.plant, id, 'plant'),
    };
  }
  return out;
}

function deductStockStrict(stock: Stock, id: string, stage: Stage, stepNo: number): void {
  const rec = stock[id];
  if (!rec || rec[stage] < 1) {
    throw new Error(`第${stepNo}步库存不足：${id}（${stage}）`);
  }
  rec[stage] = rec[stage] - 1;
}

function refundStock(stock: Stock, id: string, stage: Stage): void {
  let rec = stock[id];
  if (!rec) {
    rec = { seed: 0, seedling: 0, bud: 0, plant: 0 };
    stock[id] = rec;
  }
  rec[stage] = rec[stage] + 1;
}

function containsPoint(field: Field, x: number, y: number): boolean {
  return x >= field.x && x < field.x + field.w && y >= field.y && y < field.y + field.h;
}

function fieldAtPoint(g: Garden, x: number, y: number): Field | null {
  for (const field of g.fields ?? []) {
    if (containsPoint(field, x, y)) return field;
  }
  return null;
}

function sharedFieldAt(g: Garden, a: CoordInfo, b: CoordInfo): Field | null {
  for (const field of g.fields ?? []) {
    if (containsPoint(field, a.x, a.y) && containsPoint(field, b.x, b.y)) return field;
  }
  return null;
}

function matchesCategory(list: string[], id: string): boolean {
  if (list.includes(id)) return true;
  const species = speciesOf(id);
  return species.length > 0 && list.includes(species);
}

function policyAllowsPlant(policy: Policy, id: string): boolean {
  const allowed = Array.isArray(policy.allowed) ? policy.allowed : [];
  if (allowed.length > 0) return matchesCategory(allowed, id);
  const preferred = Array.isArray(policy.preferred) ? policy.preferred : [];
  if (policy.purposeLocked && preferred.length > 0) return matchesCategory(preferred, id);
  return true;
}

function allowsInitialDefaultPartition(g: Garden, phase?: Phase): boolean {
  return phase === 'initial' && (g.mode === 'balanced' || g.mode === 'album') && !g.rules.isolate;
}

function checkPhaseTarget(
  g: Garden,
  to: CoordInfo,
  plant: Plant,
  currentLayout?: Layout,
  phase?: Phase,
): string | null {
  const field = fieldAtPoint(g, to.x, to.y);
  if (!field) return '目标格不在花田内';
  const policy = policyFor(g, field);
  if (!hardPlantCellAllowed(g, field, policy, to.x, to.y, plant.id, allowsInitialDefaultPartition(g, phase))) {
    return '目标格不符合花田模板或区域品类';
  }
  if (!policyAllowsPlant(policy, plant.id)) return `品类「${plant.id}」不在该田允许范围或锁定用途`;
  // 初始重排允许中间步骤暂时混种，结束后统一校验最终布局的分区与奇数行。
  if (phase !== 'initial' && !policy.mix && currentLayout) {
    const mySpecies = speciesOf(plant.id);
    for (const [key, other] of Object.entries(currentLayout)) {
      if (!other) continue;
      const pos = parseCoord(key);
      if (!pos) continue;
      if (!containsPoint(field, pos.x, pos.y)) continue;
      if (key === to.key) continue;
      if (speciesOf(other.id) !== mySpecies) {
        return '目标格所在花田未允许混种';
      }
    }
  }
  return null;
}

function spaceFitsPair(board: Board, space: CoordInfo, a: CoordInfo, b: CoordInfo): boolean {
  const near = (parent: CoordInfo): boolean => {
    const distance = geometricDistance(space.x - parent.x, space.y - parent.y, board.diagonal);
    return distance >= 1 && distance <= board.dist;
  };
  if (board.g.rules.spawn === 'either') return near(a) || near(b);
  return near(a) && near(b);
}

function validatePhasedGroups(g: Garden, board: Board, plan: Plan, layout: Layout): void {
  const rawGroups: unknown = plan.groups;
  if (!Array.isArray(rawGroups)) throw new Error('方案非法：缺少繁育组列表');
  const groups = rawGroups as unknown[];

  const rawLimit = g.rules.limit;
  let cap = Infinity;
  if (rawLimit !== null && rawLimit !== undefined) {
    const numeric = Number(rawLimit);
    cap = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : Infinity;
  }
  if (groups.length > cap) {
    throw new Error(`方案非法：繁育组数量超过上限（${cap}）`);
  }

  const recipeKeys = new Set(
    available(g).map((recipe) => recipeKey(recipe.a, recipe.b, recipe.child)),
  );
  const eligiblePlant = Array.isArray(g.rules.eligible) && g.rules.eligible.includes('plant');
  const usedParents = new Set<string>();
  const usedSpaces = new Set<string>();
  const fieldKeys = new Map<Field, Set<string>>();
  const fieldSpecies = new Map<Field, Set<string>>();
  const touched = new Set<string>();
  for (const rawStep of Array.isArray(plan.steps) ? plan.steps : []) {
    if (!rawStep || typeof rawStep !== 'object') continue;
    const step = rawStep as { from?: unknown; to?: unknown };
    if (typeof step.from === 'string') touched.add(step.from);
    if (typeof step.to === 'string') touched.add(step.to);
  }
  const keptParent = (key: string, plant: Plant): boolean => {
    const old = g.layout?.[key];
    return (
      old !== undefined &&
      old.id === plant.id &&
      old.stage === plant.stage &&
      !touched.has(key)
    );
  };

  for (let i = 0; i < groups.length; i++) {
    const label = `繁育组${i + 1}`;
    const rawGroup: unknown = groups[i];
    if (!rawGroup || typeof rawGroup !== 'object') throw new Error(`${label}非法：数据缺失`);
    const candidate = rawGroup as {
      a?: unknown;
      b?: unknown;
      space?: unknown;
      child?: unknown;
    };
    if (
      typeof candidate.a !== 'string' ||
      typeof candidate.b !== 'string' ||
      typeof candidate.space !== 'string' ||
      typeof candidate.child !== 'string'
    ) {
      throw new Error(`${label}非法：字段无效`);
    }
    const keyA = candidate.a;
    const keyB = candidate.b;
    const keySpace = candidate.space;
    const child = candidate.child;
    const posA = parseCoord(keyA);
    const posB = parseCoord(keyB);
    const posSpace = parseCoord(keySpace);
    if (!posA || !posB || !posSpace) throw new Error(`${label}非法：坐标格式错误`);
    const a: CoordInfo = { key: keyA, x: posA.x, y: posA.y };
    const b: CoordInfo = { key: keyB, x: posB.x, y: posB.y };
    const space: CoordInfo = { key: keySpace, x: posSpace.x, y: posSpace.y };
    if (keyA === keyB) throw new Error(`${label}非法：两亲本不能在同一格`);
    if (usedParents.has(keyA) || usedParents.has(keyB)) {
      throw new Error(`${label}非法：亲本被重复使用`);
    }
    if (usedSpaces.has(keySpace)) throw new Error(`${label}非法：子代空位重复`);
    const plantA = layout[keyA];
    const plantB = layout[keyB];
    if (!plantA || !plantB) throw new Error(`${label}非法：亲本位置没有花株`);
    if (
      !eligiblePlant ||
      !hardParentStageAllowed(g, plantA.stage) ||
      !hardParentStageAllowed(g, plantB.stage)
    ) {
      throw new Error(`${label}非法：亲本必须为可用成熟花株`);
    }
    const tileA = g.tiles?.[keyA];
    const tileB = g.tiles?.[keyB];
    if (
      tileA === 'road' ||
      tileA === 'block' ||
      tileA === 'off' ||
      tileA === 'reserve' ||
      tileB === 'road' ||
      tileB === 'block' ||
      tileB === 'off' ||
      tileB === 'reserve'
    ) {
      throw new Error(`${label}非法：亲本格不可用`);
    }
    const field = sharedFieldAt(g, a, b);
    if (!field) throw new Error(`${label}非法：两亲本不在同一花田`);
    if (!containsPoint(field, space.x, space.y)) {
      throw new Error(`${label}非法：子代空位与亲本不在同一花田`);
    }
    const policy = policyFor(g, field);
    if (policy.role !== 'breed' || policy.template === 'storage') {
      throw new Error(`${label}非法：花田用途或模板不可用于繁育`);
    }
    const keepA = keptParent(keyA, plantA);
    const keepB = keptParent(keyB, plantB);
    const keptGroup = keepA && keepB && !touched.has(keySpace);
    const allowPartition = allowsInitialDefaultPartition(g, plan.phase);
    if (
      (!keepA && !hardPlantCellAllowed(g, field, policy, a.x, a.y, plantA.id, allowPartition)) ||
      (!keepB && !hardPlantCellAllowed(g, field, policy, b.x, b.y, plantB.id, allowPartition)) ||
      (!keepA && !policyAllowsPlant(policy, plantA.id)) ||
      (!keepB && !policyAllowsPlant(policy, plantB.id))
    ) {
      throw new Error(`${label}非法：亲本不符合花田位置或允许品类`);
    }
    const strictRows = requiresStrictRows(g, field, policy);
    const horizontalPair =
      posA.y === posB.y && Math.abs(posA.x - posB.x) === 1;
    if (strictRows && !keptGroup) {
      if (!horizontalPair) throw new Error(`${label}非法：规划亲本必须同行左右相邻`);
    } else if (!neighbors(g, keyA, keyB)) {
      throw new Error(`${label}非法：两亲本不相邻`);
    }
    if (g.rules.isolate && !groupIsIsolatedWith(board, layout, a, b)) {
      throw new Error(`${label}非法：隔离规则下亲本邻近其他花株`);
    }
    const recipe = recipeKey(plantA.id, plantB.id, child);
    if (!recipeKeys.has(recipe)) {
      throw new Error(`${label}非法：没有对应的可用配方`);
    }
    if (layout[keySpace]) throw new Error(`${label}非法：子代空位已被占用`);
    if (!board.canReserveSpace(keySpace, space.x, space.y)) {
      throw new Error(`${label}非法：子代空位不可用或已锁定`);
    }
    if (!hardSpaceCellAllowed(g, field, policy, space.x, space.y, allowPartition)) {
      throw new Error(`${label}非法：子代空位位于隔离列或不可用区域`);
    }
    if (!spaceFitsPair(board, space, a, b)) {
      throw new Error(`${label}非法：子代空位不在有效范围`);
    }
    const taskSpecies = speciesOf(plantA.id);
    let speciesSet = fieldSpecies.get(field);
    if (!speciesSet) {
      speciesSet = new Set<string>();
      fieldSpecies.set(field, speciesSet);
    }
    if (!keptGroup && !policy.mix && speciesSet.size > 0 && !speciesSet.has(taskSpecies)) {
      throw new Error(`${label}非法：花田未允许混种`);
    }
    speciesSet.add(taskSpecies);

    let keys = fieldKeys.get(field);
    if (!keys) {
      keys = new Set<string>();
      fieldKeys.set(field, keys);
    }
    keys.add(recipe);
    if (!keptGroup && policy.maxTasks !== null && policy.maxTasks !== undefined) {
      const rawMax = Number(policy.maxTasks);
      const maxTasks = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : Infinity;
      if (keys.size > maxTasks) {
        throw new Error(`${label}非法：超过花田配方数上限（${maxTasks}）`);
      }
    }
    usedParents.add(keyA);
    usedParents.add(keyB);
    usedSpaces.add(keySpace);
  }
}

function validateInitialLayout(g: Garden, layout: Layout): void {
  const speciesByField = new Map<string, Set<string>>();
  const lockedSpeciesByField = new Map<string, Set<string>>();
  for (const [key, plant] of Object.entries(layout)) {
    if (!g.locks.includes(key)) continue;
    const pos = parseCoord(key);
    if (!pos) continue;
    const field = fieldAtPoint(g, pos.x, pos.y);
    if (!field) continue;
    const sp = speciesOf(plant.id);
    if (!sp) continue;
    let lockedSet = lockedSpeciesByField.get(field.id);
    if (!lockedSet) {
      lockedSet = new Set<string>();
      lockedSpeciesByField.set(field.id, lockedSet);
    }
    lockedSet.add(sp);
  }
  for (const [key, plant] of Object.entries(layout)) {
    const pos = parseCoord(key);
    if (!pos) throw new Error(`方案非法：格子 ${key} 坐标无效`);
    const field = fieldAtPoint(g, pos.x, pos.y);
    if (!field) throw new Error(`方案非法：格子 ${key} 不在花田内`);
    if (g.locks.includes(key) || field.locked) continue;
    if (g.tiles[key] !== undefined) throw new Error(`方案非法：格子 ${key} 与地形重叠`);
    const policy = policyFor(g, field);
    if (requiresStrictRows(g, field, policy) && (pos.y - field.y) % 2 !== 0) {
      throw new Error(`方案非法：${field.name} ${key} 位于偶数行繁育预留行`);
    }
    if (!hardPlantCellAllowed(g, field, policy, pos.x, pos.y, plant.id, allowsInitialDefaultPartition(g, 'initial'))) {
      throw new Error(`方案非法：${field.name} ${key} 不符合阵型或区域品类`);
    }
    let set = speciesByField.get(field.id);
    if (!set) {
      set = new Set<string>();
      speciesByField.set(field.id, set);
    }
    const sp = speciesOf(plant.id);
    if (sp) set.add(sp);
    const lockedSet = lockedSpeciesByField.get(field.id);
    if (!policy.mix && sp && lockedSet && lockedSet.size > 0 && !lockedSet.has(sp)) {
      throw new Error(`方案非法：${field.name} 未允许混种`);
    }
    if (!policy.mix && set.size > 1) {
      throw new Error(`方案非法：${field.name} 未允许混种`);
    }
  }
}

export function applyPlan(g: Garden, p: Plan): Garden {
  if (!g || typeof g !== 'object') throw new Error('花田数据非法');
  if (!p || typeof p !== 'object') throw new Error('方案数据非法');
  if (!Array.isArray(p.steps)) throw new Error('方案非法：缺少步骤列表');
  if (!p.layout || typeof p.layout !== 'object') throw new Error('方案非法：缺少结果布局');

  const rawBudget: unknown = g.budget;
  let budget: number | null;
  if (rawBudget === null || rawBudget === undefined) {
    budget = null;
  } else if (
    typeof rawBudget !== 'number' ||
    !Number.isInteger(rawBudget) ||
    rawBudget < 0
  ) {
    throw new Error('预算非法：应为非负整数或空');
  } else {
    budget = rawBudget;
  }

  if (p.phase !== undefined && p.phase !== 'initial' && p.phase !== 'daily') {
    throw new Error('方案非法：未知阶段');
  }
  const phase = p.phase;
  const phased = phase !== undefined;

  const gNorm = normalizeGardenV2(g);
  const board = new Board(gNorm);
  const layout = cloneLayout(g.layout);
  const stock = cloneStockForApply(g.stock);
  let moveCount = 0;

  for (let i = 0; i < p.steps.length; i++) {
    const stepNo = i + 1;
    const rawStep: unknown = p.steps[i];
    if (!rawStep || typeof rawStep !== 'object') {
      throw new Error(`第${stepNo}步非法：步骤数据缺失`);
    }
    const step = rawStep as Step;

    if (step.kind === 'add') {
      if (step.from !== undefined) {
        throw new Error(`第${stepNo}步非法：补入步骤不应包含起点`);
      }
      const to = requireCoord(step.to, '目标', stepNo);
      const plant = requirePlant(step.plant, '补入', stepNo);
      if (layout[to.key]) {
        throw new Error(`第${stepNo}步无法补入：目标格 ${to.key} 已被占用`);
      }
      if (!board.canPlaceFlower(to.key, to.x, to.y)) {
        throw new Error(
          `第${stepNo}步无法补入：目标格 ${to.key} 不可种植（需为田内普通空地，且非保留、非道路/阻挡/关闭、非锁定）`,
        );
      }
      if (phased) {
        const issue = checkPhaseTarget(gNorm, to, plant, layout, phase);
        if (issue) throw new Error(`第${stepNo}步无法补入：目标格 ${to.key} ${issue}`);
      }
      deductStockStrict(stock, plant.id, plant.stage, stepNo);
      layout[to.key] = { id: plant.id, stage: plant.stage };
      continue;
    }

    if (step.kind === 'move') {
      const from = requireCoord(step.from, '起点', stepNo);
      const to = requireCoord(step.to, '目标', stepNo);
      const plant = requirePlant(step.plant, '移动', stepNo);
      if (from.key === to.key) {
        throw new Error(`第${stepNo}步移动非法：起点与目标不能相同`);
      }
      const source = layout[from.key];
      if (!source) {
        throw new Error(`第${stepNo}步移动失败：起点 ${from.key} 没有花株`);
      }
      if (source.id !== plant.id || source.stage !== plant.stage) {
        throw new Error(`第${stepNo}步移动失败：步骤植物与起点花株不一致`);
      }
      if (!board.canModifyCell(from.key, from.x, from.y)) {
        throw new Error(`第${stepNo}步移动失败：起点 ${from.key} 位于锁定区域或锁定格，不能改动`);
      }
      if (layout[to.key]) {
        throw new Error(`第${stepNo}步移动失败：目标格 ${to.key} 已被占用`);
      }
      if (!board.canPlaceFlower(to.key, to.x, to.y)) {
        throw new Error(
          `第${stepNo}步移动失败：目标格 ${to.key} 不可种植（需为田内普通空地，且非保留、非道路/阻挡/关闭、非锁定）`,
        );
      }
      if (phased) {
        const issue = checkPhaseTarget(gNorm, to, source, layout, phase);
        if (issue) throw new Error(`第${stepNo}步移动失败：目标格 ${to.key} ${issue}`);
      }
      if (phase !== 'initial' && budget !== null && moveCount >= budget) {
        throw new Error(`第${stepNo}步超出移动预算（预算 ${budget}）`);
      }
      layout[to.key] = { id: source.id, stage: source.stage };
      delete layout[from.key];
      moveCount++;
      continue;
    }

    if (step.kind === 'remove') {
      if (step.to !== undefined) {
        throw new Error(`第${stepNo}步非法：移除步骤不应包含目标`);
      }
      const from = requireCoord(step.from, '起点', stepNo);
      const plant = requirePlant(step.plant, '移除', stepNo);
      const source = layout[from.key];
      if (!source) {
        throw new Error(`第${stepNo}步移除失败：起点 ${from.key} 没有花株`);
      }
      if (source.id !== plant.id || source.stage !== plant.stage) {
        throw new Error(`第${stepNo}步移除失败：步骤植物与起点花株不一致`);
      }
      if (!board.canModifyCell(from.key, from.x, from.y)) {
        throw new Error(`第${stepNo}步移除失败：起点 ${from.key} 位于锁定区域或锁定格，不能改动`);
      }
      if (phase !== 'initial' && budget !== null && moveCount >= budget) {
        throw new Error(`第${stepNo}步超出调整预算（预算 ${budget}）`);
      }
      delete layout[from.key];
      refundStock(stock, source.id, source.stage);
      moveCount++;
      continue;
    }

    throw new Error(`第${stepNo}步非法：未知步骤类型`);
  }

  const finalKeys = Object.keys(layout).sort();
  const expectedKeys = Object.keys(p.layout).sort();
  if (finalKeys.length !== expectedKeys.length) {
    throw new Error('方案步骤执行结果与 layout 不一致：最终格子数量不同');
  }
  for (let i = 0; i < expectedKeys.length; i++) {
    const key = finalKeys[i] as string;
    if (key !== expectedKeys[i]) {
      throw new Error('方案步骤执行结果与 layout 不一致：最终格子集合不同');
    }
    const expected = p.layout[key];
    if (!expected || typeof expected.id !== 'string' || !isStage(expected.stage)) {
      throw new Error(`方案 layout 数据非法：格子 ${key}`);
    }
    const actual = layout[key];
    if (!actual || actual.id !== expected.id || actual.stage !== expected.stage) {
      throw new Error(`方案步骤执行结果与 layout 不一致：格子 ${key} 花株不同`);
    }
  }

  if (phased) validatePhasedGroups(gNorm, board, p, layout);
  if (phase === 'initial') validateInitialLayout(gNorm, layout);
  {
    const ruleIssues = newRecipeRuleViolations(gNorm, layout, p.steps).filter((item) => {
      const pt = parseCoord(item.leftKey);
      if (!pt) return false;
      const field = fieldAtPoint(gNorm, pt.x, pt.y);
      return field ? requiresStrictRows(gNorm, field, policyFor(gNorm, field)) : false;
    });
    const isolation = ruleIssues.find((item) => item.kind === 'isolation');
    if (isolation) {
      throw new Error(`方案非法：同品种不同配方之间必须至少保留一列空格（${isolation.leftKey} | ${isolation.rightKey}：${isolation.recipeLeft} / ${isolation.recipeRight}）`);
    }
    const alternation = ruleIssues.find((item) => item.kind === 'alternation');
    if (alternation) {
      throw new Error(`方案非法：连续杂交配方必须保持交替排列（${alternation.leftKey} | ${alternation.rightKey}：${alternation.leftId} / ${alternation.rightId}）`);
    }
  }

  return {
    ...g,
    fields: (g.fields ?? []).map((field) => ({ ...field })),
    tiles: { ...g.tiles },
    locks: [...(g.locks ?? [])],
    layout,
    stock,
    album: [...g.album],
    rules: { ...g.rules, eligible: [...g.rules.eligible] },
    recipes: (g.recipes ?? []).map((recipe) => ({ ...recipe })),
  };
}

/* ------------------------------------------------------------------ */
/* 规划器内部结构                                                       */
/* ------------------------------------------------------------------ */

interface RecipeEntry {
  recipe: Recipe;
  index: number;
}

interface GreedyConfig {
  objective: LegacyMode;
  allowMove: boolean;
  strategy: Strategy;
}

interface Option {
  kind: OptionKind;
  recipeIndex: number;
  child: string;
  a: string;
  b: string;
  space: string;
  steps: Step[];
  moveCost: number;
  addCost: number;
  tie: number[];
}

interface WorkState {
  board: Board;
  g: Garden;
  layout: Layout;
  stock: Stock;
  used: Set<string>;
  reserved: Set<string>;
  groups: Group[];
  steps: Step[];
  moveCount: number;
  producedChildren: Set<string>;
}

function createOption(params: {
  kind: OptionKind;
  recipeIndex: number;
  child: string;
  recipeA: string;
  recipeB: string;
  a: CoordInfo;
  b: CoordInfo;
  space: CoordInfo;
  steps: Step[];
  moveCost: number;
  addCost: number;
}): Option {
  let a = params.a;
  let b = params.b;
  if (params.recipeA === params.recipeB && compareCoordInfo(b, a) < 0) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  const tie = [
    -params.recipeIndex,
    -KIND_RANK[params.kind],
    -a.y,
    -a.x,
    -b.y,
    -b.x,
    -params.space.y,
    -params.space.x,
  ];
  return {
    kind: params.kind,
    recipeIndex: params.recipeIndex,
    child: params.child,
    a: a.key,
    b: b.key,
    space: params.space.key,
    steps: params.steps,
    moveCost: params.moveCost,
    addCost: params.addCost,
    tie,
  };
}

function compareScores(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function isFreeParentCell(work: WorkState, key: string, x: number, y: number): boolean {
  if (work.layout[key]) return false;
  if (work.reserved.has(key)) return false;
  return work.board.canPlaceFlower(key, x, y);
}

function gatherOptions(work: WorkState, config: GreedyConfig, recipes: RecipeEntry[]): Option[] {
  const board = work.board;
  const g = work.g;
  const options: Option[] = [];

  const byFlower = buildEligiblePlantIndex(board, work.layout, work.used);
  const movableByFlower = new Map<string, CoordInfo[]>();
  for (const [id, list] of byFlower) {
    const movable = list.filter((c) => board.canModifyCell(c.key, c.x, c.y));
    if (movable.length > 0) movableByFlower.set(id, movable);
  }

  let freeCache: { cells: CoordInfo[]; set: Set<string> } | null = null;
  const getFree = (): { cells: CoordInfo[]; set: Set<string> } => {
    if (freeCache) return freeCache;
    const cells = board
      .getPlaceableCells()
      .filter((c) => !work.layout[c.key] && !work.reserved.has(c.key));
    freeCache = { cells, set: new Set(cells.map((c) => c.key)) };
    return freeCache;
  };

  const canMoveOne =
    config.allowMove && (g.budget === null || g.budget === undefined || work.moveCount < g.budget);
  const canMoveTwo =
    config.allowMove &&
    (g.budget === null || g.budget === undefined || work.moveCount + 2 <= g.budget);

  for (const { recipe, index } of recipes) {
    const sameFlower = recipe.a === recipe.b;

    /* ---------------- 1. 现有亲本 + 现有亲本（零步骤） ---------------- */
    if (sameFlower) {
      const list = byFlower.get(recipe.a);
      if (list && list.length >= 2) {
        let count = 0;
        for (const pa of list) {
          if (count >= MAX_PAIR_OPTIONS) break;
          if (work.used.has(pa.key)) continue;
          const partners: CoordInfo[] = [];
          for (const [dx, dy] of board.offsets()) {
            const nx = pa.x + dx;
            const ny = pa.y + dy;
            const key = coordKey(nx, ny);
            if (compareXY(pa.x, pa.y, nx, ny) >= 0) continue;
            if (work.used.has(key)) continue;
            if (!isUsableParentAt(board, work.layout, key, nx, ny, recipe.a)) continue;
            partners.push({ key, x: nx, y: ny });
          }
          partners.sort(compareCoordInfo);
          for (const pb of partners) {
            if (work.used.has(pb.key)) continue;
            if (!groupIsIsolatedWith(board, work.layout, pa, pb)) continue;
            const space = findSpaceForPair(board, work.layout, work.reserved, pa, pb);
            if (!space) continue;
            options.push(
              createOption({
                kind: 'pair',
                recipeIndex: index,
                child: recipe.child,
                recipeA: recipe.a,
                recipeB: recipe.b,
                a: pa,
                b: pb,
                space,
                steps: [],
                moveCost: 0,
                addCost: 0,
              }),
            );
            count++;
            break;
          }
        }
      }
    } else {
      const listA = byFlower.get(recipe.a);
      if (listA && byFlower.has(recipe.b)) {
        let count = 0;
        for (const pa of listA) {
          if (count >= MAX_PAIR_OPTIONS) break;
          if (work.used.has(pa.key)) continue;
          const partners: CoordInfo[] = [];
          for (const [dx, dy] of board.offsets()) {
            const nx = pa.x + dx;
            const ny = pa.y + dy;
            const key = coordKey(nx, ny);
            if (work.used.has(key)) continue;
            if (!isUsableParentAt(board, work.layout, key, nx, ny, recipe.b)) continue;
            partners.push({ key, x: nx, y: ny });
          }
          partners.sort(compareCoordInfo);
          for (const pb of partners) {
            if (work.used.has(pb.key)) continue;
            if (!groupIsIsolatedWith(board, work.layout, pa, pb)) continue;
            const space = findSpaceForPair(board, work.layout, work.reserved, pa, pb);
            if (!space) continue;
            options.push(
              createOption({
                kind: 'pair',
                recipeIndex: index,
                child: recipe.child,
                recipeA: recipe.a,
                recipeB: recipe.b,
                a: pa,
                b: pb,
                space,
                steps: [],
                moveCost: 0,
                addCost: 0,
              }),
            );
            count++;
            break;
          }
        }
      }
    }

    /* ---------------- 2. 现有落单亲本 + 库存一株 ---------------- */
    {
      const neighbors: Neighbor[] = [];
      if (sameFlower) {
        neighbors.push({ anchorFlower: recipe.a, partnerFlower: recipe.a, anchorIsA: true });
      } else {
        neighbors.push({ anchorFlower: recipe.a, partnerFlower: recipe.b, anchorIsA: true });
        neighbors.push({ anchorFlower: recipe.b, partnerFlower: recipe.a, anchorIsA: false });
      }

      let count = 0;
      for (const neighbor of neighbors) {
        if (count >= MAX_ADD_OPTIONS) break;
        const stockStages = planStockStages(work.stock, g.rules, neighbor.partnerFlower, 1);
        const stageAdd = stockStages?.[0];
        if (!stageAdd) continue;
        const anchors = byFlower.get(neighbor.anchorFlower);
        if (!anchors) continue;

        const addedPlant: Plant = { id: neighbor.partnerFlower, stage: stageAdd };
        for (const anchor of anchors) {
          if (count >= MAX_ADD_OPTIONS) break;
          if (work.used.has(anchor.key)) continue;
          for (const [dx, dy] of board.offsets()) {
            if (count >= MAX_ADD_OPTIONS) break;
            const nx = anchor.x + dx;
            const ny = anchor.y + dy;
            const qKey = coordKey(nx, ny);
            if (!isFreeParentCell(work, qKey, nx, ny)) continue;

            const addedPos: CoordInfo = { key: qKey, x: nx, y: ny };
            const overrides = new Map<string, Plant | null>();
            overrides.set(qKey, addedPlant);
            const aPos = neighbor.anchorIsA ? anchor : addedPos;
            const bPos = neighbor.anchorIsA ? addedPos : anchor;

            if (!groupIsIsolatedWith(board, work.layout, aPos, bPos, overrides)) continue;
            const space = findSpaceForPair(board, work.layout, work.reserved, aPos, bPos, overrides);
            if (!space) continue;

            const step: Step = {
              kind: 'add',
              to: qKey,
              plant: { ...addedPlant },
              reason: `补入${addedPlant.id}，与现有亲本组成「${recipe.child}」繁育组`,
            };
            options.push(
              createOption({
                kind: 'add',
                recipeIndex: index,
                child: recipe.child,
                recipeA: recipe.a,
                recipeB: recipe.b,
                a: aPos,
                b: bPos,
                space,
                steps: [step],
                moveCost: 0,
                addCost: 1,
              }),
            );
            count++;
          }
        }
      }
    }

    /* ---------------- 3. 纯库存两株 ---------------- */
    {
      let plantA: Plant | null = null;
      let plantB: Plant | null = null;
      if (sameFlower) {
        const stages = planStockStages(work.stock, g.rules, recipe.a, 2);
        if (stages && stages.length >= 2 && stages[0] && stages[1]) {
          plantA = { id: recipe.a, stage: stages[0] };
          plantB = { id: recipe.b, stage: stages[1] };
        }
      } else {
        const stagesA = planStockStages(work.stock, g.rules, recipe.a, 1);
        const stagesB = planStockStages(work.stock, g.rules, recipe.b, 1);
        if (stagesA?.[0] && stagesB?.[0]) {
          plantA = { id: recipe.a, stage: stagesA[0] };
          plantB = { id: recipe.b, stage: stagesB[0] };
        }
      }

      if (plantA && plantB) {
        const free = getFree();
        if (free.cells.length >= 2) {
          let found: Option | null = null;
          for (const q1 of free.cells) {
            if (found) break;
            for (const [dx, dy] of board.offsets()) {
              if (found) break;
              const nx = q1.x + dx;
              const ny = q1.y + dy;
              const q2Key = coordKey(nx, ny);
              if (q2Key === q1.key) continue;
              if (!free.set.has(q2Key)) continue;
              if (sameFlower && compareXY(q1.x, q1.y, nx, ny) >= 0) continue;

              const q2: CoordInfo = { key: q2Key, x: nx, y: ny };
              const overrides = new Map<string, Plant | null>();
              overrides.set(q1.key, plantA);
              overrides.set(q2Key, plantB);

              if (!groupIsIsolatedWith(board, work.layout, q1, q2, overrides)) continue;
              const space = findSpaceForPair(board, work.layout, work.reserved, q1, q2, overrides);
              if (!space) continue;

              const steps: Step[] = [
                {
                  kind: 'add',
                  to: q1.key,
                  plant: { ...plantA },
                  reason: `从库存补入${plantA.id}，组建「${recipe.child}」繁育组`,
                },
                {
                  kind: 'add',
                  to: q2Key,
                  plant: { ...plantB },
                  reason: `从库存补入${plantB.id}，组建「${recipe.child}」繁育组`,
                },
              ];
              found = createOption({
                kind: 'pure',
                recipeIndex: index,
                child: recipe.child,
                recipeA: recipe.a,
                recipeB: recipe.b,
                a: q1,
                b: q2,
                space,
                steps,
                moveCost: 0,
                addCost: 2,
              });
              break;
            }
          }
          if (found) options.push(found);
        }
      }
    }

    /* ---------------- 4. 搬动一株落单现有亲本，靠近另一株现有亲本 ---------------- */
    if (canMoveOne) {
      const orientations: Array<{
        anchorFlower: string;
        moverFlower: string;
        anchorIsA: boolean;
      }> = [];
      if (sameFlower) {
        orientations.push({ anchorFlower: recipe.a, moverFlower: recipe.a, anchorIsA: true });
      } else {
        // 固定 b，把 a 搬到 b 附近
        orientations.push({ anchorFlower: recipe.b, moverFlower: recipe.a, anchorIsA: false });
        // 固定 a，把 b 搬到 a 附近
        orientations.push({ anchorFlower: recipe.a, moverFlower: recipe.b, anchorIsA: true });
      }

      let count = 0;
      for (const orient of orientations) {
        if (count >= MAX_MOVE_OPTIONS) break;
        const anchors = byFlower.get(orient.anchorFlower);
        const movers = movableByFlower.get(orient.moverFlower);
        if (!anchors || !movers) continue;

        for (const anchor of anchors) {
          if (count >= MAX_MOVE_OPTIONS) break;
          if (work.used.has(anchor.key)) continue;
          const source = movers.find((m) => m.key !== anchor.key && !work.used.has(m.key));
          if (!source) continue;
          const sourcePlant = work.layout[source.key];
          if (!sourcePlant) continue;
          const movedPlant: Plant = { id: sourcePlant.id, stage: sourcePlant.stage };

          for (const [dx, dy] of board.offsets()) {
            if (count >= MAX_MOVE_OPTIONS) break;
            const nx = anchor.x + dx;
            const ny = anchor.y + dy;
            const qKey = coordKey(nx, ny);
            if (qKey === source.key) continue;
            if (!isFreeParentCell(work, qKey, nx, ny)) continue;

            const qPos: CoordInfo = { key: qKey, x: nx, y: ny };
            const overrides = new Map<string, Plant | null>();
            overrides.set(source.key, null);
            overrides.set(qKey, movedPlant);
            const aPos = orient.anchorIsA ? anchor : qPos;
            const bPos = orient.anchorIsA ? qPos : anchor;

            if (!groupIsIsolatedWith(board, work.layout, aPos, bPos, overrides)) continue;
            const space = findSpaceForPair(board, work.layout, work.reserved, aPos, bPos, overrides);
            if (!space) continue;

            const step: Step = {
              kind: 'move',
              from: source.key,
              to: qKey,
              plant: { ...movedPlant },
              reason: `将${movedPlant.id}移至${qKey}，与现有亲本组成「${recipe.child}」繁育组`,
            };
            options.push(
              createOption({
                kind: 'movePair',
                recipeIndex: index,
                child: recipe.child,
                recipeA: recipe.a,
                recipeB: recipe.b,
                a: aPos,
                b: bPos,
                space,
                steps: [step],
                moveCost: 1,
                addCost: 0,
              }),
            );
            count++;
          }
        }
      }
    }

    /* ---------------- 5. 搬动落单现有亲本 + 库存一株 ---------------- */
    if (canMoveOne) {
      const orientations: Array<{
        moverFlower: string;
        stockFlower: string;
        moverIsA: boolean;
      }> = [];
      if (sameFlower) {
        orientations.push({ moverFlower: recipe.a, stockFlower: recipe.a, moverIsA: true });
      } else {
        orientations.push({ moverFlower: recipe.a, stockFlower: recipe.b, moverIsA: true });
        orientations.push({ moverFlower: recipe.b, stockFlower: recipe.a, moverIsA: false });
      }

      let count = 0;
      for (const orient of orientations) {
        if (count >= MAX_MOVE_ADD_OPTIONS) break;
        const stockStages = planStockStages(work.stock, g.rules, orient.stockFlower, 1);
        const stageAdd = stockStages?.[0];
        if (!stageAdd) continue;
        const movers = movableByFlower.get(orient.moverFlower);
        if (!movers || movers.length === 0) continue;
        const free = getFree();
        if (free.cells.length < 2) continue;

        const addedPlant: Plant = { id: orient.stockFlower, stage: stageAdd };
        let made = false;
        for (const source of movers.slice(0, 2)) {
          if (made) break;
          if (work.used.has(source.key)) continue;
          const sourcePlant = work.layout[source.key];
          if (!sourcePlant) continue;
          const movedPlant: Plant = { id: sourcePlant.id, stage: sourcePlant.stage };

          for (const q1 of free.cells) {
            if (made) break;
            if (q1.key === source.key) continue;
            for (const [dx, dy] of board.offsets()) {
              if (made) break;
              const nx = q1.x + dx;
              const ny = q1.y + dy;
              const q2Key = coordKey(nx, ny);
              if (q2Key === q1.key) continue;
              if (q2Key === source.key) continue;
              if (!free.set.has(q2Key)) continue;

              const q2: CoordInfo = { key: q2Key, x: nx, y: ny };
              const overrides = new Map<string, Plant | null>();
              overrides.set(source.key, null);
              overrides.set(q1.key, movedPlant);
              overrides.set(q2Key, addedPlant);
              const aPos = orient.moverIsA ? q1 : q2;
              const bPos = orient.moverIsA ? q2 : q1;

              if (!groupIsIsolatedWith(board, work.layout, aPos, bPos, overrides)) continue;
              const space = findSpaceForPair(board, work.layout, work.reserved, aPos, bPos, overrides);
              if (!space) continue;

              const steps: Step[] = [
                {
                  kind: 'move',
                  from: source.key,
                  to: q1.key,
                  plant: { ...movedPlant },
                  reason: `将${movedPlant.id}移至${q1.key}，与补入亲本组成「${recipe.child}」繁育组`,
                },
                {
                  kind: 'add',
                  to: q2Key,
                  plant: { ...addedPlant },
                  reason: `从库存补入${addedPlant.id}，组建「${recipe.child}」繁育组`,
                },
              ];
              options.push(
                createOption({
                  kind: 'moveAdd',
                  recipeIndex: index,
                  child: recipe.child,
                  recipeA: recipe.a,
                  recipeB: recipe.b,
                  a: aPos,
                  b: bPos,
                  space,
                  steps,
                  moveCost: 1,
                  addCost: 1,
                }),
              );
              count++;
              made = true;
              break;
            }
          }
        }
      }
    }

    /* ---------------- 6. 搬动两株落单现有亲本到新位置 ---------------- */
    if (canMoveTwo) {
      let sourceA: CoordInfo | undefined;
      let sourceB: CoordInfo | undefined;
      if (sameFlower) {
        const movers = movableByFlower.get(recipe.a);
        if (movers && movers.length >= 2) {
          sourceA = movers.find((m) => !work.used.has(m.key));
          if (sourceA) {
            sourceB = movers.find((m) => m.key !== sourceA?.key && !work.used.has(m.key));
          }
        }
      } else {
        const moversA = movableByFlower.get(recipe.a);
        const moversB = movableByFlower.get(recipe.b);
        if (moversA && moversB) {
          sourceA = moversA.find((m) => !work.used.has(m.key));
          sourceB = moversB.find((m) => !work.used.has(m.key) && m.key !== sourceA?.key);
        }
      }

      if (sourceA && sourceB && sourceA.key !== sourceB.key) {
        const srcA = sourceA;
        const srcB = sourceB;
        const plantA = work.layout[srcA.key];
        const plantB = work.layout[srcB.key];
        if (plantA && plantB) {
          const free = getFree();
          if (free.cells.length >= 2) {
            let found: Option | null = null;
            for (const q1 of free.cells) {
              if (found) break;
              if (q1.key === srcA.key || q1.key === srcB.key) continue;
              for (const [dx, dy] of board.offsets()) {
                if (found) break;
                const nx = q1.x + dx;
                const ny = q1.y + dy;
                const q2Key = coordKey(nx, ny);
                if (q2Key === q1.key) continue;
                if (q2Key === srcA.key || q2Key === srcB.key) continue;
                if (!free.set.has(q2Key)) continue;
                if (sameFlower && compareXY(q1.x, q1.y, nx, ny) >= 0) continue;

                const q2: CoordInfo = { key: q2Key, x: nx, y: ny };
                const movedA: Plant = { id: plantA.id, stage: plantA.stage };
                const movedB: Plant = { id: plantB.id, stage: plantB.stage };
                const overrides = new Map<string, Plant | null>();
                overrides.set(srcA.key, null);
                overrides.set(srcB.key, null);
                overrides.set(q1.key, movedA);
                overrides.set(q2Key, movedB);

                if (!groupIsIsolatedWith(board, work.layout, q1, q2, overrides)) continue;
                const space = findSpaceForPair(board, work.layout, work.reserved, q1, q2, overrides);
                if (!space) continue;

                const steps: Step[] = [
                  {
                    kind: 'move',
                    from: srcA.key,
                    to: q1.key,
                    plant: { ...movedA },
                    reason: `将${movedA.id}移至${q1.key}，重组「${recipe.child}」繁育组`,
                  },
                  {
                    kind: 'move',
                    from: srcB.key,
                    to: q2Key,
                    plant: { ...movedB },
                    reason: `将${movedB.id}移至${q2Key}，重组「${recipe.child}」繁育组`,
                  },
                ];
                found = createOption({
                  kind: 'moveBoth',
                  recipeIndex: index,
                  child: recipe.child,
                  recipeA: recipe.a,
                  recipeB: recipe.b,
                  a: q1,
                  b: q2,
                  space,
                  steps,
                  moveCost: 2,
                  addCost: 0,
                });
                break;
              }
            }
            if (found) options.push(found);
          }
        }
      }
    }
  }

  return options;
}

/* ------------------------------------------------------------------ */
/* 目标价值与选项打分                                                   */
/* ------------------------------------------------------------------ */

const flowerById = new Map(flowers.map((flower) => [flower.id, flower] as const));

function computeLevels(recipes: Recipe[]): Map<string, number> {
  const levels = new Map<string, number>();
  for (const flower of flowers) levels.set(flower.id, flower.base ? 0 : 1);
  // 数据中未出现的自定义亲本按基础阶处理；若它本身也是配方子代，会在迭代中抬升。
  for (const recipe of recipes) {
    if (!recipe || recipe.status === 'unknown') continue;
    if (!levels.has(recipe.a)) levels.set(recipe.a, 0);
    if (!levels.has(recipe.b)) levels.set(recipe.b, 0);
  }
  const maxIter = Math.min(64, Math.max(4, recipes.length + 2));
  for (let iter = 0; iter < maxIter; iter++) {
    let changed = false;
    for (const recipe of recipes) {
      if (!recipe || recipe.status === 'unknown') continue;
      const la = levels.get(recipe.a);
      const lb = levels.get(recipe.b);
      if (la === undefined || lb === undefined) continue;
      const candidate = Math.min(12, Math.max(la, lb) + 1);
      const current = levels.get(recipe.child);
      if (current === undefined) {
        levels.set(recipe.child, Math.max(1, candidate));
        changed = true;
      } else if (candidate > current && flowerById.get(recipe.child)?.base !== true) {
        levels.set(recipe.child, candidate);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return levels;
}

function rareValue(id: string, levels: Map<string, number>): number {
  const level = levels.get(id) ?? 1;
  const isBase = flowerById.get(id)?.base === true;
  return isBase ? 0.5 + level * 0.1 : 2 + level;
}

function scoreOption(
  option: Option,
  config: GreedyConfig,
  g: Garden,
  work: WorkState,
  albumSet: ReadonlySet<string>,
  levels: Map<string, number>,
): number[] {
  const unlocked =
    !albumSet.has(option.child) && !work.producedChildren.has(option.child) ? 1 : 0;
  const target = option.child === g.target ? 1 : 0;
  const rare = rareValue(option.child, levels);
  const moveWeight = config.strategy === 'moveFirst' ? 1.0 : 1.15;
  const addWeight = config.strategy === 'moveFirst' ? 1.15 : 1.0;
  const resourceCost = option.moveCost * moveWeight + option.addCost * addWeight;
  const stepCost = option.moveCost + option.addCost;

  switch (config.objective) {
    case 'album':
      return [unlocked, -resourceCost, -stepCost, target, rare, ...option.tie];
    case 'yield':
      return [1, -resourceCost, -stepCost, unlocked, target, rare, ...option.tie];
    case 'target':
      return [target, unlocked, rare, -resourceCost, -stepCost, ...option.tie];
    case 'rare':
      return [rare, unlocked, target, -resourceCost, -stepCost, ...option.tie];
    case 'least':
      return [-stepCost, -option.moveCost, unlocked, target, rare, -resourceCost, ...option.tie];
    case 'balance': {
      const score =
        1 +
        unlocked * 2 +
        target * 2 +
        rare * 0.25 -
        option.moveCost * 0.8 -
        option.addCost * 0.2;
      return [score, unlocked, target, rare, -resourceCost, -stepCost, ...option.tie];
    }
  }
}

function applyOption(work: WorkState, option: Option): void {
  for (const step of option.steps) {
    if (step.kind === 'add') {
      const to = step.to;
      if (!to) throw new Error('内部规划错误：补入步骤缺少目标格');
      if (work.layout[to]) throw new Error('内部规划错误：目标格已被占用');
      const plant: Plant = { id: step.plant.id, stage: step.plant.stage };
      deductStockInternal(work.stock, plant.id, plant.stage, 1);
      work.layout[to] = plant;
      work.steps.push({ kind: 'add', to, plant: { ...plant }, reason: step.reason });
    } else if (step.kind === 'move') {
      const from = step.from;
      const to = step.to;
      if (!from || !to) throw new Error('内部规划错误：移动步骤缺少坐标');
      const source = work.layout[from];
      if (!source) throw new Error('内部规划错误：移动起点没有花株');
      work.layout[to] = { id: source.id, stage: source.stage };
      delete work.layout[from];
      work.moveCount++;
      work.steps.push({
        kind: 'move',
        from,
        to,
        plant: { id: source.id, stage: source.stage },
        reason: step.reason,
      });
    } else {
      throw new Error('内部规划错误：不支持的步骤类型');
    }
  }
  work.used.add(option.a);
  work.used.add(option.b);
  work.reserved.add(option.space);
  work.groups.push({ a: option.a, b: option.b, space: option.space, child: option.child });
  work.producedChildren.add(option.child);
}

/* ------------------------------------------------------------------ */
/* 警告生成                                                             */
/* ------------------------------------------------------------------ */

function sumQty(items: Item[]): number {
  return items.reduce((sum, item) => sum + item.qty, 0);
}

function countInterference(groups: Group[], layout: Layout, board: Board): number {
  if (groups.length === 0) return 0;
  const offsets = board.nearOffsets();
  let count = 0;
  for (const group of groups) {
    const ignore = new Set<string>([group.a, group.b]);
    for (const key of [group.a, group.b]) {
      const pos = parseCoord(key);
      if (!pos) continue;
      let bad = false;
      for (const [dx, dy] of offsets) {
        const nk = coordKey(pos.x + dx, pos.y + dy);
        if (ignore.has(nk)) continue;
        if (layout[nk]) {
          bad = true;
          break;
        }
      }
      if (bad) count++;
    }
  }
  return count;
}

function makeWarnings(g: Garden, board: Board, plan: Plan, oldGroupCount: number): string[] {
  const warnings: string[] = [];
  const groups = plan.groups;
  const steps = plan.steps;
  const newGroupCount = Math.max(0, groups.length - oldGroupCount);

  if (steps.length === 0) {
    if (groups.length > 0) {
      warnings.push(
        '本方案无变化：已保留现有有效组合，未发现可产生收益的新增繁育机会（可能缺少亲本、库存、空位或受规则限制）。',
      );
    } else {
      warnings.push('本方案无变化：当前没有可执行的新增繁育机会（可能缺少亲本、库存或空位）。');
    }
  }

  if (g.target && !groups.some((group) => group.child === g.target)) {
    const allTargetRecipes = (g.recipes ?? []).filter((recipe) => recipe.child === g.target);
    const usableTargetRecipes = available(g).filter((recipe) => recipe.child === g.target);
    if (usableTargetRecipes.length === 0) {
      if (allTargetRecipes.length > 0) {
        warnings.push(
          `目标「${g.target}」×1 缺少可用配方：相关配方未启用、状态未知或社区配方未允许。`,
        );
        const fallbackRecipe = allTargetRecipes[0] as Recipe;
        const fallbackMissing = missing(g, fallbackRecipe);
        if (fallbackMissing.length > 0) {
          const parts = fallbackMissing.map((item) => `${item.id}×${item.qty}`).join('、');
          warnings.push(`目标「${g.target}」缺少材料：${parts}。`);
        }
      } else {
        warnings.push(`目标「${g.target}」×1 未找到可用配方。`);
      }
    } else {
      let bestRecipe = usableTargetRecipes[0] as Recipe;
      let bestMissing = missing(g, bestRecipe);
      let bestTotal = sumQty(bestMissing);
      for (let i = 1; i < usableTargetRecipes.length; i++) {
        const recipe = usableTargetRecipes[i] as Recipe;
        const lack = missing(g, recipe);
        const total = sumQty(lack);
        if (total < bestTotal || (total === bestTotal && lack.length < bestMissing.length)) {
          bestRecipe = recipe;
          bestMissing = lack;
          bestTotal = total;
        }
      }
      if (bestMissing.length > 0) {
        const parts = bestMissing.map((item) => `${item.id}×${item.qty}`).join('、');
        warnings.push(`目标「${g.target}」缺少材料：${parts}。`);
      } else {
        warnings.push(
          `目标「${g.target}」×1 材料充足，但本方案未形成该目标组（可能缺少可用空位或邻近位置，或受隔离、预算、组数上限限制）。`,
        );
      }
    }
  }

  if (!g.rules.isolate) {
    const interference = countInterference(groups, plan.layout, board);
    if (interference > 0) {
      warnings.push(
        `隔离未开启：最终布局存在 ${interference} 处相邻花株，可能造成繁育干扰（社区经验，非官方结论）。`,
      );
    } else {
      warnings.push('隔离未开启：相邻花株可能相互干扰（社区经验，非官方结论）。');
    }
  }

  const freeBlank = board.getPlaceableCells().filter((cell) => !plan.layout[cell.key]).length;
  if (freeBlank === 0) {
    warnings.push('没有可用空位：可种区域已被花株占用，或被道路、阻挡、锁定格占满。');
  } else if (newGroupCount === 0 && steps.length === 0 && groups.length === 0) {
    const materialsReady = available(g).some((recipe) => missing(g, recipe).length === 0);
    if (materialsReady) {
      warnings.push(
        '存在可用亲本或库存，但未能成组：可能缺少邻近空位或可种位置，或受隔离、预算、组数上限限制。',
      );
    }
  }

  if (g.budget === 0) {
    warnings.push('预算为0：不会移动现有花株，仅使用现有布局与库存补入。');
  }

  const limit = g.rules.limit;
  if (limit !== null && limit !== undefined) {
    const cap = Number(limit);
    if (Number.isFinite(cap) && groups.length >= Math.max(0, Math.floor(cap))) {
      warnings.push(`已达组数上限（${Math.max(0, Math.floor(cap))}），未继续新增组合。`);
    }
  }

  return warnings;
}

/* ------------------------------------------------------------------ */
/* 贪心候选方案                                                         */
/* ------------------------------------------------------------------ */

function runGreedy(
  g: Garden,
  board: Board,
  oldGroups: Group[],
  levels: Map<string, number>,
  recipes: RecipeEntry[],
  config: GreedyConfig,
): Plan {
  const albumSet = new Set<string>(g.album ?? []);
  const work: WorkState = {
    board,
    g,
    layout: cloneLayout(g.layout),
    stock: cloneStock(g.stock),
    used: new Set<string>(),
    reserved: new Set<string>(),
    groups: oldGroups.map((group) => ({ ...group })),
    steps: [],
    moveCount: 0,
    producedChildren: new Set<string>(),
  };
  for (const group of oldGroups) {
    work.used.add(group.a);
    work.used.add(group.b);
    work.reserved.add(group.space);
    work.producedChildren.add(group.child);
  }

  const limit = g.rules.limit;
  let cap = Infinity;
  if (limit !== null && limit !== undefined) {
    const numeric = Number(limit);
    cap = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : Infinity;
  }

  let guard = 0;
  while (work.groups.length < cap && guard < 200000) {
    guard++;
    const options = gatherOptions(work, config, recipes);
    if (options.length === 0) break;

    let best = options[0] as Option;
    let bestScore = scoreOption(best, config, g, work, albumSet, levels);
    for (let i = 1; i < options.length; i++) {
      const option = options[i] as Option;
      const score = scoreOption(option, config, g, work, albumSet, levels);
      if (compareScores(score, bestScore) > 0) {
        best = option;
        bestScore = score;
      }
    }
    applyOption(work, best);
  }

  const plan: Plan = {
    name: '',
    layout: work.layout,
    groups: work.groups,
    steps: work.steps,
    warnings: [],
  };
  plan.warnings = makeWarnings(g, board, plan, oldGroups.length);
  return plan;
}

/* ------------------------------------------------------------------ */
/* 方案比较                                                             */
/* ------------------------------------------------------------------ */

interface PlanMetrics {
  totalGroups: number;
  newGroups: number;
  distinctNewUnlocked: number;
  distinctUnlockedTotal: number;
  targetGroups: number;
  targetNew: number;
  rareNew: number;
  rareTotal: number;
  moveCount: number;
  addCount: number;
  removeCount: number;
  totalSteps: number;
}

function metricsForPlan(
  plan: Plan,
  g: Garden,
  oldGroups: Group[],
  levels: Map<string, number>,
): PlanMetrics {
  const albumSet = new Set<string>(g.album ?? []);
  const allGroups = plan.groups ?? [];
  const newGroups = allGroups.slice(oldGroups.length);
  const oldChildren = new Set<string>(oldGroups.map((group) => group.child));

  let targetGroups = 0;
  let targetNew = 0;
  let rareTotal = 0;
  let rareNew = 0;
  const unlockedTotalSet = new Set<string>();
  const unlockedNewSet = new Set<string>();

  for (const group of allGroups) {
    if (group.child === g.target) targetGroups++;
    rareTotal += rareValue(group.child, levels);
    if (!albumSet.has(group.child)) unlockedTotalSet.add(group.child);
  }
  for (const group of newGroups) {
    if (group.child === g.target) targetNew++;
    rareNew += rareValue(group.child, levels);
    if (!albumSet.has(group.child) && !oldChildren.has(group.child)) {
      unlockedNewSet.add(group.child);
    }
  }

  let moveCount = 0;
  let addCount = 0;
  let removeCount = 0;
  for (const step of plan.steps ?? []) {
    if (step.kind === 'move') moveCount++;
    else if (step.kind === 'add') addCount++;
    else if (step.kind === 'remove') removeCount++;
  }

  return {
    totalGroups: allGroups.length,
    newGroups: newGroups.length,
    distinctNewUnlocked: unlockedNewSet.size,
    distinctUnlockedTotal: unlockedTotalSet.size,
    targetGroups,
    targetNew,
    rareNew,
    rareTotal,
    moveCount,
    addCount,
    removeCount,
    totalSteps: moveCount + addCount + removeCount,
  };
}

function planScore(metrics: PlanMetrics, objective: LegacyMode): number[] {
  switch (objective) {
    case 'album':
      return [
        metrics.distinctNewUnlocked,
        metrics.distinctUnlockedTotal,
        metrics.newGroups,
        metrics.totalGroups,
        metrics.rareNew,
        -metrics.moveCount,
        -metrics.addCount,
      ];
    case 'yield':
      return [
        metrics.totalGroups,
        metrics.newGroups,
        metrics.distinctNewUnlocked,
        -metrics.moveCount,
        -metrics.addCount,
        metrics.rareNew,
      ];
    case 'target':
      return [
        metrics.targetGroups,
        metrics.targetNew,
        metrics.newGroups,
        metrics.totalGroups,
        metrics.distinctNewUnlocked,
        -metrics.moveCount,
        -metrics.addCount,
      ];
    case 'rare':
      return [
        metrics.rareNew,
        metrics.rareTotal,
        metrics.newGroups,
        metrics.totalGroups,
        metrics.distinctNewUnlocked,
        -metrics.moveCount,
        -metrics.addCount,
      ];
    case 'least':
      return [
        -metrics.moveCount,
        metrics.newGroups,
        metrics.totalGroups,
        -metrics.totalSteps,
        metrics.distinctNewUnlocked,
        metrics.rareNew,
      ];
    case 'balance': {
      const score =
        metrics.distinctNewUnlocked * 2.5 +
        metrics.targetNew * 2.5 +
        metrics.rareNew * 0.8 +
        metrics.newGroups * 2 +
        metrics.distinctUnlockedTotal * 0.5 -
        metrics.moveCount * 1.2 -
        metrics.addCount * 0.3 -
        metrics.totalSteps * 0.1;
      return [
        score,
        metrics.newGroups,
        metrics.distinctNewUnlocked,
        metrics.targetNew,
        metrics.rareNew,
        -metrics.moveCount,
        -metrics.addCount,
      ];
    }
  }
}

function clonePlanWithName(plan: Plan, name: string): Plan {
  return {
    name,
    layout: cloneLayout(plan.layout),
    groups: plan.groups.map((group) => ({ ...group })),
    steps: plan.steps.map(cloneStep),
    warnings: [...plan.warnings],
  };
}

function baselinePlan(g: Garden, board: Board, oldGroups: Group[]): Plan {
  const plan: Plan = {
    name: '',
    layout: cloneLayout(g.layout),
    groups: oldGroups.map((group) => ({ ...group })),
    steps: [],
    warnings: [],
  };
  plan.warnings = makeWarnings(g, board, plan, oldGroups.length);
  return plan;
}

/* ------------------------------------------------------------------ */
/* 导出：优化主入口                                                     */
/* ------------------------------------------------------------------ */

export function optimize(g: Garden, phase?: Phase): Plan[] {
  if (phase !== undefined) return planGarden(g, phase);
  const board = new Board(g);
  const oldGroups = analyze(g);
  const levels = computeLevels(g.recipes ?? []);
  const objective = legacyObjective(g.mode);
  const communityAllowed = Boolean(g.rules.community);
  const recipeEntries: RecipeEntry[] = [];
  (g.recipes ?? []).forEach((recipe, index) => {
    if (
      recipe.enabled &&
      recipe.status !== 'unknown' &&
      (recipe.status !== 'community' || communityAllowed) &&
      recipeSpeciesValid(recipe.a, recipe.b, recipe.child)
    ) {
      recipeEntries.push({ recipe, index });
    }
  });

  const configs: GreedyConfig[] = [];
  const seen = new Set<string>();
  const addConfig = (obj: LegacyMode, allowMove: boolean, strategy: Strategy = 'addFirst'): void => {
    const key = `${obj}|${allowMove}|${strategy}`;
    if (seen.has(key)) return;
    seen.add(key);
    configs.push({ objective: obj, allowMove, strategy });
  };

  if (objective === 'least') addConfig('least', false);
  else addConfig(objective, true, 'addFirst');

  addConfig('yield', true, 'addFirst');
  addConfig('yield', true, 'moveFirst');
  addConfig('least', false);
  if (objective !== 'least') addConfig('yield', false);

  const candidates: Plan[] = [baselinePlan(g, board, oldGroups)];
  for (const config of configs) {
    candidates.push(runGreedy(g, board, oldGroups, levels, recipeEntries, config));
  }

  const pick = (obj: LegacyMode): Plan => {
    let best = candidates[0] as Plan;
    let bestScore = planScore(metricsForPlan(best, g, oldGroups, levels), obj);
    for (let i = 1; i < candidates.length; i++) {
      const candidate = candidates[i] as Plan;
      const score = planScore(metricsForPlan(candidate, g, oldGroups, levels), obj);
      if (compareScores(score, bestScore) > 0) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  };

  const first = pick(objective);
  const second = pick('yield');
  const third = pick('least');
  const modeLabel = modes[g.mode] ?? g.mode;

  return [
    clonePlanWithName(first, `推荐均衡（${modeLabel}）`),
    clonePlanWithName(second, '繁育机会优先'),
    clonePlanWithName(third, '最少移动'),
  ];
}
