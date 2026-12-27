// @ts-ignore Vite 负责注入全局 CSS
import './styles.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AlertTriangle,
  BookOpen,
  CalendarDays,
  CheckCircle2,
  Info,
  Loader2,
  Package,
  RefreshCw,
  Settings as SettingsIcon,
  Sprout,
} from 'lucide-react';
import { backupInitial, dailyRemainingBudget, gardenKey, load, save } from './store';
import { today } from './data';
import { Bloom } from './ui';
import type { Page, Props } from './ui';
import type { Garden, Phase, Plan, Save } from './model';
import { Planner } from './Planner';
import { Stock, Daily } from './Records';
import { Album, Recipes, History, Settings } from './Library';
import { More } from './More';
import { OnboardingWizard } from './OnboardingWizard';

const NAV_ITEMS = [
  { page: 'home' as Page, label: '问田', icon: Sprout, matches: ['home', 'planner', 'daily'] as Page[] },
  { page: 'stock' as Page, label: '背包', icon: Package, matches: ['stock'] as Page[] },
  { page: 'album' as Page, label: '万象收藏', icon: BookOpen, matches: ['album', 'recipes'] as Page[] },
  { page: 'settings' as Page, label: '设置', icon: SettingsIcon, matches: ['settings', 'history', 'more'] as Page[] },
];

type SaveState = 'saved' | 'saving' | 'error';
type Toast = { id: number; message: string };

function recommendedPhase(garden: Garden): Phase {
  return Object.keys(garden.layout).length > 0 ? 'daily' : 'initial';
}

function errorMessage(error: unknown, fallback = '操作失败'): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutStalePlans(s: Save): Save {
  if (s.plans.length === 0) return s;
  if (s.planKey !== undefined && s.planKey === gardenKey(s.garden)) return s;
  const next: Save = { ...s, plans: [], selected: 0, checked: [] };
  delete next.planKey;
  return next;
}

function isPlanList(value: unknown): value is Plan[] {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (!isRecord(item)) return false;
    return (
      typeof item.name === 'string' &&
      isRecord(item.layout) &&
      Array.isArray(item.groups) &&
      Array.isArray(item.steps) &&
      Array.isArray(item.warnings)
    );
  });
}

function BrandLockup() {
  return (
    <>
      <span className="pf-brandmark" aria-hidden="true">
        <Bloom id="炽橙向日葵" size={30} />
      </span>
      <span className="pf-brand-text">
        <strong>花田手记</strong>
        <span>星布谷地</span>
      </span>
    </>
  );
}

/** 统一主页【问田】：上（打卡收获/一键开花）→ 中（唯一农田画布）→ 下（花谱进度 & 重点目标）。 */
export function Home(props: Props) {
  return <Planner {...props} />;
}

function renderPage(page: Page, props: Props, onOpenWizard: () => void) {
  switch (page) {
    case 'home':
    case 'planner':
      return <Home {...props} />;
    case 'daily':
      return <Daily {...props} />;
    case 'stock':
      return <Stock {...props} />;
    case 'album':
      return <Album {...props} />;
    case 'recipes':
      return <Recipes {...props} />;
    case 'history':
      return <History {...props} />;
    case 'more':
      return <More {...props} />;
    case 'settings':
      return <Settings {...props} onOpenWizard={onOpenWizard} />;
    default:
      return <Home {...props} />;
  }
}

