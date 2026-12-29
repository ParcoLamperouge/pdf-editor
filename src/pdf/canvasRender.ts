import type { BBox, DrawingItem, PageEdits, PdfElement, Point } from '../types/editor';
import { sampleBackgroundColor } from '../utils/geometry';

function traceSmoothPath(ctx: CanvasRenderingContext2D, points: Point[], scale: number): void {
  if (points.length === 0) return;
  if (points.length === 1) {
    const p = points[0];
    ctx.moveTo(p.x * scale, p.y * scale);
    ctx.lineTo(p.x * scale + 0.01, p.y * scale);
    return;
  }

  ctx.moveTo(points[0].x * scale, points[0].y * scale);
  for (let i = 1; i < points.length - 1; i += 1) {
    const midX = ((points[i].x + points[i + 1].x) / 2) * scale;
    const midY = ((points[i].y + points[i + 1].y) / 2) * scale;
    ctx.quadraticCurveTo(points[i].x * scale, points[i].y * scale, midX, midY);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last.x * scale, last.y * scale);
}

export function drawSingleItem(
  ctx: CanvasRenderingContext2D,
  item: DrawingItem,
  scale: number
): void {
  ctx.save();
  ctx.globalAlpha = item.opacity;

  if (item.kind === 'highlight') {
    ctx.globalCompositeOperation = 'multiply';
  } else {
    ctx.globalCompositeOperation = 'source-over';
  }

  if (item.kind === 'rect' && item.rect) {
    ctx.fillStyle = item.color;
    ctx.fillRect(
      item.rect.x * scale,
      item.rect.y * scale,
      item.rect.width * scale,
      item.rect.height * scale
    );
  } else if (item.points && item.points.length > 0) {
    ctx.beginPath();
    ctx.strokeStyle = item.color;
    ctx.lineWidth = Math.max(1, item.strokeWidth * scale);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    traceSmoothPath(ctx, item.points, scale);
    ctx.stroke();
  }

  ctx.restore();
}

export function resolveEraseColor(
  baseCtx: CanvasRenderingContext2D | null,
  bboxPt: BBox,
  scale: number,
  fillMode: string,
  canvasWidth: number,
  canvasHeight: number
): string {
  if (fillMode && fillMode !== 'auto') return fillMode;
  if (!baseCtx) return '#ffffff';
  const scaled: BBox = {
    x: bboxPt.x * scale,
    y: bboxPt.y * scale,
    width: bboxPt.width * scale,
    height: bboxPt.height * scale,
  };
  return sampleBackgroundColor(baseCtx, scaled, canvasWidth, canvasHeight);
}

/**
 * Draws all committed redactions (deleted elements, erased regions, and user drawings)
 * onto a target context. When `showEditHints` is false, output matches the exported PDF pixel-for-pixel.
 */
export function renderPageEdits(
  targetCtx: CanvasRenderingContext2D,
  baseCtxForSampling: CanvasRenderingContext2D | null,
  elements: PdfElement[],
  edits: PageEdits,
  scale: number,
  canvasWidth: number,
  canvasHeight: number,
  options?: {
    showDeletedOutlines?: boolean;
    defaultEraseFill?: string;
  }
): void {
  const showDeletedOutlines = options?.showDeletedOutlines ?? false;
  const defaultEraseFill = options?.defaultEraseFill ?? 'auto';
  const deletedSet = new Set(edits.deletedElementIds);

  // 1. Deleted original elements (text & images)
  for (const el of elements) {
    if (!deletedSet.has(el.id)) continue;
    const fill = resolveEraseColor(
      baseCtxForSampling,
      el.bbox,
      scale,
      defaultEraseFill,
      canvasWidth,
      canvasHeight
    );
    const pad = 1.2;
    targetCtx.save();
    targetCtx.fillStyle = fill;
    targetCtx.fillRect(
      (el.bbox.x - pad) * scale,
      (el.bbox.y - pad) * scale,
      (el.bbox.width + pad * 2) * scale,
      (el.bbox.height + pad * 2) * scale
    );
    if (showDeletedOutlines) {
      targetCtx.strokeStyle = 'rgba(15, 118, 110, 0.55)';
      targetCtx.lineWidth = 1;
      targetCtx.setLineDash([4, 3]);
      targetCtx.strokeRect(
        (el.bbox.x - pad) * scale + 0.5,
        (el.bbox.y - pad) * scale + 0.5,
        (el.bbox.width + pad * 2) * scale - 1,
        (el.bbox.height + pad * 2) * scale - 1
      );
    }
    targetCtx.restore();
  }

  // 2. Manual marquee erased regions
  for (const region of edits.erasedRegions) {
    const fill = resolveEraseColor(
      baseCtxForSampling,
      region.bbox,
      scale,
      region.fill,
      canvasWidth,
      canvasHeight
    );
    targetCtx.save();
    targetCtx.fillStyle = fill;
    targetCtx.fillRect(
      region.bbox.x * scale,
      region.bbox.y * scale,
      region.bbox.width * scale,
      region.bbox.height * scale
    );
    if (showDeletedOutlines) {
      targetCtx.strokeStyle = 'rgba(15, 118, 110, 0.55)';
      targetCtx.lineWidth = 1;
      targetCtx.setLineDash([4, 3]);
      targetCtx.strokeRect(
        region.bbox.x * scale + 0.5,
        region.bbox.y * scale + 0.5,
        region.bbox.width * scale - 1,
        region.bbox.height * scale - 1
      );
    }
    targetCtx.restore();
  }

  // 3. User drawings (brush, highlight, solid rect)
  for (const item of edits.drawings) {
    drawSingleItem(targetCtx, item, scale);
  }
}
