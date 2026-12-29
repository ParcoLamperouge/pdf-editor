import { LineCapStyle, PDFDocument, rgb } from 'pdf-lib';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type {
  ExportOptions,
  PageEdits,
  PageMeta,
  PdfElement,
} from '../types/editor';
import { EMPTY_PAGE_EDITS, hasPageModifications } from '../types/editor';
import { createPagePixelSnapshot, hexToRgbNormalized } from '../utils/geometry';
import { renderPageEdits, resolveEraseColor } from './canvasRender';
import { extractPageElements, renderPdfPageToCanvas } from './pdfService';

export interface ExportProgress {
  current: number;
  total: number;
  label: string;
}

/** Max pixels per rasterized export page (~36 MP, <= 10800px edge) to prevent browser canvas OOM on ARCH D/E blueprints */
const MAX_EXPORT_PIXELS = 36_000_000;
const MAX_EXPORT_EDGE = 10_800;

function computeSafeExportScale(meta: PageMeta, desiredScale: number): number {
  const areaPt = Math.max(1, meta.widthPt * meta.heightPt);
  const maxByArea = Math.sqrt(MAX_EXPORT_PIXELS / areaPt);
  const maxByEdge = MAX_EXPORT_EDGE / Math.max(1, meta.widthPt, meta.heightPt);
  return Math.max(0.5, Math.min(desiredScale, maxByArea, maxByEdge));
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) {
          reject(new Error('导出图片编码失败'));
          return;
        }
        const buffer = await blob.arrayBuffer();
        resolve(new Uint8Array(buffer));
      },
      'image/png'
    );
  });
}

