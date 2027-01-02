import { createEl } from "./document-elements";
import { isComposingKey } from "./keyboard-composition";
import { chapterOutsideViewport, observeReaderLeafInsets, type ReaderLeafHost } from "./reader-viewport";
import { bindReaderIndentation, observeReaderDocument, observeReaderModalChrome, setReaderNoticeAction } from "./reader-host/document-events";

export type ReaderDirection = "prev" | "next";

export interface ReaderAction {
  id: string;
  label: string;
  icon?: string;
  group?: "primary" | "navigation" | "more";
  isEnabled?: () => boolean;
  getLabel?: () => string;
  isSelected?: () => boolean;
  isBusy?: () => boolean;
  run: () => void | Promise<unknown>;
}

export interface ReaderReadingStateNotice {
  /** Already localized; filenames are plain diagnostic text, never navigation targets. */
  text: string;
  details?: readonly string[];
  action?: { label: string; run: () => void | Promise<unknown>; isEnabled?: () => boolean };
}

export interface ReaderUiOptions {
  root: HTMLElement;
  area: HTMLElement;
  title: HTMLElement;
  page: HTMLElement;
  percent: HTMLElement;
  uiText: (key: string, ...args: unknown[]) => string;
  icon: (el: HTMLElement, name: string) => void;
  actions: readonly ReaderAction[];
  getReadingStateNotice?: () => ReaderReadingStateNotice | null;
  /** Accepted horizontal page offset, independent of an in-flight transform animation. */
  getPaginationOffset?: () => number;
  getPosition: () => {
    current: number;
    total: number;
    scrollMode: boolean;
    navMode?: string;
    chapterRemaining?: number | null;
    ready?: boolean;
  };
  navigate: (direction: ReaderDirection) => void;
  /** The mobile Modal keeps side taps on the paper page-only. */
  navigateFromEdge?: (direction: ReaderDirection) => void;
  /** Only true while this mobile Reader owns the host's hidden navigation. */
  keepEdgePressLocal?: () => boolean;
  androidNativeSelection?: boolean;
  leafHost?: ReaderLeafHost;
  onPlateTap?: (target: HTMLElement, start: ClientPoint, end: ClientPoint) => boolean;
  onObjectClick: (event: MouseEvent | KeyboardEvent) => boolean;
  clearSelection: () => void;
  onSelectionGesture: (active: boolean, ending: boolean) => void;
  requestClose: () => void | Promise<unknown>;
  requestPage?: () => void | Promise<unknown>;
  onChromeVisibilityChange?: (visible: boolean) => void;
  isCurrent: () => boolean;
  isProgrammaticScroll: () => boolean;
}

export interface ReaderUiController {
  /** UI history only: equal current state must not revive a retired presentation. */
  readonly interactionEpoch: number;
  /** Counts accepted overlays, including menus that were dismissed before a pending action settled. */
  readonly overlayEpoch: number;
  readonly returnSlot: HTMLElement;
  readonly forwardReturnSlot: HTMLElement;
  readonly menuButton: HTMLButtonElement;
  readonly closeButton: HTMLButtonElement;
  readonly positionButton: HTMLButtonElement;
  canNavigate(): boolean;
  setVisible(visible: boolean): void;
  setHighlightPopupVisible(visible: boolean): void;
  afterPageChange(previous: number, current: number): void;
  bindClip(clip: HTMLElement | null): void;
  setClosing(closing: boolean): void;
  refresh(reason?: "page"): void;
  openMenu(): void;
  closeMenu(): void;
  /** Consume a host Back request only for a layer inside the active reader. */
  backFromOverlay(): boolean;
  /** Returns null if the current owner refuses or does not synchronously release. */
  claimOverlay(
    root: HTMLElement,
    dismiss: () => void | boolean,
    returnFocus?: HTMLElement | null,
  ): number | null;
  releaseOverlay(id: number, restoreFocus?: boolean, keyboardEntry?: boolean): void;
  dispose(): void;
}

interface Placement {
  node: HTMLElement;
  parent: Node;
  nextSibling: Node | null;
}

interface DisplayNodeState {
  hidden: boolean;
  ariaHidden: string | null;
  inert: boolean;
  role: string | null;
  tabIndex: string | null;
  textContent: string | null;
}

interface OverlayOwner {
  id: number;
  root: HTMLElement;
  dismiss: () => void | boolean;
  returnFocus: HTMLElement | null;
  dismissRequested: boolean;
  clickListener: (event: MouseEvent) => void;
}

interface GesturePoint {
  readerTarget: boolean;
  startedAt: number;
  target: EventTarget | null;
  x: number;
  y: number;
  moved: boolean;
  longPressed: boolean;
  selectionIntent: SelectionPointIntent;
  highlightTarget?: boolean;
  pointerId?: number;
}

const HIT_SIZE_PX = 44;
const MAX_EDGE_WIDTH_PX = 88;
const MOVE_THRESHOLD_PX = 8;
const SWIPE_THRESHOLD_PX = 44;
const LONG_PRESS_MS = 350;
const GHOST_CLICK_WINDOW_MS = 700;
const FOCUSABLE_SELECTOR =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable="true"],[role="button"],[role="link"],[role="menuitem"],[role="tab"]';
const EDITABLE_SELECTOR = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])';
const INTERACTIVE_ELEMENT_SELECTOR =
  'input,textarea,select,button,a[href],summary,[contenteditable]:not([contenteditable="false"]),[role="link"],[role="menuitem"],[role="tab"],[data-reader-ui-interactive]';
const INTERACTIVE_SELECTOR = `${INTERACTIVE_ELEMENT_SELECTOR},[role="button"]`;

function isDomNode(target: unknown): target is Node {
  return Boolean(
    target &&
      typeof target === "object" &&
      "nodeType" in target &&
      typeof (target as { nodeType?: unknown }).nodeType === "number",
  );
}

function eventElement(target: EventTarget | null): HTMLElement | null {
  if (!isDomNode(target)) return null;
  if (target.nodeType === 1) return target as HTMLElement;
  return target.parentElement;
}

function capturePlacement(node: HTMLElement, root: HTMLElement): Placement | null {
  const parent = node.parentNode;
  if (!parent || !root.contains(node)) return null;
  return { node, parent, nextSibling: node.nextSibling };
}

function restorePlacement(placement: Placement, root: HTMLElement): void {
  const parent = isConnectedTo(root, placement.parent) ? placement.parent : root;
  if (placement.node.parentNode === parent) return;
  const insertBefore =
    parent === placement.parent && placement.nextSibling?.parentNode === parent
      ? placement.nextSibling
      : null;
  parent.insertBefore(placement.node, insertBefore);
}

function isConnectedTo(root: HTMLElement, node: Node | null): boolean {
  return Boolean(node && (node === root || root.contains(node)));
}

function hasNonWhitespaceText(element: HTMLElement): boolean {
  return Array.from(element.childNodes).some(
    (node) => node.nodeType === 3 && Boolean(node.textContent?.trim()),
  );
}

function closestInteractive(target: HTMLElement, root: HTMLElement, touchArea?: HTMLElement): boolean {
  let interactive = target.closest(INTERACTIVE_SELECTOR);
  const flow = touchArea?.querySelector(".obe-flow");
  while (interactive && root.contains(interactive)) {
    const highlightId = interactive.getAttribute("data-obe-v3-highlight");
    // Only the generated inline mark's button role yields to a swipe. Its tap
    // remains object-first, and real controls inside or around it still own touch.
    if (!flow?.contains(interactive) || !highlightId
      || !interactive.matches('span.obe-hl[role="button"]')
      || interactive.getAttribute("data-hl-id") !== highlightId
      || interactive.matches(INTERACTIVE_ELEMENT_SELECTOR)) return true;
    interactive = interactive.parentElement?.closest(INTERACTIVE_SELECTOR) || null;
  }
  return false;
}

type SelectionPointIntent = "none" | "inside" | "outside" | "unknown";

interface ClientPoint {
  x: number;
  y: number;
}

function hasNonCollapsedSelection(selection: Selection | null): boolean {
  return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0);
}

function classifySelectionPoint(
  selection: Selection | null,
  target: HTMLElement,
  point: ClientPoint,
): SelectionPointIntent {
  if (!hasNonCollapsedSelection(selection)) return "none";

  let range: Range;
  try {
    range = selection!.getRangeAt(0);
    if (!range.intersectsNode(target)) return "outside";
  } catch {
    return "unknown";
  }

  // A target element can contain both selected and unselected text. Prefer the
  // range's rendered line boxes (with the same 12px hit slop as desktop selection).
  try {
    const getClientRects = Reflect.get(range, "getClientRects");
    if (typeof getClientRects === "function") {
      const rects = getClientRects.call(range) as ArrayLike<DOMRect> | null;
      if (rects && rects.length > 0) {
        for (let index = 0; index < rects.length; index += 1) {
          const rect = rects[index];
          if (
            point.x >= rect.left - 12 &&
            point.x <= rect.right + 12 &&
            point.y >= rect.top - 12 &&
            point.y <= rect.bottom + 12
          ) {
            return "inside";
          }
        }
        return "outside";
      }
    }
  } catch {
    // Layout APIs can be absent or throw for detached documents and test DOMs.
  }

  // Fallback to a rendered caret when client rects are unavailable.
  const pointDocument = target.ownerDocument as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
  };
  try {
    const caret = pointDocument.caretPositionFromPoint?.(point.x, point.y);
    if (caret) return range.comparePoint(caret.offsetNode, caret.offset) === 0 ? "inside" : "outside";
  } catch {
    // Keep the ambiguous fallback below instead of guessing at a text offset.
  }

  // Without range geometry or a caret API, a hit on an element that intersects
  // the selection is ambiguous. Preserve the selection but consume that click;
  // do not clear it or let it become accidental background navigation.
  return "unknown";
}

// Keep the focus ring on the native control. Its non-interactive frame
// clips outer shadows imposed by themes without changing paint on focus.
function appendMenuButton(parent: HTMLElement, part: string): HTMLButtonElement {
  const frame = createEl(parent.ownerDocument, "div");
  frame.className = `obe-action-clip obe-reader-${part}-clip`;
  const button = createEl(parent.ownerDocument, "button");
  button.type = "button";
  button.setAttribute("data-reader-ui-interactive", "");
  button.style.minWidth = `${HIT_SIZE_PX}px`;
  button.style.minHeight = `${HIT_SIZE_PX}px`;
  frame.append(button);
  parent.append(frame);
  return button;
}

