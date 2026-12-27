import { createEl } from "../document-elements";
import { ItemView, Modal, Platform, setIcon, type App } from "obsidian";
import { Paginator, autoFocus, clearPaintedSelection, isMobileHost, resolveReaderTheme, veil as layoutVeil } from "../reader-layout";
import { createReaderActionsPort } from "../reader-actions";
import { getUiLocale } from "../i18n";
import { cleanroomText, type CleanroomLocale, type SpecID } from "../i18n/cleanroom-rewritten-124";
import type { ReaderHostState, DesktopReaderHost as DesktopReaderHostContract, MobileReaderHost as MobileReaderHostContract } from "../cleanroom-contracts/reader-host";
import type { ReaderLayoutEngine, ReaderLayoutSettings, ReaderThemePalette, VeilController } from "../cleanroom-contracts/reader-layout";
import type { FindPanelPort, FootnoteReturnPort, SearchHit, SelectionPopupBarPort, TocPanelPort } from "../cleanroom-contracts/reader-actions";
import { applyReaderBookStyle, readReaderPreferences, READER_FONT_FAMILIES } from "../reader-settings";
import { getPluginDisplayName } from "../plugin-display-name";
import { NoteEditorHost, HighlightCommentModal, type NoteEditorFactoryOptions } from "./note-editor";

export type ReaderPanelName = "toc" | "highlights" | "find" | "bookmarks" | "settings";

export interface ReaderHostLayoutServices {
  createEngine?: () => ReaderLayoutEngine;
  resolveReaderTheme?: (settings: ReaderLayoutSettings | null | undefined) => ReaderThemePalette;
  isMobileHost?: (app?: unknown) => boolean;
  autoFocus?: (element: HTMLElement | null | undefined, delayMs?: number) => void;
  clearPaintedSelection?: (view: { areaEl?: HTMLElement | null; pager?: { scrollMode?: boolean }; _selectionVisualOwner?: string }) => void;
  veil?: VeilController;
}

export interface ReaderHostActionsServices {
  readonly toc?: TocPanelPort;
  readonly find?: FindPanelPort;
  readonly footnotes?: FootnoteReturnPort;
  readonly selectionPopup?: SelectionPopupBarPort & { refreshLocale?: (host: unknown) => void };
  readonly clearOverlays?: (host: unknown) => void;
}

export interface ReaderHostBook {
  readonly id?: string;
  readonly title?: string;
  readonly html?: string;
  readonly savedSpread?: number;
  readonly settings?: ReaderLayoutSettings;
  readonly session?: unknown;
  readonly blocks?: readonly unknown[];
  readonly toc?: readonly unknown[];
  readonly headings?: readonly unknown[];
  readonly navigation?: { readonly entries?: readonly unknown[] };
}

export interface ReaderHostPosition {
  readonly bookId: string;
  readonly spread: number;
  readonly blockIndex: number;
  readonly scrollTop: number;
}

/** Integration boundary for V3 orchestration; implementations stay in the plugin/runtime owner. */
export interface ReaderHostRuntime {
  openBook?: (host: ReaderHostSurface, bookId: string, state: ReaderHostState, isCurrent: () => boolean) => Promise<ReaderHostBook | null | void> | ReaderHostBook | null | void;
  closeBook?: (host: ReaderHostSurface, bookId: string, session: unknown) => Promise<void> | void;
  savePosition?: (host: ReaderHostSurface, position: ReaderHostPosition) => Promise<void> | void;
  isOwner?: (host: ReaderHostSurface) => boolean;
  isKeyboardTransition?: (host: ReaderHostSurface) => boolean;
  goToHighlight?: (host: ReaderHostSurface, highlightId: string) => void;
  renderPanel?: (host: ReaderHostSurface, name: ReaderPanelName, panel: HTMLElement, state: Readonly<Record<string, unknown>>) => void;
  refreshReturnPill?: (host: ReaderHostSurface) => void;
  failV3ReaderOpening?: (host: ReaderHostSurface, error: unknown) => void;
}

export interface ReaderHostServices {
  readonly layout?: ReaderHostLayoutServices;
  readonly actions?: ReaderHostActionsServices;
  readonly runtime?: ReaderHostRuntime;
  readonly localize?: (key: string, fallback: string) => string;
  readonly subscribeLocale?: (listener: () => void) => (() => void);
}

export interface ReaderHostSurface {
  readonly contentEl: HTMLElement;
  readonly containerEl: HTMLElement;
  areaEl?: HTMLElement;
  pager?: ReaderLayoutEngine;
  currentBook?: ReaderHostBook | null;
  readonly bookId?: string | null;
  refreshLocale?(): void;
}

interface HostPlugin {
  settings?: ReaderLayoutSettings & Record<string, unknown>;
  manifest?: { name?: unknown };
  i18n?: {
    uiText?: (key: string, ...args: unknown[]) => string;
    getUiLocale?: () => string;
    onUiLocaleChange?: (listener: () => void) => () => void;
  };
  uiText?: (key: string, ...args: unknown[]) => string;
}

const PANEL_NAMES: readonly ReaderPanelName[] = ["toc", "highlights", "find", "bookmarks", "settings"];
const CLEANROOM_UI_IDS: Readonly<Partial<Record<string, SpecID>>> = Object.freeze({
  "reader.close": "I18N-028",
  "reader.find": "I18N-098",
  "reader.noToc": "I18N-079",
  "reader.noMatches": "I18N-085",
  "reader.pageJump": "I18N-061",
  "reader.backToReader": "I18N-023",
  "note.title": "I18N-029",
  "note.shortcutHint": "I18N-096",
  "note.saved": "I18N-031",
  "note.notSaved": "I18N-039",
});
const FALLBACK_THEME: ReaderThemePalette = Object.freeze({
  bg: "var(--background-primary)", text: "var(--text-normal)", ui: "var(--background-secondary)",
  border: "var(--background-modifier-border)", accent: "var(--interactive-accent)", muted: "var(--text-muted)",
});
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function unknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}
function cleanroomLocale(plugin?: unknown): CleanroomLocale {
  const owner = record(plugin) ? plugin : {};
  const i18n = record(owner.i18n) ? owner.i18n : {};
  const settings = record(owner.settings) ? owner.settings : {};
  let locale: unknown = settings.language;
  try { locale = typeof i18n.getUiLocale === "function" ? (i18n.getUiLocale as () => unknown)() : locale; } catch { /* use persisted or global locale */ }
  if (locale !== "en" && locale !== "ru" && locale !== "zh-CN") locale = getUiLocale();
  return locale === "ru" || locale === "zh-CN" ? locale : "en";
}
function localizedCleanroom(plugin: unknown, key: string, fallback: string): string {
  const specId = CLEANROOM_UI_IDS[key];
  return specId ? cleanroomText(cleanroomLocale(plugin), specId) : fallback;
}
function settingRecord(plugin: unknown): ReaderLayoutSettings & Record<string, unknown> {
  const settings = (plugin as HostPlugin | null)?.settings;
  return settings && record(settings) ? settings : {};
}
function safeIcon(element: HTMLElement, name: string): void {
  try { setIcon(element, name); } catch { /* UI icons are decorative; their failure must not interrupt reading. */ }
}
function setButtonLabel(button: HTMLButtonElement, label: string): void {
  button.setAttribute("aria-label", label);
  button.title = label;
}
function px(value: number): string {
  return `${Math.max(0, Number.isFinite(value) ? value : 0)}px`;
}