function stripPdfMetadata(pdfDoc: PDFDocument): void {
  pdfDoc.setTitle('');
  pdfDoc.setAuthor('');
  pdfDoc.setSubject('');
  pdfDoc.setKeywords([]);
  pdfDoc.setProducer('');
  pdfDoc.setCreator('');
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

/**
 * Converts a viewport-space top-left point (scale=1) to raw pdf-lib page coordinates.
 */
function viewportPtToPdfPt(
  x: number,
  y: number,
  vpWidth: number,
  vpHeight: number,
  rotation: number,
  rawWidth: number,
  rawHeight: number
): { x: number; y: number } {
  const rot = ((rotation % 360) + 360) % 360;
  if (rot === 90) {
    return { x: y, y: x };
  }
  if (rot === 180) {
    return { x: rawWidth - x, y };
  }
  if (rot === 270) {
    return { x: rawWidth - y, y: rawHeight - x };
  }
  void vpWidth;
  return { x, y: vpHeight - y };
}

export async function exportRedactedPdf(params: {
  sourceBytes: Uint8Array;
  pdfJsDoc: PDFDocumentProxy;
  pages: PageMeta[];
  editsByPage: Record<number, PageEdits>;
  elementsByPage: Record<number, PdfElement[]>;
  eraseFillDefault: string;
  options: ExportOptions;
  onProgress?: (progress: ExportProgress) => void;
}): Promise<Uint8Array> {
  const {
    sourceBytes,
    pdfJsDoc,
    pages,
    editsByPage,
    elementsByPage,
    eraseFillDefault,
    options,
    onProgress,
  } = params;

  const keptPages = pages.filter((p) => !editsByPage[p.pageNumber]?.deleted);
  if (keptPages.length === 0) {
    throw new Error('不能导出空白 PDF：请至少保留一页。');
  }

  const sourcePdfDoc = await PDFDocument.load(sourceBytes, { ignoreEncryption: true });
  const outputPdfDoc = await PDFDocument.create();

  const desiredScale = options.dpi / 72;

  // Batch-copy all non-rasterized source pages in ONE `copyPages` call so pdf-lib deduplicates
  // shared XObjects, fonts, and color spaces instead of bloating output size by 2-3x!
  const sourceIndicesToCopy: number[] = [];
  for (let i = 0; i < keptPages.length; i += 1) {
    const meta = keptPages[i];
    const edits = editsByPage[meta.pageNumber] ?? EMPTY_PAGE_EDITS;
    const isModified = hasPageModifications(edits);
    const shouldRasterize =
      options.mode === 'rasterize-all' ||
      (options.mode === 'redact-modified' && isModified);

    if (!shouldRasterize) {
      sourceIndicesToCopy.push(meta.pageNumber - 1);
    }
  }

  const copiedPagesPool =
    sourceIndicesToCopy.length > 0
      ? await outputPdfDoc.copyPages(sourcePdfDoc, sourceIndicesToCopy)
      : [];
  let copiedCursor = 0;

  // Reuse a single offscreen canvas across rasterized pages and release its backing store when done
  const offscreen = document.createElement('canvas');

  try {
    for (let i = 0; i < keptPages.length; i += 1) {
      const meta = keptPages[i];
      const edits = editsByPage[meta.pageNumber] ?? EMPTY_PAGE_EDITS;
      const isModified = hasPageModifications(edits);

      onProgress?.({
        current: i + 1,
        total: keptPages.length,
        label: `正在处理第 ${i + 1} / ${keptPages.length} 页（原第 ${meta.pageNumber} 页）`,
      });

      const shouldRasterize =
        options.mode === 'rasterize-all' ||
        (options.mode === 'redact-modified' && isModified);

      if (!shouldRasterize && !isModified) {
        outputPdfDoc.addPage(copiedPagesPool[copiedCursor++]);
        continue;
      }

      await yieldToUi();

      if (shouldRasterize) {
        const exportScale = computeSafeExportScale(meta, desiredScale);
        await renderPdfPageToCanvas(pdfJsDoc, meta.pageNumber, offscreen, exportScale, {
          immediate: true,
          cleanupAfter: true,
        });
        const baseCtx = offscreen.getContext('2d');
        if (!baseCtx) {
          throw new Error(`第 ${meta.pageNumber} 页渲染失败`);
        }

        let elements = elementsByPage[meta.pageNumber];
        if (!elements && edits.deletedElementIds.length > 0) {
          elements = await extractPageElements(pdfJsDoc, meta.pageNumber, {
            immediate: true,
            cleanupAfter: true,
          });
        }

        if (isModified) {
          // Downscaled 1.4MB memory pixel snapshot replaces a 300MB+ duplicate full-res sampleCanvas
          const snapshot = createPagePixelSnapshot(offscreen, meta.widthPt, meta.heightPt);

          renderPageEdits(
            baseCtx,
            snapshot,
            elements ?? [],
            edits,
            exportScale,
            offscreen.width,
            offscreen.height,
            {
              showDeletedOutlines: false,
              defaultEraseFill: eraseFillDefault,
            }
          );
        }

        const pngBytes = await canvasToPngBytes(offscreen);
        const embedded = await outputPdfDoc.embedPng(pngBytes);
        const page = outputPdfDoc.addPage([meta.widthPt, meta.heightPt]);
        page.drawImage(embedded, {
          x: 0,
          y: 0,
          width: meta.widthPt,
          height: meta.heightPt,
        });
        continue;
      }

      // Vector-overlay mode (visual cover only — warned in UI)
      const copied = copiedPagesPool[copiedCursor++];
      const rawSize = copied.getSize();
      const rot = copied.getRotation().angle;

      let elements = elementsByPage[meta.pageNumber];
      if (!elements && edits.deletedElementIds.length > 0) {
        elements = await extractPageElements(pdfJsDoc, meta.pageNumber, {
          immediate: true,
          cleanupAfter: true,
        });
      }

      let snapshot = null;
      let sampleW = 0;
      let sampleH = 0;
      const needsSampling =
        (edits.deletedElementIds.length > 0 && eraseFillDefault === 'auto') ||
        edits.erasedRegions.some((r) => r.fill === 'auto');

      if (needsSampling) {
        const sampleScale = Math.min(1, 768 / Math.max(1, meta.widthPt, meta.heightPt));
        await renderPdfPageToCanvas(pdfJsDoc, meta.pageNumber, offscreen, sampleScale, {
          immediate: true,
          cleanupAfter: true,
        });
        snapshot = createPagePixelSnapshot(offscreen, meta.widthPt, meta.heightPt);
        sampleW = offscreen.width;
        sampleH = offscreen.height;
      }

      const drawPdfRect = (
        x: number,
        y: number,
        w: number,
        h: number,
        hex: string,
        opacity = 1
      ) => {
        const p1 = viewportPtToPdfPt(
          x,
          y,
          meta.widthPt,
          meta.heightPt,
          rot,
          rawSize.width,
          rawSize.height
        );
        const p2 = viewportPtToPdfPt(
          x + w,
          y + h,
          meta.widthPt,
          meta.heightPt,
          rot,
          rawSize.width,
          rawSize.height
        );
        const minX = Math.min(p1.x, p2.x);
        const minY = Math.min(p1.y, p2.y);
        const c = hexToRgbNormalized(hex);
        copied.drawRectangle({
          x: minX,
          y: minY,
          width: Math.abs(p2.x - p1.x),
          height: Math.abs(p2.y - p1.y),
          color: rgb(c.r, c.g, c.b),
          opacity,
        });
      };

      const deletedSet = new Set(edits.deletedElementIds);
      for (const el of elements ?? []) {
        if (!deletedSet.has(el.id)) continue;
        const fill = resolveEraseColor(
          snapshot,
          el.bbox,
          1,
          eraseFillDefault,
          sampleW,
          sampleH,
          el.id
        );
        drawPdfRect(el.bbox.x - 1, el.bbox.y - 1, el.bbox.width + 2, el.bbox.height + 2, fill, 1);
      }

      for (const region of edits.erasedRegions) {
        const fill = resolveEraseColor(
          snapshot,
          region.bbox,
          1,
          region.fill,
          sampleW,
          sampleH,
          region.id
        );
        drawPdfRect(region.bbox.x, region.bbox.y, region.bbox.width, region.bbox.height, fill, 1);
      }

      for (const item of edits.drawings) {
        if (item.kind === 'rect' && item.rect) {
          drawPdfRect(
            item.rect.x,
            item.rect.y,
            item.rect.width,
            item.rect.height,
            item.color,
            item.opacity
          );
        } else if (item.points && item.points.length >= 2) {
          const c = hexToRgbNormalized(item.color);
          for (let idx = 1; idx < item.points.length; idx += 1) {
            const s = viewportPtToPdfPt(
              item.points[idx - 1].x,
              item.points[idx - 1].y,
              meta.widthPt,
              meta.heightPt,
              rot,
              rawSize.width,
              rawSize.height
            );
            const e = viewportPtToPdfPt(
              item.points[idx].x,
              item.points[idx].y,
              meta.widthPt,
              meta.heightPt,
              rot,
              rawSize.width,
              rawSize.height
            );
            copied.drawLine({
              start: s,
              end: e,
              thickness: item.strokeWidth,
              color: rgb(c.r, c.g, c.b),
              opacity: item.opacity,
              lineCap: LineCapStyle.Round,
            });
          }
        }
      }

      outputPdfDoc.addPage(copied);
    }
  } finally {
    offscreen.width = 0;
    offscreen.height = 0;
  }

  if (options.stripMetadata) {
    stripPdfMetadata(outputPdfDoc);
  }

  return outputPdfDoc.save({ useObjectStreams: true });
}

export function triggerPdfDownload(bytes: Uint8Array, fileName: string): void {
  const safeName = fileName.toLowerCase().endsWith('.pdf') ? fileName : `${fileName}.pdf`;
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}
