import { Check, Sparkles, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Formation } from './model';
import './formation-picker.css';

export type FormationCardMeta = {
  id: Formation;
  name: string;
  shortName: string;
  recommended?: boolean;
  tagline: string;
  pros: string;
  cons: string;
  bestFor: string;
  /** 预留后续替换正式示意图的路径；为空时渲染简洁 SVG 占位图。 */
  diagramSrc?: string;
};

export const FORMATION_CARDS: readonly FormationCardMeta[] = [
  {
    id: 'optimal',
    name: '自动最优',
    shortName: '自动最优',
    recommended: true,
    tagline: '系统自动帮你挑效率最高的摆法',
    pros: '不用动脑，通常杂交机会最多、土地利用率最高',
    cons: '不同花田可能出现不同排法，不如纯横排工整',
    bestFor: '绝大多数玩家直接选这个',
  },
  {
    id: 'rows',
    name: '严格隔行横排',
    shortName: '隔行横排',
    tagline: '种一行、空一行，整整齐齐',
    pros: '最好看、最容易照着种和每天收花，一眼核对不出错',
    cons: '约一半格子留空，地少时装不下太多花',
    bestFor: '喜欢整齐、地比较宽裕或想省心核对的玩家',
  },
  {
    id: 'channels',
    name: '三行通道（双行夹空）',
    shortName: '三行通道',
    tagline: '两行花夹一行空道',
    pros: '比隔行横排多装约三分之一的花，同时依然横平竖直比较整齐',
    cons: '比隔行横排稍密一点，收花时要多看半眼',
    bestFor: '觉得隔行太占地方、又不想摆太密的玩家',
  },
  {
    id: 'checker',
    name: '棋盘格',
    shortName: '棋盘格',
    tagline: '像国际象棋黑白格一样错开摆',
    pros: '每株花上下左右都是空位，最不容易串色，出苗空位非常充足',
    cons: '只能种一半格子，整体斜着看需要适应',
    bestFor: '追求防串色、或稀有亲本怕浪费出苗位时',
  },
  {
    id: 'dense',
    name: '极限高密阵',
    shortName: '极限高密',
    tagline: '几乎铺满整块地，只在边角和关键处留出苗位',
    pros: '杂交触发次数最高、最省地，小花田也能挤出高产出',
    cons: '摆法最复杂，手动照着种比较费眼神',
    bestFor: '花田很小（如 3×3、4×4）或花多地少、追求极限效率时',
  },
];

export function formationCardOf(id: Formation): FormationCardMeta {
  return FORMATION_CARDS.find((card) => card.id === id) ?? FORMATION_CARDS[0]!;
}

// 0=空地，1=橙色亲本，2=黄色亲本
const DIAGRAM_GRIDS: Record<Formation, readonly (readonly (0 | 1 | 2)[])[]> = {
  optimal: [
    [0, 1, 2, 0, 0, 1, 2, 0],
    [2, 1, 2, 1, 2, 1, 2, 1],
    [2, 1, 2, 1, 2, 1, 2, 1],
    [0, 1, 2, 0, 0, 1, 2, 0],
  ],
  rows: [
    [1, 2, 1, 2, 1, 2, 1, 2],
    [0, 0, 0, 0, 0, 0, 0, 0],
    [1, 2, 1, 2, 1, 2, 1, 2],
    [0, 0, 0, 0, 0, 0, 0, 0],
  ],
  channels: [
    [1, 2, 1, 2, 1, 2, 1, 2],
    [1, 2, 1, 2, 1, 2, 1, 2],
    [0, 0, 0, 0, 0, 0, 0, 0],
    [1, 2, 1, 2, 1, 2, 1, 2],
  ],
  checker: [
    [1, 0, 1, 0, 1, 0, 1, 0],
    [0, 2, 0, 2, 0, 2, 0, 2],
    [1, 0, 1, 0, 1, 0, 1, 0],
    [0, 2, 0, 2, 0, 2, 0, 2],
  ],
  dense: [
    [0, 1, 2, 0, 0, 1, 2, 0],
    [2, 1, 2, 1, 2, 1, 2, 1],
    [2, 1, 2, 1, 2, 1, 2, 1],
    [0, 1, 2, 0, 0, 1, 2, 0],
  ],
};

