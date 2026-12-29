import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Layers, RotateCcw, X } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type {
  BatchAnchor,
  BBox,
  DrawingItem,
  EraseRegion,
  PageEdits,
  PageMeta,
  PdfElement,
  Point,
  ToolMode,
} from '../types/editor';
import { createId } from '../types/editor';
import { drawSingleItem, renderPageEdits } from '../pdf/canvasRender';
import { renderPdfPageToCanvas } from '../pdf/pdfService';
import { clampBBox, getDrawingBBox, hitTestDrawing, normalizeRect, pointInBBox } from '../utils/geometry';
import { hitTestElementsByMarquee } from '../utils/batchErase';

type HoverTarget =
  | { kind: 'element'; element: PdfElement; deleted: boolean; bbox: BBox; label: string }
  | { kind: 'region'; region: EraseRegion; bbox: BBox; label: string }
  | { kind: 'drawing'; drawing: DrawingItem; bbox: BBox; label: string };

interface PdfWorkspaceCanvasProps {
  doc: PDFDocumentProxy;
  meta: PageMeta;
  edits: PageEdits;
  elements: PdfElement[];
  zoom: number;
  tool: ToolMode;
  paintColor: string;
  brushSize: number;
  eraseFill: string;
  showElementBoxes: boolean;
  showDeletedOutlines: boolean;
  batchAnchor: BatchAnchor | null;
  canBatchApply: boolean;
  onRestorePage: () => void;
  onDeleteElements: (elements: PdfElement[]) => void;
  onRestoreElement: (elementId: string) => void;
  onAddEraseRegion: (region: EraseRegion) => void;
  onRemoveEraseRegion: (regionId: string) => void;
  onAddDrawing: (item: DrawingItem) => void;
  onRemoveDrawing: (drawingId: string) => void;
  onOpenBatchDialog: () => void;
  onDismissBatchAnchor: () => void;
  onNotify: (msg: string) => void;
}

