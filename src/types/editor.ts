export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export type ElementKind = 'text' | 'image';

export interface PdfElement {
  id: string;
  kind: ElementKind;
  bbox: BBox;
  /** Preview snippet for text elements */
  label: string;
}

export interface EraseRegion {
  id: string;
  bbox: BBox;
  /** Hex color, or 'auto' to sample surrounding background */
  fill: string;
  /** Shared batch ID when applied across multiple pages */
  batchId?: string;
}

export type DrawingKind = 'brush' | 'highlight' | 'rect';

export interface DrawingItem {
  id: string;
  kind: DrawingKind;
  color: string;
  /** Stroke thickness in PDF points (scale 1) */
  strokeWidth: number;
  opacity: number;
  points?: Point[];
  rect?: BBox;
}

export type EraseFillMode = 'auto' | '#ffffff' | '#111111' | 'custom';

export type ToolMode = 'select' | 'delete-element' | 'erase-region' | 'brush' | 'rect' | 'highlight';

export interface PageEdits {
  deleted: boolean;
  deletedElementIds: string[];
  /** Maps deleted elementId -> batchId for multi-page batch deletions */
  deletedElementBatches?: Record<string, string>;
  erasedRegions: EraseRegion[];
  drawings: DrawingItem[];
}

export type BatchEraseStrategy = 'match-element' | 'erase-region';

export type PageRangePreset =
  | 'all'
  | 'except-first'
  | 'from-current'
  | 'odd'
  | 'even'
  | 'custom';

export type SizeMismatchPolicy = 'skip' | 'force';

export type BatchAnchor =
  | {
      kind: 'element';
      sourcePage: number;
      elements: PdfElement[];
      bbox: BBox;
      eraseFill: string;
    }
  | {
      kind: 'region';
      sourcePage: number;
      regionId: string;
      bbox: BBox;
      fill: string;
    };

export interface BatchEraseOptions {
  strategy: BatchEraseStrategy;
  targetPages: number[];
  includeSourcePageInMatch: boolean;
  sizeMismatchPolicy: SizeMismatchPolicy;
}

export interface PageMeta {
  pageNumber: number; // 1-indexed original PDF page
  widthPt: number;
  heightPt: number;
  rotation: number;
}

export type ExportMode = 'redact-modified' | 'rasterize-all' | 'vector-overlay';

export interface ExportOptions {
  mode: ExportMode;
  dpi: 150 | 220 | 300;
  stripMetadata: boolean;
  fileName: string;
}

export interface RedactionSummary {
  totalPages: number;
  keptPages: number;
  deletedPages: number;
  modifiedPages: number;
  deletedElements: number;
  erasedRegions: number;
  drawings: number;
}

export interface PaintPreset {
  label: string;
  value: string;
}

export const PAINT_PRESETS: PaintPreset[] = [
  { label: '纯黑遮挡', value: '#111111' },
  { label: '纯白擦除', value: '#ffffff' },
  { label: '墨青', value: '#0f766e' },
  { label: '警示红', value: '#dc2626' },
  { label: '标注黄', value: '#eab308' },
  { label: '深蓝', value: '#2563eb' },
];

export const EMPTY_PAGE_EDITS: PageEdits = {
  deleted: false,
  deletedElementIds: [],
  erasedRegions: [],
  drawings: [],
};

export const EMPTY_PDF_ELEMENTS: PdfElement[] = [];

export function hasPageModifications(edits: PageEdits | undefined): boolean {
  if (!edits) return false;
  return (
    edits.deletedElementIds.length > 0 ||
    edits.erasedRegions.length > 0 ||
    edits.drawings.length > 0
  );
}

export function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
