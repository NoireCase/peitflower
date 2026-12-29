import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Hand } from 'lucide-react';
import './tour.css';

export type TourSegment = string | { hl: string };

export type TourStepDef = {
  targetSelector: string;
  title: string;
  bullets: readonly (readonly TourSegment[])[];
  nextLabel?: string;
  /** 气泡相对高亮区的水平对齐方式（下方/上方空间充足时生效）。 */
  align?: 'left' | 'center' | 'right';
  /** 纯视觉指引鼠标指向的选择器（只做提示动画，绝不自动点击）。 */
  pointToSelector?: string;
  /** 等待玩家自己点击页面元素完成动作，禁止软件代点。 */
  waitForUserAction?: boolean;
  /** 等待玩家操作时的按钮禁用提示文案。 */
  pendingLabel?: string;
  /** 交互式「你来试试」提示文案；配置后未完成前提示先尝试互动。 */
  interactionPrompt?: string;
  /** 完成交互后的鼓励提示文案。 */
  interactionDoneLabel?: string;
  /** 当前交互是否已完成。 */
  interactionCompleted?: boolean;
};

type RectBox = { left: number; top: number; width: number; height: number };
type PointPos = { x: number; y: number };

export type TourOverlayProps = {
  steps: readonly TourStepDef[];
  stepIndex: number;
  onNext: () => void;
  onSkip: () => void;
};

const PAD = 8;

