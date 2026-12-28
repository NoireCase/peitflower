import { useEffect, useRef, useState } from 'react';
import { Check, Hand } from 'lucide-react';
import './tour.css';

export type TourSegment = string | { hl: string };

export type TourStepDef = {
  targetSelector: string;
  title: string;
  bullets: readonly (readonly TourSegment[])[];
  nextLabel?: string;
  /** 切到下一步前，用模拟鼠标光标滑到此按钮上并执行真实点击。 */
  clickBeforeNextSelector?: string;
  /** 交互式「你来试试」提示文案；配置后未完成前提示先尝试互动。 */
  interactionPrompt?: string;
  /** 完成交互后的鼓励提示文案。 */
  interactionDoneLabel?: string;
  /** 当前交互是否已完成。 */
  interactionCompleted?: boolean;
};

type RectBox = { left: number; top: number; width: number; height: number };
type CursorAnim = { x: number; y: number; clicking: boolean; visible: boolean };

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

export function TourOverlay({ steps, stepIndex, onNext, onSkip }: TourOverlayProps) {
  const step = steps[stepIndex];
  const [rect, setRect] = useState<RectBox | null>(null);
  const [vw, setVw] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280));
  const [vh, setVh] = useState(() => (typeof window !== 'undefined' ? window.innerHeight : 720));
  const [animating, setAnimating] = useState(false);
  const [cursor, setCursor] = useState<CursorAnim | null>(null);
  const timersRef = useRef<number[]>([]);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const advancingRef = useRef(false);

  const clearTimers = () => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  };

  useEffect(() => {
    return () => clearTimers();
  }, []);

  useEffect(() => {
    setAnimating(false);
    setCursor(null);
    advancingRef.current = false;
    clearTimers();
    if (!step) return undefined;
    const sync = () => {
      setVw(window.innerWidth);
      setVh(window.innerHeight);
      setRect(measureTarget(step.targetSelector));
    };
    sync();
    const t = window.setTimeout(sync, 140);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
    };
  }, [step, stepIndex]);

  if (!step) return null;

  const isLast = stepIndex >= steps.length - 1;
  const needsInteraction = Boolean(step.interactionPrompt && !step.interactionCompleted);
  const bubbleW = Math.min(372, vw - 32);
  let bubbleLeft = (vw - bubbleW) / 2;
  let bubbleTop = vh - 250;

  if (rect) {
    const spaceBelow = vh - (rect.top + rect.height);
    const spaceAbove = rect.top;
    const spaceRight = vw - (rect.left + rect.width);
    const spaceLeft = rect.left;

    if (spaceBelow >= 230) {
      bubbleTop = rect.top + rect.height + 14;
      bubbleLeft = Math.max(16, Math.min(vw - bubbleW - 16, rect.left + 16));
    } else if (spaceAbove >= 230) {
      bubbleTop = Math.max(16, rect.top - 224);
      bubbleLeft = Math.max(16, Math.min(vw - bubbleW - 16, rect.left + 16));
    } else if (spaceLeft >= bubbleW + 24) {
      bubbleLeft = rect.left - bubbleW - 16;
      bubbleTop = Math.max(16, Math.min(vh - 240, rect.top + 16));
    } else if (spaceRight >= bubbleW + 24) {
      bubbleLeft = rect.left + rect.width + 16;
      bubbleTop = Math.max(16, Math.min(vh - 240, rect.top + 16));
    } else {
      bubbleLeft = Math.max(16, Math.min(vw - bubbleW - 16, (vw - bubbleW) / 2));
      bubbleTop = Math.max(16, Math.min(vh - 240, vh - 250));
    }
  }

  const handleNextClick = () => {
    if (animating || advancingRef.current || needsInteraction) return;
    const targetSel = step.clickBeforeNextSelector;
    if (!targetSel || typeof document === 'undefined') {
      advancingRef.current = true;
      onNext();
      return;
    }
    const targetEl = document.querySelector<HTMLElement>(targetSel);
    if (!targetEl) {
      advancingRef.current = true;
      onNext();
      return;
    }
    const tr = targetEl.getBoundingClientRect();
    if (tr.width <= 0 || tr.height <= 0) {
      advancingRef.current = true;
      onNext();
      return;
    }
    const nb = nextBtnRef.current?.getBoundingClientRect();
    const startX = nb ? nb.left + nb.width / 2 : bubbleLeft + bubbleW - 44;
    const startY = nb ? nb.top + nb.height / 2 : bubbleTop + 160;
    const destX = tr.left + tr.width / 2;
    const destY = tr.top + tr.height / 2;

    setAnimating(true);
    advancingRef.current = true;
    setCursor({ x: startX, y: startY, clicking: false, visible: true });

    // ~1.5s 真实鼠标滑移 -> 停顿 -> 按下波纹 -> 真实点击目标按钮 -> 进入下一步
    const t1 = window.setTimeout(() => {
      setCursor({ x: destX, y: destY, clicking: false, visible: true });
    }, 40);
    const t2 = window.setTimeout(() => {
      setCursor({ x: destX, y: destY, clicking: true, visible: true });
    }, 1040);
    const t3 = window.setTimeout(() => {
      try {
        targetEl.click();
      } catch {
        // 忽略无 DOM 事件环境
      }
    }, 1220);
    const t4 = window.setTimeout(() => {
      setCursor(null);
      setAnimating(false);
      onNext();
    }, 1520);
    timersRef.current = [t1, t2, t3, t4];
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

      {cursor?.visible && (
        <div
          className={`pftour-cursor${cursor.clicking ? ' is-click' : ''}`}
          style={{ transform: `translate(${cursor.x}px, ${cursor.y}px)` }}
          aria-hidden="true"
        >
          {cursor.clicking && <span className="pftour-ripple" />}
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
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
            disabled={animating}
            onClick={() => {
              clearTimers();
              setCursor(null);
              setAnimating(false);
              advancingRef.current = false;
              onSkip();
            }}
          >
            跳过引导
          </button>
          <button
            ref={nextBtnRef}
            type="button"
            className="pftour-next"
            disabled={animating || needsInteraction}
            onClick={handleNextClick}
          >
            {animating
              ? '演示中…'
              : needsInteraction
                ? '先试着拖动地图'
                : (step.nextLabel ?? (isLast ? '开始种花' : '下一步'))}
          </button>
        </div>
      </div>
    </div>
  );
}
