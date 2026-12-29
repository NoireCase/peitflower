import { useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  FlaskConical,
  Gift,
  Minus,
  MoreHorizontal,
  Plus,
  ScanSearch,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { flowers, isTerminalFlower, quality, stages, today } from './data';
import { parseText, record } from './store';
import type { Item, Stage } from './model';
import { Bloom, type Props } from './ui';
import { SharePanel } from './SharePanel';
import { FlowerScanPanel } from './FlowerScanPanel';
import { FlowerDetailModal, RecipeCatalog } from './Library';
import { Planner } from './Planner';
import { loadStockView, saveStockView, type StockViewPrefs } from './stockView';
import { loadViewPrefs, patchViewPrefs } from './viewPrefs';
import './records.css';

const SPECIES_LIST: string[] = Array.from(new Set(flowers.map((f) => f.species)));
const STAGES: Stage[] = ['seed', 'seedling', 'bud', 'plant'];

function stockStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export type StockProps = Props & {
  defaultTab?: 'stock' | 'recipes';
};

export function Stock({ s, update, notify, defaultTab = 'stock' }: StockProps) {
  const g = s.garden;
  const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const [tab, setTab] = useState<'stock' | 'recipes'>(defaultTab);
  const [recipeSpecies, setRecipeSpecies] = useState<string>('全部');
  const [addingRecipe, setAddingRecipe] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyInBag, setOnlyInBag] = useState(false);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [expandedSpecies, setExpandedSpecies] = useState<Set<string>>(
    () => new Set(loadViewPrefs(stockStorage()).expandedSpecies),
  );
  const [expandAll, setExpandAll] = useState(false);
  const [detailFlowerId, setDetailFlowerId] = useState<string | null>(null);
  const [view, setView] = useState<StockViewPrefs>(() => loadStockView(stockStorage()));
  const onlyOwned = view.onlyOwned;
  const showSeeds = view.showSeeds;
  const updateView = (patch: Partial<StockViewPrefs>) => {
    setView((prev) => {
      const next = { ...prev, ...patch };
      saveStockView(stockStorage(), next);
      return next;
    });
  };
  const [panel, setPanel] = useState<'none' | 'paste' | 'share' | 'sell' | 'scan'>('none');
  const [filterOpen, setFilterOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [cardMenuId, setCardMenuId] = useState<string | null>(null);

  const [pasteText, setPasteText] = useState('');
  const [sellFlower, setSellFlower] = useState(flowers[0]?.id ?? '');
  const [sellStage, setSellStage] = useState<Stage>('plant');
  const [sellQty, setSellQty] = useState(1);

  const albumSet = useMemo(() => new Set(g.album), [g.album]);

  const plantedByFlower = useMemo(() => {
    const map = new Map<string, number>();
    for (const pl of Object.values(g.layout)) {
      if (!pl) continue;
      map.set(pl.id, (map.get(pl.id) ?? 0) + 1);
    }
    return map;
  }, [g.layout]);

  const totals = useMemo(() => {
    let bagTotal = 0;
    let fieldTotal = 0;
    let unlocked = 0;
    for (const f of flowers) {
      const row = g.stock[f.id];
      const bag = row ? row.seed + row.seedling + row.bud + row.plant : 0;
      const fld = plantedByFlower.get(f.id) ?? 0;
      bagTotal += bag;
      fieldTotal += fld;
      if (albumSet.has(f.id)) unlocked += 1;
    }
    return { bagTotal, fieldTotal, unlocked, total: flowers.length };
  }, [g.stock, plantedByFlower, albumSet]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return flowers.filter((f) => {
      if (q && !f.id.toLowerCase().includes(q) && !f.species.toLowerCase().includes(q)) return false;
      const row = g.stock[f.id];
      const bag = row ? row.seed + row.seedling + row.bud + row.plant : 0;
      const fld = plantedByFlower.get(f.id) ?? 0;
      if (onlyInBag && bag === 0) return false;
      if (onlyMissing && albumSet.has(f.id)) return false;
      if (onlyOwned && bag + fld === 0) return false;
      return true;
    });
  }, [query, onlyOwned, onlyInBag, onlyMissing, g.stock, plantedByFlower, albumSet]);

  const speciesGroups = useMemo(() => {
    const map = new Map<string, typeof flowers>();
    for (const fl of filtered) {
      const list = map.get(fl.species) ?? [];
      list.push(fl);
      map.set(fl.species, list);
    }
    return SPECIES_LIST.filter((sp) => map.has(sp)).map((sp) => {
      const items = map.get(sp)!;
      const allInSpecies = flowers.filter((f) => f.species === sp);
      const unlockedInSpecies = allInSpecies.filter((f) => albumSet.has(f.id)).length;
      let bagSum = 0;
      let plantSum = 0;
      let budSum = 0;
      let fieldSum = 0;
      for (const fl of items) {
        const row = g.stock[fl.id];
        if (row) {
          bagSum += row.seed + row.seedling + row.bud + row.plant;
          plantSum += row.plant;
          budSum += row.bud;
        }
        fieldSum += plantedByFlower.get(fl.id) ?? 0;
      }
      const rep = items.find((fl) => (plantedByFlower.get(fl.id) ?? 0) > 0) ?? items[0]!;
      return {
        species: sp,
        items,
        bagSum,
        plantSum,
        budSum,
        fieldSum,
        unlockedInSpecies,
        totalInSpecies: allInSpecies.length,
        repId: rep.id,
      };
    });
  }, [filtered, g.stock, plantedByFlower, albumSet]);

  const autoExpand = Boolean(query.trim()) || onlyInBag || onlyMissing || expandAll;
  const activeFilterCount = Number(onlyMissing) + Number(onlyInBag) + Number(onlyOwned) + Number(showSeeds);

  const persistExpanded = (next: Set<string>) => {
    patchViewPrefs(stockStorage(), { expandedSpecies: [...next] });
  };

  const toggleSpecies = (sp: string) => {
    if (autoExpand && expandAll) {
      const next = new Set(speciesGroups.map((gr) => gr.species));
      next.delete(sp);
      setExpandAll(false);
      setExpandedSpecies(next);
      persistExpanded(next);
      return;
    }
    setExpandedSpecies((prev) => {
      const next = new Set(prev);
      if (next.has(sp)) next.delete(sp);
      else next.add(sp);
      persistExpanded(next);
      return next;
    });
  };

  const toggleExpandAll = () => {
    if (expandAll) {
      const emptySet = new Set<string>();
      setExpandAll(false);
      setExpandedSpecies(emptySet);
      persistExpanded(emptySet);
    } else {
      const allSet = new Set(speciesGroups.map((gr) => gr.species));
      setExpandAll(true);
      setExpandedSpecies(allSet);
      persistExpanded(allSet);
    }
  };

  const resetFilters = () => {
    setOnlyMissing(false);
    setOnlyInBag(false);
    setQuery('');
    updateView({ onlyOwned: false, showSeeds: false });
  };

  const pastePreview = useMemo(() => {
    if (!pasteText.trim()) return { items: [] as Item[], errors: [] as string[] };
    return parseText(pasteText);
  }, [pasteText]);

  const setExactStock = (id: string, stage: Stage, targetQty: number) => {
    const cur = g.stock[id]?.[stage] ?? 0;
    const clamped = Math.max(0, Math.min(9999, Math.floor(Number.isFinite(targetQty) ? targetQty : 0)));
    const delta = clamped - cur;
    if (delta === 0) return;
    try {
      const eventId = `calibrate:${today()}:${id}:${stage}:${Date.now().toString(36)}`;
      const next = record(s, [{ id, stage, qty: delta }], eventId, `盘点校准 ${id}${stages[stage]} ${cur}→${clamped}`);
      update(next);
    } catch (err) {
      notify(err instanceof Error ? err.message : '更新库存失败');
    }
  };

  const applyPaste = () => {
    if (pastePreview.errors.length > 0) {
      notify(pastePreview.errors[0] ?? '请检查粘贴格式');
      return;
    }
    if (pastePreview.items.length === 0) {
      notify('请先输入要导入的花朵');
      return;
    }
    try {
      const eventId = `calibrate:${today()}:paste:${Date.now().toString(36)}`;
      const next = record(s, pastePreview.items, eventId, `盘点批量导入 ${pastePreview.items.length} 项`);
      update(next);
      setPasteText('');
      setPanel('none');
      notify(`已批量更新 ${pastePreview.items.length} 项库存`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '批量导入失败');
    }
  };

  const handleSell = () => {
    const qty = Math.max(1, Math.floor(Number.isFinite(sellQty) ? sellQty : 1));
    const cur = g.stock[sellFlower]?.[sellStage] ?? 0;
    if (cur < qty) {
      notify(`背包中「${sellFlower}${stages[sellStage]}」仅有 ${cur} 株`);
      return;
    }
    try {
      const eventId = `sell:${today()}:${Date.now().toString(36)}`;
      const next = record(
        s,
        [{ id: sellFlower, stage: sellStage, qty: -qty }],
        eventId,
        `出售赠送 ${sellFlower}${stages[sellStage]} -${qty}`,
      );
      update(next);
      setSellQty(1);
      notify(`已扣除 ${sellFlower}${stages[sellStage]} ×${qty}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '扣除失败');
    }
  };

  const openQuickSell = (id: string) => {
    const row = g.stock[id];
    const preferredStage: Stage =
      row && row.plant > 0 ? 'plant' : row && row.bud > 0 ? 'bud' : row && row.seed > 0 ? 'seed' : 'seedling';
    setSellFlower(id);
    setSellStage(preferredStage);
    setSellQty(1);
    setCardMenuId(null);
    setPanel('sell');
  };

  const filteredRecipeCount = useMemo(() => {
    const q = query.trim().toLowerCase();
    return g.recipes.filter((r) => {
      const fChild = flowers.find((f) => f.id === r.child);
      const fA = flowers.find((f) => f.id === r.a);
      const sp = fChild?.species ?? fA?.species ?? '';
      if (recipeSpecies !== '全部' && sp !== recipeSpecies) return false;
      if (
        q &&
        !r.a.toLowerCase().includes(q) &&
        !r.b.toLowerCase().includes(q) &&
        !r.child.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    }).length;
  }, [g.recipes, recipeSpecies, query]);

  const visibleStages: Stage[] = showSeeds ? STAGES : ['plant', 'bud'];

  return (
    <div className="pfbg">
      {/* 第 1 行：标题 + 浅色单行摘要 + 页签 */}
      <header className="pfbg-head">
        <div className="pfbg-title">
          <h1>背包与图鉴</h1>
          <span className="pfbg-summary-line">
            图鉴 {totals.unlocked}/{totals.total} · 包里 {totals.bagTotal} · 田间 {totals.fieldTotal}
          </span>
        </div>

        <div className="pfbg-tabs" role="tablist" aria-label="背包与配方切换">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'stock'}
            className={tab === 'stock' ? 'is-active' : undefined}
            onClick={() => {
              setTab('stock');
              setAddingRecipe(false);
              setFilterOpen(false);
              setMoreOpen(false);
            }}
          >
            <BookOpen size={14} />
            花朵库存与图鉴
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'recipes'}
            className={tab === 'recipes' ? 'is-active' : undefined}
            onClick={() => {
              setTab('recipes');
              setFilterOpen(false);
              setMoreOpen(false);
            }}
          >
            <FlaskConical size={14} />
            杂交配方表
          </button>
        </div>
      </header>

      {/* 第 2 行：统一紧凑工具行 */}
      <div className="pfbg-toolbar">
        <div className="pfbg-toolbar-left">
          <label className="pfbg-search">
            <Search size={14} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜花名…"
            />
          </label>

          {tab === 'recipes' ? (
            <>
              <select
                className="pfbg-species-select"
                aria-label="按花系筛选配方"
                value={recipeSpecies}
                onChange={(e) => setRecipeSpecies(e.target.value)}
              >
                <option value="全部">全部花系</option>
                {SPECIES_LIST.map((sp) => (
                  <option key={sp} value={sp}>{sp}</option>
                ))}
              </select>
              <span className="pfbg-summary-line">共 {filteredRecipeCount} 条配方</span>
            </>
          ) : (
            <>
              <div className="pfbg-pop-wrap">
                <button
                  type="button"
                  className={`pfbg-pop-trigger${activeFilterCount > 0 ? ' is-on' : ''}`}
                  aria-expanded={filterOpen}
                  onClick={() => {
                    setFilterOpen((v) => !v);
                    setMoreOpen(false);
                  }}
                >
                  <SlidersHorizontal size={13} />
                  <span>筛选</span>
                  {activeFilterCount > 0 && <em className="pfbg-badge-count">{activeFilterCount}</em>}
                  <ChevronDown size={13} />
                </button>
                {filterOpen && (
                  <>
                    <div className="pfbg-pop-backdrop" onClick={() => setFilterOpen(false)} />
                    <div className="pfbg-pop-menu" role="menu" aria-label="筛选条件">
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={onlyMissing}
                        className="pfbg-pop-item"
                        onClick={() => setOnlyMissing((v) => !v)}
                      >
                        <span>未收集</span>
                        {onlyMissing && <Check size={14} className="pfbg-pop-check" />}
                      </button>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={onlyInBag}
                        className="pfbg-pop-item"
                        onClick={() => setOnlyInBag((v) => !v)}
                      >
                        <span>包里有货</span>
                        {onlyInBag && <Check size={14} className="pfbg-pop-check" />}
                      </button>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={onlyOwned}
                        className="pfbg-pop-item"
                        onClick={() => updateView({ onlyOwned: !onlyOwned })}
                      >
                        <span>仅看持有</span>
                        {onlyOwned && <Check size={14} className="pfbg-pop-check" />}
                      </button>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={showSeeds}
                        className="pfbg-pop-item"
                        onClick={() => updateView({ showSeeds: !showSeeds })}
                      >
                        <span>显示种子/花苗</span>
                        {showSeeds && <Check size={14} className="pfbg-pop-check" />}
                      </button>
                      {!query.trim() && !onlyInBag && !onlyMissing && (
                        <>
                          <div className="pfbg-pop-sep" />
                          <button
                            type="button"
                            className="pfbg-pop-item"
                            onClick={() => {
                              toggleExpandAll();
                              setFilterOpen(false);
                            }}
                          >
                            <span>{expandAll ? '全部收起' : '全部展开'}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>
              {activeFilterCount > 0 && (
                <button type="button" className="pfbg-reset-link" onClick={resetFilters}>
                  重置
                </button>
              )}
            </>
          )}
        </div>

        {tab === 'recipes' ? (
          <div className="pfbg-toolbar-right">
            <button
              type="button"
              className={`primary pfbg-sync-btn${addingRecipe ? ' is-active' : ''}`}
              onClick={() => setAddingRecipe((v) => !v)}
            >
              <Plus size={14} />
              新增自定义配方
            </button>
          </div>
        ) : (
          <div className="pfbg-toolbar-right">
            <button
              type="button"
              className={`primary pfbg-sync-btn${panel === 'scan' ? ' is-active' : ''}`}
              onClick={() => {
                setPanel(panel === 'scan' ? 'none' : 'scan');
                setMoreOpen(false);
              }}
            >
              <ScanSearch size={14} />
              {isDesktop ? '识图同步' : '识图读取'}
            </button>
            <div className="pfbg-pop-wrap">
              <button
                type="button"
                className={`pfbg-pop-trigger${panel === 'paste' || panel === 'share' || panel === 'sell' ? ' is-on' : ''}`}
                aria-expanded={moreOpen}
                onClick={() => {
                  setMoreOpen((v) => !v);
                  setFilterOpen(false);
                }}
              >
                <span>更多</span>
                <ChevronDown size={13} />
              </button>
              {moreOpen && (
                <>
                  <div className="pfbg-pop-backdrop" onClick={() => setMoreOpen(false)} />
                  <div className="pfbg-pop-menu is-right" role="menu" aria-label="更多库存操作">
                    <button
                      type="button"
                      role="menuitem"
                      className="pfbg-pop-item"
                      onClick={() => {
                        setPanel(panel === 'paste' ? 'none' : 'paste');
                        setMoreOpen(false);
                      }}
                    >
                      <ClipboardPaste size={14} />
                      <span>批量文本盘点</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pfbg-pop-item"
                      onClick={() => {
                        setPanel(panel === 'share' ? 'none' : 'share');
                        setMoreOpen(false);
                      }}
                    >
                      <Sparkles size={14} />
                      <span>分享码导入</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pfbg-pop-item"
                      onClick={() => {
                        setPanel(panel === 'sell' ? 'none' : 'sell');
                        setMoreOpen(false);
                      }}
                    >
                      <Gift size={14} />
                      <span>出售与赠送</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {tab === 'stock' && panel === 'scan' && (
        <FlowerScanPanel
          s={s}
          update={update}
          notify={notify}
          onClose={() => setPanel('none')}
        />
      )}

      {tab === 'stock' && panel === 'paste' && (
        <section className="pfbg-panel">
          <div className="pfbg-panel-head">
            <h2>批量文本盘点</h2>
            <button type="button" className="pf-cocoa-close" aria-label="关闭" onClick={() => setPanel('none')}>
              <X size={16} />
            </button>
          </div>
          <textarea
            rows={3}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder="例如：4个红向日葵花株、2个黄向日葵花苞"
          />
          <div className="pfbg-panel-foot">
            <span className={pastePreview.errors.length > 0 ? 'pfbg-err' : 'pfbg-muted'}>
              {pastePreview.errors.length > 0
                ? pastePreview.errors[0]
                : `已识别 ${pastePreview.items.length} 项`}
            </span>
            <button type="button" className="primary" onClick={applyPaste}>
              加入背包
            </button>
          </div>
        </section>
      )}

      {tab === 'stock' && panel === 'share' && (
        <section className="pfbg-panel">
          <div className="pfbg-panel-head">
            <h2>分享码导入</h2>
            <button type="button" className="pf-cocoa-close" aria-label="关闭" onClick={() => setPanel('none')}>
              <X size={16} />
            </button>
          </div>
          <SharePanel
            inline
            s={s}
            update={update}
            notify={notify}
            onCancel={() => setPanel('none')}
            onImported={() => setPanel('none')}
          />
        </section>
      )}

      {tab === 'stock' && panel === 'sell' && (
        <section className="pfbg-panel">
          <div className="pfbg-panel-head">
            <h2>出售 / 赠送扣除</h2>
            <button type="button" className="pf-cocoa-close" aria-label="关闭" onClick={() => setPanel('none')}>
              <X size={16} />
            </button>
          </div>
          <div className="pfbg-sell-row">
            <select value={sellFlower} onChange={(e) => setSellFlower(e.target.value)}>
              {flowers.map((f) => (
                <option key={f.id} value={f.id}>{f.id}</option>
              ))}
            </select>
            <select value={sellStage} onChange={(e) => setSellStage(e.target.value as Stage)}>
              {STAGES.map((st) => (
                <option key={st} value={st}>{stages[st]}</option>
              ))}
            </select>
            <input
              type="number"
              min={1}
              max={999}
              value={sellQty}
              onChange={(e) => setSellQty(Math.max(1, Number(e.target.value) || 1))}
            />
            <button type="button" className="primary" onClick={handleSell}>
              确认扣除
            </button>
          </div>
        </section>
      )}

      {tab === 'recipes' ? (
        <RecipeCatalog
          s={s}
          update={update}
          notify={notify}
          species={recipeSpecies}
          query={query}
          adding={addingRecipe}
          onAddingChange={setAddingRecipe}
          hideHeader
        />
      ) : speciesGroups.length === 0 ? (
        <div className="pfbg-empty">没有符合条件的花朵，可调整筛选或点「识图同步」。</div>
      ) : (
        <div className="pfbg-groups">
          {speciesGroups.map((group) => {
            const isOpen = autoExpand || expandedSpecies.has(group.species);
            const allCollected = group.unlockedInSpecies >= group.totalInSpecies;
            return (
              <section key={group.species} className={`pfbg-group${isOpen ? ' is-open' : ''}`}>
                <button
                  type="button"
                  className="pfbg-group-head"
                  aria-expanded={isOpen}
                  onClick={() => toggleSpecies(group.species)}
                >
                  <span className="pfbg-group-bloom">
                    <Bloom id={group.repId} size={28} />
                  </span>
                  <strong className="pfbg-group-name">{group.species}</strong>
                  <span className={`pfbg-group-album${allCollected ? ' is-full' : ''}`}>
                    已收 {group.unlockedInSpecies}/{group.totalInSpecies}
                  </span>
                  <span className="pfbg-group-stats">
                    <span className={`pfbg-stat-bag${group.bagSum > 0 ? ' is-has' : ''}`}>
                      包里 {group.bagSum}
                    </span>
                    <span className="pfbg-stat-field">田间 {group.fieldSum}</span>
                  </span>
                  <ChevronDown size={16} className={`pfbg-chev${isOpen ? ' is-open' : ''}`} />
                </button>

                {isOpen && (
                  <div className="pfbg-grid">
                    {group.items.map((fl) => {
                      const row = g.stock[fl.id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
                      const bagSum = row.seed + row.seedling + row.bud + row.plant;
                      const fld = plantedByFlower.get(fl.id) ?? 0;
                      const q = quality(fl.id);
                      const term = isTerminalFlower(fl.id);
                      const unlocked = albumSet.has(fl.id);
                      const menuOpen = cardMenuId === fl.id;
                      return (
                        <article
                          key={fl.id}
                          className={`pfbg-slot${unlocked ? ' is-collected' : ' is-locked'}`}
                        >
                          {/* 第 1 层：身份 */}
                          <div className="pfbg-slot-top">
                            <button
                              type="button"
                              className={`pfbg-bloom-wrap${q === 'gold' ? ' is-gold' : q === 'purple' ? ' is-purple' : ''}`}
                              onClick={() => setDetailFlowerId(fl.id)}
                              title={`查看「${fl.id}」的杂交配方与目标设置`}
                            >
                              <Bloom id={fl.id} size={40} />
                            </button>
                            <div className="pfbg-slot-name-wrap">
                              <button
                                type="button"
                                className="pfbg-name-btn"
                                onClick={() => setDetailFlowerId(fl.id)}
                                title="点击查看配方"
                              >
                                {fl.id}
                              </button>
                              {(term || !unlocked) && (
                                <div className="pfbg-slot-tags">
                                  {term && <em className={`pfbg-q is-${q}`}>{q === 'gold' ? '金' : '紫'}</em>}
                                  {!unlocked && <em className="pfbg-q is-miss">未收</em>}
                                </div>
                              )}
                            </div>
                            <div className="pfbg-card-menu-wrap">
                              <button
                                type="button"
                                className="pfbg-more-btn"
                                aria-label={`${fl.id} 更多操作`}
                                aria-expanded={menuOpen}
                                onClick={() => setCardMenuId(menuOpen ? null : fl.id)}
                              >
                                <MoreHorizontal size={16} />
                              </button>
                              {menuOpen && (
                                <>
                                  <div className="pfbg-pop-backdrop" onClick={() => setCardMenuId(null)} />
                                  <div className="pfbg-pop-menu is-right is-compact" role="menu">
                                    <button
                                      type="button"
                                      role="menuitem"
                                      className="pfbg-pop-item"
                                      onClick={() => {
                                        setCardMenuId(null);
                                        setDetailFlowerId(fl.id);
                                      }}
                                    >
                                      <FlaskConical size={13} />
                                      <span>查看配方</span>
                                    </button>
                                    {bagSum > 0 && (
                                      <button
                                        type="button"
                                        role="menuitem"
                                        className="pfbg-pop-item"
                                        onClick={() => openQuickSell(fl.id)}
                                      >
                                        <Gift size={13} />
                                        <span>出售 / 赠送</span>
                                      </button>
                                    )}
                                  </div>
                                </>
                              )}
                            </div>
                          </div>

                          {/* 第 2 层：状态（单行） */}
                          <div className="pfbg-slot-status">
                            <span className="pfbg-status-text">
                              <b className={bagSum > 0 ? 'is-bag-has' : undefined}>包里 {bagSum}</b>
                              <i aria-hidden="true">·</i>
                              <span>田间 {fld}</span>
                            </span>
                            <button
                              type="button"
                              className="pfbg-recipe-link"
                              onClick={() => setDetailFlowerId(fl.id)}
                            >
                              配方
                              <ChevronRight size={12} />
                            </button>
                          </div>

                          {/* 第 3 层：数量步进操作 */}
                          <div className="pfbg-stage-list">
                            {visibleStages.map((st) => (
                              <div key={st} className="pfbg-stage-row">
                                <span>{stages[st]}</span>
                                <div className="pfbg-stepper">
                                  <button
                                    type="button"
                                    aria-label={`减少 ${fl.id}${stages[st]}`}
                                    disabled={row[st] <= 0}
                                    onClick={() => setExactStock(fl.id, st, row[st] - 1)}
                                  >
                                    <Minus size={12} />
                                  </button>
                                  <input
                                    type="number"
                                    min={0}
                                    max={9999}
                                    aria-label={`${fl.id}${stages[st]}数量`}
                                    value={row[st]}
                                    onChange={(e) => setExactStock(fl.id, st, Number(e.target.value) || 0)}
                                  />
                                  <button
                                    type="button"
                                    aria-label={`增加 ${fl.id}${stages[st]}`}
                                    onClick={() => setExactStock(fl.id, st, row[st] + 1)}
                                  >
                                    <Plus size={12} />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {detailFlowerId && (
        <FlowerDetailModal
          s={s}
          update={update}
          notify={notify}
          flowerId={detailFlowerId}
          showSeeds={showSeeds}
          onClose={() => setDetailFlowerId(null)}
        />
      )}
    </div>
  );
}

/** 兼容旧 daily 路由：直接进入【问田】并默认展开顶部收获录入条。 */
export function Daily(props: Props) {
  return <Planner {...props} autoOpenHarvest />;
}
