import { useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  CheckCircle2,
  CircleAlert,
  Keyboard,
  RotateCcw,
  ScanSearch,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { flowers, stages, today } from './data';
import {
  DEFAULT_SCAN_HOTKEY,
  applyScanPage,
  createScanSession,
  getScanPreview,
  hotkeyFromKeyboard,
  normalizeHotkey,
  parseScanPage,
  parseWorkerEvent,
  scanWriteLabel,
  type ScanPage,
  type ScanSession,
  type ScanWorkerEvent,
} from './flowerScan';
import { record } from './store';
import type { Props } from './ui';
import './flowerScan.css';

export type ScanApplyOutcome = 'empty' | 'ready' | 'applied' | 'incomplete' | 'busy' | 'failed';
export type FlowerScanPanelController = { applyPending: () => ScanApplyOutcome };
type ScanPanelProps = Pick<Props, 's' | 'update' | 'notify'> & {
  onClose: () => void;
  protectedKeys?: ReadonlySet<string>;
  /** 供新手向导“下一步”在离开识图页签前自动采用已完成的识别结果。 */
  controllerRef?: MutableRefObject<FlowerScanPanelController | null>;
};
type Notice = { kind: 'info' | 'ok' | 'warn' | 'error'; text: string };

const HOTKEY_STORAGE_KEY = 'peitflower-manual-scan-hotkey-v1';
const SCAN_EVENT = 'peitflower://flower-scan';
const SCAN_TASK = 'flower_scan_start';

function desktopRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function loadHotkey(): string {
  try {
    const raw = window.localStorage.getItem(HOTKEY_STORAGE_KEY);
    return normalizeHotkey(raw) ?? DEFAULT_SCAN_HOTKEY;
  } catch {
    return DEFAULT_SCAN_HOTKEY;
  }
}

function saveHotkey(value: string): void {
  try {
    window.localStorage.setItem(HOTKEY_STORAGE_KEY, value);
  } catch {
    // 本地设置写入失败不影响本次使用；会话仍按内存中的快捷键启动。
  }
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}

function beep(ctx: AudioContext, frequency: number, start: number, duration: number, volume: number): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

type ToneKind = 'success' | 'error' | 'complete';

const TONES: Record<ToneKind, Array<[number, number, number, number]>> = {
  success: [[880, 0, 0.075, 0.055]],
  error: [[310, 0, 0.16, 0.06]],
  complete: [
    [660, 0, 0.09, 0.055],
    [880, 0.1, 0.09, 0.055],
    [1175, 0.2, 0.16, 0.06],
  ],
};

function stageName(stage: 'bud' | 'plant'): string {
  return stages[stage];
}

export function FlowerScanPanel({ s, update, notify, onClose, controllerRef, protectedKeys }: ScanPanelProps) {
  const desktop = desktopRuntime();
  const [hotkey, setHotkey] = useState<string>(loadHotkey);
  const [recording, setRecording] = useState(false);
  const [session, setSession] = useState<ScanSession | null>(null);
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [written, setWritten] = useState(false);
  const [listenerReady, setListenerReady] = useState(!desktop);
  const [notice, setNotice] = useState<Notice | null>(null);

  const sessionRef = useRef<ScanSession | null>(null);
  const activeRef = useRef(false);
  const busyRef = useRef(false);
  const writtenRef = useRef(false);
  const mountedRef = useRef(true);
  const writeLockRef = useRef(false);
  const audioRef = useRef<AudioContext | null>(null);
  const eventHandlerRef = useRef<(event: ScanWorkerEvent) => void>(() => {});
  const hotkeyRef = useRef(hotkey);
  hotkeyRef.current = hotkey;

  const setActiveBoth = (value: boolean) => {
    activeRef.current = value;
    if (mountedRef.current) setActive(value);
  };
  const setBusyBoth = (value: boolean) => {
    busyRef.current = value;
    if (mountedRef.current) setBusy(value);
  };
  const setSessionBoth = (value: ScanSession | null) => {
    sessionRef.current = value;
    if (mountedRef.current) setSession(value);
  };
  const setWrittenBoth = (value: boolean) => {
    writtenRef.current = value;
    if (mountedRef.current) setWritten(value);
  };

  const ensureAudio = (): AudioContext | null => {
    if (!desktop) return null;
    try {
      if (!audioRef.current) audioRef.current = new AudioContext();
      if (audioRef.current.state === 'suspended') void audioRef.current.resume();
      return audioRef.current;
    } catch {
      return null;
    }
  };

  const playTone = (kind: ToneKind) => {
    const ctx = audioRef.current;
    if (!ctx) return;
    try {
      if (ctx.state === 'suspended') void ctx.resume();
      const now = ctx.currentTime + 0.01;
      for (const [frequency, offset, duration, volume] of TONES[kind]) {
        beep(ctx, frequency, now + offset, duration, volume);
      }
    } catch {
      // 提示音失败不影响识别结果。
    }
  };

  const stopWorkerQuietly = () => {
    if (!desktop) return;
    void invoke('flower_scan_stop').catch(() => undefined);
  };

  const stopAfterComplete = async (message: string) => {
    if (!desktop) return;
    setBusyBoth(true);
    try {
      await invoke('flower_scan_stop');
      if (!mountedRef.current) return;
      setActiveBoth(false);
      setBusyBoth(false);
      setNotice({ kind: 'ok', text: `${message} 快捷键已自动停用。` });
      playTone('complete');
    } catch (error) {
      if (!mountedRef.current) return;
      setBusyBoth(false);
      setNotice({
        kind: 'error',
        text: `采集已完成，但自动停用快捷键失败：${errorText(error, '未知错误')}。请点击“停止采集”。`,
      });
    }
  };

  const stopScan = async () => {
    if (!desktop || busyRef.current) return;
    setBusyBoth(true);
    try {
      await invoke('flower_scan_stop');
      if (!mountedRef.current) return;
      setActiveBoth(false);
      setBusyBoth(false);
      const current = sessionRef.current;
      if (current && !current.complete && current.pages > 0) {
        setNotice({
          kind: 'warn',
          text: '已停止采集并注销快捷键。当前还没到最右页，本次结果不能写入库存；请重新开始采集。',
        });
      } else if (current?.complete) {
        setNotice({ kind: 'info', text: '已停止采集并注销快捷键，可以查看预览并写入库存。' });
      } else {
        setNotice({ kind: 'info', text: '已停止采集并注销快捷键。' });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setBusyBoth(false);
      setNotice({ kind: 'error', text: `停止采集失败：${errorText(error, '未知错误')}` });
    }
  };

  // Keep the ref-based event dispatcher fresh without re-subscribing every render.
  eventHandlerRef.current = (event: ScanWorkerEvent) => {
    if (!mountedRef.current) return;
    if (event.event === 'ready') {
      setNotice({ kind: 'info', text: '识别组件已就绪，正在注册快捷键…' });
      return;
    }
    if (event.event === 'armed') {
      setActiveBoth(true);
      setBusyBoth(false);
      const current = sessionRef.current;
      if (current && current.pages === 0 && current.hotkey !== event.hotkey) {
        setSessionBoth({ ...current, hotkey: event.hotkey });
      }
      setNotice({
        kind: 'info',
        text: `快捷键 ${event.hotkey} 已启用。请切回游戏（保持游戏在前台），打开 星球建设 → 植物 → 花（多页时停在最左页），按快捷键识别当前页。`,
      });
      return;
    }
    if (event.event === 'triggered') {
      setNotice({ kind: 'info', text: '已收到快捷键，正在抓取并识别当前页…' });
      return;
    }
    if (event.event === 'error') {
      const fatal = event.fatal;
      if (fatal) {
        setActiveBoth(false);
        setBusyBoth(false);
        const current = sessionRef.current;
        if (current && current.pages === 0) setSessionBoth(null);
        stopWorkerQuietly();
      }
      setNotice({ kind: 'error', text: event.message });
      playTone('error');
      return;
    }
    if (event.event !== 'page') return;

    const page: ScanPage | null = parseScanPage(event.page);
    if (!page) {
      setNotice({ kind: 'error', text: '识别结果格式异常，本页没有计入采集，请重新按快捷键。' });
      playTone('error');
      return;
    }
    const current = sessionRef.current;
    if (!current) return;
    const result = applyScanPage(current, page);
    if (result.status !== 'accepted') {
      setNotice({ kind: result.status === 'duplicate' ? 'warn' : 'error', text: result.message });
      playTone('error');
      return;
    }
    setSessionBoth(result.session);
    setNotice({ kind: result.session.complete ? 'ok' : 'info', text: result.message });
    if (result.session.complete) {
      void stopAfterComplete(controllerRef ? '采集完成，下一步将采用识图结果。' : result.message);
    } else {
      playTone('success');
    }
  };

  // Subscribe once while the panel is mounted.
  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    if (desktop) {
      setListenerReady(false);
      void listen<unknown>(SCAN_EVENT, (event) => {
        if (disposed) return;
        const parsed = parseWorkerEvent(event.payload);
        if (parsed) eventHandlerRef.current(parsed);
        else eventHandlerRef.current({ event: 'error', code: 'invalid_page', message: '识别消息无效，请重新采集', fatal: false });
      })
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
            setListenerReady(true);
          }
        })
        .catch((error: unknown) => {
          if (disposed) return;
          setListenerReady(false);
          setNotice({ kind: 'error', text: `无法订阅本地识别事件：${errorText(error, '未知错误')}` });
        });
    }
    return () => {
      disposed = true;
      mountedRef.current = false;
      unlisten?.();
      stopWorkerQuietly();
      if (audioRef.current) {
        void audioRef.current.close().catch(() => undefined);
        audioRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  const startScan = async () => {
    if (!desktop || busyRef.current || activeRef.current || !listenerReady) return;
    const normalized = normalizeHotkey(hotkeyRef.current) ?? DEFAULT_SCAN_HOTKEY;
    if (normalized !== hotkeyRef.current) {
      setHotkey(normalized);
      saveHotkey(normalized);
    }
    const previous = sessionRef.current;
    if (previous && previous.pages > 0 && !writtenRef.current) {
      const prompt = previous.complete
        ? '上一次识别结果还没有写入库存，重新开始会丢弃这些结果。继续吗？'
        : '上一次手动采集尚未完成，重新开始会丢弃已识别的内容。继续吗？';
      if (!window.confirm(prompt)) return;
    }
    ensureAudio();
    setWrittenBoth(false);
    setBusyBoth(true);
    setActiveBoth(false);
    setNotice({ kind: 'info', text: '正在启动本地识别组件并注册快捷键…' });
    setSessionBoth(createScanSession(normalized));
    try {
      await invoke(SCAN_TASK, { hotkey: normalized });
    } catch (error) {
      if (!mountedRef.current) return;
      setBusyBoth(false);
      setActiveBoth(false);
      setSessionBoth(null);
      setNotice({ kind: 'error', text: `无法启动识图采集：${errorText(error, '未知错误')}` });
      playTone('error');
    }
  };

  const discardScan = async () => {
    if (busyRef.current) return;
    const hadWorker = activeRef.current;
    if (hadWorker) {
      setBusyBoth(true);
      try {
        await invoke('flower_scan_stop');
      } catch {
        // 即使停止命令失败，也允许先清空界面；退出时会尝试清理子进程。
      }
      setActiveBoth(false);
      setBusyBoth(false);
    }
    setSessionBoth(null);
    setWrittenBoth(false);
    setNotice({ kind: 'info', text: '已放弃本次识别结果，库存没有变化。' });
  };

  const preview = useMemo(
    () => (session ? getScanPreview(s.garden.stock, session, protectedKeys) : null),
    [s.garden.stock, session, protectedKeys],
  );

  const observedColors = useMemo(() => {
    if (!preview) return 0;
    return new Set(preview.rows.map((row) => row.flower)).size;
  }, [preview]);

  const changedColors = useMemo(() => {
    if (!preview) return 0;
    return new Set(preview.changed.map((row) => row.flower)).size;
  }, [preview]);

  const writeInventory = (): boolean => {
    if (!desktop || !session || !session.complete || active || busy || writtenRef.current || writeLockRef.current) return false;
    if (!preview || preview.items.length === 0) return false;
    writeLockRef.current = true;
    try {
      if (controllerRef) {
        const stock = { ...s.garden.stock };
        for (const row of preview.changed) {
          const previous = stock[row.flower] ?? { seed: 0, seedling: 0, plant: 0, bud: 0 };
          stock[row.flower] = { ...previous, [row.stage]: row.after };
        }
        update({ ...s, garden: { ...s.garden, stock } });
        setWrittenBoth(true);
        setNotice({ kind: 'ok', text: '已加入开园草稿，完成开园后保存。' });
        return true;
      }
      const eventId = `scan:${today()}:${Date.now().toString(36)}`;
      const next = record(s, preview.items, eventId, scanWriteLabel(preview));
      update(next);
      setWrittenBoth(true);
      const message = `已将 ${changedColors} 色共 ${preview.items.length} 项变动写入库存。未读清或未出现的花色保持原值。`;
      setNotice({ kind: 'ok', text: message });
      notify(`识图盘点已写入：${changedColors} 色，${preview.items.length} 项变动`);
      return true;
    } catch (error) {
      setNotice({ kind: 'error', text: `写入库存失败：${errorText(error, '未知错误')}` });
      return false;
    } finally {
      writeLockRef.current = false;
    }
  };

  useEffect(() => {
    if (!controllerRef) return;
    controllerRef.current = {
      applyPending: (): ScanApplyOutcome => {
        if (!desktop) return 'failed';
        const current = sessionRef.current;
        if (!current) return 'empty';
        if (activeRef.current || busyRef.current) {
          return busyRef.current ? 'busy' : 'incomplete';
        }
        if (current.pages === 0) return 'empty';
        if (!current.complete) return 'incomplete';
        if (writtenRef.current) return 'ready';
        const latestPreview = getScanPreview(s.garden.stock, current, protectedKeys);
        if (latestPreview.items.length === 0) return 'ready';
        return writeInventory() ? 'applied' : 'failed';
      },
    };
    return () => {
      controllerRef.current = null;
    };
  });

  const handleHotkeyKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!recording || active || busy) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      setRecording(false);
      event.currentTarget.blur();
      return;
    }
    if (event.key === 'Control' || event.key === 'Alt' || event.key === 'Shift' || event.key === 'Meta') return;
    const next = hotkeyFromKeyboard(event);
    if (!next) {
      setNotice({
        kind: 'warn',
        text: '快捷键至少需要 Ctrl、Alt、Shift 或 Win 中的一个修饰键；主键支持 A–Z、0–9、F1–F12。',
      });
      return;
    }
    setHotkey(next);
    saveHotkey(next);
    setRecording(false);
    event.currentTarget.blur();
    setNotice({ kind: 'info', text: `识别快捷键已设为 ${next}，点击“开始采集”后生效。` });
  };

  const resetHotkey = () => {
    if (active || busy) return;
    setHotkey(DEFAULT_SCAN_HOTKEY);
    saveHotkey(DEFAULT_SCAN_HOTKEY);
    setRecording(false);
    setNotice({ kind: 'info', text: `已恢复默认快捷键 ${DEFAULT_SCAN_HOTKEY}。` });
  };

  const handleClose = () => {
    if (controllerRef) return onClose();
    if (activeRef.current || busyRef.current) {
      if (!window.confirm('正在采集或正在停止识别组件，关闭会停止快捷键并丢弃尚未写入的结果。确定关闭吗？')) return;
      stopWorkerQuietly();
    } else if (session && !writtenRef.current) {
      if (!window.confirm('本次识别结果还没有写入库存，确定关闭并放弃吗？')) return;
    }
    onClose();
  };

  const progress = session?.lastProgress ?? null;
  const lockedHotkey = active || busy;
  const hasPartial = Boolean(session && session.pages > 0 && !session.complete);
  const canStart = desktop && listenerReady && !active && !busy;
  const canWrite = Boolean(
    desktop && session?.complete && !active && !busy && preview && preview.items.length > 0 && !written,
  );
  const allObservedInSync = Boolean(session?.complete && preview && preview.rows.length > 0 && preview.items.length === 0);

  return (
    <section className="pfscan" aria-label="识图读取库存">
      <header className="pfscan-head">
        <div className="pfscan-heading">
          <span className="pfscan-icon" aria-hidden="true"><ScanSearch size={20} /></span>
          <div>
            <h2>识图读取库存</h2>
            <p>模式一 · 手动翻页 · 快捷键识别当前页</p>
          </div>
        </div>
        <div className="pfscan-head-right">
          <span className={`pfscan-state ${active ? 'is-active' : session?.complete ? 'is-done' : session ? 'is-paused' : ''}`}>
            <i aria-hidden="true" />
            {active ? '采集中' : busy ? '处理中' : session?.complete ? '采集完成' : hasPartial ? '未完成' : '未开始'}
          </span>
          <button type="button" className="pf-cocoa-close" aria-label="关闭识图面板" onClick={handleClose}>
            <X size={16} />
          </button>
        </div>
      </header>

      {!desktop && (
        <div className="pfscan-unavailable" role="status">
          <CircleAlert size={16} />
          <span>识图读取仅在 Windows 桌面客户端（Peitflower.exe）中可用；网页版不能抓取游戏窗口或注册全局快捷键。</span>
        </div>
      )}

      <div className="pfscan-layout">
        <div className="pfscan-main">
          <div className="pfscan-hotkey">
            <div className="pfscan-hotkey-title">
              <Keyboard size={15} />
              <span>识别当前页的全局快捷键</span>
            </div>
            <div className="pfscan-hotkey-controls">
              <input
                readOnly
                className={`pfscan-hotkey-input${recording ? ' is-recording' : ''}`}
                aria-label="识别当前页快捷键"
                value={recording ? '请按组合键…' : hotkey}
                disabled={!desktop || lockedHotkey}
                onFocus={() => setRecording(true)}
                onBlur={() => setRecording(false)}
                onKeyDown={handleHotkeyKeyDown}
              />
              <button
                type="button"
                className="pfscan-mini-btn"
                disabled={!desktop || lockedHotkey}
                onClick={resetHotkey}
                title={`恢复默认快捷键 ${DEFAULT_SCAN_HOTKEY}`}
              >
                <RotateCcw size={13} /> 默认
              </button>
            </div>
            <p className="pfscan-hotkey-hint">
              点击输入框后按下组合键即可修改，需包含 Ctrl / Alt / Shift / Win 之一（默认 {DEFAULT_SCAN_HOTKEY}）。采集期间快捷键仅在游戏窗口位于前台时生效。
            </p>
          </div>

          <ol className="pfscan-steps">
            <li><b>准备游戏：</b>使用简体中文界面、16:9 或 16:10 窗口/无边框窗口（不要最小化、不要独占全屏，识别失败时先关闭 HDR）。在游戏中依次打开：<b>星球建设 → 植物 → 花</b>。</li>
            <li><b>开始采集：</b>先在「花」页面停在最左页（没有滚动条说明只有一页）。点击下方「开始采集」，然后切回游戏；客户端不会自动翻页。</li>
            <li><b>逐页识别：</b>每看完一页按一次快捷键；客户端会在后台记录结果，并发出提示音。<b>每页只向右翻一页</b>，重复按同一页不会重复计数。</li>
            <li><b>完成：</b>单页或少花没有滚动条时，识别一次就完成；多页时识别到最右页后快捷键自动停用。{controllerRef ? '切换录入方式或进入下一步时自动加入草稿，保留手动录入。' : '核对差异后点「写入库存」。'}本模式不会自动翻页、移动鼠标或点击游戏。</li>
          </ol>

          <div className="pfscan-actions">
            {active ? (
              <button type="button" className="pfscan-btn is-stop" onClick={() => void stopScan()} disabled={busy}>
                <Square size={13} /> 停止采集
              </button>
            ) : (
              <button
                type="button"
                className="pfscan-btn is-primary"
                onClick={() => void startScan()}
                disabled={!canStart}
              >
                <ScanSearch size={14} />
                {busy ? '正在启动…' : session ? '重新开始采集' : '开始采集'}
              </button>
            )}
            {(session || active) && (
              <button
                type="button"
                className="pfscan-btn"
                onClick={() => void discardScan()}
                disabled={busy}
              >
                <Trash2 size={13} /> 放弃本次
              </button>
            )}
            {session?.complete && (
              <button
                type="button"
                className="pfscan-btn is-primary"
                onClick={writeInventory}
                disabled={!canWrite}
                title={!written && preview?.items.length === 0 ? '识别结果与当前库存一致，无需写入' : undefined}
              >
                <CheckCircle2 size={14} />
                {controllerRef ? (written ? '已加入草稿' : '加入草稿') : (written ? '已写入库存' : '写入库存')}
              </button>
            )}
          </div>
          {session?.complete && allObservedInSync && !written && (
            <p className="pfscan-muted">识别结果与当前库存一致，没有需要写入的差异。</p>
          )}
          {!desktop && (
            <p className="pfscan-muted">请在桌面客户端内使用；启动方式见同目录 README。</p>
          )}

          {notice && (
            <div className={`pfscan-notice is-${notice.kind}`} role="status" aria-live="polite">
              {notice.kind === 'error' || notice.kind === 'warn' ? <CircleAlert size={16} /> : <CheckCircle2 size={16} />}
              <span>{notice.text}</span>
            </div>
          )}

          <div className="pfscan-stats">
            <div><strong>{session?.pages ?? 0}</strong><span>已读页数</span></div>
            <div><strong>{observedColors}</strong><span>读到的花色</span></div>
            <div><strong>{session?.unreadableCards ?? 0}</strong><span>未读清卡次</span></div>
            <div><strong>{changedColors}</strong><span>待更新花色</span></div>
          </div>
          {progress && (
            <div className="pfscan-progress" aria-hidden="true">
              <div className="pfscan-progress-head">
                <span>{progress.singlePage ? '单页库存 · 没有滚动条' : '当前进度条位置'}</span>
                <span>{progress.singlePage ? '本页即全部' : `${progress.left}–${progress.right} / 1280`}</span>
              </div>
              <div className="pfscan-progress-track">
                <i style={progress.singlePage
                  ? { left: '0%', width: '100%' }
                  : { left: `${Math.max(0, Math.min(100, (progress.left / 1280) * 100))}%`, width: `${Math.max(2, Math.min(100, ((progress.right - progress.left) / 1280) * 100))}%` }} />
              </div>
              <div className="pfscan-progress-ends"><span>最左</span><span>最右</span></div>
            </div>
          )}
        </div>

        <aside className="pfscan-side">
          <div className="pfscan-side-head">
            <h3>库存差异预览</h3>
            {session && <span>{session.pages} 页 · {session.observations ? Object.keys(session.observations).length : 0} 项读数</span>}
          </div>
          {!session || session.pages === 0 ? (
            <div className="pfscan-empty">
              <ScanSearch size={22} />
              <p>还没有识别结果。</p>
              <span>开始采集后，每按一次快捷键，这里会更新读数与待写入差异。</span>
            </div>
          ) : (
            <>
              <div className="pfscan-preview-list">
                {preview?.rows.map((row) => (
                  <div key={row.key} className={`pfscan-row${row.delta !== 0 ? ' is-changed' : ''}`}>
                    <span>{row.flower}<em>{stageName(row.stage)}</em></span>
                    <span className="pfscan-num">
                      <b>{row.before}</b>
                      <span>→</span>
                      <strong>{row.after}</strong>
                      {row.delta !== 0 && <i className={row.delta > 0 ? 'is-up' : 'is-down'}>{row.delta > 0 ? '+' : ''}{row.delta}</i>}
                    </span>
                  </div>
                ))}
                {preview?.rows.length === 0 && (
                  <div className="pfscan-empty-small">暂无可采用的读数，请核对未读清或已手动录入的花色。</div>
                )}
              </div>
              {(preview?.unresolved.length ?? 0) > 0 && (
                <div className="pfscan-warning">
                  <CircleAlert size={14} />
                  <span>以下花色有未读清卡次，本次不会改写其库存：{preview?.unresolved.map((row) => row.label).join('、')}</span>
                </div>
              )}
              {(preview?.unsupported.length ?? 0) > 0 && (
                <div className="pfscan-warning is-soft">
                  <span>已忽略 PF 图鉴尚未收录的花色（{preview?.unsupported.join('、')}，共 {session.unsupportedCards} 张卡）。</span>
                </div>
              )}
              {hasPartial && (
                <div className="pfscan-warning is-soft">
                  <span>尚未识别到最右页，本次结果不能写入库存。请回游戏继续逐页识别，或放弃本次。</span>
                </div>
              )}
              {session.complete && !written && preview && preview.items.length > 0 && (
                <p className="pfscan-write-hint">
                  {controllerRef ? '确认开园后才会保存。' : '写入将更新花苞和花株并记录一条盘点日志。'}种子、花苗、未读清及未出现的花色保持原值。
                </p>
              )}
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
