import { policyFor } from '../src/tasks';
import { currentGroups, inspectGarden } from '../src/inspection';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fresh } from '../src/data';
import type { Garden, Stage } from '../src/model';
import { scanRowGaps } from './row-gap-scan';
import { recipeRuleViolations } from '../src/placement';
import { parseSave } from '../src/store';

function gardenWith(cells: Array<[number, string, Stage?]>, y = 1): Garden {
  const g = fresh().garden;
  g.fields = [{ id: 'f1', name: 'f1', x: 0, y: 0, w: 14, h: 3, locked: false }];
  g.tiles = {};
  g.locks = [];
  g.stock = {};
  g.album = [];
  g.rules = { ...g.rules, diagonal: true, distance: 1, spawn: 'both', eligible: ['plant'], limit: null, isolate: false, community: true };
  g.layout = {};
  for (const [x, id, stage] of cells) g.layout[`${x},${y}`] = { id, stage: stage ?? 'plant' };
  return g;
}

describe('配方隔离必须是真实空格', () => {
  it('反例：白、橙、白单株、白、红 —— 第三格单株占用隔离位，必须判违规', () => {
    const g = gardenWith([[5, '白冰凌花'], [6, '橙冰凌花'], [7, '白冰凌花'], [8, '白冰凌花'], [9, '红冰凌花']]);
    expect(scanRowGaps(g).length).toBeGreaterThan(0);
    expect(recipeRuleViolations(g, g.layout).some((v) => v.kind === 'isolation')).toBe(true);
  });
  it('正确：白、橙、空格、白、红 —— 无违规', () => {
    const g = gardenWith([[5, '白冰凌花'], [6, '橙冰凌花'], [8, '白冰凌花'], [9, '红冰凌花']]);
    expect(scanRowGaps(g)).toEqual([]);
    expect(recipeRuleViolations(g, g.layout)).toEqual([]);
  });
  it('花苞或其他品种占用隔离位同样违规', () => {
    for (const [id, stage] of [['白冰凌花', 'bud'], ['红向日葵', 'plant']] as Array<[string, Stage]>) {
      const g = gardenWith([[5, '白冰凌花'], [6, '橙冰凌花'], [7, id, stage], [8, '白冰凌花'], [9, '红冰凌花']]);
      if (id === '红向日葵') {
        // 默认田先拒绝整田非法分区。显式允许混种后仍须独立验证同品种配方间隔。
        expect(currentGroups(g)).toEqual([]);
        expect(inspectGarden(g).issues.some(i => i.kind === '区域用途冲突')).toBe(true);
        const field = g.fields[0]!;
        field.policy = { ...policyFor(g, field), mix: true };
      }
      const scan = scanRowGaps(g);
      const fn = recipeRuleViolations(g, g.layout).filter((v) => v.kind === 'isolation');
      expect(fn.length > 0).toBe(scan.length > 0);
      expect(scan.length).toBeGreaterThan(0);
    }
  });
  it('函数结果与独立逐行扫描在历史回归存档上一致且为零新增违规', () => {
    for (const f of ['day06', 'day08', 'day12', 'day13', 'day14']) {
      const s = parseSave(readFileSync(`tests/fixtures/${f}-confirmed.json`, 'utf-8'));
      const fn = recipeRuleViolations(s.garden, s.garden.layout).filter((v) => v.kind === 'isolation').map((v) => v.boundary).sort();
      expect(fn).toEqual(scanRowGaps(s.garden).sort());
    }
  });
});
