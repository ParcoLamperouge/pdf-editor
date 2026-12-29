import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download, ShieldCheck, X } from 'lucide-react';
import type { ExportMode, ExportOptions, RedactionSummary } from '../types/editor';
import type { ExportProgress } from '../pdf/exportPdf';

interface ExportDialogProps {
  open: boolean;
  defaultFileName: string;
  summary: RedactionSummary;
  exporting: boolean;
  progress: ExportProgress | null;
  error: string | null;
  onClose: () => void;
  onConfirm: (options: ExportOptions) => void;
}

export const ExportDialog: React.FC<ExportDialogProps> = ({
  open,
  defaultFileName,
  summary,
  exporting,
  progress,
  error,
  onClose,
  onConfirm,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [mode, setMode] = useState<ExportMode>('redact-modified');
  const [dpi, setDpi] = useState<150 | 220 | 300>(220);
  const [stripMetadata, setStripMetadata] = useState(true);
  const [fileName, setFileName] = useState(defaultFileName);

  useEffect(() => {
    setFileName(defaultFileName);
  }, [defaultFileName, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (exporting || summary.keptPages === 0) return;
    onConfirm({
      mode,
      dpi,
      stripMetadata,
      fileName: fileName.trim() || defaultFileName,
    });
  };

  const progressRatio =
    progress && progress.total > 0 ? Math.min(1, progress.current / progress.total) : 0;

  return (
    <dialog
      ref={dialogRef}
      className="export-dialog"
      onCancel={(e) => {
        if (exporting) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={() => {
        if (open && !exporting) onClose();
      }}
      aria-labelledby="export-dialog-title"
    >
      <form onSubmit={handleSubmit}>
        <div className="dialog-header">
          <h2 id="export-dialog-title" className="dialog-title">
            导出脱敏 PDF
          </h2>
          <button
            type="button"
            className="btn btn--ghost btn--icon"
            onClick={onClose}
            disabled={exporting}
            aria-label="关闭导出窗口"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="dialog-body">
          <div className="summary-grid" aria-label="本次脱敏处理统计">
            <div className="summary-cell">
              <span className="summary-num is-accent">{summary.keptPages}</span>
              <span className="summary-label">导出页数 / {summary.totalPages}</span>
            </div>
            <div className="summary-cell">
              <span className="summary-num">{summary.deletedPages}</span>
              <span className="summary-label">已删页面</span>
            </div>
            <div className="summary-cell">
              <span className="summary-num">{summary.deletedElements + summary.erasedRegions}</span>
              <span className="summary-label">已删元素与框选</span>
            </div>
            <div className="summary-cell">
              <span className="summary-num">{summary.drawings}</span>
              <span className="summary-label">涂画与遮挡</span>
            </div>
          </div>

          <div className="field">
            <label htmlFor="export-filename" className="field-label">
              导出文件名
            </label>
            <input
              id="export-filename"
              className="text-input"
              type="text"
              autoFocus
              value={fileName}
              onChange={(e) => setFileName(e.target.value)}
              disabled={exporting}
            />
          </div>

          <div className="field">
            <span className="field-label">脱敏导出模式</span>
            <div className="mode-list" role="radiogroup" aria-label="脱敏导出模式">
              <label className={`mode-option${mode === 'redact-modified' ? ' is-selected' : ''}`}>
                <input
                  type="radio"
                  name="export-mode"
                  value="redact-modified"
                  checked={mode === 'redact-modified'}
                  onChange={() => setMode('redact-modified')}
                  disabled={exporting}
                />
                <div>
                  <span className="mode-title">
                    <ShieldCheck size={15} aria-hidden="true" />
                    彻底脱敏导出（推荐）
                  </span>
                  <p className="mode-desc">
                    仅对修改过的页面进行高清光栅化合成，底层文字与被删元素物理清除、不可复制恢复；未修改页面无损保留原矢量。
                  </p>
                </div>
              </label>

              <label className={`mode-option${mode === 'rasterize-all' ? ' is-selected' : ''}`}>
                <input
                  type="radio"
                  name="export-mode"
                  value="rasterize-all"
                  checked={mode === 'rasterize-all'}
                  onChange={() => setMode('rasterize-all')}
                  disabled={exporting}
                />
                <div>
                  <span className="mode-title">全页光栅化导出</span>
                  <p className="mode-desc">
                    所有保留页面均重新转为图片合成全新 PDF，同时清除隐藏图层、链接与全部字体流，防提取等级最高。
                  </p>
                </div>
              </label>

              <label className={`mode-option${mode === 'vector-overlay' ? ' is-selected' : ''}`}>
                <input
                  type="radio"
                  name="export-mode"
                  value="vector-overlay"
                  checked={mode === 'vector-overlay'}
                  onChange={() => setMode('vector-overlay')}
                  disabled={exporting}
                />
                <div>
                  <span className="mode-title">仅矢量遮盖（保留文本层）</span>
                  <p className="mode-desc">体积小、保留文字可选中，但在原有文字上方仅做视觉覆盖。</p>
                </div>
              </label>
            </div>

            {mode === 'vector-overlay' && (
              <div className="mode-warn" role="alert">
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
                <span>
                  注意：该模式不会删除底层敏感文本，他人仍可通过复制或 PDF 解析工具提取被遮盖内容，请勿用于高敏数据脱敏。
                </span>
              </div>
            )}
          </div>

          {mode !== 'vector-overlay' && (
            <div className="field">
              <span className="field-label">光栅化清晰度</span>
              <div className="seg-group" role="group" aria-label="导出清晰度">
                {([150, 220, 300] as const).map((val) => (
                  <button
                    key={val}
                    type="button"
                    className="seg-btn"
                    aria-pressed={dpi === val}
                    onClick={() => setDpi(val)}
                    disabled={exporting}
                  >
                    {val} DPI{val === 150 ? '（轻量）' : val === 220 ? '（均衡）' : '（超清）'}
                  </button>
                ))}
              </div>
            </div>
          )}

          <label className="check-row">
            <input
              type="checkbox"
              checked={stripMetadata}
              onChange={(e) => setStripMetadata(e.target.checked)}
              disabled={exporting}
            />
            <span>清除文档元数据（标题、作者、主题、创建软件等）</span>
          </label>

          {summary.keptPages === 0 && (
            <div className="error-banner" role="alert">
              所有页面都已标记删除，请先恢复至少一页后再导出。
            </div>
          )}

          {error && (
            <div className="error-banner" role="alert">
              {error}
            </div>
          )}

          {exporting && progress && (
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
          <button type="button" className="btn" onClick={onClose} disabled={exporting}>
            取消
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={exporting || summary.keptPages === 0}
          >
            <Download size={15} aria-hidden="true" />
            {exporting ? '正在生成...' : '导出并下载 PDF'}
          </button>
        </div>
      </form>
    </dialog>
  );
};
