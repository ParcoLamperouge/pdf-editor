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
 * Downscaled in-memory RGBA pixel buffer captured via a single `getImageData` call
 * per rendered page. Eliminates thousands of synchronous 1x1 `getImageData` calls
 * during interactive redraws while keeping visible canvases GPU-accelerated.
 */
export interface PagePixelSnapshot {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly colorCache: Map<string, string>;
}

let sharedSamplerCanvas: HTMLCanvasElement | null = null;
let sharedSamplerCtx: CanvasRenderingContext2D | null = null;

const MAX_SNAPSHOT_LONG_EDGE = 768;

export function createPagePixelSnapshot(
  sourceCanvas: HTMLCanvasElement,
  pageWidthPt: number,
  pageHeightPt: number
): PagePixelSnapshot | null {
  if (sourceCanvas.width <= 0 || sourceCanvas.height <= 0) return null;

  const maxSide = Math.max(sourceCanvas.width, sourceCanvas.height);
  const downRatio = maxSide > MAX_SNAPSHOT_LONG_EDGE ? MAX_SNAPSHOT_LONG_EDGE / maxSide : 1;
  const snapW = Math.max(1, Math.round(sourceCanvas.width * downRatio));
  const snapH = Math.max(1, Math.round(sourceCanvas.height * downRatio));

  if (!sharedSamplerCanvas) {
    sharedSamplerCanvas = document.createElement('canvas');
    sharedSamplerCtx = sharedSamplerCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!sharedSamplerCanvas || !sharedSamplerCtx) return null;

  if (sharedSamplerCanvas.width !== snapW || sharedSamplerCanvas.height !== snapH) {
    sharedSamplerCanvas.width = snapW;
    sharedSamplerCanvas.height = snapH;
  }

  sharedSamplerCtx.clearRect(0, 0, snapW, snapH);
  sharedSamplerCtx.drawImage(sourceCanvas, 0, 0, snapW, snapH);
  const imgData = sharedSamplerCtx.getImageData(0, 0, snapW, snapH);

  return {
    data: imgData.data,
    width: snapW,
    height: snapH,
    scaleX: snapW / Math.max(1, pageWidthPt),
    scaleY: snapH / Math.max(1, pageHeightPt),
    colorCache: new Map<string, string>(),
  };
}

function medianChannel(samples: number[], channelOffset: 0 | 1 | 2, count: number): number {
  const vals = new Array<number>(count);
  for (let i = 0; i < count; i += 1) {
    vals[i] = samples[i * 3 + channelOffset];
  }
  vals.sort((a, b) => a - b);
  return vals[Math.floor(count / 2)];
}

function formatRgbHex(r: number, g: number, b: number): string {
  // Only snap virtually pure white so subtle tinted table cards (#f9fafa) blend seamlessly
  if (r >= 253 && g >= 253 && b >= 253) return '#ffffff';
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Fast O(1) in-memory background color sampler with memoization by element/region key.
 */
export function sampleBackgroundFromSnapshot(
  snapshot: PagePixelSnapshot,
  bboxPt: BBox,
  cacheKey?: string
): string {
  const key =
    cacheKey ??
    `${Math.round(bboxPt.x * 2)},${Math.round(bboxPt.y * 2)},${Math.round(bboxPt.width * 2)},${Math.round(bboxPt.height * 2)}`;
  const cached = snapshot.colorCache.get(key);
  if (cached !== undefined) return cached;

  const { data, width, height, scaleX, scaleY } = snapshot;
  const padX = Math.max(1, Math.round(3 * scaleX));
  const padY = Math.max(1, Math.round(3 * scaleY));

  const x0 = Math.max(0, Math.floor(bboxPt.x * scaleX - padX));
  const y0 = Math.max(0, Math.floor(bboxPt.y * scaleY - padY));
  const x1 = Math.min(width - 1, Math.ceil((bboxPt.x + bboxPt.width) * scaleX + padX));
  const y1 = Math.min(height - 1, Math.ceil((bboxPt.y + bboxPt.height) * scaleY + padY));

  const stepX = Math.max(1, Math.floor((x1 - x0) / 10));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 6));

  // Packed RGB triples [r0, g0, b0, r1, g1, b1, ...]
  const samples: number[] = [];
  const pushPixel = (px: number, py: number) => {
    const off = (py * width + px) * 4;
    if (data[off + 3] > 200) {
      samples.push(data[off], data[off + 1], data[off + 2]);
    }
  };

  for (let x = x0; x <= x1; x += stepX) {
    pushPixel(x, y0);
    pushPixel(x, y1);
  }
  for (let y = y0; y <= y1; y += stepY) {
    pushPixel(x0, y);
    pushPixel(x1, y);
  }

  const count = samples.length / 3;
  const hex =
    count === 0
      ? '#ffffff'
      : formatRgbHex(
          medianChannel(samples, 0, count),
          medianChannel(samples, 1, count),
          medianChannel(samples, 2, count)
        );

  snapshot.colorCache.set(key, hex);
  return hex;
}

/**
 * Fallback sampler when only a raw CanvasRenderingContext2D is provided.
 * Reads the bounding ring via a single sub-rect `getImageData` instead of 36 1x1 calls.
 */
export function sampleBackgroundColor(
  ctx: CanvasRenderingContext2D,
  bboxPx: BBox,
  canvasWidth: number,
  canvasHeight: number
): string {
  const pad = 3;
  const x0 = Math.max(0, Math.floor(bboxPx.x - pad));
  const y0 = Math.max(0, Math.floor(bboxPx.y - pad));
  const x1 = Math.min(canvasWidth - 1, Math.ceil(bboxPx.x + bboxPx.width + pad));
  const y1 = Math.min(canvasHeight - 1, Math.ceil(bboxPx.y + bboxPx.height + pad));
  const rw = x1 - x0 + 1;
  const rh = y1 - y0 + 1;
  if (rw <= 0 || rh <= 0) return '#ffffff';

  try {
    const { data } = ctx.getImageData(x0, y0, rw, rh);
    const stepX = Math.max(1, Math.floor((rw - 1) / 10));
    const stepY = Math.max(1, Math.floor((rh - 1) / 6));
    const samples: number[] = [];
    const pushLocal = (lx: number, ly: number) => {
      const off = (ly * rw + lx) * 4;
      if (data[off + 3] > 200) {
        samples.push(data[off], data[off + 1], data[off + 2]);
      }
    };
    for (let lx = 0; lx < rw; lx += stepX) {
      pushLocal(lx, 0);
      pushLocal(lx, rh - 1);
    }
    for (let ly = 0; ly < rh; ly += stepY) {
      pushLocal(0, ly);
      pushLocal(rw - 1, ly);
    }
    const count = samples.length / 3;
    if (count === 0) return '#ffffff';
    return formatRgbHex(
      medianChannel(samples, 0, count),
      medianChannel(samples, 1, count),
      medianChannel(samples, 2, count)
    );
  } catch {
    return '#ffffff';
  }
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