export function App() {
  const [s, setS] = useState<Save | null>(null);
  const [page, setPage] = useState<Page>('home');
  const [wizardOpen, setWizardOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);

  const sRef = useRef<Save | null>(null);
  const loadedRef = useRef(false);
  const mountedRef = useRef(true);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const saveSeqRef = useRef(0);
  const toastSeqRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busyRef = useRef(false);
  const workerRef = useRef<Worker | null>(null);
  const activeRequestRef = useRef<{ id: number; gardenKey: string } | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      activeRequestRef.current = null;
      busyRef.current = false;
      if (workerRef.current) {
        try {
          workerRef.current.terminate();
        } catch {
          // 忽略终止异常。
        }
        workerRef.current = null;
      }
    };
  }, []);

  const notify = useCallback((message: string) => {
    if (!mountedRef.current) return;
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const id = ++toastSeqRef.current;
    setToast({ id, message });
    toastTimerRef.current = setTimeout(() => {
      if (!mountedRef.current) return;
      setToast((current) => (current && current.id === id ? null : current));
    }, 2800);
  }, []);

  const persist = useCallback(
    (next: Save, options?: { announce?: boolean; beforeWizard?: Save }): Promise<boolean> => {
      if (!loadedRef.current) return Promise.resolve(false);
      const seq = ++saveSeqRef.current;
      if (mountedRef.current) setSaveState('saving');
      const run = saveChainRef.current.then(async (): Promise<boolean> => {
        let failure: unknown = null;
        try {
          await save(next, options?.beforeWizard);
        } catch (error) {
          failure = error;
        }
        if (!mountedRef.current) return failure === null;
        const isLatest = seq === saveSeqRef.current;
        if (failure) {
          if (isLatest) {
            setSaveState('error');
            notify(`保存失败：${errorMessage(failure, '无法写入本地数据')}`);
          }
          return false;
        }
        if (isLatest) {
          setSaveState('saved');
          if (options?.announce) notify('已保存到本地');
        }
        return true;
      });
      saveChainRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [notify],
  );

  const update = useCallback(
    (next: Save) => {
      if (!loadedRef.current) {
        notify('数据尚未加载完成，请稍候');
        return;
      }
      sRef.current = next;
      setS(next);
      persist(next);
    },
    [notify, persist],
  );

  const flushSave = useCallback(
    (announce = false) => {
      const current = sRef.current;
      if (!current || !loadedRef.current) return;
      persist(current, { announce });
    },
    [persist],
  );

  const ensureWorker = useCallback((): Worker | null => {
    if (workerRef.current) return workerRef.current;
    if (typeof Worker === 'undefined') {
      notify('当前环境不支持后台布局计算');
      return null;
    }
    try {
      const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      const finishActive = (): { id: number; gardenKey: string } | null => {
        const active = activeRequestRef.current;
        activeRequestRef.current = null;
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
        return active;
      };

      worker.onmessage = (event: MessageEvent) => {
        if (workerRef.current !== worker) return;
        const active = finishActive();
        if (!active || active.id !== requestSeqRef.current) return;
        const current = sRef.current;
        if (!current) return;
        if (gardenKey(current.garden) !== active.gardenKey) {
          notify('花田已变化，旧推荐已忽略');
          return;
        }
        const data: unknown = event.data;
        if (!isPlanList(data) || data.length === 0) {
          const reason =
            isRecord(data) && typeof data.error === 'string' && data.error.trim()
              ? data.error.trim()
              : '当前花田与规则下未找到可行方案，请调整阵型或库存后重试';
          update({ ...current, plans: [], selected: 0, checked: [] });
          notify(`规划失败：${reason}`);
          return;
        }
        update({ ...current, plans: data, selected: 0, checked: [], planKey: gardenKey(current.garden) });
        notify('新摆法已生成');
      };

      const clearPlans = () => {
        const latest = sRef.current;
        if (!latest) return;
        if (latest.plans.length === 0 && latest.selected === 0 && latest.checked.length === 0) return;
        update({ ...latest, plans: [], selected: 0, checked: [] });
      };

      const handleWorkerFailure = (reason?: string) => {
        const active = finishActive();
        try {
          worker.terminate();
        } catch {
          // 忽略终止异常。
        }
        if (workerRef.current === worker) workerRef.current = null;
        if (!active) return;
        clearPlans();
        notify(`规划失败：${reason?.trim() || '请检查花田与规则后重试'}`);
      };

      worker.onerror = (event) => {
        event?.preventDefault?.();
        if (workerRef.current !== worker) return;
        const raw = typeof event?.message === 'string' ? event.message.trim() : '';
        handleWorkerFailure(raw ? raw.replace(/^Uncaught\s+Error:\s*/i, '') : undefined);
      };
      worker.onmessageerror = () => {
        if (workerRef.current !== worker) return;
        handleWorkerFailure('Worker 消息无法解析');
      };

      workerRef.current = worker;
      return worker;
    } catch (error) {
      notify(`无法启动布局计算：${errorMessage(error)}`);
      return null;
    }
  }, [notify, update]);

  const generate = useCallback(
    (next: Save, requestedPhase?: Phase, wizard?: 'plan' | 'empty' | 'import') => {
      if (!loadedRef.current) {
        notify('数据尚未加载完成，请稍候');
        return;
      }
      if (busyRef.current) {
        notify('正在规划中，请稍候');
        return;
      }

      const phase: Phase = requestedPhase ?? recommendedPhase(next.garden);
      const previous = sRef.current;
      const original = wizard && previous?.ready ? previous : undefined;
      let prepared = next;
      if (phase === 'initial' && wizard !== 'import') {
        try {
          prepared = { ...backupInitial(next, original), garden: next.garden };
        } catch (error) {
          notify(`备份失败：${errorMessage(error)}`);
          return;
        }
      }

      if (!wizard) {
        sRef.current = prepared;
        setS(prepared);
      }
      const saved = persist(prepared, { beforeWizard: original });

      const launch = (target: Save): void => {
        const worker = ensureWorker();
        setPage('planner');
        if (!worker) {
          busyRef.current = false;
          if (mountedRef.current) setBusy(false);
          return;
        }
        const requestId = ++requestSeqRef.current;
        activeRequestRef.current = { id: requestId, gardenKey: gardenKey(target.garden) };
        busyRef.current = true;
        if (mountedRef.current) setBusy(true);
        try {
          const budgetForPlan = phase === 'daily' ? dailyRemainingBudget(target) : null;
          const gardenForWorker =
            phase === 'daily' && budgetForPlan !== null
              ? { ...target.garden, budget: budgetForPlan }
              : target.garden;
          worker.postMessage({ garden: gardenForWorker, phase });
        } catch (error) {
          activeRequestRef.current = null;
          busyRef.current = false;
          if (mountedRef.current) setBusy(false);
          notify(`无法发送布局计算：${errorMessage(error)}`);
        }
      };

      if (phase !== 'initial') {
        launch(prepared);
        return;
      }

      busyRef.current = true;
      if (mountedRef.current) setBusy(true);
      void saved.then((ok) => {
        if (!mountedRef.current) return;
        if (!ok) {
          if (previous) {
            sRef.current = previous;
            setS(previous);
          }
          busyRef.current = false;
          setBusy(false);
          notify('备份保存失败，已取消重排');
          return;
        }
        if (wizard) {
          sRef.current = prepared;
          setS(prepared);
          setWizardOpen(false);
          if (wizard !== 'plan') {
            busyRef.current = false;
            setBusy(false);
            setPage('home');
            notify(wizard === 'import' ? '已导入存档备份' : '开园完成');
            return;
          }
        }
        const current = sRef.current;
        if (!current || gardenKey(current.garden) !== gardenKey(prepared.garden)) {
          busyRef.current = false;
          setBusy(false);
          notify('花田已变化，旧推荐已忽略');
          return;
        }
        launch(prepared);
      });
    },
    [ensureWorker, notify, persist],
  );

  const go = useCallback((next: Page) => {
    setPage(next);
    try {
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.scrollTop = 0;
      }
    } catch {
      // 忽略滚动复位异常。
    }
  }, []);

  const loadAll = useCallback(async () => {
    loadedRef.current = false;
    if (mountedRef.current) {
      setLoading(true);
      setLoadError(null);
    }
    try {
      const rawLoaded = await load();
      if (!mountedRef.current) return;
      const loaded = withoutStalePlans(rawLoaded);
      loadedRef.current = true;
      sRef.current = loaded;
      setS(loaded);
      setPage('home');
      setSaveState('saved');
      if (loaded !== rawLoaded) {
        try {
          await save(loaded);
        } catch {
          // 忽略清理写回失败。
        }
      }
    } catch (error) {
      if (!mountedRef.current) return;
      loadedRef.current = false;
      sRef.current = null;
      setS(null);
      setLoadError(errorMessage(error, '读取本地数据失败'));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (loading) {
    return (
      <div className="pf-boot" role="status" aria-live="polite">
        <Loader2 className="pf-spin" size={24} />
        <span>正在打开花田手记…</span>
      </div>
    );
  }

  if (loadError || !s) {
    return (
      <div className="pf-boot">
        <div className="pf-boot-error" role="alert">
          <span className="pf-boot-icon">
            <AlertTriangle size={22} />
          </span>
          <h2>读取本地存档失败</h2>
          <p>{loadError ?? '未能读取本地数据'}</p>
          <button type="button" className="primary" onClick={() => void loadAll()}>
            <RefreshCw size={15} />
            重试
          </button>
        </div>
      </div>
    );
  }

  const pageProps: Props = { s, update, go, notify, generate, busy };
  const toastNode = toast ? (
    <div className="pf-toast" role="status" aria-live="polite">
      <Info size={15} aria-hidden="true" />
      <span>{toast.message}</span>
    </div>
  ) : null;

  if (!s.ready || wizardOpen) {
    return (
      <>
        <OnboardingWizard
          {...pageProps}
          onFinish={(next, action) => generate(next, 'initial', action)}
          onClose={s.ready ? () => setWizardOpen(false) : undefined}
        />
        {toastNode}
      </>
    );
  }

  return (
    <>
      <div className="pf-app">
        <header className="pf-topbar">
          <div className="pf-topbar-inner">
            <button
              type="button"
              className="pf-brand pf-brand-button"
              onClick={() => go('home')}
              aria-label="花田手记，返回问田"
            >
              <BrandLockup />
            </button>

            <nav className="pf-nav pf-cocoa-dock" aria-label="主导航">
              {NAV_ITEMS.map((item) => {
                const active = item.matches.includes(page);
                const Icon = item.icon;
                return (
                  <button
                    key={item.page}
                    type="button"
                    className={`pf-nav-item${active ? ' is-active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => go(item.page)}
                  >
                    <Icon size={16} strokeWidth={2.2} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>

            <div className="pf-topmeta">
              <button
                type="button"
                className={`pf-save-state is-${saveState}`}
                onClick={() => flushSave(true)}
                disabled={saveState === 'saving'}
                title={saveState === 'error' ? '点击重试保存' : '已自动保存在浏览器本地'}
              >
                {saveState === 'saving' ? (
                  <Loader2 className="pf-spin" size={14} />
                ) : saveState === 'error' ? (
                  <AlertTriangle size={14} />
                ) : (
                  <CheckCircle2 size={14} />
                )}
                <span>
                  {saveState === 'saving' ? '保存中…' : saveState === 'error' ? '重试保存' : '已保存'}
                </span>
              </button>
              <span className="pf-topdate">
                <CalendarDays size={13} />
                {today()}
              </span>
            </div>
          </div>
        </header>

        <main className="pf-main">
          <div className="pf-content">{renderPage(page, pageProps, () => setWizardOpen(true))}</div>
        </main>
      </div>
      {toastNode}
    </>
  );
}

const rootElement = typeof document === 'undefined' ? null : document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(<App />);
}
