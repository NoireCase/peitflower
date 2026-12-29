import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Award,
  BookOpen,
  Check,
  ChevronDown,
  Home,
  LayoutGrid,
  Lock,
  LockOpen,
  Pencil,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Target,
  Undo2,
  X,
} from 'lucide-react';
import { Bloom, type Props } from './ui';
import type { BoardCamera } from './Board';
import type { BoundaryMode, Formation, Garden, Group, Mode, Phase, Plan, Plant, Policy, Recipe, Rules, Save, Stage, Step, Template, Tile } from './model';
import { flowers, isTerminalFlower, modes, quality, stages, today } from './data';
import { inspectGarden } from './inspection';
import { buildTasks, fieldCode, goalGroupsOf, policyFor, speciesOf } from './tasks';
import { backupInitial, changed, confirmPlan, confirmPlanField, confirmPlanStep, executeRecommendation, isDailyGainEntry } from './store';
import { FieldEditor } from './FieldEditor';
import { FieldInspector, analyzeFieldHeatmap, shortFlowerName, type InspectorViewMode } from './FieldInspector';
import { Diagnostics } from './PlanningTools';
import { FormationPicker, formationCardOf } from './FormationPicker';
import { HarvestBar } from './HarvestBar';
import { summarizeProduction } from './production';
import { predictSpawnSlots } from './spawnPredict';
import { isTourDone, isTourReplayRequested, markTourDone, clearTourReplay } from './tour';
import { TourOverlay, type TourStepDef } from './TourOverlay';
import { loadViewPrefs, patchViewPrefs, type SavedSideTab } from './viewPrefs';
import './planner.css';

const SPECIES_LIST: string[] = Array.from(new Set(flowers.map((f) => f.species)));
const PRIMARY_MODES: ReadonlyArray<{ id: Mode; title: string; desc: string }> = [
  { id: 'balanced', title: '均衡开图鉴', desc: '推荐默认，兼顾金花与未解锁' },
  { id: 'gold', title: '优先冲金花', desc: '尽量把资源倾斜给金花路线' },
  { id: 'target', title: '定向刷指定花', desc: '集中培育你指定的 1 种花' },
];
const EXTRA_MODES: Mode[] = ['purple', 'rare', 'least', 'multi'];
const ADVANCED_TEMPLATES: ReadonlyArray<{ value: Template; label: string }> = [
  { value: 'auto', label: '跟随全局阵型（推荐）' },
  { value: 'rows', label: '严格隔行种植' },
  { value: 'channels', label: '三行通道种植' },
  { value: 'checker', label: '棋盘式种植' },
  { value: 'dense', label: '密集杂交阵' },
  { value: 'rare', label: '稀有亲本小型阵' },
  { value: 'storage', label: '备用亲本储存阵' },
];

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function buildTourSteps(
  hasPendingPlan: boolean,
  firstFieldName: string,
  tourPanTried: boolean,
): TourStepDef[] {
  return [
    {
      targetSelector: '[data-tour="map-stage"]',
      title: `先看「${firstFieldName}」怎么摆`,
      pointToSelector: '[data-tour="back-to-overview"]',
      waitForUserAction: true,
      pendingLabel: '请点击左上角「返回全园」',
      bullets: [
        ['已按你的花朵自动规划好，优先帮你开', { hl: '金花和新图鉴' }, '。'],
        ['在', { hl: '判定热力' }, '里：颜色越深（黄→红→紫），代表周围出新花的机会越多。'],
        ['标着', { hl: '采' }, '的是多余普通花，负责每天摘花染色，不耽误杂交。'],
        ['看完后请自己点击左上角', { hl: '返回全园' }, '进入全园总览。'],
      ],
    },
    {
      targetSelector: '[data-tour="map-stage"]',
      title: '全园怎么看、怎么操作',
      pointToSelector: tourPanTried ? '[data-tour="first-field-btn"]' : undefined,
      waitForUserAction: true,
      pendingLabel: tourPanTried ? '再点任意一块农田进入' : '请先拖动地图，再点农田',
      interactionPrompt: tourPanTried
        ? '现在左键点击任意一块农田，进入它的单田大图'
        : '试试看：按住鼠标右键拖动或滚轮缩放，再点任意一块农田',
      interactionDoneLabel: '已掌握地图缩放，现在点任意一块农田进入吧',
      interactionCompleted: tourPanTried,
      bullets: [
        ['按住', { hl: '鼠标右键拖动' }, '地图，', { hl: '滚轮' }, '直接放大缩小。'],
        [{ hl: '左键点任意农田' }, '就能直接进入单块田看大图细节。'],
        [{ hl: '绿色虚线框' }, '是出苗空位（带金点能出金花或新图鉴），悬停即可预览。'],
      ],
    },
    {
      targetSelector: '[data-tour="side-panel"]',
      title: hasPendingPlan ? '摆好一条就确认一条' : '这里看进度和培育目标',
      bullets: hasPendingPlan
        ? [
            ['微调可', { hl: '逐条确认' }, '，全园重排可', { hl: '逐田确认' }, '，随时都能撤销。'],
            ['点任意条目会自动跳到对应农田大图并高亮位置。'],
          ]
        : [
            ['右侧可切换', { hl: '进度 / 目标' }, '，随时掌握图鉴收集和培育方向。'],
            ['点顶部', { hl: '今日微调' }, '或', { hl: '更多 → 全园重排' }, '，这里会变成摆花清单。'],
          ],
    },
    {
      targetSelector: '[data-tour="harvest-bar"]',
      title: '每天收新花从这里记',
      align: 'right',
      bullets: [
        ['有昨日花苞开了就点', { hl: '昨日花苞已开花' }, '，收了新花点', { hl: '录入今日收获' }, '。'],
        ['桌面版还能直接点', { hl: '识图同步' }, '，扫完游戏背包自动记入。'],
        ['记完点', { hl: '今日微调' }, '，系统会尽量少搬花帮你补位。'],
      ],
    },
    {
      targetSelector: '[data-tour="top-nav"]',
      title: '顶部只有 3 个常用入口',
      align: 'center',
      nextLabel: '开始种花',
      bullets: [
        [{ hl: '问田' }, '：每天打卡、看农田和规划摆法。'],
        [{ hl: '背包与图鉴' }, '：按花系改数量、查图鉴收集进度与杂交配方。'],
        [{ hl: '设置' }, '：导入导出备份、回退历史记录，或随时重看本引导。'],
      ],
    },
  ];
}

type View = 'actual' | 'plan' | 'diff';

const STAGES: Stage[] = ['seed', 'seedling', 'bud', 'plant'];
const VIEWS: [View, string][] = [
  ['actual', '当前'],
  ['plan', '推荐'],
  ['diff', '变动'],
];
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

type FieldBlockCard = {
  fieldId: string;
  name: string;
  code: string;
  focusKey: string;
  species: string[];
  targetChildren: string[];
  totalPlants: number;
  pendingCells: number;
  pulledHint: string;
  items: Array<{ id: string; stage: Stage; count: number }>;
};

function fieldDisplayLabel(g: Garden, field: Garden['fields'][number]): string {
  const code = fieldCode(g, field);
  return code === field.name ? field.name : `${code} ${field.name}`;
}

function stepCoordsLabel(g: Garden, st: Step): string {
  if (st.kind === 'add') return `种到 ${localCoordLabel(g, st.to)}`;
  if (st.kind === 'remove') return `从 ${localCoordLabel(g, st.from)} 收回背包`;
  const fromField = fieldAtCoord(g.fields, st.from);
  const toField = fieldAtCoord(g.fields, st.to);
  const pf = parseKey(st.from);
  const pt = parseKey(st.to);
  if (fromField && toField && fromField.id === toField.id && pf && pt) {
    return `${fieldDisplayLabel(g, fromField)} ${pf[1] - fromField.y + 1}行${pf[0] - fromField.x + 1}列 → ${pt[1] - toField.y + 1}行${pt[0] - toField.x + 1}列`;
  }
  return `${localCoordLabel(g, st.from)} → ${localCoordLabel(g, st.to)}`;
}

// 跨 Tab 切换（问田 ↔ 背包与图鉴 ↔ 设置）保留全园地图相机位置与缩放
let savedOverviewCamera: BoardCamera | null = null;

