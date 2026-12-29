import React, { useEffect, useRef } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { PageEdits, PageMeta, PdfElement } from '../types/editor';
import { renderPageEdits } from '../pdf/canvasRender';
import { renderPdfPageToCanvas } from '../pdf/pdfService';

interface PageThumbnailProps {
  doc: PDFDocumentProxy;
  meta: PageMeta;
  edits: PageEdits;
  elements: PdfElement[];
  isActive: boolean;
  eraseFillDefault: string;
  onSelect: () => void;
  onToggleDelete: () => void;
}

const THUMB_WIDTH = 152;

export const PageThumbnail: React.FC<PageThumbnailProps> = ({
  doc,
  meta,
  edits,
  elements,
  isActive,
  eraseFillDefault,
  onSelect,
  onToggleDelete,
}) => {
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const scale = THUMB_WIDTH / Math.max(1, meta.widthPt);
  const modCount =
    edits.deletedElementIds.length + edits.erasedRegions.length + edits.drawings.length;

  useEffect(() => {
    let cancelled = false;
    const base = document.createElement('canvas');
    baseCanvasRef.current = base;

    renderPdfPageToCanvas(doc, meta.pageNumber, base, scale * Math.min(2, window.devicePixelRatio || 1))
      .then(() => {
        if (cancelled) return;
        const target = displayCanvasRef.current;
        if (!target) return;
        target.width = base.width;
        target.height = base.height;
        const ctx = target.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(base, 0, 0);
        const effScale = base.width / Math.max(1, meta.widthPt);
        const baseCtx = base.getContext('2d', { willReadFrequently: true });
        renderPageEdits(ctx, baseCtx, elements, edits, effScale, base.width, base.height, {
          showDeletedOutlines: false,
          defaultEraseFill: eraseFillDefault,
        });
      })
      .catch(() => {
        // Ignore cancelled render tasks when swapping PDFs
      });

    return () => {
      cancelled = true;
    };
  }, [doc, meta.pageNumber, meta.widthPt, scale]);

  useEffect(() => {
    const base = baseCanvasRef.current;
    const target = displayCanvasRef.current;
    if (!base || !target || base.width === 0) return;
    const ctx = target.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.drawImage(base, 0, 0);
    const effScale = base.width / Math.max(1, meta.widthPt);
    const baseCtx = base.getContext('2d', { willReadFrequently: true });
    renderPageEdits(ctx, baseCtx, elements, edits, effScale, base.width, base.height, {
      showDeletedOutlines: false,
      defaultEraseFill: eraseFillDefault,
    });
  }, [edits, elements, meta.widthPt, eraseFillDefault]);

  return (
    <div
      className={`thumb-item${isActive ? ' is-active' : ''}${edits.deleted ? ' is-deleted' : ''}`}
      data-page={meta.pageNumber}
    >
      <button
        type="button"
        className="thumb-select-btn"
        onClick={onSelect}
        aria-label={`切换到第 ${meta.pageNumber} 页${edits.deleted ? '（已标记删除）' : ''}`}
        aria-current={isActive ? 'page' : undefined}
      >
        <div className="thumb-canvas-wrap">
          <canvas ref={displayCanvasRef} />
          {edits.deleted && <div className="thumb-deleted-badge">已删除</div>}
        </div>
      </button>

      <div className="thumb-meta">
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          <span className="thumb-page-num">第 {meta.pageNumber} 页</span>
          {!edits.deleted && modCount > 0 && (
            <span className="thumb-badge" title={`此页有 ${modCount} 处脱敏处理`}>
              {modCount}
            </span>
          )}
        </div>

        <div className="thumb-actions">
          <button
            type="button"
            className={`thumb-action-btn${edits.deleted ? ' is-restore' : ''}`}
            onClick={onToggleDelete}
            aria-label={edits.deleted ? `恢复第 ${meta.pageNumber} 页` : `删除第 ${meta.pageNumber} 页`}
            title={edits.deleted ? '恢复此页' : '删除此页'}
          >
            {edits.deleted ? <RotateCcw size={14} aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </div>
  );
};
