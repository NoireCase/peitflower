import { useState } from 'react';
import './tools.css';
import { flowers } from './data';
import type { Report } from './inspection';
import type { BoundaryMode, Field, Garden, Policy, Template } from './model';
import type { Task } from './tasks';
import { fieldCode, policyFor, recipeKey, slot } from './tasks';

const SPECIES: string[] = Array.from(new Set(flowers.map((flower) => flower.species)));

const TEMPLATE_OPTIONS: readonly { value: Template; label: string }[] = [
  { value: 'auto', label: '自动选择（跟随全局阵型）' },
  { value: 'rows', label: '严格隔行种植' },
  { value: 'channels', label: '三行通道种植' },
  { value: 'checker', label: '棋盘式种植' },
  { value: 'dense', label: '密集杂交阵' },
  { value: 'rare', label: '稀有亲本小型繁育阵' },
  { value: 'storage', label: '备用亲本储存阵' },
];

const ROLE_OPTIONS: readonly { value: Policy['role']; label: string }[] = [
  { value: 'breed', label: '专用繁育' },
  { value: 'reserve', label: '备用' },
  { value: 'nursery', label: '育苗' },
];

const METRIC_ITEMS: readonly { key: keyof Report['metrics']; label: string; hint: string }[] = [
  { key: 'tasks', label: '有效任务', hint: '当前布局中已满足条件的有效任务数' },
  { key: 'unlocked', label: '可解锁', hint: '可推进的未解锁图鉴目标数（按目标去重）' },
  { key: 'gold', label: '金花', hint: '当前可执行或推进的金花任务数' },
  { key: 'purple', label: '紫花', hint: '当前可执行或推进的紫花任务数' },
  { key: 'parents', label: '有效亲本', hint: '有效亲本数：已就位且计入当前独立组的成熟亲本株数' },
  { key: 'spaces', label: '当前生花位', hint: '当前独立生花位：当前成熟独立组实际占用的有效生花空位数量' },
  { key: 'isolated', label: '无效亲本', hint: '无效亲本数：未形成当前有效繁育组合、无法配对的成熟花株' },
  { key: 'reserve', label: '备用亲本', hint: '备用亲本数：留作备用、未编入当前有效组合的花株数量' },
  { key: 'immature', label: '未成熟', hint: '未成熟花株数：种子、花苗与花苞，不计入当前成熟组' },
  { key: 'moves', label: '搬动次数', hint: '方案中移动与移除已有花株的总次数' },
  { key: 'remaining', label: '剩余库存', hint: '按背包 + 原布局 - 当前布局逐品种阶段守恒计算的剩余库存总量' },
];

const TASK_FOLD_AT = 12;
const GLOBAL_FIELD = '__global__';

function taskStateLabel(task: Task): string {
  const state = task.state?.trim();
  if (state) return state;
  if ((task.missingParents?.length ?? 0) > 0) {
    return `缺少亲本：${(task.missingParents ?? []).join('、')}`;
  }
  const need = task.self ? 2 : 1;
  if (task.adultA >= need && task.adultB >= need) return '当前可立即执行';
  if (task.pendingA + task.pendingB > 0) return '等待待成熟亲本生效';
  return '亲本数量不足';
}

