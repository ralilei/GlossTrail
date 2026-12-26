export const READER_LOADING_SLOW_MESSAGE = "Opening has taken more than 30 seconds. You can keep waiting or close.";
export const READER_LOADING_TEXT_KEYS = ["Opening book…", READER_LOADING_SLOW_MESSAGE, "Continue waiting", "Retry", "Close"] as const;
export const READER_LOADING_SLOW_MS = 30_000;

export interface ReaderLoadingUiOptions {
  root: HTMLElement;
  title?: string;
  uiText: (key: string) => string;
  icon: (element: HTMLElement, name: string) => void;
  isCurrent: () => boolean;
  onClose: () => void;
  onRetry?: () => void;
  onSlow?: () => void;
}
export interface ReaderLoadingFailureAction { label: string; onClick: () => void }
export interface ReaderLoadingUi {
  readonly element: HTMLElement;
  readonly active: boolean;
  addRoot(root: HTMLElement): void;
  attach(root: HTMLElement): void;
  setTitle(title: string): void;
  setCover(dataUrl: string | null): void;
  setMessage(message: string): void;
  fail(message: string, retryable?: boolean, action?: ReaderLoadingFailureAction): void;
  setRetryable(retryable: boolean): void;
  dispose(): void;
}

const ACTIVE_ROOT_CLASS = "obe-reader-loading-active";
const POSITIONED_ROOT_CLASS = "obe-reader-loading-positioned";
const MAX_COVER_DATA_URL_LENGTH = Math.ceil(8 * 1024 * 1024 / 3) * 4 + 64;
const inputEvents = ["pointerdown", "touchstart", "click", "keydown"] as const;
const rootOwners = new WeakMap<HTMLElement, ReaderLoadingUi>();

interface LoadingSurface {
  element: HTMLDivElement;
  title: HTMLHeadingElement;
  image: HTMLImageElement;
  placeholder: HTMLDivElement;
  spinner: HTMLSpanElement;
  status: HTMLParagraphElement;
  actions: HTMLDivElement;
  wait: HTMLButtonElement;
  retry: HTMLButtonElement;
  alternative: HTMLButtonElement;
  close: HTMLButtonElement;
  mount?: { root: HTMLElement; doc: Document; hadActive: boolean; addedPositioned: boolean };
  clearImage?: () => void;
  clearButtons: () => void;
}

