export type Stage = 'seed' | 'seedling' | 'bud' | 'plant';

/** 按品种/花色键归档的库存：每种物品各阶段数量。 */
export type Stock = Record<string, Record<Stage, number>>;

/** 全局一基格坐标字符串格式为 "x,y"。 */
export type Plant = {
  id: string;
  stage: Stage;
};

/** 布局键为全局一基格坐标字符串 "x,y"。 */
export type Layout = Record<string, Plant>;

export type Phase = 'initial' | 'daily';

export type Template = 'auto' | 'rows' | 'channels' | 'checker' | 'dense' | 'rare' | 'storage';

export type Formation = 'optimal' | 'rows' | 'channels' | 'checker' | 'dense';

export type BoundaryMode = 'closed' | 'open_grass';

export type ExcludedFlower = {
  id: string;
  stage: Stage;
  qty: number;
  reason: 'terminal' | 'unpaired' | 'capacity';
};

export type PlanSummary = {
  formation: Formation;
  activeParents: number;
  triggerPairs: number;
  coveredTargets: number;
  coveredUnlocked: number;
  coveredTerminal: number;
  spawnSpaces: number;
};

export type Policy = {
  preferred: string[];
  allowed: string[];
  mix: boolean;
  role: 'breed' | 'reserve' | 'nursery';
  maxTasks: number | null;
  template: Template;
  purposeLocked: boolean;
  gap: number;
};

export type Field = {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  locked: boolean;
  policy?: Policy;
  /** 田外缘边界：closed（封闭边界，默认）或 open_grass（开放草地，外缘可出苗）。 */
  boundary?: BoundaryMode;
};

export type Tile = 'road' | 'block' | 'off' | 'reserve';

export type Mode = 'balanced' | 'album' | 'yield' | 'target' | 'rare' | 'least' | 'balance' | 'gold' | 'purple' | 'multi';

/** 蓝/紫/金每日新增估算上限；仅作为独立估算参数，不能当成限制保守组数的硬约束。 */
export type DailyCaps = {
  blue: number | null;
  purple: number | null;
  gold: number | null;
};

export type Rules = {
  diagonal: boolean;
  distance: number;
  spawn: 'both' | 'either';
  eligible: Stage[];
  limit: number | null;
  isolate: boolean;
  community: boolean;
  /** 花苞是否立即具备繁育资格；默认 false，且仅在 eligible 含 plant 时可开启。 */
  budEligible?: boolean;
  /** 蓝/紫/金每日新增上限估算；默认 { blue: 10, purple: null, gold: null }。 */
  dailyCaps?: DailyCaps;
};

export type Recipe = {
  a: string;
  b: string;
  child: string;
  enabled: boolean;
  status: 'community' | 'custom' | 'unknown' | 'verified';
  source: string;
  probability: number | null;
  note: string;
  /** 与内置配方亲本相同但后代不同时的冲突说明；存在时该条目已暂停自动参与。 */
  conflict?: string;
};

export type Flower = {
  id: string;
  species: string;
  color: string;
  hex: string;
  base: boolean;
  source: string;
  updated: string;
  method: string;
  aliases: string[];
};

export type Garden = {
  fields: Field[];
  /** 键为全局一基格坐标字符串 "x,y"。 */
  tiles: Record<string, Tile>;
  /** 锁定格的 "x,y" 坐标列表。 */
  locks: string[];
  layout: Layout;
  stock: Stock;
  album: string[];
  mode: Mode;
  target: string;
  /** 单次最多搬动已有花株的数量；null 表示不限，不限制新增花株。 */
  budget: number | null;
  rules: Rules;
  recipes: Recipe[];
  targets?: string[];
  /** 均衡繁育：每种未完成目标默认争取的独立繁育组合数量（缺省 5）。 */
  goalGroups?: number;
  /** 全园默认摆放阵型（缺省 optimal：自动最优）。 */
  formation?: Formation;
  /** 最近一次确认方案时的有效亲本与生花位，作为后续规划优先匹配提示。 */
  confirmedGroups?: Group[];
};

export type Group = {
  a: string;
  b: string;
  /** 预留的双方邻近空位坐标 "x,y"。 */
  space: string;
  child: string;
};

export type Step = {
  kind: 'add' | 'move' | 'remove';
  from?: string;
  to?: string;
  plant: Plant;
  reason: string;
};

export type Plan = {
  name: string;
  layout: Layout;
  /** 永远只含当前有效成熟组，不存待成熟组。 */
  groups: Group[];
  steps: Step[];
  warnings: string[];
  phase?: Phase;
  formation?: Formation;
  /** 未种入花田的花朵清单（如终产物紫/金花、未配对留库或容量不足）。 */
  excluded?: ExcludedFlower[];
  /** 已下地但独立隔离安置的落单花坐标 "x,y"。 */
  isolatedCoords?: string[];
  summary?: PlanSummary;
};

export type Entry = {
  id: string;
  date: string;
  text: string;
  delta: number;
};

export type Snapshot = {
  date: string;
  garden: Garden;
  groups: Group[];
  moves: number;
};

export type Save = {
  version: 1;
  garden: Garden;
  history: Snapshot[];
  log: Entry[];
  plans: Plan[];
  selected: number;
  checked: number[];
  ready: boolean;
  /** 推荐方案对应的花园指纹；与当前花园不一致时视为旧缓存。 */
  planKey?: string;
};

export type Item = {
  id: string;
  stage: Stage;
  qty: number;
};
