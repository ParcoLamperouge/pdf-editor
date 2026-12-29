import React, { useCallback, useEffect, useRef } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { PageEdits, PageMeta, PdfElement } from '../types/editor';
import { hasPageModifications } from '../types/editor';
import { renderPageEdits } from '../pdf/canvasRender';
import type { CachedThumbnailEntry } from '../pdf/pdfService';
import {
  ensureThumbnailBitmap,
  getCachedThumbnail,
  isAbortOrCancelError,
} from '../pdf/pdfService';

export interface PageThumbnailProps {
  doc: PDFDocumentProxy;
  meta: PageMeta;
  edits: PageEdits;
  elements: PdfElement[];
  isActive: boolean;
  eraseFillDefault: string;
  onSelectPage: (pageNumber: number) => void;
  onToggleDeletePage: (pageNumber: number) => void;
}

const THUMB_WIDTH = 152;

function PageThumbnailInner({
  doc,
  meta,
  edits,
  elements,
  isActive,
  eraseFillDefault,
  onSelectPage,
  onToggleDeletePage,
}: PageThumbnailProps) {
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cachedEntryRef = useRef<CachedThumbnailEntry | null>(null);

  const modCount =
    edits.deletedElementIds.length + edits.erasedRegions.length + edits.drawings.length;

  const paintThumb = useCallback(
    (entry: CachedThumbnailEntry | null) => {
      const target = displayCanvasRef.current;
      if (!target || !entry) return;

      if (target.width !== entry.width || target.height !== entry.height) {
        target.width = entry.width;
        target.height = entry.height;
      }

      const ctx = target.getContext('2d');
      if (!ctx) return;

      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(entry.bitmap, 0, 0);

      if (hasPageModifications(edits)) {
        const effScale = entry.width / Math.max(1, meta.widthPt);
        renderPageEdits(
          ctx,
          entry.snapshot,
          elements,
          edits,
          effScale,
          entry.width,
          entry.height,
          {
            showDeletedOutlines: false,
            defaultEraseFill: eraseFillDefault,
          }
        );
      }
    },
    [edits, elements, meta.widthPt, eraseFillDefault]
  );

  // Load or hit cached thumbnail bitmap via background priority queue
  useEffect(() => {
    const immediate = getCachedThumbnail(doc, meta.pageNumber);
    if (immediate) {
      cachedEntryRef.current = immediate;
      paintThumb(immediate);
      return undefined;
    }

    const controller = new AbortController();
    const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    const targetPxW = Math.max(64, Math.round(THUMB_WIDTH * dpr));

    ensureThumbnailBitmap(doc, meta, targetPxW, controller.signal)
      .then((entry) => {
        if (controller.signal.aborted) return;
        cachedEntryRef.current = entry;
        paintThumb(entry);
      })
      .catch((err) => {
        if (!isAbortOrCancelError(err)) {
          console.warn(`Thumbnail render failed on page ${meta.pageNumber}:`, err);
        }
      });

    return () => {
      controller.abort();
    };
    // Note: paintThumb updates are handled by the dedicated overlay effect below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, meta]);

  // Re-composite cached bitmap + edits ONLY when this page's edits or elements actually change
  useEffect(() => {
    if (cachedEntryRef.current) {
      paintThumb(cachedEntryRef.current);
    }
  }, [paintThumb]);

  const handleSelect = useCallback(() => {
    onSelectPage(meta.pageNumber);
  }, [onSelectPage, meta.pageNumber]);

  const handleToggleDelete = useCallback(() => {
    onToggleDeletePage(meta.pageNumber);
  }, [onToggleDeletePage, meta.pageNumber]);

  return (
    <div
      className={`thumb-item${isActive ? ' is-active' : ''}${edits.deleted ? ' is-deleted' : ''}`}
      data-page={meta.pageNumber}
    >
      <button
        type="button"
        className="thumb-select-btn"
        onClick={handleSelect}
        aria-label={`切换到第 ${meta.pageNumber} 页${edits.deleted ? '（已标记删除）' : ''}`}
        aria-current={isActive ? 'page' : undefined}
      >
        <div
          className="thumb-canvas-wrap"
          style={{ aspectRatio: `${meta.widthPt} / ${meta.heightPt}` }}
        >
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
            onClick={handleToggleDelete}
            aria-label={edits.deleted ? `恢复第 ${meta.pageNumber} 页` : `删除第 ${meta.pageNumber} 页`}
            title={edits.deleted ? '恢复此页' : '删除此页'}
          >
            {edits.deleted ? <RotateCcw size={14} aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </div>
  );
}

export const PageThumbnail = React.memo(PageThumbnailInner);
