import type { Garden, Layout } from '../src/model';
import { currentGroups, pendingGroups } from '../src/inspection';
import { recipeKey, speciesOf } from '../src/tasks';

/** 独立逐行扫描：不复用 recipeRuleViolations，只用物理当前组/等待组确定每个亲本格所属配方。 */
export function scanRowGaps(g: Garden, layout: Layout = g.layout): string[] {
  const draft: Garden = { ...g, layout };
  const cur = currentGroups(draft);
  const recipeAt = new Map<string, string>();
  for (const grp of [...cur, ...pendingGroups(draft, cur)]) {
    const a = layout[grp.a];
    const b = layout[grp.b];
    if (!a || !b) continue;
    const r = recipeKey(a.id, b.id, grp.child);
    recipeAt.set(grp.a, r);
    recipeAt.set(grp.b, r);
  }
  const rows = new Map<number, number[]>();
  for (const k of Object.keys(layout)) {
    const [x, y] = k.split(',').map(Number) as [number, number];
    rows.set(y, [...(rows.get(y) ?? []), x]);
  }
  const bad: string[] = [];
  for (const [y, xs] of rows) {
    xs.sort((p, q) => p - q);
    const paired = xs.filter((x) => recipeAt.has(`${x},${y}`));
    // 按品种比较：同品种相邻（中间可夹其他品种）的两个不同配方亲本格之间必须有真实空格。
    const bySpecies = new Map<string, number[]>();
    for (const x of paired) {
      const sp = speciesOf(layout[`${x},${y}`]!.id);
      bySpecies.set(sp, [...(bySpecies.get(sp) ?? []), x]);
    }
    for (const list of bySpecies.values()) {
      for (let i = 1; i < list.length; i += 1) {
        const x0 = list[i - 1]!;
        const x1 = list[i]!;
        if (recipeAt.get(`${x0},${y}`) === recipeAt.get(`${x1},${y}`)) continue;
        let hasEmpty = false;
        for (let x = x0 + 1; x < x1; x += 1) if (!layout[`${x},${y}`]) hasEmpty = true;
        if (!hasEmpty) bad.push(`${x0},${y}|${x1},${y}`);
      }
    }
  }
  return bad;
}