abstract class BaseReaderHost implements ReaderHostSurface {
  readonly contentEl: HTMLElement;
  readonly containerEl: HTMLElement;
  areaEl?: HTMLElement;
  pager?: ReaderLayoutEngine;
  currentBook: ReaderHostBook | null = null;
  readonly mode = "v3";

  protected readonly plugin: HostPlugin;
  protected readonly services: ReaderHostServices;
  protected readonly toolbarButtons = new Map<string, HTMLButtonElement>();
  protected readonly panels = new Map<ReaderPanelName, HTMLElement>();
  protected panelEl: HTMLElement | null = null;
  protected panelBody: HTMLElement | null = null;
  protected panelTitle: HTMLElement | null = null;
  protected progressFill: HTMLElement | null = null;
  protected pageLabel: HTMLElement | null = null;
  protected rootEl: HTMLElement | null = null;
  protected panelFocus: HTMLElement | null = null;
  protected localeUnsubscribe: (() => void) | null = null;
  protected resizeObserver: ResizeObserver | null = null;
  protected resizeTimer: ReturnType<typeof setTimeout> | null = null;
  protected scrollSaveTimer: ReturnType<typeof setTimeout> | null = null;
  protected programmaticTimer: ReturnType<typeof setTimeout> | null = null;
  protected eventDisposers: Array<() => void> = [];
  protected _bookId: string | null = null;
  protected _closing = false;
  protected _closed = false;
  protected _layoutInProgress = false;
  protected _programmaticScroll = false;
  protected _ignoreKeyboard = false;
  protected _sessionGeneration = 0;
  protected _intentToken = 0;
  protected _relayoutRequest = 0;
  protected _lastSize: { width: number; height: number } | null = null;
  protected _laidOutGeneration: number | null = null;
  protected _laidOutHtml: string | null = null;
  protected _open = false;
  protected constructor(contentEl: HTMLElement, containerEl: HTMLElement, plugin: unknown, services: ReaderHostServices) {
    this.contentEl = contentEl;
    this.containerEl = containerEl;
    this.plugin = record(plugin) ? plugin : {};
    this.services = services;
  }

  get bookId(): string | null { return this._bookId; }
  get v3Session(): unknown { return this.currentBook?.session; }

  buildDOM(): void {
    this.disposeDomEvents();
    this.services.layout?.veil?.hide(this);
    this.disposePager();
    this.contentEl.replaceChildren();
    this.contentEl.classList.add("obe-reader-host");
    const root = createEl(this.doc, "div");
    root.className = "obe-view";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", this.text("reader.region", "Book reader"));
    const top = createEl(this.doc, "div");
    top.className = "obe-top";
    const title = createEl(this.doc, "div");
    title.className = "obe-reader-title";
    title.textContent = this.getDisplayText();
    title.setAttribute("aria-live", "polite");
    top.append(title);
    this.toolbarButtons.clear();
    const toolbar = createEl(this.doc, "div");
    toolbar.className = "obe-reader-toolbar";
    const addButton = (key: string, icon: string, labelKey: string, fallback: string, action: () => void): HTMLButtonElement => {
      const button = createEl(this.doc, "button");
      button.type = "button";
      button.className = "obe-reader-control";
      button.dataset.action = key;
      setButtonLabel(button, this.text(labelKey, fallback));
      safeIcon(button, icon);
      this.listen(button, "click", action);
      toolbar.append(button);
      this.toolbarButtons.set(key, button);
      return button;
    };
    addButton("prev", "chevron-left", "reader.previous", "Previous page", () => this.nav(-1));
    addButton("next", "chevron-right", "reader.next", "Next page", () => this.nav(1));
    addButton("toc", "list", "reader.toc", "Contents", () => this.togglePanel("toc"));
    addButton("highlights", "highlighter", "reader.highlights", "Highlights", () => this.togglePanel("highlights"));
    addButton("find", "search", "reader.find", "Find in book", () => this.togglePanel("find"));
    addButton("bookmarks", "bookmark", "reader.bookmarks", "Bookmarks", () => this.togglePanel("bookmarks"));
    addButton("settings", "settings", "reader.settings", "Reader settings", () => this.togglePanel("settings"));
    if (this.isMobile) addButton("close", "x", "reader.close", "Close reader", () => this.closeHost());
    top.append(toolbar);

    const area = createEl(this.doc, "main");
    area.className = "obe-area";
    area.setAttribute("aria-label", this.text("reader.content", "Reading area"));
    this.areaEl = area;
    const footer = createEl(this.doc, "div");
    footer.className = "obe-bot";
    const progress = createEl(this.doc, "div");
    progress.className = "obe-pbar";
    progress.setAttribute("role", "progressbar");
    progress.setAttribute("aria-valuemin", "1");
    progress.setAttribute("aria-valuemax", "1");
    const fill = createEl(this.doc, "div");
    fill.className = "obe-pbar-fill";
    progress.append(fill);
    this.progressFill = fill;
    const page = createEl(this.doc, "span");
    page.className = "obe-page-indicator";
    page.textContent = "– / –";
    this.pageLabel = page;
    footer.append(progress, page);

    const panel = createEl(this.doc, "aside");
    panel.className = "obe-panel";
    panel.tabIndex = -1;
    panel.hidden = true;
    panel.setAttribute("aria-label", this.text("reader.panel", "Reader panel"));
    const panelHeader = createEl(this.doc, "div");
    panelHeader.className = "obe-panel-header";
    const panelTitle = createEl(this.doc, "h2");
    panelTitle.className = "obe-panel-title";
    const panelClose = createEl(this.doc, "button");
    panelClose.type = "button";
    panelClose.className = "obe-reader-control obe-panel-close";
    setButtonLabel(panelClose, this.text("reader.closePanel", "Close panel"));
    safeIcon(panelClose, "x");
    this.listen(panelClose, "click", () => this.closePanel(true));
    panelHeader.append(panelTitle, panelClose);
    const panelBody = createEl(this.doc, "div");
    panelBody.className = "obe-panel-content";
    panel.append(panelHeader, panelBody);
    this.panelEl = panel;
    this.panelBody = panelBody;
    this.panelTitle = panelTitle;
    this.panels.clear();
    for (const name of PANEL_NAMES) this.panels.set(name, panel);

    root.append(top, area, footer, panel);
    this.contentEl.append(root);
    this.rootEl = root;
    if (this.services.layout?.createEngine) this.installPager(this.services.layout.createEngine());
    this.applyVars();
    this.updateUI();
  }

