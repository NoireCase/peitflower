import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { AlertTriangle, ArrowRight, Check, Copy, Info, Share2, Upload, X } from 'lucide-react';
import { allocationPrompt, applyAllocation, previewAllocation } from './allocation';
import { stages as STAGE_LABEL } from './data';
import type { Field, Item, Save, Stage } from './model';
import { applyShare, exportShare, previewShare, sharePrompt } from './share';
import { Bloom } from './ui';
import './share-panel.css';

const SAMPLE_CODE = {
  stock: 'PF1\n红向日葵 花株 12\nEND',
  wizard: 'PF1\n田 东区 1 1 19 4\n红向日葵 花株 12\nEND',
};

type SharePanelProps = {
  s: Save;
  update: (s: Save) => void;
  notify: (message: string) => void;
  draftFields?: Field[] | null;
  onImported?: (next: Save) => void;
  inline?: boolean;
  onCancel?: () => void;
  cancelLabel?: string;
};

type AllocationPreview = ReturnType<typeof previewAllocation>;
type CodeKind = 'pf1' | 'pf2';
type UnifiedPreview = {
  kind: CodeKind;
  items: Item[];
  fields: Field[];
  fromCode: boolean;
  errors: string[];
  total: number;
  changes: number;
  zones: AllocationPreview['zones'];
  planned: number;
  warnings: string[];
};

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}

