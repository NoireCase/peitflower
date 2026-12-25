import { flowers } from './data';
import type { Field, Formation, Garden, Policy } from './model';

const SPECIES_BY_ID = new Map(flowers.map((f) => [f.id, f.species] as const));
const KNOWN_SPECIES = [...new Set(flowers.map((f) => f.species))].sort((a, b) => b.length - a.length);

/** 花名取品种；未知 id 回退到品种后缀。 */
export function speciesOfFlower(id: string): string {
  const direct = SPECIES_BY_ID.get(id);
  if (direct) return direct;
  return KNOWN_SPECIES.find((s) => id.endsWith(s)) ?? '';
}

function itemMatches(list: string[], id: string): boolean {
  if (list.includes('*')) return true;
  if (list.includes(id)) return true;
  const sp = speciesOfFlower(id);
  return sp !== '' && list.includes(sp);
}

/** 典型田编号：L1..L8、R1..R3。 */
export function isTypicalCode(code: string): boolean {
  return /^L[1-8]$/.test(code) || code === 'R1' || code === 'R2' || code === 'R3';
}

export const DEFAULT_SPECIES_BY_CODE: Record<string, string[]> = {
  L1: ['百合'],
  L2: ['雏菊'],
  L3: ['月季'],
  L4: ['向日葵'],
  L5: ['向日葵'],
  L6: ['帝王花'],
  L7: ['朱顶红'],
  L8: ['冰凌花'],
  R1: ['百合', '雏菊'],
  R2: ['月季', '向日葵', '帝王花', '朱顶红'],
  R3: ['小丽花', '风铃草', '紫罗兰', '美人蕉', '大花马齿苋'],
};

export function hasHardPolicy(p: Policy): boolean {
  return p.allowed.length > 0 || (p.purposeLocked && p.preferred.length > 0);
}

export function policyAllowsItem(p: Policy, id: string): boolean {
  if (p.allowed.length > 0) return itemMatches(p.allowed, id);
  if (p.purposeLocked && p.preferred.length > 0) return itemMatches(p.preferred, id);
  return true;
}

/** 典型田的隔离空列（R1 第15列；R3 第9/16/21列），以局部0基坐标。 */
export function typicalBlankColumn(code: string, lx: number): boolean {
  if (code === 'R1') return lx === 14;
  if (code === 'R3') return lx === 8 || lx === 15 || lx === 20;
  return false;
}

/** 典型田子区域的品类（局部坐标）。null 表示该格为隔离空位。 */
export function zoneSpeciesAtCell(code: string, lx: number, ly: number): string[] | null {
  if (/^L[1-8]$/.test(code)) return DEFAULT_SPECIES_BY_CODE[code] ?? null;
  if (code === 'R1') {
    if (lx === 14) return null;
    return lx < 14 ? ['百合'] : ['雏菊'];
  }
  if (code === 'R2') {
    if (ly < 4) return ['月季'];
    if (ly < 10) return ['向日葵'];
    if (ly < 16) return ['帝王花'];
    return ['朱顶红'];
  }
  if (code === 'R3') {
    if (lx === 8 || lx === 15 || lx === 20 || lx < 0 || lx > 22) return null;
    if (lx < 8) return ['小丽花'];
    if (lx < 15) return ['风铃草'];
    if (lx < 20) return ['紫罗兰'];
    return ['美人蕉', '大花马齿苋'];
  }
  return null;
}

/** 计算某块花田实际生效的阵型：单田显式模板优先，否则跟随全局 garden.formation（默认 optimal）。 */
export function effectiveFormation(g: Garden | undefined, f: Field, p: Policy): Formation {
  void f;
  if (p.template === 'rows') return 'rows';
  if (p.template === 'channels') return 'channels';
  if (p.template === 'checker') return 'checker';
  if (p.template === 'dense' || p.template === 'rare') return 'dense';
  return g?.formation ?? 'optimal';
}

/** 该田是否必须严格执行隔行横排规则（仅奇数行 + 仅同行左右相邻）。 */
export function requiresStrictRows(g: Garden, f: Field, p: Policy): boolean {
  return p.role === 'breed' && p.template !== 'storage' && effectiveFormation(g, f, p) === 'rows';
}