  applyVars(): void {
    const settings = settingRecord(this.plugin);
    let palette: ReaderThemePalette;
    try {
      palette = this.services.layout?.resolveReaderTheme?.(settings) ?? this.defaultTheme(settings);
    } catch {
      palette = this.defaultTheme(settings);
    }
    for (const [key, value] of Object.entries({
      "--obe-bg": palette.bg,
      "--obe-text": palette.text,
      "--obe-ui": palette.ui,
      "--obe-border": palette.border,
      "--obe-accent": palette.accent,
      "--obe-muted": palette.muted,
      "--obe-reader-host-bg": palette.bg,
    })) this.contentEl.style.setProperty(key, value);
    this.contentEl.style.backgroundColor = palette.bg;
    this.contentEl.style.color = palette.text;
    if (this.rootEl) this.rootEl.style.backgroundColor = palette.bg;
    if (this.areaEl) {
      this.areaEl.style.backgroundColor = palette.bg;
      this.areaEl.style.color = palette.text;
      try { applyReaderBookStyle(this.areaEl, readReaderPreferences(settings)); } catch { /* invalid persisted values use layout defaults */ }
      this.areaEl.style.setProperty("--obe-reader-inset", px(Number(settings.mobileTopInset ?? 0)));
      this.areaEl.style.setProperty("--obe-reader-reading-inset", px(Number(settings.mobileTopInset ?? 0)));
    }
    if (this.panelEl) {
      this.panelEl.style.backgroundColor = palette.ui;
      this.panelEl.style.color = palette.text;
      this.panelEl.style.borderColor = palette.border;
    }
  }

  async repaginate(): Promise<void> {
    const area = this.areaEl;
    const pager = this.pager;
    const book = this.currentBook;
    if (!area || !pager || !book || typeof book.html !== "string") return;
    const generation = this._sessionGeneration;
    const bookId = this._bookId;
    const intent = this._intentToken;
    const request = ++this._relayoutRequest;
    if (this._laidOutHtml !== book.html && pager.flow) this.clearFindMarks();
    const isCurrent = () => !this._closing && !this._closed && generation === this._sessionGeneration
      && bookId === this._bookId && intent === this._intentToken && request === this._relayoutRequest;
    this._layoutInProgress = true;
    this.services.layout?.veil?.show(this, this.text("reader.layoutProgress", "Preparing pages…"));
    try {
      const savedSpread = this._laidOutGeneration === generation ? pager.spread : book.savedSpread ?? pager.spread;
      const position = await pager.build(
        area,
        book.html,
        { ...settingRecord(this.plugin), ...(book.settings ?? {}) },
        savedSpread,
        isCurrent,
      );
      if (!position || !isCurrent()) return;
      this._laidOutGeneration = generation;
      this._laidOutHtml = book.html;
      this.updateUI(position[0], position[1]);
    } catch (error) {
      if (isCurrent()) this.showError(error);
    } finally {
      if (request === this._relayoutRequest) {
        this._layoutInProgress = false;
        this.services.layout?.veil?.hide(this);
      }
    }
  }

  nav(direction: -1 | 1): void {
    if (!this.pager || this._closed || this._closing || !this._bookId) return;
    this.services.actions?.footnotes?.hideReturn(this);
    this.invalidatePendingPositionSave();
    this._intentToken++;
    this._programmaticScroll = true;
    if (this.programmaticTimer !== null) window.clearTimeout(this.programmaticTimer);
    this.programmaticTimer = window.setTimeout(() => { this._programmaticScroll = false; this.programmaticTimer = null; }, 120);
    if (direction < 0) this.pager.prev(); else this.pager.next();
    this.updateUI();
    if (this.pager.scrollMode) this.scheduleScrollSave();
  }

  updateUI(current?: number, total?: number): void {
    const pager = this.pager;
    const spread = current ?? pager?.spread ?? 0;
    const count = total ?? pager?.total ?? 0;
    if (this.pageLabel) this.pageLabel.textContent = count > 0 ? `${spread + 1} / ${count}` : "– / –";
    if (this.progressFill) this.progressFill.style.width = `${count > 1 ? Math.max(0, Math.min(100, (spread / (count - 1)) * 100)) : 0}%`;
    const progress = this.contentEl.querySelector<HTMLElement>(".obe-pbar");
    if (progress) {
      progress.setAttribute("aria-valuemax", String(Math.max(1, count)));
      progress.setAttribute("aria-valuenow", String(count > 0 ? spread + 1 : 1));
    }
    const title = this.contentEl.querySelector<HTMLElement>(".obe-reader-title");
    if (title) title.textContent = this.getDisplayText();
    const previous = this.toolbarButtons.get("prev");
    const next = this.toolbarButtons.get("next");
    if (previous) previous.disabled = !pager || spread <= 0;
    if (next) next.disabled = !pager || count <= 0 || spread >= count - 1;
  }

