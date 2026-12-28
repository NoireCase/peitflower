import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ClipboardPaste,
  Flower2,
  Minus,
  Plus,
  ScanSearch,
  Search,
  Sparkles,
  Sprout,
  X,
} from 'lucide-react';
import { flowers, isTerminalFlower, quality, stages, today } from './data';
import { changed, isDailyGainEntry, parseText, record } from './store';
import type { Garden, Item, Phase, Save, Stage } from './model';
import { FlowerScanPanel } from './FlowerScanPanel';
import { Bloom } from './ui';
import './harvest-bar.css';

const PICK_STAGES: ReadonlyArray<{ key: Stage; label: string }> = [
  { key: 'bud', label: '花苞（田间新苗）' },
  { key: 'plant', label: '成熟花' },
  { key: 'seed', label: '种子' },
];

const SPECIES_LIST: string[] = Array.from(new Set(flowers.map((f) => f.species)));

/**
 * 将在田花苞批量转为成熟花株（纯函数，不修改入参）。
 * 不写入今日新增收获日志，不改变 ready 状态，并清空旧待确认方案。
 */
export function bloomFieldBuds(
  s: Save,
  targetKeys?: readonly string[],
): { next: Save; count: number } {
  const filterSet = targetKeys ? new Set(targetKeys) : null;
  const nextLayout: Garden['layout'] = { ...s.garden.layout };
  const albumSet = new Set<string>(s.garden.album);
  let count = 0;

  for (const [key, plant] of Object.entries(s.garden.layout)) {
    if (plant.stage !== 'bud') continue;
    if (filterSet && !filterSet.has(key)) continue;
    nextLayout[key] = { id: plant.id, stage: 'plant' };
    albumSet.add(plant.id);
    count += 1;
  }

  if (count === 0) return { next: s, count: 0 };

  const nextGarden: Garden = {
    ...s.garden,
    layout: nextLayout,
    album: Array.from(albumSet),
  };
  return { next: changed(s, nextGarden), count };
}

function fieldCoordLabel(garden: Garden, key: string): string {
  const [sx, sy] = key.split(',');
  const x = Number(sx);
  const y = Number(sy);
  const owner = garden.fields.find((f) => x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h);
  if (!owner) return `(${sx}, ${sy})`;
  return `${owner.name} ${y - owner.y + 1}行${x - owner.x + 1}列`;
}

export type HarvestBarProps = {
  s: Save;
  update: (s: Save) => void;
  notify: (message: string) => void;
  generate: (s: Save, phase?: Phase) => void;
  busy: boolean;
  defaultExpanded?: boolean;
};

type PostCommitInfo = {
  nextSave: Save;
  totalAdded: number;
  newlyUnlocked: string[];
  terminalAdded: string[];
};

