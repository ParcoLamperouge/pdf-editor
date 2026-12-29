import type { BBox, DrawingItem, Point } from '../types/editor';

export function normalizeRect(start: Point, end: Point): BBox {
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  const width = Math.abs(end.x - start.x);
  const height = Math.abs(end.y - start.y);
  return { x, y, width, height };
}

export function pointInBBox(pt: Point, box: BBox, padding = 0): boolean {
  return (
    pt.x >= box.x - padding &&
    pt.x <= box.x + box.width + padding &&
    pt.y >= box.y - padding &&
    pt.y <= box.y + box.height + padding
  );
}

export function clampBBox(box: BBox, maxW: number, maxH: number): BBox {
  const x1 = Math.max(0, Math.min(maxW, box.x));
  const y1 = Math.max(0, Math.min(maxH, box.y));
  const x2 = Math.max(0, Math.min(maxW, box.x + box.width));
  const y2 = Math.max(0, Math.min(maxH, box.y + box.height));
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
}

function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function hitTestDrawing(pt: Point, drawing: DrawingItem, tolerancePt = 4): boolean {
  if (drawing.kind === 'rect' && drawing.rect) {
    return pointInBBox(pt, drawing.rect, tolerancePt);
  }
  const pts = drawing.points;
  if (!pts || pts.length === 0) return false;
  const threshold = drawing.strokeWidth / 2 + tolerancePt;
  if (pts.length === 1) {
    return Math.hypot(pt.x - pts[0].x, pt.y - pts[0].y) <= threshold;
  }
  for (let i = 1; i < pts.length; i += 1) {
    if (distToSegment(pt, pts[i - 1], pts[i]) <= threshold) {
      return true;
    }
  }
  return false;
}

export function getDrawingBBox(drawing: DrawingItem): BBox | null {
  if (drawing.kind === 'rect' && drawing.rect) {
    return drawing.rect;
  }
  const pts = drawing.points;
  if (!pts || pts.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = drawing.strokeWidth / 2;
  return {
    x: minX - pad,
    y: minY - pad,
    width: Math.max(1, maxX - minX + pad * 2),
    height: Math.max(1, maxY - minY + pad * 2),
  };
}

/**
 * Samples the surrounding pixels around a bounding box on a rendered canvas
 * and returns a median hex background color so erased text blends cleanly.
 */
export function sampleBackgroundColor(
  ctx: CanvasRenderingContext2D,
  bboxPx: BBox,
  canvasWidth: number,
  canvasHeight: number
): string {
  const pad = 3;
  const samples: [number, number, number][] = [];
  const x0 = Math.max(0, Math.floor(bboxPx.x - pad));
  const y0 = Math.max(0, Math.floor(bboxPx.y - pad));
  const x1 = Math.min(canvasWidth - 1, Math.ceil(bboxPx.x + bboxPx.width + pad));
  const y1 = Math.min(canvasHeight - 1, Math.ceil(bboxPx.y + bboxPx.height + pad));

  const coords: [number, number][] = [];
  const stepX = Math.max(1, Math.floor((x1 - x0) / 10));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 6));

  for (let x = x0; x <= x1; x += stepX) {
    coords.push([x, y0], [x, y1]);
  }
  for (let y = y0; y <= y1; y += stepY) {
    coords.push([x0, y], [x1, y]);
  }

  for (const [x, y] of coords) {
    try {
      const data = ctx.getImageData(x, y, 1, 1).data;
      if (data[3] > 200) {
        samples.push([data[0], data[1], data[2]]);
      }
    } catch {
      // Ignore out-of-bounds read
    }
  }

  if (samples.length === 0) return '#ffffff';

  const pickMedian = (idx: 0 | 1 | 2) => {
    const vals = samples.map((s) => s[idx]).sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
  };

  const r = pickMedian(0);
  const g = pickMedian(1);
  const b = pickMedian(2);
  // Only snap virtually pure white so subtle tinted table cards (#f9fafa) blend seamlessly
  if (r >= 253 && g >= 253 && b >= 253) return '#ffffff';
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

export function hexToRgbNormalized(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return { r: 0, g: 0, b: 0 };
  return {
    r: ((num >> 16) & 255) / 255,
    g: ((num >> 8) & 255) / 255,
    b: (num & 255) / 255,
  };
}