  togglePanel(name: ReaderPanelName): void {
    if (!PANEL_NAMES.includes(name) || !this.panelEl || !this.panelBody) return;
    const isSameOpen = !this.panelEl.hidden && this.panelEl.dataset.panel === name;
    if (isSameOpen) {
      this.closePanel(true);
      return;
    }
    if (!this.panelEl.hidden && this.panelEl.dataset.panel === "find" && name !== "find") this.clearFindMarks();
    const focused = this.doc.activeElement;
    const OwnerHTMLElement = this.doc.defaultView?.HTMLElement;
    this.panelFocus = OwnerHTMLElement && focused instanceof OwnerHTMLElement ? focused : null;
    this.panelEl.dataset.panel = name;
    this.panelEl.hidden = false;
    this.panelBody.replaceChildren();
    this.panelTitle && (this.panelTitle.textContent = this.panelLabel(name));
    for (const [action, button] of this.toolbarButtons) button.setAttribute("aria-expanded", String(action === name));
    this.renderPanel(name);
    this.panelEl.focus({ preventScroll: true });
  }

  closePanel(restoreFocus = false): void {
    if (!this.panelEl || this.panelEl.hidden) return;
    const panel = this.panelEl;
    const focusWasOwned = panel.contains(this.doc.activeElement) || (this.panelFocus && this.rootEl?.contains(this.panelFocus));
    const name = panel.dataset.panel as ReaderPanelName | undefined;
    if (name === "find") this.clearFindMarks();
    panel.hidden = true;
    panel.removeAttribute("data-panel");
    this.panelBody?.replaceChildren();
    for (const button of this.toolbarButtons.values()) button.setAttribute("aria-expanded", "false");
    if (restoreFocus && focusWasOwned) (this.panelFocus?.isConnected ? this.panelFocus : this.toolbarButtons.get(name ?? ""))?.focus();
    this.panelFocus = null;
  }

  goToHighlight(highlightId: string): void {
    if (!highlightId || this._closed || this._closing) return;
    if (this.services.runtime?.goToHighlight) {
      this.services.runtime.goToHighlight(this, highlightId);
      return;
    }
    const highlights = this.currentBook && record(this.currentBook) ? this.currentBook.highlights : undefined;
    if (!unknownArray(highlights) || !this.pager) return;
    const item = highlights.find((entry) => record(entry) && (entry.id === highlightId || entry.highlightId === highlightId));
    if (record(item) && Number.isInteger(item.blockIndex)) this.pager.goTo(this.pager.spreadForBlock(Number(item.blockIndex)));
  }

  refreshLocale(): void {
    if (this._closed) return;
    const openPanelName = this.panelEl && !this.panelEl.hidden ? this.panelEl.dataset.panel as ReaderPanelName : null;
    const uiState = openPanelName ? this.captureUiState(this.panelBody) : null;
    if (this.rootEl) this.rootEl.setAttribute("aria-label", this.text("reader.region", "Book reader"));
    const labels: Record<string, [string, string]> = {
      prev: ["reader.previous", "Previous page"], next: ["reader.next", "Next page"],
      toc: ["reader.toc", "Contents"], highlights: ["reader.highlights", "Highlights"],
      find: ["reader.find", "Find in book"], bookmarks: ["reader.bookmarks", "Bookmarks"],
      settings: ["reader.settings", "Reader settings"], close: ["reader.close", "Close reader"],
    };
    for (const [name, button] of this.toolbarButtons) {
      const [key, fallback] = labels[name] ?? [name, name];
      setButtonLabel(button, this.text(key, fallback));
    }
    this.pageLabel?.setAttribute("aria-label", this.text("reader.page", "Current page"));
    this.panelEl?.setAttribute("aria-label", this.text("reader.panel", "Reader panel"));
    if (openPanelName) {
      if (this.panelTitle) this.panelTitle.textContent = this.panelLabel(openPanelName);
      this.renderPanel(openPanelName, uiState ?? undefined);
    }
    this.services.actions?.selectionPopup?.refreshLocale?.(this);
    this.services.runtime?.refreshReturnPill?.(this);
    this.updateUI();
  }

  protected async setBookState(state: ReaderHostState): Promise<void> {
    const nextId = typeof state.bookId === "string" && state.bookId.trim() ? state.bookId : null;
    const changed = nextId !== this._bookId;
    this._intentToken++;
    this.invalidatePendingPositionSave();
    if (changed) {
      const oldId = this._bookId;
      const oldBook = this.currentBook;
      const transitionGeneration = ++this._sessionGeneration;
      this._laidOutGeneration = null;
      this._laidOutHtml = null;
      this.clearFindMarks();
      this._bookId = nextId;
      this.currentBook = null;
      this.closePanel(false);
      if (oldId && this.services.runtime?.closeBook) {
        try { await this.services.runtime.closeBook(this, oldId, oldBook?.session); } catch { /* unload cleanup continues even if a session is already gone */ }
      }
      if (transitionGeneration !== this._sessionGeneration || this._closing || this._closed) return;
    }
    if (!nextId) {
      this.areaEl?.replaceChildren();
      this.updateUI();
      return;
    }
    const generation = this._sessionGeneration;
    const isCurrent = () => !this._closing && !this._closed && this._bookId === nextId && this._sessionGeneration === generation;
    const runtime = this.services.runtime;
    if (runtime?.openBook) {
      try {
        const book = await runtime.openBook(this, nextId, state, isCurrent);
        if (!isCurrent()) return;
        if (book) this.currentBook = book;
      } catch (error) {
        if (isCurrent()) this.showError(error);
        return;
      }
    }
    if (!isCurrent()) return;
    this.applyVars();
    if (this.currentBook?.html !== undefined) await this.repaginate();
    else this.updateUI();
  }

  protected installPager(pager: ReaderLayoutEngine): void {
    this.pager = pager;
    pager.onSpreadChange = (current, total, pageChanged) => {
      this.updateUI(current, total);
      if (pager.scrollMode && pageChanged) this.scheduleScrollSave();
    };
  }

  protected installLifecycle(): void {
    if (this._open) return;
    this._open = true;
    this._closing = false;
    this._closed = false;
    this.subscribeLocale();
    this.installResizeObserver();
    if (this.areaEl) {
      this.listen(this.areaEl, "scroll", (event) => {
        if (event.target !== this.pager?.clip || !this.pager?.scrollMode || this._programmaticScroll || this._layoutInProgress) return;
        this._intentToken++;
        this.scheduleScrollSave();
      }, { passive: true, capture: true });
      this.listen(this.areaEl, "click", (event) => this.followFootnote(event), { capture: true });
    }
  }

