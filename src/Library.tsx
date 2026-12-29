import { useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  Award,
  BookOpen,
  Download,
  FlaskConical,
  HelpCircle,
  History as HistoryIcon,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Target,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { defaultDailyCaps, flowers, isTerminalFlower, modes, quality, stages } from './data';
import { recipeKey, speciesOf } from './tasks';
import { changed, load, createImportReader, restore } from './store';
import { resetTour } from './tour';
import type { Garden, Mode, Recipe, Save } from './model';
import { Bloom, type Props } from './ui';
import './library.css';

const SPECIES_LIST: string[] = Array.from(new Set(flowers.map((f) => f.species)));
const BWIKI_URL = 'https://wiki.biligame.com/xbgd/杂交';
const CC_LICENSE_URL = 'https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans';
const MODES: Mode[] = ['balanced', 'gold', 'purple', 'target', 'rare', 'least', 'multi'];

function isRecipeActive(recipe: Recipe, garden: Garden): boolean {
  if (!recipe.enabled || recipe.status === 'unknown') return false;
  if (recipe.status === 'community' && !garden.rules.community) return false;
  return true;
}

function parentTotal(garden: Garden, id: string): number {
  let sum = garden.stock[id]?.plant ?? 0;
  for (const pl of Object.values(garden.layout)) {
    if (pl && pl.id === id && pl.stage === 'plant') sum += 1;
  }
  return sum;
}

function AttributionFooter() {
  return (
    <footer className="pflb-attr">
      配方整理自{' '}
      <a href={BWIKI_URL} target="_blank" rel="noreferrer noopener">
        BWIKI 星布谷地杂交
      </a>
      （适用{' '}
      <a href={CC_LICENSE_URL} target="_blank" rel="noreferrer noopener">
        CC BY-SA 4.0
      </a>
      ，非官方实测概率，实际结果以游戏为准）。
    </footer>
  );
}

/* -------------------------------------------------------------------------- */
/*                  可复用配方表 & 单花详情弹窗（供背包与图鉴复用）               */
/* -------------------------------------------------------------------------- */

export function RecipeCatalog({
  s,
  update,
  notify,
  species = '全部',
  query = '',
  adding,
  onAddingChange,
  hideHeader = false,
}: Pick<Props, 's' | 'update' | 'notify'> & {
  species?: string;
  query?: string;
  adding?: boolean;
  onAddingChange?: (open: boolean) => void;
  hideHeader?: boolean;
}) {
  const g = s.garden;
  const [innerAdding, setInnerAdding] = useState(false);
  const addingRecipe = adding ?? innerAdding;
  const setAddingRecipe = (next: boolean) => {
    if (onAddingChange) onAddingChange(next);
    else setInnerAdding(next);
  };
  const [rA, setRA] = useState(flowers[0]?.id ?? '');
  const [rB, setRB] = useState(flowers[1]?.id ?? flowers[0]?.id ?? '');
  const [rChild, setRChild] = useState(flowers[0]?.id ?? '');
  const albumSet = useMemo(() => new Set(g.album), [g.album]);

  const filteredRecipes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return g.recipes.filter((r) => {
      const sp = speciesOf(r.child) || speciesOf(r.a);
      if (species !== '全部' && sp !== species) return false;
      if (
        q &&
        !r.a.toLowerCase().includes(q) &&
        !r.b.toLowerCase().includes(q) &&
        !r.child.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [g.recipes, species, query]);

  const toggleRecipe = (key: string) => {
    const nextRecipes = g.recipes.map((r) =>
      recipeKey(r.a, r.b, r.child) === key ? { ...r, enabled: !r.enabled } : r,
    );
    update(changed(s, { ...g, recipes: nextRecipes }));
  };

  const deleteCustomRecipe = (key: string) => {
    const nextRecipes = g.recipes.filter(
      (r) => !(r.status === 'custom' && recipeKey(r.a, r.b, r.child) === key),
    );
    update(changed(s, { ...g, recipes: nextRecipes }));
    notify('已删除自定义配方');
  };

  const handleAddRecipe = () => {
    const fA = flowers.find((f) => f.id === rA);
    const fB = flowers.find((f) => f.id === rB);
    const fC = flowers.find((f) => f.id === rChild);
    if (!fA || !fB || !fC) {
      notify('请选择有效的花朵');
      return;
    }
    if (fA.species !== fB.species || fA.species !== fC.species) {
      notify('不同花系不能杂交');
      return;
    }
    const newRecipe: Recipe = {
      a: fA.id,
      b: fB.id,
      child: fC.id,
      status: 'custom',
      probability: null,
      source: '玩家自定义',
      note: '',
      enabled: true,
    };
    update(changed(s, { ...g, recipes: [newRecipe, ...g.recipes] }));
    setAddingRecipe(false);
    notify(`已添加配方：${fA.id} × ${fB.id} → ${fC.id}`);
  };

  return (
    <section className={hideHeader ? 'pflb-recipe-plain' : 'pflb-recipe-box'}>
      {!hideHeader && (
        <div className="pflb-recipe-head">
          <span>共 {filteredRecipes.length} 条配方</span>
          <button
            type="button"
            className="primary"
            onClick={() => setAddingRecipe(!addingRecipe)}
          >
            <Plus size={14} />
            新增自定义配方
          </button>
        </div>
      )}

      {addingRecipe && (
        <div className="pflb-add-recipe">
          <select value={rA} onChange={(e) => setRA(e.target.value)}>
            {flowers.map((f) => (
              <option key={f.id} value={f.id}>{f.id}</option>
            ))}
          </select>
          <span>×</span>
          <select value={rB} onChange={(e) => setRB(e.target.value)}>
            {flowers.map((f) => (
              <option key={f.id} value={f.id}>{f.id}</option>
            ))}
          </select>
          <span>→</span>
          <select value={rChild} onChange={(e) => setRChild(e.target.value)}>
            {flowers.map((f) => (
              <option key={f.id} value={f.id}>{f.id}</option>
            ))}
          </select>
          <button type="button" className="primary" onClick={handleAddRecipe}>
            添加
          </button>
        </div>
      )}

      {(() => {
        const groupsMap = new Map<string, Recipe[]>();
        for (const r of filteredRecipes) {
          const sp = speciesOf(r.child) || speciesOf(r.a) || '其他';
          const arr = groupsMap.get(sp) ?? [];
          arr.push(r);
          groupsMap.set(sp, arr);
        }
        const orderedSpecies = [
          ...SPECIES_LIST.filter((sp) => groupsMap.has(sp)),
          ...Array.from(groupsMap.keys()).filter((sp) => !SPECIES_LIST.includes(sp)),
        ];
        return (
          <div className="pflb-recipe-groups">
            {orderedSpecies.map((sp) => {
              const items = groupsMap.get(sp) ?? [];
              const repId = items[0]?.child ?? flowers.find((f) => f.species === sp)?.id ?? '';
              return (
                <section key={sp} className="pflb-recipe-section">
                  <div className="pflb-rg-divider">
                    <span className="pflb-rg-line" aria-hidden="true" />
                    <span className="pflb-rg-title">
                      {repId && <Bloom id={repId} size={20} />}
                      <strong>{sp}</strong>
                      <small>{items.length} 条</small>
                    </span>
                    <span className="pflb-rg-line" aria-hidden="true" />
                  </div>
                  <div className="pflb-recipe-grid">
                    {items.map((r) => {
                      const rKey = recipeKey(r.a, r.b, r.child);
                      const q = quality(r.child);
                      const term = isTerminalFlower(r.child);
                      const unlocked = albumSet.has(r.child);
                      const qtyA = parentTotal(g, r.a);
                      const qtyB = parentTotal(g, r.b);
                      const ready = r.a === r.b ? qtyA >= 2 : qtyA >= 1 && qtyB >= 1;
                      return (
                        <article key={`${rKey}-${r.status}`} className={`pflb-recipe-card${r.enabled ? '' : ' is-off'}${unlocked ? ' is-collected' : ' is-missing'}`}>
                          <div className="pflb-rc-top">
                            <div className={`pflb-rc-bloom${q === 'gold' ? ' is-gold' : q === 'purple' ? ' is-purple' : ''}`}>
                              <Bloom id={r.child} size={40} />
                            </div>
                            <div className="pflb-rc-title">
                              <strong>{r.child}</strong>
                              <div className="pflb-rc-meta">
                                {(term || q === 'gold' || q === 'purple' || q === 'blue') && (
                                  <em className={`pflb-q is-${q}`}>
                                    {term ? (q === 'gold' ? '金' : '紫') : q === 'gold' ? '金' : q === 'purple' ? '紫' : '蓝'}
                                  </em>
                                )}
                                <em className={`pflb-rc-album${unlocked ? ' is-on' : ''}`}>
                                  {unlocked ? '已收' : '未收'}
                                </em>
                                <em className={`pflb-rc-ready${ready ? ' is-ready' : ''}`}>
                                  {ready ? '齐全' : '缺亲本'}
                                </em>
                              </div>
                            </div>
                            <div className="pflb-rc-actions">
                              {r.status === 'custom' && (
                                <button
                                  type="button"
                                  className="pflb-del-btn"
                                  aria-label="删除自定义配方"
                                  onClick={() => deleteCustomRecipe(rKey)}
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                              <button
                                type="button"
                                className={`pflb-toggle-pill${r.enabled ? ' is-on' : ''}`}
                                onClick={() => toggleRecipe(rKey)}
                              >
                                {r.enabled ? '启用' : '停用'}
                              </button>
                            </div>
                          </div>

                          <div className="pflb-rc-formula">
                            <span className="pflb-rc-parent">
                              <Bloom id={r.a} size={18} />
                              <span>{r.a}</span>
                            </span>
                            {r.a === r.b ? (
                              <em className="pflb-rc-times">×2</em>
                            ) : (
                              <>
                                <em className="pflb-rc-times">×</em>
                                <span className="pflb-rc-parent">
                                  <Bloom id={r.b} size={18} />
                                  <span>{r.b}</span>
                                </span>
                              </>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        );
      })()}
      <AttributionFooter />
    </section>
  );
}

export function FlowerDetailModal({
  s,
  update,
  notify,
  flowerId,
  showSeeds = false,
  onClose,
}: Pick<Props, 's' | 'update' | 'notify'> & {
  flowerId: string;
  showSeeds?: boolean;
  onClose: () => void;
}) {
  const g = s.garden;
  const flower = flowers.find((f) => f.id === flowerId);
  if (!flower) return null;
  const albumSet = new Set(g.album);
  const selectedRecipes = g.recipes.filter((r) => r.child === flower.id);
  const plantedCount = Object.values(g.layout).reduce(
    (sum, pl) => sum + (pl && pl.id === flower.id ? 1 : 0),
    0,
  );
  const row = g.stock[flower.id];
  const statBoxes: Array<{ label: string; value: number }> = [
    { label: '在田', value: plantedCount },
    { label: '包里花株', value: row?.plant ?? 0 },
    { label: '包里花苞', value: row?.bud ?? 0 },
  ];
  if (showSeeds || (row?.seedling ?? 0) > 0) {
    statBoxes.push({ label: stages.seedling, value: row?.seedling ?? 0 });
  }
  if (showSeeds || (row?.seed ?? 0) > 0) {
    statBoxes.push({ label: stages.seed, value: row?.seed ?? 0 });
  }
  const setPriorityTarget = () => {
    update(changed(s, { ...g, mode: 'target', target: flower.id }));
    notify(`已将「${flower.id}」设为优先目标`);
    onClose();
  };

  return (
    <div className="pflb-modal-bg" onClick={onClose}>
      <div
        className="pflb-modal"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="pflb-modal-head">
          <div className="pflb-modal-title">
            <div className={`pflb-modal-bloom${quality(flower.id) === 'gold' ? ' is-gold' : quality(flower.id) === 'purple' ? ' is-purple' : ''}`}>
              <Bloom id={flower.id} size={44} />
            </div>
            <div>
              <h2>{flower.id}</h2>
              <span>
                {flower.species} · {albumSet.has(flower.id) ? '已收集' : '未收集'}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="pf-cocoa-close"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={18} strokeWidth={2.6} />
          </button>
        </header>

        <div className="pflb-modal-body">
          <h3>杂交配方</h3>
          {selectedRecipes.length > 0 ? (
            <ul className="pflb-modal-recipes">
              {selectedRecipes.map((r) => {
                const qtyA = parentTotal(g, r.a);
                const qtyB = parentTotal(g, r.b);
                const ready = r.a === r.b ? qtyA >= 2 : qtyA >= 1 && qtyB >= 1;
                return (
                  <li key={recipeKey(r.a, r.b, r.child)}>
                    <div className="pflb-mr-line">
                      <span>{r.a}（{qtyA}）</span>
                      <em>×</em>
                      <span>{r.b}（{qtyB}）</span>
                    </div>
                    <span className={`pflb-mr-state${ready ? ' is-ready' : ''}`}>
                      {ready ? '亲本齐全' : '缺亲本'}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="pflb-muted">基础花卉，可通过商店种子获得。</p>
          )}

          <div className="pflb-modal-stock">
            {statBoxes.map((box) => (
              <div key={box.label}>
                <span>{box.label}</span>
                <b>{box.value}</b>
              </div>
            ))}
          </div>
        </div>

        <footer className="pflb-modal-foot">
          <button type="button" className="primary" onClick={setPriorityTarget}>
            <Target size={15} />
            设为优先目标
          </button>
        </footer>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*                       【万象收藏】：花谱图鉴 + 杂交配方表                   */
/* -------------------------------------------------------------------------- */

export type AlbumProps = Props & {
  defaultTab?: 'album' | 'recipes';
};

export function Album({ s, update, notify, defaultTab = 'album' }: AlbumProps) {
  const g = s.garden;
  const [tab, setTab] = useState<'album' | 'recipes'>(defaultTab);
  const [filter, setFilter] = useState<'all' | 'unlocked' | 'locked' | 'gold' | 'purple'>('all');
  const [species, setSpecies] = useState('全部');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const albumSet = useMemo(() => new Set(g.album), [g.album]);
  const unlockedCount = useMemo(
    () => flowers.filter((f) => albumSet.has(f.id)).length,
    [albumSet],
  );

  const recipesByChild = useMemo(() => {
    const map = new Map<string, Recipe[]>();
    for (const r of g.recipes) {
      if (!isRecipeActive(r, g)) continue;
      const list = map.get(r.child) ?? [];
      list.push(r);
      map.set(r.child, list);
    }
    return map;
  }, [g]);

  const filteredFlowers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return flowers.filter((f) => {
      if (species !== '全部' && f.species !== species) return false;
      if (q && !f.id.toLowerCase().includes(q) && !f.species.toLowerCase().includes(q)) return false;
      const on = albumSet.has(f.id);
      const qv = quality(f.id);
      if (filter === 'unlocked' && !on) return false;
      if (filter === 'locked' && on) return false;
      if (filter === 'gold' && qv !== 'gold') return false;
      if (filter === 'purple' && qv !== 'purple') return false;
      return true;
    });
  }, [species, query, filter, albumSet]);

  return (
    <div className="pflb">
      <header className="pflb-head">
        <div className="pflb-title">
          <h1>万象收藏</h1>
          <span className="pflb-count">
            {unlockedCount}/{flowers.length}
          </span>
        </div>

        <div className="pflb-tabs" role="tablist" aria-label="收藏视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'album'}
            className={tab === 'album' ? 'is-active' : undefined}
            onClick={() => setTab('album')}
          >
            <BookOpen size={14} />
            花谱图鉴
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'recipes'}
            className={tab === 'recipes' ? 'is-active' : undefined}
            onClick={() => setTab('recipes')}
          >
            <FlaskConical size={14} />
            杂交配方表
          </button>
        </div>
      </header>

      <div className="pflb-filter">
        <div className="pflb-species">
          <button
            type="button"
            className={species === '全部' ? 'is-active' : undefined}
            onClick={() => setSpecies('全部')}
          >
            全部
          </button>
          {SPECIES_LIST.map((sp) => (
            <button
              key={sp}
              type="button"
              className={species === sp ? 'is-active' : undefined}
              onClick={() => setSpecies(sp)}
            >
              {sp}
            </button>
          ))}
        </div>
        <label className="pflb-search">
          <Search size={14} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜花名…"
          />
        </label>
      </div>

      {tab === 'album' ? (
        <>
          <div className="pflb-subfilter">
            {(
              [
                ['all', '全部'],
                ['unlocked', '已收集'],
                ['locked', '未收集'],
                ['gold', '金花'],
                ['purple', '紫花'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={filter === k ? 'is-active' : undefined}
                onClick={() => setFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="pflb-grid">
            {filteredFlowers.map((fl) => {
              const on = albumSet.has(fl.id);
              const q = quality(fl.id);
              const term = isTerminalFlower(fl.id);
              const rs = recipesByChild.get(fl.id) ?? [];
              const firstR = rs[0];
              return (
                <button
                  key={fl.id}
                  type="button"
                  className={`pflb-card${on ? ' is-on' : ' is-off'}`}
                  onClick={() => setSelectedId(fl.id)}
                >
                  <div className="pflb-card-top">
                    <span className={`pflb-q is-${q}`}>
                      {term ? (q === 'gold' ? '金' : '紫') : q === 'blue' ? '蓝' : q === 'purple' ? '紫' : '基础'}
                    </span>
                    {on && (
                      <span className="pflb-stamp" title="已收集">
                        <Award size={12} />
                      </span>
                    )}
                  </div>
                  <span className="pflb-bloom">
                    <Bloom id={fl.id} size={42} />
                  </span>
                  <strong>{fl.id}</strong>
                  <span className="pflb-hint">
                    {firstR ? (firstR.a === firstR.b ? `${firstR.a} ×2` : `${firstR.a} × ${firstR.b}`) : '基础花'}
                  </span>
                </button>
              );
            })}
          </div>
          <AttributionFooter />
        </>
      ) : (
        <RecipeCatalog s={s} update={update} notify={notify} species={species} query={query} />
      )}

      {selectedId && (
        <FlowerDetailModal
          s={s}
          update={update}
          notify={notify}
          flowerId={selectedId}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  );
}

export function Recipes(props: Props) {
  return <Album {...props} defaultTab="recipes" />;
}

/* -------------------------------------------------------------------------- */
/*                    【设置】（复刻截图 3 圆角暖石长条列表）                   */
/* -------------------------------------------------------------------------- */

export type SettingsProps = Props & {
  onOpenWizard?: () => void;
  defaultExpandHistory?: boolean;
};

function SettingHelpTip({ label, lines }: { label: string; lines: readonly string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <span
      className="pfst-help-wrap"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        className="pfst-help-btn"
        aria-label={`${label}说明`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onBlur={() => setOpen(false)}
      >
        <HelpCircle size={15} />
      </button>
      {open && (
        <span className="pfst-help-pop" role="tooltip">
          {lines.map((line, i) => (
            <span key={i} className="pfst-help-line">{line}</span>
          ))}
        </span>
      )}
    </span>
  );
}

export function Settings({
  s,
  update,
  commit,
  busy,
  go,
  notify,
  onOpenWizard,
  defaultExpandHistory = false,
}: SettingsProps) {
  const g = s.garden;
  const [historyOpen, setHistoryOpen] = useState(defaultExpandHistory);
  const [pendingImport, setPendingImport] = useState<Save | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const readImport = useRef(createImportReader());

  const goalGroups = Math.max(1, Math.min(30, Math.round(g.goalGroups ?? 5)));
  const budEligible = Boolean(g.rules.budEligible);

  const handleExport = (source: Save = s) => {
    const json = JSON.stringify(source, null, 2);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `peitflower-save-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notify('已导出 JSON 存档备份');
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await readImport.current(file, setPendingImport, notify);
  };

  const confirmImport = async () => {
    if (!pendingImport || !(await commit(pendingImport))) return;
    setPendingImport(null);
    notify('已恢复 JSON 存档');
  };

  const handleRestore = (index: number) => {
    const snap = s.history[index];
    if (!snap) return;
    if (!window.confirm(`确定恢复到「${snap.date}」吗？当前状态会自动备份。`)) return;
    try {
      update(restore(s, index));
      notify(`已恢复到「${snap.date}」`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '恢复失败');
    }
  };

  const updateDailyCap = (key: 'blue' | 'purple' | 'gold', val: string) => {
    const trimmed = val.trim();
    const cur = g.rules.dailyCaps ?? defaultDailyCaps();
    const nextNum = trimmed === '' ? null : Math.max(1, Math.min(99, Math.floor(Number(trimmed) || 1)));
    update(changed(s, { ...g, rules: { ...g.rules, dailyCaps: { ...cur, [key]: nextNum } } }));
  };

  const caps = g.rules.dailyCaps ?? defaultDailyCaps();

  return (
    <div className="pfst">
      <header className="pfst-head">
        <h1>设置</h1>
      </header>

      <section className="pfst-group">
        <h2>开园与农田</h2>
        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong>重新运行 3 步开园向导</strong>
            <span>重新盘点花朵、选模板或手绘不规则农田</span>
          </div>
          <button
            type="button"
            className="primary"
            onClick={() => {
              if (onOpenWizard) onOpenWizard();
              else update({ ...s, ready: false });
            }}
          >
            <Sparkles size={14} />
            打开向导
          </button>
        </div>
        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong>新手操作引导</strong>
            <span>重看单田热力、右键拖动、出苗位与确认流程</span>
          </div>
          <button
            type="button"
            onClick={() => {
              try {
                resetTour(typeof window !== 'undefined' ? window.localStorage : null);
              } catch {
                // 忽略不可用存储
              }
              go('home');
            }}
          >
            <RotateCcw size={14} />
            重看引导
          </button>
        </div>
      </section>

      <section className="pfst-group">
        <h2>存档与备份</h2>
        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong>导出 JSON 存档</strong>
            <span>保存当前花田、背包、图鉴和历史快照</span>
          </div>
          <button type="button" onClick={() => handleExport()}>
            <Download size={14} />
            导出备份
          </button>
        </div>
        <details>
          <summary>重排与重新开园备份</summary>
          <button type="button" onClick={() => void load('before-wizard').then(handleExport).catch(
            (error: unknown) => notify(error instanceof Error ? error.message : '读取备份失败'),
          )}>导出上次开园前的完整存档</button>
          <button type="button" onClick={() => void load('before-reorder').then(handleExport).catch(
            (error: unknown) => notify(error instanceof Error ? error.message : '读取备份失败'),
          )}>导出上次全园重排前的完整存档</button>
        </details>
        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong>导入 JSON 存档</strong>
            <span>从之前的备份文件完整恢复</span>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => void handleImportFile(e)}
          />
          <button type="button" disabled={busy} onClick={() => fileRef.current?.click()}>
            <Upload size={14} />
            选择文件
          </button>
        </div>
        {pendingImport && (
          <div className="pfst-confirm-box">
            <span>
              解析成功：{pendingImport.garden.fields.length} 块农田 ·{' '}
              {Object.keys(pendingImport.garden.layout).length} 株在田 · {pendingImport.history.length} 条快照
            </span>
            <div>
              <button type="button" onClick={() => setPendingImport(null)}>取消</button>
              <button type="button" className="primary" disabled={busy} onClick={confirmImport}>确认覆盖恢复</button>
            </div>
          </div>
        )}
      </section>

      <section className="pfst-group">
        <button
          type="button"
          className="pfst-group-toggle"
          onClick={() => setHistoryOpen((v) => !v)}
        >
          <h2>
            <HistoryIcon size={16} />
            时光快照（{s.history.length} 条）
          </h2>
          <span>{historyOpen ? '收起' : '展开查看'}</span>
        </button>

        {historyOpen && (
          <div className="pfst-history-list">
            {s.history.length === 0 ? (
              <div className="pfst-row">
                <span className="pfst-muted">还没有历史快照</span>
              </div>
            ) : (
              [...s.history]
                .map((snap, idx) => ({ snap, idx }))
                .reverse()
                .map(({ snap, idx }) => (
                  <div key={`${snap.date}-${idx}`} className="pfst-row">
                    <div className="pfst-row-label">
                      <strong>{snap.date}</strong>
                      <span>
                        在田 {Object.keys(snap.garden.layout).length} 株 · 杂交 {snap.groups.length} 组
                      </span>
                    </div>
                    <button type="button" onClick={() => handleRestore(idx)}>
                      <RotateCcw size={14} />
                      恢复至此
                    </button>
                  </div>
                ))
            )}
          </div>
        )}
      </section>

      <section className="pfst-group">
        <h2>繁育规则</h2>

        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong className="pfst-label-with-help">
              目标组数
              <SettingHelpTip
                label="目标组数"
                lines={[
                  '什么是 1 组：一对相邻亲本 + 1 个共用出苗空位 = 1 组杂交机会。',
                  '调大 vs 调小：默认 5 组较均衡；调大会把地集中给少数未解锁花加速出花，调小则会同时铺开更多品种。',
                  '不会浪费空地：这只是优先分配目标而非上限，达标后剩余空地仍会自动扩繁或补种普通染色花，前置亲本也会按需多留。',
                ]}
              />
            </strong>
            <span>每种未完成花卉争取同时杂交的组数</span>
          </div>
          <div className="pfst-slider-wrap">
            <b>{goalGroups}</b>
            <input
              type="range"
              min={1}
              max={30}
              step={1}
              aria-label="目标组数"
              value={goalGroups}
              onChange={(e) => update(changed(s, { ...g, goalGroups: Number(e.target.value) }))}
            />
          </div>
        </div>

        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong>繁育偏好模式</strong>
          </div>
          <select
            value={g.mode}
            onChange={(e) => update(changed(s, { ...g, mode: e.target.value as Mode }))}
          >
            {MODES.map((m) => (
              <option key={m} value={m}>{modes[m]}</option>
            ))}
          </select>
        </div>

        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong>花苞视作当前亲本</strong>
            <span>关闭时花苞仅提前排位并等待开花</span>
          </div>
          <input
            type="checkbox"
            checked={budEligible}
            onChange={(e) =>
              update(changed(s, { ...g, rules: { ...g.rules, budEligible: e.target.checked } }))
            }
          />
        </div>

        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong>使用社区配方</strong>
            <span>关闭后将停用全部内置配方，仅保留自定义配方</span>
          </div>
          <input
            type="checkbox"
            checked={g.rules.community}
            onChange={(e) =>
              update(changed(s, { ...g, rules: { ...g.rules, community: e.target.checked } }))
            }
          />
        </div>

        <div className="pfst-row">
          <div className="pfst-row-label">
            <strong className="pfst-label-with-help">
              每日参考上限（蓝 / 紫 / 金）
              <SettingHelpTip
                label="每日参考上限"
                lines={['仅作为估算参数参考，不会限制实际排布组数；留空表示不设上限。']}
              />
            </strong>
          </div>
          <div className="pfst-caps">
            <input
              type="number"
              min={1}
              placeholder="不限"
              aria-label="蓝花上限"
              value={caps.blue ?? ''}
              onChange={(e) => updateDailyCap('blue', e.target.value)}
            />
            <input
              type="number"
              min={1}
              placeholder="不限"
              aria-label="紫花上限"
              value={caps.purple ?? ''}
              onChange={(e) => updateDailyCap('purple', e.target.value)}
            />
            <input
              type="number"
              min={1}
              placeholder="不限"
              aria-label="金花上限"
              value={caps.gold ?? ''}
              onChange={(e) => updateDailyCap('gold', e.target.value)}
            />
          </div>
        </div>
      </section>

      <AttributionFooter />
    </div>
  );
}

export function History(props: Props) {
  return <Settings {...props} defaultExpandHistory />;
}