export const PdfWorkspaceCanvas: React.FC<PdfWorkspaceCanvasProps> = ({
  doc,
  meta,
  edits,
  elements,
  zoom,
  tool,
  paintColor,
  brushSize,
  eraseFill,
  showElementBoxes,
  showDeletedOutlines,
  batchAnchor,
  canBatchApply,
  onRestorePage,
  onDeleteElements,
  onRestoreElement,
  onAddEraseRegion,
  onRemoveEraseRegion,
  onAddDrawing,
  onRemoveDrawing,
  onOpenBatchDialog,
  onDismissBatchAnchor,
  onNotify,
}) => {
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [renderedVersion, setRenderedVersion] = useState(0);
  const [hoverTarget, setHoverTarget] = useState<HoverTarget | null>(null);
  const [marqueeBadge, setMarqueeBadge] = useState<{ rect: BBox; count: number } | null>(null);

  const dragStartRef = useRef<Point | null>(null);
  const dragCurrentRef = useRef<Point | null>(null);
  const activeStrokeRef = useRef<Point[] | null>(null);
  const isPointerDownRef = useRef(false);
  const isDeleteMarqueeRef = useRef(false);
  const marqueeHitsRef = useRef<PdfElement[]>([]);

  const cssWidth = Math.round(meta.widthPt * zoom);
  const cssHeight = Math.round(meta.heightPt * zoom);
  const dpr = Math.min(2.5, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);

  // Render base PDF page at crisp DPR
  useEffect(() => {
    let cancelled = false;
    const baseCanvas = baseCanvasRef.current;
    if (!baseCanvas) return;

    renderPdfPageToCanvas(doc, meta.pageNumber, baseCanvas, zoom * dpr)
      .then(() => {
        if (!cancelled) {
          setRenderedVersion((v) => v + 1);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('Page render error:', err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [doc, meta.pageNumber, zoom, dpr]);

  // Clear hover & active marquee when switching tool or page
  useEffect(() => {
    setHoverTarget(null);
    setMarqueeBadge(null);
    isDeleteMarqueeRef.current = false;
    marqueeHitsRef.current = [];
  }, [tool, meta.pageNumber]);

  const paintOverlay = useCallback(() => {
    const overlay = overlayCanvasRef.current;
    const base = baseCanvasRef.current;
    if (!overlay) return;

    const targetW = Math.max(1, Math.round(cssWidth * dpr));
    const targetH = Math.max(1, Math.round(cssHeight * dpr));
    if (overlay.width !== targetW || overlay.height !== targetH) {
      overlay.width = targetW;
      overlay.height = targetH;
    }

    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, overlay.width, overlay.height);

    const scale = targetW / Math.max(1, meta.widthPt);
    const baseCtx =
      base && base.width > 0 ? base.getContext('2d', { willReadFrequently: true }) : null;

    // 1. Committed redactions & drawings
    renderPageEdits(ctx, baseCtx, elements, edits, scale, base?.width ?? targetW, base?.height ?? targetH, {
      showDeletedOutlines: showDeletedOutlines || tool === 'delete-element',
      defaultEraseFill: eraseFill,
    });

    // 2. Hint outlines for all deletable elements (when delete mode + toggle enabled)
    if (tool === 'delete-element' && showElementBoxes) {
      const deletedSet = new Set(edits.deletedElementIds);
      ctx.save();
      ctx.lineWidth = Math.max(1, dpr * 0.8);
      for (const el of elements) {
        if (deletedSet.has(el.id)) continue;
        ctx.strokeStyle =
          el.kind === 'image' ? 'rgba(15, 118, 110, 0.52)' : 'rgba(15, 118, 110, 0.24)';
        ctx.setLineDash(el.kind === 'image' ? [4, 3] : []);
        ctx.strokeRect(
          el.bbox.x * scale,
          el.bbox.y * scale,
          el.bbox.width * scale,
          el.bbox.height * scale
        );
      }
      ctx.restore();
    }

    // 3. Hovered element highlight
    if (hoverTarget && tool === 'delete-element' && !isDeleteMarqueeRef.current) {
      const { bbox } = hoverTarget;
      ctx.save();
      if (hoverTarget.kind === 'element' && hoverTarget.deleted) {
        ctx.fillStyle = 'rgba(15, 118, 110, 0.14)';
        ctx.strokeStyle = 'rgba(15, 118, 110, 0.9)';
      } else if (hoverTarget.kind === 'region') {
        ctx.fillStyle = 'rgba(15, 118, 110, 0.14)';
        ctx.strokeStyle = 'rgba(15, 118, 110, 0.9)';
      } else {
        ctx.fillStyle = 'rgba(185, 28, 28, 0.14)';
        ctx.strokeStyle = 'rgba(185, 28, 28, 0.9)';
      }
      ctx.lineWidth = Math.max(1.5, dpr * 1.4);
      ctx.fillRect(bbox.x * scale, bbox.y * scale, bbox.width * scale, bbox.height * scale);
      ctx.strokeRect(bbox.x * scale, bbox.y * scale, bbox.width * scale, bbox.height * scale);
      ctx.restore();
    }

    // 3.5 Active batch-apply anchor outline so freshly erased box stays clearly identifiable
    if (canBatchApply && batchAnchor && !isDeleteMarqueeRef.current) {
      const boxes =
        batchAnchor.kind === 'element'
          ? batchAnchor.elements.map((el) => el.bbox)
          : [batchAnchor.bbox];
      const pad = batchAnchor.kind === 'element' ? 1.2 : 0;
      ctx.save();
      ctx.strokeStyle = 'rgba(15, 118, 110, 0.88)';
      ctx.lineWidth = Math.max(1.5, dpr * 1.2);
      ctx.setLineDash([5, 3]);
      for (const box of boxes) {
        ctx.strokeRect(
          (box.x - pad) * scale,
          (box.y - pad) * scale,
          (box.width + pad * 2) * scale,
          (box.height + pad * 2) * scale
        );
      }
      ctx.restore();
    }

    // 4. Live drag preview
    if (isPointerDownRef.current) {
      if (
        tool === 'delete-element' &&
        isDeleteMarqueeRef.current &&
        dragStartRef.current &&
        dragCurrentRef.current
      ) {
        const rect = clampBBox(
          normalizeRect(dragStartRef.current, dragCurrentRef.current),
          meta.widthPt,
          meta.heightPt
        );

        // Highlight every selected element inside the marquee
        if (marqueeHitsRef.current.length > 0) {
          ctx.save();
          ctx.fillStyle = 'rgba(185, 28, 28, 0.2)';
          ctx.strokeStyle = 'rgba(185, 28, 28, 0.95)';
          ctx.lineWidth = Math.max(1.5, dpr * 1.4);
          for (const el of marqueeHitsRef.current) {
            ctx.fillRect(
              el.bbox.x * scale,
              el.bbox.y * scale,
              el.bbox.width * scale,
              el.bbox.height * scale
            );
            ctx.strokeRect(
              el.bbox.x * scale,
              el.bbox.y * scale,
              el.bbox.width * scale,
              el.bbox.height * scale
            );
          }
          ctx.restore();
        }

        // Draw the marquee rectangle itself
        ctx.save();
        ctx.fillStyle = 'rgba(185, 28, 28, 0.06)';
        ctx.fillRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale);
        ctx.strokeStyle = 'rgba(185, 28, 28, 0.85)';
        ctx.lineWidth = Math.max(1.25, dpr);
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale);
        ctx.restore();
      } else if (tool === 'erase-region' && dragStartRef.current && dragCurrentRef.current) {
        const rect = normalizeRect(dragStartRef.current, dragCurrentRef.current);
        ctx.save();
        ctx.fillStyle = eraseFill === 'auto' ? 'rgba(185, 28, 28, 0.15)' : eraseFill;
        ctx.globalAlpha = eraseFill === 'auto' ? 1 : 0.72;
        ctx.fillRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = 'rgba(185, 28, 28, 0.9)';
        ctx.lineWidth = Math.max(1.5, dpr);
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale);
        ctx.restore();
      } else if (tool === 'rect' && dragStartRef.current && dragCurrentRef.current) {
        const rect = normalizeRect(dragStartRef.current, dragCurrentRef.current);
        drawSingleItem(
          ctx,
          {
            id: 'preview',
            kind: 'rect',
            color: paintColor,
            strokeWidth: brushSize,
            opacity: 1,
            rect,
          },
          scale
        );
      } else if (
        (tool === 'brush' || tool === 'highlight') &&
        activeStrokeRef.current &&
        activeStrokeRef.current.length > 0
      ) {
        drawSingleItem(
          ctx,
          {
            id: 'preview',
            kind: tool,
            color: paintColor,
            strokeWidth: brushSize,
            opacity: tool === 'highlight' ? 0.38 : 1,
            points: activeStrokeRef.current,
          },
          scale
        );
      }
    }
  }, [
    cssWidth,
    cssHeight,
    dpr,
    meta.widthPt,
    meta.heightPt,
    elements,
    edits,
    tool,
    showElementBoxes,
    showDeletedOutlines,
    eraseFill,
    hoverTarget,
    paintColor,
    brushSize,
    renderedVersion,
    canBatchApply,
    batchAnchor,
  ]);

  useEffect(() => {
    paintOverlay();
  }, [paintOverlay]);

  // Allow pressing Escape mid-drag to cancel marquee selection or active stroke without committing
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !isPointerDownRef.current) return;
      e.preventDefault();
      isPointerDownRef.current = false;
      isDeleteMarqueeRef.current = false;
      marqueeHitsRef.current = [];
      setMarqueeBadge(null);
      dragStartRef.current = null;
      dragCurrentRef.current = null;
      activeStrokeRef.current = null;
      paintOverlay();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paintOverlay]);

  const eventToPagePoint = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(meta.widthPt, (e.clientX - rect.left) / zoom)),
      y: Math.max(0, Math.min(meta.heightPt, (e.clientY - rect.top) / zoom)),
    };
  };

  const findHitTarget = useCallback(
    (pt: Point): HoverTarget | null => {
      // 1. User drawings (topmost first)
      for (let i = edits.drawings.length - 1; i >= 0; i -= 1) {
        const d = edits.drawings[i];
        if (hitTestDrawing(pt, d, 5 / zoom)) {
          const bbox = getDrawingBBox(d);
          if (bbox) {
            const label =
              d.kind === 'rect' ? '点击删除色块遮挡' : d.kind === 'highlight' ? '点击删除荧光标注' : '点击删除涂画笔迹';
            return { kind: 'drawing', drawing: d, bbox, label };
          }
        }
      }

      // 2. Erased regions (click to restore)
      for (let i = edits.erasedRegions.length - 1; i >= 0; i -= 1) {
        const r = edits.erasedRegions[i];
        if (pointInBBox(pt, r.bbox, 2 / zoom)) {
          const label = r.batchId
            ? '点击恢复此批量擦除（所有关联页）'
            : '点击撤销此框选擦除';
          return { kind: 'region', region: r, bbox: r.bbox, label };
        }
      }

      // 3. Original PDF elements — prefer smallest area so text/stamp on top of background wins
      const deletedSet = new Set(edits.deletedElementIds);
      const candidates = elements.filter((el) => pointInBBox(pt, el.bbox, 2 / zoom));
      if (candidates.length > 0) {
        candidates.sort((a, b) => a.bbox.width * a.bbox.height - b.bbox.width * b.bbox.height);
        const top = candidates[0];
        const isDeleted = deletedSet.has(top.id);
        const isBatch = isDeleted && Boolean(edits.deletedElementBatches?.[top.id]);
        const prefix = isBatch ? '点击恢复整批删除' : isDeleted ? '点击恢复' : '点击删除';
        const kindLabel = top.kind === 'image' ? top.label : `文字：${top.label}`;
        return {
          kind: 'element',
          element: top,
          deleted: isDeleted,
          bbox: top.bbox,
          label: `${prefix} ${kindLabel}`,
        };
      }

      return null;
    },
    [edits.drawings, edits.erasedRegions, edits.deletedElementIds, edits.deletedElementBatches, elements, zoom]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || edits.deleted) return;
    const pt = eventToPagePoint(e);

    if (tool === 'select') return;

    e.currentTarget.setPointerCapture(e.pointerId);
    isPointerDownRef.current = true;

    if (tool === 'delete-element') {
      dragStartRef.current = pt;
      dragCurrentRef.current = pt;
      isDeleteMarqueeRef.current = false;
      marqueeHitsRef.current = [];
    } else if (tool === 'erase-region' || tool === 'rect') {
      dragStartRef.current = pt;
      dragCurrentRef.current = pt;
    } else if (tool === 'brush' || tool === 'highlight') {
      activeStrokeRef.current = [pt];
    }
    paintOverlay();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (edits.deleted) return;
    const pt = eventToPagePoint(e);

    if (tool === 'delete-element') {
      if (!isPointerDownRef.current) {
        setHoverTarget(findHitTarget(pt));
        return;
      }
      if (dragStartRef.current) {
        dragCurrentRef.current = pt;
        const distPx = Math.hypot(pt.x - dragStartRef.current.x, pt.y - dragStartRef.current.y) * zoom;
        if (!isDeleteMarqueeRef.current && distPx >= 4) {
          isDeleteMarqueeRef.current = true;
          setHoverTarget(null);
        }
        if (isDeleteMarqueeRef.current) {
          const rect = clampBBox(
            normalizeRect(dragStartRef.current, pt),
            meta.widthPt,
            meta.heightPt
          );
          const hits = hitTestElementsByMarquee(rect, elements, new Set(edits.deletedElementIds));
          marqueeHitsRef.current = hits;
          setMarqueeBadge({ rect, count: hits.length });
          paintOverlay();
        }
      }
      return;
    }

    if (!isPointerDownRef.current) return;

    if (tool === 'erase-region' || tool === 'rect') {
      dragCurrentRef.current = pt;
      paintOverlay();
    } else if (tool === 'brush' || tool === 'highlight') {
      const pts = activeStrokeRef.current;
      if (!pts) return;
      const prev = pts[pts.length - 1];
      if (Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 0.8) {
        pts.push(pt);
        paintOverlay();
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isPointerDownRef.current) return;
    isPointerDownRef.current = false;

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer wasn't captured
    }

    const pt = eventToPagePoint(e);

    if (tool === 'delete-element') {
      if (isDeleteMarqueeRef.current && dragStartRef.current) {
        const rect = clampBBox(
          normalizeRect(dragStartRef.current, pt),
          meta.widthPt,
          meta.heightPt
        );
        const hits = hitTestElementsByMarquee(rect, elements, new Set(edits.deletedElementIds));
        isDeleteMarqueeRef.current = false;
        marqueeHitsRef.current = [];
        setMarqueeBadge(null);

        if (hits.length === 1) {
          onDeleteElements(hits);
          onNotify(`已删除：${hits[0].label}`);
        } else if (hits.length > 1) {
          onDeleteElements(hits);
          onNotify(`已框选删除 ${hits.length} 个元素`);
        }
      } else {
        const target = findHitTarget(pt);
        if (target) {
          if (target.kind === 'drawing') {
            onRemoveDrawing(target.drawing.id);
            onNotify('已删除该笔涂画');
          } else if (target.kind === 'region') {
            onRemoveEraseRegion(target.region.id);
          } else if (target.deleted) {
            onRestoreElement(target.element.id);
          } else {
            onDeleteElements([target.element]);
            onNotify(`已删除：${target.element.label}`);
          }
          setHoverTarget(null);
        }
      }
    } else if (tool === 'erase-region' && dragStartRef.current && dragCurrentRef.current) {
      const rect = clampBBox(normalizeRect(dragStartRef.current, dragCurrentRef.current), meta.widthPt, meta.heightPt);
      if (rect.width >= 3 && rect.height >= 3) {
        onAddEraseRegion({
          id: createId('erase'),
          bbox: rect,
          fill: eraseFill,
        });
      }
    } else if (tool === 'rect' && dragStartRef.current && dragCurrentRef.current) {
      const rect = clampBBox(normalizeRect(dragStartRef.current, dragCurrentRef.current), meta.widthPt, meta.heightPt);
      if (rect.width >= 3 && rect.height >= 3) {
        onAddDrawing({
          id: createId('rect'),
          kind: 'rect',
          color: paintColor,
          strokeWidth: brushSize,
          opacity: 1,
          rect,
        });
      }
    } else if ((tool === 'brush' || tool === 'highlight') && activeStrokeRef.current) {
      const pts = activeStrokeRef.current;
      if (pts.length > 0) {
        onAddDrawing({
          id: createId(tool),
          kind: tool,
          color: paintColor,
          strokeWidth: brushSize,
          opacity: tool === 'highlight' ? 0.38 : 1,
          points: pts.slice(),
        });
      }
    }

    dragStartRef.current = null;
    dragCurrentRef.current = null;
    activeStrokeRef.current = null;
    paintOverlay();
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isPointerDownRef.current) return;
    isPointerDownRef.current = false;

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer wasn't captured
    }

    isDeleteMarqueeRef.current = false;
    marqueeHitsRef.current = [];
    setMarqueeBadge(null);
    dragStartRef.current = null;
    dragCurrentRef.current = null;
    activeStrokeRef.current = null;
    paintOverlay();
  };

  const cursorClass =
    tool === 'select'
      ? 'cursor-select'
      : tool === 'delete-element'
        ? 'cursor-delete'
        : 'cursor-crosshair';

  const anchorBox =
    canBatchApply && batchAnchor && !marqueeBadge
      ? batchAnchor.bbox
      : null;

  const anchorFloatPos = anchorBox
    ? (() => {
        const boxLeft = anchorBox.x * zoom;
        const boxTop = anchorBox.y * zoom;
        const boxBottom = (anchorBox.y + anchorBox.height) * zoom;
        const placeBelow = boxBottom + 44 <= cssHeight;
        const top = placeBelow ? boxBottom + 8 : Math.max(8, boxTop - 38);
        const left = Math.min(Math.max(8, boxLeft), Math.max(8, cssWidth - 188));
        return { left, top };
      })()
    : null;

  return (
    <div
      className="page-sheet"
      style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
      aria-label={`第 ${meta.pageNumber} 页画布`}
    >
      <canvas
        ref={baseCanvasRef}
        style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
      />
      <canvas
        ref={overlayCanvasRef}
        className={`overlay-canvas ${cursorClass}`}
        style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={() => {
          if (tool === 'delete-element' && !isPointerDownRef.current) {
            setHoverTarget(null);
          }
        }}
      />

      {anchorFloatPos && !edits.deleted && (
        <div
          className="batch-float-pill"
          style={{
            left: `${anchorFloatPos.left}px`,
            top: `${anchorFloatPos.top}px`,
          }}
          role="group"
          aria-label="跨页批量清除快捷操作"
        >
          <button
            type="button"
            className="batch-float-btn"
            onClick={onOpenBatchDialog}
            title="将此次清除应用到其他页面同一位置"
          >
            <Layers size={13} aria-hidden="true" />
            <span>应用到其他页...</span>
          </button>
          <button
            type="button"
            className="batch-float-dismiss"
            onClick={onDismissBatchAnchor}
            aria-label="关闭批量提示"
            title="关闭提示"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {marqueeBadge && tool === 'delete-element' && !edits.deleted && (
        <div
          className="hover-tag"
          style={{
            left: `${Math.min(cssWidth - 130, Math.max(4, marqueeBadge.rect.x * zoom))}px`,
            top: `${Math.max(24, marqueeBadge.rect.y * zoom)}px`,
          }}
        >
          {marqueeBadge.count > 0
            ? `松开删除 ${marqueeBadge.count} 个元素`
            : '框选要删除的元素'}
        </div>
      )}

      {hoverTarget && !marqueeBadge && tool === 'delete-element' && !edits.deleted && (
        <div
          className="hover-tag"
          style={{
            left: `${Math.min(cssWidth - 120, Math.max(4, hoverTarget.bbox.x * zoom))}px`,
            top: `${Math.max(24, hoverTarget.bbox.y * zoom)}px`,
          }}
        >
          {hoverTarget.label}
        </div>
      )}

      {edits.deleted && (
        <div className="page-sheet-deleted-banner">
          <h2 className="page-sheet-deleted-title">第 {meta.pageNumber} 页已标记删除</h2>
          <p className="page-sheet-deleted-desc">导出后的 PDF 将彻底移除这一页，不会包含任何内容。</p>
          <button type="button" className="btn" onClick={onRestorePage}>
            <RotateCcw size={15} aria-hidden="true" />
            恢复此页
          </button>
        </div>
      )}
    </div>
  );
};
