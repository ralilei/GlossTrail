import { createEl } from "./document-elements";
import { isolateReaderSettingsBackground } from './reader-settings-overlay';

export interface EpubImageViewerOptions {
  root: HTMLElement;
  image: HTMLImageElement;
  isCurrent(): boolean;
  uiText: (key: string, ...args: unknown[]) => string;
  icon: (element: HTMLElement, name: string) => void;
  onClosed?: () => void;
}
export interface EpubImageViewer {
  readonly element: HTMLElement;
  show(trigger?: HTMLElement | null): boolean;
  requestClose(): boolean;
  dispose(): void;
}

type Point = { x: number; y: number };
type AnchoredPoint = { image: Point; at: Point };
type Mode = 'fit' | 'actual' | 'custom';
const positive = (n: number): boolean => Number.isFinite(n) && n > 0;
const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, n));

export function createEpubImageViewer(options: EpubImageViewerOptions): EpubImageViewer {
  const { root, image: original, uiText: t } = options;
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] => {
    const element = createEl(doc, tag);
    element.className = className;
    return element;
  };
  const capturedSource = original.currentSrc || original.getAttribute('src') || '';
  const allowedSource = capturedSource.length <= 11_000_000 &&
    /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(capturedSource);

  const overlay = make('div', 'obe-epub-image-viewer');
  overlay.hidden = true;
  overlay.inert = true;
  const panel = make('section', 'obe-epub-image-panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', t('Image viewer'));
  const tools = make('div', 'obe-epub-image-tools');
  tools.setAttribute('role', 'group');
  tools.setAttribute('aria-label', t('Image controls'));
  const modeButton = make('button', 'obe-epub-image-action obe-epub-image-mode');
  modeButton.type = 'button';
  modeButton.dataset.imageAction = 'mode';
  modeButton.setAttribute('aria-label', t('Actual image size'));
  modeButton.title = t('Actual image size');
  tools.append(modeButton);
  options.icon(modeButton, 'square');
  modeButton.replaceChildren();
  const modeIcon = make('span', 'obe-epub-image-toggle-icon');
  modeIcon.setAttribute('aria-hidden', 'true');
  modeButton.append(modeIcon);
  const scaleOutput = make('output', 'obe-epub-image-scale');
  scaleOutput.setAttribute('aria-live', 'polite');
  scaleOutput.setAttribute('aria-label', t('Image scale'));
  const closeButton = make('button', 'obe-epub-image-action obe-epub-image-close');
  closeButton.type = 'button';
  closeButton.dataset.imageAction = 'close';
  closeButton.setAttribute('aria-label', t('Close image viewer'));
  closeButton.title = t('Close image viewer');
  tools.append(scaleOutput, closeButton);
  options.icon(closeButton, 'x');
  const viewport = make('div', 'obe-epub-image-viewport');
  viewport.setAttribute('role', 'group');
  viewport.setAttribute('aria-label', t('Image. Drag to pan or use two fingers to zoom.'));
  viewport.tabIndex = 0;
  const canvas = make('div', 'obe-epub-image-canvas');
  const picture = make('img', 'obe-epub-image-picture');
  picture.alt = original.alt || '';
  picture.draggable = false;
  canvas.append(picture);
  viewport.append(canvas);
  const status = make('div', 'obe-epub-image-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  panel.append(tools, viewport, status);
  overlay.append(panel);
  root.append(overlay);

  let shown = false, disposed = false, generation = 0;
  let trigger: HTMLElement | null = null;
  let naturalWidth = 0, naturalHeight = 0;
  let measuredWidth = 0, measuredHeight = 0, scale = 1, fitScale = 1;
  let drawX = 0, drawY = 0, canvasWidth = 0, canvasHeight = 0;
  let mode: Mode = 'fit', failed = false, frame: number | null = null;
  let releaseBackground: (() => void) | null = null;
  let suppressPointerClick = false, blocked = false;
  const pointers = new Map<number, Point>();
  let tapCandidate: { id: number; at: Point } | null = null;
  let gesture:
    | { kind: 'pan'; id: number; at: Point; left: number; top: number }
    | { kind: 'pinch'; scale: number; distance: number; image: Point }
    | null = null;
  let resizeObserver: ResizeObserver | null = null;

  const ownerCurrent = (): boolean => !disposed && options.isCurrent() && root.contains(overlay);
  const current = (): boolean => shown && ownerCurrent();
  const ready = (): boolean => current() && !failed && naturalWidth > 0 &&
    naturalHeight > 0 && measuredWidth > 0 && measuredHeight > 0;
  const center = (): Point => ({ x: measuredWidth / 2, y: measuredHeight / 2 });
  const localPoint = (point: Point): Point => {
    const rect = viewport.getBoundingClientRect();
    return { x: point.x - rect.left - viewport.clientLeft, y: point.y - rect.top - viewport.clientTop };
  };
  const anchorAt = (at: Point): Point => ({
    x: clamp((viewport.scrollLeft + at.x - drawX) / scale, 0, naturalWidth),
    y: clamp((viewport.scrollTop + at.y - drawY) / scale, 0, naturalHeight),
  });
  const setScroll = (left: number, top: number): void => {
    viewport.scrollLeft = clamp(left, 0, Math.max(0, canvasWidth - measuredWidth));
    viewport.scrollTop = clamp(top, 0, Math.max(0, canvasHeight - measuredHeight));
  };
  const applyLayout = (anchor: AnchoredPoint | null): void => {
    if (!ready()) { paintControls(); return; }
    const imageWidth = naturalWidth * scale, imageHeight = naturalHeight * scale;
    canvasWidth = Math.max(measuredWidth, imageWidth);
    canvasHeight = Math.max(measuredHeight, imageHeight);
    drawX = (canvasWidth - imageWidth) / 2;
    drawY = (canvasHeight - imageHeight) / 2;
    canvas.style.width = `${canvasWidth}px`;
    canvas.style.height = `${canvasHeight}px`;
    picture.style.width = `${imageWidth}px`;
    picture.style.height = `${imageHeight}px`;
    picture.style.left = `${drawX}px`;
    picture.style.top = `${drawY}px`;
    if (anchor) {
      setScroll(anchor.image.x * scale + drawX - anchor.at.x, anchor.image.y * scale + drawY - anchor.at.y);
    } else setScroll(0, 0);
    paintControls();
  };
  const focus = (element: HTMLElement): void => element.focus({ preventScroll: true });
  const setToolbarVisible = (visible: boolean): void => {
    if (!visible && tools.contains(doc.activeElement)) focus(viewport);
    tools.hidden = !visible;
    tools.inert = !visible;
    panel.dataset.controlsVisible = String(visible);
  };
  const paintControls = (): void => {
    const isReady = ready();
    modeButton.disabled = !isReady;
    viewport.tabIndex = isReady ? 0 : -1;
    const label = mode === 'fit' ? t('Actual image size') : t('Fit image');
    const iconName = mode === 'fit' ? 'square' : 'scan';
    modeButton.setAttribute('aria-label', label);
    modeButton.title = label;
    if (modeIcon.dataset.iconMode !== iconName) {
      modeIcon.replaceChildren();
      options.icon(modeIcon, iconName);
      modeIcon.dataset.iconMode = iconName;
    }
    panel.dataset.mode = mode;
    panel.dataset.scale = String(scale);
    panel.dataset.ready = String(isReady);
    panel.setAttribute('aria-busy', String(!failed && !isReady));
    scaleOutput.textContent = isReady ? `${Math.round(scale * 1000) / 10}%` : '';
    status.setAttribute('role', failed ? 'alert' : 'status');
    status.textContent = failed ? t('Image unavailable') : isReady ? '' : t('Loading image…');
    status.hidden = isReady;
  };
  const measure = (): void => {
    if (!current()) return;
    const oldAnchor = ready() ? anchorAt(center()) : null;
    const rect = viewport.getBoundingClientRect();
    measuredWidth = viewport.clientWidth || rect.width;
    measuredHeight = viewport.clientHeight || rect.height;
    if (naturalWidth > 0 && naturalHeight > 0 && measuredWidth > 0 && measuredHeight > 0) {
      fitScale = Math.max(0.000001, Math.min(1, measuredWidth / naturalWidth, measuredHeight / naturalHeight));
      if (mode === 'fit') scale = fitScale;
      else if (mode === 'actual') scale = 1;
      else scale = clamp(scale, Math.max(0.000001, Math.min(fitScale, 0.1)), 8);
    }
    applyLayout(mode === 'fit' || !oldAnchor ? null : { image: oldAnchor, at: center() });
  };
  const acceptImage = (): void => {
    if (!current() || failed) return;
    // Only decoded dimensions are valid, including a fallback from the same source.
    const sourceNow = original.currentSrc || original.getAttribute('src') || '';
    const sameSource = sourceNow === capturedSource;
    const width = picture.naturalWidth || (sameSource ? original.naturalWidth : 0);
    const height = picture.naturalHeight || (sameSource ? original.naturalHeight : 0);
    if (positive(width) && positive(height)) {
      naturalWidth = width;
      naturalHeight = height;
    }
    measure();
  };
  const cancelFrame = (): void => {
    if (frame !== null) win?.cancelAnimationFrame(frame);
    frame = null;
  };
  const releasePointer = (id: number): void => {
    try { if (viewport.hasPointerCapture?.(id)) viewport.releasePointerCapture(id); }
    catch { /* Native capture may already be gone. */ }
  };
  const cancelPointers = (): void => {
    const ids = Array.from(pointers.keys());
    pointers.clear();
    gesture = null;
    tapCandidate = null;
    blocked = false;
    if (ids.length) suppressPointerClick = true;
    for (const id of ids) releasePointer(id);
    scaleOutput.setAttribute('aria-live', 'polite');
  };
  const resetGesture = (): void => {
    if (blocked) { gesture = null; return; }
    const entries = Array.from(pointers.entries());
    if (entries.length === 1) {
      const [id, at] = entries[0];
      gesture = { kind: 'pan', id, at, left: viewport.scrollLeft, top: viewport.scrollTop };
    } else if (entries.length === 2) {
      const rawA = entries[0][1], rawB = entries[1][1];
      const at = localPoint({ x: (rawA.x + rawB.x) / 2, y: (rawA.y + rawB.y) / 2 });
      gesture = {
        kind: 'pinch', scale, distance: Math.max(1, Math.hypot(rawA.x - rawB.x, rawA.y - rawB.y)),
        image: anchorAt(at),
      };
    } else gesture = null;
  };
  const setMode = (next: 'fit' | 'actual'): void => {
    if (!ready()) return;
    cancelPointers();
    const at = center();
    const imageAnchor = next === 'actual' ? anchorAt(at) : null;
    mode = next;
    scale = next === 'fit' ? fitScale : 1;
    applyLayout(imageAnchor ? { image: imageAnchor, at } : null);
  };
  const zoomTo = (next: number, at: Point = center(), imageAnchor?: Point): void => {
    if (!ready() || !Number.isFinite(next)) return;
    const image = imageAnchor ?? anchorAt(at);
    const min = Math.max(0.000001, Math.min(fitScale, 0.1));
    scale = clamp(next, min, 8);
    mode = 'custom';
    applyLayout({ image, at });
  };
  const failImage = (): void => {
    if (!current()) return;
    failed = true;
    cancelPointers();
    setToolbarVisible(true);
    paintControls();
  };
  const requestClose = (): boolean => {
    if (!shown) return true;
    if (!current()) return false;
    shown = false;
    generation++;
    cancelPointers();
    overlay.hidden = true;
    overlay.inert = true;
    cancelFrame();
    releaseBackground?.();
    releaseBackground = null;
    const target = trigger?.isConnected && root.contains(trigger) &&
      !trigger.closest('[inert],[hidden]') ? trigger : root;
    trigger = null;
    if (options.isCurrent()) focus(target);
    options.onClosed?.();
    return true;
  };
  const onModeClick = (): void => {
    if (!ready() || modeButton.disabled || tools.hidden) return;
    setMode(mode === 'fit' ? 'actual' : 'fit');
  };
  const onCloseClick = (): void => { requestClose(); };
  const onBackdropClick = (event: MouseEvent): void => {
    if (event.target === overlay) requestClose();
  };
  const onViewportClick = (event: MouseEvent): void => {
    event.stopPropagation();
    if (!ready() || pointers.size) return;
    // A completed pointer already handled the tap. Keep click-only activation working.
    const pointerStyle = event.detail > 0 || ('pointerId' in event && typeof event.pointerId === 'number' && event.pointerId >= 0);
    if (pointerStyle && suppressPointerClick) { suppressPointerClick = false; return; }
    setToolbarVisible(tools.hidden);
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (!ready() || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const at = { x: event.clientX, y: event.clientY };
    pointers.set(event.pointerId, at);
    suppressPointerClick = true;
    tapCandidate = pointers.size === 1 ? { id: event.pointerId, at } : null;
    if (pointers.size > 2) {
      blocked = true;
      gesture = null;
    } else resetGesture();
    scaleOutput.setAttribute('aria-live', 'off');
    try { viewport.setPointerCapture?.(event.pointerId); }
    catch { /* A detached or synthetic pointer cannot acquire capture. */ }
  };
  const onPointerMove = (event: PointerEvent): void => {
    if (!current()) { cancelPointers(); return; }
    if (!ready() || !pointers.has(event.pointerId)) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) { cancelPointers(); return; }
    const at = { x: event.clientX, y: event.clientY };
    if (tapCandidate?.id === event.pointerId &&
        Math.hypot(at.x - tapCandidate.at.x, at.y - tapCandidate.at.y) > 6) tapCandidate = null;
    pointers.set(event.pointerId, at);
    event.preventDefault();
    event.stopPropagation();
    if (blocked || !gesture) return;
    if (gesture.kind === 'pan' && gesture.id === event.pointerId) {
      setScroll(gesture.left - (at.x - gesture.at.x), gesture.top - (at.y - gesture.at.y));
    } else if (gesture.kind === 'pinch') {
      const [a, b] = Array.from(pointers.values());
      if (a && b) {
        const mid = localPoint({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
        zoomTo(gesture.scale * Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance, mid, gesture.image);
      }
    }
  };
  const onPointerUp = (event: PointerEvent): void => {
    if (!current()) { cancelPointers(); return; }
    if (!pointers.has(event.pointerId)) return;
    const at = { x: event.clientX, y: event.clientY };
    const tap = !blocked && pointers.size === 1 && tapCandidate?.id === event.pointerId &&
      Math.hypot(at.x - tapCandidate.at.x, at.y - tapCandidate.at.y) <= 6;
    tapCandidate = null;
    pointers.delete(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
    releasePointer(event.pointerId);
    if (!pointers.size) {
      blocked = false;
      scaleOutput.setAttribute('aria-live', 'polite');
    }
    resetGesture();
    if (tap && ready()) setToolbarVisible(tools.hidden);
  };
  const onPointerCancel = (event: PointerEvent): void => {
    if (pointers.has(event.pointerId)) cancelPointers();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!current() || event.defaultPrevented || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key === 'Tab') {
      const stops = [modeButton, closeButton, viewport].filter(element =>
        element.tabIndex >= 0 && !element.closest('[hidden],[inert]') &&
        !('disabled' in element && element.disabled));
      const index = stops.findIndex(element => element === doc.activeElement);
      if (event.shiftKey ? index <= 0 : index < 0 || index === stops.length - 1) {
        event.preventDefault();
        const target = stops[event.shiftKey ? stops.length - 1 : 0];
        if (target) focus(target);
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || !ready()) return;
    if (event.key === '+' || event.key === '=' || event.key === '-') {
      event.preventDefault();
      event.stopPropagation();
      cancelPointers();
      zoomTo(scale * (event.key === '-' ? 1 / 1.25 : 1.25));
      return;
    }
    if (event.key === '0' || event.key === '1') {
      event.preventDefault();
      event.stopPropagation();
      setMode(event.key === '0' ? 'fit' : 'actual');
      return;
    }
    if (event.target === viewport || viewport.contains(event.target as Node)) {
      const dx = event.key === 'ArrowLeft' ? -40 : event.key === 'ArrowRight' ? 40 : 0;
      const dy = event.key === 'ArrowUp' ? -40 : event.key === 'ArrowDown' ? 40 : 0;
      if (dx || dy) {
        event.preventDefault();
        event.stopPropagation();
        setScroll(viewport.scrollLeft + dx, viewport.scrollTop + dy);
      }
    }
  };
  const onWindowBlur = (event: FocusEvent): void => {
    if (event.target === event.currentTarget) cancelPointers();
  };
  const onVisibilityChange = (): void => { if (doc.hidden) cancelPointers(); };
  const onResize = (): void => {
    if (!current()) return;
    cancelPointers();
    measure();
  };

  modeButton.addEventListener('click', onModeClick);
  closeButton.addEventListener('click', onCloseClick);
  overlay.addEventListener('click', onBackdropClick);
  overlay.addEventListener('keydown', onKeyDown);
  viewport.addEventListener('click', onViewportClick);
  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', onPointerUp);
  viewport.addEventListener('pointercancel', onPointerCancel);
  viewport.addEventListener('lostpointercapture', onPointerCancel);
  picture.addEventListener('load', acceptImage);
  picture.addEventListener('error', failImage);
  win?.addEventListener('blur', onWindowBlur);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  if (typeof win?.ResizeObserver === 'function') {
    resizeObserver = new win.ResizeObserver(onResize);
    resizeObserver.observe(viewport);
  }

  const show = (requestedTrigger = doc.activeElement as HTMLElement | null): boolean => {
    if (disposed || !options.isCurrent() || !root.contains(original) || !root.contains(overlay)) return false;
    if (shown) return true;
    trigger = requestedTrigger;
    shown = true;
    generation++;
    mode = 'fit';
    failed = !allowedSource;
    suppressPointerClick = false;
    overlay.hidden = false;
    overlay.inert = false;
    setToolbarVisible(true);
    releaseBackground = isolateReaderSettingsBackground(root, overlay);
    if (allowedSource) {
      picture.src = capturedSource;
      acceptImage();
    } else paintControls();
    focus(closeButton);
    if (win?.requestAnimationFrame) {
      const opening = generation;
      frame = win.requestAnimationFrame(() => {
        frame = null;
        if (current() && opening === generation) acceptImage();
      });
    }
    return true;
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    shown = false;
    generation++;
    cancelPointers();
    cancelFrame();
    resizeObserver?.disconnect();
    resizeObserver = null;
    modeButton.removeEventListener('click', onModeClick);
    closeButton.removeEventListener('click', onCloseClick);
    overlay.removeEventListener('click', onBackdropClick);
    overlay.removeEventListener('keydown', onKeyDown);
    viewport.removeEventListener('click', onViewportClick);
    viewport.removeEventListener('pointerdown', onPointerDown);
    viewport.removeEventListener('pointermove', onPointerMove);
    viewport.removeEventListener('pointerup', onPointerUp);
    viewport.removeEventListener('pointercancel', onPointerCancel);
    viewport.removeEventListener('lostpointercapture', onPointerCancel);
    picture.removeEventListener('load', acceptImage);
    picture.removeEventListener('error', failImage);
    win?.removeEventListener('blur', onWindowBlur);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    releaseBackground?.();
    releaseBackground = null;
    picture.removeAttribute('src');
    overlay.remove();
  };

  return { element: overlay, show, requestClose, dispose };
}