export function Planner(props: PlannerProps) {
  const { s, update, go, notify, generate, busy, autoOpenHarvest = false } = props;
  const g = s.garden;
  const plans = s.plans;
  const selectedIndex = plans.length ? Math.min(Math.max(s.selected, 0), plans.length - 1) : -1;
  const plan = selectedIndex >= 0 ? plans[selectedIndex] : undefined;
  const hasPlan = Boolean(plan);

  const initialPrefs = useMemo(() => loadViewPrefs(getStorage()), []);
  const [pos, setPos] = useState('');
  const [view, setView] = useState<View>(() => {
    if (!hasPlan) return 'actual';
    return initialPrefs.view !== 'actual' ? initialPrefs.view : (plan?.phase === 'daily' ? 'diff' : 'plan');
  });
  const [sideTab, setSideTab] = useState<SavedSideTab>(() => {
    if (plan && plan.steps.length > 0) {
      return initialPrefs.sideTab;
    }
    return initialPrefs.sideTab === 'targets' ? 'targets' : 'overview';
  });
  const [only, setOnly] = useState(false);
  const [showBorders, setShowBorders] = useState(false);
  const [editToolsOpen, setEditToolsOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [drawer, setDrawer] = useState<'settings' | 'region' | null>(null);
  const [drawerTab, setDrawerTab] = useState<'fields' | 'rules' | 'diag'>('fields');
  const [drawerFieldId, setDrawerFieldId] = useState('');
  const [drawerFieldQuery, setDrawerFieldQuery] = useState('');
  const [fieldPickerOpen, setFieldPickerOpen] = useState(false);
  const [fieldPickerQuery, setFieldPickerQuery] = useState('');
  const [formationOpen, setFormationOpen] = useState(false);
  const [doneFields, setDoneFields] = useState<Set<string>>(() => new Set());
  const [sessionUndo, setSessionUndo] = useState<Array<{ label: string; prevSave: Save }>>([]);
  const [isoOpen, setIsoOpen] = useState(false);
  const [prodOpen, setProdOpen] = useState(false);
  const [inspectorMode, setInspectorMode] = useState<InspectorViewMode>(initialPrefs.inspectorMode);
  const [tourPanTried, setTourPanTried] = useState(false);
  const [unstartedOpen, setUnstartedOpen] = useState(false);
  const ownStepSaveRef = useRef<Save | null>(null);
  const sessionBackedUpRef = useRef(false);
  const awaitDailyEmptyNotifyRef = useRef(false);
  const [tourStep, setTourStep] = useState<number | null>(() => {
    const st = getStorage();
    if (g.fields.length === 0) return null;
    if (isTourReplayRequested(st)) return 0;
    if (isTourDone(st)) return null;
    const layoutCount = Object.keys(g.layout).length;
    const pendingPlan = Boolean(plan && plan.steps.length > 0);
    // 已有配置好的在田花且没有新方案时，不强弹新手引导
    if (layoutCount > 0 && !pendingPlan) {
      markTourDone(st);
      return null;
    }
    return pendingPlan ? 0 : null;
  });
  const [focusedFieldId, setFocusedFieldId] = useState<string | null>(() => {
    if (initialPrefs.focusedFieldId && g.fields.some((f) => f.id === initialPrefs.focusedFieldId)) {
      return initialPrefs.focusedFieldId;
    }
    if (g.fields.length === 1 && g.fields[0] && g.fields[0].w <= 24 && g.fields[0].h <= 24) {
      return g.fields[0].id;
    }
    return null;
  });

  const selectField = (fid: string | null, persist = true) => {
    setFocusedFieldId(fid);
    setPos('');
    if (persist) {
      patchViewPrefs(getStorage(), { focusedFieldId: fid });
    }
  };

  const changeSideTab = (next: SavedSideTab) => {
    setSideTab(next);
    patchViewPrefs(getStorage(), { sideTab: next });
  };

  const changeInspectorMode = (next: InspectorViewMode) => {
    setInspectorMode(next);
    patchViewPrefs(getStorage(), { inspectorMode: next });
  };

  useEffect(() => {
    if (focusedFieldId && !g.fields.some((f) => f.id === focusedFieldId)) {
      selectField(null, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g.fields]);

  const prevHasPlan = useRef(hasPlan);
  const prevPlans = useRef(plans);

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
    const isOwnStep = ownStepSaveRef.current === s;
    if (isOwnStep) ownStepSaveRef.current = null;
    const plansChanged = plans !== prevPlans.current;
    const arrived = hasPlan && !prevHasPlan.current;
    prevPlans.current = plans;
    prevHasPlan.current = hasPlan;
    if (!hasPlan) {
      awaitDailyEmptyNotifyRef.current = false;
      if (only) setOnly(false);
      setDoneFields(new Set());
      if (!isOwnStep) {
        setSessionUndo([]);
        sessionBackedUpRef.current = false;
      }
      setSideTab((cur) => (cur === 'adjust' ? 'overview' : cur));
      return;
    }
    if (isOwnStep) return;
    if (arrived || plansChanged) {
      setDoneFields(new Set());
      setSessionUndo([]);
      sessionBackedUpRef.current = false;
      const cur = plans[Math.min(Math.max(s.selected, 0), plans.length - 1)];
      if (awaitDailyEmptyNotifyRef.current && cur?.phase === 'daily') {
        awaitDailyEmptyNotifyRef.current = false;
        if (cur.steps.length === 0) notify('当前花田已是较优布局，今日无需调整');
      }
      const nextView: View = cur?.phase === 'daily' ? 'diff' : 'plan';
      setView(nextView);
      patchViewPrefs(getStorage(), { view: nextView });
      if (cur && cur.steps.length > 0) {
        changeSideTab('adjust');
      } else {
        setSideTab((prev) => (prev === 'adjust' ? 'overview' : prev));
      }
    }
  }, [plans, hasPlan, only, s, s.selected, notify]);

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
  const viewSpawnMap = useMemo(
    () => predictSpawnSlots(g, detailLayout, albumSet),
    [g, detailLayout, albumSet],
  );
  const selectedSpawnInfo = pos && !detailLayout[pos] ? viewSpawnMap.get(pos) : undefined;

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

  const planGainSummary = useMemo(() => {
    if (!plan) return null;
    const groupDelta = viewReport.groups.length - actualReport.groups.length;
    const pendingDelta = viewReport.pending.length - actualReport.pending.length;
    const addCount = steps.filter((st) => st.kind === 'add').length;
    const moveCount = steps.filter((st) => st.kind === 'move').length;
    const removeCount = steps.filter((st) => st.kind === 'remove').length;
    const parts: string[] = [];
    if (groupDelta > 0) parts.push(`新增 ${groupDelta} 组杂交`);
    if (pendingDelta > 0) parts.push(`新增 ${pendingDelta} 组待开花`);
    if (addCount > 0) parts.push(`补种 ${addCount} 株`);
    if (moveCount > 0) parts.push(`移动 ${moveCount} 株`);
    if (removeCount > 0) parts.push(`收回 ${removeCount} 株`);
    const beforeByChild = new Map<string, number>();
    for (const grp of actualReport.groups) beforeByChild.set(grp.child, (beforeByChild.get(grp.child) ?? 0) + 1);
    for (const grp of actualReport.pending) beforeByChild.set(grp.child, (beforeByChild.get(grp.child) ?? 0) + 1);
    const afterByChild = new Map<string, number>();
    for (const grp of viewReport.groups) afterByChild.set(grp.child, (afterByChild.get(grp.child) ?? 0) + 1);
    for (const grp of viewReport.pending) afterByChild.set(grp.child, (afterByChild.get(grp.child) ?? 0) + 1);
    const qRank = (id: string): number => {
      const q = quality(id);
      return q === 'gold' ? 0 : q === 'purple' ? 1 : q === 'blue' ? 2 : 3;
    };
    const byChildDelta: Array<{ id: string; delta: number; unlocked: boolean }> = [];
    for (const [id, after] of afterByChild) {
      const d = after - (beforeByChild.get(id) ?? 0);
      if (d > 0) byChildDelta.push({ id, delta: d, unlocked: albumSet.has(id) });
    }
    byChildDelta.sort((a, b) => Number(a.unlocked) - Number(b.unlocked) || qRank(a.id) - qRank(b.id) || b.delta - a.delta);
    return {
      groupDelta,
      pendingDelta,
      addCount,
      moveCount,
      removeCount,
      byChildDelta: byChildDelta.slice(0, 6),
      text: parts.length > 0 ? parts.join(' · ') : '当前布局已较优',
    };
  }, [plan, steps, actualReport.groups, actualReport.pending, viewReport.groups, viewReport.pending, albumSet]);

  // 全园重排：按农田分块施工卡（真实对比 g.layout 与 plan.layout，刷新后进度不丢失）
  const fieldBlocks = useMemo<FieldBlockCard[]>(() => {
    if (!plan) return [];
    const blocks: FieldBlockCard[] = [];
    const locks = new Set(g.locks);
    for (const f of g.fields) {
      const speciesSet = new Set<string>();
      const counts = new Map<string, { id: string; stage: Stage; count: number }>();
      let firstKey = '';
      let totalPlants = 0;
      let pendingCells = 0;
      const freed = new Map<string, number>();
      const needed = new Map<string, number>();
      for (let r = 0; r < f.h; r += 1) {
        for (let c = 0; c < f.w; c += 1) {
          const k = `${f.x + c},${f.y + r}`;
          const pl = plan.layout[k];
          const cur = g.layout[k];
          if (!locks.has(k) && !g.tiles[k] && !samePlant(cur, pl)) {
            pendingCells += 1;
            if (cur) {
              const ck = `${cur.id}\u0000${cur.stage}`;
              freed.set(ck, (freed.get(ck) ?? 0) + 1);
            }
            if (pl) {
              const pk = `${pl.id}\u0000${pl.stage}`;
              needed.set(pk, (needed.get(pk) ?? 0) + 1);
            }
          }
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
      if (totalPlants === 0 && pendingCells === 0) continue;
      let pullQty = 0;
      for (const [pk, need] of needed) {
        const sep = pk.indexOf('\u0000');
        const id = pk.slice(0, sep);
        const st = pk.slice(sep + 1) as Stage;
        const bag = (g.stock[id]?.[st] ?? 0) + (freed.get(pk) ?? 0);
        if (need > bag) pullQty += need - bag;
      }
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
        pendingCells,
        pulledHint: pullQty > 0 ? `需从其他未确认田调来 ${pullQty} 株` : '',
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

  const tomorrowTargets = useMemo(() => {
    const agg = new Map<string, {
      id: string;
      curCount: number;
      pendCount: number;
      fieldIds: Set<string>;
      samplePos: string;
    }>();
    const record = (grp: Group, isPending: boolean) => {
      const rec = agg.get(grp.child) ?? {
        id: grp.child,
        curCount: 0,
        pendCount: 0,
        fieldIds: new Set<string>(),
        samplePos: grp.space || grp.a,
      };
      if (isPending) rec.pendCount += 1;
      else rec.curCount += 1;
      const fld = fieldAtCoord(g.fields, grp.a);
      if (fld) rec.fieldIds.add(fld.id);
      if (!rec.samplePos) rec.samplePos = grp.space || grp.a;
      agg.set(grp.child, rec);
    };
    for (const grp of actualReport.groups) record(grp, false);
    for (const grp of actualReport.pending) record(grp, true);
    const qRank = (id: string): number => {
      const q = quality(id);
      return q === 'gold' ? 0 : q === 'purple' ? 1 : q === 'blue' ? 2 : 3;
    };
    return [...agg.values()]
      .map((item) => ({
        ...item,
        unlocked: albumSet.has(item.id),
        q: quality(item.id),
        fieldNames: [...item.fieldIds]
          .map((fid) => g.fields.find((f) => f.id === fid)?.name ?? '')
          .filter(Boolean),
      }))
      .sort(
        (a, b) =>
          Number(a.unlocked) - Number(b.unlocked) ||
          qRank(a.id) - qRank(b.id) ||
          b.curCount - a.curCount ||
          b.pendCount - a.pendCount,
      );
  }, [actualReport.groups, actualReport.pending, g.fields, albumSet]);

  const unstartedTargets = useMemo(() => {
    const activeIds = new Set(tomorrowTargets.map((item) => item.id));
    const list = buildTasks(g, actualReport.groups);
    const seen = new Set<string>();
    const out: Array<{ id: string; recipeText: string; missing: string[] }> = [];
    const qRank = (id: string): number => {
      const q = quality(id);
      return q === 'gold' ? 0 : q === 'purple' ? 1 : q === 'blue' ? 2 : 3;
    };
    for (const t of list) {
      if (t.unlocked || activeIds.has(t.child) || seen.has(t.child)) continue;
      seen.add(t.child);
      out.push({
        id: t.child,
        recipeText: t.self ? `${t.a} ×2` : `${t.a} × ${t.b}`,
        missing: t.missingParents ?? [],
      });
    }
    return out.sort((a, b) => qRank(a.id) - qRank(b.id));
  }, [g, actualReport.groups, tomorrowTargets]);

  const goalGroups = goalGroupsOf(g);

  const commitGarden = (patch: Partial<Garden>) => {
    update(changed(s, { ...g, ...patch }));
  };

  const commitRules = (patch: Partial<Rules>) => {
    commitGarden({ rules: { ...g.rules, ...patch } });
  };

  const toggleTarget = (id: string) => {
    const current = g.targets ?? [];
    commitGarden({ targets: current.includes(id) ? current.filter((x) => x !== id) : [...current, id] });
  };

  const changeView = (next: View) => {
    if (next !== 'actual' && !hasPlan) return;
    setView(next);
    patchViewPrefs(getStorage(), { view: next });
    if (next === 'actual') {
      setOnly(false);
      if (sideTab === 'adjust') changeSideTab('overview');
    } else if (plan && plan.steps.length > 0) {
      setEditToolsOpen(false);
      changeSideTab('adjust');
    }
  };

  const choosePlan = (index: number) => {
    setDoneFields(new Set());
    if (index !== s.selected) update({ ...s, selected: index, checked: [] });
    const nextPlan = plans[index];
    const nextView: View = nextPlan?.phase === 'daily' ? 'diff' : 'plan';
    setView(nextView);
    patchViewPrefs(getStorage(), { view: nextView });
    changeSideTab(nextPlan && nextPlan.steps.length > 0 ? 'adjust' : 'overview');
  };

  const handleDismissPlan = () => {
    if (!plan) return;
    if (sessionUndo.length > 0) {
      if (!window.confirm('还有未确认的调整，确定结束并收起剩余清单吗？（已确认的部分会保留）')) return;
    }
    update({ ...s, plans: [], selected: 0, checked: [] });
    setDoneFields(new Set());
    setSessionUndo([]);
    sessionBackedUpRef.current = false;
    setOnly(false);
    setView('actual');
    patchViewPrefs(getStorage(), { view: 'actual', sideTab: 'overview' });
    setSideTab('overview');
  };

  const handleConfirmSingleStep = async (stepIndex: number) => {
    if (!plan || busy) return;
    const step = plan.steps[stepIndex];
    if (!step) return;
    try {
      const needBackup = !sessionBackedUpRef.current;
      const next = confirmPlanStep(s, stepIndex, { backup: needBackup });
      ownStepSaveRef.current = next;
      const ok = await props.commit(next, needBackup && plan.phase === 'initial' ? s : undefined);
      if (!ok) {
        ownStepSaveRef.current = null;
        return;
      }
      if (needBackup) sessionBackedUpRef.current = true;
      const actionLabel = step.kind === 'add' ? '种下' : step.kind === 'remove' ? '收回' : '移动';
      setSessionUndo((prev) => [...prev, { label: `${actionLabel} ${step.plant.id}`, prevSave: s }]);
      const rem = next.plans[0]?.steps ?? [];
      if (rem.length === 0) {
        setView('actual');
        patchViewPrefs(getStorage(), { view: 'actual', sideTab: 'overview' });
        setSideTab('overview');
        notify('全部微调步骤已完成');
      } else {
        const nextStep = rem[Math.min(stepIndex, rem.length - 1)]!;
        focusStep(nextStep);
        notify(`已确认：${actionLabel} ${step.plant.id}（剩余 ${rem.length} 步）`);
      }
    } catch (err) {
      ownStepSaveRef.current = null;
      notify(err instanceof Error && err.message ? err.message : '确认此步失败');
    }
  };

  const handleConfirmFieldBlock = async (fieldId: string) => {
    if (!plan || busy) return;
    const field = g.fields.find((f) => f.id === fieldId);
    if (!field) return;
    try {
      const needBackup = !sessionBackedUpRef.current;
      const { save: next, pulledFrom } = confirmPlanField(s, fieldId, { backup: needBackup });
      ownStepSaveRef.current = next;
      const ok = await props.commit(next, needBackup && plan.phase === 'initial' ? s : undefined);
      if (!ok) {
        ownStepSaveRef.current = null;
        return;
      }
      if (needBackup) sessionBackedUpRef.current = true;
      setSessionUndo((prev) => [...prev, { label: `确认 ${field.name}`, prevSave: s }]);
      const pullNote = pulledFrom.length > 0
        ? `（已从 ${Array.from(new Set(pulledFrom.map((p) => p.fieldName))).join('、')} 调拨 ${pulledFrom.reduce((n, p) => n + p.qty, 0)} 株）`
        : '';
      if (!next.plans.length) {
        setDoneFields(new Set());
        setView('actual');
        patchViewPrefs(getStorage(), { view: 'actual', sideTab: 'overview' });
        setSideTab('overview');
        notify(`「${field.name}」已生效，全园重排全部完成${pullNote}`);
      } else {
        notify(`「${field.name}」已生效${pullNote}`);
      }
    } catch (err) {
      ownStepSaveRef.current = null;
      notify(err instanceof Error && err.message ? err.message : '确认此田失败');
    }
  };

  const handleUndoLastConfirm = async () => {
    if (busy || sessionUndo.length === 0) return;
    const last = sessionUndo[sessionUndo.length - 1]!;
    ownStepSaveRef.current = last.prevSave;
    const ok = await props.commit(last.prevSave);
    if (!ok) {
      ownStepSaveRef.current = null;
      return;
    }
    setSessionUndo((prev) => prev.slice(0, -1));
    setView(last.prevSave.plans[0]?.phase === 'daily' ? 'diff' : 'plan');
    setSideTab('adjust');
    notify(`已撤销：${last.label}`);
  };

  const handleConfirmAllRemaining = async () => {
    if (!plan || busy || steps.length === 0) return;
    const addN = steps.filter((st) => st.kind === 'add').length;
    const moveN = steps.filter((st) => st.kind === 'move').length;
    const remN = steps.filter((st) => st.kind === 'remove').length;
    const label = plan.phase === 'initial' ? '全园重排' : '今日微调';
    const msg = `确认一次性应用剩余 ${steps.length} 步（${label}）？\n新增 ${addN} 株，移动 ${moveN} 株，回收 ${remN} 株。\n执行前会自动在历史快照中留一份备份。`;
    if (!window.confirm(msg)) return;
    try {
      let ok = false;
      if (plan.phase === 'initial') {
        ok = await executeRecommendation(s, () => true, props.commit);
      } else {
        const prepared = sessionBackedUpRef.current ? s : backupInitial(s);
        const next = confirmPlan(prepared);
        ok = await props.commit(next);
      }
      if (!ok) return;
      setDoneFields(new Set());
      setSessionUndo([]);
      sessionBackedUpRef.current = false;
      setView('actual');
      patchViewPrefs(getStorage(), { view: 'actual', sideTab: 'overview' });
      setSideTab('overview');
      notify(plan.phase === 'initial' ? '全园新摆法已生效并存档' : '今日微调已全部确认生效');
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
    const nextGarden: Garden = {
      ...g,
      formation: formationOverride ?? activeFormation,
      target: g.mode === 'target' ? target : g.target,
    };
    if (targets === undefined) delete nextGarden.targets;
    else nextGarden.targets = targets;
    setFormationOpen(false);
    awaitDailyEmptyNotifyRef.current = phase === 'daily';
    setView(phase === 'daily' ? 'diff' : 'plan');
    generate({ ...changed(s, nextGarden), selected: 0, checked: [] }, phase);
  };

  const handleFormationChange = (next: Formation) => {
    if (next === activeFormation) return;
    commitGarden({ formation: next });
    notify(`已切换阵型：${formationCardOf(next).name}`);
  };

  const focusStep = (step: Step | undefined, side: 'from' | 'to' = 'to') => {
    if (!step) return;
    const key = side === 'from'
      ? (step.from ?? step.to ?? '')
      : (step.kind === 'remove' ? (step.from ?? '') : (step.to ?? step.from ?? ''));
    const owner = fieldAtCoord(g.fields, key);
    if (owner) selectField(owner.id);
    setPos(key);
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

  const hasPendingPlan = Boolean(plan && steps.length > 0);
  const firstPendingFieldId = fieldBlocks.find((b) => !doneFields.has(b.fieldId))?.fieldId
    ?? fieldBlocks[0]?.fieldId
    ?? g.fields[0]?.id
    ?? null;
  const firstFieldName = g.fields.find((f) => f.id === firstPendingFieldId)?.name ?? '第 1 块农田';
  const tourSteps = useMemo(
    () => buildTourSteps(hasPendingPlan, firstFieldName, tourPanTried),
    [hasPendingPlan, firstFieldName, tourPanTried],
  );

  // 清除重看标记；首次新开园且无在田花、生成方案后自动启动一次引导
  useEffect(() => {
    const st = getStorage();
    if (isTourReplayRequested(st)) {
      clearTourReplay(st);
      if (g.fields.length > 0) setTourStep(0);
    } else if (
      tourStep === null &&
      !isTourDone(st) &&
      g.fields.length > 0 &&
      Object.keys(g.layout).length === 0 &&
      hasPendingPlan
    ) {
      setTourStep(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasPendingPlan, g.fields.length]);

  // 引导联动：第 1 步定位第一块待摆田（判定热力）→ 第 2 步全园总览（等待玩家自己点田）→ 第 3 步保留玩家自己选中的田
  useEffect(() => {
    if (tourStep === null) return;
    if (tourStep === 0 && firstPendingFieldId) {
      selectField(firstPendingFieldId, false);
      setInspectorMode('heat');
    } else if (tourStep === 1) {
      setTourPanTried(false);
      setEditToolsOpen(false);
      selectField(null, false);
    } else if (tourStep >= 2) {
      if (focusedFieldId === null && firstPendingFieldId) {
        selectField(firstPendingFieldId, false);
      }
      setInspectorMode('flowers');
      if (tourStep === 2 && hasPendingPlan) setSideTab('adjust');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tourStep]);

  const finishTour = () => {
    markTourDone(getStorage());
    setTourStep(null);
    setInspectorMode('flowers');
    patchViewPrefs(getStorage(), { focusedFieldId, inspectorMode: 'flowers' });
  };

  const advanceTour = () => {
    if (tourStep === null) return;
    if (tourStep >= tourSteps.length - 1) finishTour();
    else setTourStep(tourStep + 1);
  };

  const focusedField = focusedFieldId
    ? g.fields.find((f) => f.id === focusedFieldId) ?? null
    : null;
  const focusedIdx = focusedField ? g.fields.findIndex((f) => f.id === focusedField.id) : -1;
  const showInspector = Boolean(focusedField && drawer !== 'region');

  const activeDrawerField = g.fields.find((f) => f.id === drawerFieldId) ?? g.fields[0];
  const filteredDrawerFields = useMemo(() => {
    const q = drawerFieldQuery.trim().toLowerCase();
    if (!q) return g.fields;
    return g.fields.filter((f) => f.name.toLowerCase().includes(q));
  }, [g.fields, drawerFieldQuery]);
  const pickerFields = useMemo(() => {
    const q = fieldPickerQuery.trim().toLowerCase();
    if (!q) return g.fields;
    return g.fields.filter((f) => f.name.toLowerCase().includes(q));
  }, [g.fields, fieldPickerQuery]);

  const patchField = (fieldId: string, patch: Partial<Garden['fields'][number]>) => {
    commitGarden({
      fields: g.fields.map((f) => (f.id === fieldId ? { ...f, ...patch } : f)),
    });
  };
  const patchFieldPolicy = (fieldId: string, patch: Partial<Policy>) => {
    commitGarden({
      fields: g.fields.map((f) => {
        if (f.id !== fieldId) return f;
        const base = policyFor(g, f);
        return { ...f, policy: { ...base, ...patch } };
      }),
    });
  };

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

      {/* 中 · 我的农田（唯一画布 + 单行顶栏 + 单页签手账栏） */}
      <section className="pfwt-stage-card" aria-label="我的农田">
        <header className="pfwt-stage-head">
          <div className="pfwt-stage-left">
            {g.fields.length > 1 && (
              <div className="pfwt-field-combo" role="group" aria-label="切换农田">
                <div className="pfwt-picker-wrap">
                  <button
                    type="button"
                    className={`pfwt-picker-trigger${focusedField ? ' is-active' : ''}`}
                    aria-expanded={fieldPickerOpen}
                    onClick={() => {
                      setFieldPickerOpen((v) => !v);
                      setMoreMenuOpen(false);
                    }}
                  >
                    <span>{focusedField ? focusedField.name : '全园总览'}</span>
                    <ChevronDown size={14} />
                  </button>
                  {fieldPickerOpen && (
                    <>
                      <div className="pfwt-picker-backdrop" onClick={() => setFieldPickerOpen(false)} />
                      <div className="pfwt-picker-pop" role="listbox" aria-label="选择单块农田">
                        {g.fields.length > 5 && (
                          <label className="pfwt-picker-search">
                            <Search size={13} />
                            <input
                              type="search"
                              value={fieldPickerQuery}
                              onChange={(e) => setFieldPickerQuery(e.target.value)}
                              placeholder="搜索田名…"
                            />
                          </label>
                        )}
                        <div className="pfwt-picker-list">
                          <button
                            type="button"
                            className={`pfwt-picker-item${focusedFieldId === null ? ' is-active' : ''}`}
                            onClick={() => {
                              selectField(null);
                              setFieldPickerOpen(false);
                            }}
                          >
                            <strong>全园总览</strong>
                            <small>共 {g.fields.length} 块</small>
                          </button>
                          {pickerFields.map((f) => {
                            const isDone = doneFields.has(f.id);
                            const isCur = focusedFieldId === f.id;
                            const blk = fieldBlocks.find((b) => b.fieldId === f.id);
                            return (
                              <button
                                key={f.id}
                                type="button"
                                className={`pfwt-picker-item${isCur ? ' is-active' : ''}`}
                                onClick={() => {
                                  selectField(f.id);
                                  setFieldPickerOpen(false);
                                }}
                              >
                                <strong>{f.name}</strong>
                                <small>
                                  {blk?.species[0] ? `${blk.species[0]} · ` : ''}{f.w}×{f.h}
                                </small>
                                {isDone && <Check size={13} className="pfwt-picker-check" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}
                </div>
                <div className="pfwt-nav-arrows">
                  <button
                    type="button"
                    aria-label="上一块农田"
                    title="上一块农田"
                    onClick={() => {
                      const idx = focusedIdx >= 0 ? (focusedIdx - 1 + g.fields.length) % g.fields.length : g.fields.length - 1;
                      selectField(g.fields[idx]?.id ?? null);
                    }}
                  >
                    <ArrowLeft size={13} />
                  </button>
                  <button
                    type="button"
                    aria-label="下一块农田"
                    title="下一块农田"
                    onClick={() => {
                      const idx = focusedIdx >= 0 ? (focusedIdx + 1) % g.fields.length : 0;
                      selectField(g.fields[idx]?.id ?? null);
                    }}
                  >
                    <ArrowRight size={13} />
                  </button>
                </div>
                <button
                  type="button"
                  className={`pfwt-home-btn${focusedFieldId === null ? ' is-active' : ''}`}
                  aria-label="返回全园总览"
                  title={focusedFieldId === null ? '当前已在全园总览' : '返回全园总览'}
                  onClick={() => selectField(null)}
                >
                  <Home size={14} />
                </button>
              </div>
            )}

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
            {activeView === 'diff' && (
              <label className="pfwt-only-check">
                <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />
                仅改动
              </label>
            )}
          </div>

          <div className="pfwt-stage-actions">
            <button
              type="button"
              className="primary pfwt-btn-primary"
              disabled={busy}
              onClick={() => handleGenerate('daily')}
            >
              <Sparkles size={14} />
              {busy ? '规划中…' : '今日微调'}
            </button>

            <div className="pfwt-more-wrap">
              <button
                type="button"
                className={`pfwt-btn-stone${moreMenuOpen ? ' is-open' : ''}`}
                aria-expanded={moreMenuOpen}
                onClick={() => {
                  setMoreMenuOpen((v) => !v);
                  setFieldPickerOpen(false);
                }}
              >
                <span>更多</span>
                <ChevronDown size={14} />
              </button>
              {moreMenuOpen && (
                <>
                  <div className="pfwt-picker-backdrop" onClick={() => setMoreMenuOpen(false)} />
                  <div className="pfwt-more-menu" role="menu" aria-label="更多农田操作">
                    <button
                      type="button"
                      role="menuitem"
                      className="pfwt-more-item"
                      disabled={busy}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        handleGenerate('initial');
                      }}
                    >
                      <RefreshCw size={14} className={busy ? 'pf-spin' : undefined} />
                      <span>全园重排</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pfwt-more-item"
                      disabled={busy}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setFormationOpen(true);
                      }}
                    >
                      <LayoutGrid size={14} />
                      <span>切换阵型（{activeFormationCard.shortName}）</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pfwt-more-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setDrawer(drawer === 'settings' ? null : 'settings');
                      }}
                    >
                      <SlidersHorizontal size={14} />
                      <span>地块与规则</span>
                    </button>
                    <div className="pfwt-more-sep" />
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={editToolsOpen}
                      className="pfwt-more-item"
                      onClick={() => {
                        const next = !editToolsOpen;
                        setMoreMenuOpen(false);
                        setEditToolsOpen(next);
                        if (next) {
                          if (focusedFieldId !== null) selectField(null);
                          if (activeView !== 'actual') {
                            setView('actual');
                            patchViewPrefs(getStorage(), { view: 'actual' });
                          }
                        }
                      }}
                    >
                      <Pencil size={14} />
                      <span>手动编辑花田</span>
                      {editToolsOpen && <Check size={14} className="pfwt-more-check" />}
                    </button>
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={showBorders}
                      className="pfwt-more-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setShowBorders((v) => !v);
                      }}
                    >
                      <span className="pfwt-more-dot" aria-hidden="true" />
                      <span>显示配对线</span>
                      {showBorders && <Check size={14} className="pfwt-more-check" />}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </header>

        <div className="pfwt-work">
          <div className="pfwt-map-col" data-tour="map-stage">
            {showInspector && focusedField ? (
              <FieldInspector
                garden={g}
                field={focusedField}
                layout={detailLayout}
                view={activeView}
                actualLayout={g.layout}
                mode={inspectorMode}
                onModeChange={changeInspectorMode}
                showBack={g.fields.length > 1}
                onBack={() => {
                  selectField(null);
                  if (tourStep === 0) setTourStep(1);
                }}
                selectedPos={pos}
                onSelectCell={setPos}
                done={plan?.phase === 'initial' ? (fieldBlocks.find((b) => b.fieldId === focusedField.id)?.pendingCells ?? 0) === 0 : undefined}
                onToggleDone={plan?.phase === 'initial' ? () => {
                  const blk = fieldBlocks.find((b) => b.fieldId === focusedField.id);
                  if (blk && blk.pendingCells > 0) void handleConfirmFieldBlock(focusedField.id);
                  else toggleDoneField(focusedField.id);
                } : undefined}
                fieldPositionLabel={g.fields.length > 1 ? `${focusedIdx + 1}/${g.fields.length}` : undefined}
                onPrevField={
                  g.fields.length > 1 && g.fields.length <= 6
                    ? () => {
                        const idx = (focusedIdx - 1 + g.fields.length) % g.fields.length;
                        selectField(g.fields[idx]?.id ?? null);
                      }
                    : undefined
                }
                onNextField={
                  g.fields.length > 1 && g.fields.length <= 6
                    ? () => {
                        const idx = (focusedIdx + 1) % g.fields.length;
                        selectField(g.fields[idx]?.id ?? null);
                      }
                    : undefined
                }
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
                onFocusField={(fid) => {
                  selectField(fid);
                  if (tourStep === 1) setTourStep(2);
                }}
                editToolsOpen={editToolsOpen}
                onCloseEditTools={() => setEditToolsOpen(false)}
                onCameraInteract={() => {
                  if (tourStep === 1) setTourPanTried(true);
                }}
                savedCamera={savedOverviewCamera}
                onCameraChange={(cam) => {
                  savedOverviewCamera = cam;
                }}
              />
            )}

            {pos && hasPendingPlan && sideTab === 'adjust' && (
              <div className="pfwt-cell-float" role="status" aria-live="polite">
                {selectedPlant ? (
                  <>
                    <Bloom id={selectedPlant.id} size={26} />
                    <div className="pfwt-cf-body">
                      <strong>
                        {selectedPlant.id}
                        <em>{stages[selectedPlant.stage]}</em>
                        <small>{localCoordLabel(g, pos)}</small>
                      </strong>
                      <span>{selectedFlowerStatus}</span>
                    </div>
                  </>
                ) : selectedSpawnInfo && selectedSpawnInfo.predictions.length > 0 ? (
                  <>
                    <div className="pfwt-cf-body">
                      <strong>
                        可出苗空位
                        <small>{localCoordLabel(g, pos)}</small>
                      </strong>
                      <div className="pfwt-cf-preds">
                        {selectedSpawnInfo.predictions.slice(0, 4).map((pr, idx) => (
                          <span key={`${pr.child}-${idx}`} className="pfwt-cf-chip">
                            <Bloom id={pr.child} size={15} />
                            {pr.child}
                            {pr.pending && <em>待开</em>}
                          </span>
                        ))}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="pfwt-cf-body">
                    <strong>
                      空地
                      <small>{localCoordLabel(g, pos)}</small>
                    </strong>
                    <span>{cellSteps.length > 0 ? localStepText(g, cellSteps[0]!) : '当前无植物'}</span>
                  </div>
                )}
                <button
                  type="button"
                  className="pfwt-mini-x"
                  aria-label="关闭选中提示"
                  onClick={() => setPos('')}
                >
                  <X size={12} />
                </button>
              </div>
            )}
          </div>

          <aside className="pfwt-side" aria-label="农田手账" data-tour="side-panel">
            <div className="pfwt-side-switch" role="tablist" aria-label="侧栏切换">
              {plan && steps.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={sideTab === 'adjust'}
                  onClick={() => changeSideTab('adjust')}
                >
                  待办 ({steps.length})
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'overview' || (sideTab === 'adjust' && !(plan && steps.length > 0))}
                onClick={() => changeSideTab('overview')}
              >
                进度
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'targets'}
                onClick={() => changeSideTab('targets')}
              >
                目标
              </button>
            </div>

            <div className="pfwt-side-scroll">
              {sideTab === 'targets' ? (
                <>
                  <section className="pfwt-box">
                    <div className="pfwt-box-head">
                      <h2>
                        <Target size={15} />
                        明天有望出
                      </h2>
                      <span className="pfwt-tag-muted">
                        {tomorrowTargets.filter((t) => !t.unlocked).length} 种未收
                      </span>
                    </div>
                    {tomorrowTargets.length > 0 ? (
                      <>
                        <p className="pfwt-target-summary">
                          正在冲 <b>{tomorrowTargets.filter((t) => !t.unlocked).length}</b> 种未解锁花 · 共{' '}
                          <b>{actualReport.groups.length}</b> 组
                          {actualReport.pending.length > 0 ? ` · 待开 ${actualReport.pending.length} 组` : ''}
                        </p>
                        <ul className="pfwt-side-tasks">
                          {tomorrowTargets.map((item) => {
                            const fldId = [...item.fieldIds][0];
                            return (
                              <li key={item.id}>
                                <button
                                  type="button"
                                  className={`pfwt-target-btn${!item.unlocked ? ' is-new' : ''}`}
                                  onClick={() => {
                                    if (fldId) selectField(fldId);
                                    if (item.samplePos) setPos(item.samplePos);
                                    setView('actual');
                                  }}
                                >
                                  <span className={`pfwt-bloom-chip${item.q === 'gold' ? ' is-gold' : item.q === 'purple' ? ' is-purple' : ''}`}>
                                    <Bloom id={item.id} size={26} />
                                  </span>
                                  <div className="pfwt-task-body">
                                    <div className="pfwt-task-line">
                                      <strong>{item.id}</strong>
                                      <span className="pfwt-target-badges">
                                        {(item.q === 'gold' || item.q === 'purple' || item.q === 'blue') && (
                                          <em className={`pfwt-q is-${item.q}`}>
                                            {item.q === 'gold' ? '金' : item.q === 'purple' ? '紫' : '蓝'}
                                          </em>
                                        )}
                                        <em className={`pfwt-q${item.unlocked ? ' is-muted' : ' is-gold'}`}>
                                          {item.unlocked ? '已收' : '未收'}
                                        </em>
                                      </span>
                                    </div>
                                    <div className="pfwt-task-meta">
                                      <small>
                                        {item.curCount > 0 ? `正在杂交 ${item.curCount} 组` : '等待开花'}
                                        {item.pendCount > 0 && item.curCount > 0 ? ` · 待开 ${item.pendCount} 组` : item.pendCount > 0 ? `（${item.pendCount} 组）` : ''}
                                      </small>
                                      {item.fieldNames.length > 0 && (
                                        <span className="pfwt-target-field">
                                          {item.fieldNames[0]}{item.fieldNames.length > 1 ? ` 等${item.fieldNames.length}田` : ''}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </>
                    ) : (
                      <p className="pfwt-empty">当前田里还没有正在杂交的组合，点「今日微调」看看吧。</p>
                    )}
                  </section>

                  {unstartedTargets.length > 0 && (
                    <section className="pfwt-box">
                      <button
                        type="button"
                        className="pfwt-fold-head"
                        aria-expanded={unstartedOpen}
                        onClick={() => setUnstartedOpen((v) => !v)}
                      >
                        <span>暂未开跑的未解锁花（{unstartedTargets.length} 种）</span>
                        <ChevronDown size={15} className={unstartedOpen ? 'is-open' : undefined} />
                      </button>
                      {unstartedOpen && (
                        <ul className="pfwt-side-tasks">
                          {unstartedTargets.map((item) => {
                            const q = quality(item.id);
                            return (
                              <li key={item.id} className="pfwt-unstarted-row">
                                <span className={`pfwt-bloom-chip${q === 'gold' ? ' is-gold' : q === 'purple' ? ' is-purple' : ''}`}>
                                  <Bloom id={item.id} size={22} />
                                </span>
                                <div className="pfwt-task-body">
                                  <div className="pfwt-task-line">
                                    <strong>{item.id}</strong>
                                    <span>{item.recipeText}</span>
                                  </div>
                                  {item.missing.length > 0 && (
                                    <em className="pfwt-miss-pill">缺：{item.missing.join('、')}</em>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </section>
                  )}
                </>
              ) : plan && steps.length > 0 && sideTab === 'adjust' ? (
                <>
                  <section className="pfwt-box">
                    <div className="pfwt-box-head">
                      <h2>{plan.phase === 'initial' ? '全园新摆法' : '今日微调建议'}</h2>
                      {planFormationCard && (
                        <span className="pfwt-tag-muted">{planFormationCard.shortName}</span>
                      )}
                    </div>
                    {plan.warnings.filter(w => w.includes('暂留背包')).map(w =>
                      <p key={w} className="pfwt-shelf-note">{w}</p>)}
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
                        <b>
                          {viewReport.groups.length} 组
                          {planGainSummary && planGainSummary.groupDelta > 0 && (
                            <em className="pfwt-gain-up"> +{planGainSummary.groupDelta}</em>
                          )}
                        </b>
                      </div>
                      <div>
                        <span>待开花</span>
                        <b>
                          {viewReport.pending.length} 组
                          {planGainSummary && planGainSummary.pendingDelta > 0 && (
                            <em className="pfwt-gain-up"> +{planGainSummary.pendingDelta}</em>
                          )}
                        </b>
                      </div>
                      <div>
                        <span>生花位</span>
                        <b>{plan.summary?.spawnSpaces ?? viewReport.metrics.spaces} 格</b>
                      </div>
                    </div>
                    {planGainSummary && (
                      <div className="pfwt-gain-box">
                        <p className="pfwt-gain-note">本次变动：{planGainSummary.text}</p>
                        {planGainSummary.byChildDelta.length > 0 && (
                          <div className="pfwt-gain-chips">
                            {planGainSummary.byChildDelta.map((it) => (
                              <span key={it.id} className={`pfwt-gain-chip${!it.unlocked ? ' is-new' : ''}`}>
                                <Bloom id={it.id} size={14} />
                                {shortFlowerName(it.id)}{speciesOf(it.id).slice(0, 2)} +{it.delta}组
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </section>

                  {plan.phase === 'daily' ? (
                    <section className="pfwt-box">
                      <div className="pfwt-box-head">
                        <h2>待确认 {steps.length} 步</h2>
                        {sessionUndo.length > 0 && (
                          <span className="pfwt-tag-muted">已确认 {sessionUndo.length} 步</span>
                        )}
                      </div>
                      <ul className="pfwt-step-list">
                        {steps.map((st, idx) => {
                          const act = st.kind === 'add' ? '新增' : st.kind === 'remove' ? '移除' : '移动';
                          const fromF = st.kind === 'move' ? fieldAtCoord(g.fields, st.from) : undefined;
                          const toF = st.kind === 'move' ? fieldAtCoord(g.fields, st.to) : undefined;
                          const crossField = Boolean(fromF && toF && fromF.id !== toF.id);
                          const isActive = Boolean(
                            pos && (pos === st.to || pos === st.from),
                          );
                          return (
                            <li key={`${st.kind}-${st.from ?? ''}-${st.to ?? ''}-${idx}`} className={`pfwt-step-card${isActive ? ' is-active' : ''}`}>
                              <button
                                type="button"
                                className="pfwt-step-main"
                                onClick={() => focusStep(st)}
                              >
                                <div className="pfwt-step-top">
                                  <span className={`pfwt-act is-${act}`}>{act}</span>
                                  <Bloom id={st.plant.id} size={18} />
                                  <strong>
                                    {st.plant.id}
                                    {st.plant.stage === 'bud' && <em className="pfwt-step-bud">苞</em>}
                                  </strong>
                                </div>
                                <span className="pfwt-step-where">{stepCoordsLabel(g, st)}</span>
                              </button>
                              <div className="pfwt-step-ops">
                                {crossField && (
                                  <div className="pfwt-step-jump">
                                    <button type="button" onClick={() => focusStep(st, 'from')}>看起点</button>
                                    <button type="button" onClick={() => focusStep(st, 'to')}>看终点</button>
                                  </div>
                                )}
                                <button
                                  type="button"
                                  className="pfwt-step-confirm"
                                  disabled={busy}
                                  onClick={() => void handleConfirmSingleStep(idx)}
                                >
                                  确认
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  ) : (
                    <section className="pfwt-box">
                      <div className="pfwt-box-head">
                        <h2>逐田确认</h2>
                        <span className="pfwt-tag-muted">
                          {fieldBlocks.filter((b) => b.pendingCells === 0).length}/{fieldBlocks.length} 块
                        </span>
                      </div>
                      <ul className="pfwt-block-list">
                        {fieldBlocks.map((blk) => {
                          const done = blk.pendingCells === 0;
                          return (
                            <li key={blk.fieldId} className={`pfwt-block-card${done ? ' is-done' : ''}`}>
                              <button
                                type="button"
                                className="pfwt-block-main"
                                onClick={() => {
                                  selectField(blk.fieldId);
                                  setPos(blk.focusKey);
                                  setView('plan');
                                  patchViewPrefs(getStorage(), { view: 'plan' });
                                }}
                              >
                                <div className="pfwt-block-title">
                                  <strong>
                                    {blk.name}
                                    {blk.species.length > 0 && ` · ${blk.species.slice(0, 2).join('/')}`}
                                  </strong>
                                  <span className="pfwt-block-detail-cta">看大图</span>
                                </div>
                                {blk.targetChildren.length > 0 && (
                                  <div className="pfwt-block-goal">
                                    培育：{blk.targetChildren.slice(0, 3).join('、')}
                                    {blk.targetChildren.length > 3 ? ` 等${blk.targetChildren.length}种` : ''}
                                  </div>
                                )}
                                {blk.pulledHint && !done && (
                                  <div className="pfwt-block-pull">{blk.pulledHint}</div>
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
                              <button
                                type="button"
                                className={`pfwt-block-apply${done ? ' is-done' : ''}`}
                                disabled={busy || done}
                                onClick={() => void handleConfirmFieldBlock(blk.fieldId)}
                              >
                                {done ? (
                                  <>
                                    <Check size={13} />
                                    <span>已生效</span>
                                  </>
                                ) : (
                                  <span>确认此田</span>
                                )}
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
                      <p className="pfwt-shelf-note">终点花仍有生产价值，金花花苞优先安排安全育苗位。</p>
                      <ul className="pfwt-shelf-list">
                        {terminalShelf.map((item) => {
                          const q = quality(item.id);
                          return (
                            <li key={`${item.id}-${item.stage}`}>
                              <span className={`pfwt-mini-bloom${q === 'gold' ? ' is-gold' : q === 'purple' ? ' is-purple' : ''}`}>
                                <Bloom id={item.id} size={20} />
                              </span>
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
                            <span>现有库存可安全补种</span>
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
                      {selectedPlant ? (
                        <p className="pfwt-detail-note">{selectedFlowerStatus}</p>
                      ) : selectedSpawnInfo && selectedSpawnInfo.predictions.length > 0 ? (
                        <div className="pfwt-cf-preds">
                          {selectedSpawnInfo.predictions.slice(0, 6).map((pr, idx) => (
                            <span key={`${pr.child}-${idx}`} className="pfwt-cf-chip">
                              <Bloom id={pr.child} size={15} />
                              {pr.child}
                              {pr.pending && <em>待开</em>}
                            </span>
                          ))}
                        </div>
                      ) : null}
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
                    <p className="pfwt-farm-subline">
                      在田 <b>{Object.keys(g.layout).length}</b> 株 · 杂交{' '}
                      <b>{actualReport.groups.length}</b> 组 · 待开{' '}
                      <b>{actualReport.pending.length}</b> 组
                    </p>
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
                              <span className={`pfwt-mini-bloom${q === 'gold' ? ' is-gold' : q === 'purple' ? ' is-purple' : ''}`}>
                                <Bloom id={item.id} size={18} />
                              </span>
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
                    {sessionUndo.length > 0 ? '结束剩余' : '收起'}
                  </button>
                  {sessionUndo.length > 0 && (
                    <button
                      type="button"
                      className="pfwt-undo-btn"
                      disabled={busy}
                      onClick={() => void handleUndoLastConfirm()}
                      title={`撤销：${sessionUndo[sessionUndo.length - 1]?.label ?? ''}`}
                    >
                      <Undo2 size={14} />
                      <span>撤销</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="pfwt-confirm-all-link"
                    disabled={busy}
                    onClick={() => void handleConfirmAllRemaining()}
                  >
                    确认剩余全部
                  </button>
                </div>
              </footer>
            )}
          </aside>
        </div>
      </section>

      {/* 地块与规则抽屉（3 页签清爽重构） */}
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

            <div className="pfwt-dtabs" role="tablist" aria-label="设置分类">
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'fields'}
                onClick={() => setDrawerTab('fields')}
              >
                地块管理（{g.fields.length}）
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'rules'}
                onClick={() => setDrawerTab('rules')}
              >
                繁育规则
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'diag'}
                onClick={() => setDrawerTab('diag')}
              >
                农田体检
              </button>
            </div>

            <div className="pfwt-drawer-body">
              {drawerTab === 'fields' && (
                <>
                  <section className="pfwt-dsec">
                    <div className="pfwt-drow">
                      <h3>选择地块</h3>
                      <button
                        type="button"
                        className="pfwt-btn-stone"
                        onClick={() => setDrawer('region')}
                      >
                        增删/扩建地块
                      </button>
                    </div>
                    {g.fields.length > 5 && (
                      <label className="pfwt-picker-search">
                        <Search size={13} />
                        <input
                          type="search"
                          value={drawerFieldQuery}
                          onChange={(e) => setDrawerFieldQuery(e.target.value)}
                          placeholder="搜索田名…"
                        />
                      </label>
                    )}
                    <ul className="pfwt-dfield-list">
                      {filteredDrawerFields.map((f) => {
                        const selected = activeDrawerField?.id === f.id;
                        return (
                          <li key={f.id} className={selected ? 'is-selected' : undefined}>
                            <button
                              type="button"
                              className="pfwt-dfield-main"
                              onClick={() => setDrawerFieldId(f.id)}
                            >
                              <strong>{f.name}</strong>
                              <small>{f.w}×{f.h}</small>
                            </button>
                            <button
                              type="button"
                              className={`pfwt-dfield-lock${f.locked ? ' is-locked' : ''}`}
                              aria-label={f.locked ? `解锁 ${f.name}` : `锁定 ${f.name}`}
                              title={f.locked ? '已锁定，规划不会动此田' : '点击锁定整块田'}
                              onClick={() => patchField(f.id, { locked: !f.locked })}
                            >
                              {f.locked ? <Lock size={13} /> : <LockOpen size={13} />}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>

                  {activeDrawerField && (() => {
                    const pol = policyFor(g, activeDrawerField);
                    const isSpecific = pol.allowed.length > 0;
                    const restrictMode: 'auto' | 'single' | 'only' = isSpecific
                      ? 'only'
                      : activeDrawerField.policy?.mix === false
                        ? 'single'
                        : 'auto';
                    return (
                      <section className="pfwt-dsec">
                        <h3>当前地块 · {activeDrawerField.name}</h3>
                        <label className="pfwt-field">
                          <span>名称</span>
                          <input
                            key={activeDrawerField.id}
                            type="text"
                            defaultValue={activeDrawerField.name}
                            onBlur={(e) => {
                              const nextName = e.target.value.trim();
                              if (nextName && nextName !== activeDrawerField.name) {
                                patchField(activeDrawerField.id, { name: nextName });
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') e.currentTarget.blur();
                            }}
                          />
                        </label>

                        <div className="pfwt-field">
                          <span>用途</span>
                          <div className="pfwt-dchips">
                            {(
                              [
                                ['breed', '正常繁育'],
                                ['nursery', '育苗养花苞'],
                                ['reserve', '备用存放'],
                              ] as const
                            ).map(([roleVal, roleLabel]) => (
                              <button
                                key={roleVal}
                                type="button"
                                className={pol.role === roleVal ? 'is-on' : undefined}
                                onClick={() => patchFieldPolicy(activeDrawerField.id, { role: roleVal })}
                              >
                                {roleLabel}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="pfwt-field">
                          <span>种植限制</span>
                          <div className="pfwt-dchips">
                            <button
                              type="button"
                              className={restrictMode === 'auto' ? 'is-on' : undefined}
                              onClick={() => patchFieldPolicy(activeDrawerField.id, { mix: true, allowed: [] })}
                            >
                              自动（可分区混种）
                            </button>
                            <button
                              type="button"
                              className={restrictMode === 'single' ? 'is-on' : undefined}
                              onClick={() => patchFieldPolicy(activeDrawerField.id, { mix: false, allowed: [] })}
                            >
                              单品种专用
                            </button>
                            <button
                              type="button"
                              className={restrictMode === 'only' ? 'is-on' : undefined}
                              onClick={() =>
                                patchFieldPolicy(activeDrawerField.id, {
                                  mix: false,
                                  allowed: pol.allowed.length > 0 ? pol.allowed : [SPECIES_LIST[0]!],
                                })
                              }
                            >
                              只种指定品种
                            </button>
                          </div>
                          {restrictMode === 'only' && (
                            <div className="pfwt-dchips pfwt-species-wrap">
                              {SPECIES_LIST.map((sp) => {
                                const on = pol.allowed.includes(sp);
                                return (
                                  <button
                                    key={sp}
                                    type="button"
                                    className={on ? 'is-on' : undefined}
                                    onClick={() => {
                                      const next = on
                                        ? pol.allowed.filter((x) => x !== sp)
                                        : [...pol.allowed, sp];
                                      patchFieldPolicy(activeDrawerField.id, { allowed: next });
                                    }}
                                  >
                                    {sp}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>

                        <div className="pfwt-field">
                          <span>外围边界</span>
                          <div className="pfwt-dchips">
                            {(
                              [
                                ['closed', '封闭边界'],
                                ['open_grass', '开放草地（边缘出苗）'],
                              ] as const
                            ).map(([bv, bl]) => (
                              <button
                                key={bv}
                                type="button"
                                className={(activeDrawerField.boundary ?? 'closed') === bv ? 'is-on' : undefined}
                                onClick={() => patchField(activeDrawerField.id, { boundary: bv as BoundaryMode })}
                              >
                                {bl}
                              </button>
                            ))}
                          </div>
                        </div>

                        <details className="pfwt-targets">
                          <summary>更多单田参数（高级）</summary>
                          <div className="pfwt-adv-body">
                            <label className="pfwt-field">
                              <span>单田阵型模板</span>
                              <select
                                value={pol.template}
                                onChange={(e) => patchFieldPolicy(activeDrawerField.id, { template: e.target.value as Template })}
                              >
                                {ADVANCED_TEMPLATES.map((opt) => (
                                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                              </select>
                            </label>
                            <label className="pfwt-check">
                              <input
                                type="checkbox"
                                checked={pol.purposeLocked}
                                onChange={(e) => patchFieldPolicy(activeDrawerField.id, { purposeLocked: e.target.checked })}
                              />
                              <span>锁定当前用途不被覆盖</span>
                            </label>
                            <label className="pfwt-check">
                              <input
                                type="checkbox"
                                checked={pol.gap === 1}
                                onChange={(e) => patchFieldPolicy(activeDrawerField.id, { gap: e.target.checked ? 1 : 0 })}
                              />
                              <span>末列留 1 列隔离空地</span>
                            </label>
                          </div>
                        </details>
                      </section>
                    );
                  })()}
                </>
              )}

              {drawerTab === 'rules' && (
                <section className="pfwt-dsec">
                  <h3>培育方向</h3>
                  <div className="pfwt-mode-cards">
                    {PRIMARY_MODES.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className={`pfwt-mode-card${g.mode === m.id ? ' is-on' : ''}`}
                        onClick={() => commitGarden({ mode: m.id })}
                      >
                        <strong>{m.title}</strong>
                        <span>{m.desc}</span>
                      </button>
                    ))}
                  </div>

                  <details className="pfwt-targets" open={EXTRA_MODES.includes(g.mode)}>
                    <summary>更多培育方向</summary>
                    <div className="pfwt-dchips pfwt-species-wrap">
                      {EXTRA_MODES.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={g.mode === m ? 'is-on' : undefined}
                          onClick={() => commitGarden({ mode: m })}
                        >
                          {modes[m]}
                        </button>
                      ))}
                    </div>
                  </details>

                  {g.mode === 'balanced' && (
                    <label className="pfwt-field">
                      <span>每种未完成花争取组数：{goalGroups} 组</span>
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
                    <details className="pfwt-targets" open>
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
              )}

              {drawerTab === 'diag' && (
                <section className="pfwt-dsec">
                  <h3>当前农田体检</h3>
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
                </section>
              )}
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

      {tourStep !== null && (
        <TourOverlay
          steps={tourSteps}
          stepIndex={tourStep}
          onNext={advanceTour}
          onSkip={finishTour}
        />
      )}
    </div>
  );
}