export function FormationDiagram({
  formation,
  diagramSrc,
}: {
  formation: Formation;
  diagramSrc?: string;
}) {
  if (diagramSrc) {
    return (
      <div className="pff-diagram">
        <img className="pff-diagram-img" src={diagramSrc} alt={`${formationCardOf(formation).name}示意图`} />
      </div>
    );
  }
  const rows = DIAGRAM_GRIDS[formation];
  const cell = 18;
  const gap = 3;
  const pad = 6;
  const width = pad * 2 + 8 * cell + 7 * gap;
  const height = pad * 2 + 4 * cell + 3 * gap;

  return (
    <div className="pff-diagram" aria-hidden="true">
      <svg className="pff-diagram-svg" viewBox={`0 0 ${width} ${height}`} role="presentation">
        <rect x="0" y="0" width={width} height={height} rx="8" fill="#f3f7f2" />
        {rows.map((row, r) =>
          row.map((val, c) => {
            const x = pad + c * (cell + gap);
            const y = pad + r * (cell + gap);
            const fill = val === 1 ? '#f59c42' : val === 2 ? '#f4cd4d' : '#ffffff';
            const stroke = val === 0 ? '#d8e2d9' : val === 1 ? '#d97d22' : '#d2a929';
            return (
              <g key={`${r}-${c}`}>
                <rect x={x} y={y} width={cell} height={cell} rx="4" fill={fill} stroke={stroke} strokeWidth="1" />
                {val > 0 && (
                  <circle
                    cx={x + cell / 2}
                    cy={y + cell / 2}
                    r="3.2"
                    fill={val === 1 ? '#ffe1b8' : '#fff7cf'}
                  />
                )}
              </g>
            );
          }),
        )}
      </svg>
      <span className="pff-diagram-badge">
        {formation === 'optimal' ? (
          <>
            <Sparkles size={10} />
            自动择优 · 示意占位
          </>
        ) : (
          '示意占位'
        )}
      </span>
    </div>
  );
}

export type FormationPickerProps = {
  value: Formation;
  onChange: (fm: Formation) => void;
  variant?: 'grid' | 'modal';
  onApplyAndPlan?: (fm: Formation) => void;
  onClose?: () => void;
  busy?: boolean;
};

export function FormationPicker({
  value,
  onChange,
  variant = 'grid',
  onApplyAndPlan,
  onClose,
  busy = false,
}: FormationPickerProps) {
  const [draft, setDraft] = useState<Formation>(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const active = variant === 'modal' ? draft : value;

  const selectCard = (id: Formation) => {
    if (variant === 'modal') setDraft(id);
    else onChange(id);
  };

  const grid = (
    <div className="pff-grid" role="radiogroup" aria-label="摆放阵型选择">
      {FORMATION_CARDS.map((card) => {
        const selected = active === card.id;
        return (
          <button
            key={card.id}
            type="button"
            role="radio"
            aria-checked={selected}
            className={`pff-card${selected ? ' is-selected' : ''}`}
            onClick={() => selectCard(card.id)}
          >
            <div className="pff-card-head">
              <div className="pff-card-title-row">
                <strong className="pff-card-name">{card.name}</strong>
                {card.recommended && <span className="pff-rec-badge">推荐</span>}
              </div>
              <span className="pff-radio-mark" aria-hidden="true">
                {selected && <Check size={12} strokeWidth={3} />}
              </span>
            </div>

            <FormationDiagram formation={card.id} diagramSrc={card.diagramSrc} />

            <p className="pff-tagline">{card.tagline}</p>

            <dl className="pff-meta">
              <div>
                <dt className="is-pro">优点</dt>
                <dd>{card.pros}</dd>
              </div>
              <div>
                <dt className="is-con">缺点</dt>
                <dd>{card.cons}</dd>
              </div>
              <div>
                <dt className="is-fit">适合</dt>
                <dd>{card.bestFor}</dd>
              </div>
            </dl>
          </button>
        );
      })}
    </div>
  );

  if (variant !== 'modal') return grid;

  return (
    <div
      className="pff-backdrop"
      onClick={() => {
        if (!busy) onClose?.();
      }}
    >
      <section
        className="pff-modal"
        role="dialog"
        aria-modal="true"
        aria-label="选择摆放阵型"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="pff-modal-head">
          <div>
            <h2>选择花田摆放阵型</h2>
            <p className="pff-modal-sub">图示为 8×4 占位示意，后续会补充正式图片。切换后可立即重排查看效果。</p>
          </div>
          <button
            type="button"
            className="pff-close-btn"
            aria-label="关闭阵型选择"
            disabled={busy}
            onClick={() => onClose?.()}
          >
            <X size={18} />
          </button>
        </header>

        <div className="pff-modal-body">{grid}</div>

        <footer className="pff-modal-foot">
          <span className="pff-foot-note">
            当前选中：<strong>{formationCardOf(draft).name}</strong>
          </span>
          <div className="pff-foot-actions">
            <button
              type="button"
              className="pff-btn"
              disabled={busy}
              onClick={() => {
                onChange(draft);
                onClose?.();
              }}
            >
              仅切换阵型
            </button>
            {onApplyAndPlan && (
              <button
                type="button"
                className="pff-btn is-primary"
                disabled={busy}
                onClick={() => onApplyAndPlan(draft)}
              >
                {busy ? '计算中…' : '应用并重新规划'}
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}
