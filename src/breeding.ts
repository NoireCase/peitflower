import { quality } from './data';
import type { Garden, Recipe, Rules, Stage } from './model';
import { speciesOfFlower } from './zones';

/** V2 统一规则副本：八邻域、距离 1、共同空位；不修改原存档对象。 */
export function normalizeGardenV2(g: Garden): Garden {
  return {
    ...g,
    rules: {
      ...g.rules,
      diagonal: true,
      distance: 1,
      spawn: 'both',
    },
  };
}

/** 配方品类一致性：已知品类间不得跨品类；未知虚拟花名保留兼容。 */
export function recipeSpeciesValid(a: string, b: string, child: string): boolean {
  const sa = speciesOfFlower(a);
  const sb = speciesOfFlower(b);
  const sc = speciesOfFlower(child);
  const known = [sa, sb, sc].filter((x) => x !== '');
  if (known.length === 0) return true;
  const first = known[0];
  return known.every((x) => x === first);
}

/** 兼容尚未合并 budEligible 字段的 Rules 形状。 */
export type RulesWithBud = Rules & { budEligible?: boolean };

/** 只有 plant 仍可用且显式开启 budEligible 时，花苞才具备当前繁育资格。 */
export function budEnabled(rules: Rules): boolean {
  const extra = rules as RulesWithBud;
  return Array.isArray(rules.eligible) && rules.eligible.includes('plant') && extra.budEligible === true;
}

/** 当前可作为有效亲本的阶段：默认仅 mature plant；开启 budEligible 后花苞也算当前。 */
export function currentParentStage(rules: Rules, stage: Stage): boolean {
  if (!Array.isArray(rules.eligible) || !rules.eligible.includes('plant')) return false;
  if (stage === 'plant') return true;
  if (stage === 'bud') return budEnabled(rules);
  return false;
}

/** 布局中可能等待成熟为亲本的阶段。 */
export function pendingParentStage(rules: Rules, stage: Stage): boolean {
  if (!Array.isArray(rules.eligible) || !rules.eligible.includes('plant')) return false;
  if (stage === 'bud') return !budEnabled(rules);
  return false;
}

export type DepGraph = {
  /** 可产出某花色的配方。 */
  producers: Map<string, Recipe[]>;
  /** 以某花色为亲本的配方。 */
  consumers: Map<string, Recipe[]>;
  /** 图谱中能沿亲本→子代路径到达未解锁金花的花色（含金花本身）。 */
  reachGold: Set<string>;
  /** 未解锁金花目标。 */
  goldTargets: Set<string>;
  /** 出现在任一尚未解锁后代配方中的亲本花色。 */
  neededParents: Set<string>;
  /** 存在未解锁子代配方的花色。 */
  uncollected: Set<string>;
};

/** 依据当前可用配方与图鉴构建繁育依赖图。 */
export function buildDeps(usable: Recipe[], album: string[]): DepGraph {
  const owned = new Set(album);
  const producers = new Map<string, Recipe[]>();
  const consumers = new Map<string, Recipe[]>();
  const uncollected = new Set<string>();
  const neededParents = new Set<string>();

  for (const r of usable) {
    const p = producers.get(r.child);
    if (p) p.push(r);
    else producers.set(r.child, [r]);
    for (const parent of r.a === r.b ? [r.a] : [r.a, r.b]) {
      const c = consumers.get(parent);
      if (!c) consumers.set(parent, [r]);
      else if (!c.includes(r)) c.push(r);
    }
    if (!owned.has(r.child)) {
      uncollected.add(r.child);
      neededParents.add(r.a);
      neededParents.add(r.b);
    }
  }

  const goldTargets = new Set<string>();
  for (const child of uncollected) {
    if (quality(child) === 'gold') goldTargets.add(child);
  }

  const reachGold = new Set<string>(goldTargets);
  let changed = true;
  let guard = 0;
  while (changed && guard < 64) {
    guard++;
    changed = false;
    for (const target of [...reachGold]) {
      const ps = producers.get(target);
      if (!ps) continue;
      for (const r of ps) {
        for (const parent of r.a === r.b ? [r.a] : [r.a, r.b]) {
          if (!reachGold.has(parent)) {
            reachGold.add(parent);
            changed = true;
          }
        }
      }
    }
  }

  return { producers, consumers, reachGold, goldTargets, neededParents, uncollected };
}

/** 任务后代是否属于通往未解锁金花的前置（直接金花目标本身不算前置）。 */
export function isGoldPath(deps: DepGraph, child: string, album: string[]): boolean {
  if (album.includes(child)) return false;
  if (quality(child) === 'gold') return false;
  return deps.reachGold.has(child);
}
