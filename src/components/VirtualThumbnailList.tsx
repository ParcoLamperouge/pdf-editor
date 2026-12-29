import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { PageEdits, PageMeta, PdfElement } from '../types/editor';
import { EMPTY_PAGE_EDITS, EMPTY_PDF_ELEMENTS } from '../types/editor';
import { PageThumbnail } from './PageThumbnail';

interface VirtualThumbnailListProps {
  doc: PDFDocumentProxy;
  pages: PageMeta[];
  editsByPage: Record<number, PageEdits>;
  elementsByPage: Record<number, PdfElement[]>;
  activePage: number;
  eraseFillDefault: string;
  onSelectPage: (pageNumber: number) => void;
  onToggleDeletePage: (pageNumber: number) => void;
}

const LIST_PADDING_PX = 12; // --space-md
const ITEM_GAP_PX = 12; // --space-md
const ITEM_CHROME_HEIGHT_PX = 46; // borders + padding + meta row
const DEFAULT_WRAP_WIDTH_PX = 164;
const OVERSCAN_PX = 520;

function lowerBound(arr: Float64Array, target: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export const VirtualThumbnailList: React.FC<VirtualThumbnailListProps> = ({
  doc,
  pages,
  editsByPage,
  elementsByPage,
  activePage,
  eraseFillDefault,
  onSelectPage,
  onToggleDeletePage,
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(800);
  const [innerWrapWidth, setInnerWrapWidth] = useState(DEFAULT_WRAP_WIDTH_PX);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return undefined;

    const updateMeasure = () => {
      setViewportHeight(el.clientHeight || 800);
      // clientWidth minus list horizontal padding (24px) and item horizontal chrome (14px)
      const wrapW = Math.max(96, el.clientWidth - LIST_PADDING_PX * 2 - 14);
      setInnerWrapWidth(wrapW);
    };

    updateMeasure();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateMeasure);
      ro.observe(el);
    }

    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        setScrollTop(el.scrollTop);
      });
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, []);

  // Reset scroll position when switching to a newly opened PDF document
  useEffect(() => {
    const el = scrollerRef.current;
    if (el) {
      el.scrollTop = 0;
      setScrollTop(0);
    }
  }, [doc]);

  // Prefix-sum vertical layout so variable-aspect-ratio PDFs scroll accurately in O(log N)
  const layout = useMemo(() => {
    const n = pages.length;
    const tops = new Float64Array(n);
    const heights = new Float64Array(n);
    let cursor = 0;

    for (let i = 0; i < n; i += 1) {
      const m = pages[i];
      const aspect = m.heightPt / Math.max(1, m.widthPt);
      const wrapH = Math.round(innerWrapWidth * aspect) + 2;
      const itemH = wrapH + ITEM_CHROME_HEIGHT_PX;
      tops[i] = cursor;
      heights[i] = itemH;
      cursor += itemH + (i < n - 1 ? ITEM_GAP_PX : 0);
    }

    return { tops, heights, totalHeight: cursor };
  }, [pages, innerWrapWidth]);

  // Keep active page scrolled into view when navigating via keyboard (PageUp / PageDown)
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || activePage < 1 || activePage > pages.length) return;
    const idx = activePage - 1;
    const itemTop = layout.tops[idx];
    const itemBottom = itemTop + layout.heights[idx];
    const viewTop = el.scrollTop;
    const viewBottom = viewTop + el.clientHeight - LIST_PADDING_PX * 2;

    if (itemTop < viewTop) {
      el.scrollTop = Math.max(0, itemTop - ITEM_GAP_PX);
    } else if (itemBottom > viewBottom) {
      el.scrollTop = Math.max(0, itemBottom - el.clientHeight + LIST_PADDING_PX * 2 + ITEM_GAP_PX);
    }
  }, [activePage, pages.length, layout]);

  const { startIdx, endIdx, topSpacerPx, bottomSpacerPx } = useMemo(() => {
    const n = pages.length;
    if (n === 0) {
      return { startIdx: 0, endIdx: -1, topSpacerPx: 0, bottomSpacerPx: 0 };
    }

    const minY = Math.max(0, scrollTop - OVERSCAN_PX);
    const maxY = scrollTop + viewportHeight + OVERSCAN_PX;

    let s = lowerBound(layout.tops, minY);
    if (s > 0 && layout.tops[s - 1] + layout.heights[s - 1] >= minY) {
      s -= 1;
    }
    s = Math.max(0, Math.min(n - 1, s));

    let e = lowerBound(layout.tops, maxY);
    e = Math.max(s, Math.min(n - 1, e));

    const topPx = layout.tops[s];
    const endBottom = layout.tops[e] + layout.heights[e];
    const bottomPx = Math.max(0, layout.totalHeight - endBottom);

    return {
      startIdx: s,
      endIdx: e,
      topSpacerPx: topPx,
      bottomSpacerPx: bottomPx,
    };
  }, [pages.length, scrollTop, viewportHeight, layout]);

  const visibleSlice = useMemo(
    () => (endIdx >= startIdx ? pages.slice(startIdx, endIdx + 1) : []),
    [pages, startIdx, endIdx]
  );

  return (
    <div ref={scrollerRef} className="thumb-list">
      <div
        className="thumb-virtual-track"
        style={{
          paddingBlockStart: `${topSpacerPx}px`,
          paddingBlockEnd: `${bottomSpacerPx}px`,
        }}
      >
        {visibleSlice.map((meta) => (
          <PageThumbnail
            key={meta.pageNumber}
            doc={doc}
            meta={meta}
            edits={editsByPage[meta.pageNumber] ?? EMPTY_PAGE_EDITS}
            elements={elementsByPage[meta.pageNumber] ?? EMPTY_PDF_ELEMENTS}
            isActive={meta.pageNumber === activePage}
            eraseFillDefault={eraseFillDefault}
            onSelectPage={onSelectPage}
            onToggleDeletePage={onToggleDeletePage}
          />
        ))}
      </div>
    </div>
  );
};
