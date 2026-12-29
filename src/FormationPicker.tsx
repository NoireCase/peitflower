import { Check, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Formation } from './model';
import './formation-picker.css';

export type FormationTag = {
  label: string;
  tone: 'pro' | 'con';
};

export type FormationCardMeta = {
  id: Formation;
  name: string;
  shortName: string;
  recommended?: boolean;
  tagline: string;
  tags: readonly FormationTag[];
  /** 预留后续替换正式示意图的路径；为空时渲染简洁 SVG 图示。 */
  diagramSrc?: string;
};

export const FORMATION_CARDS: readonly FormationCardMeta[] = [
  {
    id: 'optimal',
    name: '自动最优',
    shortName: '自动最优',
    recommended: true,
    tagline: '系统自动挑高产摆法',
    tags: [
      { label: '省心', tone: 'pro' },
      { label: '高产', tone: 'pro' },
      { label: '自动搭配', tone: 'pro' },
      { label: '排法不统一', tone: 'con' },
      { label: '不易一眼认新花', tone: 'con' },
    ],
  },
  {
    id: 'rows',
    name: '严格隔行横排',
    shortName: '隔行横排',
    tagline: '种一行、空一行',
    tags: [
      { label: '整齐好看', tone: 'pro' },
      { label: '空行一眼认新花', tone: 'pro' },
      { label: '易核对', tone: 'pro' },
      { label: '费格数', tone: 'con' },
    ],
  },
  {
    id: 'channels',
    name: '三行通道',
    shortName: '三行通道',
    tagline: '两行花夹一行空道',
    tags: [
      { label: '空道好认新花', tone: 'pro' },
      { label: '空间均衡', tone: 'pro' },
      { label: '略紧凑', tone: 'con' },
    ],
  },
  {
    id: 'checker',
    name: '棋盘格',
    shortName: '棋盘格',
    tagline: '黑白格交错摆放',
    tags: [
      { label: '防串色', tone: 'pro' },
      { label: '出苗位多', tone: 'pro' },
      { label: '格数减半', tone: 'con' },
      { label: '不易一眼认新花', tone: 'con' },
    ],
  },
  {
    id: 'dense',
    name: '极限高密阵',
    shortName: '极限高密',
    tagline: '只在关键处留出苗位',
    tags: [
      { label: '极省地', tone: 'pro' },
      { label: '触发最高', tone: 'pro' },
      { label: '摆着费眼', tone: 'con' },
      { label: '难一眼认新花', tone: 'con' },
    ],
  },
];

export function formationCardOf(id: Formation): FormationCardMeta {
  return FORMATION_CARDS.find((card) => card.id === id) ?? FORMATION_CARDS[0]!;
}

// 0=空地（出苗位），1=橙色亲本，2=黄色亲本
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
        <rect x="0" y="0" width={width} height={height} rx="8" fill="#F3F7EC" />
        {rows.map((row, r) =>
          row.map((val, c) => {
            const x = pad + c * (cell + gap);
            const y = pad + r * (cell + gap);
            const fill = val === 1 ? '#F59C42' : val === 2 ? '#F4CD4D' : '#EBF6DE';
            const stroke = val === 0 ? '#7DAE4D' : val === 1 ? '#D97D22' : '#D2A929';
            return (
              <g key={`${r}-${c}`}>
                <rect
                  x={x}
                  y={y}
                  width={cell}
                  height={cell}
                  rx="4"
                  fill={fill}
                  stroke={stroke}
                  strokeWidth="1"
                  strokeDasharray={val === 0 ? '3 2' : undefined}
                />
                {val > 0 && (
                  <circle
                    cx={x + cell / 2}
                    cy={y + cell / 2}
                    r="3.2"
                    fill={val === 1 ? '#FFE1B8' : '#FFF7CF'}
                  />
                )}
              </g>
            );
          }),
        )}
      </svg>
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

            <div className="pff-tags">
              {card.tags.map((tag) => (
                <span key={tag.label} className={`pff-tag is-${tag.tone}`}>
                  {tag.label}
                </span>
              ))}
            </div>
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
            <p className="pff-modal-sub">重视一眼认新花、少费眼可选「隔行横排 / 三行通道」；追求极限出花效率可选「自动最优 / 极限高密」。</p>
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
