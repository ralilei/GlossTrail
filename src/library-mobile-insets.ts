export const LIBRARY_HOST_BOTTOM_INSET = '--obe-home-library-host-bottom-inset';

export interface LibraryMobileInsetsOptions {
  /** Optional fixture seam; production probes the two best-effort host selectors below. */
  getHostToolbars?: () => readonly HTMLElement[];
}

export interface LibraryMobileInsetsHandle {
  /** Re-read the current host geometry synchronously. */
  refresh(): void;
  /** Release observers/listeners and restore the root's previous inline value. */
  dispose(): void;
}

export function mountLibraryMobileInsets(
  root: HTMLElement,
  options?: LibraryMobileInsetsOptions,
): LibraryMobileInsetsHandle {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const rootStyle = root.style;
  const originalInset = rootStyle.getPropertyValue(LIBRARY_HOST_BOTTOM_INSET);
  const originalInsetPriority = rootStyle.getPropertyPriority(LIBRARY_HOST_BOTTOM_INSET);

  let disposed = false;
  let frame = 0;
  let currentBars: HTMLElement[] = [];
  let currentParents: (HTMLElement | null)[] = [];
  const unsubscribers: Array<() => void> = [];
  const Resize = win?.ResizeObserver, Mutation = win?.MutationObserver;
  const resizeObserver = Resize ? new Resize(schedule) : null;
  const toolbarMutationObserver = Mutation ? new Mutation(schedule) : null;
  const bodyMutationObserver = Mutation && doc.body ? new Mutation(schedule) : null;
  if (doc.body) bodyMutationObserver?.observe(doc.body, { childList: true, attributes: true, attributeFilter: ['class', 'style'] });

  const writeInset = (value: number): void => {
    const next = `${Math.ceil(Math.max(0, value))}px`;
    if (rootStyle.getPropertyValue(LIBRARY_HOST_BOTTOM_INSET) !== next) {
      rootStyle.setProperty(LIBRARY_HOST_BOTTOM_INSET, next);
    }
  };

  const readCandidates = (): HTMLElement[] => {
    try {
      const raw = options?.getHostToolbars
        ? options.getHostToolbars()
        : Array.from(doc.querySelectorAll<HTMLElement>('.mobile-navbar, .mobile-toolbar'));
      const result: HTMLElement[] = [];
      const seen = new Set<HTMLElement>();
      for (const node of raw) {
        if (
          node &&
          node.ownerDocument === doc &&
          node.isConnected &&
          !seen.has(node)
        ) {
          seen.add(node);
          result.push(node);
        }
      }
      return result;
    } catch {
      return [];
    }
  };

  const sameOrderedSet = (
    barsA: readonly HTMLElement[],
    parentsA: readonly (HTMLElement | null)[],
    barsB: readonly HTMLElement[],
    parentsB: readonly (HTMLElement | null)[],
  ): boolean =>
    barsA.length === barsB.length &&
    parentsA.length === parentsB.length &&
    barsA.every((bar, index) => bar === barsB[index] && parentsA[index] === parentsB[index]);

  function schedule(): void {
    if (!win || disposed || frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      refresh();
    });
  }

  const updateCandidates = (): void => {
    const nextBars = readCandidates();
    const nextParents = nextBars.map((bar) => bar.parentElement);
    if (sameOrderedSet(currentBars, currentParents, nextBars, nextParents)) return;
    for (const bar of currentBars) resizeObserver?.unobserve(bar);
    currentBars = nextBars;
    currentParents = nextParents;
    // Keep the previous parent watches during an empty interval so replacements
    // inside the same host container are discovered without observing the subtree.
    if (nextBars.length === 0) return;
    toolbarMutationObserver?.disconnect();
    const targets = new Map<HTMLElement, boolean>();
    const watch = (node: HTMLElement | null, children = false) => {
      if (node) targets.set(node, children || targets.get(node) === true);
    };
    nextBars.forEach((bar, index) => {
      resizeObserver?.observe(bar);
      watch(bar);
      const parent = nextParents[index];
      watch(parent, true);
      for (let ancestor = parent?.parentElement; ancestor; ancestor = ancestor.parentElement) {
        watch(ancestor);
        if (ancestor === doc.documentElement) break;
      }
    });
    for (const [element, children] of targets) {
      toolbarMutationObserver?.observe(element, { attributes: true, attributeFilter: ['class', 'style', 'hidden'],
        ...(children ? { childList: true } : {}) });
    }
  };

  const isVisibleThroughBody = (bar: HTMLElement): boolean => {
    if (!bar.isConnected) return false;
    for (let node: HTMLElement | null = bar; node; node = node.parentElement) {
      const style = win!.getComputedStyle(node);
      const opacity = Number(style.opacity);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
        || style.getPropertyValue('content-visibility') === 'hidden' || (Number.isFinite(opacity) && opacity === 0)) return false;
      if (node === doc.body) break;
    }
    return true;
  };

  function refresh(): void {
    if (disposed) return;
    updateCandidates();
    if (!root.isConnected || currentBars.length === 0 || !win) {
      writeInset(0);
      return;
    }
    const rootRect = root.getBoundingClientRect();
    if (rootRect.width <= 0 || rootRect.height <= 0) {
      writeInset(0);
      return;
    }

    const visualViewport = win.visualViewport;
    const visualTop = visualViewport && Number.isFinite(visualViewport.offsetTop) ? visualViewport.offsetTop : 0;
    const visualBottom = visualViewport && Number.isFinite(visualViewport.height) ? visualTop + visualViewport.height : win.innerHeight;
    const safeArea = Math.max(0, Number.parseFloat(win.getComputedStyle(root).getPropertyValue('--safe-area-inset-bottom')) || 0);
    const tolerance = Math.max(16, safeArea);
    let highestTop = Number.POSITIVE_INFINITY;

    for (const bar of currentBars) {
      if (!isVisibleThroughBody(bar)) continue;
      const rect = bar.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const overlap = Math.min(rect.right, rootRect.right) - Math.max(rect.left, rootRect.left);
      if (!(overlap > 0)) continue;

      const reachesVisualBottom =
        rect.top < visualBottom && rect.bottom >= visualBottom - tolerance;
      const reachesRootBottom =
        rect.top < rootRect.bottom &&
        rect.bottom >= rootRect.bottom - tolerance &&
        rect.top < visualBottom &&
        rect.bottom > visualTop;
      if (reachesVisualBottom || reachesRootBottom) highestTop = Math.min(highestTop, rect.top);
    }

    if (!Number.isFinite(highestTop)) {
      writeInset(0);
      return;
    }
    const clampedTop = Math.max(rootRect.top, highestTop);
    writeInset(rootRect.bottom - clampedTop);
  }

  const listen = (target: EventTarget | null | undefined, event: string) => {
    if (!target) return;
    target.addEventListener(event, schedule, { passive: true });
    unsubscribers.push(() => target.removeEventListener(event, schedule));
  };
  resizeObserver?.observe(root);
  listen(win, 'resize');
  listen(win, 'scroll');
  listen(win?.visualViewport, 'resize');
  listen(win?.visualViewport, 'scroll');
  refresh();

  return {
    refresh,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (win && frame) win.cancelAnimationFrame(frame);
      frame = 0;
      resizeObserver?.disconnect();
      toolbarMutationObserver?.disconnect();
      bodyMutationObserver?.disconnect();
      for (const remove of unsubscribers.splice(0).reverse()) remove();
      if (originalInset) {
        rootStyle.setProperty(LIBRARY_HOST_BOTTOM_INSET, originalInset, originalInsetPriority);
      } else {
        rootStyle.removeProperty(LIBRARY_HOST_BOTTOM_INSET);
      }
    },
  };
}
