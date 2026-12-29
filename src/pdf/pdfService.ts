import * as pdfjsLib from 'pdfjs-dist';
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { BBox, PageMeta, PdfElement } from '../types/editor';
import type { PagePixelSnapshot } from '../utils/geometry';
import { createPagePixelSnapshot } from '../utils/geometry';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const CMAP_URL = './cmaps/';
const STANDARD_FONT_URL = './standard_fonts/';
const META_BATCH_SIZE = 16;
const MAX_CACHED_THUMBS = 150;

export interface LoadedPdf {
  doc: PDFDocumentProxy;
  loadingTask: PDFDocumentLoadingTask;
  /** Lazily reads original PDF bytes from disk/Blob only when exporting (0 MB idle heap cost for File) */
  getSourceBytes: () => Promise<Uint8Array>;
  pages: PageMeta[];
}

export interface CachedThumbnailEntry {
  bitmap: ImageBitmap | HTMLCanvasElement;
  width: number;
  height: number;
  snapshot: PagePixelSnapshot | null;
}

export type SchedulePriority = 'main' | 'extract' | 'thumb';

interface QueuedJob<T> {
  id: number;
  priority: SchedulePriority;
  pageNumber: number;
  signal?: AbortSignal;
  run: (preemptSignal: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function isAbortOrCancelError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  return (
    name === 'RenderingCancelledException' ||
    name === 'AbortError'
  );
}

class PreemptError extends Error {
  constructor() {
    super('Preempted by higher-priority PDF task');
    this.name = 'PreemptError';
  }
}

class PdfDocScheduler {
  private nextId = 1;
  private mainQueue: QueuedJob<unknown>[] = [];
  private extractQueue: QueuedJob<unknown>[] = [];
  private thumbQueue: QueuedJob<unknown>[] = [];
  private activeJob: {
    job: QueuedJob<unknown>;
    preemptController: AbortController;
    wasPreempted: boolean;
  } | null = null;
  private pumping = false;

  readonly thumbCache = new Map<number, CachedThumbnailEntry>();
  readonly inflightExtractions = new Map<number, Promise<PdfElement[]>>();
  activePageNumber = 1;

