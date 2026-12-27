import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Award,
  BookOpen,
  Check,
  ChevronDown,
  LayoutGrid,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Target,
  X,
} from 'lucide-react';
import { Bloom, type Props } from './ui';
import type { Formation, Garden, Group, Mode, Phase, Plan, Plant, Recipe, Rules, Stage, Step, Tile } from './model';
import { flowers, isTerminalFlower, modes, quality, stages, today } from './data';
import { inspectGarden } from './inspection';
import { buildTasks, fieldCode, goalGroupsOf, speciesOf } from './tasks';
import { summarizeAdjustments } from './adjustments';
import { changed, confirmPlan, dailyRemainingBudget, isDailyGainEntry } from './store';
import { FieldEditor } from './FieldEditor';
import { FieldInspector, analyzeFieldHeatmap, shortFlowerName } from './FieldInspector';
import { Diagnostics, RegionSettings } from './PlanningTools';
import { FormationPicker, formationCardOf } from './FormationPicker';
import { HarvestBar } from './HarvestBar';
import { summarizeProduction } from './production';
import './planner.css';

type View = 'actual' | 'plan' | 'diff';

const STAGES: Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const MODES: Mode[] = ['balanced', 'gold', 'purple', 'target', 'rare', 'least', 'multi'];
const VIEWS: [View, string][] = [
  ['actual', '当前农田'],
  ['plan', '推荐摆法'],
  ['diff', '变动位置'],
];
const TILE_LABEL: Record<Tile, string> = { road: '道路', block: '障碍', off: '禁用', reserve: '预留' };
const FLOWER_MAP = new Map(flowers.map((f) => [f.id, f] as const));
const RARE_NEW_MARK = '｜今日稀有新增';
const FLOWER_IDS_BY_LENGTH = flowers.map((f) => f.id).sort((a, b) => b.length - a.length);

export type PlannerProps = Props & {
  autoOpenHarvest?: boolean;
};

function flowerIdsInText(text: string): string[] {
  let rest = text;
  const ids: string[] = [];
  for (const id of FLOWER_IDS_BY_LENGTH) {
    if (!rest.includes(id)) continue;
    ids.push(id);
    rest = rest.split(id).join('\u0000');
  }
  return ids;
}

function preRecordAlbum(
  history: ReadonlyArray<{ date: string; garden: Garden }>,
  todayText: string,
): Set<string> | null {
  let best: { date: string; garden: Garden } | null = null;
  for (const snapshot of history) {
    const day = snapshot.date.slice(0, 10);
    if (day >= todayText) continue;
    if (!best || day >= best.date.slice(0, 10)) best = snapshot;
  }
  return best ? new Set(best.garden.album) : null;
}

function samePlant(a?: Plant, b?: Plant): boolean {
  if (a === b) return true;
  return !!a && !!b && a.id === b.id && a.stage === b.stage;
}

function newlyPlacedKeys(oldLayout: Garden['layout'], nextLayout: Garden['layout']): Set<string> {
  const keys = new Set<string>([...Object.keys(oldLayout), ...Object.keys(nextLayout)]);
  const removals: Array<{ key: string; plant: Plant }> = [];
  const additions: Array<{ key: string; plant: Plant }> = [];
  for (const key of keys) {
    const before = oldLayout[key];
    const after = nextLayout[key];
    if (samePlant(before, after)) continue;
    if (before) removals.push({ key, plant: before });
    if (after) additions.push({ key, plant: after });
  }
  const usedAdditions = new Set<number>();
  for (const removal of removals) {
    const index = additions.findIndex(
      (addition, i) =>
        !usedAdditions.has(i) && addition.key !== removal.key && samePlant(addition.plant, removal.plant),
    );
    if (index >= 0) usedAdditions.add(index);
  }
  const result = new Set<string>();
  additions.forEach((addition, index) => {
    if (!usedAdditions.has(index)) result.add(addition.key);
  });
  return result;
}

