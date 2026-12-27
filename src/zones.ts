import { flowers } from './data';
import type { Field, Formation, Garden, Group, Layout, Policy } from './model';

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

/** 连续单品种分区（局部 0 基列区间，含首尾）。 */
export type SpeciesZone = {
  species: string;
  startCol: number;
  endCol: number;
};

export type FieldPartitionCheck =
  | {
      ok: true;
      speciesCount: number;
      zones: SpeciesZone[];
      /** 相邻不同品种分区之间贯穿整田高度的 >=2 列完整空地隔离列（局部 0 基）。 */
      isolationCols: Set<number>;
    }
  | {
      ok: false;
      badCoord: string;
      speciesA: string;
      speciesB: string;
      message: string;
    };

/**
 * 该田是否允许「不同品种左右连续分区混种（两列完整空地隔离）」。
 * 仅对系统默认单品种的普通繁育田开放：
 * - 严格保护用户主动设置的 `field.policy.mix === false`；
 * - 严格保护锁定田、储备/育苗田、显式 `allowed`/`purposeLocked` 专用田；
 * - 有效宽度不足 4 列（至少 1 列 + 2 列隔离 + 1 列）时保持单品种。
 */
export function allowsPartitionedMix(f: Field, p: Policy): boolean {
  if (f.locked) return false;
  if (p.role !== 'breed' || p.template === 'storage') return false;
  if (p.mix) return false;
  if (f.policy !== undefined && f.policy.mix === false) return false;
  if (hasExplicitSpeciesScope(f, p)) return false;
  const usableW = p.gap > 0 ? f.w - 1 : f.w;
  return usableW >= 4;
}

function parseCoordSimple(key: string): { x: number; y: number } | null {
  const c = key.indexOf(',');
  if (c <= 0 || c === key.length - 1 || key.indexOf(',', c + 1) >= 0) return null;
  const x = Number(key.slice(0, c));
  const y = Number(key.slice(c + 1));
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
  return { x, y };
}

/**
 * 校验单块花田的分区混种规则：
 * 1. 同一列最多只允许一个品种（禁止交错、棋盘式混种或仅按行分隔）；
 * 2. 不同品种必须各自形成连续的左右列分区（禁止 A-B-A 碎片）；
 * 3. 相邻不同品种分区之间必须保留至少 2 列贯穿整田高度的完整空地；
 * 4. 若提供 groups，繁育组必要生花位也视为归属亲本品种，禁止落入两列隔离带或异种列。
 */