function measureTarget(selector: string): RectBox | null {
  if (typeof document === 'undefined') return null;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const left = Math.max(0, r.left - PAD);
  const top = Math.max(0, r.top - PAD);
  const right = Math.min(window.innerWidth, r.right + PAD);
  const bottom = Math.min(window.innerHeight, r.bottom + PAD);
  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function measureCenter(selector: string): PointPos | null {
  if (typeof document === 'undefined') return null;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

export function TourOverlay({ steps, stepIndex, onNext, onSkip }: TourOverlayProps) {
  const step = steps[stepIndex];
  const [rect, setRect] = useState<RectBox | null>(null);
  const [hintPt, setHintPt] = useState<PointPos | null>(null);
  const [vw, setVw] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280));
  const [vh, setVh] = useState(() => (typeof window !== 'undefined' ? window.innerHeight : 720));
  const bubbleRef = useRef<HTMLDivElement>(null);
  const [bubbleH, setBubbleH] = useState(280);

  useEffect(() => {
    if (!step) return undefined;
    const sync = () => {
      setVw(window.innerWidth);
      setVh(window.innerHeight);
      setRect(measureTarget(step.targetSelector));
      setHintPt(step.pointToSelector ? measureCenter(step.pointToSelector) : null);
    };
    sync();
    const t = window.setTimeout(sync, 160);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
    };
  }, [step, stepIndex, step?.pointToSelector]);

  useLayoutEffect(() => {
    const el = bubbleRef.current;
    if (!el) return;
    const h = Math.ceil(el.getBoundingClientRect().height);
    if (h > 0 && Math.abs(h - bubbleH) > 2) setBubbleH(h);
  }, [step, stepIndex, vw, vh, bubbleH]);

  if (!step) return null;

  const isLast = stepIndex >= steps.length - 1;
  const needsInteraction = Boolean(step.waitForUserAction || (step.interactionPrompt && !step.interactionCompleted));
  const bubbleW = Math.min(340, vw - 32);
  let bubbleLeft = (vw - bubbleW) / 2;
  let bubbleTop = vh - bubbleH - 16;

  if (rect) {
    const spaceBelow = vh - (rect.top + rect.height);
    const spaceAbove = rect.top;
    const spaceRight = vw - (rect.left + rect.width);
    const spaceLeft = rect.left;

    const alignedLeft = (): number => {
      if (step.align === 'right') {
        return Math.max(16, Math.min(vw - bubbleW - 16, rect.left + rect.width - bubbleW - 12));
      }
      if (step.align === 'center') {
        return Math.max(16, Math.min(vw - bubbleW - 16, rect.left + (rect.width - bubbleW) / 2));
      }
      return Math.max(16, Math.min(vw - bubbleW - 16, rect.left + 16));
    };

    if (spaceBelow >= bubbleH + 28) {
      bubbleTop = rect.top + rect.height + 14;
      bubbleLeft = alignedLeft();
    } else if (spaceAbove >= bubbleH + 28) {
      bubbleTop = rect.top - bubbleH - 14;
      bubbleLeft = alignedLeft();
    } else if (spaceRight >= bubbleW + 24) {
      bubbleLeft = rect.left + rect.width + 16;
      bubbleTop = rect.top + 12;
    } else if (spaceLeft >= bubbleW + 24) {
      bubbleLeft = rect.left - bubbleW - 16;
      bubbleTop = rect.top + 12;
    } else {
      bubbleLeft = (vw - bubbleW) / 2;
      bubbleTop = vh - bubbleH - 20;
    }
  }
  bubbleLeft = Math.max(16, Math.min(vw - bubbleW - 16, bubbleLeft));
  bubbleTop = Math.max(16, Math.min(vh - bubbleH - 16, bubbleTop));

  const handleNextClick = () => {
    if (needsInteraction) return;
    onNext();
  };

  // 4 块独立暗色遮罩围绕高亮区，确保抠空区 100% 可拖动、缩放、点击
  const topH = rect ? rect.top : vh;
  const bottomTop = rect ? rect.top + rect.height : vh;
  const bottomH = Math.max(0, vh - bottomTop);
  const midTop = rect ? rect.top : 0;
  const midH = rect ? rect.height : 0;
  const leftW = rect ? rect.left : 0;
  const rightLeft = rect ? rect.left + rect.width : vw;
  const rightW = Math.max(0, vw - rightLeft);

  return (
    <div className="pftour-root" role="dialog" aria-modal="false" aria-label={step.title}>
      <div className="pftour-scrim" style={{ left: 0, top: 0, width: vw, height: topH }} />
      {rect && (
        <>
          <div className="pftour-scrim" style={{ left: 0, top: bottomTop, width: vw, height: bottomH }} />
          <div className="pftour-scrim" style={{ left: 0, top: midTop, width: leftW, height: midH }} />
          <div className="pftour-scrim" style={{ left: rightLeft, top: midTop, width: rightW, height: midH }} />
          <div
            className="pftour-ring"
            style={{
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            }}
          />
        </>
      )}

      {hintPt && (
        <div
          className="pftour-hint-pointer"
          style={{ left: hintPt.x, top: hintPt.y }}
          aria-hidden="true"
        >
          <span className="pftour-hint-ring" />
          <svg className="pftour-hint-arrow" width="28" height="28" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 3L19 12L12.5 13.5L9.5 20L5 3Z"
              fill="#FAF7EE"
              stroke="#38352F"
              strokeWidth="2"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      )}

      <div
        ref={bubbleRef}
        className="pftour-bubble"
        style={{
          left: bubbleLeft,
          top: bubbleTop,
          width: bubbleW,
        }}
      >
        <div className="pftour-meta">
          <span className="pftour-badge">
            {stepIndex + 1} / {steps.length}
          </span>
        </div>
        <h3 className="pftour-title">{step.title}</h3>
        <ul className="pftour-bullets">
          {step.bullets.map((line, i) => (
            <li key={i}>
              {line.map((seg, j) =>
                typeof seg === 'string' ? (
                  <span key={j}>{seg}</span>
                ) : (
                  <mark key={j} className="pftour-hl">
                    {seg.hl}
                  </mark>
                ),
              )}
            </li>
          ))}
        </ul>

        {step.interactionPrompt && (
          <div className={`pftour-try${step.interactionCompleted ? ' is-done' : ''}`}>
            {step.interactionCompleted ? (
              <>
                <Check size={14} strokeWidth={2.8} />
                <span>{step.interactionDoneLabel ?? '太棒了，已完成！'}</span>
              </>
            ) : (
              <>
                <Hand size={14} strokeWidth={2.2} />
                <span>{step.interactionPrompt}</span>
              </>
            )}
          </div>
        )}

        <div className="pftour-actions">
          <button
            type="button"
            className="pftour-skip"
            onClick={onSkip}
          >
            跳过引导
          </button>
          <button
            type="button"
            className="pftour-next"
            disabled={needsInteraction}
            onClick={handleNextClick}
          >
            {needsInteraction
              ? (step.pendingLabel ?? '请先完成上方操作')
              : (step.nextLabel ?? (isLast ? '开始种花' : '下一步'))}
          </button>
        </div>
      </div>
    </div>
  );
}