export function createReaderUi(options: ReaderUiOptions): ReaderUiController {
  const {
    root,
    area,
    title,
    page,
    percent,
    uiText,
    icon,
    actions,
  } = options;
  let doc = root.ownerDocument;
  if (![area, title, page, percent].every((node) => root.contains(node))) {
    throw new Error("Reader UI area and display nodes must be inside the supplied root.");
  }
  const rootHadScopeClass = root.classList.contains("obe-reader-v2");
  const originalChrome = root.dataset.obeChrome;
  const wasClosing = root.classList.contains("obe-reader-ui-closing");
  const pageHadDisplayClass = page.classList.contains("obe-reader-page-display");
  const percentHadDisplayClass = percent.classList.contains("obe-reader-percent-display");
  const originalTabIndex = root.getAttribute("tabindex");
  const placements = [title, page, percent]
    .map((node) => capturePlacement(node, root))
    .filter((placement): placement is Placement => placement !== null);
  const priorVisibleNodes = new Map<HTMLElement, DisplayNodeState>();
  const priorButtonTabIndices = new Map<HTMLElement, string | null>();

  const top = createEl(doc, "div");
  top.className = "obe-reader-ui-top obe-reader-chrome obe-top";
  top.dataset.readerUi = "top";

  const returnSlot = createEl(doc, "div");
  returnSlot.className = "obe-reader-return-slot obe-reader-control";
  returnSlot.dataset.readerUi = "return-slot";

  const forwardReturnSlot = createEl(doc, "div");
  forwardReturnSlot.className = "obe-reader-return-slot obe-reader-forward-return-slot obe-reader-control";
  forwardReturnSlot.dataset.readerUi = "forward-return-slot";

  const titleSlot = createEl(doc, "div");
  titleSlot.className = "obe-reader-title-slot";
  titleSlot.dataset.readerUi = "title-slot";

  const chapterDisplay = createEl(doc, "span");
  chapterDisplay.className = "obe-reader-chapter-display";
  chapterDisplay.dataset.readerUi = "chapter-display";
  chapterDisplay.hidden = true;
  chapterDisplay.setAttribute("aria-hidden", "true");

  const closeButton = createEl(doc, "button");
  closeButton.type = "button";
  closeButton.className = "obe-reader-close obe-reader-close-button obe-reader-control obe-reader-hit-target clickable-icon";
  closeButton.dataset.readerUi = "close";
  closeButton.setAttribute("data-reader-ui-interactive", "");
  closeButton.style.minWidth = `${HIT_SIZE_PX}px`;
  closeButton.style.minHeight = `${HIT_SIZE_PX}px`;
  icon(closeButton, "close");

  top.append(returnSlot, titleSlot, forwardReturnSlot, closeButton);

  const bottom = createEl(doc, "div");
  bottom.className = "obe-reader-ui-bottom obe-reader-chrome obe-bot";
  bottom.dataset.readerUi = "bottom";

  const pagination = createEl(doc, "div");
  pagination.className = "obe-reader-pagination";
  pagination.dataset.readerUi = "pagination";

  const positionButton = createEl(doc, "button");
  positionButton.type = "button";
  positionButton.className = "obe-reader-position-button obe-reader-control obe-reader-hit-target";
  positionButton.dataset.readerUi = "position-button";
  positionButton.setAttribute("data-reader-ui-interactive", "");
  positionButton.style.minWidth = `${HIT_SIZE_PX}px`;
  positionButton.style.minHeight = `${HIT_SIZE_PX}px`;
  positionButton.disabled = true;

  bottom.append(pagination);
  const menuButton = appendMenuButton(bottom, "trigger");
  menuButton.className = "obe-reader-more obe-reader-menu-button obe-reader-control obe-reader-hit-target clickable-icon";
  menuButton.dataset.readerUi = "menu-button";
  menuButton.dataset.readerMenuInput = "pointer";
  icon(menuButton, "menu");

  page.classList.add("obe-reader-page-display");
  percent.classList.add("obe-reader-percent-display");
  positionButton.append(page, percent);
  pagination.append(positionButton);
  const paper = createEl(doc, "div");
  paper.className = "obe-reader-paper";
  paper.setAttribute("aria-hidden", "true");
  root.append(paper, top, bottom);
  titleSlot.append(title, chapterDisplay);

  let disposed = false;
  let interactionEpoch = 0;
  const recordInteraction = (): void => { if (!disposed) interactionEpoch++; };
  // This counter grants no data authority. It records ended interactions too,
  // so returning focus/menus to their prior state cannot revive old failure UI.
  const interactionEvents = ["pointerdown", "touchstart", "click", "keydown", "wheel"] as const;
  for (const type of interactionEvents) root.addEventListener(type, recordInteraction, { capture: true, passive: true });
  let closing = false;
  let chromeVisible = true;
  let reportedChromeVisible: boolean | undefined;
  let clip: HTMLElement | null = null;
  let overlay: OverlayOwner | null = null;
  let popupVisible = false;
  const syncNoticeAction = () => setReaderNoticeAction(doc, root,
    overlay?.root.classList.contains("obe-reader-note-sheet") ? "note" : popupVisible ? "popup" : null);
  let nextOverlayId = 1;
  let menuVeil: HTMLElement | null = null;
  let menuOverlayId: number | null = null;
  let menuView: "root" | "more" | null = null;
  let readingStateNoticeAction: ReaderReadingStateNotice["action"];
  let menuPointerPending = false;
  let pendingKeyboardEntry = false;
  let titleObserver: ResizeObserver | null = null;
  let longPressTimer: number | null = null;
  let touchGesture: GesturePoint | null = null;
  let pointerGesture: GesturePoint | null = null;
  let androidTextPress = false;
  let ghostClick: { target: EventTarget | null; x: number; y: number; until: number; suppress: boolean;
    selectionHandoff: boolean; textEdge: ReaderDirection | null } | null = null;

  if (!rootHadScopeClass) root.classList.add("obe-reader-v2");
  if (originalTabIndex === null) root.setAttribute("tabindex", "0");

  const setMenuInput = (input: "pointer" | "keyboard"): void => {
    menuButton.dataset.readerMenuInput = input;
    const menu = menuVeil?.querySelector<HTMLElement>(".obe-reader-menu");
    if (menu) menu.dataset.readerMenuInput = input;
  };

  const focusIsInControls = (): boolean => {
    const active = doc.activeElement;
    return Boolean(
      active &&
        (active === closeButton ||
          active === menuButton ||
          active === positionButton),
    );
  };

  const setFocusableTabStops = (
    visible: boolean,
    descendants: HTMLElement[] = [closeButton, menuButton, positionButton],
  ): void => {
    if (visible) {
      for (const element of descendants) {
        if (!priorButtonTabIndices.has(element)) continue;
        const previous = priorButtonTabIndices.get(element);
        if (previous === null) element.removeAttribute("tabindex");
        else if (previous !== undefined) element.setAttribute("tabindex", previous);
        priorButtonTabIndices.delete(element);
      }
      return;
    }

    for (const element of descendants) {
      if (!priorButtonTabIndices.has(element)) {
        priorButtonTabIndices.set(element, element.getAttribute("tabindex"));
      }
      element.setAttribute("tabindex", "-1");
    }
  };

  const currentPosition = () => options.getPosition();

  const hasReliableProgress = (
    position: ReturnType<ReaderUiOptions["getPosition"]> | null | undefined,
  ): position is ReturnType<ReaderUiOptions["getPosition"]> & { current: number; total: number } =>
    Boolean(
      position &&
        Number.isSafeInteger(position.current) &&
        position.current >= 0 &&
        Number.isSafeInteger(position.total) &&
        position.total > 0 &&
        position.current < position.total,
    );

  const hasReliablePage = (
    position: ReturnType<ReaderUiOptions["getPosition"]> | null | undefined,
  ): position is ReturnType<ReaderUiOptions["getPosition"]> & { current: number; total: number } =>
    hasReliableProgress(position) && !position.scrollMode;

  const canOpenPositionPage = (
    position: ReturnType<ReaderUiOptions["getPosition"]> | null | undefined,
  ): boolean => {
    if (
      disposed ||
      closing ||
      overlay ||
      !chromeVisible ||
      !options.requestPage ||
      !options.isCurrent()
    ) {
      return false;
    }
    return hasReliablePage(position) && position.ready !== false && !positionButton.hidden;
  };

  const updateTitleClearance = (): void => {
    if (disposed || !options.isCurrent()) return;
    const width = (element: HTMLElement | null): number => element
      ? Math.max(0, element.getBoundingClientRect().width || element.offsetWidth || HIT_SIZE_PX) : 0;
    const left = width(returnSlot.querySelector<HTMLElement>('button,[role="button"]'));
    const forward = width(forwardReturnSlot.querySelector<HTMLElement>('button,[role="button"]'));
    const closeWidth = width(closeButton);
    const style = doc.defaultView?.getComputedStyle(top);
    const gap = Number.parseFloat(style?.columnGap || style?.gap || "") || 8;
    const occupied = Math.max(closeWidth, left, forward + (forward && chromeVisible ? closeWidth + gap : 0));
    // Keep the close region reserved in immersion too, with equal clearance so
    // the title stays centred rather than expanding behind the hidden controls.
    const clearance = `${Math.ceil(occupied + gap)}px`;
    if (titleSlot.style.getPropertyValue("--obe-reader-title-clearance") !== clearance) {
      titleSlot.style.setProperty("--obe-reader-title-clearance", clearance);
    }
  };

  const updatePositionFeedback = (measureTitle = true): void => {
    if (disposed) return;
    // Return navigation survives immersion, but never an overlay or a stale owner.
    const returnsBlocked = closing || !!overlay || !options.isCurrent();
    for (const slot of [returnSlot, forwardReturnSlot]) {
      slot.setAttribute("aria-hidden", String(returnsBlocked));
      slot.toggleAttribute("inert", returnsBlocked);
      setFocusableTabStops(!returnsBlocked, Array.from(slot.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)));
    }
    const position = currentPosition();
    const progressKnown = hasReliableProgress(position);
    const pageKnown = hasReliablePage(position);
    // Reuse the caller's legacy percent node without changing its identity.
    // V3 progress is a layout-page fraction; unknown data must clear old text.
    percent.textContent = progressKnown ? `${position.current + 1} / ${position.total}` : "";
    if (pageKnown) page.textContent = String(position.current + 1);
    else page.textContent = "";

    const chapterRemaining = position?.chapterRemaining;
    const chapterKnown =
      pageKnown &&
      Number.isSafeInteger(chapterRemaining) &&
      (chapterRemaining as number) >= 0;
    chapterDisplay.hidden = !chromeVisible || !chapterKnown;
    chapterDisplay.setAttribute("aria-hidden", String(chapterDisplay.hidden));
    chapterDisplay.textContent = chapterKnown
      ? options.uiText("Pages left in chapter: {0}", chapterRemaining)
      : "";

    title.hidden = chromeVisible;
    title.setAttribute("aria-hidden", String(chromeVisible));
    page.hidden = !pageKnown || chromeVisible;
    percent.hidden = !chromeVisible && pageKnown;
    page.setAttribute("aria-hidden", String(page.hidden));
    percent.setAttribute("aria-hidden", String(percent.hidden));

    const showingPercent = chromeVisible || !pageKnown;
    const hasVisiblePosition = showingPercent
      ? Boolean(percent.textContent?.trim())
      : true;
    positionButton.hidden = !hasVisiblePosition;
    positionButton.setAttribute("aria-hidden", String(!chromeVisible || positionButton.hidden));
    positionButton.toggleAttribute("inert", !chromeVisible || positionButton.hidden);
    positionButton.setAttribute("aria-label", options.uiText("Go to page"));
    positionButton.setAttribute("title", options.uiText("Go to page"));
    positionButton.disabled = !canOpenPositionPage(position);
    // Page counters don't resize the title's neighbouring controls. Slot/host
    // resizes, actual chrome transitions and structural refreshes still measure.
    if (measureTitle) updateTitleClearance();
  };

  const setChromeVisible = (visible: boolean, preserveFocus = true): void => {
    if (disposed) return;
    // Focus can retain visible controls, not revive chrome hidden by a reading gesture.
    if (!visible && chromeVisible && preserveFocus && focusIsInControls()) visible = true;
    const changed = visible !== chromeVisible;
    chromeVisible = visible;
    if (changed) updateTitleClearance();
    // A class change on the book's ancestor makes Blink revisit every column.
    root.dataset.obeChrome = visible ? "visible" : "hidden";
    for (const control of [closeButton, menuButton]) {
      control.setAttribute("aria-hidden", String(!visible));
      control.toggleAttribute("inert", !visible);
    }
    setFocusableTabStops(visible);
    updatePositionFeedback(false);
    if (reportedChromeVisible !== visible) {
      // Report the focus-protected result, including initial visibility, after applying it.
      reportedChromeVisible = visible;
      try { options.onChromeVisibilityChange?.(visible); }
      catch { console.error("GlossTrail: chrome visibility observer failed"); }
    }
  };

  const canNavigate = (): boolean =>
    !disposed && !closing && !overlay && options.isCurrent();

  const showChrome = (): void => setChromeVisible(true, false);
  const hideChrome = (): void => setChromeVisible(false, true);
  const hideChromeForGesture = (): void => setChromeVisible(false, false);

  const isInsideActiveOverlay = (target: EventTarget | null): boolean =>
    Boolean(overlay && isDomNode(target) && overlay.root.contains(target));

  const isReaderTarget = (target: HTMLElement | null): boolean =>
    Boolean(target && area.contains(target) && !top.contains(target) && !bottom.contains(target));

  // Only known background slots join chrome taps; unknown descendants may own actions.
  // Keep the area-only predicate above for edge navigation and swipes.
  const isChromeBlankTarget = (target: HTMLElement | null): boolean =>
    Boolean(target && root.contains(target) && !closestInteractive(target, root)
      && [root, top, bottom, titleSlot, title, chapterDisplay, pagination, returnSlot, forwardReturnSlot].includes(target));

  const isTapTarget = (target: HTMLElement | null): boolean => isReaderTarget(target) || isChromeBlankTarget(target);

  const isPlainTextTarget = (target: HTMLElement | null): target is HTMLElement =>
    Boolean(target && area.querySelector(".obe-flow")?.contains(target) && !closestInteractive(target, root)
      && !target.closest("img,[data-obe-ref],[data-obe-note-unavailable],[data-obe-epub-open-image],.obe-hl,[data-obe-v3-highlight],[data-obe-v3-pending-highlight],[data-obe-v3-pending-color]"));

  const clearLongPressTimer = (): void => {
    if (longPressTimer !== null) {
      doc.defaultView?.clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  };

  const endSelectionGesture = (cancelled: boolean): void => {
    options.onSelectionGesture(false, !cancelled);
  };

  const holdsAndroidSelection = (gesture: GesturePoint): boolean =>
    !!options.androidNativeSelection && (gesture.longPressed || gesture.selectionIntent !== "none"
      || hasNonCollapsedSelection(doc.getSelection()));

  const observeAndroidHold = (gesture: GesturePoint): void => {
    // Android can deliver move or release while the event loop is still behind the timer.
    if (options.androidNativeSelection && androidTextPress && !gesture.moved
      && Date.now() - gesture.startedAt >= LONG_PRESS_MS) gesture.longPressed = true;
  };

  const markGhostClick = (gesture: GesturePoint, point?: ClientPoint, suppress = true,
    selectionHandoff = false, textEdge: ReaderDirection | null = null): void => {
    ghostClick = {
      target: gesture.target,
      x: point?.x ?? gesture.x,
      y: point?.y ?? gesture.y,
      until: Date.now() + GHOST_CLICK_WINDOW_MS,
      suppress, selectionHandoff, textEdge,
    };
  };

  const completeTouchGesture = (cancelled: boolean, endPoint?: ClientPoint, event?: TouchEvent): void => {
    const gesture = touchGesture;
    if (!gesture) return;
    clearLongPressTimer();
    touchGesture = null;
    observeAndroidHold(gesture);

    const dx = (endPoint?.x ?? gesture.x) - gesture.x;
    const dy = (endPoint?.y ?? gesture.y) - gesture.y;
    const moved = gesture.moved || Math.hypot(dx, dy) > MOVE_THRESHOLD_PX;
    if (gesture.readerTarget && !cancelled && (moved || gesture.longPressed)
      && !holdsAndroidSelection(gesture)) hideChromeForGesture();
    // A short object tap keeps the same priority as click, even when another
    // selection exists. Only background taps consume that selection first.
    const objectTap = gesture.highlightTarget && !moved && !gesture.longPressed;
    const clearOldSelection =
      !cancelled &&
      !objectTap &&
      !moved &&
      !gesture.longPressed &&
      gesture.selectionIntent === "outside" &&
      options.isCurrent();
    const consumeAmbiguousClick =
      !cancelled &&
      !objectTap &&
      !moved &&
      !gesture.longPressed &&
      gesture.selectionIntent === "unknown";
    const selectedAtEnd = hasNonCollapsedSelection(doc.getSelection());
    const target = eventElement(gesture.target);
    const nativeSelection = !!options.androidNativeSelection && isPlainTextTarget(target)
      && (gesture.longPressed || gesture.selectionIntent !== "none" || selectedAtEnd);
    if (clearOldSelection) {
      options.clearSelection();
      markGhostClick(gesture, endPoint, true, nativeSelection);
    } else if (consumeAmbiguousClick || cancelled || moved || gesture.longPressed) {
      markGhostClick(gesture, endPoint, true, nativeSelection);
    } else if (!objectTap) {
      let textEdge: ReaderDirection | null = null;
      if (options.androidNativeSelection && !nativeSelection && endPoint && isPlainTextTarget(target)) {
        const position = currentPosition();
        const start = position.ready !== false ? edgeForPoint(gesture.x, target, position) : null;
        if (start && edgeForPoint(endPoint.x, target, position) === start) textEdge = start;
      }
      markGhostClick(gesture, endPoint, false, false, textEdge);
    }
    if (androidTextPress) androidTextPress = cancelled || moved || nativeSelection;
    const selectionHandoff = cancelled && gesture.longPressed && event?.type === "touchcancel"
      && (!options.androidNativeSelection || nativeSelection && !moved && !event.touches.length);
    if (gesture.readerTarget) endSelectionGesture(cancelled && !selectionHandoff);
    if (cancelled || !gesture.readerTarget || !isReaderTarget(eventElement(gesture.target))) return;

    const selectionOwned = gesture.selectionIntent !== "none" || selectedAtEnd;
    if (target && event?.cancelable && endPoint && !moved && !gesture.longPressed && !selectionOwned
      && !overlay && !closing && options.isCurrent() && options.onPlateTap?.(target, gesture, endPoint)) {
      // The viewer now owns the screen. Avoid a compatibility click on its backdrop.
      event.preventDefault();
      markGhostClick(gesture, endPoint);
      return;
    }
    if (
      !gesture.longPressed &&
      !selectionOwned &&
      Math.abs(dx) > SWIPE_THRESHOLD_PX &&
      Math.abs(dx) > Math.abs(dy) &&
      !currentPosition().scrollMode &&
      canNavigate()
    ) {
      options.navigate(dx < 0 ? "next" : "prev");
    }
  };

  const completePointerGesture = (cancelled: boolean, endPoint?: { x: number; y: number }): void => {
    const gesture = pointerGesture;
    if (!gesture) return;
    pointerGesture = null;
    const dx = (endPoint?.x ?? gesture.x) - gesture.x;
    const dy = (endPoint?.y ?? gesture.y) - gesture.y;
    const moved = gesture.moved || Math.hypot(dx, dy) > MOVE_THRESHOLD_PX;
    if (gesture.readerTarget && !cancelled && (moved || gesture.longPressed)) hideChromeForGesture();
    const longPressed = !gesture.readerTarget && Date.now() - gesture.startedAt >= LONG_PRESS_MS;
    const clearOldSelection =
      !cancelled && !moved && !longPressed && gesture.selectionIntent === "outside" && options.isCurrent();
    const consumeAmbiguousClick =
      !cancelled && !moved && gesture.selectionIntent === "unknown";
    if (clearOldSelection) {
      options.clearSelection();
      markGhostClick(gesture, endPoint);
    } else if (consumeAmbiguousClick || cancelled || moved || longPressed) {
      markGhostClick(gesture, endPoint);
    } else {
      markGhostClick(gesture, endPoint, false);
    }
    if (gesture.readerTarget) endSelectionGesture(cancelled);
  };

  const focusablesIn = (element: HTMLElement): HTMLElement[] =>
    Array.from(element.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (candidate) =>
        !candidate.hasAttribute("disabled") &&
        !candidate.closest('[hidden],[inert],[aria-hidden="true"]'),
    );

  const isCurrentMenuOverlay = (veil: HTMLElement): boolean =>
    !disposed &&
    !closing &&
    options.isCurrent() &&
    menuVeil === veil &&
    menuOverlayId !== null &&
    overlay?.id === menuOverlayId &&
    root.contains(veil);

  const menuViewElement = (veil: HTMLElement, view: "root" | "more"): HTMLElement | null =>
    veil.querySelector<HTMLElement>(`[data-reader-menu-view="${view}"]`);

  const showMenuView = (view: "root" | "more", focusTarget?: HTMLElement | null): boolean => {
    const veil = menuVeil;
    if (!veil || !isCurrentMenuOverlay(veil)) return false;
    const rootView = menuViewElement(veil, "root");
    const moreView = menuViewElement(veil, "more");
    const activeView = view === "root" ? rootView : moreView;
    if (!rootView || !moreView || !activeView) return false;

    menuView = view;
    for (const [panel, active] of [[rootView, view === "root"], [moreView, view === "more"]] as const) {
      panel.hidden = !active;
      panel.toggleAttribute("inert", !active);
      panel.setAttribute("aria-hidden", String(!active));
    }

    const menu = veil.querySelector<HTMLElement>(".obe-reader-menu");
    const label = uiText(view === "root" ? "Reading menu" : "More reading actions");
    menu?.setAttribute("aria-label", label);
    veil
      .querySelector<HTMLButtonElement>('[data-reader-menu-target="more"]')
      ?.setAttribute("aria-expanded", String(view === "more"));
    if (focusTarget && activeView.contains(focusTarget) && !focusTarget.hasAttribute("disabled")) {
      focusTarget.focus({ preventScroll: true });
    } else {
      (focusablesIn(activeView)[0] ?? menu)?.focus({ preventScroll: true });
    }
    return true;
  };

  const menuFocusableItems = (): HTMLElement[] => {
    if (!menuVeil || !menuView) return [];
    const view = menuViewElement(menuVeil, menuView);
    const notice = menuVeil.querySelector<HTMLElement>(".obe-reader-reading-state-notice");
    return [...(notice ? focusablesIn(notice) : []), ...(view ? focusablesIn(view) : [])];
  };

  const moveMenuFocus = (event: KeyboardEvent): boolean => {
    const items = menuFocusableItems();
    if (items.length === 0) return false;
    const activeIndex = items.findIndex((item) => item === doc.activeElement);
    let nextIndex: number;
    switch (event.key) {
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = items.length - 1;
        break;
      case "ArrowDown":
        nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % items.length;
        break;
      case "ArrowUp":
        nextIndex = activeIndex < 0 ? items.length - 1 : (activeIndex + items.length - 1) % items.length;
        break;
      default:
        return false;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    items[nextIndex].focus({ preventScroll: true });
    return true;
  };

  const dismissOverlay = (owner: OverlayOwner): boolean => {
    if (overlay !== owner) return true;
    if (owner.dismissRequested) return false;
    owner.dismissRequested = true;
    try {
      if (owner.dismiss() === false) {
        // A veto or an in-panel Back leaves this owner live for the next dismissal.
        owner.dismissRequested = false;
        return false;
      }
    } catch (error) {
      owner.dismissRequested = false;
      throw error;
    }
    // Ownership is released only by the real close path. A void/true return by
    // itself is not evidence that an SDK Modal or dirty panel actually closed.
    return overlay !== owner;
  };

  const backFromOverlay = (owner: OverlayOwner): void => {
    if (menuVeil && isCurrentMenuOverlay(menuVeil) && menuView === "more") {
      const moreButton = menuVeil.querySelector<HTMLElement>('[data-reader-menu-target="more"]');
      if (showMenuView("root", moreButton)) return;
    }
    dismissOverlay(owner);
  };

  const trapOverlayTab = (event: KeyboardEvent, owner: OverlayOwner): void => {
    const items = focusablesIn(owner.root);
    if (items.length === 0) {
      event.preventDefault();
      if (!owner.root.hasAttribute("tabindex")) owner.root.setAttribute("tabindex", "-1");
      owner.root.focus({ preventScroll: true });
      return;
    }

    const active = doc.activeElement;
    const index = items.findIndex((item) => item === active);
    if (event.shiftKey && (index <= 0)) {
      event.preventDefault();
      items[items.length - 1].focus({ preventScroll: true });
    } else if (!event.shiftKey && (index === -1 || index === items.length - 1)) {
      event.preventDefault();
      items[0].focus({ preventScroll: true });
    }
  };

  const resetPagedScroll = (): void => {
    if (disposed || !options.isCurrent() || !clip || options.getPosition().scrollMode) return;
    // overflow:hidden is still a native focus scroller. Only transform owns a
    // paginated position; a second scroll offset would clip the accepted page.
    const flow = clip.querySelector<HTMLElement>(".obe-flow");
    for (const element of [clip, flow]) if (element) {
      if (element.scrollLeft) element.scrollLeft = 0;
      if (element.scrollTop) element.scrollTop = 0;
    }
  };

  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    const returnedEntry = pendingKeyboardEntry;
    pendingKeyboardEntry = false;
    if (disposed || closing || !options.isCurrent() || overlay || event.defaultPrevented || isComposingKey(event) || event.altKey || event.ctrlKey || event.metaKey) return;
    // A keyboard focus move cannot belong to a completed tap with no click.
    // Keep fences that suppress late clicks from consumed selection gestures.
    if (ghostClick && !ghostClick.suppress) ghostClick = null;
    if (event.key !== "Tab") return;
    if (returnedEntry && !event.shiftKey && doc.activeElement === menuButton) {
      // Closing a saved note already focuses the last Reader control. Let the
      // first Tab make that entry keyboard-visible, not leave for host chrome.
      // Consume once only; later Tab/ShiftTab retain the normal escape route.
      event.preventDefault(); setMenuInput("keyboard"); menuButton.focus({ preventScroll: true }); return;
    }
    const flow = clip?.querySelector<HTMLElement>(".obe-flow");
    if (!clip || !flow || options.getPosition().scrollMode || doc.activeElement === root && !chromeVisible) return;
    const items = Array.from(doc.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter(item => item.tabIndex >= 0 && !item.hasAttribute("disabled") && !item.closest('[hidden],[inert],[aria-hidden="true"]')
        // A resident panel may be display:none while its input's own display is
        // still inline-block. Exclude missing boxes, not off-page flow boxes.
        && item.getClientRects().length > 0
        && doc.defaultView?.getComputedStyle(item).display !== "none" && doc.defaultView?.getComputedStyle(item).visibility !== "hidden")
      .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
    const index = items.indexOf(doc.activeElement as HTMLElement), step = event.shiftKey ? -1 : 1;
    if (index < 0) return;
    const nativeNext = items[index + step];
    if (!root.contains(doc.activeElement) && !flow.contains(nativeNext)) return;
    resetPagedScroll();
    const viewport = clip.getBoundingClientRect(), flowBox = flow.getBoundingClientRect();
    const offset = options.getPaginationOffset?.();
    const visible = (item: HTMLElement): boolean => !flow.contains(item) || Array.from(item.getClientRects()).some(rect => {
      // Fragment rectangles, not their union: a wrapped link can span pages.
      const left = offset === undefined ? rect.left : rect.left - flowBox.left + viewport.left + (Number.parseFloat(flow.style.left) || 0) - offset;
      return rect.width > 0 && rect.height > 0 && left < viewport.right && left + rect.width > viewport.left
        && rect.top < viewport.bottom && rect.bottom > viewport.top;
    });
    let next: HTMLElement | undefined;
    for (let i = index + step; i >= 0 && i < items.length; i += step) if (visible(items[i])) { next = items[i]; break; }
    if (next && (next !== nativeNext || flow.contains(next))) {
      // Do not disable links or alter the document's tabindex attributes. Own
      // only this sequential move; Enter still performs native link activation.
      event.preventDefault(); setMenuInput("keyboard"); next.focus({ preventScroll: true });
    }
  };
  const cancelKeyboardEntry = (): void => { pendingKeyboardEntry = false; };
  const onDocumentFocus = (event: FocusEvent): void => { if (event.target !== menuButton) cancelKeyboardEntry(); };

  const onRootKeyDown = (event: KeyboardEvent): void => {
    if (disposed || !options.isCurrent()) return;
    const menuKeyTarget = Boolean(
      overlay &&
        menuVeil &&
        menuOverlayId === overlay.id &&
        isInsideActiveOverlay(event.target),
    );
    if (event.defaultPrevented || isComposingKey(event)) {
      if (menuKeyTarget) event.stopImmediatePropagation();
      return;
    }

    menuPointerPending = false;
    const target = eventElement(event.target);
    // Typing in an editor does not request chrome focus decoration. Navigation,
    // dismissal and explicit keyboard activation do, including a note's save key.
    if (menuKeyTarget || event.key === "Tab" || event.key === "Escape"
      || (!target?.closest(EDITABLE_SELECTOR) && ["Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
      || (event.key === "Enter" && (event.ctrlKey || event.metaKey))) setMenuInput("keyboard");
    if (overlay) {
      const owner = overlay;
      if (isInsideActiveOverlay(event.target) && isConnectedTo(root, owner.root)) {
        const isMenu = Boolean(menuVeil && menuOverlayId === owner.id && isCurrentMenuOverlay(menuVeil));
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopImmediatePropagation();
          backFromOverlay(owner);
          return;
        }
        if (event.key === "Tab") {
          trapOverlayTab(event, owner);
          event.stopPropagation();
          return;
        }
        if (isMenu) {
          const menuNavigationKey = ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key);
          if (menuNavigationKey) {
            if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
              moveMenuFocus(event);
            } else {
              event.stopImmediatePropagation();
            }
            return;
          }
          if (event.key === "Enter" || event.key === " " || event.code === "Space") {
            // Let the focused native button perform its single default activation.
            event.stopPropagation();
            return;
          }
          event.stopPropagation();
        }
      }
      return;
    }

    if (event.key === "Tab" && target === root && !chromeVisible) {
      showChrome();
      const first = focusablesIn(top)[0] ?? focusablesIn(bottom)[0];
      if (first) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
      return;
    }

    // Highlighter spans are buttons without native keyboard activation. Route
    // them through the same capture owner as click, before target listeners can
    // flush a provisional creation or Space can become a page-turn command.
    const highlight = target?.closest("[data-obe-v3-pending-highlight],[data-obe-v3-highlight]");
    if (!closing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && (event.key === "Enter" || event.key === " " || event.code === "Space")
      && highlight && area.querySelector(".obe-flow")?.contains(highlight)
      && !target?.closest(EDITABLE_SELECTOR) && options.onObjectClick(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!target || closestInteractive(target, root)) return;
    const selecting = (event.shiftKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key))
      || (!event.altKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a");
    if (selecting && !closing && !touchGesture && !pointerGesture && (target === root || area.contains(target))) {
      const flow = area.querySelector(".obe-flow"), selection = doc.getSelection();
      if (flow && selection?.rangeCount && Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index))
        .every(range => flow.contains(range.startContainer) && flow.contains(range.endContainer))) {
        // A fresh keyboard selection is independent of an earlier cancelled touch.
        // Late selectionchange alone must not release that cancellation fence.
        options.onSelectionGesture(false, true);
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const direction =
      event.key === "ArrowLeft" || event.key === "ArrowUp"
        ? "prev"
        : event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === " " || event.code === "Space"
          ? "next"
          : null;
    if (!direction || !canNavigate()) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    options.navigate(direction);
  };

  const overlayRootClick = (owner: OverlayOwner, event: MouseEvent): void => {
    if (overlay !== owner || event.target !== owner.root) return;
    dismissOverlay(owner);
  };

  const releaseOverlay = (id: number, restoreFocus = true, keyboardEntry = false): void => {
    const owner = overlay;
    if (!owner || owner.id !== id) return;
    overlay = null;
    if (owner.root.classList.contains("obe-reader-note-sheet")) syncNoticeAction();
    owner.root.removeEventListener("click", owner.clickListener);
    updatePositionFeedback();
    const active = doc.activeElement;
    // Async close may complete after a command panel or a successor editor took
    // focus. A Reader descendant alone does not grant this old overlay ownership.
    const ownsFocus = !active || active === doc.body || active === root || active === area
      || active === owner.returnFocus || owner.root.contains(active);
    if (
      restoreFocus && ownsFocus && !doc.hidden &&
      owner.returnFocus &&
      owner.returnFocus.isConnected &&
      !disposed &&
      options.isCurrent()
    ) {
      // A note can open while reading chrome is immersed. Native focus refuses
      // the inert menu (unlike JSDOM), so reveal it before handing back entry.
      if (keyboardEntry && owner.returnFocus === menuButton) showChrome();
      // Animated overlays must not make focus restoration scroll the reading host.
      owner.returnFocus.focus({ preventScroll: true });
      pendingKeyboardEntry = keyboardEntry && owner.returnFocus === menuButton && doc.activeElement === menuButton;
    }
  };

  const claimOverlay = (
    overlayRoot: HTMLElement,
    dismiss: () => void | boolean,
    returnFocus: HTMLElement | null = doc.activeElement?.nodeType === 1 ? doc.activeElement as HTMLElement : null,
  ): number | null => {
    if (disposed) return null;
    pendingKeyboardEntry = false;
    recordInteraction();
    if (overlay && !dismissOverlay(overlay)) return null;

    const id = nextOverlayId++;
    const owner: OverlayOwner = {
      id,
      root: overlayRoot,
      dismiss,
      returnFocus,
      dismissRequested: false,
      clickListener: (event) => overlayRootClick(owner, event),
    };
    overlay = owner;
    if (overlayRoot.classList.contains("obe-reader-note-sheet")) syncNoticeAction();
    if (overlayRoot !== root && root.contains(overlayRoot)) {
      overlayRoot.addEventListener("click", owner.clickListener);
    }
    updatePositionFeedback();
    return id;
  };

  const menuActionGroup = (action: ReaderAction): "primary" | "navigation" | "more" =>
    action.group ?? "primary";
  const menuActionEnabled = (action: ReaderAction): boolean => action.isEnabled?.() ?? true;

  const isCurrentMenuAction = (
    veil: HTMLElement,
    view: "root" | "more",
    button: HTMLElement,
  ): boolean => {
    const panel = menuViewElement(veil, view);
    return Boolean(
      isCurrentMenuOverlay(veil) &&
        menuView === view &&
        button.isConnected &&
        veil.contains(button) &&
        panel?.contains(button),
    );
  };

  const closeMenu = (restoreFocus = true): void => {
    const veil = menuVeil;
    const id = menuOverlayId;
    menuVeil = null;
    menuOverlayId = null;
    menuView = null;
    readingStateNoticeAction = undefined;
    if (id !== null) releaseOverlay(id, restoreFocus);
    veil?.remove();
  };

  const refreshReadingStateNotice = (
    menu: HTMLElement, veil: HTMLElement, notice: ReaderReadingStateNotice | null,
  ): boolean => {
    let node = menu.querySelector<HTMLElement>(".obe-reader-reading-state-notice");
    const previousAction = node?.querySelector<HTMLButtonElement>("[data-reader-notice-action]");
    const actionHadFocus = !!previousAction && doc.activeElement === previousAction;
    readingStateNoticeAction = notice?.action;
    if (!notice) {
      node?.remove();
      return actionHadFocus;
    }
    if (!node) {
      node = createEl(doc, "div");
      node.className = "obe-reader-reading-state-notice";
      node.setAttribute("role", "status");
      node.setAttribute("aria-live", "polite");
      const message = createEl(doc, "div");
      message.className = "obe-reader-reading-state-message";
      node.append(message);
      menu.prepend(node);
    }
    const message = node.querySelector<HTMLElement>(".obe-reader-reading-state-message")!;
    const text = [notice.text, ...(notice.details ?? [])].join("\n");
    if (message.textContent !== text) message.textContent = text;
    if (!notice.action) {
      node.querySelector(".obe-reader-notice-clip")?.remove();
      return actionHadFocus;
    }
    let button = previousAction;
    if (!button) {
      button = appendMenuButton(node, "notice");
      button.className = "obe-reader-menu-item obe-reader-hit-target";
      button.setAttribute("role", "menuitem");
      button.setAttribute("data-reader-notice-action", "");
      button.addEventListener("click", (event) => {
        event.preventDefault(); event.stopPropagation();
        const action = readingStateNoticeAction, current = options.getReadingStateNotice?.();
        if (!isCurrentMenuOverlay(veil) || !button?.isConnected || button.disabled || !action
          || current?.action?.run !== action.run || current.action.isEnabled?.() === false) return;
        closeMenu();
        void action.run();
      });
    }
    button.textContent = notice.action.label;
    button.disabled = notice.action.isEnabled?.() === false;
    return actionHadFocus && button.disabled;
  };

  const openMenu = (input: "pointer" | "keyboard" = "keyboard"): void => {
    if (disposed || closing || menuVeil) return;
    const wasVisible = chromeVisible;
    if (!wasVisible) showChrome();

    const veil = createEl(doc, "div");
    veil.className = "obe-reader-menu-veil";
    veil.dataset.readerUi = "menu-veil";
    veil.addEventListener("click", (event) => {
      if (event.target !== veil || !isCurrentMenuOverlay(veil)) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    });

    const menu = createEl(doc, "div");
    menu.className = "obe-reader-menu";
    menu.dataset.readerUi = "menu";
    menu.dataset.readerMenuInput = input;
    menuButton.dataset.readerMenuInput = input;
    menu.setAttribute("role", "menu");
    menu.setAttribute("tabindex", "-1");
    veil.append(menu);

    const rootView = createEl(doc, "div");
    rootView.className = "obe-reader-menu-view obe-reader-menu-root-view";
    rootView.dataset.readerMenuView = "root";
    rootView.setAttribute("role", "group");

    const appendAction = (parent: HTMLElement, action: ReaderAction, view: "root" | "more"): void => {
      const group = menuActionGroup(action);
      const item = appendMenuButton(parent, group);
      item.className = `obe-reader-menu-item obe-reader-hit-target${group === "navigation" ? " obe-reader-menu-navigation-item" : ""}`;
      const actionClass = action.id.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
      if (actionClass) item.classList.add(`obe-reader-${actionClass}`);
      item.dataset.readerAction = action.id;
      item.dataset.readerGroup = group;
      item.setAttribute("role", action.isSelected ? "menuitemcheckbox" : "menuitem");
      if (action.icon) icon(item, action.icon);
      const label = createEl(doc, "span");
      label.className = "obe-reader-menu-label";
      item.append(label);
      item.addEventListener("click", (event) => {
        event.stopPropagation();
        if (
          !isCurrentMenuAction(veil, view, item) ||
          menuActionGroup(action) !== group ||
          (view === "more" ? group !== "more" : group === "more") ||
          item.disabled ||
          !menuActionEnabled(action)
        ) {
          return;
        }
        closeMenu();
        void action.run();
      });
    };

    const primaryActions = actions.filter((action) => menuActionGroup(action) === "primary");
    const navigationActions = actions.filter((action) => menuActionGroup(action) === "navigation");
    const moreActions = actions.filter((action) => menuActionGroup(action) === "more");
    for (const action of primaryActions) appendAction(rootView, action, "root");

    if (navigationActions.length > 0) {
      const navigation = createEl(doc, "div");
      navigation.className = "obe-reader-menu-navigation";
      navigation.dataset.readerMenuNavigation = "";
      navigation.setAttribute("role", "group");
      for (const action of navigationActions) appendAction(navigation, action, "root");
      rootView.append(navigation);
    }

    let moreButton: HTMLButtonElement | null = null;
    if (moreActions.length > 0) {
      moreButton = appendMenuButton(rootView, "more");
      moreButton.className = "obe-reader-menu-more obe-reader-hit-target";
      moreButton.dataset.readerMenuTarget = "more";
      moreButton.setAttribute("role", "menuitem");
      moreButton.setAttribute("aria-haspopup", "true");
      icon(moreButton, "more");
      const moreLabel = createEl(doc, "span");
      moreLabel.className = "obe-reader-menu-label";
      moreButton.append(moreLabel);
      moreButton.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!isCurrentMenuAction(veil, "root", moreButton as HTMLButtonElement)) return;
        showMenuView("more");
      });
    }

    const moreView = createEl(doc, "div");
    moreView.className = "obe-reader-menu-view obe-reader-menu-more-view";
    moreView.dataset.readerMenuView = "more";
    moreView.hidden = true;
    moreView.setAttribute("inert", "");
    moreView.setAttribute("aria-hidden", "true");
    moreView.setAttribute("role", "group");

    const moreHeader = createEl(doc, "div");
    moreHeader.className = "obe-reader-menu-header";
    const backButton = appendMenuButton(moreHeader, "back");
    backButton.className = "obe-reader-menu-back obe-reader-hit-target";
    backButton.dataset.readerMenuBack = "";
    backButton.setAttribute("role", "menuitem");
    const backLabel = createEl(doc, "span");
    backLabel.className = "obe-reader-menu-label";
    backButton.append(backLabel);
    backButton.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!isCurrentMenuAction(veil, "more", backButton)) return;
      showMenuView("root", moreButton);
    });
    const moreHeading = createEl(doc, "div");
    moreHeading.className = "obe-reader-menu-heading";
    moreHeading.setAttribute("role", "heading");
    moreHeading.setAttribute("aria-level", "2");
    moreHeader.append(moreHeading);
    moreView.append(moreHeader);
    for (const action of moreActions) appendAction(moreView, action, "more");

    menu.append(rootView, moreView);
    const id = claimOverlay(veil, () => closeMenu(), menuButton);
    if (id === null) {
      setChromeVisible(wasVisible, false);
      return;
    }

    menuVeil = veil;
    menuOverlayId = id;
    menuView = "root";
    root.append(veil);
    // claimOverlay already updated position and title geometry. Populate
    // action state once, before choosing the first enabled focus target.
    refreshActions();
    showMenuView("root");
  };

  const refreshActions = (): void => {
    if (disposed) return;
    const closeLabel = uiText("Close the book");
    const menuLabel = uiText("Reading menu");
    closeButton.setAttribute("aria-label", closeLabel);
    closeButton.setAttribute("title", closeLabel);
    menuButton.setAttribute("aria-label", menuLabel);
    const notice = options.getReadingStateNotice?.() ?? null;
    menuButton.setAttribute("title", notice ? `${menuLabel} — ${notice.text}` : menuLabel);
    menuButton.toggleAttribute("data-reader-reading-state-notice", !!notice);
    if (notice) menuButton.setAttribute("aria-description", notice.text);
    else menuButton.removeAttribute("aria-description");
    const menuRoot = menuVeil?.querySelector<HTMLElement>(".obe-reader-menu");
    if (menuRoot && menuVeil) {
      const activeElement = doc.activeElement;
      let focusedActionBecameDisabled = refreshReadingStateNotice(menuRoot, menuVeil, notice);
      const rootMenuLabel = uiText("Reading menu");
      const moreMenuLabel = uiText("More reading actions");
      const activeLabel = menuView === "more" ? moreMenuLabel : rootMenuLabel;
      menuRoot.setAttribute("aria-label", activeLabel);
      const rootView = menuViewElement(menuVeil, "root");
      const moreView = menuViewElement(menuVeil, "more");
      rootView?.setAttribute("aria-label", rootMenuLabel);
      moreView?.setAttribute("aria-label", moreMenuLabel);
      const moreHeading = moreView?.querySelector<HTMLElement>(".obe-reader-menu-heading");
      if (moreHeading && moreHeading.textContent !== moreMenuLabel) moreHeading.textContent = moreMenuLabel;
      const navigation = rootView?.querySelector<HTMLElement>(".obe-reader-menu-navigation");
      if (navigation) {
        navigation.setAttribute(
          "aria-label",
          actions
            .filter((action) => menuActionGroup(action) === "navigation")
            .map((action) => uiText(action.label))
            .join(", "),
        );
      }

      const moreButton = rootView?.querySelector<HTMLButtonElement>('[data-reader-menu-target="more"]');
      if (moreButton) {
        const moreLabelNode = moreButton.querySelector<HTMLElement>(".obe-reader-menu-label");
        if (moreLabelNode && moreLabelNode.textContent !== moreMenuLabel) moreLabelNode.textContent = moreMenuLabel;
        moreButton.setAttribute("aria-label", moreMenuLabel);
        moreButton.setAttribute("title", moreMenuLabel);
        moreButton.setAttribute("aria-expanded", String(menuView === "more"));
      }
      const backButton = moreView?.querySelector<HTMLButtonElement>("[data-reader-menu-back]");
      if (backButton) {
        const backLabel = uiText("Back");
        const backLabelNode = backButton.querySelector<HTMLElement>(".obe-reader-menu-label");
        if (backLabelNode && backLabelNode.textContent !== backLabel) backLabelNode.textContent = backLabel;
        backButton.setAttribute("aria-label", backLabel);
        backButton.setAttribute("title", backLabel);
      }

      for (const item of Array.from(menuRoot.querySelectorAll<HTMLButtonElement>("[data-reader-action]"))) {
        const action = actions.find(
          (candidate) =>
            candidate.id === item.dataset.readerAction &&
            menuActionGroup(candidate) === item.dataset.readerGroup,
        );
        if (!action) continue;
        const label = item.querySelector<HTMLElement>(".obe-reader-menu-label");
        // Always evaluate the getter: it also captures the action that this menu represents.
        const text = uiText(action.getLabel?.() ?? action.label);
        if (label && label.textContent !== text) label.textContent = text;
        if (action.isSelected) {
          const checked = String(action.isSelected());
          if (item.getAttribute("aria-checked") !== checked) item.setAttribute("aria-checked", checked);
        }
        if (action.isBusy) {
          const busy = String(action.isBusy());
          if (item.getAttribute("aria-busy") !== busy) item.setAttribute("aria-busy", busy);
        } else if (item.hasAttribute("aria-busy")) item.removeAttribute("aria-busy");
        const disabled = !menuActionEnabled(action);
        if (activeElement === item && disabled) focusedActionBecameDisabled = true;
        if (item.disabled !== disabled) item.disabled = disabled;
        if (item.getAttribute("aria-disabled") !== String(disabled)) item.setAttribute("aria-disabled", String(disabled));
      }

      if (focusedActionBecameDisabled && menuView) {
        const currentView = menuViewElement(menuVeil, menuView);
        const fallback = currentView ? focusablesIn(currentView)[0] : null;
        fallback?.focus({ preventScroll: true });
      }
    }
  };

  const refresh = (reason?: "page"): void => {
    refreshActions();
    updatePositionFeedback(reason !== "page");
  };

  const bindClip = (nextClip: HTMLElement | null): void => {
    if (disposed && nextClip !== null) return;
    if (clip) {
      clip.removeEventListener("scroll", onClipScroll);
      clip.removeEventListener("scroll", resetPagedScroll, true);
    }
    clip = nextClip;
    if (clip) {
      clip.addEventListener("scroll", resetPagedScroll, { capture: true, passive: true });
      clip.addEventListener("scroll", onClipScroll, { passive: true });
    }
  };

  function onClipScroll(): void {
    if (
      disposed ||
      !options.isCurrent() ||
      overlay ||
      options.androidNativeSelection && (!currentPosition().scrollMode
        || hasNonCollapsedSelection(doc.getSelection()) || touchGesture?.longPressed) ||
      options.isProgrammaticScroll()
    ) {
      return;
    }
    hideChrome();
  }

  const onCloseClick = (): void => {
    if (!disposed && !closing && options.isCurrent()) void options.requestClose();
  };
  const onMenuClick = (event: MouseEvent): void => {
    const input = menuPointerPending || event.detail > 0 ? "pointer" : "keyboard";
    menuPointerPending = false;
    openMenu(input);
  };
  const onPositionClick = (event: MouseEvent): void => {
    event.stopPropagation();
    const position = currentPosition();
    if (positionButton.disabled || !canOpenPositionPage(position)) return;
    void options.requestPage?.();
  };

  closeButton.addEventListener("click", onCloseClick);
  menuButton.addEventListener("click", onMenuClick);
  positionButton.addEventListener("click", onPositionClick);

  const edgeForPoint = (clientX: number, target: HTMLElement, position: ReturnType<typeof currentPosition>): ReaderDirection | null => {
    // The inset paper owns the page edges. The full-width blank strips, including
    // their four corners, belong to the same chrome toggle as the paper's middle.
    if (!isReaderTarget(target) || position.scrollMode || position.navMode !== "click" || !canNavigate()) return null;
    const rect = area.getBoundingClientRect(), width = rect.width || root.getBoundingClientRect().width;
    if (width <= 0) return null;
    const x = clientX - rect.left, edge = Math.min(MAX_EDGE_WIDTH_PX, width / 4);
    return x >= 0 && x <= edge ? "prev" : x >= width - edge && x <= width ? "next" : null;
  };

  const isCompatibilityTouchClick = (event: MouseEvent): boolean => {
    const input = event as MouseEvent & { pointerType?: string; sourceCapabilities?: { firesTouchEvents?: boolean } | null };
    return input.pointerType === "touch" || input.sourceCapabilities?.firesTouchEvents === true
      || event.detail > 0 && !input.pointerType && input.sourceCapabilities?.firesTouchEvents !== false;
  };

  const onEdgeMouseDown = (event: MouseEvent): void => {
    if (!canNavigate() || event.defaultPrevented || event.button !== 0
      || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = eventElement(event.target);
    if (!target || closestInteractive(target, root)) return;
    if (options.androidNativeSelection && isCompatibilityTouchClick(event) && (target === root || isPlainTextTarget(target))) {
      const selection = doc.getSelection();
      const flow = area.querySelector(".obe-flow");
      const selectedHere = hasNonCollapsedSelection(selection) && !!flow?.contains(selection!.anchorNode)
        && flow.contains(selection!.focusNode);
      const pendingTap = ghostClick && Date.now() <= ghostClick.until
        && (ghostClick.selectionHandoff || target === root && ghostClick.textEdge
          && Math.hypot(event.clientX - ghostClick.x, event.clientY - ghostClick.y) <= 24);
      if (selectedHere || pendingTap) { event.stopPropagation(); return; }
    }
    if (chromeVisible || hasNonCollapsedSelection(doc.getSelection())) return;
    // Projected objects can own clicks even without native interactive roles.
    if (target.closest("img,[data-obe-ref],[data-obe-note-unavailable],.obe-hl,[data-obe-v3-highlight],[data-obe-v3-pending-highlight],[data-obe-v3-pending-color]")) return;
    const position = currentPosition();
    // Obsidian restores the phone status bar on bubbling window mousedown. Keep
    // only this page press local. Do not prevent focus/selection, synthesize a
    // click, or turn here: the subsequent click remains the sole page action.
    if (position.ready !== false && edgeForPoint(event.clientX, target, position) && options.keepEdgePressLocal?.()) event.stopPropagation();
  };

  const onClick = (event: MouseEvent): void => {
    if (disposed || !options.isCurrent() || event.defaultPrevented) return;
    if (consumeReaderSheetClick(root, event)) return;
    const target = eventElement(event.target);
    let recoveredEdgeOrigin: HTMLElement | null = null;
    if (!target) return;
    if (closing) {
      if (isTapTarget(target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }

    // The geometry receipt has a short lifetime. An Android selection press may
    // echo after that window and is retired only by a fresh touch or pointer press.
    const positionTarget = options.androidNativeSelection && (target === root || isPlainTextTarget(target));
    if (androidTextPress && positionTarget && isCompatibilityTouchClick(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (ghostClick) {
      if (Date.now() > ghostClick.until) {
        ghostClick = null;
      } else {
        const sameTarget =
          ghostClick.target === event.target ||
          (isDomNode(ghostClick.target) && ghostClick.target.contains(target)) ||
          target.contains(isDomNode(ghostClick.target) ? ghostClick.target : target);
        const nearStart =
          Math.hypot(event.clientX - ghostClick.x, event.clientY - ghostClick.y) <= 24;
        const compatibilityClick = isCompatibilityTouchClick(event);
        const redirectedSelectionClick = compatibilityClick && ghostClick.selectionHandoff
          && (target === root || isPlainTextTarget(target));
        if (ghostClick.suppress && (sameTarget && nearStart || redirectedSelectionClick)) {
          ghostClick = null;
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        const origin = eventElement(ghostClick.target);
        if (!ghostClick.suppress && compatibilityClick && target === root && nearStart && ghostClick.textEdge
          && isPlainTextTarget(origin) && edgeForPoint(event.clientX, origin, currentPosition()) === ghostClick.textEdge) {
          recoveredEdgeOrigin = origin;
        }
        ghostClick = null;
      }
    }

    const insideOverlay = isInsideActiveOverlay(event.target);
    if (overlay && !insideOverlay) return;
    if (!insideOverlay && isTapTarget(target) && options.onObjectClick(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.defaultPrevented || insideOverlay) return;
    if (!isTapTarget(target) || closestInteractive(target, root)) return;

    const selectionIntent = classifySelectionPoint(doc.getSelection(), target, {
      x: event.clientX,
      y: event.clientY,
    });
    if (selectionIntent === "outside") {
      options.clearSelection();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (selectionIntent === "unknown" || (positionTarget && selectionIntent === "inside")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    const position = currentPosition(), direction = edgeForPoint(event.clientX, recoveredEdgeOrigin ?? target, position);
    if (direction) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const edgeNavigate = options.navigateFromEdge;
      if (!edgeNavigate || position.ready !== false) (edgeNavigate ?? options.navigate)(direction);
      return;
    }

    setChromeVisible(!chromeVisible, false);
  };

  const onMenuPointerDown = (event: Event): void => {
    if (disposed || closing || !options.isCurrent()) return;
    const target = eventElement(event.target);
    if (target) setMenuInput("pointer");
    if (target && menuButton.contains(target)) menuPointerPending = true;
  };

  const onPointerDown = (event: PointerEvent): void => {
    readerSheetGhostClicks.delete(root);
    const target = eventElement(event.target);
    if (
      disposed ||
      closing ||
      !options.isCurrent() ||
      event.pointerType === "touch" ||
      event.button !== 0
    ) {
      return;
    }
    // A new mouse press ends any completed tap's focus handoff. A cancelled
    // blank tap's broad root target must not suppress a real control click.
    if (androidTextPress || ghostClick && (!ghostClick.suppress || isChromeBlankTarget(eventElement(ghostClick.target)))) ghostClick = null;
    androidTextPress = false;
    if (overlay || !target || closestInteractive(target, root) || !isTapTarget(target)) return;
    pointerGesture = {
      readerTarget: isReaderTarget(target), startedAt: Date.now(),
      target: event.target,
      x: event.clientX,
      y: event.clientY,
      moved: false,
      longPressed: false,
      selectionIntent: classifySelectionPoint(doc.getSelection(), target, {
        x: event.clientX,
        y: event.clientY,
      }),
      pointerId: event.pointerId,
    };
    if (pointerGesture.readerTarget) options.onSelectionGesture(true, false);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!pointerGesture || (pointerGesture.pointerId !== undefined && event.pointerId !== pointerGesture.pointerId)) return;
    if (
      !pointerGesture.moved &&
      Math.hypot(event.clientX - pointerGesture.x, event.clientY - pointerGesture.y) > MOVE_THRESHOLD_PX
    ) {
      pointerGesture.moved = true;
      if (pointerGesture.readerTarget) hideChromeForGesture();
    }
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (pointerGesture && pointerGesture.pointerId !== undefined && event.pointerId !== pointerGesture.pointerId) return;
    completePointerGesture(false, { x: event.clientX, y: event.clientY });
  };

  const onPointerCancel = (event: PointerEvent): void => {
    if (pointerGesture && pointerGesture.pointerId !== undefined && event.pointerId !== pointerGesture.pointerId) return;
    completePointerGesture(true, { x: event.clientX, y: event.clientY });
  };

  const onTouchStart = (event: TouchEvent): void => {
    readerSheetGhostClicks.delete(root);
    if (disposed || closing || !options.isCurrent() || overlay) return;
    ghostClick = null;
    if (event.touches.length !== 1) {
      completeTouchGesture(true);
      return;
    }
    const touch = event.touches[0];
    const target = event.target;
    const element = eventElement(target);
    androidTextPress = !!options.androidNativeSelection && isPlainTextTarget(element);
    if (
      !element ||
      !isTapTarget(element) ||
      closestInteractive(element, root, area)
    ) {
      return;
    }

    clearLongPressTimer();
    touchGesture = {
      readerTarget: isReaderTarget(element), startedAt: Date.now(),
      highlightTarget: !!element.closest('span.obe-hl[role="button"][data-obe-v3-highlight]'),
      target,
      x: touch.clientX,
      y: touch.clientY,
      moved: false,
      longPressed: false,
      selectionIntent: classifySelectionPoint(doc.getSelection(), element, {
        x: touch.clientX,
        y: touch.clientY,
      }),
    };
    if (touchGesture.readerTarget) options.onSelectionGesture(true, false);
    longPressTimer = doc.defaultView?.setTimeout(() => {
      longPressTimer = null;
      if (!touchGesture || disposed || !options.isCurrent()) return;
      touchGesture.longPressed = true;
      if (touchGesture.readerTarget && !holdsAndroidSelection(touchGesture)) hideChromeForGesture();
    }, LONG_PRESS_MS) ?? null;
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (!touchGesture) return;
    if (event.touches.length !== 1) {
      completeTouchGesture(true);
      return;
    }
    const touch = event.touches[0];
    observeAndroidHold(touchGesture);
    const distance = Math.hypot(touch.clientX - touchGesture.x, touch.clientY - touchGesture.y);
    if (!touchGesture.moved && distance > MOVE_THRESHOLD_PX) {
      touchGesture.moved = true;
      clearLongPressTimer();
      if (touchGesture.readerTarget && !holdsAndroidSelection(touchGesture)) hideChromeForGesture();
    }
  };

  const onTouchEnd = (event: TouchEvent): void => {
    if (!touchGesture) return;
    const touch = event.changedTouches[0];
    completeTouchGesture(false, touch ? { x: touch.clientX, y: touch.clientY } : undefined, event);
  };

  const onTouchCancel = (event: TouchEvent): void => {
    const touch = event.changedTouches[0];
    completeTouchGesture(true, touch ? { x: touch.clientX, y: touch.clientY } : undefined, event);
  };

  const onSelectionContextMenu = (event: MouseEvent): void => {
    if (disposed || closing || !options.isCurrent()) return;
    const target = eventElement(event.target), active = eventElement(doc.activeElement);
    if (!target || !area.contains(target) || target.closest(EDITABLE_SELECTOR)
      || (active && root.contains(active) && active.closest(EDITABLE_SELECTOR))) return;
    const flow = area.querySelector<HTMLElement>(".obe-flow"), selection = doc.getSelection();
    if (!flow || !flow.contains(target)) return;
    if (androidTextPress && touchGesture && !touchGesture.moved) touchGesture.longPressed = true;
    if (!selection || selection.isCollapsed || !selection.rangeCount) {
      // Some touch hosts request their menu before publishing the selected Range.
      // Only our live reading gesture owns that early event; ordinary clicks do not.
      if (touchGesture?.readerTarget && !eventElement(touchGesture.target)?.closest(EDITABLE_SELECTOR)
        && flow.contains(eventElement(touchGesture.target))) event.preventDefault();
      return;
    }
    if (!selection.toString().trim()) return;
    for (let index = 0; index < selection.rangeCount; index++) {
      const range = selection.getRangeAt(index);
      if (!flow.contains(range.startContainer) || !flow.contains(range.endContainer)
        || eventElement(range.startContainer)?.closest(EDITABLE_SELECTOR)
        || eventElement(range.endContainer)?.closest(EDITABLE_SELECTOR)) return;
    }
    // Keep the live Range/handles and the Reader's custom actions. This cancels
    // only the DOM menu; a host-native toolbar without this event is OS-owned.
    event.preventDefault();
  };

  const onFocusIn = (event: FocusEvent): void => {
    if (disposed || !options.isCurrent()) return;
    if (event.target !== menuButton) pendingKeyboardEntry = false;
    if (event.target !== root || chromeVisible) return;
    // Native tap focus can precede click, even after touchend. Let the owned
    // click decide chrome; unpaired focus still reveals it for keyboard entry.
    const selection = doc.getSelection(), flow = options.androidNativeSelection ? area.querySelector(".obe-flow") : null;
    const selecting = flow && hasNonCollapsedSelection(selection) && flow.contains(selection!.anchorNode) && flow.contains(selection!.focusNode);
    const tapFocus = pointerGesture || touchGesture || selecting
      || (ghostClick && (!ghostClick.suppress || ghostClick.selectionHandoff) && Date.now() <= ghostClick.until);
    if (!tapFocus) showChrome();
  };

  const releaseDocument = observeReaderDocument(root, (owner) => {
    if (owner !== doc) {
      // A pressed pointer belongs to its old window. It must not consume the
      // first selection or tap in the destination window.
      clearLongPressTimer();
      if (pointerGesture?.readerTarget || touchGesture?.readerTarget) endSelectionGesture(true);
      pointerGesture = null;
      touchGesture = null;
      ghostClick = null;
      androidTextPress = false;
      cancelKeyboardEntry();
      recordInteraction();
      doc = owner;
      syncNoticeAction();
    }
    const win = owner.defaultView;
    const releaseIndentation = bindReaderIndentation(owner);
    const releaseModalChrome = observeReaderModalChrome(root);
    const releaseLeafInset = options.leafHost && observeReaderLeafInsets(root, bottom, options.leafHost);
    owner.addEventListener("focusin", recordInteraction, true);
    owner.addEventListener("visibilitychange", recordInteraction);
    win?.addEventListener("blur", recordInteraction);
    owner.addEventListener("keydown", onDocumentKeyDown, true);
    owner.addEventListener("focusin", onDocumentFocus, true);
    owner.addEventListener("pointerdown", cancelKeyboardEntry, true);
    owner.addEventListener("touchstart", cancelKeyboardEntry, { capture: true, passive: true });
    win?.addEventListener("blur", cancelKeyboardEntry);
    owner.addEventListener("pointermove", onPointerMove, true);
    owner.addEventListener("pointerup", onPointerUp, true);
    owner.addEventListener("pointercancel", onPointerCancel, true);
    return () => {
      owner.removeEventListener("focusin", recordInteraction, true);
      owner.removeEventListener("visibilitychange", recordInteraction);
      win?.removeEventListener("blur", recordInteraction);
      owner.removeEventListener("keydown", onDocumentKeyDown, true);
      owner.removeEventListener("focusin", onDocumentFocus, true);
      owner.removeEventListener("pointerdown", cancelKeyboardEntry, true);
      owner.removeEventListener("touchstart", cancelKeyboardEntry, true);
      win?.removeEventListener("blur", cancelKeyboardEntry);
      owner.removeEventListener("pointermove", onPointerMove, true);
      owner.removeEventListener("pointerup", onPointerUp, true);
      owner.removeEventListener("pointercancel", onPointerCancel, true);
      setReaderNoticeAction(owner, root, null);
      releaseIndentation();
      releaseModalChrome?.();
      if (releaseLeafInset) releaseLeafInset();
    };
  });
  if (options.keepEdgePressLocal || options.androidNativeSelection) root.addEventListener("mousedown", onEdgeMouseDown);
  root.addEventListener("click", onClick, true);
  root.addEventListener("keydown", onRootKeyDown, true);
  root.addEventListener("pointerdown", onMenuPointerDown, true);
  root.addEventListener("pointerdown", onPointerDown, true);
  root.addEventListener("touchstart", onMenuPointerDown, { capture: true, passive: true });
  root.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  root.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
  root.addEventListener("touchend", onTouchEnd, { capture: true, passive: false });
  root.addEventListener("touchcancel", onTouchCancel, { capture: true, passive: true });
  root.addEventListener("focusin", onFocusIn);
  area.addEventListener("contextmenu", onSelectionContextMenu, true);

  // Move only the three caller-owned display nodes. Keep each node alive and restore
  // it to its parent when that parent survives the legacy-chrome cleanup.
  titleSlot.append(title);
  const oldParents = new Set(
    placements.map((placement) => placement.parent).filter((parent): parent is HTMLElement => parent.nodeType === 1),
  );
  const oldBars = new Set<HTMLElement>();
  for (const placement of placements) {
    let ancestor = placement.parent.nodeType === 1 ? placement.parent as HTMLElement : null;
    while (ancestor && ancestor !== root && !area.contains(ancestor)) {
      if (
        ancestor !== top &&
        ancestor !== bottom &&
        !ancestor.contains(area) &&
        (ancestor.classList.contains("obe-top") || ancestor.classList.contains("obe-bot"))
      ) {
        oldBars.add(ancestor);
        break;
      }
      ancestor = ancestor.parentElement;
    }
  }
  for (const oldBar of oldBars) oldBar.remove();

  for (const oldParent of oldParents) {
    const buttons = oldParent.querySelectorAll<HTMLElement>('button,[role="button"]');
    for (const button of Array.from(buttons)) {
      if (
        button === closeButton ||
        button === menuButton ||
        button === title ||
        button === page ||
        button === percent ||
        area.contains(button) ||
        [title, page, percent].some((node) => node.contains(button))
      ) {
        continue;
      }
      if (oldParent === root && button.parentElement !== root) continue;
      button.remove();
    }
  }
  for (const oldParent of oldParents) {
    let current = oldParent;
    while (current !== root && current !== area && !area.contains(current)) {
      if (current.childNodes.length > 0 && (current.children.length > 0 || hasNonWhitespaceText(current))) break;
      const parent = current.parentElement;
      current.remove();
      if (!parent) break;
      current = parent;
    }
  }

  // Keep caller-owned display nodes and their original state; only page and percent
  // text is replaced by this controller, so do not roll back later title updates.
  for (const node of [title, page, percent]) {
    priorVisibleNodes.set(node, {
      hidden: node.hidden,
      ariaHidden: node.getAttribute("aria-hidden"),
      inert: node.hasAttribute("inert"),
      role: node.getAttribute("role"),
      tabIndex: node.getAttribute("tabindex"),
      textContent: node === title ? null : node.textContent,
    });
  }

  const dispose = (): void => {
    if (disposed) return;
    recordInteraction();
    for (const type of interactionEvents) root.removeEventListener(type, recordInteraction, true);
    releaseDocument();
    if (menuVeil) closeMenu(false);
    clearLongPressTimer();
    if (touchGesture) {
      if (touchGesture.readerTarget) endSelectionGesture(true);
      touchGesture = null;
    }
    if (pointerGesture) {
      if (pointerGesture.readerTarget) endSelectionGesture(true);
      pointerGesture = null;
    }
    disposed = true;
    readerSheetGhostClicks.delete(root);
    titleObserver?.disconnect();
    titleObserver = null;

    bindClip(null);
    root.removeEventListener("mousedown", onEdgeMouseDown);
    root.removeEventListener("click", onClick, true);
    root.removeEventListener("keydown", onRootKeyDown, true);
    root.removeEventListener("pointerdown", onMenuPointerDown, true);
    root.removeEventListener("pointerdown", onPointerDown, true);
    root.removeEventListener("touchstart", onMenuPointerDown, true);
    root.removeEventListener("touchstart", onTouchStart, true);
    root.removeEventListener("touchmove", onTouchMove, true);
    root.removeEventListener("touchend", onTouchEnd, true);
    root.removeEventListener("touchcancel", onTouchCancel, true);
    root.removeEventListener("focusin", onFocusIn);
    area.removeEventListener("contextmenu", onSelectionContextMenu, true);
    closeButton.removeEventListener("click", onCloseClick);
    menuButton.removeEventListener("click", onMenuClick);
    positionButton.removeEventListener("click", onPositionClick);

    if (overlay) {
      overlay.root.removeEventListener("click", overlay.clickListener);
      overlay = null;
    }
    menuVeil?.remove();
    menuVeil = null;
    menuOverlayId = null;
    paper.remove();
    top.remove();
    bottom.remove();

    for (const placement of [...placements].reverse()) {
      restorePlacement(placement, root);
    }
    for (const [node, prior] of priorVisibleNodes) {
      node.hidden = prior.hidden;
      if (prior.ariaHidden === null) node.removeAttribute("aria-hidden");
      else node.setAttribute("aria-hidden", prior.ariaHidden);
      node.toggleAttribute("inert", prior.inert);
      if (prior.role === null) node.removeAttribute("role");
      else node.setAttribute("role", prior.role);
      if (prior.tabIndex === null) node.removeAttribute("tabindex");
      else node.setAttribute("tabindex", prior.tabIndex);
      if (prior.textContent !== null) node.textContent = prior.textContent;
    }
    for (const [button, previous] of priorButtonTabIndices) {
      if (previous === null) button.removeAttribute("tabindex");
      else button.setAttribute("tabindex", previous);
    }
    if (!pageHadDisplayClass) page.classList.remove("obe-reader-page-display");
    if (!percentHadDisplayClass) percent.classList.remove("obe-reader-percent-display");
    root.classList.toggle("obe-reader-ui-closing", wasClosing);
    if (originalChrome === undefined) delete root.dataset.obeChrome;
    else root.dataset.obeChrome = originalChrome;
    if (!rootHadScopeClass) root.classList.remove("obe-reader-v2");
    if (originalTabIndex === null) root.removeAttribute("tabindex");
    else root.setAttribute("tabindex", originalTabIndex);
  };

  const controller: ReaderUiController = {
    get interactionEpoch() { return interactionEpoch; },
    get overlayEpoch() { return nextOverlayId - 1; },
    returnSlot,
    forwardReturnSlot,
    menuButton,
    closeButton,
    positionButton,
    canNavigate,
    setVisible: (visible) => setChromeVisible(visible, true),
    afterPageChange: (previous, current) => {
      if (previous !== current) hideChrome();
    },
    bindClip,
    setClosing: (value) => {
      if (disposed) return;
      if (value && !closing) recordInteraction();
      closing = value;
      // Disabling a focused close button can flush layout. Do it before
      // invalidating the whole reading area with the closing class.
      closeButton.disabled = value;
      menuButton.disabled = value;
      root.classList.toggle("obe-reader-ui-closing", value);
      // Preserve the measured title spacing while changing interactivity.
      updatePositionFeedback(false);
    },
    refresh,
    openMenu,
    closeMenu: () => closeMenu(),
    backFromOverlay: () => {
      if (!overlay || disposed || closing || !options.isCurrent() || !root.contains(overlay.root)) return false;
      // A veto or asynchronous dismissal also owns this Back. Never close the book underneath it.
      backFromOverlay(overlay);
      return true;
    },
    setHighlightPopupVisible(visible) {
      if (disposed || popupVisible === visible) return;
      popupVisible = visible;
      syncNoticeAction();
    },
    claimOverlay,
    releaseOverlay,
    dispose,
  };

  const Resize = doc.defaultView?.ResizeObserver;
  if (Resize) {
    titleObserver = new Resize(updateTitleClearance);
    for (const element of [top, returnSlot, forwardReturnSlot, closeButton]) titleObserver.observe(element);
  }
  setChromeVisible(true, false);
  refresh();
  return controller;
}

/** Find an actual visible text boundary, including a page beginning inside a long paragraph. */
export function visibleReaderTextPoint(flow: HTMLElement, clip: HTMLElement,
  beforeCheckingOtherChapters?: (viewport: DOMRect) => boolean): Range | null {
  const viewport = clip.getBoundingClientRect();
  if (!(viewport.width > 0) || !(viewport.height > 0)) return null;
  const intersects = (rect: DOMRect) => rect.width > 0 && rect.height > 0
    && rect.right > viewport.left + 0.5 && rect.left < viewport.right - 0.5
    && rect.bottom > viewport.top + 0.5 && rect.top < viewport.bottom - 0.5;
  const doc = flow.ownerDocument;
  const measured = doc.createRange();
  if (typeof measured.getClientRects !== "function") return null;
  let batch = 1;
  const isVisible = () => {
    const rects = measured.getClientRects();
    // Partial geometry shims may return a plain array for a single text node
    // and only the first fragment for a multi-node bounding box.
    if (batch === 1 && typeof rects.item === "function" && typeof measured.getBoundingClientRect === "function") batch = 64;
    for (let i = 0; i < rects.length; i++) if (intersects(rects[i])) return true;
    return false;
  };
  const skipped: Element[] = [];
  function findText(root: Element): Range | null {
    // With a single text chapter and an empty end marker, skipping that
    // chapter would only retry it on a miss. Keep the filtered path for
    // image priority, hidden subtrees and multiple chapters.
    const direct = root === flow && !beforeCheckingOtherChapters && flow.classList.contains("obe-flow-long")
      && flow.childNodes.length === 2 && flow.firstChild?.nodeType === 1 && flow.lastChild?.nodeType === 1
      && !flow.lastChild.hasChildNodes() && !flow.querySelector("style,[hidden]");
    const walker = direct ? doc.createTreeWalker(root, 4) : doc.createTreeWalker(root, 1 | 4 /* elements and text */, { acceptNode(node) {
      if (node.nodeType === 3) return 1;
      const el = node as Element;
      if (el.tagName === "STYLE" || el.hasAttribute("hidden")) return 2;
      if (root === flow && el.parentNode === flow && el.tagName === "SECTION" && el.classList.contains("obe-section")
        && chapterOutsideViewport(el, viewport)) {
        skipped.push(el);
        return 2;
      }
      return 3;
    } });
    // Read the first candidate directly. Deeper in a chapter, reject runs of
    // text only when their combined range lies wholly outside the viewport.
    // DOM order need not be spatial order. Never binary-search across nodes.
    const pending: Text[] = [];
    let at = 0;
    for (;;) {
      if (at === pending.length) {
        pending.length = 0;
        at = 0;
        while (pending.length < batch) {
          const next = walker.nextNode() as Text | null;
          if (!next) break;
          if (next.data.trim()) pending.push(next);
        }
        if (!pending.length) return null;
        if (pending.length >= 8) {
          const last = pending[pending.length - 1];
          measured.setStart(pending[0], 0);
          measured.setEnd(last, last.length);
          try {
            const box = measured.getBoundingClientRect();
            if (box.width > 0 && box.height > 0 && (box.right < viewport.left - 1 || box.left > viewport.right + 1
              || box.bottom < viewport.top - 1 || box.top > viewport.bottom + 1)) {
              at = pending.length;
              continue;
            }
          } catch { /* Some hosts provide only single-node range geometry. */ }
        }
      }
      const node = pending[at++];
      const text = node.data;
      measured.selectNodeContents(node);
      if (!isVisible()) continue;
      const splitsCharacter = (offset: number) => offset > 0 && offset < text.length
        && ((text[offset] === "\n" && text[offset - 1] === "\r")
          || (text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff
            && text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff));
      // Most pages start at a text-node boundary. If the first code unit
      // is a complete visible character, the prefix search would return 1.
      // Split characters still use the complete-fragment checks below.
      if (text.length > 2 && !splitsCharacter(1)) {
        measured.setEnd(node, 1);
        if (isVisible()) {
          const point = doc.createRange();
          point.setStart(node, 0);
          point.collapse(true);
          return point;
        }
      }
      // A prefix gives a starting candidate in a fragmented paragraph.
      let low = 1, high = text.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        measured.setEnd(node, middle);
        if (isVisible()) high = middle;
        else low = middle + 1;
      }
      const start = splitsCharacter(low - 1) ? low - 2 : low - 1;
      const end = splitsCharacter(low) ? low + 1 : low;
      measured.setStart(node, start);
      measured.setEnd(node, end);
      if (!isVisible()) continue;
      const point = doc.createRange();
      point.setStart(node, start);
      point.collapse(true);
      return point;
    }
  }

  // Check the laid out chapters first. Host styles can move a child's glyph
  // beyond a section's own rectangles, so retry skipped chapters on a miss.
  const point = findText(flow);
  if (point) return point;
  // A resume or reflow caller can accept an already proven image locator.
  // Text-only callers still check chapters whose descendants may overflow.
  if (skipped.length && beforeCheckingOtherChapters?.(viewport)) return null;
  for (const chapter of skipped) {
    const recovered = findText(chapter);
    if (recovered) return recovered;
  }
  return null;
}

const readerSheetGhostClicks = new WeakMap<HTMLElement, number>();
const readerSheetOwners = new WeakMap<HTMLElement, ReaderSheetUi>();

function consumeReaderSheetClick(root: HTMLElement, event: MouseEvent): boolean {
  const until = readerSheetGhostClicks.get(root);
  if (until === undefined) return false;
  if (Date.now() > until) { readerSheetGhostClicks.delete(root); return false; }
  if (event.detail === 0) return false; // Keyboard/programmatic activation is not the drag's trailing click.
  readerSheetGhostClicks.delete(root);
  event.preventDefault(); event.stopImmediatePropagation();
  return true;
}

export interface ReaderSheetUiOptions {
  root: HTMLElement;
  element: HTMLElement;
  header: HTMLElement;
  body: HTMLElement;
  isCurrent: () => boolean;
  canDrag?: () => boolean;
  /** Editing callers may recognize a header intent before IME is committed. */
  canStartDrag?: () => boolean;
  onDragIntent?: () => void;
  requestDismiss: () => void;
}

export interface ReaderSheetUi {
  cancelDrag(): void;
  dispose(): void;
}

/** Shared sheet frame/gesture only; callers keep their DOM, owner and save/close policy. */
export function createReaderSheetUi(options: ReaderSheetUiOptions): ReaderSheetUi {
  const { root, element, header, body } = options;
  readerSheetOwners.get(element)?.dispose();
  const doc = root.ownerDocument, win = doc.defaultView;
  const parts = [[element, "obe-reader-sheet"], [header, "obe-reader-sheet-header"], [body, "obe-reader-sheet-body"]] as const;
  const prior = parts.map(([node, className]) => ({ node, className, present: node.classList.contains(className) }));
  for (const [node, className] of parts) node.classList.add(className);
  let disposed = false, composing = false, multiplePointers = false, pendingDismiss = false, dismissRevision = 0;
  let dismissFrame: number | null = null;
  const pointers = new Set<number>();
  const releasePointer = (id: number): void => { pointers.delete(id); if (pointers.size === 0) multiplePointers = false; };
  let gesture: { kind: "pointer" | "touch"; id: number; x: number; y: number; lastY: number; dragging: boolean } | null = null;
  let press: { kind: "pointer" | "touch"; id: number; x: number; y: number; moved: boolean; multiple: boolean } | null = null;
  const listeners: Array<() => void> = [];
  const listen = <E extends Event>(target: EventTarget, type: string, callback: (event: E) => void, settings: boolean | AddEventListenerOptions = true): void => {
    const listener = callback as EventListener;
    target.addEventListener(type, listener, settings);
    listeners.push(() => target.removeEventListener(type, listener, settings));
  };
  const current = (): boolean => !disposed && element.isConnected && root.contains(element)
    && !element.hidden && !element.inert && options.isCurrent();
  const allowed = (): boolean => current() && !composing && options.canDrag?.() !== false;
  const candidateAllowed = (): boolean => current() && (options.canStartDrag ? options.canStartDrag() : allowed());
  const suppressClick = (): void => { readerSheetGhostClicks.set(root, Date.now() + 450); };
  // Observe click intent independently of header dismissal. Body scroll/selection
  // and rejected header motion keep native movement, but must not activate a row
  // or backdrop on release. Use Reader's existing click slop, not the header's
  // vertical-intent/commit thresholds, and start the click window at release.
  const beginPress = (kind: "pointer" | "touch", id: number, x: number, y: number): void => {
    if (current() && Number.isFinite(x) && Number.isFinite(y)) press = { kind, id, x, y, moved: false, multiple: false };
  };
  const observePress = (kind: "pointer" | "touch", id: number, x: number, y: number): void => {
    if (press?.kind === kind && press.id === id && Math.hypot(x - press.x, y - press.y) > MOVE_THRESHOLD_PX) press.moved = true;
  };
  const finishPress = (keepSequence = false): void => {
    if (press && (press.moved || press.multiple) && current()) suppressClick();
    // A second contact invalidates the whole click sequence. Retain that fence
    // through partial releases; each release gets its own existing click window.
    if (!keepSequence) press = null;
  };
  const finishPointerPress = (id: number, release = true): void => {
    const tracked = pointers.has(id);
    if (release) releasePointer(id);
    if (press?.kind === "pointer" && (press.id === id || press.multiple && tracked)) {
      finishPress(press.multiple && pointers.size > 0);
    }
  };
  const cancelDrag = (): void => {
    pendingDismiss = false; dismissRevision++;
    if (dismissFrame !== null) win?.cancelAnimationFrame(dismissFrame);
    dismissFrame = null;
    if (gesture?.dragging && options.isCurrent()) suppressClick();
    gesture = null;
    element.classList.remove("obe-reader-sheet-dragging");
    element.style.removeProperty("--obe-reader-sheet-drag-y");
  };
  const begin = (kind: "pointer" | "touch", id: number, x: number, y: number, target: EventTarget | null): void => {
    if (!candidateAllowed() || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const node = eventElement(target);
    if (!node || !header.contains(node) || node.closest("button,input,textarea,select,a,[contenteditable],[role=button],[data-reader-sheet-no-drag]")) return;
    const selection = win?.getSelection();
    if (selection && !selection.isCollapsed && selection.anchorNode && header.contains(selection.anchorNode)) return;
    gesture = { kind, id, x, y, lastY: y, dragging: false };
  };
  const move = (x: number, y: number, event: Event): void => {
    if (!gesture) return;
    if (!candidateAllowed()) { cancelDrag(); return; }
    const dx = Math.abs(x - gesture.x), dy = y - gesture.y;
    if (!gesture.dragging) {
      if (Math.max(dx, Math.abs(dy)) <= MOVE_THRESHOLD_PX) return;
      if (dy <= dx * 1.25) { cancelDrag(); return; }
      gesture.dragging = true;
      element.classList.add("obe-reader-sheet-dragging");
      // The owner ends only its own editing, after a real downward intent. Blur
      // may finish composition synchronously, asynchronously, or not at all.
      options.onDragIntent?.();
      if (!gesture || !candidateAllowed()) { cancelDrag(); return; }
    }
    gesture.lastY = y;
    element.style.setProperty("--obe-reader-sheet-drag-y", `${Math.max(0, dy)}px`);
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
  };
  const finish = (event: Event): void => {
    if (!gesture) return;
    const dragging = gesture.dragging;
    const commit = dragging && gesture.lastY - gesture.y >= 64 && candidateAllowed();
    cancelDrag();
    if (dragging) { if (event.cancelable) event.preventDefault(); event.stopPropagation(); }
    // Reset the visual offset first. Never submit an unfinished IME value; only
    // the matching end event can release this one gesture's dismissal intent.
    if (commit && allowed()) options.requestDismiss();
    else if (commit && composing && options.onDragIntent) pendingDismiss = true;
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    if (multiplePointers) {
      if (!press) beginPress("pointer", event.pointerId, event.clientX, event.clientY);
      if (press) press.multiple = true;
      return;
    }
    if (event.isPrimary === false) return;
    beginPress("pointer", event.pointerId, event.clientX, event.clientY);
    begin("pointer", event.pointerId, event.clientX, event.clientY, event.target);
  };
  listen<PointerEvent>(doc, "pointerdown", (event) => {
    if (gesture || pendingDismiss) cancelDrag();
    if (pointers.size === 0) press = null;
    pointers.add(event.pointerId);
    // isPrimary is per device type: touch and pen can both be primary. Once
    // multiple pointers appear, none may restart until the complete sequence ends.
    if (pointers.size > 1) {
      multiplePointers = true;
      if (press?.kind === "pointer") press.multiple = true;
      cancelDrag();
    }
  });
  listen<PointerEvent>(element, "pointerdown", onPointerDown);
  listen<PointerEvent>(doc, "pointermove", (event) => {
    if (event.pointerType === "mouse" && event.buttons === 0) {
      finishPointerPress(event.pointerId);
      if (gesture?.kind === "pointer" && gesture.id === event.pointerId) cancelDrag();
      return;
    }
    observePress("pointer", event.pointerId, event.clientX, event.clientY);
    if (gesture?.kind === "pointer" && gesture.id === event.pointerId) move(event.clientX, event.clientY, event);
  });
  listen<PointerEvent>(doc, "pointerup", (event) => {
    observePress("pointer", event.pointerId, event.clientX, event.clientY);
    finishPointerPress(event.pointerId);
    if (gesture?.kind === "pointer" && gesture.id === event.pointerId) {
      gesture.lastY = event.clientY; finish(event);
    }
  });
  listen<PointerEvent>(doc, "pointercancel", (event) => {
    finishPointerPress(event.pointerId);
    if (gesture?.kind === "pointer" && gesture.id === event.pointerId) cancelDrag();
  });
  listen<PointerEvent>(doc, "lostpointercapture", (event) => {
    finishPointerPress(event.pointerId, false);
    if (gesture?.kind === "pointer" && gesture.id === event.pointerId) cancelDrag();
  });
  if (typeof win?.PointerEvent !== "function") {
    listen<TouchEvent>(doc, "touchstart", (event) => {
      if (pendingDismiss) cancelDrag();
      if (event.touches.length > 1) {
        cancelDrag();
        if (press?.kind === "touch") press.multiple = true;
      }
    });
    listen<TouchEvent>(element, "touchstart", (event) => {
      if (gesture?.kind === "pointer" || press?.kind === "pointer" || press?.multiple || !event.touches.length) return;
      const point = event.touches[0];
      beginPress("touch", point.identifier, point.clientX, point.clientY);
      if (event.touches.length > 1) { if (press) press.multiple = true; return; }
      begin("touch", point.identifier, point.clientX, point.clientY, event.target);
    });
    listen<TouchEvent>(doc, "touchmove", (event) => {
      if (event.touches.length !== 1) {
        cancelDrag();
        if (press?.kind === "touch") press.multiple = true;
        return;
      }
      const point = event.touches[0];
      observePress("touch", point.identifier, point.clientX, point.clientY);
      if (gesture?.kind === "touch" && point.identifier === gesture.id) move(point.clientX, point.clientY, event);
    }, { capture: true, passive: false });
    listen<TouchEvent>(doc, "touchend", (event) => {
      for (const point of Array.from(event.changedTouches)) {
        observePress("touch", point.identifier, point.clientX, point.clientY);
        if (press?.kind === "touch" && (point.identifier === press.id || press.multiple)) finishPress(press.multiple && event.touches.length > 0);
        if (gesture?.kind === "touch" && point.identifier === gesture.id) { gesture.lastY = point.clientY; finish(event); }
      }
    });
    listen<TouchEvent>(doc, "touchcancel", (event) => { cancelDrag(); finishPress(press?.multiple === true && event.touches.length > 0); });
  }
  listen<CompositionEvent>(element, "compositionstart", () => { composing = true; cancelDrag(); });
  const settleDismiss = (): void => {
    if (!pendingDismiss || composing || dismissFrame !== null) return;
    const revision = dismissRevision;
    const settle = (): void => {
      if (revision !== dismissRevision) return;
      dismissFrame = null;
      if (!pendingDismiss || !allowed()) return;
      pendingDismiss = false;
      options.requestDismiss();
    };
    // This runs only after a real compositionend. Wait until the browser's next
    // rendering step so the commit's final input can land in a separate dispatch.
    if (win?.requestAnimationFrame) dismissFrame = win.requestAnimationFrame(settle);
    else queueMicrotask(settle);
  };
  listen<CompositionEvent>(element, "compositionend", () => {
    composing = false;
    settleDismiss();
  }, false); // Bubble after the editor's own target handler clears its IME guard.
  listen<InputEvent>(element, "input", () => { if (pendingDismiss && !composing) settleDismiss(); }, false);
  listen<FocusEvent>(element, "focusin", () => { if (pendingDismiss) cancelDrag(); });
  listen<KeyboardEvent>(element, "keydown", () => { if (pendingDismiss) cancelDrag(); });
  listen<MouseEvent>(root, "click", (event) => { consumeReaderSheetClick(root, event); });
  const clearGhost = (): void => { readerSheetGhostClicks.delete(root); };
  listen<PointerEvent>(root, "pointerdown", clearGhost);
  listen<TouchEvent>(root, "touchstart", clearGhost);
  if (win) listen<Event>(win, "blur", (event) => {
    // Capture also sees a sheet input's blur during editing handoff. Only an
    // actual window blur abandons the pointer sequence.
    if (event.target !== event.currentTarget) return;
    cancelDrag(); finishPress(); pointers.clear(); multiplePointers = false;
  });
  const api = {
    cancelDrag,
    dispose: () => {
      if (disposed) return;
      cancelDrag(); finishPress(); disposed = true; pointers.clear(); multiplePointers = false;
      for (const remove of listeners) remove();
      for (const item of prior) item.node.classList.toggle(item.className, item.present);
      if (readerSheetOwners.get(element) === api) readerSheetOwners.delete(element);
    },
  };
  readerSheetOwners.set(element, api);
  return api;
}

export type ReaderContentsTab = "chapters" | "bookmarks" | "highlights";

export interface ReaderContentsState {
  tab: ReaderContentsTab;
  scrollTop: Record<ReaderContentsTab, number>;
  lastCollectionTab: "bookmarks" | "highlights";
}

export interface ReaderContentsUiOptions {
  root: HTMLElement;
  panels: Record<ReaderContentsTab, HTMLElement>;
  state: ReaderContentsState;
  uiText: ReaderUiOptions["uiText"];
  icon: ReaderUiOptions["icon"];
  getHeader?: () => { title: string; position: string };
  getSelection?: () => { available: boolean; active: boolean; count: number; busy: boolean; canDelete: boolean };
  onStartSelection?: () => void;
  onCancelSelection?: (reason?: "tab-change") => void;
  onDeleteSelection?: () => void;
  onTabChange: (tab: ReaderContentsTab) => void;
  requestClose: () => void;
  isCurrent: () => boolean;
}

export interface ReaderContentsUi {
  readonly element: HTMLElement;
  show(tab: ReaderContentsTab): void;
  hide(): void;
  captureScroll(): void;
  restoreScroll(): void;
  refresh(): void;
  dispose(): void;
}

export const READER_CONTENTS_LAYOUT_REVISION = "contents-7";

/** A bounded loading hint, not proof that every layout rule wins on the device. */
export function readReaderContentsLayout(element?: HTMLElement) {
  let actual: "contents-7" | "missing" | "unknown" = "unknown";
  const scoped = !!element?.isConnected && element.matches(".obe-reader-v2 .obe-reader-contents");
  if (scoped) {
    try {
      const value = element.ownerDocument.defaultView?.getComputedStyle(element)
        .getPropertyValue("--obe-contents-layout-revision").trim();
      actual = value === READER_CONTENTS_LAYOUT_REVISION ? READER_CONTENTS_LAYOUT_REVISION
        : value === "" ? "missing" : "unknown";
    } catch { /* A detached/closing document has no reliable loaded-style evidence. */ }
  }
  return { expected: READER_CONTENTS_LAYOUT_REVISION, actual, scoped, matches: scoped && actual === READER_CONTENTS_LAYOUT_REVISION };
}

let nextContentsId = 0;

/** Owns presentation only; the host still owns data, overlay dismissal and dirty-exit refusal. */
export function createReaderContentsUi(options: ReaderContentsUiOptions): ReaderContentsUi {
  const { root, panels, state, uiText, icon } = options;
  const doc = root.ownerDocument;
  const tabs: readonly ReaderContentsTab[] = ["chapters", "bookmarks", "highlights"];
  const labels = { chapters: "Chapters", bookmarks: "Bookmarks", highlights: "Notes and exports" };
  const id = `obe-reader-contents-${++nextContentsId}`;
  const prior = tabs.map((tab) => {
    const panel = panels[tab];
    return { panel, placement: capturePlacement(panel, root), hidden: panel.hidden, inert: panel.inert,
      role: panel.getAttribute("role"), labelledBy: panel.getAttribute("aria-labelledby"), id: panel.getAttribute("id"),
      hadClass: panel.classList.contains("obe-reader-contents-body") };
  });
  const element = createEl(doc, "div");
  element.className = "obe-panel obe-reader-contents";
  element.hidden = true;
  element.setAttribute("role", "dialog");
  element.setAttribute("aria-modal", "true");
  element.setAttribute("tabindex", "-1");
  const header = createEl(doc, "div");
  header.className = "obe-reader-contents-header";
  const title = createEl(doc, "h2");
  title.className = "obe-reader-contents-title obe-reader-sheet-title";
  title.id = `${id}-title`;
  element.setAttribute("aria-labelledby", title.id);
  const selectButton = createEl(doc, "button");
  selectButton.type = "button";
  selectButton.className = "obe-reader-contents-select obe-reader-hit-target obe-reader-sheet-action";
  const close = createEl(doc, "button");
  close.type = "button";
  close.className = "obe-reader-contents-close obe-reader-panel-close obe-reader-hit-target obe-reader-sheet-action obe-reader-sheet-primary";
  icon(close, "check");
  const position = createEl(doc, "p");
  position.className = "obe-reader-contents-position";
  header.append(selectButton, title, close, position);
  const tablist = createEl(doc, "div");
  tablist.className = "obe-reader-contents-tabs";
  tablist.setAttribute("role", "tablist");
  const bodies = createEl(doc, "div");
  bodies.className = "obe-reader-contents-panels";
  const footer = createEl(doc, "div");
  footer.className = "obe-reader-contents-footer";
  const share = createEl(doc, "button");
  share.type = "button";
  share.className = "obe-reader-contents-share obe-reader-hit-target obe-reader-sheet-action";
  share.disabled = true;
  icon(share, "share");
  const selectedCount = createEl(doc, "span");
  selectedCount.className = "obe-reader-contents-selection-count";
  selectedCount.setAttribute("role", "status");
  selectedCount.setAttribute("aria-live", "polite");
  const remove = createEl(doc, "button");
  remove.type = "button";
  remove.className = "obe-reader-contents-delete obe-reader-hit-target obe-reader-sheet-action";
  icon(remove, "trash");
  footer.append(share, selectedCount, remove);
  element.append(header, tablist, bodies, footer);
  root.append(element);
  let disposed = false;
  const buttons = new Map<ReaderContentsTab, HTMLButtonElement>();
  const current = () => !disposed && options.isCurrent();
  const sheet = createReaderSheetUi({ root, element, header, body: bodies, isCurrent: current,
    requestDismiss: () => { if (current()) options.requestClose(); } });
  footer.classList.add("obe-reader-sheet-footer");
  const captureScroll = () => {
    if (!disposed && !element.hidden) state.scrollTop[state.tab] = panels[state.tab].scrollTop;
  };
  const restoreScroll = () => {
    if (!disposed && !element.hidden) panels[state.tab].scrollTop = state.scrollTop[state.tab];
  };
  const refresh = () => {
    if (disposed) return;
    const metadata = options.getHeader?.();
    title.textContent = metadata?.title || uiText("Contents");
    title.setAttribute("title", title.textContent);
    position.textContent = metadata?.position || "";
    position.hidden = !position.textContent;
    tablist.setAttribute("aria-label", uiText("Contents"));
    close.setAttribute("aria-label", uiText("Close panel"));
    const selection = options.getSelection?.();
    const available = state.tab !== "chapters" && selection?.available === true;
    const selecting = available && selection?.active === true;
    selectButton.hidden = !available;
    selectButton.disabled = !available || (!selecting && selection?.busy === true);
    selectButton.setAttribute("aria-label", uiText(selecting ? "Cancel selection" : "Select records"));
    selectButton.setAttribute("aria-pressed", String(selecting));
    selectButton.replaceChildren();
    icon(selectButton, selecting ? "close" : "list-checks");
    element.classList.toggle("obe-contents-selecting", selecting);
    footer.hidden = !selecting;
    share.setAttribute("aria-label", uiText("Share (planned)"));
    share.setAttribute("title", uiText("Share (planned)"));
    remove.setAttribute("aria-label", uiText("Delete selected records"));
    remove.disabled = !selecting || !selection?.count || !selection.canDelete || selection.busy;
    selectedCount.textContent = uiText(selection?.busy ? "Deleting selected records…"
      : selection?.count ? "Selected: {0}"
        : state.tab === "bookmarks" ? "Select bookmarks" : "Select highlights", selection?.count || 0);
    for (const tab of tabs) buttons.get(tab)!.textContent = uiText(labels[tab]);
  };
  const select = (tab: ReaderContentsTab, focus: boolean) => {
    if (!current()) return;
    if (state.tab !== tab) options.onCancelSelection?.("tab-change");
    state.tab = tab;
    if (tab !== "chapters") state.lastCollectionTab = tab;
    for (const item of tabs) {
      const selected = item === tab;
      const button = buttons.get(item)!;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      panels[item].hidden = !selected;
      panels[item].inert = !selected;
    }
    options.onTabChange(tab);
    restoreScroll();
    refresh();
    if (focus && current()) buttons.get(tab)!.focus({ preventScroll: true });
  };
  for (const tab of tabs) {
    const button = createEl(doc, "button");
    button.type = "button";
    button.id = `${id}-tab-${tab}`;
    button.className = "obe-reader-contents-tab obe-reader-hit-target";
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", panels[tab].id || `${id}-body-${tab}`);
    button.addEventListener("click", () => {
      if (!current() || state.tab === tab) return;
      captureScroll(); select(tab, true);
    });
    button.addEventListener("keydown", (event) => {
      if (!current()) return;
      const index = tabs.indexOf(tab);
      const next = event.key === "ArrowRight" ? tabs[(index + 1) % tabs.length]
        : event.key === "ArrowLeft" ? tabs[(index + tabs.length - 1) % tabs.length]
          : event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[tabs.length - 1] : null;
      if (!next) return;
      event.preventDefault(); event.stopPropagation();
      captureScroll(); select(next, true);
    });
    buttons.set(tab, button); tablist.append(button);
    const panel = panels[tab];
    if (!panel.id) panel.id = `${id}-body-${tab}`;
    panel.classList.add("obe-reader-contents-body");
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", button.id);
    panel.hidden = true; panel.inert = true;
    bodies.append(panel);
  }
  close.addEventListener("click", (event) => {
    event.preventDefault(); event.stopPropagation();
    if (current()) options.requestClose();
  });
  selectButton.addEventListener("click", (event) => {
    event.preventDefault(); event.stopPropagation();
    if (!current()) return;
    const selection = options.getSelection?.();
    if (state.tab === "chapters" || !selection?.available) return;
    if (selection.active) options.onCancelSelection?.();
    else if (!selection.busy) options.onStartSelection?.();
    refresh();
  });
  remove.addEventListener("click", (event) => {
    event.preventDefault(); event.stopPropagation();
    if (!current()) return;
    const selection = options.getSelection?.();
    if (state.tab === "chapters" || !selection?.available || !selection.active || !selection.count
      || !selection.canDelete || selection.busy) return;
    options.onDeleteSelection?.();
    refresh();
  });
  refresh();
  return {
    element,
    show: (tab) => {
      if (!current()) return;
      sheet.cancelDrag(); captureScroll(); element.hidden = false; element.classList.add("obe-panel-open");
      select(tab, false);
    },
    hide: () => {
      if (disposed) return;
      sheet.cancelDrag(); captureScroll(); options.onCancelSelection?.(); element.hidden = true; element.classList.remove("obe-panel-open");
    },
    captureScroll,
    restoreScroll,
    refresh,
    dispose: () => {
      if (disposed) return;
      captureScroll(); options.onCancelSelection?.(); sheet.dispose(); disposed = true;
      // Restore later siblings first so the original insertion anchors are present.
      for (const item of [...prior].reverse()) {
        if (item.placement) restorePlacement(item.placement, root);
        item.panel.hidden = item.hidden; item.panel.inert = item.inert;
        item.panel.classList.toggle("obe-reader-contents-body", item.hadClass);
        const attributes: readonly [string, string | null][] = [["role", item.role], ["aria-labelledby", item.labelledBy], ["id", item.id]];
        for (const [name, value] of attributes) {
          if (value === null) item.panel.removeAttribute(name);
          else item.panel.setAttribute(name, value);
        }
      }
      element.remove();
    },
  };
}