function quantityOf(s: Save, id: string, stage: Stage): number {
  const row = s.garden.stock[id];
  const value = row ? row[stage] : 0;
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function detectKind(text: string): CodeKind {
  const lines = text.trim().split(/\r?\n/);
  let index = 0;
  while (index < lines.length && !lines[index]?.trim()) index += 1;
  const first = lines[index]?.trim() ?? '';
  if (!first.startsWith('```')) return first === 'PF2' ? 'pf2' : 'pf1';
  index += 1;
  while (index < lines.length && !lines[index]?.trim()) index += 1;
  return (lines[index]?.trim() ?? '') === 'PF2' ? 'pf2' : 'pf1';
}

function failedPreview(kind: CodeKind, error: string): UnifiedPreview {
  return {
    kind,
    items: [],
    fields: [],
    fromCode: false,
    errors: [error],
    total: 0,
    changes: 0,
    zones: [],
    planned: 0,
    warnings: [],
  };
}

export function SharePanel({
  s,
  update,
  notify,
  draftFields,
  onImported,
  inline = false,
  onCancel,
  cancelLabel,
}: SharePanelProps) {
  const allowFields = draftFields !== undefined;
  const sample = allowFields ? SAMPLE_CODE.wizard : SAMPLE_CODE.stock;
  const inputId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const codeRef = useRef<HTMLTextAreaElement>(null);
  const manualRef = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [manualText, setManualText] = useState('');
  const [feedback, setFeedback] = useState('');
  const [actionError, setActionError] = useState('');

  const exportInfo = useMemo((): { code: string; error: string } => {
    if (allowFields) return { code: '', error: '' };
    try {
      const raw = exportShare(s);
      return { code: typeof raw === 'string' ? raw.trim() : '', error: '' };
    } catch (error) {
      return { code: '', error: messageOf(error, '库存分享码生成失败，仍可直接导入') };
    }
  }, [allowFields, s]);

  const preview = useMemo<UnifiedPreview | null>(() => {
    if (!text.trim()) return null;
    const kind = detectKind(text);
    if (kind === 'pf2') {
      try {
        const result = previewAllocation(s, text);
        return {
          kind,
          items: result.items,
          fields: result.fields,
          fromCode: result.fields.length > 0,
          errors: [],
          total: result.total,
          changes: result.changes,
          zones: result.zones,
          planned: result.planned,
          warnings: result.warnings ?? [],
        };
      } catch (error) {
        return failedPreview(kind, messageOf(error, 'PF2 分享码校验失败'));
      }
    }
    try {
      const result = previewShare(s, text, draftFields);
      return {
        kind,
        items: result.items,
        fields: result.fields,
        fromCode: result.fromCode,
        errors: result.errors,
        total: result.total,
        changes: result.changes,
        zones: [],
        planned: 0,
        warnings: [],
      };
    } catch (error) {
      return failedPreview(kind, messageOf(error, '分享码校验失败'));
    }
  }, [draftFields, s, text]);

  const canApply =
    preview !== null &&
    preview.errors.length === 0 &&
    (preview.kind === 'pf2' || preview.changes > 0 || preview.fromCode);
  const unchanged = preview !== null && preview.errors.length === 0 && !canApply;

  useEffect(() => {
    if (inline) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      codeRef.current?.focus();
    } else if (dialog.open) {
      dialog.close();
    }
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [inline, open]);

  useEffect(() => {
    if (!manualText) return;
    const field = manualRef.current;
    if (!field) return;
    field.focus();
    field.select();
  }, [manualText]);

  const openDialog = () => {
    setActionError('');
    setFeedback('');
    setManualText('');
    setOpen(true);
  };

  const closeDialog = () => {
    setOpen(false);
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    triggerRef.current?.focus();
  };

  const handleDialogClose = () => {
    setOpen(false);
    setManualText('');
    setActionError('');
    setFeedback('');
  };

  const copyValue = async (value: string, successMessage: string, label: string) => {
    setFeedback('');
    setActionError('');
    if (!value.trim()) {
      setActionError(`${label}失败：没有可复制的内容`);
      return;
    }
    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        throw new Error('当前环境不支持自动写入剪贴板');
      }
      await clipboard.writeText(value);
      setManualText('');
      setFeedback(successMessage);
    } catch (error) {
      setManualText(value);
      setActionError(`${label}失败：${messageOf(error, '剪贴板权限不可用')}。请手动复制下方文本。`);
    }
  };

  const handleCopyPrompt = () => {
    try {
      const prompt = sharePrompt(true);
      void copyValue(prompt, '已复制 GPT 提示词（PF1），可粘贴到 GPT 网页版生成库存/空田分享码。', '复制 GPT 提示词');
    } catch (error) {
      setActionError(messageOf(error, '生成 GPT 提示词失败'));
    }
  };

  const handleCopyAllocationPrompt = () => {
    try {
      const prompt = allocationPrompt();
      void copyValue(prompt, '已复制 PF2 提示词，可粘贴到 GPT 网页版生成花田与库存分享码。', '复制 PF2 提示词');
    } catch (error) {
      setActionError(messageOf(error, '生成 PF2 提示词失败'));
    }
  };

  const handleCopyExport = () => {
    if (!exportInfo.code) return;
    void copyValue(exportInfo.code, '已复制库存分享码。', '复制库存分享码');
  };

  const handleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setActionError('');
    setFeedback('');
    if (!/\.txt$/i.test(file.name) && file.type !== 'text/plain') {
      setActionError('仅支持读取 TXT 分享码文件。');
      return;
    }
    if (file.size >= 256 * 1024) {
      setActionError('分享码文件需小于 256KB。');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      if (!content.trim()) {
        setActionError('读取失败：文件内容为空。');
        return;
      }
      setText(content);
      setManualText('');
      setActionError('');
      setFeedback(`已读取 ${file.name}，仅更新文本框并预览，确认前不会修改数据。`);
    };
    reader.onerror = () => {
      setActionError('读取分享码文件失败，请确认文件可读后重试。');
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleApply = () => {
    if (!preview || preview.errors.length > 0 || !canApply) {
      if (unchanged) {
        setActionError('与当前库存一致且码内无田，无需重复导入。');
      }
      return;
    }
    setActionError('');
    setFeedback('');
    try {
      const next = preview.kind === 'pf2' ? applyAllocation(s, text) : applyShare(s, text, draftFields);
      update(next);
      notify(
        preview.kind === 'pf2'
          ? `PF2 已导入：库存变更 ${preview.changes} 行，分区仅作参考，请到花田重新规划花田`
          : `分享码已导入：库存变更 ${preview.changes} 行${preview.fromCode ? `，使用码内 ${preview.fields.length} 块花田` : '，花田未变'}`,
      );
      setText('');
      setManualText('');
      setOpen(false);
      const dialog = dialogRef.current;
      if (dialog?.open) dialog.close();
      onImported?.(next);
    } catch (error) {
      setActionError(
        messageOf(
          error,
          preview?.kind === 'pf2' ? '导入 PF2 分享码失败，请检查后重试' : '导入分享码失败，请检查分享码后重试',
        ),
      );
    }
  };

  const panelContent = (
    <div className={inline ? 'pf-share-panel is-inline' : 'pf-share-panel'}>
      <header className="pf-share-head">
        <div className="pf-share-heading">
          <span className="pf-share-mark" aria-hidden="true">
            <Share2 size={17} />
          </span>
          <div>
            <h2>{allowFields ? '导入开局分享码' : '导入分享码'}</h2>
            <p>复制提示词给 AI 生成分享码，再粘贴或选文件导入。</p>
          </div>
        </div>
        {!inline ? (
          <button
            type="button"
            className="pf-share-icon-btn"
            onClick={closeDialog}
            aria-label="关闭分享码导入"
            title="关闭"
          >
            <X size={17} aria-hidden="true" />
          </button>
        ) : null}
      </header>

          <div className="pf-share-body">
            <section className="pf-share-tools" aria-label="分享码工具">
              <div className="pf-share-tools-row">
                <div className="pf-share-tools-copy">
                  <strong>第一步：获取分享码</strong>
                  <span>PF1 仅导入背包；PF2 可同时带空农田。</span>
                </div>
                <div className="pf-share-actions">
                  <button type="button" className="pf-share-btn" onClick={handleCopyPrompt}>
                    <Copy size={14} aria-hidden="true" />
                    复制 PF1 提示词
                  </button>
                  <button type="button" className="pf-share-btn" onClick={handleCopyAllocationPrompt}>
                    <Copy size={14} aria-hidden="true" />
                    复制 PF2 提示词
                  </button>
                  {!allowFields && exportInfo.code ? (
                    <button type="button" className="pf-share-btn" onClick={handleCopyExport}>
                      <Copy size={14} aria-hidden="true" />
                      导出当前库存
                    </button>
                  ) : null}
                  <label className="pf-share-btn pf-share-file-btn" title="读取本地 TXT 文件">
                    <Upload size={14} aria-hidden="true" />
                    读取 TXT
                    <input
                      className="pf-share-file-input"
                      type="file"
                      accept=".txt,text/plain"
                      onChange={handleFile}
                    />
                  </label>
                </div>
              </div>
              {!allowFields && exportInfo.error ? (
                <span className="pf-share-export-error">{exportInfo.error}</span>
              ) : null}
            </section>

            {actionError ? (
              <p className="pf-share-note is-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{actionError}</span>
              </p>
            ) : null}
            {feedback ? (
              <p className="pf-share-note is-ok" role="status">
                <Check size={14} aria-hidden="true" />
                <span>{feedback}</span>
              </p>
            ) : null}

            {manualText ? (
              <section className="pf-share-manual" aria-label="手动复制">
                <label className="pf-share-label" htmlFor={`${inputId}-manual`}>
                  手动复制内容
                </label>
                <textarea
                  ref={manualRef}
                  id={`${inputId}-manual`}
                  className="pf-share-manual-text"
                  aria-label="手动复制内容"
                  readOnly
                  rows={4}
                  value={manualText}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <span>剪贴板权限不可用，已全选上方内容；请按 ⌘/Ctrl + C 手动复制。</span>
              </section>
            ) : null}

            <section className="pf-share-paste">
              <div className="pf-share-label-row">
                <label className="pf-share-label" htmlFor={`${inputId}-code`}>
                  第二步：粘贴分享码
                </label>
                <span className="pf-share-sublabel">自动识别 PF1 / PF2</span>
              </div>
              <textarea
                ref={codeRef}
                id={`${inputId}-code`}
                className="pf-share-code"
                aria-label="分享码"
                value={text}
                rows={6}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                placeholder={`支持 PF1 / PF2，粘贴后自动识别。\n例如：\n${sample}`}
                onChange={(event) => {
                  setText(event.target.value);
                  setActionError('');
                  setFeedback('');
                }}
              />
            </section>

            {!text.trim() ? null : preview && preview.errors.length > 0 ? (
              <div className="pf-share-errors" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <div>
                  <strong>分享码有 {preview.errors.length} 处错误，请按行号修正</strong>
                  <ul>
                    {preview.errors.map((message, index) => (
                      <li key={`${index}-${message}`}>{message}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : preview ? (
              <section className="pf-share-preview" aria-label="导入预览">
                <div className="pf-share-preview-head">
                  <span className="pf-share-preview-title">
                    <Check size={14} aria-hidden="true" />
                    {preview.kind === 'pf2' ? 'PF2 花田与库存预览' : 'PF1 导入预览'}
                  </span>
                  <span className="pf-share-stat">
                    库存 <strong>{preview.items.length}</strong> 行
                  </span>
                  <span className="pf-share-stat">
                    合计 <strong>{preview.total}</strong>
                  </span>
                  <span className="pf-share-stat">
                    变化 <strong>{preview.changes}</strong> 行
                  </span>
                </div>

                {preview.kind === 'pf2' ? (
                  <>
                    <div className="pf-share-plan-note">
                      <Info size={14} aria-hidden="true" />
                      <span>
                        PF2 分区仅作库存汇总参考：导入后全部数量进入背包库存，并按声明创建空花田；请到「花田」重新规划花田，导入本身不会铺花或生成方案。
                      </span>
                    </div>
                    {preview.warnings.length > 0 ? (
                      <p className="pf-share-note is-ok" role="status">
                        <Info size={14} aria-hidden="true" />
                        <span>{preview.warnings.join('；')}</span>
                      </p>
                    ) : null}
                    <div className="pf-share-zones">
                      <div className="pf-share-fields-head">
                        <strong>分区库存汇总（仅作参考）</strong>
                        <span>
                          {preview.zones.length} 区 · {preview.fields.length} 条田 · 库存合计 {preview.total} · 变化{' '}
                          {preview.changes} 行
                        </span>
                      </div>
                      {preview.zones.length > 0 ? (
                        <ul className="pf-share-zone-list">
                          {preview.zones.map((zone, index) => (
                            <li key={`${zone.name}-${index}`} className="pf-share-zone-item">
                              <div className="pf-share-zone-head">
                                <strong>{zone.name}</strong>
                                <span className="pf-share-zone-qty">
                                  库存 <strong>{zone.qty}</strong>
                                </span>
                              </div>
                              <div className="pf-share-zone-meta">
                                <span>
                                  单条 {zone.w}×{zone.h} × {zone.count} 条
                                </span>
                                <span>面积 {zone.w * zone.h * zone.count} 格</span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="pf-share-preview-empty">没有分区。</p>
                      )}
                    </div>
                  </>
                ) : null}

                {preview.kind === 'pf1' && (allowFields || preview.fromCode) ? (
                  <div className="pf-share-fields">
                    <div className="pf-share-fields-head">
                      <strong>
                        {preview.fromCode ? '码内花田（替换空田）' : '当前有效草稿花田（码内未带田）'}
                      </strong>
                      <span>
                        {preview.fromCode
                          ? `共 ${preview.fields.length} 块，仅替换尚未种花、无地形、无锁且无手工 policy 的空田，完全匹配时保留原用途`
                          : `共 ${preview.fields.length} 块，沿用当前草稿`}
                      </span>
                    </div>
                    {preview.fields.length > 0 ? (
                      <ul className="pf-share-field-list">
                        {preview.fields.map((field, index) => (
                          <li key={`${field.id}-${index}`} className="pf-share-field-item">
                            <strong>{field.name}</strong>
                            <span>
                              坐标 ({field.x}, {field.y}) · 尺寸 {field.w}×{field.h}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="pf-share-preview-empty">未指定花田。</p>
                    )}
                  </div>
                ) : null}

                {preview.items.length > 0 ? (
                  <ul className="pf-share-items">
                    {preview.items.map((item, index) => {
                      const before = quantityOf(s, item.id, item.stage);
                      const same = before === item.qty;
                      return (
                        <li
                          key={`${item.id}-${item.stage}-${index}`}
                          className={`pf-share-item${same ? ' is-same' : ''}`}
                        >
                          <span className="pf-share-item-name">
                            <Bloom id={item.id} size={18} />
                            <strong>{item.id}</strong>
                            <em>{STAGE_LABEL[item.stage]}</em>
                          </span>
                          <span
                            className="pf-share-item-flow"
                            aria-label={`原数量 ${before}，新数量 ${item.qty}`}
                          >
                            <span>{before}</span>
                            <ArrowRight size={12} aria-hidden="true" />
                            <strong className={same ? 'is-same' : 'is-changed'}>{item.qty}</strong>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="pf-share-preview-empty">分享码内没有库存行。</p>
                )}
              </section>
            ) : null}

          </div>

          <footer className="pf-share-foot">
            <p className={`pf-share-foot-hint${unchanged ? ' is-error' : ''}`}>
              {actionError
                ? '请先处理上方提示'
                : preview && preview.errors.length > 0
                  ? '修正错误后即可导入'
                  : unchanged
                    ? '当前库存与分享码一致'
                    : '确认后才会更新数据'}
            </p>
            <div className="pf-share-foot-actions">
              {inline ? (
                onCancel ? (
                  <button type="button" className="pf-share-btn" onClick={onCancel}>
                    {cancelLabel ?? '取消'}
                  </button>
                ) : null
              ) : (
                <button type="button" className="pf-share-btn" onClick={closeDialog}>
                  取消
                </button>
              )}
              <button
                type="button"
                className="pf-share-btn is-primary"
                disabled={!canApply}
                onClick={handleApply}
              >
                <Check size={15} aria-hidden="true" />
                确认导入
              </button>
            </div>
          </footer>
        </div>
  );

  if (inline) return panelContent;

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className="pf-share-trigger"
        onClick={openDialog}
        aria-haspopup="dialog"
        title="导入 PF1 / PF2 分享码"
      >
        <Share2 size={14} aria-hidden="true" />
        <span>分享码导入</span>
      </button>

      <dialog
        ref={dialogRef}
        className="pf-share-dialog"
        aria-label={allowFields ? '开局分享码导入' : '库存分享码导入'}
        onCancel={handleDialogClose}
        onClose={handleDialogClose}
        onClick={(event) => {
          if (event.target === event.currentTarget) closeDialog();
        }}
      >
        {panelContent}
      </dialog>
    </>
  );
}

export default SharePanel;