export function HarvestBar({
  s,
  update,
  notify,
  generate,
  busy,
  defaultExpanded = false,
}: HarvestBarProps) {
  const todayText = today();
  const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [scanOpen, setScanOpen] = useState(false);
  const [mode, setMode] = useState<'pick' | 'paste'>('pick');
  const [stage, setStage] = useState<Stage>('bud');
  const [species, setSpecies] = useState<string>('全部');
  const [query, setQuery] = useState('');
  const [cart, setCart] = useState<Record<string, number>>({});
  const [pasteText, setPasteText] = useState('');
  const [budPickerOpen, setBudPickerOpen] = useState(false);
  const [uncheckedBuds, setUncheckedBuds] = useState<Set<string>>(() => new Set());
  const [postCommit, setPostCommit] = useState<PostCommitInfo | null>(null);

  const budEntries = useMemo(() => {
    const list: Array<{ key: string; id: string }> = [];
    for (const [key, plant] of Object.entries(s.garden.layout)) {
      if (plant.stage === 'bud') list.push({ key, id: plant.id });
    }
    list.sort((a, b) => a.id.localeCompare(b.id, 'zh-Hans-CN') || a.key.localeCompare(b.key));
    return list;
  }, [s.garden.layout]);

  const todayGains = useMemo(
    () => s.log.filter((entry) => entry.date === todayText && isDailyGainEntry(entry)),
    [s.log, todayText],
  );
  const todayAdded = todayGains.reduce((sum, entry) => sum + entry.delta, 0);
  const albumSet = useMemo(() => new Set(s.garden.album), [s.garden.album]);

  const filteredFlowers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return flowers.filter((f) => {
      if (species !== '全部' && f.species !== species) return false;
      if (q && !f.id.toLowerCase().includes(q) && !f.species.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [species, query]);

  const cartItems = useMemo<Item[]>(() => {
    const items: Item[] = [];
    for (const [key, qty] of Object.entries(cart)) {
      if (qty <= 0) continue;
      const sep = key.indexOf('\u0000');
      if (sep <= 0) continue;
      const id = key.slice(0, sep);
      const st = key.slice(sep + 1) as Stage;
      items.push({ id, stage: st, qty });
    }
    return items;
  }, [cart]);

  const pastePreview = useMemo(() => {
    if (!pasteText.trim()) return { items: [] as Item[], errors: [] as string[] };
    return parseText(pasteText);
  }, [pasteText]);

  const activeItems = mode === 'pick' ? cartItems : pastePreview.items.filter((it) => it.qty > 0);
  const activeTotal = activeItems.reduce((sum, it) => sum + it.qty, 0);

  const adjustCart = (id: string, st: Stage, delta: number) => {
    const key = `${id}\u0000${st}`;
    setCart((prev) => {
      const nextQty = Math.max(0, (prev[key] ?? 0) + delta);
      if (nextQty === 0) {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: nextQty };
    });
  };

  const handleBloomAll = (subsetOnly: boolean) => {
    const targets = subsetOnly
      ? budEntries.filter((entry) => !uncheckedBuds.has(entry.key)).map((entry) => entry.key)
      : undefined;
    if (subsetOnly && (!targets || targets.length === 0)) {
      notify('请至少勾选 1 株要开花的花苞');
      return;
    }
    const { next, count } = bloomFieldBuds(s, targets);
    if (count === 0) {
      notify('田里暂时没有待开花的花苞');
      return;
    }
    update(next);
    setBudPickerOpen(false);
    setUncheckedBuds(new Set());
    notify(`已将 ${count} 株在田花苞转为成熟花，可以点击「今日微调」查看补位`);
  };

  const toggleBudCheck = (key: string) => {
    setUncheckedBuds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleCommit = () => {
    if (mode === 'paste' && pastePreview.errors.length > 0) {
      notify(pastePreview.errors[0] ?? '请先修正输入格式');
      return;
    }
    if (activeItems.length === 0) {
      notify('先点选或输入今天收获的花朵吧');
      return;
    }
    const prevAlbum = new Set(s.garden.album);
    const labelSummary = activeItems
      .slice(0, 4)
      .map((it) => `${it.id}${stages[it.stage]}+${it.qty}`)
      .join('、');
    const eventId = `daily:${todayText}:${Date.now().toString(36)}`;
    try {
      const nextSave = record(s, activeItems, eventId, `今日收获 ${labelSummary}`);
      const newlyUnlocked = Array.from(
        new Set(activeItems.filter((it) => !prevAlbum.has(it.id)).map((it) => it.id)),
      );
      const terminalAdded = Array.from(
        new Set(activeItems.filter((it) => isTerminalFlower(it.id)).map((it) => it.id)),
      );
      update(nextSave);
      setCart({});
      setPasteText('');
      setPostCommit({
        nextSave,
        totalAdded: activeTotal,
        newlyUnlocked,
        terminalAdded,
      });
      if (newlyUnlocked.length > 0) {
        notify(`已记入 +${activeTotal} 株，新点亮花谱：${newlyUnlocked.join('、')}`);
      } else {
        notify(`已记入今日手账 +${activeTotal} 株`);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : '录入失败，请检查数量');
    }
  };

  const selectedBudCount = budEntries.filter((entry) => !uncheckedBuds.has(entry.key)).length;

  return (
    <section className="pfhb" aria-label="今日备忘打卡" data-tour="harvest-bar">
      <div className="pfhb-bar">
        <div className="pfhb-summary">
          <span className="pfhb-icon-pill" aria-hidden="true">
            <Sprout size={18} />
          </span>
          <div className="pfhb-summary-text">
            <div className="pfhb-date-line">
              <span className="pfhb-date-chip">{todayText}</span>
              <strong>{todayAdded > 0 ? `今日已记 +${todayAdded} 株` : '今天收获了什么新花？'}</strong>
            </div>
            {todayAdded > 0 ? (
              <span className="pfhb-sub">已写入本地手账，随时可生成今日微调</span>
            ) : (
              <span className="pfhb-sub">记录新长出的花苞或新购花卉，自动同步图鉴</span>
            )}
          </div>
        </div>

        <div className="pfhb-actions">
          {budEntries.length > 0 && (
            <div className="pfhb-bud-group">
              <button
                type="button"
                className="pfhb-bloom-btn"
                onClick={() => handleBloomAll(false)}
                disabled={busy}
              >
                <Flower2 size={15} />
                昨日花苞已开花（{budEntries.length}）
              </button>
              <button
                type="button"
                className="pfhb-bud-toggle"
                aria-expanded={budPickerOpen}
                aria-label="筛选未开花的花苞"
                title="若有花苞还没开，点这里单独取消勾选"
                onClick={() => setBudPickerOpen((v) => !v)}
              >
                <ChevronDown size={15} className={budPickerOpen ? 'is-open' : undefined} />
              </button>
            </div>
          )}

          {isDesktop && (
            <button
              type="button"
              className={`pfhb-scan-btn${scanOpen ? ' is-open' : ''}`}
              aria-expanded={scanOpen}
              onClick={() => {
                setScanOpen((v) => !v);
                setExpanded(false);
                setBudPickerOpen(false);
              }}
            >
              <ScanSearch size={14} />
              识图同步
            </button>
          )}

          <button
            type="button"
            className={`primary pfhb-record-btn${expanded ? ' is-open' : ''}`}
            aria-expanded={expanded}
            onClick={() => {
              setExpanded((v) => !v);
              setScanOpen(false);
              setPostCommit(null);
            }}
          >
            {expanded ? <X size={15} /> : <Plus size={15} />}
            {expanded ? '收起录入' : '录入今日收获'}
          </button>
        </div>
      </div>

      {scanOpen && (
        <div className="pfhb-drawer pfhb-scan-drawer">
          <FlowerScanPanel
            s={s}
            update={update}
            notify={notify}
            onClose={() => setScanOpen(false)}
          />
        </div>
      )}

      {budPickerOpen && budEntries.length > 0 && (
        <div className="pfhb-bud-panel">
          <div className="pfhb-bud-panel-head">
            <span>勾选今天已经开花的在田花苞（未开花的取消勾选）</span>
            <button
              type="button"
              className="primary pfhb-small-btn"
              onClick={() => handleBloomAll(true)}
            >
              <Check size={14} />
              确认开花（{selectedBudCount}）
            </button>
          </div>
          <div className="pfhb-bud-chips">
            {budEntries.map((entry) => {
              const checked = !uncheckedBuds.has(entry.key);
              return (
                <button
                  key={entry.key}
                  type="button"
                  className={`pfhb-bud-chip${checked ? ' is-checked' : ''}`}
                  aria-pressed={checked}
                  onClick={() => toggleBudCheck(entry.key)}
                >
                  <Bloom id={entry.id} size={18} />
                  <span>{entry.id}</span>
                  <small>{fieldCoordLabel(s.garden, entry.key)}</small>
                  {checked && <Check size={13} />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {postCommit && (
        <div className="pfhb-celebrate" role="status">
          <div className="pfhb-celebrate-copy">
            <span className="pfhb-stamp">
              <Sparkles size={14} />
              已记入 +{postCommit.totalAdded}
            </span>
            {postCommit.newlyUnlocked.length > 0 && (
              <span className="pfhb-unlock-text">
                新收录花谱：<strong>{postCommit.newlyUnlocked.join('、')}</strong>
              </span>
            )}
            {postCommit.terminalAdded.length > 0 && (
              <span className="pfhb-term-text">
                <strong>{postCommit.terminalAdded.join('、')}</strong> 已是毕业珍品，不占繁育田，可在右侧「毕业珍品花架」查看
              </span>
            )}
          </div>
          <div className="pfhb-celebrate-actions">
            <button
              type="button"
              className="primary pfhb-small-btn"
              disabled={busy}
              onClick={() => {
                const target = postCommit.nextSave;
                setPostCommit(null);
                setExpanded(false);
                generate(target, 'daily');
              }}
            >
              <Sparkles size={14} />
              生成今日微调
            </button>
            <button
              type="button"
              className="pfhb-dismiss-btn"
              aria-label="关闭提示"
              onClick={() => setPostCommit(null)}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {expanded && (
        <div className="pfhb-drawer">
          <div className="pfhb-drawer-top">
            <div className="pfhb-mode-tabs" role="tablist" aria-label="录入方式">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'pick'}
                className={mode === 'pick' ? 'is-active' : undefined}
                onClick={() => setMode('pick')}
              >
                点选快录
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'paste'}
                className={mode === 'paste' ? 'is-active' : undefined}
                onClick={() => setMode('paste')}
              >
                <ClipboardPaste size={14} />
                文本粘贴
              </button>
            </div>

            {mode === 'pick' && (
              <div className="pfhb-stage-tabs" role="group" aria-label="阶段">
                {PICK_STAGES.map((st) => (
                  <button
                    key={st.key}
                    type="button"
                    className={stage === st.key ? 'is-active' : undefined}
                    onClick={() => setStage(st.key)}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {mode === 'pick' ? (
            <>
              <div className="pfhb-filter-row">
                <div className="pfhb-species-strip" role="group" aria-label="花系筛选">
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
                <label className="pfhb-search">
                  <Search size={14} aria-hidden="true" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜花名…"
                    aria-label="搜索花名"
                  />
                </label>
              </div>

              <div className="pfhb-flower-grid">
                {filteredFlowers.map((fl) => {
                  const key = `${fl.id}\u0000${stage}`;
                  const qty = cart[key] ?? 0;
                  const unlocked = albumSet.has(fl.id);
                  const terminal = isTerminalFlower(fl.id);
                  const q = quality(fl.id);
                  return (
                    <div
                      key={fl.id}
                      className={`pfhb-flower-card${qty > 0 ? ' is-picked' : ''}`}
                    >
                      <button
                        type="button"
                        className="pfhb-flower-main"
                        onClick={() => adjustCart(fl.id, stage, 1)}
                        title={`点击 +1 ${fl.id}（${stages[stage]}）`}
                      >
                        <Bloom id={fl.id} size={30} />
                        <span className="pfhb-flower-name">{fl.id}</span>
                        <span className="pfhb-flower-tags">
                          {!unlocked && <em className="is-new">新花谱</em>}
                          {terminal && (
                            <em className={`is-term is-${q}`}>{q === 'gold' ? '毕业金花' : '毕业紫花'}</em>
                          )}
                        </span>
                      </button>
                      {qty > 0 && (
                        <div className="pfhb-qty-badge">
                          <button
                            type="button"
                            aria-label={`减少 ${fl.id}`}
                            onClick={() => adjustCart(fl.id, stage, -1)}
                          >
                            <Minus size={11} />
                          </button>
                          <span>{qty}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="pfhb-paste-wrap">
              <textarea
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                rows={3}
                placeholder="例如：2个炽橙向日葵花苞、1个粉雏菊花苞、3个红玫瑰花株"
                aria-label="粘贴今日收获文本"
              />
              {pastePreview.errors.length > 0 && (
                <div className="pfhb-paste-err">{pastePreview.errors.join('；')}</div>
              )}
              {pastePreview.items.length > 0 && (
                <div className="pfhb-paste-chips">
                  {pastePreview.items.map((it, idx) => (
                    <span key={`${it.id}-${it.stage}-${idx}`} className="pfhb-paste-chip">
                      <Bloom id={it.id} size={18} />
                      {it.id}（{stages[it.stage]}）+{it.qty}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          <footer className="pfhb-drawer-foot">
            <div className="pfhb-cart-summary">
              {activeItems.length > 0 ? (
                <>
                  <span>已选 <strong>{activeTotal}</strong> 株：</span>
                  <span className="pfhb-cart-names">
                    {activeItems
                      .slice(0, 5)
                      .map((it) => `${it.id}${stages[it.stage]}×${it.qty}`)
                      .join(' · ')}
                    {activeItems.length > 5 ? ` 等 ${activeItems.length} 项` : ''}
                  </span>
                </>
              ) : (
                <span className="pfhb-cart-empty">点选花朵卡片即可 +1 计数</span>
              )}
            </div>
            <div className="pfhb-foot-btns">
              {mode === 'pick' && activeTotal > 0 && (
                <button type="button" className="pfhb-clear-btn" onClick={() => setCart({})}>
                  清空
                </button>
              )}
              <button
                type="button"
                className="primary pfhb-commit-btn"
                disabled={activeTotal === 0 || (mode === 'paste' && pastePreview.errors.length > 0)}
                onClick={handleCommit}
              >
                <Check size={15} />
                记入今日手账{activeTotal > 0 ? `（+${activeTotal}）` : ''}
              </button>
            </div>
          </footer>
        </div>
      )}
    </section>
  );
}
