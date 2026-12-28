import type { DailyCaps, Flower, Formation, Mode, Recipe, Rules, Save, Stage } from './model';

/**
 * 配方事实来源（调研日期 2026-12-16）：
 * - BWIKI 星布谷地杂交：https://wiki.biligame.com/xbgd/杂交
 *   社区 BWIKI，署名 yuka 等 BWIKI 词条贡献者，许可 CC BY-SA 4.0
 *   （https://creativecommons.org/licenses/by-sa/4.0/）。
 *   本文件对配方事实进行重新整理，不复制原页文字表达。
 * - 交叉核对：gameta.gg、GameWith、TapTap 社区资料（链接见 docs/rules.md）。
 *
 * 社区共识，非官方实测。所有社区配方 status 为 community、probability 为 null，
 * 可通过 enabled 关闭或停用。
 */
const RESEARCH_DATE = '2026-12-16';
const BWIKI_URL = 'https://wiki.biligame.com/xbgd/杂交';
const BWIKI_CHART_URL = 'https://wiki.biligame.com/xbgd/杂交图谱';
const COMMUNITY_CHART_URL = 'https://xbgd.pid.im/gardening/cultivation/';
const LICENSE_URL = 'https://creativecommons.org/licenses/by-sa/4.0/';

const FLOWER_SOURCE =
  'BWIKI 社区杂交表（CC BY-SA 4.0，署名 yuka 等 BWIKI 词条贡献者；配方事实重新整理）；获取渠道待核实';

/** 旧版内置社区配方来源，仅用于旧存档迁移识别，不改写其他来源。 */
export const LEGACY_RECIPE_SOURCE = `BWIKI 社区杂交表 ${BWIKI_URL}（CC BY-SA 4.0 ${LICENSE_URL}，署名 yuka 等 BWIKI 词条贡献者；配方事实重新整理）；交叉核对 gameta.gg / GameWith / TapTap`;

const RECIPE_SOURCE = `社区来源：BWIKI 杂交 ${BWIKI_URL}、BWIKI 杂交图谱 ${BWIKI_CHART_URL}（CC BY-SA 4.0 ${LICENSE_URL}，署名 yuka 等 BWIKI 词条贡献者；配方事实重新整理）；社区图谱 ${COMMUNITY_CHART_URL}；交叉核对 gameta.gg / GameWith / TapTap`;

const COMMUNITY_NOTE =
  '社区共识，非官方实测；概率与精确子代范围未知，可关闭或停用。';

/** 近似展示色，不代表游戏内实际色值、品质或稀有度。 */
const PALETTE = {
  黄: '#F5C84B',
  红: '#D94B4B',
  炽橙: '#FF7F2A',
  绿: '#5AA45B',
  奶黄: '#F8E6A3',
  淡粉: '#F5C4D4',
  白: '#F6F3EC',
  青: '#37B5AC',
  青夏: '#5EC9B8',
  堇紫: '#7B5AA6',
  奶桃: '#F6D3BD',
  橙: '#EE8B2F',
  浅蓝: '#9AD1F2',
  寒霜: '#D5ECF7',
  紫: '#7C4DA5',
  瑰茶: '#B65E7C',
  炽霞: '#F26D6D',
  蓝: '#3D6ED6',
  粉: '#F09AB8',
  紫霞: '#B777CF',
  黑绒: '#332A3D',
  橘: '#F47C2C',
  雀黄: '#F2D24E',
  灿黄: '#FFD23F',
  嫣紫: '#A13D86',
  嫣红: '#E24560',
  霞粉: '#F5A8C6',
  绮霞: '#E987AE',
  蓝白: '#D9E8F7',
  摇蓝: '#6C8EDB',
  鹅黄: '#F2E08C',
  嫣夜: '#4A315F',
  雾绒: '#9486A3',
  星什: '#C9A9E2',
  炽金: '#F2A93B',
  玉金: '#CDBA78',
  香槟: '#EFE0C2',
  浅粉: '#F8D4DD',
  淡蓝: '#AECFEF',
  绯粉: '#EE6F90',
  星漫: '#D5A0D8',
  /** 紫罗兰基础花“原”的展示色。 */
  原: '#8C68C0',
} as const;