  enqueue<T>(
    priority: SchedulePriority,
    pageNumber: number,
    run: (preemptSignal: AbortSignal) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    return new Promise<T>((resolve, reject) => {
      const job: QueuedJob<unknown> = {
        id: this.nextId++,
        priority,
        pageNumber,
        signal,
        run: run as (s: AbortSignal) => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
      };

      if (signal) {
        const onAbort = () => {
          this.removeQueued(job);
          if (this.activeJob?.job.id === job.id) {
            this.activeJob.preemptController.abort();
          }
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (priority === 'main') {
        // Cancel any queued stale main render jobs since only the latest main render matters
        while (this.mainQueue.length > 0) {
          const stale = this.mainQueue.shift()!;
          stale.reject(new DOMException('Aborted', 'AbortError'));
        }
        this.mainQueue.push(job);

        // Preempt an in-flight thumbnail job immediately so the main canvas never waits behind thumbnails
        if (this.activeJob && this.activeJob.job.priority === 'thumb') {
          this.activeJob.wasPreempted = true;
          this.activeJob.preemptController.abort();
        }
      } else if (priority === 'extract') {
        this.extractQueue.push(job);
      } else {
        // Order thumbnails closest to activePage first
        this.thumbQueue.push(job);
      }

      void this.pump();
    });
  }

  private removeQueued(target: QueuedJob<unknown>): void {
    const list =
      target.priority === 'main'
        ? this.mainQueue
        : target.priority === 'extract'
          ? this.extractQueue
          : this.thumbQueue;
    const idx = list.indexOf(target);
    if (idx !== -1) list.splice(idx, 1);
  }

  private pickNextJob(): QueuedJob<unknown> | undefined {
    while (this.mainQueue.length > 0) {
      const j = this.mainQueue.shift()!;
      if (!j.signal?.aborted) return j;
    }
    while (this.extractQueue.length > 0) {
      const j = this.extractQueue.shift()!;
      if (!j.signal?.aborted) return j;
    }
    if (this.thumbQueue.length > 0) {
      // Pick visible thumbnail closest to the user's current active page
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < this.thumbQueue.length; i += 1) {
        const item = this.thumbQueue[i];
        if (item.signal?.aborted) continue;
        const dist = Math.abs(item.pageNumber - this.activePageNumber);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      const [picked] = this.thumbQueue.splice(bestIdx, 1);
      if (picked && !picked.signal?.aborted) return picked;
      return this.pickNextJob();
    }
    return undefined;
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.activeJob) return;
    this.pumping = true;

    try {
      while (!this.activeJob) {
        const next = this.pickNextJob();
        if (!next) break;

        const preemptController = new AbortController();
        const activeState = {
          job: next,
          preemptController,
          wasPreempted: false,
        };
        this.activeJob = activeState;

        try {
          const result = await next.run(preemptController.signal);
          this.activeJob = null;
          next.resolve(result);
        } catch (err) {
          this.activeJob = null;
          if (activeState.wasPreempted && !next.signal?.aborted) {
            // Re-queue preempted background thumbnail job transparently
            this.thumbQueue.unshift(next);
          } else {
            next.reject(err);
          }
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  storeThumb(pageNumber: number, entry: CachedThumbnailEntry): void {
    if (this.thumbCache.has(pageNumber)) {
      const old = this.thumbCache.get(pageNumber);
      if (old && old.bitmap !== entry.bitmap && 'close' in old.bitmap) {
        old.bitmap.close();
      }
      this.thumbCache.delete(pageNumber);
    } else if (this.thumbCache.size >= MAX_CACHED_THUMBS) {
      const oldestKey = this.thumbCache.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.thumbCache.get(oldestKey);
        if (evicted && 'close' in evicted.bitmap) {
          evicted.bitmap.close();
        }
        this.thumbCache.delete(oldestKey);
      }
    }
    this.thumbCache.set(pageNumber, entry);
  }

  dispose(): void {
    if (this.activeJob) {
      this.activeJob.preemptController.abort();
      this.activeJob = null;
    }
    for (const q of [this.mainQueue, this.extractQueue, this.thumbQueue]) {
      while (q.length > 0) {
        q.shift()!.reject(new DOMException('Aborted', 'AbortError'));
      }
    }
    for (const entry of this.thumbCache.values()) {
      if ('close' in entry.bitmap) {
        entry.bitmap.close();
      }
    }
    this.thumbCache.clear();
    this.inflightExtractions.clear();
  }
}

const docSchedulers = new WeakMap<PDFDocumentProxy, PdfDocScheduler>();
const canvasRenderTasks = new WeakMap<HTMLCanvasElement, RenderTask>();

function getScheduler(doc: PDFDocumentProxy): PdfDocScheduler {
  let sched = docSchedulers.get(doc);
  if (!sched) {
    sched = new PdfDocScheduler();
    docSchedulers.set(doc, sched);
  }
  return sched;
}

export function setSchedulerActivePage(doc: PDFDocumentProxy, pageNumber: number): void {
  getScheduler(doc).activePageNumber = pageNumber;
}

export function disposePdfResources(doc: PDFDocumentProxy | null): void {
  if (!doc) return;
  const sched = docSchedulers.get(doc);
  sched?.dispose();
}

export function getCachedThumbnail(
  doc: PDFDocumentProxy,
  pageNumber: number
): CachedThumbnailEntry | undefined {
  return getScheduler(doc).thumbCache.get(pageNumber);
}

/**
 * Loads a PDF from a File/Blob or byte buffer without keeping duplicate 77MB+ copies in main-thread RAM.
 * When given a `File` or `Blob`, transfers a single ArrayBuffer straight to PDF.js Worker
 * and re-reads from the OS File handle only at export time.
 */
export async function loadPdfFromSource(
  source: Blob | ArrayBuffer | Uint8Array
): Promise<LoadedPdf> {
  let sourceBlob: Blob;
  let viewerBytes: Uint8Array;

  if (source instanceof Blob) {
    sourceBlob = source;
    const buffer = await source.arrayBuffer();
    viewerBytes = new Uint8Array(buffer);
  } else {
    const raw = source instanceof Uint8Array ? source : new Uint8Array(source);
    const blobCopy = raw.slice();
    sourceBlob = new Blob([blobCopy.buffer], { type: 'application/pdf' });
    viewerBytes = raw.slice();
  }

  const loadingTask = pdfjsLib.getDocument({
    data: viewerBytes,
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONT_URL,
    useSystemFonts: true,
  });

  const doc = await loadingTask.promise;
  const pages: PageMeta[] = new Array(doc.numPages);

  // Fetch page dimensions in bounded parallel batches instead of 1-by-1 serial awaiting
  for (let start = 1; start <= doc.numPages; start += META_BATCH_SIZE) {
    const end = Math.min(doc.numPages, start + META_BATCH_SIZE - 1);
    const batchPromises: Promise<void>[] = [];
    for (let pageNo = start; pageNo <= end; pageNo += 1) {
      batchPromises.push(
        doc.getPage(pageNo).then((page) => {
          const vp = page.getViewport({ scale: 1 });
          pages[pageNo - 1] = {
            pageNumber: pageNo,
            widthPt: vp.width,
            heightPt: vp.height,
            rotation: vp.rotation,
          };
        })
      );
    }
    await Promise.all(batchPromises);
  }

  const getSourceBytes = async (): Promise<Uint8Array> => {
    const buf = await sourceBlob.arrayBuffer();
    return new Uint8Array(buf);
  };

  return { doc, loadingTask, getSourceBytes, pages };
}

/** Backwards-compatible helper for raw bytes callers */
export async function loadPdfFromBytes(source: ArrayBuffer | Uint8Array): Promise<LoadedPdf> {
  return loadPdfFromSource(source);
}

function multiplyAffineInto(
  out: Float64Array,
  outOffset: number,
  m1: ArrayLike<number>,
  m1Offset: number,
  m2: ArrayLike<number>
): void {
  const a1 = m1[m1Offset];
  const b1 = m1[m1Offset + 1];
  const c1 = m1[m1Offset + 2];
  const d1 = m1[m1Offset + 3];
  const e1 = m1[m1Offset + 4];
  const f1 = m1[m1Offset + 5];

  const a2 = m2[0];
  const b2 = m2[1];
  const c2 = m2[2];
  const d2 = m2[3];
  const e2 = m2[4];
  const f2 = m2[5];

  out[outOffset] = a1 * a2 + c1 * b2;
  out[outOffset + 1] = b1 * a2 + d1 * b2;
  out[outOffset + 2] = a1 * c2 + c1 * d2;
  out[outOffset + 3] = b1 * c2 + d1 * d2;
  out[outOffset + 4] = a1 * e2 + c1 * f2 + e1;
  out[outOffset + 5] = b1 * e2 + d1 * f2 + f1;
}

function rectFromUnitSquare(vpTransform: number[], ctm: Float64Array, ctmOffset: number): BBox {
  const a1 = vpTransform[0];
  const b1 = vpTransform[1];
  const c1 = vpTransform[2];
  const d1 = vpTransform[3];
  const e1 = vpTransform[4];
  const f1 = vpTransform[5];

  const a2 = ctm[ctmOffset];
  const b2 = ctm[ctmOffset + 1];
  const c2 = ctm[ctmOffset + 2];
  const d2 = ctm[ctmOffset + 3];
  const e2 = ctm[ctmOffset + 4];
  const f2 = ctm[ctmOffset + 5];

  const fa = a1 * a2 + c1 * b2;
  const fb = b1 * a2 + d1 * b2;
  const fc = a1 * c2 + c1 * d2;
  const fd = b1 * c2 + d1 * d2;
  const fe = a1 * e2 + c1 * f2 + e1;
  const ff = b1 * e2 + d1 * f2 + f1;

  // Four corners of [0,1]x[0,1]: (0,0), (1,0), (0,1), (1,1)
  const x0 = fe;
  const y0 = ff;
  const x1 = fa + fe;
  const y1 = fb + ff;
  const x2 = fc + fe;
  const y2 = fd + ff;
  const x3 = fa + fc + fe;
  const y3 = fb + fd + ff;

  const minX = Math.min(x0, x1, x2, x3);
  const minY = Math.min(y0, y1, y2, y3);
  const maxX = Math.max(x0, x1, x2, x3);
  const maxY = Math.max(y0, y1, y2, y3);

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

function clampToPage(box: BBox, pageW: number, pageH: number): BBox | null {
  const x1 = Math.max(0, Math.min(pageW, box.x));
  const y1 = Math.max(0, Math.min(pageH, box.y));
  const x2 = Math.max(0, Math.min(pageW, box.x + box.width));
  const y2 = Math.max(0, Math.min(pageH, box.y + box.height));
  const width = x2 - x1;
  const height = y2 - y1;
  if (width < 2 || height < 2) return null;
  return { x: x1, y: y1, width, height };
}

function isNearDuplicate(a: BBox, b: BBox): boolean {
  return (
    Math.abs(a.x - b.x) < 1.5 &&
    Math.abs(a.y - b.y) < 1.5 &&
    Math.abs(a.width - b.width) < 1.5 &&
    Math.abs(a.height - b.height) < 1.5
  );
}

async function extractPageElementsRaw(
  doc: PDFDocumentProxy,
  pageNumber: number,
  options?: { cleanupAfter?: boolean }
): Promise<PdfElement[]> {
  const page: PDFPageProxy = await doc.getPage(pageNumber);
  const vp = page.getViewport({ scale: 1 });
  const elements: PdfElement[] = [];

  // 1. Extract text elements via getTextContent
  try {
    const textContent = await page.getTextContent();
    let txtIndex = 0;

    for (const item of textContent.items) {
      if (!('str' in item)) continue;
      const text = item.str;
      if (!text || !text.trim()) continue;

      const tx = pdfjsLib.Util.transform(vp.transform, item.transform);
      const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 10;
      const angle = Math.atan2(tx[1], tx[0]);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);

      const width = item.width > 0 ? item.width : Math.abs(tx[0]) * text.length * 0.5;
      const ascent = fontHeight * 0.88;
      const descent = fontHeight * 0.24;

      const baselineX = tx[4];
      const baselineY = tx[5];

      const p1x = baselineX - sin * -ascent;
      const p1y = baselineY - cos * ascent;
      const p2x = baselineX + cos * width - sin * -ascent;
      const p2y = baselineY + sin * width - cos * ascent;
      const p3x = baselineX - sin * descent;
      const p3y = baselineY + cos * descent;
      const p4x = baselineX + cos * width - sin * descent;
      const p4y = baselineY + sin * width + cos * descent;

      const minX = Math.min(p1x, p2x, p3x, p4x);
      const maxX = Math.max(p1x, p2x, p3x, p4x);
      const minY = Math.min(p1y, p2y, p3y, p4y);
      const maxY = Math.max(p1y, p2y, p3y, p4y);

      const rawBox: BBox = {
        x: minX - 1,
        y: minY - 1,
        width: maxX - minX + 2,
        height: maxY - minY + 2,
      };

      const clamped = clampToPage(rawBox, vp.width, vp.height);
      if (!clamped) continue;

      elements.push({
        id: `txt-${pageNumber}-${txtIndex++}`,
        kind: 'text',
        bbox: clamped,
        label: text.trim().slice(0, 36),
      });
    }
  } catch (err) {
    console.warn(`Text extraction failed on page ${pageNumber}:`, err);
  }

  // 2. Extract embedded images via operator list using zero-allocation flat Float64Array CTM stack
  try {
    const opList = await page.getOperatorList();
    const { OPS } = pdfjsLib;

    let stackCap = 64;
    let ctmStack = new Float64Array(stackCap * 6);
    let depth = 0;
    ctmStack[0] = 1;
    ctmStack[3] = 1;

    const imageBoxes: BBox[] = [];
    const fnArray = opList.fnArray;
    const argsArray = opList.argsArray;

    for (let i = 0, len = fnArray.length; i < len; i += 1) {
      const fn = fnArray[i];

      if (fn === OPS.save) {
        const nextDepth = depth + 1;
        if (nextDepth >= stackCap) {
          stackCap *= 2;
          const grown = new Float64Array(stackCap * 6);
          grown.set(ctmStack);
          ctmStack = grown;
        }
        const srcOff = depth * 6;
        const dstOff = nextDepth * 6;
        ctmStack[dstOff] = ctmStack[srcOff];
        ctmStack[dstOff + 1] = ctmStack[srcOff + 1];
        ctmStack[dstOff + 2] = ctmStack[srcOff + 2];
        ctmStack[dstOff + 3] = ctmStack[srcOff + 3];
        ctmStack[dstOff + 4] = ctmStack[srcOff + 4];
        ctmStack[dstOff + 5] = ctmStack[srcOff + 5];
        depth = nextDepth;
      } else if (fn === OPS.restore) {
        if (depth > 0) {
          depth -= 1;
        } else {
          ctmStack[0] = 1;
          ctmStack[1] = 0;
          ctmStack[2] = 0;
          ctmStack[3] = 1;
          ctmStack[4] = 0;
          ctmStack[5] = 0;
        }
      } else if (fn === OPS.transform) {
        const args = argsArray[i];
        if (Array.isArray(args) && args.length >= 6) {
          const off = depth * 6;
          multiplyAffineInto(ctmStack, off, ctmStack, off, args as number[]);
        }
      } else if (
        fn === OPS.paintImageXObject ||
        fn === OPS.paintInlineImageXObject ||
        fn === OPS.paintImageMaskXObject ||
        fn === OPS.paintImageXObjectRepeat
      ) {
        const raw = rectFromUnitSquare(vp.transform, ctmStack, depth * 6);
        const clamped = clampToPage(raw, vp.width, vp.height);
        if (!clamped || clamped.width < 6 || clamped.height < 6) continue;
        if (!imageBoxes.some((existing) => isNearDuplicate(existing, clamped))) {
          imageBoxes.push(clamped);
        }
      }
    }

    imageBoxes.forEach((bbox, idx) => {
      elements.push({
        id: `img-${pageNumber}-${idx}`,
        kind: 'image',
        bbox,
        label: `图片 (${Math.round(bbox.width)}×${Math.round(bbox.height)})`,
      });
    });
  } catch (err) {
    console.warn(`Image extraction failed on page ${pageNumber}:`, err);
  } finally {
    if (options?.cleanupAfter) {
      page.cleanup();
    }
  }

  return elements;
}

/**
 * Extracts selectable text and image elements on a page.
 * Scheduled behind active main-canvas renders so visual painting is never starved,
 * and deduplicated across concurrent callers.
 */
export async function extractPageElements(
  doc: PDFDocumentProxy,
  pageNumber: number,
  options?: { signal?: AbortSignal; cleanupAfter?: boolean; immediate?: boolean }
): Promise<PdfElement[]> {
  const sched = getScheduler(doc);
  const existing = sched.inflightExtractions.get(pageNumber);
  if (existing) return existing;

  const taskPromise = options?.immediate
    ? extractPageElementsRaw(doc, pageNumber, { cleanupAfter: options.cleanupAfter })
    : sched.enqueue(
        'extract',
        pageNumber,
        () => extractPageElementsRaw(doc, pageNumber, { cleanupAfter: options?.cleanupAfter }),
        options?.signal
      );

  sched.inflightExtractions.set(pageNumber, taskPromise);
  try {
    return await taskPromise;
  } finally {
    if (sched.inflightExtractions.get(pageNumber) === taskPromise) {
      sched.inflightExtractions.delete(pageNumber);
    }
  }
}

export interface RenderPageOptions {
  signal?: AbortSignal;
  priority?: SchedulePriority;
  cleanupAfter?: boolean;
  /** Bypass scheduler queue (used during export offscreen loop) */
  immediate?: boolean;
}

async function renderPdfPageDirect(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number,
  abortSignals: (AbortSignal | undefined)[],
  cleanupAfter = false
): Promise<{ widthPt: number; heightPt: number }> {
  // Cancel any stale render still bound to this canvas
  const prevTask = canvasRenderTasks.get(canvas);
  if (prevTask) {
    prevTask.cancel();
    canvasRenderTasks.delete(canvas);
  }

  for (const sig of abortSignals) {
    if (sig?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
  }

  const page = await doc.getPage(pageNumber);
  const vp = page.getViewport({ scale });
  const baseVp = page.getViewport({ scale: 1 });

  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));

  // Do NOT set willReadFrequently: true here — keep GPU hardware acceleration active!
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法创建 Canvas 2D 上下文');
  }

  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.restore();

  const renderTask = page.render({
    canvasContext: ctx,
    viewport: vp,
    canvas,
  });
  canvasRenderTasks.set(canvas, renderTask);

  const cleanListeners: (() => void)[] = [];
  for (const sig of abortSignals) {
    if (!sig) continue;
    const onAbort = () => renderTask.cancel();
    if (sig.aborted) {
      renderTask.cancel();
    } else {
      sig.addEventListener('abort', onAbort, { once: true });
      cleanListeners.push(() => sig.removeEventListener('abort', onAbort));
    }
  }

  try {
    await renderTask.promise;
    return { widthPt: baseVp.width, heightPt: baseVp.height };
  } finally {
    for (const fn of cleanListeners) fn();
    if (canvasRenderTasks.get(canvas) === renderTask) {
      canvasRenderTasks.delete(canvas);
    }
    if (cleanupAfter) {
      page.cleanup();
    }
  }
}

export async function renderPdfPageToCanvas(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number,
  options?: RenderPageOptions
): Promise<{ widthPt: number; heightPt: number }> {
  if (options?.immediate) {
    return renderPdfPageDirect(
      doc,
      pageNumber,
      canvas,
      scale,
      [options.signal],
      options.cleanupAfter ?? false
    );
  }

  const sched = getScheduler(doc);
  const priority = options?.priority ?? 'main';

  return sched.enqueue(
    priority,
    pageNumber,
    async (preemptSignal) => {
      try {
        return await renderPdfPageDirect(
          doc,
          pageNumber,
          canvas,
          scale,
          [options?.signal, preemptSignal],
          options?.cleanupAfter ?? false
        );
      } catch (err) {
        if (preemptSignal.aborted && !options?.signal?.aborted) {
          throw new PreemptError();
        }
        throw err;
      }
    },
    options?.signal
  );
}

let sharedThumbScratchCanvas: HTMLCanvasElement | null = null;

/**
 * Renders (or retrieves from LRU cache) a thumbnail bitmap for `pageNumber` using a single
 * shared scratch canvas at low background priority, then immediately cleans up PDF.js page memory.
 */
export async function ensureThumbnailBitmap(
  doc: PDFDocumentProxy,
  meta: PageMeta,
  targetPixelWidth: number,
  signal?: AbortSignal
): Promise<CachedThumbnailEntry> {
  const sched = getScheduler(doc);
  const cached = sched.thumbCache.get(meta.pageNumber);
  if (cached) return cached;

  return sched.enqueue(
    'thumb',
    meta.pageNumber,
    async (preemptSignal) => {
      const hit = sched.thumbCache.get(meta.pageNumber);
      if (hit) return hit;

      if (!sharedThumbScratchCanvas) {
        sharedThumbScratchCanvas = document.createElement('canvas');
      }
      const scratch = sharedThumbScratchCanvas;
      const scale = targetPixelWidth / Math.max(1, meta.widthPt);
      const shouldCleanup = meta.pageNumber !== sched.activePageNumber;

      try {
        await renderPdfPageDirect(
          doc,
          meta.pageNumber,
          scratch,
          scale,
          [signal, preemptSignal],
          shouldCleanup
        );
      } catch (err) {
        if (preemptSignal.aborted && !signal?.aborted) {
          throw new PreemptError();
        }
        throw err;
      }

      const w = scratch.width;
      const h = scratch.height;
      const snapshot = createPagePixelSnapshot(scratch, meta.widthPt, meta.heightPt);

      let bitmap: ImageBitmap | HTMLCanvasElement;
      if (typeof createImageBitmap === 'function') {
        bitmap = await createImageBitmap(scratch);
      } else {
        const copy = document.createElement('canvas');
        copy.width = w;
        copy.height = h;
        copy.getContext('2d')?.drawImage(scratch, 0, 0);
        bitmap = copy;
      }

      const entry: CachedThumbnailEntry = { bitmap, width: w, height: h, snapshot };
      sched.storeThumb(meta.pageNumber, entry);
      return entry;
    },
    signal
  );
}

export { isAbortOrCancelError };
