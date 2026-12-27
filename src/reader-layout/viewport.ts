import { createEl } from "../document-elements";
import type { SelectionPaintController, VeilController } from "../cleanroom-contracts/reader-layout";
import { getUiLocale } from "../i18n";
import { isMobileHost } from "./preferences";

export function selectionRect(range: Range | null | undefined, areaEl?: HTMLElement | null): DOMRect | null {
  if (!range) return null;
  let rectangles = Array.from(range.getClientRects?.() ?? []).filter(r => r.width > 0.5 && r.height > 0.5);
  if (rectangles.length === 0) return range.getBoundingClientRect?.() ?? null;
  if (areaEl) {
    const area = areaEl.getBoundingClientRect();
    const visible = rectangles.filter(r => r.right > area.left + 1 && r.left < area.right - 1);
    if (visible.length) rectangles = visible;
  }
  let { left, top, right, bottom } = rectangles[0];
  for (const rect of rectangles) {
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  const width = right - left;
  const height = bottom - top;
  if (typeof DOMRect === "function") return new DOMRect(left, top, width, height);
  return {
    x: left,
    y: top,
    width,
    height,
    top,
    right,
    bottom,
    left,
    toJSON() {
      return { x: left, y: top, width, height, top, right, bottom, left };
    },
  };
}

type VeilTarget = { areaEl?: HTMLElement | null; _veil?: HTMLElement | null };
const veilAreas = new WeakMap<VeilTarget, HTMLElement>();
const layoutStatus = { en: "Arranging pages…", ru: "Разбивка на страницы…", "zh-CN": "正在排版…" };

function hideVeil(view: VeilTarget): void {
  view._veil?.remove();
  view._veil = null;
  veilAreas.get(view)?.classList.remove("obe-veiled");
  veilAreas.delete(view);
}

export const veil = {
  show(view: VeilTarget, message = layoutStatus[getUiLocale()]): void {
    hideVeil(view);
    const area = view.areaEl;
    if (!area?.parentElement) return;
    const doc = area.ownerDocument;
    const overlay = createEl(doc, "div");
    overlay.className = "obe-veil";
    overlay.setAttribute("role", "status");
    for (let i = 0; i < 5; i++) {
      const line = createEl(doc, "div");
      line.className = "obe-veil-line";
      line.setAttribute("aria-hidden", "true");
      overlay.append(line);
    }
    const label = createEl(doc, "span");
    label.className = "obe-veil-status";
    label.textContent = message;
    overlay.append(label);
    area.parentElement.append(overlay);
    area.classList.add("obe-veiled");
    veilAreas.set(view, area);
    view._veil = overlay;
  },
  hide: hideVeil,
} satisfies VeilController;

const selectionToken = "obe-selection";
interface HighlightRegistry {
  get(name: string): unknown;
  set(name: string, highlight: unknown): unknown;
  delete(name: string): boolean;
}
interface HighlightWindow {
  CSS?: { highlights?: HighlightRegistry };
  Highlight?: new (...ranges: Range[]) => unknown;
}
export interface SelectionView {
  app?: unknown;
  areaEl?: HTMLElement | null;
  pager?: { scrollMode?: boolean };
  _selectionVisualOwner?: string;
}

interface PaintedHighlight {
  registry: HighlightRegistry;
  highlight: unknown;
  area: HTMLElement;
}
const paints = new WeakMap<SelectionView, PaintedHighlight>();
const activeViews = new WeakMap<HighlightRegistry, SelectionView>();

export function clearPaintedSelection(view: SelectionView): void {
  const paint = paints.get(view);
  if (paint) {
    try {
      if (paint.registry.get(selectionToken) === paint.highlight) paint.registry.delete(selectionToken);
    } catch {
      // Losing access to the registry must not suppress native selection.
    }
    if (activeViews.get(paint.registry) === view) activeViews.delete(paint.registry);
    paint.area.classList.remove("obe-selection-painted");
    paints.delete(view);
  }
  view._selectionVisualOwner = "native";
}

function selectedTextRanges(range: Range): Range[] {
  const root = range.commonAncestorContainer;
  const doc = root.ownerDocument ?? root as Document;
  const textWalker = doc.createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT (the range can belong to another window).
  const ranges: Range[] = [];
  for (let node = root.nodeType === 3 ? root : textWalker.nextNode(); node; node = textWalker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : (node as Text).length;
    if (end <= start) continue;
    const textRange = doc.createRange();
    textRange.setStart(node, start);
    textRange.setEnd(node, end);
    ranges.push(textRange);
  }
  return ranges;
}

export function paintSelectionOnView(view: SelectionView, range: Range): void {
  clearPaintedSelection(view);
  const area = view.areaEl;
  if (!area || !isMobileHost(view.app) || view.pager?.scrollMode || !range || range.collapsed) return;
  try {
    const win = area.ownerDocument.defaultView as unknown as HighlightWindow | null;
    const registry = win?.CSS?.highlights;
    const Highlight = win?.Highlight;
    if (!registry || !Highlight) return;
    const ranges = selectedTextRanges(range);
    if (!ranges.length) return;
    const highlight = new Highlight(...ranges);
    const previous = activeViews.get(registry);
    if (previous) clearPaintedSelection(previous);
    registry.set(selectionToken, highlight);
    paints.set(view, { registry, highlight, area });
    activeViews.set(registry, view);
    area.classList.add("obe-selection-painted");
    view._selectionVisualOwner = "app-css";
  } catch {
    clearPaintedSelection(view);
  }
}

const containerViews = new WeakMap<HTMLElement, SelectionView>();
export const selectionPaint: SelectionPaintController = {
  paint(container, range) {
    let view = containerViews.get(container);
    if (!view) {
      view = { areaEl: container, pager: {} };
      containerViews.set(container, view);
    }
    if (view.pager) view.pager.scrollMode = Boolean(container.closest(".obe-clip-scroll") || container.querySelector(".obe-clip-scroll"));
    paintSelectionOnView(view, range);
  },
  clear(container) {
    const view = containerViews.get(container);
    if (view) clearPaintedSelection(view);
    containerViews.delete(container);
  },
};