  protected async disposeHost(): Promise<void> {
    if (this._closed) return;
    this._closing = true;
    this._closed = true;
    this._open = false;
    this._sessionGeneration++;
    this._intentToken++;
    this._relayoutRequest++;
    this.invalidatePendingPositionSave();
    if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
    if (this.programmaticTimer !== null) window.clearTimeout(this.programmaticTimer);
    this.resizeTimer = null;
    this.programmaticTimer = null;
    this._programmaticScroll = false;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.localeUnsubscribe?.();
    this.localeUnsubscribe = null;
    this.disposeDomEvents();
    this.services.actions?.clearOverlays?.(this);
    this.clearFindMarks();
    if (this.areaEl) {
      try { this.services.layout?.clearPaintedSelection?.(this); } catch { /* visual cleanup must not prevent session disposal */ }
    }
    this.closePanel(false);
    const id = this._bookId;
    const book = this.currentBook;
    this._bookId = null;
    this.currentBook = null;
    if (id && this.services.runtime?.closeBook) {
      try { await this.services.runtime.closeBook(this, id, book?.session); } catch { /* closure remains terminal */ }
    }
    this.services.layout?.veil?.hide(this);
    this.disposePager();
    this.areaEl?.replaceChildren();
    this.areaEl = undefined;
    this._closing = false;
  }

  protected listen(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions): void {
    target.addEventListener(type, listener, options);
    this.eventDisposers.push(() => target.removeEventListener(type, listener, options));
  }

  protected disposeDomEvents(): void {
    for (const dispose of this.eventDisposers.splice(0)) dispose();
  }

  protected clearFindMarks(): void {
    const target = this.pager?.flow ?? this.areaEl;
    if (target) this.services.actions?.find?.clearMarks(target);
  }

  protected disposePager(): void {
    this.clearFindMarks();
    this._laidOutGeneration = null;
    this._laidOutHtml = null;
    if (!this.pager) return;
    this.pager.onSpreadChange = null;
    const disposable = this.pager as ReaderLayoutEngine & { dispose?: () => void };
    try { disposable.dispose?.(); } catch { /* a detached paginator must not block host cleanup */ }
    this.pager = undefined;
  }

  protected getDisplayText(): string {
    const title = this.currentBook?.title;
    if (typeof title === "string" && title.trim()) return title.trim();
    const fallback = this.text("plugin.displayName", "Obsidian Reader");
    return getPluginDisplayName(this.plugin, fallback);
  }

  protected closeHost(): void {
    // Implemented by each host shell.
  }

  protected get isMobile(): boolean {
    try {
      if (typeof this.services.layout?.isMobileHost === "function") return this.services.layout.isMobileHost(this.appForHost);
      if (typeof Platform.isMobile === "boolean") return Platform.isMobile;
    } catch { /* fall through to the app capability */ }
    return Boolean((this.appForHost as { isMobile?: unknown } | null)?.isMobile);
  }

  protected get appForHost(): unknown { return null; }

  protected get doc(): Document { return this.contentEl.ownerDocument; }

  protected text(key: string, fallback: string): string {
    try {
      const localize = this.services.localize;
      if (localize) return localize(key, fallback);
      if (CLEANROOM_UI_IDS[key]) return localizedCleanroom(this.plugin, key, fallback);
      const translator = this.plugin.i18n?.uiText ?? this.plugin.uiText;
      const value = typeof translator === "function" ? translator.call(this.plugin.i18n ?? this.plugin, key, fallback) : fallback;
      return typeof value === "string" && value !== key ? value : fallback;
    } catch { return fallback; }
  }

  protected panelLabel(name: ReaderPanelName): string {
    const labels: Record<ReaderPanelName, [string, string]> = {
      toc: ["reader.toc", "Contents"], highlights: ["reader.highlights", "Highlights"], find: ["reader.find", "Find in book"],
      bookmarks: ["reader.bookmarks", "Bookmarks"], settings: ["reader.settings", "Reader settings"],
    };
    const [key, fallback] = labels[name];
    return this.text(key, fallback);
  }

  protected renderPanel(name: ReaderPanelName, state?: Record<string, unknown>): void {
    if (!this.panelBody) return;
    const book = this.currentBook && record(this.currentBook) ? this.currentBook : {};
    const options: Record<string, unknown> = {
      host: this, book: this.currentBook, pager: this.pager, bookId: this._bookId,
      items: this.panelTocItems(book),
      blocks: this.panelBlockTexts(book),
      label: this.text("reader.find", "Find in book"),
      emptyText: name === "toc"
        ? this.text("reader.noToc", "No chapters are available in this book's contents.")
        : this.text("reader.noMatches", "No matches"),
      onClose: () => this.closePanel(true),
      goToBlock: (block: number) => this.goToBlock(block),
      onJump: (block: number, hit?: SearchHit) => {
        this.goToBlock(block);
        const flow = this.pager?.flow;
        if (hit && flow) this.services.actions?.find?.markMatch(flow, hit);
      },
      ...(state ? { restoreUiState: state } : {}),
    };
    try {
      if (this.services.runtime?.renderPanel) this.services.runtime.renderPanel(this, name, this.panelBody, options);
      else if (name === "toc") this.services.actions?.toc?.render(this.panelBody, options);
      else if (name === "find") this.services.actions?.find?.render(this.panelBody, options);
      else {
        const empty = createEl(this.doc, "p");
        empty.className = "obe-panel-empty";
        empty.textContent = name === "highlights" ? this.text("reader.noHighlights", "No highlights yet")
          : name === "bookmarks" ? this.text("reader.noBookmarks", "No bookmarks yet")
          : this.text("reader.settingsHint", "Reader settings are not available here.");
        this.panelBody.replaceChildren(empty);
      }
      if (state) this.restoreUiState(this.panelBody, state);
    } catch (error) {
      const message = createEl(this.doc, "p");
      message.className = "obe-panel-error";
      message.textContent = error instanceof Error ? error.message : this.text("reader.panelError", "This panel could not be opened.");
      this.panelBody.replaceChildren(message);
    }
  }

