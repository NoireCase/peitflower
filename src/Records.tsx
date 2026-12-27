import { useMemo, useState } from 'react';
import { ClipboardPaste, Gift, Minus, Plus, ScanSearch, Search, Sparkles, X } from 'lucide-react';
import { flowers, isTerminalFlower, quality, stages, today } from './data';
import { parseText, record } from './store';
import type { Item, Stage } from './model';
import { Bloom, type Props } from './ui';
import { SharePanel } from './SharePanel';
import { FlowerScanPanel } from './FlowerScanPanel';
import { Planner } from './Planner';
import { loadStockView, saveStockView, type StockViewPrefs } from './stockView';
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

export function Stock({ s, update, notify }: Props) {
  const g = s.garden;
  const [species, setSpecies] = useState<string>('全部');
  const [query, setQuery] = useState('');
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

  const [pasteText, setPasteText] = useState('');
  const [sellFlower, setSellFlower] = useState(flowers[0]?.id ?? '');
  const [sellStage, setSellStage] = useState<Stage>('plant');
  const [sellQty, setSellQty] = useState(1);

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
    let kinds = 0;
    for (const f of flowers) {
      const row = g.stock[f.id];
      const bag = row ? row.seed + row.seedling + row.bud + row.plant : 0;
      const fld = plantedByFlower.get(f.id) ?? 0;
      bagTotal += bag;
      fieldTotal += fld;
      if (bag + fld > 0) kinds += 1;
    }
    return { bagTotal, fieldTotal, kinds };
  }, [g.stock, plantedByFlower]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return flowers.filter((f) => {
      if (species !== '全部' && f.species !== species) return false;
      if (q && !f.id.toLowerCase().includes(q) && !f.species.toLowerCase().includes(q)) return false;
      if (onlyOwned) {
        const row = g.stock[f.id];
        const bag = row ? row.seed + row.seedling + row.bud + row.plant : 0;
        const fld = plantedByFlower.get(f.id) ?? 0;
        if (bag + fld === 0) return false;
      }
      return true;
    });
  }, [species, query, onlyOwned, g.stock, plantedByFlower]);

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

  const visibleStages: Stage[] = showSeeds ? STAGES : ['plant', 'bud'];

  return (
    <div className="pfbg">
      <header className="pfbg-head">
        <div className="pfbg-title">
          <h1>背包</h1>
          <div className="pfbg-pills">
            <span>{totals.kinds} 种</span>
            <span>包里 {totals.bagTotal}</span>
            <span>田间 {totals.fieldTotal}</span>
          </div>
        </div>

        <div className="pfbg-actions">
          <button
            type="button"
            className={panel === 'scan' ? 'is-active' : undefined}
            onClick={() => setPanel(panel === 'scan' ? 'none' : 'scan')}
          >
            <ScanSearch size={14} />
            识图读取
          </button>
          <button
            type="button"
            className={panel === 'paste' ? 'is-active' : undefined}
            onClick={() => setPanel(panel === 'paste' ? 'none' : 'paste')}
          >
            <ClipboardPaste size={14} />
            批量文本
          </button>
          <button
            type="button"
            className={panel === 'share' ? 'is-active' : undefined}
            onClick={() => setPanel(panel === 'share' ? 'none' : 'share')}
          >
            <Sparkles size={14} />
            分享码
          </button>
          <button
            type="button"
            className={panel === 'sell' ? 'is-active' : undefined}
            onClick={() => setPanel(panel === 'sell' ? 'none' : 'sell')}
          >
            <Gift size={14} />
            出售与赠送
          </button>
        </div>
      </header>

      {panel === 'scan' && (
        <FlowerScanPanel
          s={s}
          update={update}
          notify={notify}
          onClose={() => setPanel('none')}
        />
      )}

      {panel === 'paste' && (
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

      {panel === 'share' && (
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

      {panel === 'sell' && (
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

      <div className="pfbg-filter-bar">
        <div className="pfbg-species">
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

        <div className="pfbg-filter-right">
          <label className="pfbg-toggle">
            <input
              type="checkbox"
              checked={onlyOwned}
              onChange={(e) => updateView({ onlyOwned: e.target.checked })}
            />
            仅看持有
          </label>
          <label className="pfbg-toggle">
            <input
              type="checkbox"
              checked={showSeeds}
              onChange={(e) => updateView({ showSeeds: e.target.checked })}
            />
            种子/花苗
          </label>
          <label className="pfbg-search">
            <Search size={14} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜花名…"
            />
          </label>
        </div>
      </div>

      <div className="pfbg-grid">
        {filtered.map((fl) => {
          const row = g.stock[fl.id] ?? { seed: 0, seedling: 0, bud: 0, plant: 0 };
          const bagSum = row.seed + row.seedling + row.bud + row.plant;
          const fld = plantedByFlower.get(fl.id) ?? 0;
          const q = quality(fl.id);
          const term = isTerminalFlower(fl.id);
          return (
            <article key={fl.id} className={`pfbg-slot${bagSum + fld > 0 ? ' is-owned' : ''}`}>
              <div className="pfbg-slot-top">
                <span className="pfbg-bloom-wrap">
                  <Bloom id={fl.id} size={36} />
                </span>
                <div className="pfbg-slot-meta">
                  <div className="pfbg-slot-name">
                    <strong>{fl.id}</strong>
                    {term && <em className={`pfbg-q is-${q}`}>{q === 'gold' ? '金' : '紫'}</em>}
                  </div>
                  <span className="pfbg-field-count">田间 {fld}</span>
                </div>
                <span className="pfbg-total-badge">{bagSum}</span>
              </div>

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
                        <Minus size={11} />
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
                        <Plus size={11} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

/** 兼容旧 daily 路由：直接进入【问田】并默认展开顶部收获录入条。 */
export function Daily(props: Props) {
  return <Planner {...props} autoOpenHarvest />;
}