type ColorName = keyof typeof PALETTE;
type Cross = readonly [a: ColorName, b: ColorName, child: ColorName];

type SpeciesCrosses = {
  readonly species: string;
  readonly crosses: readonly Cross[];
};

/**
 * 结构化配方底稿：每个品种一组 A/B/子三元组。
 * 花色列表、基础花色、产出方式（自交/杂交）与展示色均由这里与 PALETTE 派生。
 */
const BREEDING: readonly SpeciesCrosses[] = [
  {
    species: '向日葵',
    crosses: [
      ['黄', '红', '炽橙'],
      ['绿', '绿', '奶黄'],
      ['炽橙', '奶黄', '淡粉'],
    ],
  },
  {
    species: '雏菊',
    crosses: [
      ['白', '黄', '淡粉'],
      ['青', '青', '青夏'],
      ['淡粉', '青夏', '堇紫'],
    ],
  },
  {
    species: '冰凌花',
    crosses: [
      ['白', '红', '奶桃'],
      ['白', '橙', '奶黄'],
      ['白', '奶黄', '浅蓝'],
      ['白', '浅蓝', '寒霜'],
    ],
  },
  {
    species: '帝王花',
    crosses: [
      ['紫', '白', '奶桃'],
      ['红', '红', '瑰茶'],
      ['瑰茶', '瑰茶', '炽霞'],
    ],
  },
  {
    species: '月季',
    crosses: [
      ['蓝', '粉', '紫霞'],
      ['青', '青', '奶黄'],
      ['紫霞', '紫霞', '黑绒'],
    ],
  },
  {
    species: '朱顶红',
    crosses: [
      ['白', '红', '奶桃'],
      ['橘', '橘', '雀黄'],
      ['雀黄', '雀黄', '青夏'],
    ],
  },
  {
    species: '百合',
    crosses: [
      ['白', '黄', '灿黄'],
      ['青', '青', '紫霞'],
      ['紫霞', '紫霞', '黑绒'],
    ],
  },
  {
    species: '小丽花',
    crosses: [
      ['黄', '橙', '淡粉'],
      ['黄', '青', '奶黄'],
      ['淡粉', '淡粉', '嫣紫'],
      ['奶黄', '淡粉', '奶桃'],
    ],
  },
  {
    species: '大花马齿苋',
    crosses: [
      ['黄', '紫', '炽橙'],
      ['白', '紫', '嫣红'],
      ['白', '嫣红', '奶桃'],
      ['奶桃', '奶桃', '霞粉'],
      ['黄', '奶桃', '绮霞'],
    ],
  },
  {
    species: '百子莲',
    crosses: [
      ['白', '蓝', '蓝白'],
      ['白', '紫', '奶桃'],
      ['奶桃', '紫', '黑绒'],
      ['蓝白', '白', '摇蓝'],
    ],
  },
  {
    species: '紫罗兰',
    crosses: [
      ['粉', '青', '鹅黄'],
      ['原', '粉', '嫣红'],
      ['原', '嫣红', '嫣夜'],
      ['嫣夜', '嫣夜', '雾绒'],
      ['嫣夜', '鹅黄', '星什'],
    ],
  },
  {
    species: '美人蕉',
    crosses: [
      ['黄', '黄', '炽金'],
      ['红', '橙', '奶桃'],
      ['炽金', '炽金', '玉金'],
      ['奶桃', '玉金', '香槟'],
    ],
  },
  {
    species: '风铃草',
    crosses: [
      ['白', '白', '浅粉'],
      ['黄', '青', '淡蓝'],
      ['黄', '浅粉', '绯粉'],
      ['绯粉', '绯粉', '星漫'],
      ['绯粉', '淡蓝', '星漫'],
    ],
  },
];

/**
 * 中文全名 id：颜色 + 品种。
 * 特例：紫罗兰的基础“原”即“紫罗兰”，id 就是品种名“紫罗兰”。
 */
