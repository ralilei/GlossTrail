import { PAGE_BLOCK_EDGE_TOLERANCE, pageInsetFromBottom } from "./page-effects";

type PlacementMode = 'desktop' | 'mobile-edit' | 'mobile-new';
type BlockPosition = { x: number; bottom: number };
type ToolbarPosition = { left: number; top: number };

const dockedClass = 'obe-hl-popup-docked';

function withinInsets(position: number, extent: number, size: number, inset: number): number {
  return Math.max(inset, Math.min(position, extent - size - inset));
}

function centeredLeft(box: DOMRect, anchor: DOMRect, width: number): number {
  return anchor.left - box.left + (anchor.width - width) / 2;
}

function desktopPosition(
  box: DOMRect,
  clientWidth: number,
  anchor: DOMRect,
  width: number,
  height: number,
): ToolbarPosition {
  const above = anchor.top - box.top - height - 10;
  const top = above < 4 ? anchor.bottom - box.top + 10 : above;
  return {
    left: withinInsets(centeredLeft(box, anchor, width), clientWidth, width, 6),
    top: withinInsets(top, box.height, height, 6),
  };
}

function mobileTop(box: DOMRect, anchor: DOMRect | null, height: number, creating: boolean): number {
  const restingTop = box.height - 74 - height;
  if (anchor === null) {
    return restingTop;
  }

  const below = anchor.bottom - box.top + (creating ? 48 : 14);
  if (below <= restingTop) {
    return below;
  }

  const above = anchor.top - box.top - height - (creating ? 56 : 12);
  if (above > 8) {
    return above;
  }

  const closerAbove = anchor.top - box.top - height - 12;
  return closerAbove > 8 ? closerAbove : restingTop;
}

function mobilePosition(
  box: DOMRect,
  selection: DOMRect | null | undefined,
  width: number,
  height: number,
  creating: boolean,
): ToolbarPosition {
  const anchor = selection && (selection.width > 0 || selection.height > 0) ? selection : null;
  return {
    left: Math.round(withinInsets(centeredLeft(box, anchor ?? box, width), box.width, width, 8)),
    top: Math.round(Math.max(8, mobileTop(box, anchor, height, creating))),
  };
}

export function placeTools(
  root: HTMLElement,
  popup: HTMLElement,
  selection: DOMRect | null | undefined,
  mode: PlacementMode,
  fallbackWidth: number,
  fallbackHeight: number,
): void {
  const desktop = mode === 'desktop';
  if (desktop) {
    popup.classList.remove(dockedClass);
  } else {
    popup.classList.add(dockedClass);
    popup.style.removeProperty('right');
    popup.style.removeProperty('bottom');
  }

  const box = root.getBoundingClientRect();
  const width = popup.offsetWidth || fallbackWidth;
  const height = popup.offsetHeight || fallbackHeight;
  const position = desktop
    ? desktopPosition(box, root.clientWidth, selection ?? box, width, height)
    : mobilePosition(box, selection, width, height, mode === 'mobile-new');
  popup.style.left = `${position.left}px`;
  popup.style.top = `${position.top}px`;
}

export function lineGutter(width: number, minimum: number, chars: number, fontPx: number): number {
  if (!(chars > 0 && fontPx > 0)) {
    return minimum;
  }
  const lineWidth = chars * fontPx / 2;
  return Math.max(minimum, Math.round((width - lineWidth) / 2));
}

const pageContent = 'h1, h2, h3, h4, h5, h6, p, li, dt, dd, pre, blockquote, figure, img, table';

export function countUnmeasuredPages(surface: HTMLElement, tail: Element, pitch: number): number {
  if (!Number.isFinite(pitch) || pitch <= 0) {
    return 1;
  }

  const left = surface.getBoundingClientRect().left;
  const tailExtent = tail.getBoundingClientRect().right - left;
  if (Number.isFinite(tailExtent) && tailExtent > 0) {
    return Math.max(1, Math.ceil(tailExtent / pitch));
  }

  const content = surface.querySelectorAll(pageContent);
  let extent = 0;
  for (let index = 0; index < content.length; index++) {
    const itemExtent = content[index].getBoundingClientRect().right - left;
    if (Number.isFinite(itemExtent)) {
      extent = Math.max(extent, itemExtent);
    }
  }
  return Math.max(1, Math.ceil(extent / pitch));
}

export class ShortPageCache {
  private positions: BlockPosition[] | undefined;
  private readonly values = new Map<number, number>();
  private spreadBottoms: ReadonlyMap<number, number> | undefined;
  private spreadSurface: HTMLElement | null = null;
  private spreadWidth = 0;
  private spreadAlignment: "center" | "bottom" | undefined;
  private readonly spreadInsets = new Map<number, number>();

  clear(): void {
    this.positions = undefined;
    this.values.clear();
    this.spreadBottoms = undefined;
    this.spreadSurface = null;
    this.spreadInsets.clear();
  }

  read(
    page: number,
    surface: HTMLElement,
    blocks: () => Element[],
    evaluate: (items: readonly BlockPosition[]) => number,
  ): number {
    const cached = this.values.get(page);
    if (cached !== undefined) {
      return cached;
    }

    let value = 0;
    try {
      if (this.positions === undefined) {
        const origin = surface.getBoundingClientRect();
        this.positions = blocks().map((block) => {
          const rect = block.getBoundingClientRect();
          return { x: rect.left - origin.left, bottom: rect.bottom - origin.top };
        });
      }
      value = evaluate(this.positions);
    } catch {
      value = 0;
    }

    this.values.set(page, value);
    return value;
  }

  readSpread(
    page: number,
    surface: HTMLElement,
    blocks: () => Element[],
    width: number,
    align: "center" | "bottom",
  ): number {
    if (!Number.isFinite(width) || width <= 0) return 0;
    if (this.spreadSurface !== surface || this.spreadWidth !== width) {
      this.spreadSurface = surface;
      this.spreadWidth = width;
      this.spreadBottoms = undefined;
      this.spreadInsets.clear();
    }
    if (this.spreadAlignment !== align) {
      this.spreadAlignment = align;
      this.spreadInsets.clear();
    }
    const cached = this.spreadInsets.get(page);
    if (cached !== undefined) return cached;

    let value = 0;
    try {
      if (this.spreadBottoms === undefined) {
        const origin = surface.getBoundingClientRect();
        const bottoms = new Map<number, number>();
        for (const block of blocks()) {
          const rect = block.getBoundingClientRect();
          const x = rect.left - origin.left, bottom = rect.bottom - origin.top;
          if (!Number.isFinite(x) || !Number.isFinite(bottom) || bottom <= 0) continue;
          const estimated = Math.floor((x + PAGE_BLOCK_EDGE_TOLERANCE) / width);
          if (!Number.isSafeInteger(estimated)) continue;
          // Use the same edge comparison as the per-page calculation. The
          // adjacent pages account for rounding at fractional column boundaries.
          for (let shift = -1; shift <= 1; shift++) {
            const candidate = estimated + shift;
            if (candidate < 0) continue;
            const offset = x - candidate * width + PAGE_BLOCK_EDGE_TOLERANCE;
            if (offset >= 0 && offset < width && bottom > (bottoms.get(candidate) ?? 0)) {
              bottoms.set(candidate, bottom);
            }
          }
        }
        this.spreadBottoms = bottoms;
      }
      value = pageInsetFromBottom(surface.clientHeight, this.spreadBottoms.get(page) ?? 0, align);
    } catch {
      value = 0;
    }
    this.spreadInsets.set(page, value);
    return value;
  }
}