  protected captureUiState(panel: HTMLElement | null): Record<string, unknown> {
    if (!panel) return {};
    const state: Record<string, unknown> = {};
    const active = panel.ownerDocument.activeElement;
    panel.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select").forEach((control, index) => {
      const key = control.dataset.obeState || control.id || (control.classList.contains("obe-find-panel__input") ? "find-query" : String(index));
      state[key] = {
        value: control.value,
        checked: control instanceof HTMLInputElement && (control.type === "checkbox" || control.type === "radio") ? control.checked : undefined,
        focused: control === active,
        start: control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement ? control.selectionStart : null,
        end: control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement ? control.selectionEnd : null,
        direction: control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement ? control.selectionDirection : null,
      };
    });
    return state;
  }

  protected restoreUiState(panel: HTMLElement, state: Record<string, unknown>): void {
    panel.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select").forEach((control, index) => {
      const key = control.dataset.obeState || control.id || (control.classList.contains("obe-find-panel__input") ? "find-query" : String(index));
      const value = state[key];
      if (typeof value === "string") {
        control.value = value;
        return;
      }
      if (!record(value)) return;
      if (typeof value.value === "string") control.value = value.value;
      if (control instanceof HTMLInputElement && (control.type === "checkbox" || control.type === "radio") && typeof value.checked === "boolean") control.checked = value.checked;
      if (value.focused === true) {
        control.focus({ preventScroll: true });
        if ((control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement)
          && typeof value.start === "number" && typeof value.end === "number") {
          control.setSelectionRange(value.start, value.end, value.direction === "forward" || value.direction === "backward" ? value.direction : "none");
        }
      }
    });
  }

  private panelBlockTexts(book: ReaderHostBook | Record<string, unknown>): string[] {
    const source = record(book) ? book.blocks : undefined;
    if (unknownArray(source) && source.length > 0) {
      return source.map((block) => {
        if (typeof block === "string") return block;
        if (!record(block)) return "";
        const text = block.text ?? block.plainText ?? block.content;
        return typeof text === "string" ? text : "";
      });
    }
    const flow = this.pager?.flow;
    if (!flow) return [];
    const indexed = Array.from(flow.querySelectorAll<HTMLElement>("[data-block-index]"));
    if (indexed.length > 0) {
      const blocks: string[] = [];
      for (const element of indexed) {
        const index = Number(element.dataset.blockIndex);
        if (Number.isSafeInteger(index) && index >= 0 && index < 10_000) blocks[index] = element.textContent ?? "";
      }
      return blocks.map((text) => text ?? "");
    }
    const chapter = flow.firstElementChild;
    return Array.from(chapter?.children ?? flow.children, (block) => block.textContent ?? "");
  }

  private panelTocItems(book: ReaderHostBook | Record<string, unknown>): unknown[] {
    const source = record(book) ? book.toc : undefined;
    if (unknownArray(source)) return source;
    const navigation = record(book) && record(book.navigation) ? book.navigation : null;
    if (navigation && unknownArray(navigation.entries)) return navigation.entries;
    const headings = record(book) ? book.headings : undefined;
    if (unknownArray(headings)) return headings;
    const flow = this.pager?.flow;
    if (!flow) return [];
    return Array.from(flow.querySelectorAll<HTMLElement>("[data-block-index]"))
      .flatMap((block) => {
        const heading = block.matches("h1,h2,h3,h4,h5,h6") ? block : block.querySelector<HTMLElement>("h1,h2,h3,h4,h5,h6");
        const index = Number(block.dataset.blockIndex);
        if (!heading || !Number.isSafeInteger(index) || index < 0) return [];
        const level = Number(heading.tagName.slice(1));
        return [{ label: heading.textContent?.trim() ?? "", block: index, level: Number.isFinite(level) ? level - 1 : 0 }];
      });
  }

  private followFootnote(event: Event): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>("a[href]");
    const href = anchor?.getAttribute("href");
    if (!href?.includes("#") || !this.pager || !this._bookId || this._closed || this._closing) return;
    const footnotes = this.services.actions?.footnotes;
    if (!footnotes) return;
    const originBlock = this.pager.currentBlockIndex();
    const originSpread = this.pager.spread;
    footnotes.hideReturn(this);
    this.invalidatePendingPositionSave();
    this._intentToken++;
    let handled: unknown;
    try { handled = footnotes.follow(this, href); } catch { return; }
    if (handled !== true) return;
    event.preventDefault();
    footnotes.showReturn(this, originBlock, originSpread);
  }

  goToBlock(blockIndex: number): void {
    if (!this.pager || !Number.isSafeInteger(blockIndex) || blockIndex < 0 || this._closed || this._closing) return;
    this.services.actions?.footnotes?.hideReturn(this);
    this.invalidatePendingPositionSave();
    this._intentToken++;
    this._programmaticScroll = true;
    if (this.programmaticTimer !== null) window.clearTimeout(this.programmaticTimer);
    this.programmaticTimer = window.setTimeout(() => { this._programmaticScroll = false; this.programmaticTimer = null; }, 120);
    this.pager.goTo(this.pager.spreadForBlock(blockIndex));
    this.updateUI();
    if (this.pager.scrollMode) this.scheduleScrollSave();
  }

  private subscribeLocale(): void {
    this.localeUnsubscribe?.();
    const subscribe = this.services.subscribeLocale ?? this.plugin.i18n?.onUiLocaleChange?.bind(this.plugin.i18n);
    if (subscribe) this.localeUnsubscribe = subscribe(() => this.refreshLocale());
  }

  private installResizeObserver(): void {
    if (!this.areaEl || typeof ResizeObserver === "undefined") return;
    const bounds = this.areaEl.getBoundingClientRect();
    this._lastSize = { width: bounds.width, height: bounds.height };
    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries.find((candidate) => candidate.target === this.areaEl);
      if (!entry || !this.areaEl || this._closing || this._closed) return;
      const rect = entry.contentRect;
      const width = rect.width;
      const height = rect.height;
      const previous = this._lastSize;
      this._lastSize = { width, height };
      if (this.areaEl.offsetParent === null || width <= 0 || height <= 0 || !previous
        || Math.abs(width - previous.width) < 8 && Math.abs(height - previous.height) < 8) return;
      try { if (this.services.runtime?.isKeyboardTransition?.(this)) { this._ignoreKeyboard = true; return; } } catch { /* relayout remains safe if host keyboard telemetry is unavailable */ }
      this._ignoreKeyboard = false;
      const request = ++this._relayoutRequest;
      if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => {
        this.resizeTimer = null;
        if (request !== this._relayoutRequest || this._closing || this._closed || !this.areaEl || this.areaEl.offsetParent === null) return;
        void this.repaginate();
      }, 80);
    });
    this.resizeObserver.observe(this.areaEl);
  }

  private scheduleScrollSave(): void {
    if (!this.pager?.scrollMode || !this._bookId || this._closing || this._closed) return;
    this.invalidatePendingPositionSave();
    const generation = this._sessionGeneration;
    const bookId = this._bookId;
    const intent = this._intentToken;
    this.scrollSaveTimer = window.setTimeout(() => {
      this.scrollSaveTimer = null;
      if (this._closing || this._closed || this._layoutInProgress || this._programmaticScroll || this._ignoreKeyboard
        || this._sessionGeneration !== generation || this._bookId !== bookId || this._intentToken !== intent) return;
      try { if (this.services.runtime?.isKeyboardTransition?.(this)) return; } catch { return; }
      const position: ReaderHostPosition = {
        bookId,
        spread: this.pager?.spread ?? 0,
        blockIndex: this.pager?.currentBlockIndex() ?? 0,
        scrollTop: this.pager?.clip?.scrollTop ?? this.areaEl?.scrollTop ?? 0,
      };
      void Promise.resolve(this.services.runtime?.savePosition?.(this, position)).catch(() => undefined);
    }, 300);
  }

  private invalidatePendingPositionSave(): void {
    if (this.scrollSaveTimer !== null) window.clearTimeout(this.scrollSaveTimer);
    this.scrollSaveTimer = null;
  }

  protected showError(error: unknown): void {
    if (!this.panelBody || this._closed) return;
    const message = createEl(this.doc, "div");
    message.className = "obe-reader-error";
    message.setAttribute("role", "alert");
    message.textContent = error instanceof Error && error.message ? error.message : this.text("reader.openError", "The book could not be opened.");
    this.panelBody.replaceChildren(message);
    if (this.panelEl) this.panelEl.hidden = false;
  }

  private defaultTheme(settings: ReaderLayoutSettings): ReaderThemePalette {
    try { return resolveReaderHostTheme(settings); } catch { return FALLBACK_THEME; }
  }

}