function flowerId(species: string, color: ColorName): string {
  return species === '紫罗兰' && color === '原' ? '紫罗兰' : `${color}${species}`;
}

type PropagationMethod = '自交' | '杂交';

type DerivedSpecies = {
  species: string;
  colors: ColorName[];
  /** 仅记录作为子代出现过的花色；值为由产出配方派生的“自交”或“杂交”。 */
  childMethod: Map<ColorName, PropagationMethod>;
};

/** 由配方底稿派生每个品种的花色集合与非基础花色的产出方式。 */
const DERIVED: DerivedSpecies[] = BREEDING.map(({ species, crosses }) => {
  const colors: ColorName[] = [];
  const seen = new Set<ColorName>();
  const childMethod = new Map<ColorName, PropagationMethod>();

  for (const [a, b, child] of crosses) {
    for (const color of [a, b, child]) {
      if (!seen.has(color)) {
        seen.add(color);
        colors.push(color);
      }
    }
    // 多路线子代（如星漫风铃草）优先保留“自交”，避免新增杂交路线改变既有图鉴展示。
    if (a === b) childMethod.set(child, '自交');
    else if (!childMethod.has(child)) childMethod.set(child, '杂交');
  }

  return { species, colors, childMethod };
});

/**
 * 13 个品种、87 个花色。
 * base 为 true：该花色在本品种内从未出现在子代位置，method 为“待核实”。
 * 非基础花色：method 由产出配方派生为“自交”（A 与 B 相同）或“杂交”（A 与 B 不同）。
 * aliases 默认空数组，仅登记明确兼容别名（如“赤橙向日葵”归一到“炽橙向日葵”）。
 */
export const flowers: Flower[] = DERIVED.flatMap(({ species, colors, childMethod }) =>
  colors.map((color): Flower => {
    const id = flowerId(species, color);
    return {
      id,
      species,
      color,
      hex: PALETTE[color],
      base: !childMethod.has(color),
      source: FLOWER_SOURCE,
      updated: RESEARCH_DATE,
      method: childMethod.get(color) ?? '待核实',
      aliases: id === '炽橙向日葵' ? ['赤橙向日葵'] : [],
    };
  }),
);

const GOLD_QUALITY = new Set<string>([
  '寒霜冰凌花',
  '霞粉大花马齿苋',
  '绮霞大花马齿苋',
  '雾绒紫罗兰',
  '星什紫罗兰',
  '香槟美人蕉',
  '星漫风铃草',
]);

const PURPLE_QUALITY = new Set<string>([
  '浅蓝冰凌花',
  '淡粉向日葵',
  '奶桃大花马齿苋',
  '嫣紫小丽花',
  '奶桃小丽花',
  '炽霞帝王花',
  '黑绒月季',
  '青夏朱顶红',
  '黑绒百合',
  '摇蓝百子莲',
  '黑绒百子莲',
  '嫣夜紫罗兰',
  '玉金美人蕉',
  '堇紫雏菊',
  '绯粉风铃草',
]);

const FLOWER_BY_ID = new Map(flowers.map((flower) => [flower.id, flower]));
const FLOWER_ALIASES = new Map<string, string>();
for (const flower of flowers) {
  for (const alias of flower.aliases) {
    if (!FLOWER_BY_ID.has(alias) && !FLOWER_ALIASES.has(alias)) FLOWER_ALIASES.set(alias, flower.id);
  }
}

/** 将历史/输入别名归一到标准花名；未知名称原样返回。 */
export function resolveFlowerId(id: string): string {
  return FLOWER_ALIASES.get(id) ?? id;
}

/** 依据 BWIKI 社区表标注品质：社区资料非官方，未知花名返回 unknown。 */
export function quality(id: string): 'gold' | 'purple' | 'blue' | 'base' | 'unknown' {
  const canonical = resolveFlowerId(id);
  if (GOLD_QUALITY.has(canonical)) return 'gold';
  if (PURPLE_QUALITY.has(canonical)) return 'purple';
  const flower = FLOWER_BY_ID.get(canonical);
  if (!flower) return 'unknown';
  return flower.base ? 'base' : 'blue';
}

