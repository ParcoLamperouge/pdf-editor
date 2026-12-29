import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { BBox, PageMeta, PdfElement } from '../types/editor';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const CMAP_URL = './cmaps/';
const STANDARD_FONT_URL = './standard_fonts/';

export interface LoadedPdf {
  doc: PDFDocumentProxy;
  loadingTask: PDFDocumentLoadingTask;
  bytes: Uint8Array;
  pages: PageMeta[];
}

export async function loadPdfFromBytes(source: ArrayBuffer | Uint8Array): Promise<LoadedPdf> {
  // Always copy bytes so PDF.js worker transfer cannot detach the copy kept for export
  const raw = source instanceof Uint8Array ? source : new Uint8Array(source);
  const exportCopy = raw.slice();
  const viewerCopy = raw.slice();

  const loadingTask = pdfjsLib.getDocument({
    data: viewerCopy,
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONT_URL,
    useSystemFonts: true,
  });

  const doc = await loadingTask.promise;
  const pages: PageMeta[] = [];

  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    pages.push({
      pageNumber: i,
      widthPt: vp.width,
      heightPt: vp.height,
      rotation: vp.rotation,
    });
  }

  return { doc, loadingTask, bytes: exportCopy, pages };
}

function multiplyMatrix(m1: number[], m2: number[]): number[] {
  return pdfjsLib.Util.transform(m1, m2);
}

function applyPointTransform(pt: [number, number], m: number[]): [number, number] {
  const out: [number, number] = [pt[0], pt[1]];
  pdfjsLib.Util.applyTransform(out, m);
  return out;
}

function rectFromUnitSquare(vpTransform: number[], ctm: number[]): BBox {
  const full = multiplyMatrix(vpTransform, ctm);
  const corners = [
    applyPointTransform([0, 0], full),
    applyPointTransform([1, 0], full),
    applyPointTransform([0, 1], full),
    applyPointTransform([1, 1], full),
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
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

export async function extractPageElements(
  doc: PDFDocumentProxy,
  pageNumber: number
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

      // Text width in viewport coordinates
      const width = item.width > 0 ? item.width : Math.abs(tx[0]) * text.length * 0.5;
      // PDF baseline sits roughly ~0.82 down from top of ascender and descender extends ~0.22 below
      const ascent = fontHeight * 0.88;
      const descent = fontHeight * 0.24;

      const baselineX = tx[4];
      const baselineY = tx[5];

      // Build rotated glyph box corners and take axis-aligned bbox
      const p1 = [baselineX - sin * -ascent, baselineY - cos * ascent];
      const p2 = [baselineX + cos * width - sin * -ascent, baselineY + sin * width - cos * ascent];
      const p3 = [baselineX - sin * descent, baselineY + cos * descent];
      const p4 = [baselineX + cos * width - sin * descent, baselineY + sin * width + cos * descent];

      const xs = [p1[0], p2[0], p3[0], p4[0]];
      const ys = [p1[1], p2[1], p3[1], p4[1]];
      const rawBox: BBox = {
        x: Math.min(...xs) - 1,
        y: Math.min(...ys) - 1,
        width: Math.max(...xs) - Math.min(...xs) + 2,
        height: Math.max(...ys) - Math.min(...ys) + 2,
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

  // 2. Extract embedded images via operator list
  try {
    const opList = await page.getOperatorList();
    const { OPS } = pdfjsLib;
    const stateStack: number[][] = [];
    let ctm: number[] = [1, 0, 0, 1, 0, 0];
    const imageBoxes: BBox[] = [];

    for (let i = 0; i < opList.fnArray.length; i += 1) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];

      if (fn === OPS.save) {
        stateStack.push(ctm.slice());
      } else if (fn === OPS.restore) {
        ctm = stateStack.pop() ?? [1, 0, 0, 1, 0, 0];
      } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
        ctm = multiplyMatrix(ctm, args as number[]);
      } else if (
        fn === OPS.paintImageXObject ||
        fn === OPS.paintInlineImageXObject ||
        fn === OPS.paintImageMaskXObject ||
        fn === OPS.paintImageXObjectRepeat
      ) {
        const raw = rectFromUnitSquare(vp.transform, ctm);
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
  }

  return elements;
}

export async function renderPdfPageToCanvas(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number
): Promise<{ widthPt: number; heightPt: number }> {
  const page = await doc.getPage(pageNumber);
  const vp = page.getViewport({ scale });
  const baseVp = page.getViewport({ scale: 1 });

  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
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

  await renderTask.promise;
  return { widthPt: baseVp.width, heightPt: baseVp.height };
}
