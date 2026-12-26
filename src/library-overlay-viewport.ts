import { LIBRARY_HOST_BOTTOM_INSET } from "./library-mobile-insets";

export function isLibraryComposingKey(event: KeyboardEvent, composing: boolean): boolean {
  return composing || event.isComposing || event.keyCode === 229;
}

export function mountLibraryOverlayViewport(
  root: HTMLElement,
  host: HTMLElement,
  keyboard?: {
    inputArea: HTMLElement;
    useHostKeyboardHeight?: boolean;
    afterLayout?(visible: { top: number; bottom: number }): void;
  },
): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win) return () => {};

  const visualViewport = win.visualViewport;
  const styleNames = [
    '--obe-home-library-overlay-root-top',
    '--obe-home-library-overlay-top',
    '--obe-home-library-overlay-right',
    '--obe-home-library-overlay-bottom',
    '--obe-home-library-overlay-left',
  ] as const;
  const dataNames = [
    'data-viewport-tight',
    'data-viewport-inset-bottom',
    'data-viewport-visual-clipped',
  ] as const;
  let disposed = false;
  let frame: number | null = null;
  let nativeHeight = 0;
  let cssHeight = 0;
  let restingHeight = win.innerHeight;
  let restingWidth = win.innerWidth;

  const clamp = (value: number, low: number, high: number): number =>
    Math.min(high, Math.max(low, value));

  const focusedKeyboardInput = () => {
    const active = root.ownerDocument.activeElement;
    return Boolean(active && keyboard?.inputArea.contains(active)
      && active.matches("textarea, input[type='text'], input[type='search']"));
  };

  const schedule = (): void => {
    if (disposed || frame !== null) return;
    frame = win.requestAnimationFrame(refresh);
  };

  const setStyleIfChanged = (name: string, value: string): void => {
    if (host.style.getPropertyValue(name) !== value) host.style.setProperty(name, value);
  };

  function refresh(): void {
    frame = null;
    if (disposed || !root.isConnected) return;
    const rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const visualLeft = visualViewport && Number.isFinite(visualViewport.offsetLeft)
      ? visualViewport.offsetLeft
      : 0;
    const visualTop = visualViewport && Number.isFinite(visualViewport.offsetTop)
      ? visualViewport.offsetTop
      : 0;
    const visualWidth = (
      visualViewport && Number.isFinite(visualViewport.width) ? visualViewport.width : 0
    ) || win!.innerWidth || rect.right;
    const visualHeight = (
      visualViewport && Number.isFinite(visualViewport.height) ? visualViewport.height : 0
    ) || win!.innerHeight || rect.bottom;
    const visualRight = visualLeft + visualWidth;
    const visualBottom = visualTop + visualHeight;
    // Some mobile hosts expose only their CSS keyboard height. Intersect
    // absolute bounds so a resized WebView or visual viewport pays it once.
    if (keyboard?.useHostKeyboardHeight) {
      // Retain a confirmed occlusion while focus moves to a book or a button.
      const reported = Number.parseFloat(win!.getComputedStyle(root).getPropertyValue('--keyboard-height'));
      cssHeight = (cssHeight || focusedKeyboardInput()) && reported > 0 && reported < restingHeight ? reported : 0;
      if (!cssHeight && !nativeHeight && !focusedKeyboardInput()) restingHeight = win!.innerHeight;
    }
    const height = nativeHeight || cssHeight;
    const bottomLimit = Math.min(visualBottom, height ? restingHeight - height : Number.POSITIVE_INFINITY);
    const clipped = {
      top: clamp(visualTop - rect.top, 0, rect.height),
      right: clamp(rect.right - visualRight, 0, rect.width),
      bottom: clamp(rect.bottom - bottomLimit, 0, rect.height),
      left: clamp(visualLeft - rect.left, 0, rect.width),
    };

    setStyleIfChanged(styleNames[0], `${rect.top}px`);
    setStyleIfChanged(styleNames[1], `${clipped.top}px`);
    setStyleIfChanged(styleNames[2], `${clipped.right}px`);
    setStyleIfChanged(styleNames[3], `${clipped.bottom}px`);
    setStyleIfChanged(styleNames[4], `${clipped.left}px`);

    const inlineHostBottom = Number.parseFloat(root.style.getPropertyValue(LIBRARY_HOST_BOTTOM_INSET)) || 0;
    const usableBottom = Math.max(clipped.bottom, inlineHostBottom);
    host.toggleAttribute('data-viewport-tight', rect.height - clipped.top - usableBottom < 220);
    host.toggleAttribute('data-viewport-inset-bottom', usableBottom > 0);
    host.toggleAttribute('data-viewport-visual-clipped', clipped.bottom > 0 || (!!keyboard && clipped.top > 0));
    keyboard?.afterLayout?.({
      top: rect.top + clipped.top,
      bottom: rect.bottom - clipped.bottom,
    });
  }

  const handleWindowResize = (): void => {
    if (keyboard?.useHostKeyboardHeight && restingWidth !== win.innerWidth) {
      // Rotation can deliver a WebView already shortened by the keyboard.
      // Only a known full-size axis swap supplies a new baseline while typing.
      // Otherwise use the visible bounds until the keyboard is gone.
      const swapped = win.innerWidth === restingHeight || win.innerHeight === restingWidth;
      restingHeight = focusedKeyboardInput() || nativeHeight || cssHeight
        ? (swapped ? Math.max(restingWidth, win.innerHeight) : 0)
        : win.innerHeight;
      restingWidth = win.innerWidth;
      nativeHeight = 0;
    } else if (!nativeHeight && !cssHeight) {
      if (!focusedKeyboardInput()) restingHeight = win.innerHeight;
      else if (keyboard?.useHostKeyboardHeight && win.innerHeight > restingHeight) restingHeight = win.innerHeight;
    }
    schedule();
  };
  const handleKeyboardShow = (event: Event): void => {
    if (!keyboard || !focusedKeyboardInput()) return;
    const payload = event as Event & {
      keyboardHeight?: unknown;
      detail?: { keyboardHeight?: unknown };
    };
    const height = payload.keyboardHeight ?? payload.detail?.keyboardHeight;
    if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0 || height >= restingHeight) return;
    nativeHeight = height;
    schedule();
  };
  const handleKeyboardHide = (): void => {
    if (keyboard?.useHostKeyboardHeight) {
      restingHeight = Math.max(restingHeight, win.innerHeight);
      cssHeight = 0;
    }
    nativeHeight = 0;
    schedule();
  };
  const resizeObserver = win.ResizeObserver ? new win.ResizeObserver(schedule) : null;
  resizeObserver?.observe(root);
  const mutationObserver = win.MutationObserver ? new win.MutationObserver(schedule) : null;
  mutationObserver?.observe(root, { attributes: true, attributeFilter: ['style'] });
  if (keyboard?.useHostKeyboardHeight) {
    for (const element of [doc.body, doc.documentElement]) {
      mutationObserver?.observe(element, { attributes: true, attributeFilter: ['style'] });
    }
    keyboard.inputArea.addEventListener('focusout', schedule);
    keyboard.inputArea.addEventListener('input', schedule);
  }
  win.addEventListener('resize', handleWindowResize, { passive: true });
  if (keyboard) {
    keyboard.inputArea.addEventListener('focusin', schedule);
    win.addEventListener('keyboardWillShow', handleKeyboardShow);
    win.addEventListener('keyboardDidShow', handleKeyboardShow);
    win.addEventListener('keyboardDidHide', handleKeyboardHide);
  }
  win.addEventListener('scroll', schedule, { passive: true });
  visualViewport?.addEventListener('resize', schedule, { passive: true });
  visualViewport?.addEventListener('scroll', schedule, { passive: true });
  refresh();

  return (): void => {
    if (disposed) return;
    disposed = true;
    if (frame !== null) win.cancelAnimationFrame(frame);
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    if (keyboard?.useHostKeyboardHeight) {
      keyboard.inputArea.removeEventListener('focusout', schedule);
      keyboard.inputArea.removeEventListener('input', schedule);
    }
    win.removeEventListener('resize', handleWindowResize);
    if (keyboard) {
      keyboard.inputArea.removeEventListener('focusin', schedule);
      win.removeEventListener('keyboardWillShow', handleKeyboardShow);
      win.removeEventListener('keyboardDidShow', handleKeyboardShow);
      win.removeEventListener('keyboardDidHide', handleKeyboardHide);
    }
    win.removeEventListener('scroll', schedule);
    visualViewport?.removeEventListener('resize', schedule);
    visualViewport?.removeEventListener('scroll', schedule);
    for (const name of styleNames) host.style.removeProperty(name);
    for (const name of dataNames) host.removeAttribute(name);
  };
}

