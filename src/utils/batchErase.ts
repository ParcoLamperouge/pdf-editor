import type {
  BBox,
  PageMeta,
  PageRangePreset,
  PdfElement,
} from '../types/editor';
import { clampBBox } from './geometry';

const PAGE_SIZE_TOLERANCE_PT = 2;

export function isSamePageSize(a: PageMeta, b: PageMeta): boolean {
  return (
    Math.abs(a.widthPt - b.widthPt) < PAGE_SIZE_TOLERANCE_PT &&
    Math.abs(a.heightPt - b.heightPt) < PAGE_SIZE_TOLERANCE_PT
  );
}

export interface ParsedPageRange {
  pages: number[];
  error: string | null;
}

/**
 * Parses a custom page range expression like "2-5, 8, 10-15" (supports Chinese punctuation).
 */
export function parseCustomPageRange(input: string, totalPages: number): ParsedPageRange {
  const trimmed = input.trim();
  if (!trimmed) {
    return { pages: [], error: '请输入页码范围，例如 2-5, 8' };
  }

  const tokens = trimmed.split(/[,，、;\s]+/).filter(Boolean);
  const pageSet = new Set<number>();

  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-~～—–]\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
        return {
          pages: [],
          error: `页码范围「${token}」超出总页数（1 - ${totalPages}）`,
        };
      }
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      for (let p = lo; p <= hi; p += 1) {
        pageSet.add(p);
      }
      continue;
    }

    if (/^\d+$/.test(token)) {
      const p = Number(token);
      if (p < 1 || p > totalPages) {
        return {
          pages: [],
          error: `第 ${p} 页超出总页数（1 - ${totalPages}）`,
        };
      }
      pageSet.add(p);
      continue;
    }

    return {
      pages: [],
      error: `无法识别页码格式「${token}」，请使用如 2-5, 8`,
    };
  }

  const sorted = Array.from(pageSet).sort((a, b) => a - b);
  return { pages: sorted, error: null };
}

export function resolvePresetPages(
  preset: PageRangePreset,
  totalPages: number,
  sourcePage: number,
  customInput: string
): ParsedPageRange {
  if (preset === 'custom') {
    return parseCustomPageRange(customInput, totalPages);
  }

  const pages: number[] = [];
  for (let p = 1; p <= totalPages; p += 1) {
    if (preset === 'all') pages.push(p);
    else if (preset === 'except-first' && p >= 2) pages.push(p);
    else if (preset === 'from-current' && p >= sourcePage) pages.push(p);
    else if (preset === 'odd' && p % 2 === 1) pages.push(p);
    else if (preset === 'even' && p % 2 === 0) pages.push(p);
  }
  return { pages, error: null };
}

function getOverlap1D(aStart: number, aLen: number, bStart: number, bLen: number): number {
  const start = Math.max(aStart, bStart);
  const end = Math.min(aStart + aLen, bStart + bLen);
  return Math.max(0, end - start);
}

export function getIntersectionArea(a: BBox, b: BBox): number {
  const ox = getOverlap1D(a.x, a.width, b.x, b.width);
  const oy = getOverlap1D(a.y, a.height, b.y, b.height);
  return ox * oy;
}

export function expandBBox(box: BBox, padX: number, padY = padX): BBox {
  return {
    x: box.x - padX,
    y: box.y - padY,
    width: box.width + padX * 2,
    height: box.height + padY * 2,
  };
}

