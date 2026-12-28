export function measureEpubTargetSpreads(
  pager: {
    flow: HTMLElement;
    clip?: HTMLElement;
    sw: number;
    total: number;
    scrollMode?: boolean;
  },
): (target?: Element | null) => number | null {
  const flow = pager?.flow;
  const total = pager?.total;

  if (!flow || !Number.isSafeInteger(total) || total <= 0) {
    return () => null;
  }

  const scrolling = pager.scrollMode === true;
  let stride: number;
  let origin: number;

  if (scrolling) {
    const clip = pager.clip;
    if (!clip) return () => null;

    stride = clip.clientHeight;
    if (!Number.isFinite(stride) || stride <= 0) return () => null;

    origin = clip.getBoundingClientRect().top - clip.scrollTop;
  } else {
    stride = pager.sw;
    if (!Number.isFinite(stride) || stride <= 0) return () => null;

    origin = flow.getBoundingClientRect().left - flow.scrollLeft;
  }

  return (target?: Element | null): number | null => {
    if (!target || !flow.contains(target) || target.closest('[hidden]')) {
      return null;
    }

    const isUsable = (rect: DOMRectReadOnly): boolean =>
      rect.height > 0 &&
      (rect.width > 0 || (rect.width === 0 && target.matches('a,span')));

    const fragments = target.getClientRects();
    let coordinate: number | null = null;

    if (fragments.length > 0) {
      for (let index = 0; index < fragments.length; index += 1) {
        const fragment = fragments[index];
        if (isUsable(fragment)) {
          coordinate = scrolling ? fragment.top : fragment.left;
          break;
        }
      }
      if (coordinate === null) return null;
    } else {
      const bounds = target.getBoundingClientRect();
      if (!isUsable(bounds)) return null;
      coordinate = scrolling ? bounds.top : bounds.left;
    }

    const distance = coordinate - origin;
    if (!Number.isFinite(distance) || distance < -1) return null;

    const index = Math.floor(Math.max(0, distance) / stride);
    return index < total ? index : null;
  };
}

export function chapterOutsideViewport(
  chapter: Element,
  viewport: Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>,
): boolean {
  const fragments = chapter.getClientRects();
  let hasPositiveAreaFragment = false;

  for (let index = 0; index < fragments.length; index += 1) {
    const fragment = fragments[index];
    if (!(fragment.width > 0 && fragment.height > 0)) continue;

    hasPositiveAreaFragment = true;
    const overlaps =
      fragment.right > viewport.left &&
      fragment.left < viewport.right &&
      fragment.bottom > viewport.top &&
      fragment.top < viewport.bottom;

    if (overlaps) return false;
  }

  return hasPositiveAreaFragment;
}

export type ReaderLeafHost = "desktop" | "mobile";

/** A workspace leaf can reach under a floating host bar. Observe its overlap
 * locally. Fullscreen Readers use the OS safe area and their existing owner. */
export function observeReaderLeafInsets(root: HTMLElement, controls: HTMLElement, host: ReaderLeafHost): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win) return () => {};
  const reserve = (property: string) => {
    const saved = root.style.getPropertyValue(property);
    const priority = root.style.getPropertyPriority(property);
    return (overlap: number): void => {
      const value = overlap > 0 ? `${Math.ceil(overlap)}px` : saved;
      if (root.style.getPropertyValue(property) !== value || root.style.getPropertyPriority(property) !== (overlap ? "" : priority)) {
        root.style.setProperty(property, value, overlap ? "" : priority);
      }
    };
  };
  const setBottom = reserve("--obe-reader-leaf-bottom-inset");
  const setTop = host === "mobile" ? reserve("--obe-reader-leaf-top-inset") : null;
  const selectors = host === "desktop" ? ".status-bar" : ".mobile-navbar,.mobile-toolbar";
  let bars: HTMLElement[] | null = null;
  let frame = 0;
  let disposed = false;
  const sizes = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(schedule) : null;
  const changes = typeof win.MutationObserver === "function" ? new win.MutationObserver(schedule) : null;
  const viewport = host === "mobile" ? win.visualViewport : null;

  function measure() {
    if (disposed) return;
    const candidates = Array.from(doc.querySelectorAll<HTMLElement>(selectors))
      .filter(bar => !bar.closest(".workspace-leaf-content,.obe-reader-v2"));
    // A mobile file reader is an ItemView. Only the header of this leaf
    // can occlude it. A different tab may share the same screen coordinates.
    const owner = host === "mobile" && root.parentElement !== doc.body ? root.parentElement : null;
    const header = owner?.querySelector<HTMLElement>(":scope > .view-header");
    if (header) candidates.push(header);
    if (!bars || bars.length !== candidates.length || candidates.some((bar, index) => bar !== bars?.[index])) {
      // Observe replacements at the previous and current insertion points,
      // without reacting to document-wide content mutations.
      const parents = new Set([doc.body, owner, doc.querySelector(".app-container"),
        ...[...(bars ?? []), ...candidates].map(bar => bar.parentElement)]);
      bars = candidates;
      sizes?.disconnect();
      changes?.disconnect();
      sizes?.observe(root);
      sizes?.observe(controls);
      for (const parent of parents) if (parent) changes?.observe(parent,
        { childList: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
      for (const bar of bars) {
        sizes?.observe(bar);
        changes?.observe(bar, { attributes: true, attributeFilter: ["class", "style", "hidden"] });
      }
    }

    const surface = root.getBoundingClientRect();
    // Hidden leaves have no geometry. Keep the last insets until the leaf
    // is measurable again, or showing it briefly resizes the entire chapter.
    if (!root.isConnected || surface.width <= 0) return;
    const controlHeight = controls.getBoundingClientRect().height;
    const bottom = viewport ? Math.min(surface.bottom, viewport.offsetTop + viewport.height) : surface.bottom;
    let inset = 0, topInset = 0;
    if (controlHeight > 0) {
      for (const bar of bars) {
        const style = win!.getComputedStyle(bar);
        if (style.visibility !== "visible" || style.display === "none" || style.opacity === "0") continue;
        const rect = bar.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || rect.right <= surface.left || rect.left >= surface.right) continue;
        if (bar === header) {
          if (rect.top < surface.top + controlHeight && rect.bottom > surface.top && rect.bottom < bottom) {
            topInset = rect.bottom - surface.top;
          }
        } else if (rect.bottom > bottom - controlHeight && rect.top < bottom && rect.top > surface.top) {
          inset = Math.max(inset, surface.bottom - rect.top);
        }
      }
    }
    setTop?.(topInset);
    setBottom(inset);
  }

  function schedule() {
    if (disposed || frame || !win) return;
    frame = win.requestAnimationFrame(() => { frame = 0; measure(); });
  }

  function onTransitionEnd(event: Event) {
    if (event.target instanceof win!.Node && bars?.some(bar => (event.target as Node).contains(bar))) schedule();
  }

  win.addEventListener("resize", schedule);
  doc.addEventListener("transitionend", onTransitionEnd);
  viewport?.addEventListener("resize", schedule);
  viewport?.addEventListener("scroll", schedule);
  measure();
  return () => {
    if (disposed) return;
    disposed = true;
    win.cancelAnimationFrame(frame);
    win.removeEventListener("resize", schedule);
    doc.removeEventListener("transitionend", onTransitionEnd);
    viewport?.removeEventListener("resize", schedule);
    viewport?.removeEventListener("scroll", schedule);
    sizes?.disconnect();
    changes?.disconnect();
    setTop?.(0);
    setBottom(0);
  };
}
