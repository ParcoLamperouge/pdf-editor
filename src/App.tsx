import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Eraser,
  Eye,
  FilePlus2,
  Highlighter,
  Layers,
  Maximize2,
  Minus,
  MousePointer2,
  Paintbrush,
  Plus,
  Redo2,
  RotateCcw,
  Scan,
  ShieldCheck,
  Square,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { BatchProgress } from './components/BatchEraseDialog';
import { BatchEraseDialog } from './components/BatchEraseDialog';
import { ExportDialog } from './components/ExportDialog';
import { PdfWorkspaceCanvas } from './components/PdfWorkspaceCanvas';
import { VirtualThumbnailList } from './components/VirtualThumbnailList';
import { WelcomeScreen } from './components/WelcomeScreen';
import type { ExportProgress } from './pdf/exportPdf';
import { exportRedactedPdf, triggerPdfDownload } from './pdf/exportPdf';
import {
  disposePdfResources,
  extractPageElements,
  isAbortOrCancelError,
  loadPdfFromSource,
  setSchedulerActivePage,
} from './pdf/pdfService';
import { generateSamplePdf } from './pdf/samplePdf';
import type {
  BatchAnchor,
  BatchEraseOptions,
  DrawingItem,
  EraseFillMode,
  EraseRegion,
  ExportOptions,
  PageEdits,
  PageMeta,
  PdfElement,
  RedactionSummary,
  ToolMode,
} from './types/editor';
import {
  EMPTY_PAGE_EDITS,
  EMPTY_PDF_ELEMENTS,
  PAINT_PRESETS,
  createId,
  hasPageModifications,
} from './types/editor';
import {
  buildTargetEraseBBox,
  getUnionBBox,
  isNearSameBBox,
  matchElementsByReferenceElement,
  matchElementsInRegion,
} from './utils/batchErase';

type EditsMap = Record<number, PageEdits>;

const MAX_HISTORY = 80;

function countBatchAffectedPages(map: EditsMap, batchId: string): number {
  let count = 0;
  for (const edits of Object.values(map)) {
    const hasBatchElement = edits.deletedElementBatches
      ? Object.values(edits.deletedElementBatches).some((id) => id === batchId)
      : false;
    const hasBatchRegion = edits.erasedRegions.some((r) => r.batchId === batchId);
    if (hasBatchElement || hasBatchRegion) {
      count += 1;
    }
  }
  return count;
}

function purgeBatchFromEdits(map: EditsMap, batchId: string): boolean {
  let anyChanged = false;
  for (const key of Object.keys(map)) {
    const pageNo = Number(key);
    const cur = map[pageNo];
    if (!cur) continue;

    let touched = false;
    let nextElementIds = cur.deletedElementIds;
    let nextBatches = cur.deletedElementBatches;

    if (cur.deletedElementBatches) {
      const idsToRemove = new Set<string>();
      const remainingBatches: Record<string, string> = {};
      for (const [elId, bId] of Object.entries(cur.deletedElementBatches)) {
        if (bId === batchId) {
          idsToRemove.add(elId);
        } else {
          remainingBatches[elId] = bId;
        }
      }
      if (idsToRemove.size > 0) {
        touched = true;
        nextElementIds = cur.deletedElementIds.filter((id) => !idsToRemove.has(id));
        nextBatches = Object.keys(remainingBatches).length > 0 ? remainingBatches : undefined;
      }
    }

    let nextRegions = cur.erasedRegions;
    if (cur.erasedRegions.some((r) => r.batchId === batchId)) {
      touched = true;
      nextRegions = cur.erasedRegions.filter((r) => r.batchId !== batchId);
    }

    if (touched) {
      anyChanged = true;
      map[pageNo] = {
        ...cur,
        deletedElementIds: nextElementIds,
        deletedElementBatches: nextBatches,
        erasedRegions: nextRegions,
      };
    }
  }
  return anyChanged;
}

function defaultOutputName(originalName: string): string {
  const base = originalName.replace(/\.pdf$/i, '') || 'document';
  return `${base}-已脱敏.pdf`;
}

