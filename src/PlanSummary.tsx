import { useMemo } from 'react';
import { flowers, quality, stages } from './data';
import type { Report } from './inspection';
import type { Garden, Group, Stage } from './model';
import type { Task } from './tasks';
import { fieldCode, recipeKey, speciesOf } from './tasks';
import { summarizeProduction } from './production';

const STAGES: Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const FLOWER_MAP = new Map(flowers.map((flower) => [flower.id, flower] as const));

type PlanSummaryProps = {
  garden: Garden;
  layout: Garden['layout'];
  report: Report;
  baseline?: Report;
  title?: string;
  newRareIds?: Set<string>;
};

type RemainingRow = {
  id: string;
  species: string;
  counts: Record<Stage, number>;
  total: number;
};

function parseKey(key?: string): { x: number; y: number } | null {
  if (!key) return null;
  const match = /^(-?\d+),(-?\d+)$/.exec(key.trim());
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function localCoord(field: Garden['fields'][number], key: string): string {
  const point = parseKey(key);
  if (!point) return '—';
  return `列${point.x - field.x + 1}行${point.y - field.y + 1}`;
}

function taskStateLabel(task: Task): string {
  const state = task.state?.trim();
  if (state) return state;
  if ((task.missingParents?.length ?? 0) > 0) return `缺少亲本：${(task.missingParents ?? []).join('、')}`;
  const needA = task.self ? 2 : 1;
  const needB = task.self ? 2 : 1;
  if (task.adultA >= needA && task.adultB >= needB) return '当前可立即执行';
  if (task.pendingA + task.pendingB > 0) return '等待待成熟亲本生效';
  return '亲本数量不足';
}

/** 按已成组（含待成熟组）的配方去重统计金花前置任务数。 */
function goldPathTaskCount(report: Report, layout: Garden['layout']): number {
  const tasksById = new Map(report.tasks.map((task) => [task.id, task] as const));
  const keys = new Set<string>();
  const groups = [...report.groups, ...(report.pending ?? [])];
  for (const group of groups) {
    const parentA = layout[group.a]?.id;
    const parentB = layout[group.b]?.id;
    if (!parentA || !parentB) continue;
    const key = recipeKey(parentA, parentB, group.child);
    if (tasksById.get(key)?.goldPath) keys.add(key);
  }
  return keys.size;
}

function remainingRows(garden: Garden, layout: Garden['layout']): RemainingRow[] {
  const acc = new Map<string, Record<Stage, number>>();
  const ensure = (id: string): Record<Stage, number> => {
    const previous = acc.get(id);
    if (previous) return previous;
    const created: Record<Stage, number> = { seed: 0, seedling: 0, bud: 0, plant: 0 };
    acc.set(id, created);
    return created;
  };

  for (const [id, row] of Object.entries(garden.stock)) {
    const target = ensure(id);
    for (const stage of STAGES) target[stage] += Math.max(0, row?.[stage] ?? 0);
  }
  for (const plant of Object.values(garden.layout)) {
    ensure(plant.id)[plant.stage] += 1;
  }
  for (const plant of Object.values(layout)) {
    ensure(plant.id)[plant.stage] -= 1;
  }

  const rows: RemainingRow[] = [];
  for (const [id, counts] of acc) {
    const clean: Record<Stage, number> = {
      seed: Math.max(0, counts.seed),
      seedling: Math.max(0, counts.seedling),
      bud: Math.max(0, counts.bud),
      plant: Math.max(0, counts.plant),
    };
    const total = STAGES.reduce((sum, stage) => sum + clean[stage], 0);
    if (total <= 0) continue;
    rows.push({
      id,
      species: FLOWER_MAP.get(id)?.species ?? speciesOf(id),
      counts: clean,
      total,
    });
  }
  rows.sort(
    (a, b) =>
      a.species.localeCompare(b.species, 'zh-Hans-CN') ||
      b.total - a.total ||
      a.id.localeCompare(b.id, 'zh-Hans-CN'),
  );
  return rows;
}

function groupText(group: Group, field: Garden['fields'][number], layout: Garden['layout'], pending: boolean): string {
  const parentA = layout[group.a]?.id ?? '空位';
  const parentB = layout[group.b]?.id ?? '空位';
  return `${pending ? '等待开花' : '正在杂交'}：${parentA}@${localCoord(field, group.a)} × ${parentB}@${localCoord(field, group.b)} → ${group.child} · 生花空位 ${localCoord(field, group.space)}`;
}

function CompareValue({ before, after }: { before?: number; after: number }) {
  if (before === undefined) return <strong>{after}</strong>;
  return (
    <strong>
      {before} <span aria-hidden="true">→</span> {after}
    </strong>
  );
}

export function PlanSummary({ garden, layout, report, baseline, title, newRareIds }: PlanSummaryProps) {
  const pending = report.pending ?? [];
  const baselinePending = baseline ? baseline.pending ?? [] : undefined;

  const fieldIndex = useMemo(() => {
    const map = new Map<string, string>();
    for (const field of garden.fields) {
      if (![field.x, field.y, field.w, field.h].every(Number.isFinite) || field.w <= 0 || field.h <= 0) continue;
      for (let y = field.y; y < field.y + field.h; y += 1) {
        for (let x = field.x; x < field.x + field.w; x += 1) {
          const key = `${x},${y}`;
          if (!map.has(key)) map.set(key, field.id);
        }
      }
    }
    return map;
  }, [garden.fields]);

  const remaining = useMemo(() => remainingRows(garden, layout), [garden, layout]);
  const remainingTotal = remaining.reduce((sum, row) => sum + row.total, 0);
  const prodSummary = useMemo(() => summarizeProduction(garden, layout), [garden, layout]);
  const baselineProdSummary = useMemo(
    () => (baseline ? summarizeProduction(garden, garden.layout) : undefined),
    [baseline, garden],
  );

  const tasksById = useMemo(
    () => new Map(report.tasks.map((task) => [task.id, task] as const)),
    [report.tasks],
  );

  const compareRows: Array<{ label: string; before?: number; after: number }> = [
    { label: '正在培育', before: baseline?.metrics.tasks, after: report.metrics.tasks },
    { label: '正在杂交', before: baseline?.groups.length, after: report.groups.length },
    { label: '等待开花', before: baselinePending?.length, after: pending.length },
    { label: '可用生花空位', before: baseline?.metrics.spaces, after: report.metrics.spaces },
    { label: '可用亲本', before: baseline?.metrics.parents, after: report.metrics.parents },
    { label: '未配对花株', before: baseline?.metrics.isolated, after: report.metrics.isolated },
    { label: '可点亮图鉴', before: baseline?.metrics.unlocked, after: report.metrics.unlocked },
    { label: '金色目标', before: baseline?.metrics.gold, after: report.metrics.gold },
    {
      label: '金色目标的前置',
      before: baseline ? goldPathTaskCount(baseline, garden.layout) : undefined,
      after: goldPathTaskCount(report, layout),
    },
    { label: '普通花预计日产', before: baselineProdSummary?.ordinaryDailyYield, after: prodSummary.ordinaryDailyYield },
    { label: '剩余库存', before: baseline?.metrics.remaining, after: report.metrics.remaining },
  ];

  return (
    <section className="pfs" aria-label="分田清单与统计">
      <header className="pfs-head">
        <div className="pfs-title-row">
          <h2 className="pfs-title">{title ?? '分田清单'}</h2>
          <span className="pfs-note">按报告网格汇总；分田任务仅计本田实际当前/待熟分组；无已知配方目标（如基础花）状态为当前无已知配方，不生成任务</span>
        </div>
        <div className="pfs-compare" aria-label={baseline ? '现状与方案统计' : '当前统计'}>
          {compareRows.map((row) => (
            <div key={row.label} className="pfs-stat" title={baseline ? `现状 ${row.before ?? 0} → 方案 ${row.after}` : undefined}>
              <span>{row.label}</span>
              <CompareValue before={row.before} after={row.after} />
            </div>
          ))}
        </div>
      </header>

      <div className="pfs-fields">
        {garden.fields.map((field, index) => {
          const code = fieldCode(garden, field);
          const speciesCounts = new Map<string, number>();
          const cellCategories = new Map<string, number>();
          let maturePlants = 0;
          let immaturePlants = 0;
          let budPlants = 0;
          let seedSeedlingPlants = 0;

          if ([field.x, field.y, field.w, field.h].every(Number.isFinite) && field.w > 0 && field.h > 0) {
            for (let y = field.y; y < field.y + field.h; y += 1) {
              for (let x = field.x; x < field.x + field.w; x += 1) {
                const key = `${x},${y}`;
                const plant = layout[key];
                if (plant) {
                  const species = speciesOf(plant.id);
                  if (species) speciesCounts.set(species, (speciesCounts.get(species) ?? 0) + 1);
                  if (plant.stage === 'plant') maturePlants += 1;
                  else {
                    immaturePlants += 1;
                    if (plant.stage === 'bud') budPlants += 1;
                    else seedSeedlingPlants += 1;
                  }
                }
                const category = report.cells[key];
                if (category) cellCategories.set(category, (cellCategories.get(category) ?? 0) + 1);
              }
            }
          }

          const fieldGroups = report.groups.filter((group) => fieldIndex.get(group.a) === field.id);
          const fieldPending = pending.filter((group) => fieldIndex.get(group.a) === field.id);
          const activeParents = new Set<string>();
          const pendingParents = new Set<string>();
          const activeSpaces = new Set<string>();
          const pendingSpaces = new Set<string>();
          const matureByKey = new Map<string, number>();
          const pendingByKey = new Map<string, number>();
          const recipeMeta = new Map<string, { child: string; a: string; b: string }>();

          const addGroup = (group: Group, target: Map<string, number>): void => {
            const parentA = layout[group.a];
            const parentB = layout[group.b];
            if (!parentA || !parentB) return;
            const key = recipeKey(parentA.id, parentB.id, group.child);
            target.set(key, (target.get(key) ?? 0) + 1);
            if (!recipeMeta.has(key)) {
              recipeMeta.set(key, { child: group.child, a: parentA.id, b: parentB.id });
            }
          };

          for (const group of fieldGroups) {
            activeParents.add(group.a);
            activeParents.add(group.b);
            if (group.space) activeSpaces.add(group.space);
            addGroup(group, matureByKey);
          }
          for (const group of fieldPending) {
            pendingParents.add(group.a);
            pendingParents.add(group.b);
            if (group.space) pendingSpaces.add(group.space);
            addGroup(group, pendingByKey);
          }

          let uninvolvedMature = 0;
          for (const [key, plant] of Object.entries(layout)) {
            if (fieldIndex.get(key) !== field.id || plant.stage !== 'plant') continue;
            if (!activeParents.has(key) && !pendingParents.has(key)) uninvolvedMature += 1;
          }

          const fieldTaskKeys = Array.from(new Set([...matureByKey.keys(), ...pendingByKey.keys()]));
          const speciesText = Array.from(speciesCounts.entries())
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
            .map(([species, count]) => `${species} ${count}`)
            .join(' · ');
          const cellList = Array.from(cellCategories.entries()).sort(
            (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'),
          );
          const countCategory = (test: (category: string) => boolean): number =>
            cellList.reduce((sum, [category, count]) => (test(category) ? sum + count : sum), 0);
          const ordinaryEmptyCount = countCategory((category) => category.includes('普通') || category === '空地');
          const isolatedEmptyCount = countCategory((category) => category.includes('隔离'));
          const reserveFlowerCount = countCategory(
            (category) => category.includes('备用') || category.includes('储备') || category.includes('育苗'),
          );
          const totalGroups = fieldGroups.length + fieldPending.length;

          return (
            <article key={field.id} className="pfs-field">
              <div className="pfs-field-head">
                <div className="pfs-field-name">
                  <span className="pfs-code">{code}</span>
                  <strong>{field.name}</strong>
                  <span className="pfs-dim">
                    {field.w}×{field.h} · 局部列1–{field.w}行1–{field.h}
                  </span>
                </div>
                <span className="pfs-field-index">#{index + 1}</span>
              </div>

              <div className="pfs-line">
                <span className="pfs-label">主要品类</span>
                <span>{speciesText || '暂无种植'}</span>
              </div>

              <div className="pfs-line">
                <span className="pfs-label">正在培育</span>
                <div className="pfs-task-list">
                  {fieldTaskKeys.length > 0 ? (
                    fieldTaskKeys.map((key) => {
                      const task = tasksById.get(key);
                      const meta = recipeMeta.get(key);
                      const child = task?.child ?? meta?.child ?? '';
                      const parentA = task?.a ?? meta?.a ?? '';
                      const parentB = task?.b ?? meta?.b ?? '';
                      const self = task?.self ?? (parentA === parentB);
                      const matureCount = matureByKey.get(key) ?? 0;
                      const pendingCount = pendingByKey.get(key) ?? 0;
                      const state = task
                        ? taskStateLabel(task)
                        : pendingCount > 0
                          ? '等待开花已安排'
                          : '正在杂交已安排';
                      return (
                        <div key={key} className="pfs-task">
                          <span className="pfs-task-main">
                            {child} · {parentA} × {parentB}
                            {self ? '（自交）' : ''}
                          </span>
                          <span className="pfs-task-meta">
                            {state} · 本田正在杂交 {matureCount} 组 · 等待开花 {pendingCount} 组
                          </span>
                          {(task?.goldPath || (task?.missingParents?.length ?? 0) > 0) && (
                            <span className="pfs-task-tags">
                              {task?.goldPath && <span className="pfs-pill pfs-pill-gold">金花前置</span>}
                              {(task?.missingParents?.length ?? 0) > 0 && (
                                <span className="pfs-pill pfs-pill-miss">
                                  缺亲本：{(task?.missingParents ?? []).join('、')}
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    <span className="pfs-muted">暂未参与繁育（备用 / 储备）</span>
                  )}
                </div>
              </div>

              <div className="pfs-pills" aria-label={`${code} 花株与生花空位统计`}>
                <span className="pfs-pill">种植总数 {maturePlants + immaturePlants}</span>
                <span className="pfs-pill">成熟花株 {maturePlants}</span>
                <span className="pfs-pill">花苞 {budPlants}</span>
                <span className="pfs-pill">种子/花苗（永不计入亲本）{seedSeedlingPlants}</span>
                <span className="pfs-pill">已开花亲本{activeParents.size}</span>
                <span className="pfs-pill">等待开花亲本{pendingParents.size}</span>
                <span className="pfs-pill">正在使用的生花空位 {activeSpaces.size}</span>
                <span className="pfs-pill">等待开花的生花空位 {pendingSpaces.size}</span>
                <span className="pfs-pill">普通空地 {ordinaryEmptyCount}</span>
                <span className="pfs-pill">隔离空地 {isolatedEmptyCount}</span>
                <span className="pfs-pill">备用花卉 {reserveFlowerCount}</span>
                <span className="pfs-pill">未组队成熟花株 {uninvolvedMature}</span>
              </div>

              {cellList.length > 0 && (
                <div className="pfs-pills pfs-cell-pills" aria-label={`${code} 格子分类`}>
                  {cellList.map(([category, count]) => (
                    <span key={category} className="pfs-pill pfs-pill-cell">
                      {category} {count}
                    </span>
                  ))}
                </div>
              )}

              {totalGroups > 0 && (
                <details className="pfs-group-details" open={totalGroups <= 8}>
                  <summary>
                    配对位置与生花空位（正在杂交 {fieldGroups.length} 组 · 等待开花 {fieldPending.length} 组）
                  </summary>
                  <ul className="pfs-group-list">
                    {fieldGroups.map((group, groupIndex) => (
                      <li key={`m-${group.a}-${group.b}-${group.space}-${groupIndex}`}>
                        {groupText(group, field, layout, false)}
                      </li>
                    ))}
                    {fieldPending.map((group, groupIndex) => (
                      <li key={`p-${group.a}-${group.b}-${group.space}-${groupIndex}`} className="pfs-pending-line">
                        {groupText(group, field, layout, true)}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </article>
          );
        })}
      </div>

      <details className="pfs-remaining" open>
        <summary>
          剩余各品种阶段库存（共 {remainingTotal} 株 · {remaining.length} 种）
        </summary>
        {remaining.length === 0 ? (
          <p className="pfs-muted">无剩余库存</p>
        ) : (
          <div className="pfs-rem-list" role="table" aria-label="剩余各品种阶段库存">
            {remaining.map((row) => {
              const isNewRare =
                Boolean(newRareIds?.has(row.id)) &&
                (quality(row.id) === 'gold' || quality(row.id) === 'purple');
              return (
                <div key={row.id} className={`pfs-rem-row${isNewRare ? ' pfs-rem-new-rare' : ''}`} role="row">
                  <span className="pfs-rem-name" role="cell">
                    <strong>{row.id}</strong>
                    <em>{row.species}</em>
                    {isNewRare && <span className="pfs-pill pfs-pill-rare">今日新获稀有</span>}
                  </span>
                  {STAGES.map((stage) => (
                    <span
                      key={stage}
                      role="cell"
                      className={`pfs-rem-cell${row.counts[stage] > 0 ? '' : ' pfs-zero'}`}
                    >
                      {stages[stage]} {row.counts[stage]}
                    </span>
                  ))}
                  <strong className="pfs-rem-total" role="cell">
                    {row.total}
                  </strong>
                </div>
              );
            })}
          </div>
        )}
      </details>
    </section>
  );
}