/** 按给定阵型判定田内局部坐标是否允许种花（不看品类与 tiles/locks）。 */
export function formationCellAllows(
  f: Field,
  p: Policy,
  code: string,
  x: number,
  y: number,
  formation: Formation,
  skipTypicalBlank = false,
): boolean {
  const lx = x - f.x;
  const ly = y - f.y;
  if (!Number.isInteger(lx) || !Number.isInteger(ly) || lx < 0 || lx >= f.w || ly < 0 || ly >= f.h) {
    return false;
  }
  if (p.gap > 0 && lx === f.w - 1) return false;
  if (!skipTypicalBlank && isTypicalCode(code) && typicalBlankColumn(code, lx)) return false;
  if (formation === 'rows') return ly % 2 === 0;
  if (formation === 'channels') {
    if (f.h <= 2) return f.boundary === 'open_grass' ? true : ly % 2 === 0;
    return ly % 3 !== 2;
  }
  if (formation === 'checker') return (lx + ly) % 2 === 0;
  return true;
}

/** 仅几何/模板/隔离列的种植格判定，不看品类与 tiles/locks。 */
export function parentGeometry(
  f: Field,
  p: Policy,
  code: string,
  x: number,
  y: number,
  formation?: Formation,
  skipTypicalBlank = false,
): boolean {
  if (formation !== undefined) {
    return formationCellAllows(f, p, code, x, y, formation, skipTypicalBlank);
  }
  const lx = x - f.x;
  const ly = y - f.y;
  if (!Number.isInteger(lx) || !Number.isInteger(ly) || lx < 0 || lx >= f.w || ly < 0 || ly >= f.h) {
    return false;
  }
  if (p.gap > 0 && lx === f.w - 1) return false;
  if (!skipTypicalBlank && isTypicalCode(code) && typicalBlankColumn(code, lx)) return false;
  if (p.template === 'rows') return ly % 2 === 0;
  if (p.template === 'channels') {
    if (f.h <= 2) return f.boundary === 'open_grass' ? true : ly % 2 === 0;
    return ly % 3 !== 2;
  }
  if (p.template === 'checker') return (lx + ly) % 2 === 0;
  return true;
}

/** 不考虑具体品类的田块硬允许（含显式 allowed/锁定用途/典型田默认品类）。 */
export function fieldAllowsId(g: Field | Garden, f: Field, p: Policy, code: string, id: string): boolean {
  void g;
  void f;
  if (!policyAllowsItem(p, id)) return false;
  if (hasHardPolicy(p)) return true;
  if (!isTypicalCode(code)) return true;
  const list = DEFAULT_SPECIES_BY_CODE[code];
  return list ? itemMatches(list, id) : true;
}

/** 用户是否对该田明确指定了硬性品类/用途范围。 */
export function hasExplicitSpeciesScope(f: Field, p: Policy): boolean {
  const raw = f.policy;
  if (!raw) return false;
  if (Array.isArray(raw.allowed) && raw.allowed.length > 0) return true;
  if (raw.purposeLocked === true && Array.isArray(raw.preferred) && raw.preferred.length > 0) return true;
  void p;
  return false;
}

/** 具体格子是否允许种下指定花名：模板、隔离列、区域品类、显式策略。 */
export function parentCellAllows(
  g: Field | Garden,
  f: Field,
  p: Policy,
  code: string,
  x: number,
  y: number,
  id: string,
  formation?: Formation,
  skipTypicalBlank = false,
): boolean {
  const effFormation = formation ?? ('fields' in g ? effectiveFormation(g, f, p) : undefined);
  if (!parentGeometry(f, p, code, x, y, effFormation, skipTypicalBlank)) return false;
  if (!policyAllowsItem(p, id)) return false;
  if (hasHardPolicy(p)) return true;
  if (!isTypicalCode(code)) return true;
  const lx = x - f.x;
  const ly = y - f.y;
  const list = zoneSpeciesAtCell(code, lx, ly);
  if (!list) return false;
  void g;
  return itemMatches(list, id);
}