export default function App() {
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [docName, setDocName] = useState('');
  const [pages, setPages] = useState<PageMeta[]>([]);
  const [activePage, setActivePage] = useState(1);

  const [elementsByPage, setElementsByPage] = useState<Record<number, PdfElement[]>>({});
  const [extractingPage, setExtractingPage] = useState<number | null>(null);

  const [editsByPage, setEditsByPage] = useState<EditsMap>({});
  const editsByPageRef = useRef<EditsMap>({});
  editsByPageRef.current = editsByPage;

  const [historyPast, setHistoryPast] = useState<EditsMap[]>([]);
  const [historyFuture, setHistoryFuture] = useState<EditsMap[]>([]);
  const historyPastRef = useRef<EditsMap[]>([]);
  historyPastRef.current = historyPast;
  const historyFutureRef = useRef<EditsMap[]>([]);
  historyFutureRef.current = historyFuture;

  const [tool, setTool] = useState<ToolMode>('delete-element');
  const [paintColor, setPaintColor] = useState('#111111');
  const [brushSize, setBrushSize] = useState(12);
  const [eraseFillMode, setEraseFillMode] = useState<EraseFillMode>('auto');
  const [customEraseColor, setCustomEraseColor] = useState('#ffffff');
  const [showElementBoxes, setShowElementBoxes] = useState(true);
  const [showDeletedOutlines, setShowDeletedOutlines] = useState(false);

  const [zoom, setZoom] = useState(1.1);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const [batchAnchor, setBatchAnchor] = useState<BatchAnchor | null>(null);
  const [batchDialogOpen, setBatchDialogOpen] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);

  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const loadingTaskRef = useRef<Awaited<ReturnType<typeof loadPdfFromSource>>['loadingTask'] | null>(null);
  const getSourceBytesRef = useRef<(() => Promise<Uint8Array>) | null>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  pdfDocRef.current = pdfDoc;

  const activeEraseFill = eraseFillMode === 'custom' ? customEraseColor : eraseFillMode;

  const notify = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 2400);
  }, []);

  /**
   * O(1) structural-sharing edit commit: shallow-clones only the top-level page dictionary
   * while unmodified PageEdits & historical stroke point arrays share immutable references.
   */
  const commitEdits = useCallback(
    (updater: (draft: EditsMap) => EditsMap | null) => {
      const current = editsByPageRef.current;
      const draft: EditsMap = { ...current };
      const next = updater(draft);
      if (!next || next === current) return;

      editsByPageRef.current = next;
      setEditsByPage(next);
      setHistoryPast((past) =>
        past.length >= MAX_HISTORY
          ? [...past.slice(-(MAX_HISTORY - 1)), current]
          : [...past, current]
      );
      setHistoryFuture([]);
    },
    []
  );

  const handleUndo = useCallback(() => {
    const past = historyPastRef.current;
    if (past.length === 0) return;
    const previous = past[past.length - 1];
    const current = editsByPageRef.current;

    setBatchAnchor(null);
    editsByPageRef.current = previous;
    setEditsByPage(previous);
    setHistoryPast(past.slice(0, -1));
    setHistoryFuture((fut) => [current, ...fut.slice(0, MAX_HISTORY - 1)]);
    notify('已撤销上一步操作');
  }, [notify]);

  const handleRedo = useCallback(() => {
    const future = historyFutureRef.current;
    if (future.length === 0) return;
    const next = future[0];
    const current = editsByPageRef.current;

    setBatchAnchor(null);
    editsByPageRef.current = next;
    setEditsByPage(next);
    setHistoryFuture(future.slice(1));
    setHistoryPast((past) =>
      past.length >= MAX_HISTORY
        ? [...past.slice(-(MAX_HISTORY - 1)), current]
        : [...past, current]
    );
    notify('已重做操作');
  }, [notify]);

  const openPdfSource = useCallback(
    async (source: Blob | Uint8Array, name: string) => {
      setLoadingPdf(true);
      setLoadError(null);
      try {
        if (pdfDocRef.current) {
          disposePdfResources(pdfDocRef.current);
        }
        if (loadingTaskRef.current) {
          await loadingTaskRef.current.destroy().catch(() => undefined);
          loadingTaskRef.current = null;
        }
        const loaded = await loadPdfFromSource(source);
        loadingTaskRef.current = loaded.loadingTask;
        getSourceBytesRef.current = loaded.getSourceBytes;
        setSchedulerActivePage(loaded.doc, 1);

        editsByPageRef.current = {};
        setPdfDoc(loaded.doc);
        setDocName(name);
        setPages(loaded.pages);
        setActivePage(1);
        setElementsByPage({});
        setEditsByPage({});
        setHistoryPast([]);
        setHistoryFuture([]);
        setBatchAnchor(null);
        setBatchDialogOpen(false);
        setBatchError(null);
        setTool('delete-element');

        const firstPage = loaded.pages[0];
        if (firstPage) {
          const availW = Math.max(360, window.innerWidth - 280);
          const availH = Math.max(420, window.innerHeight - 190);
          const fit = Math.max(
            0.6,
            Math.min(1.2, availW / firstPage.widthPt, availH / firstPage.heightPt)
          );
          setZoom(Math.round(fit * 20) / 20);
        }
        notify(`已载入「${name}」（共 ${loaded.pages.length} 页）`);
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : 'PDF 文件解析失败，请确认文件未损坏且未被强加密。';
        setLoadError(message);
      } finally {
        setLoadingPdf(false);
      }
    },
    [notify]
  );

  const handleOpenFile = useCallback(
    async (file: File) => {
      if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
        setLoadError('请选择扩展名为 .pdf 的文件。');
        return;
      }
      // Pass File (Blob) directly without creating duplicate 77MB+ byte copies in main-thread heap
      await openPdfSource(file, file.name);
    },
    [openPdfSource]
  );

  const handleOpenSample = useCallback(async () => {
    setLoadingPdf(true);
    setLoadError(null);
    try {
      const sample = await generateSamplePdf();
      await openPdfSource(sample, '示例合同-待脱敏.pdf');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '生成示例 PDF 失败');
      setLoadingPdf(false);
    }
  }, [openPdfSource]);

  // Keep render scheduler aware of activePage so nearby thumbnails are prioritized
  useEffect(() => {
    if (pdfDoc) {
      setSchedulerActivePage(pdfDoc, activePage);
    }
  }, [pdfDoc, activePage]);

  // Lazy-extract selectable text & image elements for the active page (scheduled AFTER main canvas paint)
  useEffect(() => {
    if (!pdfDoc || !activePage) return undefined;
    if (elementsByPage[activePage]) return undefined;

    const controller = new AbortController();
    setExtractingPage(activePage);
    extractPageElements(pdfDoc, activePage, { signal: controller.signal })
      .then((els) => {
        if (controller.signal.aborted) return;
        setElementsByPage((prev) => (prev[activePage] ? prev : { ...prev, [activePage]: els }));
      })
      .catch((err) => {
        if (!isAbortOrCancelError(err)) {
          console.warn(`Element extraction error on page ${activePage}:`, err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setExtractingPage((cur) => (cur === activePage ? null : cur));
        }
      });

    return () => {
      controller.abort();
    };
  }, [pdfDoc, activePage, elementsByPage]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (pdfDocRef.current) {
        disposePdfResources(pdfDocRef.current);
      }
    };
  }, []);

  // Toolbar roving-tabindex fallback when native focusgroup is unsupported
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || 'focusGroup' in HTMLElement.prototype) return undefined;

    const getItems = () =>
      Array.from(bar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));

    const init = getItems();
    init.forEach((btn, idx) => {
      btn.tabIndex = idx === 0 ? 0 : -1;
    });

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLButtonElement | null;
      if (!target || target.tagName !== 'BUTTON') return;
      getItems().forEach((btn) => {
        btn.tabIndex = btn === target ? 0 : -1;
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const items = getItems();
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (idx === -1) return;

      const rtl = getComputedStyle(bar).direction === 'rtl';
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + (rtl ? -1 : 1) + items.length) % items.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx + (rtl ? 1 : -1) + items.length) % items.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = items.length - 1;

      if (nextIdx !== -1) {
        e.preventDefault();
        items[nextIdx].focus();
      }
    };

    bar.addEventListener('focusin', onFocusIn);
    bar.addEventListener('keydown', onKeyDown);
    return () => {
      bar.removeEventListener('focusin', onFocusIn);
      bar.removeEventListener('keydown', onKeyDown);
    };
  }, [pdfDoc]);

  const currentMeta = useMemo(
    () => (activePage >= 1 && activePage <= pages.length ? pages[activePage - 1] : null),
    [pages, activePage]
  );

  const currentEdits = editsByPage[activePage] ?? EMPTY_PAGE_EDITS;
  const currentElements = elementsByPage[activePage] ?? EMPTY_PDF_ELEMENTS;

  // Dismiss floating batch prompt when changing page or leaving erase tools
  useEffect(() => {
    setBatchAnchor((cur) => {
      if (!cur) return null;
      if (cur.sourcePage !== activePage) return null;
      if (tool !== 'delete-element' && tool !== 'erase-region') return null;
      return cur;
    });
  }, [activePage, tool]);

  const validBatchAnchor = useMemo<BatchAnchor | null>(() => {
    if (!batchAnchor || pages.length <= 1) return null;
    if (batchAnchor.sourcePage !== activePage) return null;
    if (tool !== 'delete-element' && tool !== 'erase-region') return null;
    if (currentEdits.deleted) return null;

    if (batchAnchor.kind === 'element') {
      const activeUnbatched = batchAnchor.elements.filter(
        (el) =>
          currentEdits.deletedElementIds.includes(el.id) &&
          !currentEdits.deletedElementBatches?.[el.id]
      );
      if (activeUnbatched.length === 0) return null;
      if (activeUnbatched.length === batchAnchor.elements.length) return batchAnchor;
      return {
        ...batchAnchor,
        elements: activeUnbatched,
        bbox: getUnionBBox(activeUnbatched.map((el) => el.bbox)),
      };
    }

    const region = currentEdits.erasedRegions.find((r) => r.id === batchAnchor.regionId);
    if (!region || region.batchId) return null;
    return batchAnchor;
  }, [batchAnchor, pages.length, activePage, tool, currentEdits]);

  const handleFitWidth = useCallback(() => {
    if (!currentMeta) return;
    const scroller = scrollAreaRef.current;
    const containerW = scroller ? scroller.clientWidth - 64 : window.innerWidth - 280;
    const fit = Math.max(0.5, Math.min(2.5, containerW / currentMeta.widthPt));
    setZoom(Math.round(fit * 20) / 20);
  }, [currentMeta]);

  // Global keyboard shortcuts
  useEffect(() => {
    if (!pdfDoc) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (exportOpen || batchDialogOpen) return;

      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setZoom((z) => Math.min(3, Math.round((z + 0.15) * 100) / 100));
        return;
      }
      if (mod && e.key === '-') {
        e.preventDefault();
        setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100));
        return;
      }
      if (mod && e.key === '0') {
        e.preventDefault();
        handleFitWidth();
        return;
      }
      if (mod) return;

      const key = e.key.toLowerCase();
      if (key === 'v') setTool('select');
      else if (key === 'e') setTool('delete-element');
      else if (key === 'r') setTool('erase-region');
      else if (key === 'b') setTool('brush');
      else if (key === 'm') setTool('rect');
      else if (key === 'h') setTool('highlight');
      else if (e.key === 'PageUp') {
        e.preventDefault();
        setActivePage((p) => Math.max(1, p - 1));
      } else if (e.key === 'PageDown') {
        e.preventDefault();
        setActivePage((p) => Math.min(pages.length, p + 1));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pdfDoc, exportOpen, batchDialogOpen, pages.length, handleUndo, handleRedo, handleFitWidth]);

  const handleSelectPage = useCallback((pageNumber: number) => {
    setActivePage(pageNumber);
  }, []);

  // Page & element edit actions
  const togglePageDeleted = useCallback(
    (pageNumber: number) => {
      if (pageNumber === activePage) {
        setBatchAnchor(null);
      }
      let nextDeletedState = false;
      commitEdits((prev) => {
        const cur = prev[pageNumber] ?? EMPTY_PAGE_EDITS;
        nextDeletedState = !cur.deleted;
        prev[pageNumber] = { ...cur, deleted: nextDeletedState };
        return prev;
      });
      notify(nextDeletedState ? `已标记删除第 ${pageNumber} 页` : `已恢复第 ${pageNumber} 页`);
    },
    [commitEdits, notify, activePage]
  );

  const handleRestoreActivePage = useCallback(() => {
    togglePageDeleted(activePage);
  }, [togglePageDeleted, activePage]);

  const deleteElements = useCallback(
    (items: PdfElement[]) => {
      if (items.length === 0) return;
      commitEdits((prev) => {
        const cur = prev[activePage] ?? EMPTY_PAGE_EDITS;
        const existing = new Set(cur.deletedElementIds);
        const toAdd = items.map((el) => el.id).filter((id) => !existing.has(id));
        if (toAdd.length === 0) return null;
        prev[activePage] = {
          ...cur,
          deletedElementIds: [...cur.deletedElementIds, ...toAdd],
        };
        return prev;
      });
      if (pages.length > 1) {
        setBatchAnchor({
          kind: 'element',
          sourcePage: activePage,
          elements: items,
          bbox: getUnionBBox(items.map((el) => el.bbox)),
          eraseFill: activeEraseFill,
        });
      }
    },
    [commitEdits, activePage, pages.length, activeEraseFill]
  );

  const restoreElement = useCallback(
    (elementId: string) => {
      const currentMap = editsByPageRef.current;
      const batchId = currentMap[activePage]?.deletedElementBatches?.[elementId];
      if (batchId) {
        const affectedPages = countBatchAffectedPages(currentMap, batchId);
        commitEdits((prev) => {
          const changed = purgeBatchFromEdits(prev, batchId);
          return changed ? prev : null;
        });
        setBatchAnchor(null);
        notify(`已恢复该批次在 ${affectedPages} 页的清除`);
        return;
      }

      const targetEl = (elementsByPage[activePage] ?? EMPTY_PDF_ELEMENTS).find(
        (el) => el.id === elementId
      );
      commitEdits((prev) => {
        const cur = prev[activePage] ?? EMPTY_PAGE_EDITS;
        prev[activePage] = {
          ...cur,
          deletedElementIds: cur.deletedElementIds.filter((id) => id !== elementId),
        };
        return prev;
      });
      setBatchAnchor((cur) => {
        if (!cur || cur.kind !== 'element') return cur;
        const remaining = cur.elements.filter((el) => el.id !== elementId);
        if (remaining.length === 0) return null;
        if (remaining.length === cur.elements.length) return cur;
        return {
          ...cur,
          elements: remaining,
          bbox: getUnionBBox(remaining.map((el) => el.bbox)),
        };
      });
      notify(targetEl ? `已恢复：${targetEl.label}` : '已恢复该元素');
    },
    [activePage, elementsByPage, commitEdits, notify]
  );

  const addEraseRegion = useCallback(
    (region: EraseRegion) => {
      commitEdits((prev) => {
        const cur = prev[activePage] ?? EMPTY_PAGE_EDITS;
        prev[activePage] = {
          ...cur,
          erasedRegions: [...cur.erasedRegions, region],
        };
        return prev;
      });
      if (pages.length > 1) {
        setBatchAnchor({
          kind: 'region',
          sourcePage: activePage,
          regionId: region.id,
          bbox: region.bbox,
          fill: region.fill,
        });
      }
    },
    [commitEdits, activePage, pages.length]
  );

  const removeEraseRegion = useCallback(
    (regionId: string) => {
      const currentMap = editsByPageRef.current;
      const targetRegion = currentMap[activePage]?.erasedRegions.find((r) => r.id === regionId);
      const batchId = targetRegion?.batchId;
      if (batchId) {
        const affectedPages = countBatchAffectedPages(currentMap, batchId);
        commitEdits((prev) => {
          const changed = purgeBatchFromEdits(prev, batchId);
          return changed ? prev : null;
        });
        setBatchAnchor(null);
        notify(`已恢复该批次在 ${affectedPages} 页的清除`);
        return;
      }

      commitEdits((prev) => {
        const cur = prev[activePage] ?? EMPTY_PAGE_EDITS;
        prev[activePage] = {
          ...cur,
          erasedRegions: cur.erasedRegions.filter((r) => r.id !== regionId),
        };
        return prev;
      });
      setBatchAnchor((cur) =>
        cur && cur.kind === 'region' && cur.regionId === regionId ? null : cur
      );
      notify('已恢复该框选区域');
    },
    [activePage, commitEdits, notify]
  );

  const addDrawing = useCallback(
    (item: DrawingItem) => {
      commitEdits((prev) => {
        const cur = prev[activePage] ?? EMPTY_PAGE_EDITS;
        prev[activePage] = {
          ...cur,
          drawings: [...cur.drawings, item],
        };
        return prev;
      });
    },
    [commitEdits, activePage]
  );

  const removeDrawing = useCallback(
    (drawingId: string) => {
      commitEdits((prev) => {
        const cur = prev[activePage] ?? EMPTY_PAGE_EDITS;
        prev[activePage] = {
          ...cur,
          drawings: cur.drawings.filter((d) => d.id !== drawingId),
        };
        return prev;
      });
    },
    [commitEdits, activePage]
  );

  const clearCurrentPageEdits = useCallback(() => {
    if (!hasPageModifications(currentEdits)) return;
    setBatchAnchor(null);
    commitEdits((prev) => {
      const cur = prev[activePage] ?? EMPTY_PAGE_EDITS;
      prev[activePage] = {
        ...EMPTY_PAGE_EDITS,
        deleted: cur.deleted,
      };
      return prev;
    });
    notify(`已清空第 ${activePage} 页的编辑`);
  }, [commitEdits, activePage, currentEdits, notify]);

  const handleOpenBatchDialog = useCallback(() => {
    setBatchError(null);
    setBatchDialogOpen(true);
  }, []);

  const handleDismissBatchAnchor = useCallback(() => {
    setBatchAnchor(null);
  }, []);

  const handleConfirmBatchErase = useCallback(
    async (options: BatchEraseOptions) => {
      if (!pdfDoc || !validBatchAnchor) return;
      const anchor = validBatchAnchor;
      const { strategy, targetPages, includeSourcePageInMatch } = options;
      const batchId = createId('batch');

      setBatchRunning(true);
      setBatchProgress(null);
      setBatchError(null);

      try {
        const pageMetaMap: Record<number, PageMeta> = {};
        for (const m of pages) {
          pageMetaMap[m.pageNumber] = m;
        }

        if (strategy === 'erase-region') {
          const rawBox = anchor.bbox;
          const padPt = anchor.kind === 'element' ? 1.2 : 0;
          const fill = anchor.kind === 'element' ? activeEraseFill : anchor.fill;

          const regionsToAdd: Record<number, EraseRegion> = {};
          for (const pageNo of targetPages) {
            const targetMeta = pageMetaMap[pageNo];
            if (!targetMeta) continue;
            const clampedBox = buildTargetEraseBBox(rawBox, padPt, targetMeta);
            if (!clampedBox) continue;

            const existingRegions = editsByPage[pageNo]?.erasedRegions ?? [];
            const alreadyHasSame = existingRegions.some(
              (r) => r.fill === fill && isNearSameBBox(r.bbox, clampedBox)
            );
            if (alreadyHasSame) continue;

            regionsToAdd[pageNo] = {
              id: createId('erase'),
              bbox: clampedBox,
              fill,
              batchId,
            };
          }

          const appliedCount = Object.keys(regionsToAdd).length;
          if (appliedCount === 0) {
            setBatchDialogOpen(false);
            setBatchAnchor(null);
            notify('目标页相同位置已有擦除区域，无需重复添加');
            return;
          }

          commitEdits((prev) => {
            const srcCur = prev[anchor.sourcePage] ?? EMPTY_PAGE_EDITS;
            if (anchor.kind === 'element') {
              const nextBatches = { ...(srcCur.deletedElementBatches ?? {}) };
              for (const el of anchor.elements) {
                nextBatches[el.id] = batchId;
              }
              prev[anchor.sourcePage] = {
                ...srcCur,
                deletedElementBatches: nextBatches,
              };
            } else {
              prev[anchor.sourcePage] = {
                ...srcCur,
                erasedRegions: srcCur.erasedRegions.map((r) =>
                  r.id === anchor.regionId ? { ...r, batchId } : r
                ),
              };
            }

            for (const [pageKey, newRegion] of Object.entries(regionsToAdd)) {
              const pageNo = Number(pageKey);
              const cur = prev[pageNo] ?? EMPTY_PAGE_EDITS;
              prev[pageNo] = {
                ...cur,
                erasedRegions: [...cur.erasedRegions, newRegion],
              };
            }

            return prev;
          });

          setBatchDialogOpen(false);
          setBatchAnchor(null);
          notify(`已同步擦除其余 ${appliedCount} 页的相同区域`);
          return;
        }

        // strategy === 'match-element'
        const pagesToInspect =
          anchor.kind === 'region' && includeSourcePageInMatch
            ? [anchor.sourcePage, ...targetPages]
            : [...targetPages];

        const newlyExtracted: Record<number, PdfElement[]> = {};
        const resolvedElements: Record<number, PdfElement[]> = {};

        for (let i = 0; i < pagesToInspect.length; i += 1) {
          const pageNo = pagesToInspect[i];
          setBatchProgress({
            current: i + 1,
            total: pagesToInspect.length,
            label: `正在识别并匹配第 ${i + 1} / ${pagesToInspect.length} 页（原第 ${pageNo} 页）...`,
          });

          const cached = elementsByPage[pageNo];
          if (cached) {
            resolvedElements[pageNo] = cached;
          } else {
            const extracted = await extractPageElements(pdfDoc, pageNo, {
              immediate: true,
              cleanupAfter: pageNo !== activePage,
            });
            newlyExtracted[pageNo] = extracted;
            resolvedElements[pageNo] = extracted;
          }
        }

        if (Object.keys(newlyExtracted).length > 0) {
          setElementsByPage((prev) => ({ ...prev, ...newlyExtracted }));
        }

        const matchedIdsByPage: Record<number, string[]> = {};
        let matchedOtherPagesCount = 0;
        let matchedOtherElementsCount = 0;

        for (const pageNo of targetPages) {
          const candidates = resolvedElements[pageNo] ?? EMPTY_PDF_ELEMENTS;
          let matched: PdfElement[] = [];
          if (anchor.kind === 'element') {
            const seen = new Set<string>();
            for (const srcEl of anchor.elements) {
              for (const hit of matchElementsByReferenceElement(srcEl, candidates)) {
                if (!seen.has(hit.id)) {
                  seen.add(hit.id);
                  matched.push(hit);
                }
              }
            }
          } else {
            matched = matchElementsInRegion(anchor.bbox, candidates);
          }

          if (matched.length === 0) continue;
          const existingSet = new Set(editsByPage[pageNo]?.deletedElementIds ?? []);
          const freshIds = matched.map((m) => m.id).filter((id) => !existingSet.has(id));
          if (freshIds.length > 0) {
            matchedIdsByPage[pageNo] = freshIds;
            matchedOtherPagesCount += 1;
            matchedOtherElementsCount += freshIds.length;
          }
        }

        const sourceRegionMatches =
          anchor.kind === 'region' && includeSourcePageInMatch
            ? matchElementsInRegion(
                anchor.bbox,
                resolvedElements[anchor.sourcePage] ?? EMPTY_PDF_ELEMENTS
              )
            : [];

        if (matchedOtherPagesCount === 0) {
          setBatchError(
            '其余目标页在相同位置未匹配到同类元素。若目标页为扫描件或矢量图形，请切换为「擦除相同矩形区域」。'
          );
          return;
        }

        commitEdits((prev) => {
          const srcCur = prev[anchor.sourcePage] ?? EMPTY_PAGE_EDITS;
          if (anchor.kind === 'element') {
            const nextBatches = { ...(srcCur.deletedElementBatches ?? {}) };
            for (const el of anchor.elements) {
              nextBatches[el.id] = batchId;
            }
            prev[anchor.sourcePage] = {
              ...srcCur,
              deletedElementBatches: nextBatches,
            };
          } else if (sourceRegionMatches.length > 0) {
            const existingSet = new Set(srcCur.deletedElementIds);
            const nextIds = [...srcCur.deletedElementIds];
            const nextBatches = { ...(srcCur.deletedElementBatches ?? {}) };
            for (const el of sourceRegionMatches) {
              if (!existingSet.has(el.id)) {
                existingSet.add(el.id);
                nextIds.push(el.id);
              }
              nextBatches[el.id] = batchId;
            }
            prev[anchor.sourcePage] = {
              ...srcCur,
              erasedRegions: srcCur.erasedRegions.filter((r) => r.id !== anchor.regionId),
              deletedElementIds: nextIds,
              deletedElementBatches: nextBatches,
            };
          } else {
            prev[anchor.sourcePage] = {
              ...srcCur,
              erasedRegions: srcCur.erasedRegions.map((r) =>
                r.id === anchor.regionId ? { ...r, batchId } : r
              ),
            };
          }

          for (const [pageKey, ids] of Object.entries(matchedIdsByPage)) {
            const pageNo = Number(pageKey);
            const cur = prev[pageNo] ?? EMPTY_PAGE_EDITS;
            const existingSet = new Set(cur.deletedElementIds);
            const nextIds = [...cur.deletedElementIds];
            const nextBatches = { ...(cur.deletedElementBatches ?? {}) };

            for (const id of ids) {
              if (!existingSet.has(id)) {
                existingSet.add(id);
                nextIds.push(id);
                nextBatches[id] = batchId;
              }
            }

            prev[pageNo] = {
              ...cur,
              deletedElementIds: nextIds,
              deletedElementBatches: nextBatches,
            };
          }

          return prev;
        });

        setBatchDialogOpen(false);
        setBatchAnchor(null);
        notify(
          `已在其余 ${matchedOtherPagesCount} 页匹配删除 ${matchedOtherElementsCount} 个同位置元素`
        );
      } catch (err) {
        setBatchError(err instanceof Error ? err.message : '批量清除失败，请重试');
      } finally {
        setBatchRunning(false);
        setBatchProgress(null);
      }
    },
    [
      pdfDoc,
      validBatchAnchor,
      pages,
      activePage,
      activeEraseFill,
      elementsByPage,
      editsByPage,
      commitEdits,
      notify,
    ]
  );

  // Summary calculation
  const summary: RedactionSummary = useMemo(() => {
    let deletedPages = 0;
    let modifiedPages = 0;
    let deletedElements = 0;
    let erasedRegions = 0;
    let drawings = 0;

    for (const meta of pages) {
      const e = editsByPage[meta.pageNumber];
      if (!e) continue;
      if (e.deleted) {
        deletedPages += 1;
        continue;
      }
      if (hasPageModifications(e)) {
        modifiedPages += 1;
      }
      deletedElements += e.deletedElementIds.length;
      erasedRegions += e.erasedRegions.length;
      drawings += e.drawings.length;
    }

    return {
      totalPages: pages.length,
      keptPages: pages.length - deletedPages,
      deletedPages,
      modifiedPages,
      deletedElements,
      erasedRegions,
      drawings,
    };
  }, [pages, editsByPage]);

  const handleConfirmExport = useCallback(
    async (options: ExportOptions) => {
      if (!getSourceBytesRef.current || !pdfDoc) return;
      setExporting(true);
      setExportError(null);
      setExportProgress({ current: 0, total: summary.keptPages, label: '正在准备导出...' });

      try {
        const sourceBytes = await getSourceBytesRef.current();
        const outputBytes = await exportRedactedPdf({
          sourceBytes,
          pdfJsDoc: pdfDoc,
          pages,
          editsByPage,
          elementsByPage,
          eraseFillDefault: activeEraseFill,
          options,
          onProgress: setExportProgress,
        });
        triggerPdfDownload(outputBytes, options.fileName);
        setExportOpen(false);
        notify(`已导出「${options.fileName}」`);
      } catch (err) {
        setExportError(err instanceof Error ? err.message : '导出 PDF 失败，请重试。');
      } finally {
        setExporting(false);
        setExportProgress(null);
      }
    },
    [pdfDoc, pages, editsByPage, elementsByPage, activeEraseFill, summary.keptPages, notify]
  );

  // Welcome state when no document loaded
  if (!pdfDoc) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              <ShieldCheck size={17} />
            </div>
            <span className="brand-name">本地 PDF 脱敏编辑器</span>
          </div>
          <div className="topbar-spacer" />
          <span className="privacy-pill">
            <ShieldCheck size={13} aria-hidden="true" />
            纯本地运行
          </span>
        </header>

        <WelcomeScreen
          loading={loadingPdf}
          error={loadError}
          onOpenFile={handleOpenFile}
          onOpenSample={handleOpenSample}
        />
      </div>
    );
  }

  const isPaintTool = tool === 'brush' || tool === 'rect' || tool === 'highlight';
  const isEraseTool = tool === 'delete-element' || tool === 'erase-region';

  return (
    <div
      className="app-shell"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer.files?.[0];
        if (file) void handleOpenFile(file);
      }}
    >
      {/* Top Toolbar */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <ShieldCheck size={17} />
          </div>
          <div className="brand-title-group">
            <h1 className="brand-name">PDF 脱敏编辑器</h1>
            <span className="doc-name" title={docName}>
              {docName}
            </span>
          </div>
        </div>

        <div className="topbar-spacer" />

        <div
          ref={toolbarRef}
          className="tool-row"
          role="toolbar"
          aria-label="编辑工具栏"
        >
          <div className="tool-group" role="group" aria-label="主要工具">
            <button
              type="button"
              className="btn btn--tool"
              aria-pressed={tool === 'select'}
              onClick={() => setTool('select')}
              title="浏览视图 (V)"
            >
              <MousePointer2 size={15} aria-hidden="true" />
              <span>浏览</span>
            </button>
            <button
              type="button"
              className="btn btn--tool"
              aria-pressed={tool === 'delete-element'}
              onClick={() => setTool('delete-element')}
              title="点击删除文字、图片或涂画 (E)"
            >
              <Eraser size={15} aria-hidden="true" />
              <span>删元素</span>
            </button>
            <button
              type="button"
              className="btn btn--tool"
              aria-pressed={tool === 'erase-region'}
              onClick={() => setTool('erase-region')}
              title="拖拽框选擦除任意区域 (R)"
            >
              <Scan size={15} aria-hidden="true" />
              <span>框选擦除</span>
            </button>
            <button
              type="button"
              className="btn btn--tool"
              aria-pressed={tool === 'brush'}
              onClick={() => setTool('brush')}
              title="自由画笔涂画 (B)"
            >
              <Paintbrush size={15} aria-hidden="true" />
              <span>画笔</span>
            </button>
            <button
              type="button"
              className="btn btn--tool"
              aria-pressed={tool === 'rect'}
              onClick={() => setTool('rect')}
              title="矩形色块遮挡 (M)"
            >
              <Square size={15} aria-hidden="true" />
              <span>色块</span>
            </button>
            <button
              type="button"
              className="btn btn--tool"
              aria-pressed={tool === 'highlight'}
              onClick={() => setTool('highlight')}
              title="半透明荧光标注 (H)"
            >
              <Highlighter size={15} aria-hidden="true" />
              <span>荧光</span>
            </button>
          </div>

          <span role="separator" aria-orientation="vertical" className="toolbar-sep" />

          <div className="tool-group" role="group" aria-label="历史记录">
            <button
              type="button"
              className="btn btn--ghost btn--icon"
              aria-disabled={historyPast.length === 0}
              onClick={() => {
                if (historyPast.length > 0) handleUndo();
              }}
              aria-label="撤销"
              title="撤销 (Ctrl/Cmd+Z)"
            >
              <Undo2 size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--icon"
              aria-disabled={historyFuture.length === 0}
              onClick={() => {
                if (historyFuture.length > 0) handleRedo();
              }}
              aria-label="重做"
              title="重做 (Ctrl/Cmd+Shift+Z)"
            >
              <Redo2 size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <span role="separator" aria-orientation="vertical" className="toolbar-sep" />

        <div className="topbar-actions">
          <button
            type="button"
            className="btn"
            onClick={() => fileInputRef.current?.click()}
            title="打开其他 PDF 文件"
          >
            <FilePlus2 size={15} aria-hidden="true" />
            <span>打开</span>
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              setExportError(null);
              setExportOpen(true);
            }}
          >
            <Download size={15} aria-hidden="true" />
            <span>导出 PDF</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleOpenFile(file);
              e.target.value = '';
            }}
          />
        </div>
      </header>

      {/* Contextual Options Bar */}
      <div className="subbar" aria-label="当前工具参数">
        {isPaintTool && (
          <>
            <div className="subbar-group">
              <span className="subbar-label">颜色</span>
              <div className="swatch-list" role="group" aria-label="画笔颜色预设">
                {PAINT_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    className="swatch-btn"
                    style={{ '--swatch-color': preset.value } as React.CSSProperties}
                    aria-label={preset.label}
                    aria-pressed={paintColor.toLowerCase() === preset.value.toLowerCase()}
                    title={preset.label}
                    onClick={() => setPaintColor(preset.value)}
                  />
                ))}
              </div>
              <label className="color-picker-wrap" title="自定义颜色">
                <input
                  type="color"
                  className="color-input"
                  value={paintColor}
                  onChange={(e) => setPaintColor(e.target.value)}
                  aria-label="自定义涂画颜色"
                />
                <span className="color-hex">{paintColor.toUpperCase()}</span>
              </label>
            </div>

            {(tool === 'brush' || tool === 'highlight') && (
              <>
                <span role="separator" aria-orientation="vertical" className="toolbar-sep" />
                <div className="subbar-group size-control">
                  <span className="subbar-label">粗细</span>
                  <input
                    type="range"
                    className="size-slider"
                    min={2}
                    max={48}
                    step={1}
                    value={brushSize}
                    onChange={(e) => setBrushSize(Number(e.target.value))}
                    aria-label="画笔粗细"
                  />
                  <span className="size-value">{brushSize} pt</span>
                  <span className="size-preview-box" aria-hidden="true">
                    <span
                      className="size-preview-dot"
                      style={{
                        width: `${Math.min(18, Math.max(4, brushSize * 0.42))}px`,
                        height: `${Math.min(18, Math.max(4, brushSize * 0.42))}px`,
                        background: paintColor,
                        opacity: tool === 'highlight' ? 0.55 : 1,
                      }}
                    />
                  </span>
                </div>
              </>
            )}

            <span className="subbar-hint">
              {tool === 'brush'
                ? '在页面上按住拖动涂画；如需移除某笔，切换到「删元素」点击即可'
                : tool === 'rect'
                  ? '按住拖拽画出纯色遮挡矩形'
                  : '半透明叠加，适合重点标记或保留底纹'}
            </span>
          </>
        )}

        {isEraseTool && (
          <>
            <div className="subbar-group">
              <span className="subbar-label">填充方式</span>
              <div className="seg-group" role="group" aria-label="擦除填充颜色">
                <button
                  type="button"
                  className="seg-btn"
                  aria-pressed={eraseFillMode === 'auto'}
                  onClick={() => setEraseFillMode('auto')}
                >
                  自动取背景色
                </button>
                <button
                  type="button"
                  className="seg-btn"
                  aria-pressed={eraseFillMode === '#ffffff'}
                  onClick={() => setEraseFillMode('#ffffff')}
                >
                  纯白
                </button>
                <button
                  type="button"
                  className="seg-btn"
                  aria-pressed={eraseFillMode === '#111111'}
                  onClick={() => setEraseFillMode('#111111')}
                >
                  纯黑
                </button>
                <button
                  type="button"
                  className="seg-btn"
                  aria-pressed={eraseFillMode === 'custom'}
                  onClick={() => setEraseFillMode('custom')}
                >
                  自定义
                </button>
              </div>
              {eraseFillMode === 'custom' && (
                <label className="color-picker-wrap">
                  <input
                    type="color"
                    className="color-input"
                    value={customEraseColor}
                    onChange={(e) => setCustomEraseColor(e.target.value)}
                    aria-label="自定义擦除填充色"
                  />
                  <span className="color-hex">{customEraseColor.toUpperCase()}</span>
                </label>
              )}
            </div>

            {tool === 'delete-element' && (
              <>
                <span role="separator" aria-orientation="vertical" className="toolbar-sep" />
                <button
                  type="button"
                  className="chip-toggle"
                  aria-pressed={showElementBoxes}
                  onClick={() => setShowElementBoxes((v) => !v)}
                >
                  <Eye size={13} aria-hidden="true" />
                  <span>显示可删元素框</span>
                </button>
              </>
            )}

            <span className="subbar-hint">
              {tool === 'delete-element'
                ? extractingPage === activePage
                  ? '正在识别本页文字与图片元素...'
                  : `已识别 ${currentElements.length} 个元素 · 点击或框选删除，点击已删项可恢复`
                : '按住拖动框选任意敏感区域（印章、二维码、表格、签名）一键擦除'}
            </span>
          </>
        )}

        {tool === 'select' && (
          <>
            <div className="subbar-group">
              <button
                type="button"
                className="chip-toggle"
                aria-pressed={showDeletedOutlines}
                onClick={() => setShowDeletedOutlines((v) => !v)}
              >
                <Eye size={13} aria-hidden="true" />
                <span>标记已删除区域</span>
              </button>
            </div>
            <span className="subbar-hint">
              当前为纯净浏览预览模式，点击「删元素」或「画笔」开始脱敏处理
            </span>
          </>
        )}

        {/* Quick page actions pushed to end when space permits */}
        <div
          className="subbar-group"
          style={{
            marginInlineStart:
              isPaintTool || isEraseTool || tool === 'select' ? '12px' : 'auto',
          }}
        >
          {validBatchAnchor && (
            <button
              type="button"
              className="btn btn--compact btn--accent-soft"
              onClick={handleOpenBatchDialog}
              title="将刚清除的位置批量应用到其他页"
            >
              <Layers size={13} aria-hidden="true" />
              应用到其他页...
            </button>
          )}
          {hasPageModifications(currentEdits) && !currentEdits.deleted && (
            <button
              type="button"
              className="btn btn--compact"
              onClick={clearCurrentPageEdits}
              title="清空当前页所有涂画和元素删除"
            >
              清空本页编辑
            </button>
          )}
          <button
            type="button"
            className={`btn btn--compact${currentEdits.deleted ? '' : ' btn--danger'}`}
            onClick={handleRestoreActivePage}
            title={currentEdits.deleted ? '恢复当前页' : '删除当前页'}
          >
            {currentEdits.deleted ? (
              <>
                <RotateCcw size={13} aria-hidden="true" />
                恢复第 {activePage} 页
              </>
            ) : (
              <>
                <Trash2 size={13} aria-hidden="true" />
                删除第 {activePage} 页
              </>
            )}
          </button>
        </div>
      </div>

      {/* Main Workspace */}
      <div className="workspace">
        <aside className="sidebar" aria-label="页面缩略图导航">
          <div className="sidebar-header">
            <span>页面</span>
            <span className="sidebar-count">
              {summary.keptPages} / {summary.totalPages}
            </span>
          </div>
          <VirtualThumbnailList
            doc={pdfDoc}
            pages={pages}
            editsByPage={editsByPage}
            elementsByPage={elementsByPage}
            activePage={activePage}
            eraseFillDefault={activeEraseFill}
            onSelectPage={handleSelectPage}
            onToggleDeletePage={togglePageDeleted}
          />
        </aside>

        <main className="canvas-stage">
          <div ref={scrollAreaRef} className="canvas-scroll">
            <div className="canvas-scroll-content">
              {currentMeta && (
                <PdfWorkspaceCanvas
                  doc={pdfDoc}
                  meta={currentMeta}
                  edits={currentEdits}
                  elements={currentElements}
                  zoom={zoom}
                  tool={tool}
                  paintColor={paintColor}
                  brushSize={brushSize}
                  eraseFill={activeEraseFill}
                  showElementBoxes={showElementBoxes}
                  showDeletedOutlines={showDeletedOutlines}
                  batchAnchor={validBatchAnchor}
                  canBatchApply={Boolean(validBatchAnchor)}
                  onRestorePage={handleRestoreActivePage}
                  onDeleteElements={deleteElements}
                  onRestoreElement={restoreElement}
                  onAddEraseRegion={addEraseRegion}
                  onRemoveEraseRegion={removeEraseRegion}
                  onAddDrawing={addDrawing}
                  onRemoveDrawing={removeDrawing}
                  onOpenBatchDialog={handleOpenBatchDialog}
                  onDismissBatchAnchor={handleDismissBatchAnchor}
                  onNotify={notify}
                />
              )}
            </div>
          </div>

          <footer className="statusbar">
            <div className="status-group">
              <span>
                第 <strong className="status-mono">{activePage}</strong> / {summary.totalPages} 页
              </span>
              {summary.deletedPages > 0 && <span>已删 {summary.deletedPages} 页</span>}
              {summary.deletedElements + summary.erasedRegions > 0 && (
                <span>已删 {summary.deletedElements + summary.erasedRegions} 处元素/区域</span>
              )}
              {summary.drawings > 0 && <span>{summary.drawings} 处涂画</span>}
            </div>

            <div className="status-group">
              <button
                type="button"
                className="btn btn--ghost btn--compact"
                onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}
                aria-label="缩小"
                title="缩小 (Ctrl/Cmd -)"
              >
                <Minus size={14} aria-hidden="true" />
              </button>
              <span className="status-mono" style={{ minWidth: '46px', textAlign: 'center' }}>
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                className="btn btn--ghost btn--compact"
                onClick={() => setZoom((z) => Math.min(3, Math.round((z + 0.15) * 100) / 100))}
                aria-label="放大"
                title="放大 (Ctrl/Cmd +)"
              >
                <Plus size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--compact"
                onClick={handleFitWidth}
                aria-label="适应宽度"
                title="适应宽度 (Ctrl/Cmd 0)"
              >
                <Maximize2 size={13} aria-hidden="true" />
                <span>适宽</span>
              </button>
            </div>
          </footer>
        </main>
      </div>

      <ExportDialog
        open={exportOpen}
        defaultFileName={defaultOutputName(docName)}
        summary={summary}
        exporting={exporting}
        progress={exportProgress}
        error={exportError}
        onClose={() => setExportOpen(false)}
        onConfirm={handleConfirmExport}
      />

      <BatchEraseDialog
        open={batchDialogOpen}
        anchor={validBatchAnchor}
        pages={pages}
        sourcePageElements={currentElements}
        running={batchRunning}
        progress={batchProgress}
        error={batchError}
        onClearError={() => setBatchError(null)}
        onClose={() => {
          if (!batchRunning) {
            setBatchError(null);
            setBatchDialogOpen(false);
          }
        }}
        onConfirm={handleConfirmBatchErase}
      />

      <p role="status" className="sr-only">
        {toastMsg ?? ''}
      </p>

      {toastMsg && (
        <div className="toast" aria-hidden="true">
          {toastMsg}
        </div>
      )}
    </div>
  );
}