/** Obsidian desktop reader tab; plugin V3 operations are supplied through ReaderHostServices. */
export class DesktopReaderHost extends ItemView implements DesktopReaderHostContract {
  areaEl?: HTMLElement;
  pager?: ReaderLayoutEngine;
  currentBook: ReaderHostBook | null = null;
  protected readonly plugin: HostPlugin;
  protected readonly services: ReaderHostServices;
  protected readonly base: DesktopHostState;

  constructor(leaf: unknown, plugin: unknown, services: ReaderHostServices = {}) {
    super(leaf as never);
    this.plugin = record(plugin) ? plugin : {};
    this.services = services;
    this.base = new DesktopHostState(this.contentEl, this.containerEl, this.plugin, services, this);
  }

  getViewType(): string { return "ob-ebook-reader"; }
  getDisplayText(): string { return this.base.getTitle(); }
  getIcon(): string { return "book-open"; }
  getState(): Record<string, unknown> { return { ...(this.base.bookId ? { bookId: this.base.bookId } : {}) }; }
  async onOpen(): Promise<void> { await this.base.open(); }
  async onClose(): Promise<void> { await this.base.close(); }
  async setState(state: ReaderHostState, _result?: unknown): Promise<void> { await this.base.setState(state); }
  buildDOM(): void { this.base.buildDOM(); }
  applyVars(): void { this.base.applyVars(); }
  repaginate(): Promise<void> { return this.base.repaginate(); }
  nav(direction: -1 | 1): void { this.base.nav(direction); }
  updateUI(): void { this.base.updateUI(); }
  togglePanel(name: ReaderPanelName): void { this.base.togglePanel(name); }
  closePanel(restoreFocus = false): void { this.base.closePanel(restoreFocus); }
  goToHighlight(highlightId: string): void { this.base.goToHighlight(highlightId); }
  refreshLocale(): void { this.base.refreshLocale(); }
}

/** Mobile fullscreen reader modal; invalid bookless restores close without entering reader state. */
export class MobileReaderHost extends Modal implements MobileReaderHostContract {
  areaEl?: HTMLElement;
  pager?: ReaderLayoutEngine;
  currentBook: ReaderHostBook | null = null;
  private readonly plugin: HostPlugin;
  private readonly services: ReaderHostServices;
  private readonly base: MobileHostState;
  private _v3BookId: string | null;

  constructor(app: App, plugin: unknown, bookId: string | null = null, services: ReaderHostServices = {}) {
    super(app);
    this.plugin = record(plugin) ? plugin : {};
    this.services = services;
    this._v3BookId = bookId;
    this.base = new MobileHostState(this.contentEl, this.containerEl, this.plugin, services, this, app);
  }

  get bookId(): string | null { return this._v3BookId; }
  set bookId(value: string | null) { this._v3BookId = value; }

  override async onOpen(): Promise<void> {
    if (!this._v3BookId || !this._v3BookId.trim()) {
      this._v3BookId = null;
      await this.base.close();
      try { super.close(); } catch { /* a restored bookless modal is already absent */ }
      return;
    }
    try {
      const owner = this.services.runtime?.isOwner?.(this);
      if (owner === false) throw new Error("Reader modal is no longer owned by the active plugin.");
      await this.base.open();
      await this.base.setState({ bookId: this._v3BookId });
    } catch (error) {
      try { this.services.runtime?.failV3ReaderOpening?.(this, error); } catch { /* telemetry cannot block modal cleanup */ }
      await this.base.close();
      try { super.close(); } catch { /* modal may have closed during the failing transition */ }
    }
  }

  override onClose(): void { void this.base.close(); }
  _applyTheme(): void { this.base.applyVars(); }
  _buildDOM(): void { this.base.buildDOM(); }
  _repaginate(): Promise<void> { return this.base.repaginate(); }
  _togglePanel(name: ReaderPanelName): void { this.base.togglePanel(name); }
  _closePanel(restoreFocus = false): void { this.base.closePanel(restoreFocus); }
  refreshLocale(): void { this.base.refreshLocale(); }

}

/** Shared implementation state, keeping ItemView and Modal inheritance independent. */
class DesktopHostState extends BaseReaderHost {
  private readonly owner: DesktopReaderHost;

  constructor(contentEl: HTMLElement, containerEl: HTMLElement, plugin: HostPlugin, services: ReaderHostServices, owner: DesktopReaderHost) {
    super(contentEl, containerEl, plugin, services);
    this.owner = owner;
  }