/**
 * 布局校验使用的种植格判定：用户主动指定的硬性分区仍然严格；
 * 默认分区仅由初始多花系规划按需放宽（allowDefaultPartition=true），
 * 日常规划和默认调用仍保持原限制；非混种田整田单品种由布局校验器保证。
 */
export function plantCellAllowsWithOverflow(
  g: Garden | Field,
  f: Field,
  p: Policy,
  code: string,
  x: number,
  y: number,
  id: string,
  allowDefaultPartition = false,
  formation?: Formation,
): boolean {
  const skipBlank = allowDefaultPartition && !hasExplicitSpeciesScope(f, p) && !hasHardPolicy(p);
  const effFormation = formation ?? ('fields' in g ? effectiveFormation(g, f, p) : undefined);
  if (parentCellAllows(g, f, p, code, x, y, id, effFormation, skipBlank)) return true;
  if (!parentGeometry(f, p, code, x, y, effFormation, skipBlank)) return false;
  if (hasExplicitSpeciesScope(f, p)) return false;
  if (!p.mix && !allowDefaultPartition) return false;
  return policyAllowsItem(p, id);
}

/** 生花空位是否可用：不要求种植模板，但排除道路、障碍、关闭、锁定、末列隔离与典型隔离列。 */
export function spaceCellAllows(
  g: Garden,
  f: Field,
  p: Policy,
  code: string,
  x: number,
  y: number,
  skipTypicalBlank = false,
): boolean {
  const lx = x - f.x;
  const ly = y - f.y;
  if (!Number.isInteger(lx) || !Number.isInteger(ly) || lx < 0 || lx >= f.w || ly < 0 || ly >= f.h) {
    return false;
  }
  if (p.gap > 0 && lx === f.w - 1) return false;
  if (!skipTypicalBlank && isTypicalCode(code) && typicalBlankColumn(code, lx)) return false;
  const k = `${x},${y}`;
  if (g.locks.includes(k)) return false;
  const tile = g.tiles[k];
  if (tile === 'road' || tile === 'block' || tile === 'off') return false;
  return true;
}

/** 按模板与区域几何统计可种亲本格数量（不含 tiles/locks）。id 为 null 时不限品类。 */
export function parentSlotCount(
  g: Field | Garden,
  f: Field,
  p: Policy,
  code: string,
  id: string | null,
): number {
  let n = 0;
  for (let y = f.y; y < f.y + f.h; y++) {
    for (let x = f.x; x < f.x + f.w; x++) {
      if (!parentGeometry(f, p, code, x, y)) continue;
      if (id !== null && !parentCellAllows(g, f, p, code, x, y, id)) continue;
      n++;
    }
  }
  return n;
}

/** 统计可用生花空位几何数量（不含模板限制，不含隔离空列）。 */
export function spaceSlotCount(f: Field, p: Policy, code: string): number {
  let n = 0;
  for (let y = f.y; y < f.y + f.h; y++) {
    for (let x = f.x; x < f.x + f.w; x++) {
      const lx = x - f.x;
      if (!Number.isInteger(lx) || lx < 0 || lx >= f.w) continue;
      if (p.gap > 0 && lx === f.w - 1) continue;
      if (isTypicalCode(code) && typicalBlankColumn(code, lx)) continue;
      n++;
    }
  }
  return n;
}

/** 保守组数容量：min(floor(亲本格/2), floor(可用格/3))，沿用既有公式与显式模板预期。 */
export function capacityFor(
  g: Field | Garden,
  f: Field,
  p: Policy,
  code: string,
  id: string | null,
): number {
  const parents = parentSlotCount(g, f, p, code, id);
  const space = spaceSlotCount(f, p, code);
  return Math.min(Math.floor(parents / 2), Math.floor(space / 3));
}

/** 田内子区域品类集合（用于显式策略/任务适配）。 */
export function fieldZoneSpecies(code: string): string[] {
  if (!isTypicalCode(code)) return [];
  if (code === 'R1') return ['百合', '雏菊'];
  if (code === 'R2') return ['月季', '向日葵', '帝王花', '朱顶红'];
  if (code === 'R3') return ['小丽花', '风铃草', '紫罗兰', '美人蕉', '大花马齿苋'];
  return DEFAULT_SPECIES_BY_CODE[code] ?? [];
}
