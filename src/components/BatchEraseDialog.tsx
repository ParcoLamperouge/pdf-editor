import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Layers, Scan, Sparkles, X } from 'lucide-react';
import type {
  BatchAnchor,
  BatchEraseOptions,
  BatchEraseStrategy,
  PageMeta,
  PageRangePreset,
  PdfElement,
  SizeMismatchPolicy,
} from '../types/editor';
import {
  isSamePageSize,
  matchElementsInRegion,
  resolvePresetPages,
} from '../utils/batchErase';

export interface BatchProgress {
  current: number;
  total: number;
  label: string;
}

interface BatchEraseDialogProps {
  open: boolean;
  anchor: BatchAnchor | null;
  pages: PageMeta[];
  sourcePageElements: PdfElement[];
  running: boolean;
  progress: BatchProgress | null;
  error: string | null;
  onClearError: () => void;
  onClose: () => void;
  onConfirm: (options: BatchEraseOptions) => void;
}

function formatPageNumbers(nums: number[], limit = 6): string {
  if (nums.length <= limit) return nums.join('、');
  return `${nums.slice(0, limit).join('、')} 等 ${nums.length} 页`;
}

export const BatchEraseDialog: React.FC<BatchEraseDialogProps> = ({
  open,
  anchor,
  pages,
  sourcePageElements,
  running,
  progress,
  error,
  onClearError,
  onClose,
  onConfirm,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);

  const [strategy, setStrategy] = useState<BatchEraseStrategy>('match-element');
  const [preset, setPreset] = useState<PageRangePreset>('all');
  const [customRange, setCustomRange] = useState('');
  const [sizeMismatchPolicy, setSizeMismatchPolicy] = useState<SizeMismatchPolicy>('skip');

  const totalPages = pages.length;
  const sourcePage = anchor?.sourcePage ?? 1;

  // Reset form options cleanly whenever dialog opens for a new anchor
  useEffect(() => {
    if (!open || !anchor) return;
    setStrategy(anchor.kind === 'element' ? 'match-element' : 'erase-region');
    setPreset('all');
    setCustomRange(`1-${totalPages}`);
    setSizeMismatchPolicy('skip');
  }, [open, anchor, totalPages]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const pageMetaMap = useMemo(() => {
    const map: Record<number, PageMeta> = {};
    for (const m of pages) {
      map[m.pageNumber] = m;
    }
    return map;
  }, [pages]);

  const sourceMeta = pageMetaMap[sourcePage] ?? pages[0];

  const rangeResult = useMemo(
    () => resolvePresetPages(preset, totalPages, sourcePage, customRange),
    [preset, totalPages, sourcePage, customRange]
  );

  const candidateOtherPages = useMemo(
    () => rangeResult.pages.filter((p) => p !== sourcePage),
    [rangeResult.pages, sourcePage]
  );

  const mismatchedPages = useMemo(() => {
    if (!sourceMeta) return [];
    return candidateOtherPages.filter((p) => {
      const targetMeta = pageMetaMap[p];
      return targetMeta ? !isSamePageSize(sourceMeta, targetMeta) : false;
    });
  }, [candidateOtherPages, pageMetaMap, sourceMeta]);

  const effectiveTargetPages = useMemo(() => {
    if (sizeMismatchPolicy === 'force' || mismatchedPages.length === 0) {
      return candidateOtherPages;
    }
    const mismatchSet = new Set(mismatchedPages);
    return candidateOtherPages.filter((p) => !mismatchSet.has(p));
  }, [candidateOtherPages, mismatchedPages, sizeMismatchPolicy]);

  const sourceRegionMatchedCount = useMemo(() => {
    if (!anchor || anchor.kind !== 'region') return 0;
    return matchElementsInRegion(anchor.bbox, sourcePageElements).length;
  }, [anchor, sourcePageElements]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!anchor || running || rangeResult.error || effectiveTargetPages.length === 0) return;
    onConfirm({
      strategy,
      targetPages: effectiveTargetPages,
      includeSourcePageInMatch: rangeResult.pages.includes(sourcePage),
      sizeMismatchPolicy,
    });
  };

  const progressRatio =
    progress && progress.total > 0 ? Math.min(1, progress.current / progress.total) : 0;

  const isOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  const presetItems: { id: PageRangePreset; label: string; disabled?: boolean }[] = [
    { id: 'all', label: `全部页面 (1-${totalPages})` },
    { id: 'except-first', label: `除首页外 (2-${totalPages})`, disabled: totalPages < 2 },
    { id: 'from-current', label: `当前页至末尾 (${sourcePage}-${totalPages})` },
    { id: 'odd', label: '奇数页' },
    { id: 'even', label: '偶数页', disabled: totalPages < 2 },
    { id: 'custom', label: '自定义页码' },
  ];

  const anchorSummary = useMemo(() => {
    if (!anchor) return '';
    if (anchor.kind === 'element') {
      if (anchor.elements.length === 1) {
        const el = anchor.elements[0];
        const kindText = el.kind === 'image' ? '图片元素' : '文字元素';
        return `第 ${anchor.sourcePage} 页 · ${kindText}「${el.label}」`;
      }
      const firstLabel = anchor.elements[0]?.label ?? '';
      return `第 ${anchor.sourcePage} 页 · 已选 ${anchor.elements.length} 个元素（「${firstLabel}」等）`;
    }
    const w = Math.round(anchor.bbox.width);
    const h = Math.round(anchor.bbox.height);
    return `第 ${anchor.sourcePage} 页 · 框选区域（${w} × ${h} pt）`;
  }, [anchor]);

  const elementKindSummary = useMemo(() => {
    if (!anchor || anchor.kind !== 'element') return '文字/图片';
    const hasText = anchor.elements.some((el) => el.kind === 'text');
    const hasImg = anchor.elements.some((el) => el.kind === 'image');
    if (hasText && hasImg) return '文字与图片';
    return hasImg ? '图片' : '文字';
  }, [anchor]);

  return (
    <dialog
      ref={dialogRef}
      className="export-dialog batch-dialog"
      onCancel={(e) => {
        if (running) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={() => {
        if (open && !running) onClose();
      }}
      onPointerDown={(e) => {
        pressedOutsideRef.current = !running && isOutsideDialog(e);
      }}
      onPointerUp={(e) => {
        if (!running && pressedOutsideRef.current && isOutsideDialog(e)) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
      aria-labelledby="batch-dialog-title"
    >
      <form onSubmit={handleSubmit}>
        <div className="dialog-header">
          <h1 id="batch-dialog-title" className="dialog-title">
            批量清除多页同位置元素
          </h1>
          <button
            type="button"
            className="btn btn--ghost btn--icon"
            onClick={onClose}
            disabled={running}
            aria-label="关闭批量清除窗口"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="dialog-body">
          {anchor && (
            <div className="batch-source-bar" aria-label="当前参考位置">
              <span className="batch-source-tag">参考基准</span>
              <span className="batch-source-text" title={anchorSummary}>
                {anchorSummary}
              </span>
            </div>
          )}

          <div className="field">
            <span className="field-label">清除机制</span>
            <div className="mode-list" role="radiogroup" aria-label="批量清除机制">
              {anchor?.kind === 'element' ? (
                <>
                  <label className={`mode-option${strategy === 'match-element' ? ' is-selected' : ''}`}>
                    <input
                      type="radio"
                      name="batch-strategy"
                      value="match-element"
                      checked={strategy === 'match-element'}
                      onChange={() => {
                        setStrategy('match-element');
                        onClearError();
                      }}
                      disabled={running}
                    />
                    <div>
                      <span className="mode-title">
                        <Sparkles size={14} aria-hidden="true" />
                        匹配各页同位置元素（推荐）
                      </span>
                      <p className="mode-desc">
                        自动识别目标页相同位置的同类{elementKindSummary}并删除；若某页该位置空白则自动跳过，不污染页面。
                      </p>
                    </div>
                  </label>

                  <label className={`mode-option${strategy === 'erase-region' ? ' is-selected' : ''}`}>
                    <input
                      type="radio"
                      name="batch-strategy"
                      value="erase-region"
                      checked={strategy === 'erase-region'}
                      onChange={() => {
                        setStrategy('erase-region');
                        onClearError();
                      }}
                      disabled={running}
                    />
                    <div>
                      <span className="mode-title">
                        <Scan size={14} aria-hidden="true" />
                        直接擦除相同矩形区域
                      </span>
                      <p className="mode-desc">
                        按该元素的坐标框在所有目标页直接覆盖擦除色块，适合扫描件或混有矢量图形的页面。
                      </p>
                    </div>
                  </label>
                </>
              ) : (
                <>
                  <label className={`mode-option${strategy === 'erase-region' ? ' is-selected' : ''}`}>
                    <input
                      type="radio"
                      name="batch-strategy"
                      value="erase-region"
                      checked={strategy === 'erase-region'}
                      onChange={() => {
                        setStrategy('erase-region');
                        onClearError();
                      }}
                      disabled={running}
                    />
                    <div>
                      <span className="mode-title">
                        <Scan size={14} aria-hidden="true" />
                        擦除相同矩形区域（推荐）
                      </span>
                      <p className="mode-desc">
                        在目标页同一坐标直接添加相同尺寸的擦除区域，通吃文字、图片、印章、扫描件与矢量横线。
                      </p>
                    </div>
                  </label>

                  <label className={`mode-option${strategy === 'match-element' ? ' is-selected' : ''}`}>
                    <input
                      type="radio"
                      name="batch-strategy"
                      value="match-element"
                      checked={strategy === 'match-element'}
                      onChange={() => {
                        setStrategy('match-element');
                        onClearError();
                      }}
                      disabled={running}
                    />
                    <div>
                      <span className="mode-title">
                        <Sparkles size={14} aria-hidden="true" />
                        匹配框内可识别元素删除
                      </span>
                      <p className="mode-desc">
                        仅删除目标页落在此框选范围内的文字与图片元素；该位置无元素的空白页不作修改。
                      </p>
                    </div>
                  </label>
                </>
              )}
            </div>

            {anchor?.kind === 'region' &&
              strategy === 'match-element' &&
              sourceRegionMatchedCount === 0 && (
                <div className="mode-warn" role="alert">
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
                  <span>
                    当前页该框选范围内未识别到独立文字或图片元素（可能是扫描底图或矢量线条），建议改用「擦除相同矩形区域」。
                  </span>
                </div>
              )}
          </div>

          <div className="field">
            <div className="batch-field-head">
              <span className="field-label">应用页面范围</span>
              <span className="batch-count-hint">
                当前第 {sourcePage} 页已清除 · 另将处理{' '}
                <strong className="status-mono">{effectiveTargetPages.length}</strong> 页
              </span>
            </div>

            <div className="preset-grid" role="radiogroup" aria-label="页面范围预设">
              {presetItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={preset === item.id}
                  className={`preset-chip${preset === item.id ? ' is-selected' : ''}`}
                  disabled={running || item.disabled}
                  onClick={() => {
                    setPreset(item.id);
                    onClearError();
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {preset === 'custom' && (
              <div className="batch-custom-wrap">
                <input
                  type="text"
                  className="text-input"
                  placeholder={`例如：2-${Math.min(5, totalPages)}, ${totalPages}`}
                  value={customRange}
                  onChange={(e) => {
                    setCustomRange(e.target.value);
                    onClearError();
                  }}
                  disabled={running}
                  aria-label="自定义页码范围"
                  autoFocus
                />
                {rangeResult.error && (
                  <span className="batch-inline-error" role="alert">
                    {rangeResult.error}
                  </span>
                )}
              </div>
            )}
          </div>

          {mismatchedPages.length > 0 && (
            <div className="batch-size-box" role="group" aria-labelledby="size-mismatch-title">
              <div className="batch-size-head">
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
                <span id="size-mismatch-title">
                  所选范围内有 <strong>{mismatchedPages.length}</strong> 页尺寸与当前页（
                  {Math.round(sourceMeta.widthPt)} × {Math.round(sourceMeta.heightPt)} pt）不同：第{' '}
                  {formatPageNumbers(mismatchedPages)} 页
                </span>
              </div>

              <div className="batch-size-radios">
                <label className="batch-radio-row">
                  <input
                    type="radio"
                    name="size-mismatch-policy"
                    value="skip"
                    checked={sizeMismatchPolicy === 'skip'}
                    onChange={() => setSizeMismatchPolicy('skip')}
                    disabled={running}
                  />
                  <span>跳过尺寸不同的页面（推荐，避免误擦正文）</span>
                </label>
                <label className="batch-radio-row">
                  <input
                    type="radio"
                    name="size-mismatch-policy"
                    value="force"
                    checked={sizeMismatchPolicy === 'force'}
                    onChange={() => setSizeMismatchPolicy('force')}
                    disabled={running}
                  />
                  <span>强制按相同坐标 (x, y) 应用</span>
                </label>
              </div>
            </div>
          )}

          {!rangeResult.error && effectiveTargetPages.length === 0 && (
            <div className="mode-warn" role="status">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
              <span>
                {mismatchedPages.length > 0 && sizeMismatchPolicy === 'skip'
                  ? '其余目标页尺寸均与当前页不同且已被跳过；如需处理可切换为「强制按相同坐标应用」。'
                  : '所选页码范围内除当前页外没有其他可应用的页面，请调整页面范围。'}
              </span>
            </div>
          )}

          {error && (
            <div className="error-banner" role="alert">
              {error}
            </div>
          )}

          {running && progress && (
            <div className="progress-box" aria-live="polite">
              <span className="subbar-label">{progress.label}</span>
              <div className="progress-bar">
                <div
                  className="progress-fill"
                  style={{ transform: `scaleX(${progressRatio})` }}
                />
              </div>
            </div>
          )}
        </div>

        <div className="dialog-footer">
          <button type="button" className="btn" onClick={onClose} disabled={running}>
            取消
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={running || Boolean(rangeResult.error) || effectiveTargetPages.length === 0}
          >
            <Layers size={15} aria-hidden="true" />
            {running
              ? '正在批量处理...'
              : `应用到其余 ${effectiveTargetPages.length} 页`}
          </button>
        </div>
      </form>
    </dialog>
  );
};
