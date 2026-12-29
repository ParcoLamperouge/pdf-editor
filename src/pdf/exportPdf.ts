import { LineCapStyle, PDFDocument, rgb } from 'pdf-lib';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type {
  ExportOptions,
  PageEdits,
  PageMeta,
  PdfElement,
} from '../types/editor';
import { EMPTY_PAGE_EDITS, hasPageModifications } from '../types/editor';
import { hexToRgbNormalized } from '../utils/geometry';
import { renderPageEdits, resolveEraseColor } from './canvasRender';
import { extractPageElements, renderPdfPageToCanvas } from './pdfService';

export interface ExportProgress {
  current: number;
  total: number;
  label: string;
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
  // 0 deg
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

  const exportScale = options.dpi / 72;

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
      const [copied] = await outputPdfDoc.copyPages(sourcePdfDoc, [meta.pageNumber - 1]);
      outputPdfDoc.addPage(copied);
      continue;
    }

    if (shouldRasterize) {
      const offscreen = document.createElement('canvas');
      await renderPdfPageToCanvas(pdfJsDoc, meta.pageNumber, offscreen, exportScale);
      const baseCtx = offscreen.getContext('2d', { willReadFrequently: true });
      if (!baseCtx) {
        throw new Error(`第 ${meta.pageNumber} 页渲染失败`);
      }

      let elements = elementsByPage[meta.pageNumber];
      if (!elements && edits.deletedElementIds.length > 0) {
        elements = await extractPageElements(pdfJsDoc, meta.pageNumber);
      }

      if (isModified) {
        // Clone base image for accurate background sampling before painting over it
        const sampleCanvas = document.createElement('canvas');
        sampleCanvas.width = offscreen.width;
        sampleCanvas.height = offscreen.height;
        const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
        sampleCtx?.drawImage(offscreen, 0, 0);

        renderPageEdits(
          baseCtx,
          sampleCtx,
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
    const [copied] = await outputPdfDoc.copyPages(sourcePdfDoc, [meta.pageNumber - 1]);
    const rawSize = copied.getSize();
    const rot = copied.getRotation().angle;

    let elements = elementsByPage[meta.pageNumber];
    if (!elements && edits.deletedElementIds.length > 0) {
      elements = await extractPageElements(pdfJsDoc, meta.pageNumber);
    }

    // Sample background at 1x if auto fill is used
    let sampleCtx: CanvasRenderingContext2D | null = null;
    let sampleW = 0;
    let sampleH = 0;
    const needsSampling =
      (edits.deletedElementIds.length > 0 && eraseFillDefault === 'auto') ||
      edits.erasedRegions.some((r) => r.fill === 'auto');

    if (needsSampling) {
      const sampleCanvas = document.createElement('canvas');
      await renderPdfPageToCanvas(pdfJsDoc, meta.pageNumber, sampleCanvas, 1);
      sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
      sampleW = sampleCanvas.width;
      sampleH = sampleCanvas.height;
    }

    const drawPdfRect = (x: number, y: number, w: number, h: number, hex: string, opacity = 1) => {
      const p1 = viewportPtToPdfPt(x, y, meta.widthPt, meta.heightPt, rot, rawSize.width, rawSize.height);
      const p2 = viewportPtToPdfPt(x + w, y + h, meta.widthPt, meta.heightPt, rot, rawSize.width, rawSize.height);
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
      const fill = resolveEraseColor(sampleCtx, el.bbox, 1, eraseFillDefault, sampleW, sampleH);
      drawPdfRect(el.bbox.x - 1, el.bbox.y - 1, el.bbox.width + 2, el.bbox.height + 2, fill, 1);
    }

    for (const region of edits.erasedRegions) {
      const fill = resolveEraseColor(sampleCtx, region.bbox, 1, region.fill, sampleW, sampleH);
      drawPdfRect(region.bbox.x, region.bbox.y, region.bbox.width, region.bbox.height, fill, 1);
    }

    for (const item of edits.drawings) {
      if (item.kind === 'rect' && item.rect) {
        drawPdfRect(item.rect.x, item.rect.y, item.rect.width, item.rect.height, item.color, item.opacity);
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

  if (options.stripMetadata) {
    stripPdfMetadata(outputPdfDoc);
  }

  return outputPdfDoc.save({ useObjectStreams: true });
}

export function triggerPdfDownload(bytes: Uint8Array, fileName: string): void {
  const safeName = fileName.toLowerCase().endsWith('.pdf') ? fileName : `${fileName}.pdf`;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}