export function validateFieldPartitionedMix(
  f: Field,
  layout: Layout,
  groups?: readonly Group[],
): FieldPartitionCheck {
  if (f.w <= 0 || f.h <= 0) {
    return { ok: true, speciesCount: 0, zones: [], isolationCols: new Set<number>() };
  }
  const colSpecies = new Array<string | null>(f.w).fill(null);
  const colCoord = new Array<string>(f.w).fill('');

  const markCell = (lx: number, ly: number, sp: string, coord: string): FieldPartitionCheck | null => {
    if (lx < 0 || lx >= f.w || ly < 0 || ly >= f.h || !sp) return null;
    const prev = colSpecies[lx];
    if (prev !== null && prev !== sp) {
      return {
        ok: false,
        badCoord: coord,
        speciesA: prev,
        speciesB: sp,
        message: `${f.name} 分区混种要求同一列仅种单一品种（${prev} / ${sp}，${coord}）`,
      };
    }
    colSpecies[lx] = sp;
    if (!colCoord[lx]) colCoord[lx] = coord;
    return null;
  };

  for (let ly = 0; ly < f.h; ly += 1) {
    for (let lx = 0; lx < f.w; lx += 1) {
      const k = `${f.x + lx},${f.y + ly}`;
      const pl = layout[k];
      if (!pl) continue;
      const err = markCell(lx, ly, speciesOfFlower(pl.id), k);
      if (err) return err;
    }
  }

  if (groups && groups.length > 0) {
    for (const grp of groups) {
      const pa = layout[grp.a];
      const pb = layout[grp.b];
      const sp = pa ? speciesOfFlower(pa.id) : pb ? speciesOfFlower(pb.id) : '';
      if (!sp) continue;
      const spt = parseCoordSimple(grp.space);
      if (!spt) continue;
      if (spt.x >= f.x && spt.x < f.x + f.w && spt.y >= f.y && spt.y < f.y + f.h) {
        const err = markCell(spt.x - f.x, spt.y - f.y, sp, grp.space);
        if (err) return err;
      }
    }
  }

  const zones: SpeciesZone[] = [];
  const seen = new Set<string>();
  for (let lx = 0; lx < f.w; lx += 1) {
    const sp = colSpecies[lx];
    if (sp === null) continue;
    const last = zones[zones.length - 1];
    if (last && last.species === sp) {
      last.endCol = lx;
      continue;
    }
    if (seen.has(sp)) {
      return {
        ok: false,
        badCoord: colCoord[lx] || `${f.x + lx},${f.y}`,
        speciesA: last?.species ?? sp,
        speciesB: sp,
        message: `${f.name} 分区混种不允许品种 ${sp} 跨区打散（需连续分区）`,
      };
    }
    seen.add(sp);
    zones.push({ species: sp, startCol: lx, endCol: lx });
  }

  const isolationCols = new Set<number>();
  for (let i = 1; i < zones.length; i += 1) {
    const prev = zones[i - 1]!;
    const cur = zones[i]!;
    const gap = cur.startCol - prev.endCol - 1;
    if (gap < 2) {
      return {
        ok: false,
        badCoord: colCoord[cur.startCol] || `${f.x + cur.startCol},${f.y}`,
        speciesA: prev.species,
        speciesB: cur.species,
        message: `${f.name} 分区混种不同品种间必须保留至少两列完整空地（${prev.species} / ${cur.species}）`,
      };
    }
    for (let c = prev.endCol + 1; c < cur.startCol; c += 1) {
      isolationCols.add(c);
    }
  }

  return {
    ok: true,
    speciesCount: zones.length,
    zones,
    isolationCols,
  };
}

/** 快速判断某品种在允许分区混种的田块里能否占用局部列 `targetLx`（用于增量添加/生花位检查）。 */
export function partitionColumnAllowsSpecies(
  f: Field,
  layout: Layout,
  targetLx: number,
  species: string,
  groups?: readonly Group[],
): boolean {
  if (targetLx < 0 || targetLx >= f.w || !species) return false;
  const check = validateFieldPartitionedMix(f, layout, groups);
  if (!check.ok) {
    // 已有自然生长异常污染隔离带时，仅允许在不靠近异种（距离>=3）的同列或空闲列操作。
    for (let ly = 0; ly < f.h; ly += 1) {
      for (let lx = 0; lx < f.w; lx += 1) {
        const pl = layout[`${f.x + lx},${f.y + ly}`];
        if (!pl) continue;
        const otherSp = speciesOfFlower(pl.id);
        if (otherSp && otherSp !== species && Math.abs(lx - targetLx) <= 2) return false;
      }
    }
    return true;
  }
  if (check.zones.length === 0) return true;
  const mine = check.zones.find((z) => z.species === species);
  for (const z of check.zones) {
    if (z.species === species) continue;
    // 与异种分区之间必须至少保留两列空地（列号差 >= 3）
    if (targetLx >= z.startCol - 2 && targetLx <= z.endCol + 2) return false;
  }
  if (mine) {
    // 若同品种已存在分区，不得跨越异种分区（避免 A-B-A）
    const lo = Math.min(mine.startCol, targetLx);
    const hi = Math.max(mine.endCol, targetLx);
    for (const z of check.zones) {
      if (z.species === species) continue;
      if (z.startCol >= lo && z.endCol <= hi) return false;
    }
  }
  return true;
}