  get bookId(): string | null { return this._bookId; }
  getTitle(): string { return this.getDisplayText(); }
  async open(): Promise<void> {
    this._closed = false;
    this.buildDOM();
    this.installLifecycle();
    if (this.owner.areaEl !== this.areaEl) this.owner.areaEl = this.areaEl;
    if (this.owner.pager !== this.pager) this.owner.pager = this.pager;
    this.owner.currentBook = this.currentBook;
    this.applyVars();
    if (this.currentBook?.html !== undefined) await this.repaginate();
  }
  async close(): Promise<void> {
    await this.disposeHost();
    this.owner.areaEl = undefined;
    this.owner.pager = undefined;
    this.owner.currentBook = null;
  }
  async setState(state: ReaderHostState): Promise<void> {
    await this.setBookState(state);
    this.owner.currentBook = this.currentBook;
    this.owner.areaEl = this.areaEl;
    this.owner.pager = this.pager;
  }
  override buildDOM(): void {
    super.buildDOM();
    this.owner.areaEl = this.areaEl;
    this.owner.pager = this.pager;
  }
  override async repaginate(): Promise<void> { await super.repaginate(); }
  override refreshLocale(): void { super.refreshLocale(); }
  protected override get appForHost(): unknown { return this.owner.app; }
  protected override closeHost(): void { void this.close(); }
}

class MobileHostState extends BaseReaderHost {
  private readonly owner: MobileReaderHost;
  private readonly app: App;

  constructor(contentEl: HTMLElement, containerEl: HTMLElement, plugin: HostPlugin, services: ReaderHostServices, owner: MobileReaderHost, app: App) {
    super(contentEl, containerEl, plugin, services);
    this.owner = owner;
    this.app = app;
  }

  get bookId(): string | null { return this._bookId; }
  getTitle(): string { return this.getDisplayText(); }
  async open(): Promise<void> {
    this._closed = false;
    this._bookId = this.owner.bookId;
    this.buildDOM();
    this.installLifecycle();
    this.owner.areaEl = this.areaEl;
    this.owner.pager = this.pager;
    this.applyVars();
  }
  async close(): Promise<void> {
    await this.disposeHost();
    this.owner.areaEl = undefined;
    this.owner.pager = undefined;
    this.owner.currentBook = null;
  }
  async setState(state: ReaderHostState): Promise<void> {
    await this.setBookState(state);
    this.owner.bookId = this._bookId;
    this.owner.currentBook = this.currentBook;
    this.owner.areaEl = this.areaEl;
    this.owner.pager = this.pager;
  }
  override buildDOM(): void {
    super.buildDOM();
    this.owner.areaEl = this.areaEl;
    this.owner.pager = this.pager;
  }
  override async repaginate(): Promise<void> { await super.repaginate(); }
  override refreshLocale(): void { super.refreshLocale(); }
  protected override get appForHost(): unknown { return this.app; }
  protected override closeHost(): void { this.owner.close(); }
}

/** Keep the default auto theme host-driven and fixed themes deterministic in tests and embeds. */
export function resolveReaderHostTheme(settings: ReaderLayoutSettings | null | undefined): ReaderThemePalette {
  return resolveReaderTheme(settings);
}

/** Factory options used by the adapter/plugin to bridge the other independently-owned modules. */
export function makeNoteEditorOptions(
  initialText: string,
  onCommit: NoteEditorFactoryOptions["onCommit"],
  theme?: ReaderLayoutSettings | null,
  options: Omit<NoteEditorFactoryOptions, "initialText" | "onCommit" | "theme"> = {},
): { options: NoteEditorFactoryOptions; theme: ReaderLayoutSettings | null } {
  return { options: { ...options, initialText: initialText || "", theme: resolveReaderHostTheme(theme), onCommit }, theme: theme ?? null };
}

export interface ReaderHostPort {
  createNoteEditor(app: App, options: NoteEditorFactoryOptions, theme?: ReaderLayoutSettings | null): NoteEditorHost;
  createCommentModal(app: App, options: NoteEditorFactoryOptions, theme?: ReaderLayoutSettings | null): HighlightCommentModal;
  createDesktopReader(leaf: unknown, plugin: unknown): DesktopReaderHost;
  createMobileReader(app: App, plugin: unknown, bookId: string | null): MobileReaderHost;
}

function withLayoutDefaults(services: ReaderHostServices): ReaderHostServices {
  const layout = services.layout ?? {};
  const actions = services.actions ?? {};
  const defaultActions = createReaderActionsPort();
  return {
    ...services,
    layout: {
      createEngine: layout.createEngine ?? (() => new Paginator()),
      resolveReaderTheme: layout.resolveReaderTheme ?? resolveReaderTheme,
      isMobileHost: layout.isMobileHost ?? isMobileHost,
      autoFocus: layout.autoFocus ?? autoFocus,
      clearPaintedSelection: layout.clearPaintedSelection ?? clearPaintedSelection,
      veil: layout.veil ?? layoutVeil,
    },
    actions: {
      toc: actions.toc ?? defaultActions.toc,
      find: actions.find ?? defaultActions.find,
      footnotes: actions.footnotes ?? defaultActions.footnotes,
      selectionPopup: actions.selectionPopup ?? defaultActions.selectionPopup,
      clearOverlays: actions.clearOverlays,
    },
  };
}

/** Supplies one stable host factory while leaving V3 data/session ownership with the plugin entry. */
export function createReaderHostPort(services: ReaderHostServices = {}): ReaderHostPort {
  const configuredServices = withLayoutDefaults(services);
  return Object.freeze({
    createNoteEditor: (app: App, options: NoteEditorFactoryOptions, theme: ReaderLayoutSettings | null = null) => new NoteEditorHost(app, {
      ...options,
      localize: options.localize ?? configuredServices.localize ?? ((key, fallback) => localizedCleanroom(undefined, key, fallback)),
    }, theme),
    createCommentModal: (app: App, options: NoteEditorFactoryOptions, theme: ReaderLayoutSettings | null = null) => new HighlightCommentModal(app, {
      ...options,
      localize: options.localize ?? configuredServices.localize ?? ((key, fallback) => localizedCleanroom(undefined, key, fallback)),
    }, theme),
    createDesktopReader: (leaf: unknown, plugin: unknown) => new DesktopReaderHost(leaf, plugin, configuredServices),
    createMobileReader: (app: App, plugin: unknown, bookId: string | null) => new MobileReaderHost(app, plugin, bookId, configuredServices),
  });
}

// Kept here so every reader host shares the same font identifiers as the V3 settings surface.
export const readerHostFontStacks = READER_FONT_FAMILIES;