function pendingCountByTask(report: Report, layout: Garden['layout']): Map<string, number> {
  const map = new Map<string, number>();
  for (const group of report.pending ?? []) {
    const parentA = layout[group.a];
    const parentB = layout[group.b];
    if (!parentA || !parentB) continue;
    const key = recipeKey(parentA.id, parentB.id, group.child);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

type RegionSettingsProps = {
  g: Garden;
  commit: (patch: Partial<Garden>) => void;
};

type DiagnosticsProps = {
  report: Report;
  g: Garden;
  select: (pos: string) => void;
};

function toggleValue(list: string[], value: string, on: boolean): string[] {
  if (on) return list.includes(value) ? list : [...list, value];
  return list.filter((item) => item !== value);
}

function capacity(field: Field, policy: Policy): { slots: number; groups: number } {
  let slots = 0;
  for (let y = field.y; y < field.y + field.h; y += 1) {
    for (let x = field.x; x < field.x + field.w; x += 1) {
      if (slot(field, policy, x, y)) slots += 1;
    }
  }
  const gap = policy.gap === 1 ? 1 : 0;
  const area = Math.max(0, field.w - gap) * Math.max(0, field.h);
  const groups = Math.max(0, Math.min(Math.floor(slots / 2), Math.floor(area / 3)));
  return { slots, groups };
}

function roleLabel(role: Policy['role']): string {
  return ROLE_OPTIONS.find((option) => option.value === role)?.label ?? role;
}

function fieldLabel(g: Garden, id: string): string {
  if (id === '') return '全局';
  const field = g.fields.find((item) => item.id === id);
  if (!field) return id;
  const code = fieldCode(g, field);
  return code === field.name ? code : `${code} ${field.name}`;
}

function fieldKey(id: string): string {
  return id === '' ? GLOBAL_FIELD : id;
}

function fieldKeyLabel(g: Garden, key: string): string {
  return key === GLOBAL_FIELD ? '全局' : fieldLabel(g, key);
}

function issueKind(kind: string): string {
  return kind === '' ? '其他' : kind;
}

function taskFieldCodes(g: Garden, ids: string[]): string {
  if (ids.length === 0) return '未分配';
  return ids
    .map((id) => {
      const field = g.fields.find((item) => item.id === id);
      return field ? fieldCode(g, field) : id;
    })
    .join('、');
}

export function RegionSettings({ g, commit }: RegionSettingsProps) {
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState<{ id: string; value: string } | null>(null);
  const fields = g.fields;
  const selected = fields.find((field) => field.id === selectedId) ?? fields[0];

  if (!selected) {
    return (
      <section className="pft-panel pft-region" aria-label="区域与模板设置">
        <details className="pft-fold pft-region-fold">
          <summary className="pft-summary">
            <span className="pft-title">区域与模板设置</span>
            <span className="pft-count">0 块田</span>
          </summary>
          <p className="pft-empty">尚未添加花田。</p>
        </details>
      </section>
    );
  }

  const policy = policyFor(g, selected);
  const cap = capacity(selected, policy);
  const activeRole = roleLabel(policy.role);
  const showGroups = policy.role === 'breed' && policy.template !== 'storage';
  const nameValue = draft !== null && draft.id === selected.id ? draft.value : selected.name;
  const invalidName = draft !== null && draft.id === selected.id && draft.value.trim() === '';

  const patchPolicy = (patch: Partial<Policy>): void => {
    commit({
      fields: g.fields.map((field) => {
        if (field.id !== selected.id) return field;
        const base = policyFor(g, field);
        return {
          ...field,
          policy: {
            ...base,
            ...patch,
            role: base.purposeLocked ? base.role : (patch.role ?? base.role),
          },
        };
      }),
    });
  };

  const patchBoundary = (boundary: BoundaryMode): void => {
    commit({
      fields: g.fields.map((field) => (field.id === selected.id ? { ...field, boundary } : field)),
    });
  };

  const rename = (name: string): void => {
    commit({
      fields: g.fields.map((field) => (field.id === selected.id ? { ...field, name } : field)),
    });
  };

  const commitName = (value: string): void => {
    const name = value.trim();
    setDraft(null);
    if (name !== '' && name !== selected.name) rename(name);
  };

  return (
    <section className="pft-panel pft-region" aria-label="区域与模板设置">
      <details className="pft-fold pft-region-fold">
        <summary className="pft-summary">
          <span className="pft-title">区域与模板设置</span>
          <span className="pft-count">{fields.length} 块田</span>
        </summary>
        <div className="pft-region-body">
          <div className="pft-field-tabs" role="group" aria-label="选择花田">
            {fields.map((field) => {
              const code = fieldCode(g, field);
              const on = field.id === selected.id;
              return (
                <button
                  key={field.id}
                  type="button"
                  className={`pft-field-tab${on ? ' pft-on' : ''}`}
                  aria-pressed={on}
                  onClick={() => setSelectedId(field.id)}
                  title={field.name}
                >
                  <span className="pft-code">{code}</span>
                  {code !== field.name && <span className="pft-tab-name">{field.name}</span>}
                </button>
              );
            })}
          </div>

          <div className="pft-field">
            <label className="pft-row">
              <span className="pft-label">名称</span>
              <input
                className="pft-input"
                type="text"
                value={nameValue}
                aria-invalid={invalidName}
                onChange={(event) => setDraft({ id: selected.id, value: event.target.value })}
                onBlur={(event) => commitName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    event.currentTarget.blur();
                  } else if (event.key === 'Escape') {
                    setDraft(null);
                  }
                }}
                placeholder="田名称"
              />
            </label>
            {invalidName && <p className="pft-hint pft-warn">名称不能为空，离开输入框后会保留原名称。</p>}

            <p className="pft-meta">
              {`尺寸 ${selected.w}×${selected.h} · 理论可种亲本上限 ${cap.slots} 株`}
              {showGroups ? ` · 独占组上限 ${cap.groups} 组` : ''}
            </p>

            <fieldset className="pft-set">
              <legend className="pft-label">用途</legend>
              <div className="pft-chips" role="radiogroup" aria-label="用途">
                {ROLE_OPTIONS.map((option) => (
                  <label
                    key={option.value}
                    className={`pft-chip${policy.role === option.value ? ' pft-on' : ''}${policy.purposeLocked ? ' pft-disabled' : ''}`}
                  >
                    <input
                      type="radio"
                      name={`pft-role-${selected.id}`}
                      value={option.value}
                      checked={policy.role === option.value}
                      disabled={policy.purposeLocked}
                      onChange={() => {
                        if (!policy.purposeLocked) patchPolicy({ role: option.value });
                      }}
                    />
                    <span>{option.label}</span>
                  </label>
                ))}
              </div>
              <label className="pft-check">
                <input
                  type="checkbox"
                  checked={policy.purposeLocked}
                  onChange={(event) => patchPolicy({ purposeLocked: event.target.checked })}
                />
                <span>锁定用途</span>
              </label>
              <p className="pft-hint">
                {policy.purposeLocked
                  ? `用途已锁定为「${activeRole}」，解锁后才能更改；其他设置仍可调整。`
                  : '锁定后用途保持不变，只能调整其他设置。'}
              </p>
            </fieldset>

            <label className="pft-check">
              <input
                type="checkbox"
                checked={policy.mix}
                onChange={(event) => patchPolicy({ mix: event.target.checked })}
              />
              <span>允许混合</span>
            </label>

            <label className="pft-row">
              <span className="pft-label">模板</span>
              <select
                className="pft-select"
                value={policy.template}
                onChange={(event) => {
                  const template = TEMPLATE_OPTIONS.find((option) => option.value === event.target.value)?.value;
                  if (template) patchPolicy({ template });
                }}
              >
                {TEMPLATE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            {policy.template === 'rows' && (
              <p className="pft-hint pft-warn">
                严格隔行种植：只使用第 1、3、5… 行（从田顶起算），所有偶数行保留，不改作生花空位填充。
              </p>
            )}

            <fieldset className="pft-set">
              <legend className="pft-label">花田外缘边界</legend>
              <div className="pft-chips" role="radiogroup" aria-label="花田外缘边界">
                <label className={`pft-chip${(selected.boundary ?? 'closed') === 'closed' ? ' pft-on' : ''}`}>
                  <input
                    type="radio"
                    name={`pft-boundary-${selected.id}`}
                    value="closed"
                    checked={(selected.boundary ?? 'closed') === 'closed'}
                    onChange={() => patchBoundary('closed')}
                  />
                  <span>封闭边界</span>
                </label>
                <label className={`pft-chip${selected.boundary === 'open_grass' ? ' pft-on' : ''}`}>
                  <input
                    type="radio"
                    name={`pft-boundary-${selected.id}`}
                    value="open_grass"
                    checked={selected.boundary === 'open_grass'}
                    onChange={() => patchBoundary('open_grass')}
                  />
                  <span>开放草地</span>
                </label>
              </div>
              <p className="pft-hint">
                开放草地允许花田外缘向紧邻草地出苗，适合周围空旷的 3×3、4×4 等小田；被道路或围墙挡住时请选封闭边界。
              </p>
            </fieldset>

            <div className="pft-row">
              <span className="pft-label">任务上限</span>
              <div className="pft-chips">
                <label className="pft-check">
                  <input
                    type="checkbox"
                    checked={policy.maxTasks === null}
                    onChange={(event) => patchPolicy({ maxTasks: event.target.checked ? null : (policy.maxTasks ?? 1) })}
                  />
                  <span>不限</span>
                </label>
                <input
                  className="pft-input pft-num"
                  type="number"
                  min={0}
                  step={1}
                  aria-label="任务上限"
                  disabled={policy.maxTasks === null}
                  value={policy.maxTasks ?? ''}
                  onChange={(event) => {
                    const value = event.target.value;
                    const parsed = Number(value);
                    if (value !== '' && Number.isFinite(parsed) && parsed >= 0) {
                      patchPolicy({ maxTasks: Math.floor(parsed) });
                    }
                  }}
                />
              </div>
            </div>

            <label className="pft-check">
              <input
                type="checkbox"
                checked={policy.gap === 1}
                onChange={(event) => patchPolicy({ gap: event.target.checked ? 1 : 0 })}
              />
              <span>末列纵向隔离</span>
            </label>
            <p className="pft-hint">开启后保留末列不种，作为纵向隔离带。</p>

            <div className="pft-multi">
              <div className="pft-label-row">
                <span className="pft-label">推荐品类</span>
                {policy.preferred.length > 0 && (
                  <span className="pft-mini-actions">
                    <button type="button" className="pft-mini" onClick={() => patchPolicy({ preferred: [] })}>
                      清空
                    </button>
                  </span>
                )}
              </div>
              <div className="pft-species" role="group" aria-label="推荐品类">
                {SPECIES.map((species) => (
                  <label
                    key={species}
                    className={`pft-chip pft-species-chip${policy.preferred.includes(species) ? ' pft-on' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={policy.preferred.includes(species)}
                      onChange={(event) =>
                        patchPolicy({ preferred: toggleValue(policy.preferred, species, event.target.checked) })
                      }
                    />
                    <span>{species}</span>
                  </label>
                ))}
              </div>
              <p className="pft-hint">可多选，留空表示无特别推荐。</p>
            </div>

            <div className="pft-multi">
              <div className="pft-label-row">
                <span className="pft-label">允许品类</span>
                <span className="pft-mini-actions">
                  <button
                    type="button"
                    className="pft-mini"
                    disabled={SPECIES.every((species) => policy.allowed.includes(species))}
                    onClick={() => patchPolicy({ allowed: [...SPECIES] })}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="pft-mini"
                    disabled={policy.allowed.length === 0}
                    onClick={() => patchPolicy({ allowed: [] })}
                  >
                    清空
                  </button>
                </span>
              </div>
              <div className="pft-species" role="group" aria-label="允许品类">
                {SPECIES.map((species) => (
                  <label
                    key={species}
                    className={`pft-chip pft-species-chip${policy.allowed.includes(species) ? ' pft-on' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={policy.allowed.includes(species)}
                      onChange={(event) =>
                        patchPolicy({ allowed: toggleValue(policy.allowed, species, event.target.checked) })
                      }
                    />
                    <span>{species}</span>
                  </label>
                ))}
              </div>
              <p className="pft-hint">可多选，留空表示不限制品类。</p>
            </div>
          </div>
        </div>
      </details>
    </section>
  );
}

export function Metrics({ report }: { report: Report }) {
  const pendingCount = report.pending?.length ?? 0;
  return (
    <section className="pft-metrics" aria-label="规划指标">
      {METRIC_ITEMS.map(({ key, label, hint }) => (
        <div className="pft-metric" key={key} title={hint}>
          <span className="pft-metric-value">{report.metrics[key]}</span>
          <span className="pft-metric-label">{label}</span>
        </div>
      ))}
      <div className="pft-metric" title="待成熟组：由待成熟亲本（如花苞）与其生花位组成的独立组，不计入当前成熟组">
        <span className="pft-metric-value">{pendingCount}</span>
        <span className="pft-metric-label">待成熟组</span>
      </div>
    </section>
  );
}

export function Diagnostics({ report, g, select }: DiagnosticsProps) {
  const [kind, setKind] = useState('all');
  const [field, setField] = useState('all');
  const issues = report.issues;
  const tasks = report.tasks;
  const kinds = Array.from(new Set(issues.map((issue) => issueKind(issue.kind))));
  const fieldKeys = Array.from(
    new Set([...g.fields.map((item) => fieldKey(item.id)), ...issues.map((issue) => fieldKey(issue.field))]),
  );
  const activeKind = kind === 'all' || kinds.includes(kind) ? kind : 'all';
  const activeField = field === 'all' || fieldKeys.includes(field) ? field : 'all';
  const visibleIssues = issues.filter(
    (issue) =>
      (activeKind === 'all' || issueKind(issue.kind) === activeKind) &&
      (activeField === 'all' || fieldKey(issue.field) === activeField),
  );
  const filtering = activeKind !== 'all' || activeField !== 'all';
  const pendingByTask = pendingCountByTask(report, g.layout);
  const pendingGroups = report.pending ?? [];
  const stateCounts = new Map<string, number>();
  for (const task of tasks) {
    const state = taskStateLabel(task);
    stateCounts.set(state, (stateCounts.get(state) ?? 0) + 1);
  }
  const goldPathCount = tasks.filter((task) => task.goldPath).length;
  const missingParentTasks = tasks.filter((task) => (task.missingParents?.length ?? 0) > 0).length;

  const taskList = (
    <ol className="pft-task-list">
      {tasks.map((task) => {
        const state = taskStateLabel(task);
        const pendingCount = pendingByTask.get(task.id) ?? 0;
        return (
          <li key={task.id} className="pft-task">
            <div className="pft-task-head">
              <span className="pft-id-label">ID</span>
              <code className="pft-task-id">{task.id}</code>
              <span className={`pft-tag ${task.unlocked ? 'pft-tag-ok' : 'pft-tag-lock'}`}>
                {task.unlocked ? '已解锁' : '未解锁'}
              </span>
              <span className="pft-tag pft-tag-state">{state}</span>
              {task.goldPath && <span className="pft-tag pft-tag-gold">金花前置</span>}
            </div>
            <dl className="pft-kv">
              <div><dt>目标</dt><dd>{task.child}</dd></div>
              <div><dt>亲本</dt><dd>{task.a} × {task.b}{task.self ? '（自交）' : ''}</dd></div>
              <div><dt>状态</dt><dd>{state}</dd></div>
              <div><dt>金花前置</dt><dd>{task.goldPath ? '是（通往未解锁金花）' : '否'}</dd></div>
              <div>
                <dt>缺失亲本</dt>
                <dd>{(task.missingParents?.length ?? 0) > 0 ? (task.missingParents ?? []).join('、') : '无'}</dd>
              </div>
              <div>
                <dt>阶段数量</dt>
                <dd>亲本A：成株 {task.adultA}、待熟 {task.pendingA}；亲本B：成株 {task.adultB}、待熟 {task.pendingB}</dd>
              </div>
              <div><dt>建议投入</dt><dd>{task.invest} 株</dd></div>
              <div><dt>推荐组数</dt><dd>{task.spaces} 组</dd></div>
              <div><dt>配方</dt><dd>{task.recipeId}</dd></div>
              <div><dt>未解锁</dt><dd>{task.unlocked ? '否' : '是'}</dd></div>
              <div><dt>优先级</dt><dd>{task.priority}</dd></div>
              <div><dt>所属田</dt><dd>{taskFieldCodes(g, task.fields)}</dd></div>
              <div><dt>当前 / 待熟组数</dt><dd>{task.current} 组 / {pendingCount} 组</dd></div>
            </dl>
          </li>
        );
      })}
    </ol>
  );

  return (
    <section className="pft-panel pft-diagnostics" aria-label="诊断">
      <div className="pft-block">
        <div className="pft-subhead">
          <h3 className="pft-subtitle">布局问题</h3>
          <span className="pft-count">{issues.length} 项</span>
        </div>
        {issues.length === 0 ? (
          <p className="pft-empty">未发现布局问题。</p>
        ) : (
          <>
            <div className="pft-filters">
              <label className="pft-filter">
                <span className="pft-filter-label">类型</span>
                <select className="pft-select" value={activeKind} onChange={(event) => setKind(event.target.value)}>
                  <option value="all">全部类型</option>
                  {kinds.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>
              <label className="pft-filter">
                <span className="pft-filter-label">田</span>
                <select className="pft-select" value={activeField} onChange={(event) => setField(event.target.value)}>
                  <option value="all">全部田</option>
                  {fieldKeys.map((key) => (
                    <option key={key} value={key}>
                      {fieldKeyLabel(g, key)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {visibleIssues.length === 0 ? (
              <p className="pft-empty">
                当前筛选下没有问题。
                {filtering && (
                  <button
                    type="button"
                    className="pft-mini"
                    onClick={() => {
                      setKind('all');
                      setField('all');
                    }}
                  >
                    重置筛选
                  </button>
                )}
              </p>
            ) : (
              <ul className="pft-issue-list">
                {visibleIssues.map((issue, index) => (
                  <li className="pft-issue" key={`${issue.kind}-${issue.field}-${issue.pos}-${index}`}>
                    <div className="pft-issue-head">
                      <span className="pft-tag pft-kind">{issueKind(issue.kind)}</span>
                      <span className="pft-issue-field">{fieldLabel(g, issue.field)}</span>
                      {issue.pos !== '' ? (
                        <button
                          type="button"
                          className="pft-pos"
                          onClick={() => select(issue.pos)}
                          title="选中该坐标"
                        >
                          {issue.pos}
                        </button>
                      ) : (
                        <span className="pft-muted">无坐标</span>
                      )}
                    </div>
                    <p className="pft-issue-msg">{issue.message}</p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <div className="pft-block pft-task-block">
        <div className="pft-subhead">
          <h3 className="pft-subtitle">任务列表</h3>
          <span className="pft-count">{tasks.length} 项</span>
        </div>
        {tasks.length > 0 && (
          <div className="pft-state-summary">
            {Array.from(stateCounts.entries()).map(([state, count]) => (
              <span key={state} className="pft-tag pft-tag-state">
                {state} {count}
              </span>
            ))}
            <span className="pft-tag pft-tag-gold">金花前置 {goldPathCount}</span>
            <span className="pft-tag pft-tag-miss">缺亲本 {missingParentTasks}</span>
            <span className="pft-tag pft-tag-state">待成熟组 {pendingGroups.length}</span>
          </div>
        )}
        {tasks.length === 0 ? (
          <p className="pft-empty">暂无可用任务。</p>
        ) : tasks.length > TASK_FOLD_AT ? (
          <details className="pft-fold pft-subfold">
            <summary>展开全部 {tasks.length} 项任务</summary>
            {taskList}
          </details>
        ) : (
          taskList
        )}
        <div className="pft-notes">
          <p className="pft-notes-title">条件说明</p>
          <ul>
            <li>
              种子、花苗永不计入亲本；花苞默认可提前进入目标位并自动计入待成熟组，开启资格开关后才视作当前具备繁育资格、计入当前组。社区规则非官方，精确概率、共享亲本与生花位机制未知，保守按每组独占 2 株亲本与 1 个空位估算。
            </li>
            <li>
              无已知配方的目标（如基础花）不生成繁育任务，状态为当前无已知配方；基础花仍可作为其他配方亲本参与有效任务。
            </li>
            <li>
              仅「指定花卉繁育」「自定义多目标」模式限定所选后代，其余模式全部可用配方参与；优先级数值越大越优先。默认全局阵型为自动最优，单田选择严格隔行时保留偶数行。
            </li>
            <li>
              建议投入为推荐亲本总株数，推荐组数为推荐组数（含已有）；当前组与待成熟组分别按真实布局筛选、保守互斥。
            </li>
            <li>
              蓝 / 紫 / 金每日上限为独立估算参数，不作为硬限制，也不用于扩大保守独立组数；未确认上限仅作估算参考。
            </li>
            <li>未解锁仅表示图鉴目标状态，是否可推进仍受亲本阶段、空位、隔离与田块限制约束。</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