export function getUnionBBox(boxes: BBox[]): BBox {
  if (boxes.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.width > maxX) maxX = b.x + b.width;
    if (b.y + b.height > maxY) maxY = b.y + b.height;
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

/**
 * Hit-tests undeleted PDF elements during an interactive marquee drag in "delete-element" mode.
 * Any intersecting text element is immediately selected; oversized background images are ignored
 * unless the marquee covers at least 25% of the image area.
 */
export function hitTestElementsByMarquee(
  marquee: BBox,
  elements: PdfElement[],
  deletedIds: ReadonlySet<string>
): PdfElement[] {
  if (marquee.width < 1 || marquee.height < 1) return [];
  const marqueeArea = Math.max(1, marquee.width * marquee.height);

  return elements.filter((el) => {
    if (deletedIds.has(el.id)) return false;
    const interArea = getIntersectionArea(marquee, el.bbox);
    if (interArea <= 0) return false;

    if (el.kind === 'text') {
      return true;
    }

    const elArea = Math.max(1, el.bbox.width * el.bbox.height);
    if (elArea > marqueeArea * 2.5 && interArea / elArea < 0.25) {
      return false;
    }
    return true;
  });
}

/**
 * Finds elements on a target page that sit at the same position and share the same kind
 * as a reference element from the source page.
 * Handles left/center/right-aligned headers, footers, page numbers ("1" -> "128"), and logos/stamps.
 */
export function matchElementsByReferenceElement(
  sourceEl: PdfElement,
  candidates: PdfElement[]
): PdfElement[] {
  const src = sourceEl.bbox;
  const srcArea = Math.max(1, src.width * src.height);
  const srcCenterX = src.x + src.width / 2;
  const srcRight = src.x + src.width;

  return candidates.filter((cand) => {
    if (cand.kind !== sourceEl.kind) return false;
    const dst = cand.bbox;
    const dstArea = Math.max(1, dst.width * dst.height);

    if (sourceEl.kind === 'image') {
      const paddedSrc = expandBBox(src, 4, 4);
      const overlapX = getOverlap1D(paddedSrc.x, paddedSrc.width, dst.x, dst.width);
      const overlapY = getOverlap1D(paddedSrc.y, paddedSrc.height, dst.y, dst.height);
      const minW = Math.max(1, Math.min(src.width, dst.width));
      const minH = Math.max(1, Math.min(src.height, dst.height));
      const areaRatio = Math.max(srcArea, dstArea) / Math.min(srcArea, dstArea);

      return overlapX / minW >= 0.6 && overlapY / minH >= 0.6 && areaRatio <= 2.4;
    }

    // Text element matching
    const minH = Math.max(1, Math.min(src.height, dst.height));
    const maxH = Math.max(src.height, dst.height);
    if (maxH / minH > 1.85) return false;

    const paddedSrcY = expandBBox(src, 0, 2.5);
    const overlapY = getOverlap1D(paddedSrcY.y, paddedSrcY.height, dst.y, dst.height);
    if (overlapY / minH < 0.55) return false;

    // Prevent matching an entire body paragraph line against a short corner label/page number
    const maxAllowedWidth = Math.max(src.width * 2.8, src.width + 76);
    if (dst.width > maxAllowedWidth) return false;

    const paddedSrcX = expandBBox(src, 6, 0);
    const overlapX = getOverlap1D(paddedSrcX.x, paddedSrcX.width, dst.x, dst.width);
    if (overlapX <= 0) return false;

    const dstCenterX = dst.x + dst.width / 2;
    const dstRight = dst.x + dst.width;
    const minW = Math.max(1, Math.min(src.width, dst.width));
    const rawOverlapX = getOverlap1D(src.x, src.width, dst.x, dst.width);

    const leftAligned = Math.abs(src.x - dst.x) <= 12;
    const rightAligned = Math.abs(srcRight - dstRight) <= 12;
    const centerAligned = Math.abs(srcCenterX - dstCenterX) <= 14;
    const substantialHorizontalOverlap = rawOverlapX / minW >= 0.5;

    return leftAligned || rightAligned || centerAligned || substantialHorizontalOverlap;
  });
}

/**
 * Finds selectable elements falling inside a user-drawn marquee box on a target page,
 * while ignoring full-page background images that merely underlie the box.
 */
export function matchElementsInRegion(
  regionBBox: BBox,
  candidates: PdfElement[]
): PdfElement[] {
  return candidates.filter((cand) => {
    const box = cand.bbox;
    const elArea = Math.max(1, box.width * box.height);
    const interArea = getIntersectionArea(regionBBox, box);
    if (interArea <= 0) return false;

    if (interArea / elArea >= 0.5) return true;

    // Also include elements whose center is inside the marquee, unless much larger than the marquee
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const centerInside =
      cx >= regionBBox.x &&
      cx <= regionBBox.x + regionBBox.width &&
      cy >= regionBBox.y &&
      cy <= regionBBox.y + regionBBox.height;

    if (!centerInside) return false;
    return box.width <= regionBBox.width * 1.5 && box.height <= regionBBox.height * 1.5;
  });
}

export function buildTargetEraseBBox(
  rawBBox: BBox,
  padPt: number,
  targetMeta: PageMeta
): BBox | null {
  const padded = padPt > 0 ? expandBBox(rawBBox, padPt, padPt) : rawBBox;
  const clamped = clampBBox(padded, targetMeta.widthPt, targetMeta.heightPt);
  if (clamped.width < 2 || clamped.height < 2) return null;
  return clamped;
}

export function isNearSameBBox(a: BBox, b: BBox, tol = 1.5): boolean {
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  );
}
