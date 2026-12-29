import type { BBox, PdfElement, Point } from '../types/editor';
import { getIntersectionArea, expandBBox } from './batchErase';
import { pointInBBox } from './geometry';

const DEFAULT_GRID_DIVS = 24;

/**
 * Uniform 2D spatial grid for O(1) point hit-testing and fast marquee queries
 * on pages with thousands of text and image elements.
 */
export class ElementSpatialIndex {
  private readonly cols: number;
  private readonly rows: number;
  private readonly invCellW: number;
  private readonly invCellH: number;
  private readonly cells: number[][];
  private readonly elements: PdfElement[];
  private readonly seenStamp: Int32Array;
  private stampCounter = 1;

  constructor(
    elements: PdfElement[],
    pageWidthPt: number,
    pageHeightPt: number,
    divs = DEFAULT_GRID_DIVS
  ) {
    this.elements = elements;
    this.cols = Math.max(1, divs);
    this.rows = Math.max(1, divs);
    this.invCellW = this.cols / Math.max(1, pageWidthPt);
    this.invCellH = this.rows / Math.max(1, pageHeightPt);
    this.cells = Array.from({ length: this.cols * this.rows }, () => []);
    this.seenStamp = new Int32Array(elements.length);

    for (let idx = 0; idx < elements.length; idx += 1) {
      const box = elements[idx].bbox;
      const c0 = this.clampCol(Math.floor(box.x * this.invCellW));
      const c1 = this.clampCol(Math.floor((box.x + box.width) * this.invCellW));
      const r0 = this.clampRow(Math.floor(box.y * this.invCellH));
      const r1 = this.clampRow(Math.floor((box.y + box.height) * this.invCellH));

      for (let r = r0; r <= r1; r += 1) {
        const rowOffset = r * this.cols;
        for (let c = c0; c <= c1; c += 1) {
          this.cells[rowOffset + c].push(idx);
        }
      }
    }
  }

  private clampCol(c: number): number {
    return c < 0 ? 0 : c >= this.cols ? this.cols - 1 : c;
  }

  private clampRow(r: number): number {
    return r < 0 ? 0 : r >= this.rows ? this.rows - 1 : r;
  }

  private nextStamp(): number {
    this.stampCounter += 1;
    if (this.stampCounter >= 0x7ffffff0) {
      this.seenStamp.fill(0);
      this.stampCounter = 1;
    }
    return this.stampCounter;
  }

  queryPoint(pt: Point, paddingPt = 0): PdfElement[] {
    if (this.elements.length === 0) return [];
    const c0 = this.clampCol(Math.floor((pt.x - paddingPt) * this.invCellW));
    const c1 = this.clampCol(Math.floor((pt.x + paddingPt) * this.invCellW));
    const r0 = this.clampRow(Math.floor((pt.y - paddingPt) * this.invCellH));
    const r1 = this.clampRow(Math.floor((pt.y + paddingPt) * this.invCellH));

    const stamp = this.nextStamp();
    const hits: PdfElement[] = [];

    for (let r = r0; r <= r1; r += 1) {
      const rowOffset = r * this.cols;
      for (let c = c0; c <= c1; c += 1) {
        const bucket = this.cells[rowOffset + c];
        for (let i = 0; i < bucket.length; i += 1) {
          const elIdx = bucket[i];
          if (this.seenStamp[elIdx] === stamp) continue;
          this.seenStamp[elIdx] = stamp;
          const el = this.elements[elIdx];
          if (pointInBBox(pt, el.bbox, paddingPt)) {
            hits.push(el);
          }
        }
      }
    }

    return hits;
  }

  queryMarquee(marquee: BBox, deletedIds: ReadonlySet<string>): PdfElement[] {
    if (this.elements.length === 0 || marquee.width < 1 || marquee.height < 1) {
      return [];
    }
    const searchBox = expandBBox(marquee, 0.5, 0.5);
    const c0 = this.clampCol(Math.floor(searchBox.x * this.invCellW));
    const c1 = this.clampCol(Math.floor((searchBox.x + searchBox.width) * this.invCellW));
    const r0 = this.clampRow(Math.floor(searchBox.y * this.invCellH));
    const r1 = this.clampRow(Math.floor((searchBox.y + searchBox.height) * this.invCellH));

    const stamp = this.nextStamp();
    const marqueeArea = Math.max(1, marquee.width * marquee.height);
    const hits: PdfElement[] = [];

    for (let r = r0; r <= r1; r += 1) {
      const rowOffset = r * this.cols;
      for (let c = c0; c <= c1; c += 1) {
        const bucket = this.cells[rowOffset + c];
        for (let i = 0; i < bucket.length; i += 1) {
          const elIdx = bucket[i];
          if (this.seenStamp[elIdx] === stamp) continue;
          this.seenStamp[elIdx] = stamp;

          const el = this.elements[elIdx];
          if (deletedIds.has(el.id)) continue;

          const interArea = getIntersectionArea(marquee, el.bbox);
          if (interArea <= 0) continue;

          if (el.kind === 'text') {
            hits.push(el);
            continue;
          }

          const elArea = Math.max(1, el.bbox.width * el.bbox.height);
          if (elArea > marqueeArea * 2.5 && interArea / elArea < 0.25) {
            continue;
          }
          hits.push(el);
        }
      }
    }

    return hits;
  }
}