function validCoverDataUrl(value: string): boolean {
  return value.length <= MAX_COVER_DATA_URL_LENGTH && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/** A presentation lease only; the caller owns the open attempt and safe retry. */
export function createReaderLoadingUi(options: ReaderLoadingUiOptions): ReaderLoadingUi {
  const surfaces = new Set<LoadingSurface>(), documents = new Set<Document>();
  const state = {
    title: (options.title || "").trim(), message: options.uiText("Opening book…"), cover: null as string | null, coverGeneration: 0,
    failure: null as { message: string; action?: ReaderLoadingFailureAction } | null, retryable: false, slow: false, acknowledged: false,
  };
  const deadline = Date.now() + READER_LOADING_SLOW_MS;
  let disposed = false, timer: { win: Window; id: number } | null = null;
  const current = () => !disposed && options.isCurrent();
  function clearTimer() {
    if (timer) timer.win.clearTimeout(timer.id);
    timer = null;
  }
  function coverLabel() { return state.title || options.uiText("Opening book…"); }
  function render(surface: LoadingSurface) {
    const failure = state.failure;
    surface.element.dataset.state = failure ? "error" : state.slow ? "slow" : "loading";
    surface.element.setAttribute("role", failure ? "alert" : "status");
    surface.title.textContent = state.title; surface.title.hidden = !state.title;
    surface.image.alt = coverLabel();
    surface.spinner.hidden = !!failure;
    surface.status.textContent = failure ? failure.message
      : state.slow && !state.acknowledged ? options.uiText(READER_LOADING_SLOW_MESSAGE) : state.message;
    surface.wait.hidden = !!failure || !state.slow || state.acknowledged;
    surface.retry.hidden = !failure || !options.onRetry || !!failure.action;
    surface.retry.disabled = !state.retryable || !options.onRetry || !!failure?.action;
    surface.alternative.hidden = !failure?.action;
    surface.alternative.textContent = failure?.action?.label || "";
    surface.actions.hidden = surface.wait.hidden && surface.retry.hidden && surface.alternative.hidden;
  }
  const renderAll = () => { for (const surface of surfaces) render(surface); };

  function setSurfaceCover(surface: LoadingSurface) {
    const generation = state.coverGeneration;
    surface.clearImage?.(); surface.clearImage = undefined;
    surface.image.removeAttribute("src");
    const image = (surface.element.ownerDocument.win as typeof window).createEl("img");
    image.hidden = true; image.alt = coverLabel();
    surface.image.replaceWith(image); surface.image = image; surface.placeholder.hidden = false;
    if (!state.cover) return;
    const ownsImage = () => current() && surfaces.has(surface) && generation === state.coverGeneration && surface.image === image;
    const load = () => {
      if (ownsImage()) { image.hidden = false; surface.placeholder.hidden = true; }
    };
    const error = () => {
      if (!ownsImage()) return;
      surface.clearImage?.(); surface.clearImage = undefined;
      image.hidden = true; surface.placeholder.hidden = false; image.removeAttribute("src");
    };
    image.addEventListener("load", load); image.addEventListener("error", error);
    surface.clearImage = () => { image.removeEventListener("load", load); image.removeEventListener("error", error); };
    image.src = state.cover;
  }

  function buildSurface(doc: Document): LoadingSurface {
    const win = doc.win as typeof window;
    const div = (suffix: string) => { const node = win.createDiv(); node.className = `obe-reader-loading${suffix}`; return node; };
    const button = (suffix: string) => { const node = win.createEl("button"); node.type = "button"; node.className = `obe-reader-loading-${suffix}`; return node; };
    const element = div("");
    element.setAttribute("aria-live", "polite"); element.setAttribute("aria-atomic", "true");
    const card = div("-card"), cover = div("-cover"), image = win.createEl("img"), placeholder = div("-placeholder");
    image.hidden = true;
    const book = div("-book"); book.setAttribute("aria-hidden", "true"); options.icon(book, "book-open");
    const title = win.createEl("h2"); title.className = "obe-reader-loading-title";
    placeholder.append(book, title); cover.append(image, placeholder);
    const progress = div("-progress"), spinner = win.createSpan();
    spinner.className = "obe-reader-loading-spinner"; spinner.setAttribute("aria-hidden", "true");
    const status = win.createEl("p"); status.className = "obe-reader-loading-status"; progress.append(spinner, status);
    const actions = div("-actions"), wait = button("wait"); wait.textContent = options.uiText("Continue waiting");
    const retry = button("retry"); retry.textContent = options.uiText("Retry");
    const alternative = button("alternative"); actions.append(wait, retry, alternative);
    const close = button("close"); close.setAttribute("aria-label", options.uiText("Close")); options.icon(close, "x");
    card.append(cover, progress, actions); element.append(card, close);

    const onClose = () => { if (current()) options.onClose(); };
    const onRetry = () => {
      if (!current() || !state.failure || state.failure.action || !state.retryable || !options.onRetry) return;
      state.retryable = false; renderAll(); options.onRetry();
    };
    const onWait = () => {
      if (!current() || state.failure) return;
      state.acknowledged = true; renderAll(); close.focus({ preventScroll: true });
    };
    const onAlternative = () => { if (current()) state.failure?.action?.onClick(); };
    const handlers = [[close, onClose], [retry, onRetry], [wait, onWait], [alternative, onAlternative]] as const;
    for (const [node, listener] of handlers) node.addEventListener("click", listener);
    const surface: LoadingSurface = {
      element, title, image, placeholder, spinner, status, actions, wait, retry, alternative, close,
      clearButtons: () => { for (const [node, listener] of handlers) node.removeEventListener("click", listener); },
    };
    surfaces.add(surface); render(surface);
    if (state.cover) setSurfaceCover(surface);
    return surface;
  }

  function stopEvent(event: Event) { if (event.cancelable) event.preventDefault(); event.stopImmediatePropagation(); }
  function handleInput(event: Event) {
    if (!current()) { if (!disposed) ui.dispose(); return; }
    const target = event.target as Node | null;
    if (!target || typeof target.nodeType !== "number") return;
    let insideRoot: LoadingSurface | undefined, insideSurface: LoadingSurface | undefined;
    for (const surface of surfaces) {
      if (surface.element.contains(target)) insideSurface = surface;
      const root = surface.mount?.root;
      if (root?.contains(target) && (!insideRoot || insideRoot.mount?.root.contains(root))) insideRoot = surface;
    }
    if (!insideRoot) return;
    if (event.type === "keydown") {
      const keyboard = event as KeyboardEvent;
      if (keyboard.key === "Escape") { stopEvent(event); options.onClose(); return; }
      if (keyboard.key === "Tab") {
        const surface = insideSurface || insideRoot;
        const buttons = [surface.wait, surface.retry, surface.alternative, surface.close].filter(node => !node.hidden && !node.disabled);
        const index = buttons.indexOf(surface.element.ownerDocument.activeElement as HTMLButtonElement);
        const next = keyboard.shiftKey ? (index <= 0 ? buttons.length - 1 : index - 1) : (index + 1) % buttons.length;
        stopEvent(event); buttons[next]?.focus({ preventScroll: true }); return;
      }
    }
    // Block the reader underneath the loader without hiding layout from locators.
    const element = target.nodeType === 1 ? target as Element : target.parentElement;
    if (!insideSurface || !element?.closest("button")) stopEvent(event);
  }

  function unmount(surface: LoadingSurface) {
    const mount = surface.mount;
    surface.mount = undefined;
    if (!mount) return;
    const { root, doc, hadActive, addedPositioned } = mount;
    if (rootOwners.get(root) === ui) {
      rootOwners.delete(root);
      if (!hadActive) root.classList.remove(ACTIVE_ROOT_CLASS);
      if (addedPositioned) root.classList.remove(POSITIONED_ROOT_CLASS);
    }
    if (!Array.from(surfaces).some(view => view.mount?.doc === doc)) {
      for (const type of inputEvents) doc.removeEventListener(type, handleInput, true);
      documents.delete(doc);
    }
  }
  function mount(surface: LoadingSurface, root: HTMLElement) {
    const previous = rootOwners.get(root);
    if (previous && previous !== ui) previous.dispose();
    unmount(surface);
    const doc = root.ownerDocument, hadActive = root.classList.contains(ACTIVE_ROOT_CLASS);
    const position = doc.defaultView?.getComputedStyle(root).position;
    const addedPositioned = (!position || position === "static") && !root.classList.contains(POSITIONED_ROOT_CLASS);
    surface.mount = { root, doc, hadActive, addedPositioned };
    if (addedPositioned) root.classList.add(POSITIONED_ROOT_CLASS);
    rootOwners.set(root, ui); root.classList.add(ACTIVE_ROOT_CLASS); root.append(surface.element);
    if (!documents.has(doc)) {
      documents.add(doc);
      for (const type of inputEvents) doc.addEventListener(type, handleInput, { capture: true, passive: false });
    }
  }
  function drop(surface: LoadingSurface) {
    unmount(surface); surfaces.delete(surface);
    surface.clearImage?.(); surface.clearImage = undefined;
    surface.image.removeAttribute("src"); surface.clearButtons(); surface.element.remove();
  }
  function armTimer(root: HTMLElement) {
    clearTimer();
    if (disposed || state.slow || state.failure) return;
    const win = root.ownerDocument.defaultView || Array.from(documents).find(doc => doc.defaultView)?.defaultView;
    if (!win) return;
    const id = win.setTimeout(() => {
      timer = null;
      if (!current()) { ui.dispose(); return; }
      if (state.failure || state.slow) return;
      state.slow = true; renderAll(); options.onSlow?.();
    }, Math.max(0, deadline - Date.now()));
    timer = { win, id };
  }
  function alreadyMounted(surface: LoadingSurface | undefined, root: HTMLElement) {
    return surface?.mount?.doc === root.ownerDocument && surface.element.parentElement === root;
  }

  const primary = buildSurface(options.root.ownerDocument);
  const ui: ReaderLoadingUi = {
    element: primary.element,
    get active() { return !disposed; },
    addRoot(root) {
      if (!current()) { if (!disposed) ui.dispose(); return; }
      const existing = Array.from(surfaces).find(surface => surface.mount?.root === root);
      if (alreadyMounted(existing, root)) return;
      mount(existing || buildSurface(root.ownerDocument), root); armTimer(root);
    },
    attach(root) {
      if (!current()) { if (!disposed) ui.dispose(); return; }
      if (surfaces.size === 1 && primary.mount?.root === root && alreadyMounted(primary, root)) return;
      for (const surface of Array.from(surfaces)) if (surface !== primary) drop(surface);
      mount(primary, root); armTimer(root);
    },
    setTitle(title) {
      if (!current()) return;
      state.title = typeof title === "string" ? title.trim() : ""; renderAll();
    },
    setCover(dataUrl) {
      if (!current()) return;
      ++state.coverGeneration;
      state.cover = dataUrl && validCoverDataUrl(dataUrl) ? dataUrl : null;
      for (const surface of surfaces) setSurfaceCover(surface);
    },
    setMessage(message) { if (current() && !state.failure) { state.message = message; renderAll(); } },
    fail(message, retryable = false, action) {
      if (!current()) return;
      state.failure = { message, action }; state.retryable = retryable; clearTimer(); renderAll();
    },
    setRetryable(retryable) { if (current() && state.failure) { state.retryable = retryable; renderAll(); } },
    dispose() {
      if (disposed) return;
      disposed = true; clearTimer(); ++state.coverGeneration;
      for (const surface of Array.from(surfaces)) drop(surface);
    },
  };
  ui.attach(options.root);
  return ui;
}