export function mountBackupOverlayViewport(root: HTMLElement, host: HTMLElement, inputArea: HTMLElement): () => void {
  const shortCatalog = 'data-backup-short-catalog';
  const release = mountLibraryOverlayViewport(root, host, {
    inputArea, useHostKeyboardHeight: true,
    afterLayout({ top, bottom }) {
      // Retain the same scroller when focus moves to a result or a footer action.
      const compact = host.hasAttribute('data-viewport-visual-clipped') || bottom - top < 480;
      host.toggleAttribute(shortCatalog, compact);
      const field = inputArea.ownerDocument.activeElement;
      if (!field?.matches('input.obe-v3-asset-import-search') || !inputArea.contains(field)) return;
      const scroller = field.closest(compact
        ? '.obe-v3-backup-restore[data-obe-backup-screen="catalog"]'
        : '.obe-v3-backup-body');
      if (!scroller) return;
      const frame = scroller.getBoundingClientRect();
      const box = field.getBoundingClientRect();
      const start = Math.max(frame.top, top) + 8;
      const end = Math.min(frame.bottom, bottom) - 8;
      if (box.top < start) scroller.scrollTop += box.top - start;
      else if (box.bottom > end) scroller.scrollTop += box.bottom - end;
    },
  });
  return () => {
    release();
    host.removeAttribute(shortCatalog);
  };
}