/** 13 个品种共 49 条社区配方，a/b/child 均为花色中文全名 id。 */
export const recipes: Recipe[] = BREEDING.flatMap(({ species, crosses }) =>
  crosses.map(([a, b, child]): Recipe => ({
    a: flowerId(species, a),
    b: flowerId(species, b),
    child: flowerId(species, child),
    enabled: true,
    status: 'community',
    source: RECIPE_SOURCE,
    probability: null,
    note: COMMUNITY_NOTE,
  })),
);

const BUILTIN_PARENT_IDS = new Set<string>();
for (const recipe of recipes) {
  BUILTIN_PARENT_IDS.add(recipe.a);
  BUILTIN_PARENT_IDS.add(recipe.b);
}

/** 5 种可选摆放阵型展示名。 */
export const FORMATIONS: Record<Formation, string> = {
  optimal: '自动最优（推荐）',
  rows: '严格隔行横排',
  channels: '三行通道（双行夹空）',
  checker: '棋盘格',
  dense: '极限高密阵',
};

/** 判定是否为不再作为任何更高阶内置配方亲本的终点紫/金花。 */
export function isTerminalFlower(id: string): boolean {
  const canonical = resolveFlowerId(id);
  const q = quality(canonical);
  return (q === 'gold' || q === 'purple') && !BUILTIN_PARENT_IDS.has(canonical);
}

/** 花系来源大类：limited（限定）、islet（星屿）、planet（星球常驻）。 */
export function speciesCategory(species: string): 'limited' | 'islet' | 'planet' {
  switch (species) {
    case '冰凌花':
      return 'limited';
    case '小丽花':
    case '大花马齿苋':
    case '百子莲':
    case '紫罗兰':
    case '美人蕉':
    case '风铃草':
      return 'islet';
    default:
      return 'planet';
  }
}

export const stages: Record<Stage, string> = {
  seed: '种子',
  seedling: '花苗',
  bud: '花苞',
  plant: '花株',
};

export const modes: Record<Mode, string> = {
  balanced: '均衡繁育(默认)',
  album: '全图鉴补全',
  gold: '金色品质优先',
  purple: '紫色品质优先',
  target: '指定花卉繁育',
  rare: '稀有花卉扩繁',
  least: '最少调整',
  multi: '自定义多目标',
  yield: '产量优先',
  balance: '均衡规划',
};

// 旧模式仅保留数据兼容，不作为可选展示项。
for (const key of ['yield', 'balance', 'album'] as const) {
  Object.defineProperty(modes, key, { value: modes[key], enumerable: false });
}

/** 均衡繁育默认目标组数。 */
export const DEFAULT_GOAL_GROUPS = 5;

/** 每日新增上限默认估算：蓝色 10，紫色与金色尚未确认。 */
export function defaultDailyCaps(): DailyCaps {
  return { blue: 10, purple: null, gold: null };
}

function defaultRules(): Rules {
  return {
    diagonal: true,
    distance: 1,
    spawn: 'both',
    eligible: ['plant'],
    limit: null,
    isolate: false,
    community: true,
    budEligible: false,
    dailyCaps: defaultDailyCaps(),
  };
}

/** 返回某一物品的全新空库存计数。 */
export function empty(): Record<Stage, number> {
  return { seed: 0, seedling: 0, bud: 0, plant: 0 };
}

/** 本地时区的 YYYY-MM-DD。 */
export function today(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 返回一份全新的默认存档，所有嵌套对象/数组均为独立副本。 */
export function fresh(): Save {
  return {
    version: 1,
    garden: {
      fields: [],
      tiles: {},
      locks: [],
      layout: {},
      stock: {},
      album: [],
      mode: 'balanced',
      goalGroups: DEFAULT_GOAL_GROUPS,
      formation: 'optimal',
      target: '炽橙向日葵',
      budget: null,
      rules: defaultRules(),
      recipes: recipes.map((recipe) => ({ ...recipe })),
    },
    history: [],
    log: [],
    plans: [],
    selected: 0,
    checked: [],
    ready: false,
  };
}