function parseKey(key?: string): [number, number] | null {
  if (!key) return null;
  const m = /^(-?\d+),(-?\d+)$/.exec(key.trim());
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

function fieldAtCoord(fields: Garden['fields'], key?: string): Garden['fields'][number] | undefined {
  const p = parseKey(key);
  if (!p) return undefined;
  return fields.find((f) => p[0] >= f.x && p[0] < f.x + f.w && p[1] >= f.y && p[1] < f.y + f.h);
}

function localCoordLabel(g: Garden, key?: string): string {
  const p = parseKey(key);
  if (!p) return '—';
  const field = fieldAtCoord(g.fields, key);
  if (!field) return `(${p[0]}, ${p[1]})`;
  return `${fieldCode(g, field)} ${p[1] - field.y + 1}行${p[0] - field.x + 1}列`;
}

function localStepText(g: Garden, step: Step): string {
  const label = `${step.plant.id}（${stages[step.plant.stage]}）`;
  if (step.kind === 'add') return `种下 ${label} → ${localCoordLabel(g, step.to)}`;
  if (step.kind === 'remove') return `收回 ${label}（${localCoordLabel(g, step.from)}）`;
  return `移花 ${label}：${localCoordLabel(g, step.from)} → ${localCoordLabel(g, step.to)}`;
}

function groupRole(group: Group, pos: string): string {
  if (group.space === pos) return '生花空位';
  if (group.a === pos) return '亲本';
  if (group.b === pos) return '亲本';
  return '';
}

function findRecipe(recipes: Garden['recipes'], a: string, b: string, child: string): Recipe | undefined {
  return recipes.find((r) => r.child === child && ((r.a === a && r.b === b) || (r.a === b && r.b === a)));
}

function parseBudget(text: string, fallback: number | null): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

type FieldBlockCard = {
  fieldId: string;
  name: string;
  code: string;
  focusKey: string;
  species: string[];
  targetChildren: string[];
  totalPlants: number;
  items: Array<{ id: string; stage: Stage; count: number }>;
};

export function Planner(props: PlannerProps) {
  const { s, update, go, notify, generate, busy, autoOpenHarvest = false } = props;
  const g = s.garden;
  const plans = s.plans;
  const selectedIndex = plans.length ? Math.min(Math.max(s.selected, 0), plans.length - 1) : -1;
  const plan = selectedIndex >= 0 ? plans[selectedIndex] : undefined;
  const hasPlan = Boolean(plan);

  const [pos, setPos] = useState('');
  const [view, setView] = useState<View>(() => {
    if (!hasPlan) return 'actual';
    return plan?.phase === 'daily' ? 'diff' : 'plan';
  });
  const [sideTab, setSideTab] = useState<'adjust' | 'overview'>(() =>
    plan && plan.steps.length > 0 ? 'adjust' : 'overview',
  );
  const [diag, setDiag] = useState(false);
  const [only, setOnly] = useState(false);
  const [showBorders, setShowBorders] = useState(false);
  const [budgetText, setBudgetText] = useState(() => (g.budget === null ? '' : String(g.budget)));
  const [drawer, setDrawer] = useState<'settings' | 'region' | null>(null);
  const [formationOpen, setFormationOpen] = useState(false);
  const [doneFields, setDoneFields] = useState<Set<string>>(() => new Set());
  const [isoOpen, setIsoOpen] = useState(false);
  const [prodOpen, setProdOpen] = useState(false);
  const [focusedFieldId, setFocusedFieldId] = useState<string | null>(() => {
    if (g.fields.length === 1 && g.fields[0] && g.fields[0].w <= 24 && g.fields[0].h <= 24) {
      return g.fields[0].id;
    }
    return null;
  });

  const prevHasPlan = useRef(hasPlan);
  const prevPlans = useRef(plans);
  const lastBudgetRef = useRef(g.budget ?? 5);

  const actualReport = useMemo(() => inspectGarden(g), [g]);
  const planReports = useMemo(() => plans.map((p) => inspectGarden(g, p)), [g, plans]);
  const albumSet = useMemo(() => new Set(g.album), [g.album]);
  const prodSummary = useMemo(
    () => summarizeProduction(g, plan ? plan.layout : g.layout),
    [g, plan],
  );

  const todayNewRareIds = useMemo(() => {
    const todayText = today();
    const preAlbum = preRecordAlbum(s.history, todayText);
    const candidates = new Set<string>();
    for (const entry of s.log) {
      if (entry.date !== todayText || !isDailyGainEntry(entry)) continue;
      for (const id of flowerIdsInText(entry.text)) candidates.add(id);
    }
    const result = new Set<string>();
    for (const id of candidates) {
      const q = quality(id);
      if (q !== 'gold' && q !== 'purple') continue;
      if (preAlbum && preAlbum.has(id)) continue;
      result.add(id);
    }
    return result;
  }, [s.log, s.history]);

  useEffect(() => {
    const plansChanged = plans !== prevPlans.current;
    const arrived = hasPlan && !prevHasPlan.current;
    prevPlans.current = plans;
    prevHasPlan.current = hasPlan;
    if (!hasPlan) {
      if (only) setOnly(false);
      setDoneFields(new Set());
      setSideTab('overview');
      return;
    }
    if (arrived || plansChanged) {
      setDiag(false);
      setDoneFields(new Set());
      const cur = plans[Math.min(Math.max(s.selected, 0), plans.length - 1)];
      setView(cur?.phase === 'daily' ? 'diff' : 'plan');
      setSideTab(cur && cur.steps.length > 0 ? 'adjust' : 'overview');
    }
  }, [plans, hasPlan, only, s.selected]);

  useEffect(() => {
    setBudgetText(g.budget === null ? '' : String(g.budget));
    if (g.budget !== null) lastBudgetRef.current = g.budget;
  }, [g.budget]);

  useEffect(() => {
    setDrawer(null);
  }, [g.fields.length]);

  const activeView: View = hasPlan ? view : 'actual';
  const showPlan = activeView !== 'actual' && Boolean(plan);
  const viewReport = showPlan && selectedIndex >= 0 ? planReports[selectedIndex] ?? actualReport : actualReport;
  const viewPending = viewReport.pending ?? [];
  const plantEligible = g.rules.eligible.includes('plant');
  const budEligible = Boolean(g.rules.budEligible);
  const targetFlower = FLOWER_MAP.get(g.target);
  const chosenTargets = Array.from(new Set((g.targets ?? []).filter((id) => FLOWER_MAP.has(id))));

  const currentByChild = useMemo(() => {
    const counts = new Map<string, number>();
    for (const grp of actualReport.groups) counts.set(grp.child, (counts.get(grp.child) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'));
  }, [actualReport.groups]);

  const pendingByChild = useMemo(() => {
    const counts = new Map<string, number>();
    for (const grp of actualReport.pending) counts.set(grp.child, (counts.get(grp.child) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'));
  }, [actualReport.pending]);

  const steps = plan?.steps ?? [];
  const detailLayout = showPlan && plan ? plan.layout : g.layout;

  const posGroups = pos
    ? viewReport.groups
        .map((group, index) => ({ group, index }))
        .filter(({ group }) => group.a === pos || group.b === pos || group.space === pos)
    : [];
  const posPendingGroups = pos
    ? viewPending
        .map((group, index) => ({ group, index }))
        .filter(({ group }) => group.a === pos || group.b === pos || group.space === pos)
    : [];
  const posGroupEntries = [
    ...posGroups.map((entry) => ({ ...entry, pending: false })),
    ...posPendingGroups.map((entry) => ({ ...entry, pending: true })),
  ];
  const selectedPlant = pos ? detailLayout[pos] : undefined;
  const isolatedSet = useMemo(() => new Set(plan?.isolatedCoords ?? []), [plan?.isolatedCoords]);
  const selectedIsIsolated = Boolean(showPlan && pos && isolatedSet.has(pos));
  const selectedRelatedTasks = selectedPlant
    ? viewReport.tasks
        .filter((task) => task.a === selectedPlant.id || task.b === selectedPlant.id)
        .sort((a, b) => (b.current + (b.goldPath ? 1 : 0)) - (a.current + (a.goldPath ? 1 : 0)) || b.priority - a.priority)
    : [];
  const selectedRelatedChildren = Array.from(new Set(selectedRelatedTasks.map((task) => task.child)));

  let selectedFlowerStatus = '';
  if (selectedPlant) {
    if (selectedIsIsolated) {
      selectedFlowerStatus = '落单花，已放在不占出苗位的角落';
    } else if (selectedPlant.stage === 'seed' || selectedPlant.stage === 'seedling') {
      selectedFlowerStatus = `${stages[selectedPlant.stage]}，育苗中`;
    } else if (selectedPlant.stage === 'bud') {
      selectedFlowerStatus =
        posPendingGroups.length > 0 ? '花苞，等待开花后开始杂交' : '花苞，开花后可参与杂交';
    } else if (posGroups.length > 0) {
      selectedFlowerStatus = `正在参与 ${posGroups.length} 组杂交`;
    } else if (selectedRelatedChildren.length > 0) {
      selectedFlowerStatus = `可培育 ${selectedRelatedChildren.slice(0, 3).join('、')}`;
    } else if (isTerminalFlower(selectedPlant.id)) {
      selectedFlowerStatus = '已达杂交终点的毕业珍品';
    } else {
      selectedFlowerStatus = '当前空闲备用';
    }
  }

  const rareBoardKeys = new Set<string>();
  if (todayNewRareIds.size > 0) {
    if (activeView === 'actual') {
      for (const [key, plant] of Object.entries(g.layout)) {
        if (todayNewRareIds.has(plant.id)) rareBoardKeys.add(key);
      }
    } else if (plan) {
      for (const key of newlyPlacedKeys(g.layout, plan.layout)) {
        const plant = plan.layout[key];
        if (plant && todayNewRareIds.has(plant.id)) rareBoardKeys.add(key);
      }
    }
  }
  const boardCategories: Record<string, string> = { ...viewReport.cells };
  if (showPlan && plan?.isolatedCoords?.length) {
    for (const key of plan.isolatedCoords) boardCategories[key] = '孤立落单';
  }
  for (const key of rareBoardKeys) {
    boardCategories[key] = `${boardCategories[key] ?? '目标'}${RARE_NEW_MARK}`;
  }

  const activeFormation: Formation = g.formation ?? 'optimal';
  const activeFormationCard = formationCardOf(activeFormation);
  const planFormationCard = plan?.formation ? formationCardOf(plan.formation) : undefined;

  // 毕业珍品（终点紫/金花）：方案存在时取 excluded.terminal；否则汇总背包中现有终点花
  const terminalShelf = useMemo(() => {
    if (plan) {
      return (plan.excluded ?? []).filter((item) => item.reason === 'terminal');
    }
    const list: Array<{ id: string; stage: Stage; qty: number; reason: 'terminal' }> = [];
    for (const f of flowers) {
      if (!isTerminalFlower(f.id)) continue;
      const row = g.stock[f.id];
      if (!row) continue;
      for (const st of STAGES) {
        if (row[st] > 0) list.push({ id: f.id, stage: st, qty: row[st], reason: 'terminal' });
      }
    }
    return list;
  }, [plan, g.stock]);
  const terminalTotal = terminalShelf.reduce((sum, item) => sum + item.qty, 0);

  const stockExcluded = (plan?.excluded ?? []).filter((item) => item.reason !== 'terminal');
  const isolatedEntries = useMemo(() => {
    if (!plan?.isolatedCoords?.length) return [];
    return plan.isolatedCoords
      .map((key) => ({ key, plant: plan.layout[key] }))
      .filter((item): item is { key: string; plant: Plant } => Boolean(item.plant));
  }, [plan]);

  const cellSteps = showPlan && plan && pos ? plan.steps.filter((st) => st.from === pos || st.to === pos) : [];
  const adjustments = useMemo(() => summarizeAdjustments(g, plan), [g, plan]);

  // 全园重排：按农田分块施工卡（彻底替代 587 步单格流水账）
  const fieldBlocks = useMemo<FieldBlockCard[]>(() => {
    if (!plan) return [];
    const blocks: FieldBlockCard[] = [];
    for (const f of g.fields) {
      const speciesSet = new Set<string>();
      const counts = new Map<string, { id: string; stage: Stage; count: number }>();
      let firstKey = '';
      let totalPlants = 0;
      for (let r = 0; r < f.h; r += 1) {
        for (let c = 0; c < f.w; c += 1) {
          const k = `${f.x + c},${f.y + r}`;
          const pl = plan.layout[k];
          if (!pl) continue;
          if (!firstKey) firstKey = k;
          totalPlants += 1;
          const sp = speciesOf(pl.id);
          if (sp) speciesSet.add(sp);
          const ck = `${pl.id}\u0000${pl.stage}`;
          const prev = counts.get(ck);
          if (prev) prev.count += 1;
          else counts.set(ck, { id: pl.id, stage: pl.stage, count: 1 });
        }
      }
      if (totalPlants === 0) continue;
      const items = [...counts.values()].sort(
        (a, b) => b.count - a.count || a.id.localeCompare(b.id, 'zh-Hans-CN'),
      );
      const hm = analyzeFieldHeatmap(g, f, plan.layout);
      const targetChildren = Array.from(new Set(hm.recipes.map((r) => r.child)));
      blocks.push({
        fieldId: f.id,
        name: f.name,
        code: fieldCode(g, f),
        focusKey: firstKey || `${f.x},${f.y}`,
        species: [...speciesSet],
        targetChildren,
        totalPlants,
        items,
      });
    }
    return blocks;
  }, [plan, g]);

  // 底部区域：万象花谱总进度 & 重点培育目标
  const albumStats = useMemo(() => {
    let total = 0;
    let unlocked = 0;
    let goldAll = 0;
    let goldOn = 0;
    let purpleAll = 0;
    let purpleOn = 0;
    let blueAll = 0;
    let blueOn = 0;
    for (const f of flowers) {
      total += 1;
      const on = albumSet.has(f.id);
      if (on) unlocked += 1;
      const q = quality(f.id);
      if (q === 'gold') {
        goldAll += 1;
        if (on) goldOn += 1;
      } else if (q === 'purple') {
        purpleAll += 1;
        if (on) purpleOn += 1;
      } else if (q === 'blue') {
        blueAll += 1;
        if (on) blueOn += 1;
      }
    }
    return {
      total,
      unlocked,
      pct: total > 0 ? Math.round((unlocked / total) * 100) : 0,
      goldAll,
      goldOn,
      purpleAll,
      purpleOn,
      blueAll,
      blueOn,
    };
  }, [albumSet]);

  const topTasks = useMemo(() => {
    const list = buildTasks(g, actualReport.groups);
    return list
      .filter((t) => !t.unlocked || t.spaces > 0 || t.current > 0 || (t.missingParents?.length ?? 0) > 0)
      .sort((a, b) => Number(a.unlocked) - Number(b.unlocked) || b.priority - a.priority)
      .slice(0, 6);
  }, [g, actualReport.groups]);

  const goalGroups = goalGroupsOf(g);

  const currentBudget = (): number | null => (g.budget === null ? null : parseBudget(budgetText, g.budget));

  const commitGarden = (patch: Partial<Garden>) => {
    const budget = currentBudget();
    if (budget !== null) lastBudgetRef.current = budget;
    update(changed(s, { ...g, ...patch, budget }));
  };

  const commitRules = (patch: Partial<Rules>) => {
    commitGarden({ rules: { ...g.rules, ...patch } });
  };

  const commitBudget = () => {
    const next = parseBudget(budgetText, g.budget);
    setBudgetText(next === null ? '' : String(next));
    if (next !== null) lastBudgetRef.current = next;
    if (next !== g.budget) update(changed(s, { ...g, budget: next }));
  };

  const toggleUnlimited = (checked: boolean) => {
    if (checked) {
      setBudgetText('');
      if (g.budget !== null) update(changed(s, { ...g, budget: null }));
    } else {
      const next = lastBudgetRef.current;
      setBudgetText(String(next));
      if (g.budget !== null) return;
      update(changed(s, { ...g, budget: next }));
    }
  };

  const toggleTarget = (id: string) => {
    const current = g.targets ?? [];
    commitGarden({ targets: current.includes(id) ? current.filter((x) => x !== id) : [...current, id] });
  };

  const changeView = (next: View) => {
    if (next !== 'actual' && !hasPlan) return;
    setView(next);
    if (next !== 'actual') setDiag(false);
    if (next === 'actual') {
      setOnly(false);
      setSideTab('overview');
    } else if (plan && plan.steps.length > 0) {
      setSideTab('adjust');
    }
  };

  const choosePlan = (index: number) => {
    setDiag(false);
    setDoneFields(new Set());
    if (index !== s.selected) update({ ...s, selected: index, checked: [] });
    const nextPlan = plans[index];
    setView(nextPlan?.phase === 'daily' ? 'diff' : 'plan');
    setSideTab(nextPlan && nextPlan.steps.length > 0 ? 'adjust' : 'overview');
  };

  const handleDismissPlan = () => {
    if (!plan) return;
    update({ ...s, plans: [], selected: 0, checked: [] });
    setDoneFields(new Set());
    setOnly(false);
    setView('actual');
    setSideTab('overview');
  };

  const handleConfirmOneClick = () => {
    if (!plan) return;
    if (steps.length === 0) return;
    try {
      const remaining = dailyRemainingBudget(s);
      const needed = steps.filter((step) => step.kind === 'move' || step.kind === 'remove').length;
      if (plan.phase !== 'initial' && remaining !== null && needed > remaining) {
        notify(`超出今日微调步数上限（剩余 ${remaining}，本方案需 ${needed}）`);
        return;
      }
      const prepared = { ...s, selected: selectedIndex, checked: steps.map((_, i) => i) };
      update(confirmPlan(prepared));
      setDoneFields(new Set());
      setView('actual');
      setSideTab('overview');
      notify(plan.phase === 'initial' ? '全园新摆法已生效并存档' : '今日微调已确认生效');
    } catch (err) {
      notify(err instanceof Error && err.message ? err.message : '确认生效失败');
    }
  };

  const handleGenerate = (phase: Phase, formationOverride?: Formation) => {
    if (busy) return;
    const target = g.target.trim();
    if (g.mode === 'target' && (!target || !FLOWER_MAP.has(target))) {
      notify('请选择目标花名');
      return;
    }
    let targets = g.targets;
    if (g.mode === 'multi') {
      const valid = (g.targets ?? []).filter((id, i, arr) => FLOWER_MAP.has(id) && arr.indexOf(id) === i);
      if (!valid.length) {
        notify('请至少选择一个目标花卉');
        return;
      }
      targets = valid;
    }
    const eligible = STAGES.filter((st) => g.rules.eligible.includes(st));
    if (!eligible.length) {
      notify('请先允许成熟花株参与杂交');
      return;
    }
    const dailyBudget = phase === 'daily' ? currentBudget() : g.budget;
    if (
      phase === 'initial' &&
      Object.keys(g.layout).length > 0 &&
      !window.confirm('全园重排会先自动备份当前花田，生成新摆法后再由你确认生效。继续吗？')
    ) {
      return;
    }
    if (phase === 'daily') {
      if (dailyBudget !== null) lastBudgetRef.current = dailyBudget;
      setBudgetText(dailyBudget === null ? '' : String(dailyBudget));
    }
    const nextGarden: Garden = {
      ...g,
      formation: formationOverride ?? activeFormation,
      target: g.mode === 'target' ? target : g.target,
      budget: dailyBudget,
    };
    if (targets === undefined) delete nextGarden.targets;
    else nextGarden.targets = targets;
    setFormationOpen(false);
    setDiag(false);
    setView(phase === 'daily' ? 'diff' : 'plan');
    generate({ ...changed(s, nextGarden), selected: 0, checked: [] }, phase);
  };

  const handleFormationChange = (next: Formation) => {
    if (next === activeFormation) return;
    commitGarden({ formation: next });
    notify(`已切换阵型：${formationCardOf(next).name}`);
  };

  const focusStep = (step: Step | undefined) => {
    if (!step) return;
    setPos(step.kind === 'remove' ? (step.from ?? '') : (step.to ?? step.from ?? ''));
    setView(plan?.phase === 'daily' ? 'diff' : 'plan');
  };

  const toggleDoneField = (fid: string) => {
    setDoneFields((prev) => {
      const next = new Set(prev);
      if (next.has(fid)) next.delete(fid);
      else next.add(fid);
      return next;
    });
  };

  const focusedField = focusedFieldId
    ? g.fields.find((f) => f.id === focusedFieldId) ?? null
    : null;
  const showInspector = Boolean(focusedField && activeView !== 'diff' && drawer !== 'region');

  return (
    <div className="pfwt">
      {/* 上 · 今日备忘打卡（一键开花 + 内联浮层录入收获） */}
      <HarvestBar
        s={s}
        update={update}
        notify={notify}
        generate={generate}
        busy={busy}
        defaultExpanded={autoOpenHarvest}
      />

      {/* 中 · 我的农田（唯一画布 + 右侧情境手账栏） */}
      <section className="pfwt-stage-card" aria-label="我的农田">
        <header className="pfwt-stage-head">
          <div className="pfwt-stage-left">
            <div className="pfwt-seg" role="group" aria-label="视图切换">
              {VIEWS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={activeView === v}
                  disabled={v !== 'actual' && !hasPlan}
                  onClick={() => changeView(v)}
                >
                  {label}
                </button>
              ))}
            </div>
            {!showInspector && (
              <button
                type="button"
                className={`pfwt-pill-toggle${showBorders ? ' is-on' : ''}`}
                aria-pressed={showBorders}
                onClick={() => setShowBorders((v) => !v)}
                title="默认关闭保持清爽，开启后显示杂交配对框"
              >
                配对线
              </button>
            )}
            {activeView === 'diff' && (
              <label className="pfwt-only-check">
                <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />
                仅看改动
              </label>
            )}
          </div>

          <div className="pfwt-stage-actions">
            <button
              type="button"
              className="pfwt-btn-stone"
              disabled={busy}
              onClick={() => setFormationOpen(true)}
            >
              <LayoutGrid size={14} />
              阵型：{activeFormationCard.shortName}
            </button>
            <button
              type="button"
              className="primary pfwt-btn-primary"
              disabled={busy}
              onClick={() => handleGenerate('daily')}
            >
              <Sparkles size={14} />
              {busy ? '规划中…' : '今日微调'}
            </button>
            <button
              type="button"
              className="pfwt-btn-stone"
              disabled={busy}
              onClick={() => handleGenerate('initial')}
            >
              <RefreshCw size={14} className={busy ? 'pf-spin' : undefined} />
              全园重排
            </button>
            <button
              type="button"
              className="pfwt-btn-stone"
              aria-expanded={drawer === 'settings'}
              onClick={() => setDrawer(drawer === 'settings' ? null : 'settings')}
            >
              <SlidersHorizontal size={14} />
              地块与规则
            </button>
          </div>
        </header>

        {g.fields.length > 1 && (
          <div className="pfwt-field-strip" role="group" aria-label="快捷查看单块农田">
            <button
              type="button"
              className={focusedFieldId === null ? 'is-active' : undefined}
              onClick={() => setFocusedFieldId(null)}
            >
              全园总览
            </button>
            {g.fields.map((f) => (
              <button
                key={f.id}
                type="button"
                className={focusedFieldId === f.id ? 'is-active' : undefined}
                onClick={() => setFocusedFieldId(f.id)}
                title={`查看 ${f.name}（${f.w}×${f.h}）花朵/文字/判定热力图`}
              >
                {f.name}
              </button>
            ))}
          </div>
        )}

        <div className="pfwt-work">
          <div className="pfwt-map-col">
            {showInspector && focusedField ? (
              <FieldInspector
                garden={g}
                field={focusedField}
                layout={detailLayout}
                showBack={g.fields.length > 1}
                onBack={() => setFocusedFieldId(null)}
                selectedPos={pos}
                onSelectCell={setPos}
              />
            ) : (
              <FieldEditor
                {...props}
                pos={pos}
                select={setPos}
                view={activeView}
                only={only}
                borders={showBorders && (viewReport.groups.length > 0 || viewPending.length > 0)}
                categories={boardCategories}
                regionOpen={drawer === 'region'}
                onRegionClose={() => setDrawer(null)}
              />
            )}
          </div>

          <aside className="pfwt-side" aria-label="农田手账">
            {plan && steps.length > 0 && (
              <div className="pfwt-side-switch" role="tablist" aria-label="侧栏切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sideTab === 'adjust'}
                  onClick={() => setSideTab('adjust')}
                >
                  待办调整（{steps.length}）
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sideTab === 'overview'}
                  onClick={() => setSideTab('overview')}
                >
                  进度与目标
                </button>
              </div>
            )}

            <div className="pfwt-side-scroll">
              {plan && steps.length > 0 && sideTab === 'adjust' ? (
                <>
                  <section className="pfwt-box">
                    <div className="pfwt-box-head">
                      <h2>{plan.phase === 'initial' ? '全园新摆法' : '今日微调建议'}</h2>
                      {planFormationCard && (
                        <span className="pfwt-tag-muted">{planFormationCard.shortName}</span>
                      )}
                    </div>
                    {plans.length > 1 && (
                      <div className="pfwt-plan-tabs" role="group" aria-label="方案切换">
                        {plans.map((p, i) => (
                          <button
                            key={`${p.name}-${i}`}
                            type="button"
                            aria-pressed={i === selectedIndex}
                            onClick={() => choosePlan(i)}
                          >
                            {p.name
                              .replace(/^(日常补全|初始重排)\s*·\s*/, '')
                              .replace('繁育机会优先', '机会优先')}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="pfwt-mini-stats">
                      <div>
                        <span>杂交</span>
                        <b>{viewReport.groups.length} 组</b>
                      </div>
                      <div>
                        <span>待开花</span>
                        <b>{viewReport.pending.length} 组</b>
                      </div>
                      <div>
                        <span>生花位</span>
                        <b>{plan.summary?.spawnSpaces ?? viewReport.metrics.spaces} 格</b>
                      </div>
                    </div>
                  </section>

                  {plan.phase === 'daily' ? (
                    <section className="pfwt-box">
                      <div className="pfwt-box-head">
                        <h2>今日要动这 {steps.length} 处</h2>
                        <span className="pfwt-tag-muted">预览中</span>
                      </div>
                      {adjustments.length > 0 && adjustments.length <= 12 ? (
                        <ul className="pfwt-step-list">
                          {adjustments.map((grp) => (
                            <li key={grp.key}>
                              <button
                                type="button"
                                onClick={() => focusStep(plan.steps[grp.stepIndexes[0] ?? 0])}
                              >
                                <span className={`pfwt-act is-${grp.action}`}>{grp.action}</span>
                                <strong>{grp.flower} ×{grp.count}</strong>
                                <span className="pfwt-step-where">{grp.fieldLabel} {grp.positions}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <ul className="pfwt-step-list">
                          {steps.slice(0, 12).map((st, idx) => (
                            <li key={idx}>
                              <button type="button" onClick={() => focusStep(st)}>
                                <span className="pfwt-step-text">{localStepText(g, st)}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  ) : (
                    <section className="pfwt-box">
                      <div className="pfwt-box-head">
                        <h2>按田块照着摆</h2>
                        <span className="pfwt-tag-muted">
                          {doneFields.size}/{fieldBlocks.length} 块
                        </span>
                      </div>
                      <ul className="pfwt-block-list">
                        {fieldBlocks.map((blk) => {
                          const done = doneFields.has(blk.fieldId);
                          return (
                            <li key={blk.fieldId} className={`pfwt-block-card${done ? ' is-done' : ''}`}>
                              <button
                                type="button"
                                className="pfwt-block-check"
                                aria-pressed={done}
                                aria-label={`标记 ${blk.name} 已摆好`}
                                onClick={() => toggleDoneField(blk.fieldId)}
                              >
                                {done && <Check size={13} />}
                              </button>
                              <button
                                type="button"
                                className="pfwt-block-main"
                                onClick={() => {
                                  setFocusedFieldId(blk.fieldId);
                                  setPos(blk.focusKey);
                                  setView('plan');
                                }}
                              >
                                <div className="pfwt-block-title">
                                  <strong>
                                    {blk.name}
                                    {blk.species.length > 0 && ` · ${blk.species.slice(0, 2).join('/')}`}
                                  </strong>
                                  <span className="pfwt-block-detail-cta">详解</span>
                                </div>
                                {blk.targetChildren.length > 0 && (
                                  <div className="pfwt-block-goal">
                                    培育：{blk.targetChildren.slice(0, 3).join('、')}
                                    {blk.targetChildren.length > 3 ? ` 等${blk.targetChildren.length}种` : ''}
                                  </div>
                                )}
                                <div className="pfwt-block-species">
                                  {blk.items.slice(0, 4).map((it) => (
                                    <span key={`${it.id}-${it.stage}`} className="pfwt-block-pill">
                                      <Bloom id={it.id} size={15} />
                                      {shortFlowerName(it.id)}
                                      {it.stage === 'bud' ? '苞' : ''}×{it.count}
                                    </span>
                                  ))}
                                  {blk.items.length > 4 && (
                                    <span className="pfwt-block-more">+{blk.items.length - 4}</span>
                                  )}
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  )}

                  {terminalShelf.length > 0 && (
                    <section className="pfwt-box pfwt-shelf">
                      <div className="pfwt-box-head">
                        <h2>
                          <Award size={15} />
                          毕业珍品花架
                        </h2>
                        <span className="pfwt-tag-amber">{terminalTotal} 株</span>
                      </div>
                      <p className="pfwt-shelf-note">已达杂交终点，未占用繁育位，剩余花株可摆景观区或留背包。</p>
                      <ul className="pfwt-shelf-list">
                        {terminalShelf.map((item) => {
                          const q = quality(item.id);
                          return (
                            <li key={`${item.id}-${item.stage}`}>
                              <Bloom id={item.id} size={22} />
                              <strong>{item.id}</strong>
                              <span className={`pfwt-q is-${q}`}>{q === 'gold' ? '金' : '紫'}</span>
                              <b>×{item.qty}</b>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  )}

                  <section className="pfwt-box">
                    <button
                      type="button"
                      className="pfwt-fold-head"
                      aria-expanded={prodOpen}
                      onClick={() => setProdOpen((v) => !v)}
                    >
                      <span>染色日产与空间详情（普通花日产 {prodSummary.ordinaryDailyYield} 朵）</span>
                      <ChevronDown size={15} className={prodOpen ? 'is-open' : undefined} />
                    </button>
                    {prodOpen && (
                      <div className="pfwt-fold-body">
                        <div className="pfwt-mini-stats">
                          <div>
                            <span>普通花日产</span>
                            <b>{prodSummary.ordinaryDailyYield} 朵</b>
                          </div>
                          <div>
                            <span>非繁育补种</span>
                            <b>{prodSummary.productionAddedCount} 株</b>
                          </div>
                          <div>
                            <span>剩余安全位</span>
                            <b>{prodSummary.safeEmptyRemaining} 格</b>
                          </div>
                        </div>
                        <div className="pfwt-farm-brief">
                          有效繁育 <b>{prodSummary.breedingGroups}</b> 组 · 待开花{' '}
                          <b>{prodSummary.pendingGroups}</b> 组 · 非繁育普通成熟{' '}
                          <b>{prodSummary.productionOrdinaryMature}</b> 株 · 高级成熟{' '}
                          <b>{prodSummary.productionAdvancedMature}</b> 株 · 花苞{' '}
                          <b>{prodSummary.productionBuds}</b> 株
                        </div>
                        {prodSummary.ordinaryByFlower.length > 0 && (
                          <ul className="pfwt-shelf-list">
                            {prodSummary.ordinaryByFlower.map((row) => (
                              <li key={row.id}>
                                <Bloom id={row.id} size={18} />
                                <strong>{row.id}</strong>
                                <span className="pfwt-q is-muted">
                                  {row.breedingMature > 0 ? `含亲本 ${row.breedingMature}` : row.species}
                                </span>
                                <b>{row.matureTotal} 朵/日</b>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </section>

                  {(isolatedEntries.length > 0 || stockExcluded.length > 0) && (
                    <section className="pfwt-box">
                      <button
                        type="button"
                        className="pfwt-fold-head"
                        aria-expanded={isoOpen}
                        onClick={() => setIsoOpen((v) => !v)}
                      >
                        <span>
                          落单暂放 & 留库（
                          {isolatedEntries.length + stockExcluded.reduce((n, it) => n + it.qty, 0)} 株）
                        </span>
                        <ChevronDown size={15} className={isoOpen ? 'is-open' : undefined} />
                      </button>
                      {isoOpen && (
                        <div className="pfwt-fold-body">
                          {isolatedEntries.length > 0 && (
                            <ul className="pfwt-iso-list">
                              {isolatedEntries.map(({ key, plant }) => (
                                <li key={key}>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setPos(key);
                                      setView('plan');
                                    }}
                                  >
                                    <Bloom id={plant.id} size={18} />
                                    <span>{plant.id}</span>
                                    <small>{localCoordLabel(g, key)}</small>
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                          {stockExcluded.length > 0 && (
                            <ul className="pfwt-shelf-list">
                              {stockExcluded.map((item) => (
                                <li key={`${item.id}-${item.stage}-${item.reason}`}>
                                  <Bloom id={item.id} size={18} />
                                  <strong>{item.id}</strong>
                                  <span className="pfwt-q is-muted">
                                    {item.reason === 'capacity' ? '方案未安排' : '无法配对'}
                                  </span>
                                  <b>×{item.qty}</b>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </section>
                  )}
                </>
              ) : (
                <>
                  {pos && (
                    <section className="pfwt-box">
                      <div className="pfwt-box-head">
                        <h2>格子详情</h2>
                        <button
                          type="button"
                          className="pfwt-mini-x"
                          aria-label="关闭格子详情"
                          onClick={() => setPos('')}
                        >
                          <X size={13} />
                        </button>
                      </div>
                      <div className="pfwt-detail">
                        <Bloom id={selectedPlant?.id ?? '空格'} size={36} />
                        <div>
                          <strong>{selectedPlant ? selectedPlant.id : '空地'}</strong>
                          <span>{localCoordLabel(g, pos)}</span>
                          {selectedPlant && (
                            <em className={`pfwt-stage is-${selectedPlant.stage}`}>
                              {stages[selectedPlant.stage]}
                            </em>
                          )}
                        </div>
                      </div>
                      {selectedPlant && <p className="pfwt-detail-note">{selectedFlowerStatus}</p>}
                      {posGroupEntries.length > 0 && (
                        <ul className="pfwt-group-list">
                          {posGroupEntries.slice(0, 4).map(({ group: gp, index, pending }) => {
                            const aName = detailLayout[gp.a]?.id ?? '';
                            const bName = detailLayout[gp.b]?.id ?? '';
                            const recipe = aName && bName ? findRecipe(g.recipes, aName, bName, gp.child) : undefined;
                            return (
                              <li key={`${pending ? 'p' : 'm'}-${index}`}>
                                <div className="pfwt-group-top">
                                  <span>{pending ? '等待开花' : '正在杂交'}</span>
                                  <small>{groupRole(gp, pos)}</small>
                                </div>
                                <strong>
                                  {aName || '空'} × {bName || '空'} → {gp.child}
                                </strong>
                                {recipe?.status === 'custom' && <em>自定义配方</em>}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </section>
                  )}

                  <section className="pfwt-box pfwt-progress-box">
                    <div className="pfwt-box-head">
                      <h2>
                        <BookOpen size={15} />
                        万象花谱进度
                      </h2>
                      <button type="button" className="pfwt-link-sm" onClick={() => go('album')}>
                        收藏
                        <ArrowRight size={12} />
                      </button>
                    </div>
                    <div className="pfwt-progress-compact">
                      <strong>{albumStats.unlocked}</strong>
                      <span>/ {albumStats.total} 种（{albumStats.pct}%）</span>
                    </div>
                    <div className="pfwt-bar-track" aria-hidden="true">
                      <i style={{ width: `${albumStats.pct}%` }} />
                    </div>
                    <div className="pfwt-rarity-row">
                      <div className="is-gold">
                        <span>金花</span>
                        <b>{albumStats.goldOn}/{albumStats.goldAll}</b>
                      </div>
                      <div className="is-purple">
                        <span>紫花</span>
                        <b>{albumStats.purpleOn}/{albumStats.purpleAll}</b>
                      </div>
                      <div className="is-blue">
                        <span>蓝花</span>
                        <b>{albumStats.blueOn}/{albumStats.blueAll}</b>
                      </div>
                    </div>
                    <div className="pfwt-farm-brief">
                      杂交 <b>{actualReport.groups.length}</b> 组 · 待开{' '}
                      <b>{actualReport.pending.length}</b> 组 · 在田{' '}
                      <b>{Object.keys(g.layout).length}</b> 株
                    </div>
                  </section>

                  <section className="pfwt-box">
                    <div className="pfwt-box-head">
                      <h2>
                        <Target size={15} />
                        重点培育目标
                      </h2>
                      <span className="pfwt-tag-muted">目标 {goalGroups} 组</span>
                    </div>
                    {topTasks.length > 0 ? (
                      <ul className="pfwt-side-tasks">
                        {topTasks.map((t) => {
                          const goal = Math.max(1, t.goal ?? goalGroups);
                          const pct = Math.min(100, Math.round((t.current / goal) * 100));
                          const missing = t.missingParents ?? [];
                          return (
                            <li key={t.id}>
                              <Bloom id={t.child} size={26} />
                              <div className="pfwt-task-body">
                                <div className="pfwt-task-line">
                                  <strong>{t.child}</strong>
                                  <span>{t.self ? `${t.a} ×2` : `${t.a} × ${t.b}`}</span>
                                </div>
                                <div className="pfwt-task-meta">
                                  <div className="pfwt-mini-track">
                                    <i style={{ width: `${pct}%` }} />
                                  </div>
                                  <small>{t.current}/{goal} 组</small>
                                  {missing.length > 0 && (
                                    <em className="pfwt-miss-pill">缺：{missing.join('、')}</em>
                                  )}
                                </div>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="pfwt-empty">暂无待培育目标，录入收获后会自动推荐。</p>
                    )}
                  </section>

                  {terminalShelf.length > 0 && (
                    <section className="pfwt-box pfwt-shelf">
                      <div className="pfwt-box-head">
                        <h2>
                          <Award size={15} />
                          毕业珍品花架
                        </h2>
                        <span className="pfwt-tag-amber">{terminalTotal} 株</span>
                      </div>
                      <ul className="pfwt-shelf-list">
                        {terminalShelf.slice(0, 6).map((item) => {
                          const q = quality(item.id);
                          return (
                            <li key={`${item.id}-${item.stage}`}>
                              <Bloom id={item.id} size={20} />
                              <strong>{item.id}</strong>
                              <span className={`pfwt-q is-${q}`}>{q === 'gold' ? '金' : '紫'}</span>
                              <b>×{item.qty}</b>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  )}
                </>
              )}
            </div>

            {plan && steps.length > 0 && sideTab === 'adjust' && (
              <footer className="pfwt-confirm-bar">
                <div className="pfwt-confirm-actions">
                  <button
                    type="button"
                    className="pfwt-dismiss-btn"
                    disabled={busy}
                    onClick={handleDismissPlan}
                  >
                    收起
                  </button>
                  <button
                    type="button"
                    className="primary pfwt-confirm-btn"
                    disabled={busy}
                    onClick={handleConfirmOneClick}
                  >
                    <Check size={16} />
                    {plan.phase === 'initial' ? '已在游戏摆好 · 确认生效' : '已在游戏微调 · 确认生效'}
                  </button>
                </div>
              </footer>
            )}
          </aside>
        </div>
      </section>

      {/* 地块与规则抽屉 */}
      {drawer === 'settings' && (
        <div className="pfwt-drawer-backdrop" onClick={() => setDrawer(null)}>
          <aside
            className="pfwt-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="地块与规则"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="pfwt-drawer-head">
              <h2>地块与规则</h2>
              <button
                type="button"
                className="pf-cocoa-close"
                aria-label="关闭"
                onClick={() => setDrawer(null)}
              >
                <X size={18} strokeWidth={2.6} />
              </button>
            </header>
            <div className="pfwt-drawer-body">
              <section className="pfwt-dsec">
                <h3>摆放阵型</h3>
                <div className="pfwt-drow">
                  <div>
                    <strong>{activeFormationCard.name}</strong>
                    <span>{activeFormationCard.tagline}</span>
                  </div>
                  <button
                    type="button"
                    className="pfwt-btn-stone"
                    onClick={() => {
                      setDrawer(null);
                      setFormationOpen(true);
                    }}
                  >
                    切换阵型
                  </button>
                </div>
              </section>

              <section className="pfwt-dsec">
                <h3>繁育偏好</h3>
                <label className="pfwt-field">
                  <span>模式</span>
                  <select value={g.mode} onChange={(e) => commitGarden({ mode: e.target.value as Mode })}>
                    {!MODES.includes(g.mode) && (
                      <option value={g.mode} disabled>{modes[g.mode]}</option>
                    )}
                    {MODES.map((m) => (
                      <option key={m} value={m}>{modes[m]}</option>
                    ))}
                  </select>
                </label>
                {g.mode === 'balanced' && (
                  <label className="pfwt-field">
                    <span>每种目标组数：{goalGroups} 组</span>
                    <input
                      type="range"
                      min={1}
                      max={30}
                      step={1}
                      value={goalGroups}
                      onChange={(e) => commitGarden({ goalGroups: Number(e.target.value) })}
                    />
                  </label>
                )}
                {g.mode === 'target' && (
                  <label className="pfwt-field">
                    <span>目标花名</span>
                    <select
                      value={targetFlower ? g.target : ''}
                      onChange={(e) => commitGarden({ target: e.target.value })}
                    >
                      {!targetFlower && <option value="">请选择</option>}
                      {flowers.map((f) => (
                        <option key={f.id} value={f.id}>{f.id}</option>
                      ))}
                    </select>
                  </label>
                )}
                {g.mode === 'multi' && (
                  <details className="pfwt-targets">
                    <summary>多选目标（已选 {chosenTargets.length} 种）</summary>
                    <div className="pfwt-target-grid">
                      {flowers.map((f) => (
                        <label key={f.id} className="pfwt-check">
                          <input
                            type="checkbox"
                            checked={(g.targets ?? []).includes(f.id)}
                            onChange={() => toggleTarget(f.id)}
                          />
                          <span>{f.id}</span>
                        </label>
                      ))}
                    </div>
                  </details>
                )}
                <div className="pfwt-field">
                  <span>每日微调步数上限</span>
                  <div className="pfwt-budget-row">
                    <input
                      type="number"
                      min={0}
                      step={1}
                      aria-label="每日微调步数上限"
                      value={g.budget === null ? '' : budgetText}
                      disabled={g.budget === null}
                      onChange={(e) => setBudgetText(e.target.value)}
                      onBlur={commitBudget}
                    />
                    <label className="pfwt-check">
                      <input
                        type="checkbox"
                        checked={g.budget === null}
                        onChange={(e) => toggleUnlimited(e.target.checked)}
                      />
                      不限
                    </label>
                  </div>
                </div>
                <div className="pfwt-toggle-grid">
                  <label className="pfwt-check">
                    <input
                      type="checkbox"
                      checked={g.rules.community}
                      onChange={(e) => commitRules({ community: e.target.checked })}
                    />
                    使用社区配方
                  </label>
                  <label className="pfwt-check">
                    <input
                      type="checkbox"
                      checked={budEligible}
                      disabled={!plantEligible}
                      onChange={(e) => commitRules({ budEligible: e.target.checked })}
                    />
                    花苞视作当前亲本
                  </label>
                </div>
              </section>

              <section className="pfwt-dsec">
                <h3>农田地块（{g.fields.length} 块）</h3>
                <button
                  type="button"
                  className="pfwt-btn-stone"
                  onClick={() => setDrawer('region')}
                >
                  增删或调整地块
                </button>
                <RegionSettings g={g} commit={commitGarden} />
              </section>

              <section className="pfwt-dsec">
                <h3>农田体检</h3>
                <button
                  type="button"
                  className="pfwt-btn-stone"
                  onClick={() => setDiag((v) => !v)}
                >
                  <Search size={14} />
                  {diag ? '收起结果' : '检查当前布局'}
                </button>
                {diag && (
                  <Diagnostics
                    report={actualReport}
                    g={g}
                    select={(p) => {
                      if (!p) return;
                      setPos(p);
                      setView('actual');
                      setDrawer(null);
                    }}
                  />
                )}
              </section>
            </div>
          </aside>
        </div>
      )}

      {formationOpen && (
        <FormationPicker
          value={activeFormation}
          variant="modal"
          busy={busy}
          onChange={handleFormationChange}
          onApplyAndPlan={(next) => handleGenerate('initial', next)}
          onClose={() => setFormationOpen(false)}
        />
      )}
    </div>
  );
}
