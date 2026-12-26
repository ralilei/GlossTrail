import {
  HOME_LIBRARY_DEFAULT_PREFERENCES, groupHomeLibraryBooks, homeLibraryDuration,
  homeLibraryGridColumns, homeLibraryIdentityLabels, homeLibraryMembership, homeLibraryTrustedProgress, selectHomeLibraryBooks, uniqueHomeLibraryBooks,
  type HomeLibraryBook, type HomeLibraryMembership, type HomeLibraryMode, type HomeLibraryPreferences, type HomeLibraryQuery,
  type HomeLibrarySnapshot, type HomeLibrarySort, type HomeLibraryStatus,
} from "./home-library-model";
import { hasMissingRegisteredOriginal, type NotImportedScanIssueKind, type NotImportedScanResult, type NotImportedScanRow } from "./not-imported-scan";
import { homeLibraryImportDirectoryIssueFrom, homeLibraryImportDirectoryIssueText } from "./home-library-import-issue";
import { revalidateHomeLibrarySource, resolveHomeLibrarySource, snapshotHomeLibrarySource,
  type HomeLibrarySourceSnapshot } from "./home-library-source-selection";
import { createHomeLibraryVaultDrawer, type HomeLibraryImportOutcome, type HomeLibraryVaultDrawer } from "./home-library-vault-drawer";
import { isLibraryComposingKey } from "./library-overlay-viewport";
import type { LibraryMenuEntry, LibrarySurfaceHandle, LibrarySurfaceHost } from "./library-surface-host";

export interface HomeLibraryAnchor { bookId: string; offset: number; neighbors: string[]; shelf?: string }
export interface HomeLibraryPosition {
  top: number;
  anchor: HomeLibraryAnchor | null;
  shelves: Record<string, { left: number; anchor: HomeLibraryAnchor | null }>;
  focus: string | null;
}
export interface HomeLibrarySession extends HomeLibraryQuery, HomeLibraryPreferences {
  workspaceKey: string;
  route: "home" | "library";
  home: HomeLibraryPosition;
  library: HomeLibraryPosition;
}
export interface HomeLibraryOpenContext { route: "home" | "library"; session: HomeLibrarySession }
export interface HomeLibraryAction {
  id: string;
  label: string;
  icon?: string;
  checked?: boolean;
  checkRole?: "radio" | "checkbox";
  danger?: boolean;
  /** Disabled commands remain explainable; omitted capabilities need no fake command. */
  disabled?: boolean;
  disabledReason?: string;
  separatorBefore?: boolean;
  /** Visible, accessible group for page-level menus. */
  group?: string;
  children?: readonly HomeLibraryAction[];
  /** Resolve after the real host action settles; reject to keep the menu and offer retry. */
  run?: () => void | Promise<unknown>;
}
export interface HomeLibraryUndoOffer {
  kind: "home-library-undo";
  bookId: string;
  bookTitle: string;
  /** Host-owned revision/owner fence; the UI never synthesizes or persists an undo token. */
  run: () => void | Promise<unknown>;
}
export type HomeLibraryNotImportedActionRow = NotImportedScanRow;
export interface HomeLibraryUiOptions {
  root: HTMLElement;
  surfaceHost: LibrarySurfaceHost;
  snapshot: HomeLibrarySnapshot;
  isCurrent: () => boolean;
  uiText: (key: string, ...args: unknown[]) => string;
  icon?: (element: HTMLElement, name: string) => void;
  locale?: string;
  /** Explicit host platform signal; viewport width only controls responsive layout. */
  mobile?: boolean;
  /** Only phones need a heading on the native Book menu, which opens away from the row. */
  phone?: boolean;
  preferences?: Partial<HomeLibraryPreferences>;
  session?: HomeLibrarySession;
  onPreferencesChange?: (preferences: HomeLibraryPreferences) => void | Promise<unknown>;
  onSessionChange?: (session: HomeLibrarySession) => void;
  onOpenBook: (bookId: string, context: HomeLibraryOpenContext) => void | Promise<unknown>;
  /** Owns the existing relink/review choice. Without it, a known missing source never opens a Reader. */
  onOpenMissingBook?: (bookId: string, context: HomeLibraryOpenContext) => void | Promise<unknown>;
  onOpenReview?: (bookId: string, context: HomeLibraryOpenContext) => void | Promise<unknown>;
  /** Read-only view for saved records; the signal retires any late drawer-owned result. */
  onViewNotImportedRecords?: (bookId: string, signal: AbortSignal) => void | Promise<void>;
  /** Optional read-only scanner. Existing consumers without this port retain their current UI. */
  scanNotImported?: (signal: AbortSignal, freshDigests?: boolean) => Promise<NotImportedScanResult>;
  /** True only after host publication is confirmed; false means cancellation/no completed import. */
  onImportNotImported?: (row: HomeLibraryNotImportedActionRow, signal: AbortSignal, selectedPath?: string) => HomeLibraryImportOutcome | Promise<HomeLibraryImportOutcome>;
  /** Bracket the Vault drawer's row dispatches; closing it does not discard their receipts. */
  beginVaultImportBatch?: (signal: AbortSignal) => () => Promise<unknown>;
  onDeleteNotImportedFile?: (row: HomeLibraryNotImportedActionRow, path: string, signal: AbortSignal) => void | Promise<unknown>;
  onDeleteNotImportedRecords?: (row: HomeLibraryNotImportedActionRow, signal: AbortSignal) => void | Promise<unknown>;
  onImport: () => void | Promise<unknown>;
  onImportSample?: () => void | Promise<unknown>;
  onRetry?: () => void | Promise<unknown>;
  onOpenMaintenance?: (getReturnFocus: () => HTMLElement | null) => void | Promise<unknown>;
  /** Removed-book single backup; the menu lease is released before this handoff. */
  onOpenRemovedBookBackup?: (book: HomeLibraryBook, context: HomeLibraryOpenContext,
    getReturnFocus: () => HTMLElement | null) => void | Promise<unknown>;
  /** Resolve the current semantic entry after host publications replace its DOM. */
  onOpenStats?: (getReturnFocus: () => HTMLElement | null) => void | Promise<unknown>;
  onOpenSettings?: () => void | Promise<unknown>;
  /** State changes and destructive confirmations belong to the existing host/application use cases. */
  getBookActions?: (book: HomeLibraryBook, context: HomeLibraryOpenContext) => readonly HomeLibraryAction[];
  /** Each DOM occurrence registers separately; the host may share a bounded lazy cover cache by bookId. */
  mountCover?: (element: HTMLElement, bookId: string) => void | (() => void);
  /** Note counts belong to list rows and the notes filter, not to image slots. */
  onNeedNoteSummaries?: (bookIds: readonly string[]) => void;
  /** The Home cover pass can measure the complete page only after layout and scroll restoration. */
  onHomeCoverSurface?: (surface: { page: HTMLElement; scroll: HTMLElement; pending: boolean } | null) => void;
  batchSize?: number;
  /** Caller-owned persistent diagnostics, moved inside the one page scroll on each render. */
  notices?: HTMLElement;
}
export interface HomeLibraryUi {
  readonly element: HTMLElement;
  readonly scrollElement: HTMLElement;
  update(snapshot: HomeLibrarySnapshot): void;
  refresh(locale?: string): void;
  showHome(): void;
  /** Reopen an existing Home leaf without changing its route or restarting data loads. */
  resetHomeScroll(): void;
  /** Local command choice for an already confirmed missing source, without opening a Reader. */
  showMissingBook(bookId: string): void;
  showLibrary(options?: { status?: HomeLibraryStatus; membership?: HomeLibraryMembership; focusSearch?: boolean }): void;
  /** Debounced external-file refresh; it is a no-op unless the candidate child is open. */
  refreshNotImported(): void;
  /** Open the in-place Vault candidate drawer from an existing host entry. */
  openVaultImport(returnFocus?: string): void;
  /** Show first-read controls inside Home, without projecting an empty usable library. */
  setFirstReadContent(content: HTMLElement | null): void;
  openFirstReadLayer(title: string, back: (closed?: boolean, restoreFocus?: boolean) => void): { content: HTMLElement; setTitle(title: string): void; close(): void } | null;
  closeSurfaces(): void;
  captureSession(): HomeLibrarySession;
  /** Explicit host return; passive update() never steals focus from another leaf. */
  restoreSession(session?: HomeLibrarySession, focus?: boolean): void;
  dispose(): void;
}

const owners = new WeakMap<HTMLElement, HomeLibraryUi>();
const blankPosition = (): HomeLibraryPosition => ({ top: 0, anchor: null, shelves: {}, focus: null });
const validSort = (value: unknown): value is HomeLibrarySort => ["recent", "added", "title"].includes(String(value));
const validMode = (value: unknown): value is HomeLibraryMode => value === "list" || value === "grid";
const validStatus = (value: unknown): value is HomeLibraryStatus => ["all", "reading", "wanted", "completed"].includes(String(value));
function withoutLegacyHistoryFilter(value: HomeLibrarySession): HomeLibrarySession {
  const normalized = structuredClone(value) as HomeLibrarySession & { historyOnly?: unknown };
  delete normalized.historyOnly;
  return normalized;
}
function isUndoOffer(value: unknown): value is HomeLibraryUndoOffer {
  return Boolean(value && typeof value === "object" && (value as HomeLibraryUndoOffer).kind === "home-library-undo"
    && typeof (value as HomeLibraryUndoOffer).bookId === "string" && typeof (value as HomeLibraryUndoOffer).bookTitle === "string"
    && typeof (value as HomeLibraryUndoOffer).run === "function");
}
interface HomeLibraryNotImportedViewRow {
  key: string;
  kind: NotImportedScanRow["kind"];
  title: string;
  paths: readonly string[];
  bookId?: string;
  actionRow: NotImportedScanRow;
}
function notImportedRows(result: NotImportedScanResult, completedKeys?: ReadonlySet<string>): HomeLibraryNotImportedViewRow[] {
  return result.rows.filter(row => !completedKeys?.has(row.key)).map(row => ({ key: row.key, kind: row.kind, title: row.title, paths: row.paths,
    ...(row.kind !== "conflict" && row.bookId ? { bookId: row.bookId } : {}), actionRow: row }));
}
function notImportedRegistryFingerprint(books: readonly HomeLibraryBook[]): string {
  return books.map(book => [book.bookId, book.title, homeLibraryMembership(book), book.source.status,
    book.source.status === "ready" ? book.source.value : ""].join("\u0000")).join("\u0001");
}

/** Local UI only: no Vault, parser, reading session, data.json or storage dependency. */
let nextLibraryTabsId = 0;

export function createHomeLibraryUi(options: HomeLibraryUiOptions): HomeLibraryUi {
  owners.get(options.root)?.dispose();
  const doc = options.root.ownerDocument, win = doc.defaultView;
  const text = options.uiText;
  let locale = options.locale, countFormat = new Intl.NumberFormat(locale);
  let disposed = false, snapshot = structuredClone(options.snapshot), epoch = 0;
  let identityLabels: ReturnType<typeof homeLibraryIdentityLabels> | undefined;
  // The UI owns a cloned snapshot. Reuse projections during this snapshot's
  // render, scroll restoration and control updates without retaining prior rows.
  let registeredBooks = uniqueHomeLibraryBooks(snapshot.books);
  const selections = new Map<string, ReturnType<typeof selectHomeLibraryBooks>>();
  const initialPreferences: HomeLibraryPreferences = {
    sort: validSort(options.preferences?.sort) ? options.preferences.sort : HOME_LIBRARY_DEFAULT_PREFERENCES.sort,
    mode: validMode(options.preferences?.mode) ? options.preferences.mode : HOME_LIBRARY_DEFAULT_PREFERENCES.mode,
  };
  const freshSession = (): HomeLibrarySession => ({ workspaceKey: snapshot.workspaceKey, route: "home", query: "", status: "all", membership: "active",
    withNotes: false, missingSource: false, ...initialPreferences, home: blankPosition(), library: blankPosition() });
  let session = freshSession();
  if (options.session?.workspaceKey === snapshot.workspaceKey) {
    session = { ...withoutLegacyHistoryFilter(options.session), membership: "active" };
  }
  let notImportedActive = Boolean(options.scanNotImported && options.session?.workspaceKey === snapshot.workspaceKey
    && options.session.route === "library" && options.session.membership === "removed");
  const notImportedSourcePaths = new Map<string, string>();
  const notImportedSourceSnapshots = new Map<string, HomeLibrarySourceSnapshot>();
  const notImportedSourceNeedsReview = new Set<string>();
  const notImportedSourceErrors = new Map<string, string>();
  const notImportedSourceErrorSnapshots = new Map<string, HomeLibrarySourceSnapshot>();
  const notImportedCompletedKeys = new Set<string>();
  let vaultDrawer: HomeLibraryVaultDrawer | null = null;
  let notImportedPosition = blankPosition();
  let notImportedState: "idle" | "loading" | "ready" | "error" = "idle", notImportedResult: NotImportedScanResult | null = null;
  let notImportedError = "", notImportedScanController: AbortController | null = null, notImportedScanRevision = 0;
  let notImportedRefreshTimer: number | undefined, notImportedAction: { controller: AbortController; epoch: number } | null = null;
  let notImportedActionError = "", pendingNotImportedRefresh = false, notImportedRefreshAfterSearch = false;
  let composing = false, queryRevision = 0, queryTimer: number | undefined, preferenceRevision = 0;
  const initialBatchSize = Math.max(1, Math.floor(options.batchSize || 60));
  let limit = initialBatchSize, searchLimit = initialBatchSize, actionError = "", preferenceError = "";
  let hostAction: object | null = null, pendingUndo: HomeLibraryUndoOffer | null = null;
  let undoInFlight: HomeLibraryUndoOffer | null = null;
  let undoExpiryTimer: number | undefined, undoHovered = false;
  const undoLifetimeMs = 8_000;
  let pointer: { id: number; x: number; y: number; moved: boolean; track?: HTMLElement; left: number } | null = null, blockedClickUntil = 0;
  const cleanups: Array<() => void> = [], coverCleanups: Array<() => void> = [], searchCoverCleanups: Array<() => void> = [];
  const element = make("section", "obe-home-library", options.root);
  if (locale) element.lang = locale;
  element.dataset.mobile = String(options.mobile === true);
  if (options.mobile === true) element.classList.add("obe-home-library-mobile");
  const scroll = make("div", "obe-home-library-scroll", element);
  const undoHost = make("div", "obe-home-library-undo-host", element);
  undoHost.hidden = true;
  const live = make("div", "obe-home-library-live", element);
  live.setAttribute("role", "status"); live.setAttribute("aria-live", "polite"); live.setAttribute("aria-atomic", "true");
  const tabsId = `obe-library-${++nextLibraryTabsId}`;
  const searchHost = make("div", "obe-home-library-search-host");
  searchHost.hidden = true;
  const searchPanel = make("section", "obe-home-library-search-panel", searchHost);
  searchPanel.id = `${tabsId}-search`;
  const searchHeader = make("header", "obe-home-library-search-header", searchPanel);
  const searchTitle = make("h2", "obe-home-library-search-visually-hidden", searchHeader, text("Search library")); searchTitle.id = `${tabsId}-search-title`;
  searchPanel.setAttribute("aria-labelledby", searchTitle.id);
  const searchBar = make("div", "obe-home-library-search-field", searchHeader);
  const searchLabel = make("label", "obe-home-library-search-entry", searchBar); icon(searchLabel, "search");
  const searchInput = make("input", "obe-home-library-search-input", searchLabel);
  searchInput.type = "search"; searchInput.placeholder = text("Search title or author");
  searchInput.setAttribute("aria-label", searchInput.placeholder); searchInput.autocomplete = "off";
  searchInput.spellcheck = false; searchInput.dataset.focus = "search";
  const searchClear = button(searchBar, text("Clear search"), "clear-search", "x", "clear-search"); searchClear.hidden = true;
  const searchClose = button(searchHeader, text("Cancel"), "close-search", undefined, "search-close");
  searchClose.classList.add("obe-home-library-text-button", "obe-home-library-search-cancel");
  if (options.mobile) searchInput.enterKeyHint = "search";
  const searchStatus = make("p", "obe-home-library-search-status", searchPanel);
  searchStatus.setAttribute("role", "status"); searchStatus.setAttribute("aria-live", "polite"); searchStatus.setAttribute("aria-atomic", "true");
  const searchResults = make("div", "obe-home-library-search-results", searchPanel);
  let page: HTMLElement, results: HTMLElement | null = null, firstRead: HTMLElement | null = null;
  let listedBatch: { list: HTMLElement; books: readonly HomeLibraryBook[]; shown: number; more: HTMLButtonElement } | null = null;
  // Only the current list owns these nodes. Home and search have separate
  // placements and lifetimes, even when they show the very same Book.
  type LibraryCard = { article: HTMLElement; signature: string; release?: () => void };
  let libraryCards = new Map<string, LibraryCard>();
  let firstReadLayer: { close(): void } | null = null;
  interface SearchState {
    trigger: string | null;
    workspaceKey: string;
    surface: LibrarySurfaceHandle | null;
  }
  let searchState: SearchState | null = null;
  interface MenuState {
    bookId?: string;
    sourceChoice?: boolean;
    kind: "book" | "candidate" | "page" | "display" | "sort" | "filter";
    candidate?: NotImportedScanRow;
    trigger: string | null;
    anchor: HTMLElement;
    surface: LibrarySurfaceHandle | null;
    menuRevision: number;
    stack: HomeLibraryAction[][];
    busy: boolean;
    error: string;
    retry?: HomeLibraryAction;
    passiveError?: HTMLElement;
  }
  let menu: MenuState | null = null;
  // A hidden native presenter owns no UI, but Obsidian may still deliver its item callback.
  let hiddenNativeMenu: MenuState | null = null;
  const current = () => !disposed && element.isConnected && options.root.contains(element) && options.isCurrent();
  const now = () => win?.performance.now() ?? Date.now();

  function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement, value?: string): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag); if (cls) node.className = cls;
    if (value !== undefined) node.textContent = value;
    parent?.append(node); return node;
  }
  function listen<E extends Event>(target: EventTarget, type: string, callback: (event: E) => void, opts?: boolean | AddEventListenerOptions) {
    const handler = callback as EventListener;
    target.addEventListener(type, handler, opts); cleanups.push(() => target.removeEventListener(type, handler, opts));
  }
  function icon(parent: HTMLElement, name: string) {
    const node = make("span", "obe-home-library-icon", parent); node.setAttribute("aria-hidden", "true");
    options.icon?.(node, name);
  }
  function button(parent: HTMLElement, label: string, action: string, name?: string, key?: string, caption = false) {
    const node = make("button", caption ? "obe-home-library-button obe-home-library-text-button" : "obe-home-library-button obe-home-library-icon-button", parent);
    node.type = "button"; node.dataset.action = action; node.setAttribute("aria-label", label); node.title = label;
    if (key) node.dataset.focus = key;
    if (name) icon(node, name);
    if (caption || !name) make("span", "obe-home-library-button-label", node, label);
    return node;
  }
  function ownsUiNode(node: Node | null): boolean {
    return element.contains(node) || Boolean(searchState && searchHost.isConnected && searchHost.contains(node));
  }
  function focusBookmark(node: HTMLElement): string | null {
    const key = node.dataset.focus, shelf = node.closest<HTMLElement>("[data-shelf]")?.dataset.shelf;
    return key && shelf ? `shelf:${shelf}:${key}` : key || null;
  }
  function byFocus(key: string | null): HTMLElement | null {
    if (!key) return null;
    const roots = [element, ...(searchState && searchHost.isConnected ? [searchHost] : [])];
    return roots.flatMap(root => Array.from(root.querySelectorAll<HTMLElement>("[data-focus]")))
      .find(node => node.dataset.focus === key || key.startsWith("shelf:") && focusBookmark(node) === key) || null;
  }
  function canReturnFocus(node: HTMLElement | null): node is HTMLElement {
    return !!node?.isConnected && element.contains(node) && !node.matches(':disabled, [aria-disabled="true"]')
      && !node.closest("[hidden], [inert], [aria-hidden='true']");
  }
  function returnFocusCandidates(parent: HTMLElement): HTMLElement[] {
    return Array.from(parent.querySelectorAll<HTMLElement>(
      'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],[tabindex]:not([tabindex="-1"])'))
      .filter(canReturnFocus);
  }
  function focusKey(key: string | null): boolean {
    const target = byFocus(key);
    if (!target || target.closest("[inert]") || (target as HTMLButtonElement).disabled || target.hidden) return false;
    target.focus({ preventScroll: true }); return true;
  }
  const selectionNodes = new WeakMap<Node, number>();
  let nextSelectionNode = 0, selectionAtLocalFocus: string | null = null;
  function selectionNodeId(node: Node | null): number {
    if (!node) return 0;
    let id = selectionNodes.get(node);
    if (id === undefined) { id = ++nextSelectionNode; selectionNodes.set(node, id); }
    return id;
  }
  function outsideSelectionKey(): string | null {
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed
      || (ownsUiNode(selection.anchorNode) && ownsUiNode(selection.focusNode))) return null;
    // Weak node IDs record selection identity without retaining another leaf's DOM.
    return [selectionNodeId(selection.anchorNode), selection.anchorOffset,
      selectionNodeId(selection.focusNode), selection.focusOffset].join(":");
  }
  function ownsPassiveFocus(): boolean {
    // A sibling overlay owns its own focus. Snapshot/host completion must not
    // interpret that focus as permission to refocus the page behind it.
    if (!scroll.contains(doc.activeElement) && !searchHost.contains(doc.activeElement)) return false;
    const outside = outsideSelectionKey();
    // A non-focusable Reader can own a newer selection while activeElement still
    // names an old Library button. Conversely a real local focusin may legitimately
    // retain an older external range; a delayed selectionchange alone is not a new gesture.
    return outside === null || outside === selectionAtLocalFocus;
  }
  function titleFocus() { page?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true }); }
  function bookById(id?: string) { return snapshot.books.find(book => book.bookId === id); }
  function removedBooks() { return registeredBooks.filter(book => homeLibraryMembership(book) === "removed"); }
  function itemElements(parent: HTMLElement) { return Array.from(parent.querySelectorAll<HTMLElement>("[data-book-id]")); }
  // The sticky library toolbar occludes the scroll root's top; capture and restore use its lower edge in the same viewport coordinates.
  function anchorTop(parent: HTMLElement): number {
    const bounds = parent.getBoundingClientRect();
    if (parent !== scroll) return bounds.top;
    const toolbar = scroll.querySelector<HTMLElement>(".obe-home-library-list-toolbar");
    if (!toolbar) return bounds.top;
    return Math.max(bounds.top, Math.min(bounds.bottom, toolbar.getBoundingClientRect().bottom));
  }
  function nearestNeighborIds(items: readonly HTMLElement[], at: number): string[] {
    const neighbors: string[] = [];
    for (let distance = 1; distance < items.length; distance++) {
      const after = items[at + distance], before = items[at - distance];
      if (after) neighbors.push(after.dataset.bookId!);
      if (before) neighbors.push(before.dataset.bookId!);
    }
    return neighbors;
  }
  function anchorIn(parent: HTMLElement, horizontal = false, preferred?: string): HomeLibraryAnchor | null {
    const items = itemElements(parent), rect = parent.getBoundingClientRect(), visibleTop = anchorTop(parent);
    const focused = doc.activeElement?.closest<HTMLElement>("[data-book-id]");
    const menuRow = preferred && menu?.bookId === preferred ? byFocus(menu.trigger)?.closest<HTMLElement>("[data-book-id]") : null;
    const node = (menuRow && parent.contains(menuRow) ? menuRow : null)
      || (preferred ? items.find(item => item.dataset.bookId === preferred) : null)
      || (focused && parent.contains(focused) ? focused : null)
      || items.find(item => {
        const bounds = item.getBoundingClientRect();
        return horizontal ? bounds.right > rect.left + 1 && bounds.left < rect.right
          : bounds.bottom > visibleTop + 1 && bounds.top < rect.bottom;
      });
    if (!node) return null;
    const at = items.indexOf(node);
    const shelf = parent === scroll ? node.closest<HTMLElement>("[data-shelf]")?.dataset.shelf : undefined;
    return { bookId: node.dataset.bookId!, ...(shelf ? { shelf } : {}), offset: horizontal ? node.getBoundingClientRect().left - rect.left : node.getBoundingClientRect().top - visibleTop,
      neighbors: nearestNeighborIds(items, at) };
  }
  function anchorNode(parent: HTMLElement, anchor: HomeLibraryAnchor | null): HTMLElement | null {
    if (!anchor) return null;
    const nodes = itemElements(parent);
    const locate = (id: string) => anchor.shelf && nodes.find(item => item.dataset.bookId === id &&
      item.closest<HTMLElement>("[data-shelf]")?.dataset.shelf === anchor.shelf) || nodes.find(item => item.dataset.bookId === id);
    const exact = locate(anchor.bookId);
    if (exact || !nodes.length || !anchor.neighbors.length) return exact ?? null;
    // Most neighbors can be outside the mounted batch after changing a filter.
    const mounted = new Set(nodes.map(item => item.dataset.bookId));
    for (const id of anchor.neighbors) if (mounted.has(id)) return locate(id) ?? null;
    return null;
  }
  function capturePosition(preferred?: string): HomeLibraryPosition {
    const shelves: HomeLibraryPosition["shelves"] = {};
    for (const shelf of Array.from(scroll.querySelectorAll<HTMLElement>("[data-shelf]"))) {
      const key = shelf.dataset.shelf!;
      // Metadata arrives in batches: a newly hydrated, more recent book can precede
      // the old first card. At the leading edge keep the edge, not that old BookId.
      shelves[key] = { left: shelf.scrollLeft, anchor: key === "reading" && shelf.scrollLeft === 0 ? null
        : anchorIn(shelf, true) || session[session.route].shelves[key]?.anchor || null };
    }
    const active = doc.activeElement as HTMLElement | null;
    // A temporarily hidden leaf has no measurable rectangles; retain its last semantic anchor.
    const previous = notImportedActive ? notImportedPosition : session[session.route];
    // After an explicit sort, a late snapshot can insert a new first row. Do not
    // follow the former first row down while the user is still at the sort control.
    const atSortStart = !notImportedActive && session.route === "library" && !preferred && scroll.scrollTop === 0
      && active?.dataset.focus === "display-management";
    // Home at the top belongs to the page header, not the first visible card.
    // A new shelf above that card must not scroll the header out of view.
    const atHomeStart = !notImportedActive && session.route === "home" && !preferred && scroll.scrollTop === 0;
    const anchor = atHomeStart || atSortStart ? null : anchorIn(scroll, false, preferred) || previous.anchor;
    if (anchor && session.route === "library") {
      const ids = selection().books.map(book => book.bookId), at = ids.indexOf(anchor.bookId);
      if (at >= 0) anchor.neighbors = ids.flatMap((_, distance) => {
        if (!distance) return [];
        return [ids[at + distance], ids[at - distance]].filter((id): id is string => Boolean(id));
      });
    }
    return { top: scroll.scrollTop, anchor, shelves,
      focus: active && scroll.contains(active) ? focusBookmark(active) : previous.focus };
  }
  function capture() {
    if (disposed) return structuredClone(session);
    // The candidate tab has its own scroll state. Keep the active tab's query and
    // scroll checkpoint intact while scans, dialogs, or file-watch updates rerender it.
    if (notImportedActive) notImportedPosition = capturePosition();
    else session[session.route] = capturePosition();
    options.onSessionChange?.(structuredClone(session));
    return structuredClone(session);
  }
  function restorePosition(position: HomeLibraryPosition, focus = false) {
    scroll.scrollTop = position.top;
    const anchor = anchorNode(scroll, position.anchor);
    if (anchor && position.anchor) scroll.scrollTop = Math.max(0,
      scroll.scrollTop + anchor.getBoundingClientRect().top - anchorTop(scroll) - position.anchor.offset);
    else if (scroll.scrollHeight > 0) scroll.scrollTop = Math.min(position.top, Math.max(0, scroll.scrollHeight - scroll.clientHeight));
    for (const shelf of Array.from(scroll.querySelectorAll<HTMLElement>("[data-shelf]"))) {
      const old = position.shelves[shelf.dataset.shelf!];
      if (!old) continue;
      shelf.scrollLeft = old.left;
      const node = anchorNode(shelf, old.anchor);
      if (node && old.anchor) shelf.scrollLeft += node.getBoundingClientRect().left - shelf.getBoundingClientRect().left - old.anchor.offset;
      else if (shelf.scrollWidth > 0) shelf.scrollLeft = Math.min(old.left, Math.max(0, shelf.scrollWidth - shelf.clientWidth));
    }
    if (focus && !focusKey(position.focus)) {
      const neighbor = anchor?.querySelector<HTMLElement>("[data-focus]");
      if (neighbor) neighbor.focus({ preventScroll: true }); else titleFocus();
    }
  }
  function vaultDrawerClosed(returnKey: string | null, restoreFocus: boolean) {
    if (!restoreFocus || !current()) return;
    if (!focusKey(returnKey)) restorePosition(capturePosition(), true);
    capture();
  }
  function syncSearchLabels() {
    searchHost.lang = locale ?? "";
    searchTitle.textContent = text("Search library");
    searchInput.placeholder = text("Search title or author");
    searchInput.setAttribute("aria-label", searchInput.placeholder);
    const clearLabel = text("Clear search");
    searchClear.setAttribute("aria-label", clearLabel);
    searchClear.title = clearLabel;
    const closeLabel = text("Cancel");
    searchClose.setAttribute("aria-label", closeLabel);
    searchClose.title = closeLabel;
    const closeText = searchClose.querySelector<HTMLElement>(".obe-home-library-button-label");
    if (closeText) closeText.textContent = closeLabel;
    searchState?.surface?.setTitle?.(searchTitle.textContent);
  }
  function openSearch(trigger?: HTMLElement | null) {
    if (!current() || hostAction || searchState) return;
    vaultDrawer?.close(false); closeMenu(false); capture();
    syncSearchLabels();
    const target = trigger || byFocus(session.route === "home" ? "home-search" : "library-search");
    const owner: SearchState = { trigger: target?.dataset.focus || session[session.route].focus, workspaceKey: snapshot.workspaceKey, surface: null };
    searchState = owner; searchHost.hidden = false;
    target?.setAttribute("aria-expanded", "true");
    searchInput.value = session.query; searchResults.scrollTop = 0;
    renderSearchResults();
    const ownedEpoch = epoch;
    const lease = options.surfaceHost.openPanel({ kind: "search", label: text("Search library"), content: searchHost,
      isCurrent: () => current() && searchState === owner && epoch === ownedEpoch,
      onOpen: () => searchInput.focus({ preventScroll: true }),
      onClose: restore => finishSearch(owner, restore),
      onEscape: event => {
        if (isLibraryComposingKey(event, composing)) return true;
        if (!options.mobile || doc.activeElement !== searchInput) return false;
        event.preventDefault(); hideSearchKeyboard(); return true;
      },
    });
    if (searchState === owner && lease) owner.surface = lease;
    else { lease?.close(false); finishSearch(owner, false); }
  }
  function hideSearchKeyboard() { searchInput.blur(); }
  function closeSearch(restore = true) {
    const owner = searchState; if (!owner) return;
    owner.surface?.close(restore);
    if (searchState === owner) finishSearch(owner, restore);
  }
  function finishSearch(owner: SearchState, restore: boolean) {
    if (searchState !== owner) return;
    const draft = composing ? session.query : searchInput.value;
    cancelQuery(); searchState = null;
    searchInput.blur(); searchHost.hidden = true;
    releaseSearchCovers(); searchResults.replaceChildren();
    byFocus(owner.trigger)?.setAttribute("aria-expanded", "false");
    if (!current() || owner.workspaceKey !== snapshot.workspaceKey) return;
    if (draft !== session.query) commitSearchQuery(draft);
    if (restore && !focusKey(owner.trigger)) restorePosition(session[session.route], true);
    capture();
  }
  function openVaultImport(returnKey?: string | null) {
    if (!current() || !vaultDrawer || !options.scanNotImported || !options.onImportNotImported || vaultDrawer.isOpen) return;
    closeSearch(false); closeMenu(false); capture();
    const active = doc.activeElement as HTMLElement | null;
    const focus = returnKey ?? (active && element.contains(active) ? active.dataset.focus || null : session[session.route].focus);
    vaultDrawer.open(focus);
  }
  function closeSurfaces() {
    vaultDrawer?.close(false); closeSearch(false); closeMenu(false);
  }
  function releaseCovers() {
    for (const cleanup of coverCleanups.splice(0)) cleanup();
    for (const entry of libraryCards.values()) entry.release?.();
    libraryCards.clear();
  }
  function cover(parent: HTMLElement, book: HomeLibraryBook, cleanupsForCover = coverCleanups) {
    const node = make("div", "obe-home-library-cover", parent); node.setAttribute("aria-hidden", "true");
    node.dataset.coverBook = book.bookId;
    make("span", "obe-home-library-cover-placeholder", node, book.title.slice(0, 2) || "EPUB");
    const cleanup = options.mountCover?.(node, book.bookId); if (cleanup) cleanupsForCover.push(cleanup);
    return node;
  }
  function releaseSearchCovers() { for (const cleanup of searchCoverCleanups.splice(0)) cleanup(); }
  cleanups.push(releaseSearchCovers);
  function progress(book: HomeLibraryBook): string {
    if (book.source.status === "ready" && book.source.value !== "available") return text(book.source.value === "missing" ? "Original unavailable" : "Original changed");
    if (book.intent.status === "ready" && book.intent.value.completed) return text("Completed");
    if (book.reading.status !== "ready") return text(book.reading.status === "error" ? "Reading state unavailable" : "Reading state loading…");
    const value = homeLibraryTrustedProgress(book), chapter = book.reading.value.chapter?.trim();
    if (chapter || value !== null) return [chapter, value === null ? null : `${value}%`].filter(Boolean).join(" · ");
    if (book.reading.value.hasResume || book.reading.value.hasHistory) return text("Reading progress unavailable");
    if (book.intent.status !== "ready") return text(book.intent.status === "error" ? "Reading state unavailable" : "Reading state loading…");
    return book.intent.value.wanted ? text("Want to read") : text("New");
  }
  function identityLabel(book: HomeLibraryBook) {
    const identity = (identityLabels ??= homeLibraryIdentityLabels(registeredBooks)).get(book.bookId);
    return identity ? text("Book ID: {0}", identity) : "";
  }
  function copy(parent: HTMLElement, book: HomeLibraryBook, showProgress = true) {
    const node = make("span", "obe-home-library-book-copy", parent);
    make("span", "obe-home-library-book-title", node, book.title);
    if (book.authors.length) make("span", "obe-home-library-book-author", node, book.authors.join(", "));
    const identity = identityLabel(book);
    if (identity) make("span", "obe-home-library-book-identity", node, identity);
    if (showProgress) make("span", "obe-home-library-book-progress", node, progress(book));
  }
  function more(parent: HTMLElement, book: HomeLibraryBook) {
    const node = button(parent, text("More actions for {0}", book.title), "book-menu", "ellipsis", `menu:${book.bookId}`);
    node.dataset.book = book.bookId; node.setAttribute("aria-haspopup", "menu"); node.setAttribute("aria-expanded", "false");
  }
  function card(parent: HTMLElement, book: HomeLibraryBook, kind: "continue" | "wish" | "history" | "grid" | "list",
    previous?: Map<string, LibraryCard>) {
    const listed = kind === "grid" || kind === "list";
    // All controls use delegated events and resolve their Book from the latest
    // snapshot. Only the rendered fields determine whether the DOM can stay.
    const signature = listed ? JSON.stringify([kind, book.title, book.authors, identityLabel(book), progress(book),
      kind === "list" && book.notes.status === "ready" ? [book.notes.value.highlights, book.notes.value.withNotes] : null]) : "";
    const retained = previous?.get(book.bookId);
    if (previous && retained && retained.signature === signature) {
      previous.delete(book.bookId);
      libraryCards.set(book.bookId, retained);
      parent.append(retained.article);
      return;
    }
    const compactWantedCard = kind === "wish" && parent.dataset.shelf === "wanted";
    const article = make("article", `obe-home-library-book obe-home-library-${kind === "list" ? "list-row" : `${kind}-card`}`, parent); article.dataset.bookId = book.bookId;
    if (compactWantedCard) article.classList.add("obe-home-library-wanted-card");
    const read = button(article, text("Read {0}: {1}", book.title, progress(book)), "read", undefined, `read:${book.bookId}`);
    read.className = "obe-home-library-read-target"; read.replaceChildren(); read.dataset.book = book.bookId;
    if (listed) {
      const cleanup: Array<() => void> = [];
      cover(read, book, cleanup);
      libraryCards.set(book.bookId, { article, signature, release: cleanup[0] });
    } else cover(read, book);
    if (kind === "grid" || kind === "wish") {
      if (compactWantedCard) {
        const status = make("div", "obe-home-library-wanted-status", article);
        make("span", "obe-home-library-book-progress", status, progress(book));
        more(status, book);
        const identity = identityLabel(book);
        if (identity) make("span", "obe-home-library-book-identity obe-home-library-visually-hidden", article, identity);
      } else {
        const title = make("div", "obe-home-library-book-heading", article);
        const open = button(title, text("Read {0}", book.title), "read", undefined, `title:${book.bookId}`);
        open.className = "obe-home-library-title-target"; open.replaceChildren(); open.dataset.book = book.bookId;
        make("span", "obe-home-library-book-title", open, book.title); more(title, book);
        if (book.authors.length) make("div", "obe-home-library-book-author", article, book.authors.join(", "));
        const identity = identityLabel(book);
        if (identity) make("span", "obe-home-library-book-identity", article, identity);
        if (kind === "grid") make("div", "obe-home-library-book-progress", article, progress(book));
      }
    } else {
      copy(read, book, kind !== "history");
      if (kind === "list") {
        const actions = make("div", "obe-home-library-row-actions", article);
        if (book.notes.status === "ready" && book.notes.value.highlights > 0) {
          if (options.onOpenReview) {
            const review = button(actions, text("View highlights and notes for {0}", book.title), "review", "notebook-pen", `review:${book.bookId}`, true);
            review.querySelector(".obe-home-library-button-label")!.textContent = text("Notes and exports"); review.dataset.book = book.bookId;
          }
          const count = book.notes.value;
          if (count.withNotes > 0) make("span", "obe-home-library-note-summary", actions,
            text("{0} highlights, including {1} with notes", count.highlights, count.withNotes));
        }
        more(actions, book);
      } else more(article, book);
    }
    const identity = identityLabel(book);
    if (identity) {
      article.setAttribute("aria-label", compactWantedCard ? `${book.title} — ${identity}`
        : `${book.title} — ${book.authors.join(", ")} — ${identity}`);
      for (const control of Array.from(article.querySelectorAll<HTMLButtonElement>("button[data-action]"))) {
        control.setAttribute("aria-label", `${control.getAttribute("aria-label")} — ${identity}`);
      }
    }
  }
  function countLabel(membership: HomeLibraryMembership = "active", retainKnown = false) {
    if (snapshot.status !== "ready" && !(retainKnown && snapshot.status === "loading" && snapshot.books.length)) return text(snapshot.status === "error" ? "Count unavailable" : "Loading…");
    const books = registeredBooks;
    const total = books.filter(book => homeLibraryMembership(book) === membership).length;
    const incomplete = books.some(book => homeLibraryMembership(book) === "unknown");
    if (snapshot.partial || incomplete) {
      return text(total === 1 ? "At least {0} book · partial results" : "At least {0} books · partial results", countFormat.format(total));
    }
    return text(total === 1 ? "{0} book" : "{0} books", countFormat.format(total));
  }
  function statePanel(parent: HTMLElement, heading: string, message: string, action?: "import" | "retry" | "clear") {
    const panel = make("section", "obe-home-library-state", parent);
    make("h2", "", panel, heading); make("p", "", panel, message);
    if (action) button(panel, text(action === "import" ? "Import books" : action === "retry" ? "Retry" : "Clear all filters"), action,
      action === "import" ? "plus" : undefined, `state:${action}`, true).classList.add(action === "import" ? "obe-home-library-primary" : "obe-home-library-secondary");
  }
  function notifications(parent: HTMLElement, showLoading = true) {
    if (options.notices) parent.append(options.notices);
    if (snapshot.status === "error") {
      const banner = make("div", "obe-home-library-notice", parent); banner.setAttribute("role", "alert");
      make("p", "", banner, snapshot.message || text("Library unavailable. Previously known books and notes are retained."));
      if (options.onRetry) button(banner, text("Retry"), "retry", undefined, "retry", true);
    } else if (showLoading && snapshot.status === "loading") make("p", "obe-home-library-notice", parent, text("Loading library…"));
    if (snapshot.partial) make("p", "obe-home-library-notice", parent, text("Partial results. The final library count is not yet available."));
    for (const error of [actionError, preferenceError]) if (error) {
      const node = make("p", "obe-home-library-error", parent, error); node.setAttribute("role", "alert");
    }
  }
  function clearUndoExpiry() {
    if (undoExpiryTimer !== undefined) win?.clearTimeout(undoExpiryTimer);
    undoExpiryTimer = undefined;
  }
  function renderUndoOffer() {
    undoHost.replaceChildren();
    undoHost.hidden = !pendingUndo;
    if (!pendingUndo) return;
    const offer = make("div", "obe-home-library-removal-undo", undoHost);
    const busy = undoInFlight === pendingUndo;
    const message = make("span", "", offer, busy ? text("Working…") : text("{0} was moved out of your library.", pendingUndo.bookTitle));
    message.dataset.undoStatus = "true";
    message.setAttribute("role", "status"); message.setAttribute("aria-live", "polite"); message.setAttribute("aria-atomic", "true");
    message.title = message.textContent || "";
    const undo = button(offer, text("Undo"), "undo-removal", "undo", "undo-removal", true);
    const accessibleName = text("Undo removing {0}", pendingUndo.bookTitle);
    undo.setAttribute("aria-label", accessibleName); undo.title = text("Undo");
    undo.disabled = Boolean(hostAction || busy); undo.setAttribute("aria-busy", String(busy));
  }
  function updateUndoButton() {
    const busy = Boolean(pendingUndo && undoInFlight === pendingUndo);
    const message = undoHost.querySelector<HTMLElement>("[data-undo-status]");
    if (pendingUndo && message) {
      message.textContent = busy ? text("Working…") : text("{0} was moved out of your library.", pendingUndo.bookTitle);
      // Mark the button busy, not the live region: its pending message should be announced now.
      message.title = message.textContent;
    }
    const undo = undoHost.querySelector<HTMLButtonElement>('[data-action="undo-removal"]');
    if (undo) { undo.disabled = Boolean(hostAction || busy); undo.setAttribute("aria-busy", String(busy)); }
  }
  function retireUndoOffer() {
    if (!pendingUndo) return;
    clearUndoExpiry();
    if (undoInFlight === pendingUndo) undoInFlight = null;
    pendingUndo = null; renderUndoOffer();
  }
  function scheduleUndoExpiry() {
    clearUndoExpiry();
    const offer = pendingUndo;
    if (!offer || hostAction || menu || !current() || undoHovered || undoHost.contains(doc.activeElement)) return;
    undoExpiryTimer = win?.setTimeout(() => {
      undoExpiryTimer = undefined;
      if (pendingUndo !== offer || !current()) return;
      pendingUndo = null; renderUndoOffer();
    }, undoLifetimeMs);
  }
  function setUndoOffer(offer: HomeLibraryUndoOffer) {
    clearUndoExpiry(); pendingUndo = offer; renderUndoOffer(); scheduleUndoExpiry();
  }
  function header(title: string, home = false) {
    const node = make("header", "obe-home-library-header", page);
    if (!home) button(node, text("Back to home"), "home", "arrow-left", "back");
    const heading = make("h1", home ? "" : "obe-home-library-visually-hidden", node, title); heading.tabIndex = -1;
    const actions = make("div", "obe-home-library-header-actions", node);
    const search = button(actions, text("Search library"), "open-search", "search", home ? "home-search" : "library-search");
    search.setAttribute("aria-haspopup", "dialog"); search.setAttribute("aria-expanded", "false");
    const trigger = button(actions, text("Library actions"), "page-menu", "plus", "library-actions");
    trigger.setAttribute("aria-haspopup", "menu"); trigger.setAttribute("aria-expanded", "false");
  }
  function libraryHeader() {
    const node = make("header", "obe-home-library-header obe-home-library-list-toolbar", page);
    button(node, text("Back to home"), "home", "arrow-left", "back");
    const heading = make("h1", "obe-home-library-visually-hidden", node, text("Library")); heading.tabIndex = -1;
    const count = make("div", "obe-home-library-toolbar-count", node); count.dataset.libraryCount = "true";
    renderLibraryToolbarCount(count);
    const actions = make("div", "obe-home-library-header-actions obe-home-library-tools", node);
    const search = button(actions, text("Search library"), "open-search", "search", "library-search");
    search.setAttribute("aria-haspopup", "dialog"); search.setAttribute("aria-expanded", "false");
    const display = button(actions, text("Display settings"), "display-menu", "list-sort-descending", "display-management");
    display.setAttribute("aria-label", text("Display settings")); display.title = text("Display settings");
    display.setAttribute("aria-haspopup", "menu"); display.setAttribute("aria-expanded", "false");
    const filter = button(actions, text("Filter"), "filter-menu", "sliders-horizontal", "filters");
    filter.setAttribute("aria-haspopup", "menu"); filter.setAttribute("aria-expanded", "false");
    filter.dataset.active = String(activeFilterCount() > 0);
    const badge = make("span", "obe-home-library-filter-count", filter, String(activeFilterCount()));
    badge.setAttribute("aria-hidden", "true"); badge.hidden = activeFilterCount() === 0;
    const plus = button(actions, text("Library actions"), "page-menu", "plus", "library-actions");
    plus.setAttribute("aria-haspopup", "menu"); plus.setAttribute("aria-expanded", "false");
  }
  function managementHeader() {
    const node = make("header", "obe-home-library-header obe-home-library-management-header", page);
    button(node, text(session.route === "home" ? "Back to home" : "Back to library"), "close-removed-management", "arrow-left", "manage-removed-back");
    const heading = make("h1", "", node, text("Removed books and saved records")); heading.tabIndex = -1;
    const actions = make("div", "obe-home-library-header-actions", node);
    if (options.scanNotImported) {
      const refresh = button(actions, text("Refresh list"), "refresh-not-imported", "refresh-cw", "manage-refresh");
      refresh.setAttribute("aria-busy", String(notImportedState === "loading"));
      refresh.disabled = notImportedState === "loading" || Boolean(notImportedAction);
    }
  }
  function shelf(parent: HTMLElement, key: string, title: string, books: readonly HomeLibraryBook[], kind: "continue" | "wish" | "history") {
    if (!books.length) return;
    const section = make("section", "obe-home-library-section", parent);
    const heading = make("h2", "obe-home-library-section-heading", section);
    const link = button(heading, title, "collection", undefined, `all:${key}`, true);
    link.dataset.collection = key; icon(link, "chevron-right");
    const track = make("div", `obe-home-library-shelf obe-home-library-${kind}-shelf`, section); track.dataset.shelf = key;
    for (const book of books) card(track, book, kind);
  }
  function homeView() {
    header(text("Home"), true);
    const groups = groupHomeLibraryBooks(firstRead ? [] : registeredBooks, locale);
    const count = firstRead ? "" : countLabel("active", true);
    const entry = button(page, firstRead ? text("My library") : text("My library: {0}", count), "library", undefined, "library-entry");
    entry.className = "obe-home-library-entry"; entry.replaceChildren();
    const stack = make("span", "obe-home-library-cover-stack", entry);
    for (const book of groups.books.slice(0, 3)) cover(stack, book);
    if (!groups.books.length) icon(stack, "book-open");
    const label = make("span", "obe-home-library-entry-label", entry);
    make("strong", "", label, text("My library"));
    if (firstRead) {
      // This is the same Home shell, but there is not yet a destination for
      // Library, search or +. Do not turn an unresolved registry into “0 books”.
      entry.disabled = true;
      for (const control of Array.from(page.querySelectorAll<HTMLButtonElement>(".obe-home-library-header button"))) control.disabled = true;
      page.append(firstRead);
      return;
    }
    make("span", "obe-home-library-count", label, count); icon(entry, "chevron-right");
    notifications(page, false);
    // A cold registry cannot tell us whether the first shelf uses portrait or
    // landscape cards. Keep Home usable and mount the shelf block once its type
    // is known; do not move lower actions underneath a provisional shelf.
    const hasKnownShelf = groups.continuation.length || groups.wantedShelf.length || groups.completedShelf.length;
    if ((snapshot.status === "loading" && !snapshot.books.length) || (groups.pending && !hasKnownShelf)) {
      const status = make("span", "obe-home-library-visually-hidden", page, text("Library is still being checked"));
      status.setAttribute("role", "status");
      return true;
    }
    if (!groups.books.length) {
      const hasRemoved = registeredBooks.some(book => homeLibraryMembership(book) === "removed");
      if (hasRemoved) statePanel(page, text("Your library is empty"), text("Open removed books and saved records in the library."));
      else if (groups.incomplete) statePanel(page, text("Reading state unavailable"), text("Some books could not be grouped. Your books and notes have not changed."));
      else emptyOrPending(page);
      return false;
    }
    shelf(page, "reading", text("Continue reading"), groups.continuation, "continue");
    if (!groups.continuation.length && !groups.wantedShelf.length) shelf(page, "recent", text("Recently added"), groups.recent, "wish");
    const stats = snapshot.stats;
    if (stats?.status === "ready" && options.onOpenStats) {
      const scope = text(stats.value.scope === "shared" ? "Synced statistics" : "This device");
      const summary = button(page, stats.value.enabled
        ? text(
          stats.value.weekDays === 1 ? "Today {0} · {1} day this week" : "Today {0} · {1} days this week",
          homeLibraryDuration(stats.value.todaySeconds, text),
          stats.value.weekDays,
        )
        : text(stats.value.scope === "shared" ? "Reading statistics · Synced statistics" : "Reading statistics · This device"),
      "stats", "clock-3", "stats", true);
      summary.className = "obe-home-library-stats-summary";
      if (stats.value.enabled) {
        summary.setAttribute("aria-label", `${summary.getAttribute("aria-label")} · ${scope}`);
        make("span", "obe-home-library-device", summary, scope);
        if (stats.value.unsaved) make("span", "obe-home-library-unsaved", summary, text("Statistics not yet saved"));
      }
    }
    shelf(page, "wanted", text("Reading wishlist"), groups.wantedShelf, "wish");
    shelf(page, "completed", text("Completed"), groups.completedShelf, "history");
    if (groups.incomplete && !groups.pending && !groups.continuation.length && !groups.recent.length
      && !groups.wantedShelf.length && !groups.completedShelf.length) {
      statePanel(page, text("Reading state unavailable"), text("Some books could not be grouped. Your books and notes have not changed."));
    }
    return snapshot.status === "loading" || groups.pending;
  }
  function emptyOrPending(parent: HTMLElement) {
    if (snapshot.status === "ready" && !snapshot.partial) statePanel(parent, text("Start with your first book"), text("Import a book to keep reading and notes in your workspace."), "import");
    else if (snapshot.status === "loading") {
      const skeleton = make("div", "obe-home-library-skeleton", parent); skeleton.setAttribute("aria-hidden", "true");
      for (let i = 0; i < 3; i++) make("div", "obe-home-library-skeleton-row", skeleton);
    } else if (snapshot.status !== "error") statePanel(parent, text("Library is still being checked"), text("Partial results are not an empty library."));
  }
  const statusSummaryLabels: Record<HomeLibraryStatus, string> = { all: "All", reading: "Currently reading books", wanted: "Want to read", completed: "Completed" };
  const sortLabels: Record<HomeLibrarySort, string> = { recent: "Recently read", added: "Recently added", title: "Title" };
  function activeFilterCount(): number {
    return Number(session.status !== "all") + Number(session.withNotes) + Number(session.missingSource);
  }
  function removedManagementView() {
    managementHeader();
    const panel = make("div", "obe-home-library-panel obe-home-library-management-view", page);
    const content = make("div", "obe-home-library-removed-content", panel);
    notImportedView(content, true);
  }
  function libraryView(previous?: Map<string, LibraryCard>) {
    libraryHeader();
    const panel = make("div", "obe-home-library-panel", page);
    notifications(panel);
    results = make("div", "obe-home-library-results", panel); renderResults(previous);
  }
  function selection(withNotes = session.withNotes) {
    return select({ ...session, query: "", withNotes });
  }
  function requestNoteSummaries(books: readonly HomeLibraryBook[]) {
    const ids = books.filter(book => book.notes.status === "unknown").map(book => book.bookId);
    if (ids.length) options.onNeedNoteSummaries?.(ids);
  }
  function searchSelection() {
    return select({ ...session, membership: "active", status: "all", withNotes: false, missingSource: false });
  }
  function select(query: Parameters<typeof selectHomeLibraryBooks>[1]) {
    const key = JSON.stringify([query.query, query.membership, query.status, query.sort, query.withNotes, query.missingSource]);
    let result = selections.get(key);
    if (!result) {
      result = selectHomeLibraryBooks(registeredBooks, query, locale);
      if (selections.size === 3) {
        const oldest = selections.keys().next();
        if (!oldest.done) selections.delete(oldest.value);
      }
      selections.set(key, result);
    }
    return result;
  }
  function commitSearchQuery(value: string) {
    session.query = value; searchLimit = initialBatchSize;
    capture();
    if (searchState) renderSearchResults();
    options.onSessionChange?.(structuredClone(session));
    if (notImportedRefreshAfterSearch && notImportedActive) {
      notImportedRefreshAfterSearch = false; scheduleNotImportedRefresh();
    }
  }
  function renderSearchResults() {
    syncSearchLabels();
    const top = searchResults.scrollTop, focusedKey = searchHost.contains(doc.activeElement)
      ? (doc.activeElement as HTMLElement).dataset.focus || null : null;
    releaseSearchCovers(); searchResults.replaceChildren();
    searchPanel.setAttribute("aria-busy", String(snapshot.status === "loading"));
    const hasInput = Boolean(searchInput.value), hasQuery = Boolean(searchInput.value.trim());
    searchClear.hidden = !hasInput; searchClear.disabled = !hasInput;
    const selected = searchSelection(), incomplete = Boolean(snapshot.partial || selected.unknownCount);
    searchStatus.textContent = hasQuery
      ? text(selected.books.length === 1 ? "{0} matching book{1}" : "{0} matching books{1}", countFormat.format(selected.books.length), incomplete ? text(" · partial results") : "")
      : "";
    if (snapshot.status === "loading" && !snapshot.books.length) {
      make("p", "obe-home-library-search-empty", searchResults, text("Loading library…"));
    } else if (!hasQuery) {
      make("p", "obe-home-library-search-empty", searchResults, text("Search your library"));
    } else if (!selected.books.length) {
      make("p", "obe-home-library-search-empty", searchResults, text("No matching books"));
    } else {
      const list = make("div", "obe-home-library-search-result-list", searchResults);
      for (const book of selected.books.slice(0, searchLimit)) {
        const result = button(list, text("Read {0}", book.title), "search-result", undefined, `search-result:${book.bookId}`, true);
        result.className = "obe-home-library-search-result"; result.dataset.book = book.bookId;
        result.replaceChildren();
        cover(result, book, searchCoverCleanups).classList.add("obe-home-library-search-result-cover");
        const copy = make("span", "obe-home-library-search-result-copy", result);
        make("span", "obe-home-library-book-title", copy, book.title);
        if (book.authors.length) make("span", "obe-home-library-book-author", copy, book.authors.join(", "));
        const identity = identityLabel(book);
        if (identity) { make("span", "obe-home-library-book-identity", copy, identity); result.setAttribute("aria-label", `${text("Read {0}", book.title)} — ${identity}`); }
        icon(result, "chevron-right");
      }
      if (selected.books.length > searchLimit) {
        const more = button(searchResults, text("Show more books ({0} of {1})", countFormat.format(Math.min(searchLimit, selected.books.length)), countFormat.format(selected.books.length)),
          "search-more-results", undefined, "search-more-results", true);
        more.classList.add("obe-home-library-secondary");
      }
    }
    searchResults.scrollTop = top;
    if (focusedKey && searchState && doc.activeElement !== byFocus(focusedKey)) {
      if (!focusKey(focusedKey)) searchInput.focus({ preventScroll: true });
      else if (focusedKey.startsWith("search-result:")) {
        const restored = byFocus(focusedKey);
        if (restored) revealSearchResult(restored);
      }
    }
  }
  function libraryToolbarSummary() {
    const filtered = Boolean(session.status !== "all" || session.withNotes || session.missingSource);
    const selected = selection(), incomplete = Boolean(snapshot.partial || selected.unknownCount);
    const conditions: string[] = [];
    if (session.status !== "all") conditions.push(text(statusSummaryLabels[session.status]));
    const extras = ([[session.withNotes, "With notes"], [session.missingSource, "Original unavailable"]] as const)
      .filter(([active]) => active).map(([, label]) => text(label));
    if (extras.length === 1) conditions.push(extras[0]);
    else if (extras.length > 1) conditions.push(text("{0} filters", extras.length));
    const condition = conditions.join(" · ");
    const count = snapshot.status !== "ready" || !filtered ? countLabel(session.membership)
      : text(selected.books.length === 1 ? "{0} book{1}" : "{0} books{1}", countFormat.format(selected.books.length), incomplete ? text(" · partial results") : "");
    const registered = registeredBooks.filter(book => homeLibraryMembership(book) === session.membership).length;
    const compactCount = filtered ? selected.books.length : registered;
    const shortCount = snapshot.status !== "ready" ? text("—")
      : compactCount === 1 && !(snapshot.partial || incomplete)
        ? text("{0} book", compactCount)
        : text("{0} books", `${countFormat.format(compactCount)}${snapshot.partial || incomplete ? "+" : ""}`);
    return { condition, count, full: condition ? text("{0} · {1}", condition, count) : count, shortCount };
  }
  function renderLibraryToolbarCount(node: HTMLElement) {
    const summary = libraryToolbarSummary(); node.replaceChildren();
    const condition = make("span", "obe-home-library-toolbar-condition", node, summary.condition);
    condition.hidden = !summary.condition;
    make("span", "obe-home-library-toolbar-count-full", node, summary.count);
    const compact = make("span", "obe-home-library-toolbar-count-compact", node, summary.shortCount);
    compact.setAttribute("aria-hidden", "true");
    node.title = summary.full; node.setAttribute("aria-label", summary.full); node.setAttribute("aria-live", "polite");
    node.dataset.filtered = String(Boolean(summary.condition));
  }
  function refreshToolbarCount() {
    const node = scroll.querySelector<HTMLElement>("[data-library-count]");
    if (node) renderLibraryToolbarCount(node);
    const filter = scroll.querySelector<HTMLButtonElement>('[data-action="filter-menu"]');
    if (filter) {
      const count = activeFilterCount(), badge = filter.querySelector<HTMLElement>(".obe-home-library-filter-count");
      filter.dataset.active = String(count > 0);
      if (badge) { badge.textContent = String(count); badge.hidden = count === 0; }
    }
  }
  function renderResults(previous?: Map<string, LibraryCard>) {
    if (!results) return;
    listedBatch = null;
    results.replaceChildren();
    if (session.membership === "active" && snapshot.status === "ready" && !snapshot.partial
      && session.status === "all" && !session.withNotes && !session.missingSource
      && registeredBooks.some(book => homeLibraryMembership(book) === "removed")
      && registeredBooks.every(book => homeLibraryMembership(book) === "removed")) {
      statePanel(results, text("Your library is empty"), text("Open removed books and saved records in the library.")); return;
    }
    if (!snapshot.books.length) { emptyOrPending(results); return; }
    // Before applying the notes filter, request just the books that match its
    // other conditions. Filtering must not be limited to the mounted page.
    if (session.withNotes && options.onNeedNoteSummaries) requestNoteSummaries(selection(false).books);
    const selected = selection(), incomplete = Boolean(snapshot.partial || selected.unknownCount);
    if (incomplete) make("p", "obe-home-library-notice", results, text("Partial results: some matching states are not yet available."));
    if (!selected.books.length) {
      const hasFilters = session.status !== "all" || session.withNotes || session.missingSource;
      statePanel(results, text(incomplete ? "Matching books are still being checked" : "No matching books"),
        text("Try another search or clear filters to browse more books."), hasFilters ? "clear" : undefined); return;
    }
    const anchor = session.library.anchor;
    if (anchor) {
      const at = selected.books.findIndex(book => book.bookId === anchor.bookId); if (at >= 0) limit = Math.max(limit, at + 1);
    }
    const list = make("div", `obe-home-library-${session.mode === "grid" ? "grid" : "list"}`, results);
    const shown = selected.books.slice(0, limit);
    for (const book of shown) card(list, book, session.mode, previous);
    if (!session.withNotes && session.mode === "list") requestNoteSummaries(shown);
    if (selected.books.length > limit) {
      const more = button(results, moreBooksLabel(shown.length, selected.books.length), "more-results", undefined, "more-results", true);
      listedBatch = { list, books: selected.books, shown: shown.length, more };
    }
    resize();
  }
  function moreBooksLabel(shown: number, total: number) {
    return text("Show more books ({0} of {1})", shown, total);
  }
  function appendLibraryResults() {
    const batch = listedBatch;
    if (!batch) return;
    const position = capturePosition(), nextBook = batch.books[batch.shown];
    session.library = position;
    limit += Math.max(1, Math.floor(options.batchSize || 60));
    const shown = Math.min(limit, batch.books.length);
    for (const book of batch.books.slice(batch.shown, shown)) card(batch.list, book, session.mode);
    batch.shown = shown;
    if (shown < batch.books.length) {
      const label = moreBooksLabel(shown, batch.books.length);
      batch.more.title = label;
      batch.more.setAttribute("aria-label", label);
      const caption = batch.more.querySelector(".obe-home-library-button-label");
      if (caption) caption.textContent = label;
    } else {
      batch.more.remove();
      listedBatch = null;
    }
    if (!session.withNotes && session.mode === "list") requestNoteSummaries(batch.books.slice(0, shown));
    resize();
    restorePosition(position);
    const matched = batch.books.length;
    live.textContent = text(matched === 1 ? "{0} matching book" : "{0} matching books", matched);
    options.onSessionChange?.(structuredClone(session));
    if (!focusKey("more-results") && nextBook) focusKey(`read:${nextBook.bookId}`);
  }
  function clearNotImportedRefreshTimer() {
    if (notImportedRefreshTimer !== undefined) win?.clearTimeout(notImportedRefreshTimer);
    notImportedRefreshTimer = undefined;
  }
  function cancelNotImportedScan() {
    notImportedScanRevision++;
    notImportedScanController?.abort(); notImportedScanController = null;
  }
  function clearNotImportedWork() {
    clearNotImportedRefreshTimer(); cancelNotImportedScan();
    notImportedAction?.controller.abort(); notImportedAction = null;
    pendingNotImportedRefresh = false;
  }
  function scanStillOwned(owner: { controller: AbortController; revision: number; epoch: number }) {
    return current() && notImportedActive && !owner.controller.signal.aborted && owner.revision === notImportedScanRevision
      && owner.epoch === epoch && notImportedScanController === owner.controller;
  }
  function canStartNotImportedImport() {
    // An in-flight background read does not invalidate the last complete candidate; every write still preflights fresh.
    return notImportedResult?.status === "complete"
      && (notImportedState === "ready" || notImportedState === "loading" && Boolean(notImportedScanController));
  }
  function runNotImportedScan() {
    if (!current() || !notImportedActive || !options.scanNotImported || notImportedScanController || notImportedAction) return;
    if (session.route === "library" && (composing || queryTimer !== undefined)) { notImportedRefreshAfterSearch = true; return; }
    clearNotImportedRefreshTimer();
    if (notImportedAction) { pendingNotImportedRefresh = true; return; }
    if ((menu ?? hiddenNativeMenu)?.candidate) closeMenu(); // Retire the exact row and paths the open menu represents.
    if (notImportedResult) notImportedPosition = capturePosition();
    cancelNotImportedScan();
    const controller = new AbortController(), owner = { controller, revision: notImportedScanRevision, epoch };
    // Keep the last confirmed rows visible while checking the next Vault snapshot.
    // A click still uses the host's fresh Book and file preconditions, not the scan as write authority.
    notImportedScanController = controller; notImportedState = "loading"; notImportedError = "";
    const focused = scroll.contains(doc.activeElement) && ownsPassiveFocus();
    render(notImportedPosition, focused);
    void Promise.resolve().then(() => options.scanNotImported!(controller.signal)).then(result => {
      if (!scanStillOwned(owner)) return;
      if (!result || !Array.isArray(result.rows) || !Array.isArray(result.issues)
        || !["complete", "partial", "cancelled"].includes(result.status)) throw new Error("Invalid candidate scan result");
      if ((menu ?? hiddenNativeMenu)?.candidate) closeMenu(); // A menu opened during the background scan owns the previous rows.
      if (result.status === "cancelled") {
        notImportedState = "error"; notImportedError = text("Candidate scan was cancelled. Refresh the list to try again.");
        notImportedResult = null;
      } else {
        const next = structuredClone(result);
        if (next.status === "complete") reconcileNotImportedSources(next);
        notImportedState = "ready"; notImportedResult = next;
      }
      notImportedScanController = null;
      render(notImportedPosition, ownsPassiveFocus());
    }).catch(error => {
      if (!scanStillOwned(owner)) return;
      if ((menu ?? hiddenNativeMenu)?.candidate) closeMenu();
      notImportedScanController = null; notImportedState = "error"; notImportedResult = null;
      notImportedError = text("Could not scan book files: {0}", errorMessage(error));
      render(notImportedPosition, ownsPassiveFocus());
    });
  }
  function scheduleNotImportedRefresh() {
    if (!current() || !notImportedActive) return;
    if (session.route === "library" && (composing || queryTimer !== undefined)) { notImportedRefreshAfterSearch = true; return; }
    if (notImportedAction) { pendingNotImportedRefresh = true; return; }
    // A newer Vault/registry invalidation retires only the in-flight read, not the
    // published rows. Do not publish its cancellation as an intermediate error.
    if (notImportedScanController) cancelNotImportedScan();
    clearNotImportedRefreshTimer();
    if (!win) { runNotImportedScan(); return; }
    notImportedRefreshTimer = win.setTimeout(() => { notImportedRefreshTimer = undefined; runNotImportedScan(); }, 160);
  }
  function candidateActionRow(row: HomeLibraryNotImportedViewRow): HomeLibraryNotImportedActionRow {
    return row.actionRow;
  }
  function selectedNotImportedPath(row: HomeLibraryNotImportedViewRow): string | undefined {
    if (row.actionRow.kind !== "file") return undefined;
    return resolveHomeLibrarySource(row.actionRow, notImportedSourcePaths.get(row.key), notImportedSourceNeedsReview.has(row.key));
  }
  function sameSourceEvidence(left: HomeLibrarySourceSnapshot, right: HomeLibrarySourceSnapshot): boolean {
    const samePaths = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(path => b.includes(path));
    return samePaths(left.paths, right.paths) && samePaths(left.currentWorkspaceLibraryPaths, right.currentWorkspaceLibraryPaths);
  }
  function setNotImportedSourceError(row: HomeLibraryNotImportedActionRow, message: string, failedPath?: string) {
    if (row.kind !== "file") return;
    notImportedSourceErrors.set(row.key, message);
    notImportedSourceErrorSnapshots.set(row.key, snapshotHomeLibrarySource(row, failedPath));
  }
  function clearNotImportedSourceError(key: string) {
    notImportedSourceErrors.delete(key); notImportedSourceErrorSnapshots.delete(key);
  }
  function reconcileNotImportedSources(result: NotImportedScanResult, skipKey?: string) {
    const rows = notImportedRows(result, notImportedCompletedKeys).filter(row => row.kind === "file");
    const valid = new Set(rows.map(row => row.key));
    for (const map of [notImportedSourcePaths, notImportedSourceSnapshots, notImportedSourceErrors, notImportedSourceErrorSnapshots]) {
      for (const key of [...map.keys()]) if (!valid.has(key)) map.delete(key);
    }
    for (const key of [...notImportedSourceNeedsReview]) if (!valid.has(key)) notImportedSourceNeedsReview.delete(key);
    for (const row of rows) {
      if (row.kind !== "file" || row.key === skipKey) continue;
      const currentEvidence = snapshotHomeLibrarySource(row.actionRow);
      if (notImportedSourceNeedsReview.has(row.key)) {
        const errorEvidence = notImportedSourceErrorSnapshots.get(row.key);
        if (errorEvidence && !sameSourceEvidence(errorEvidence, currentEvidence)) clearNotImportedSourceError(row.key);
        notImportedSourceSnapshots.set(row.key, currentEvidence);
        continue;
      }
      const previous = notImportedSourceSnapshots.get(row.key);
      if (!previous) {
        const path = resolveHomeLibrarySource(row.actionRow);
        if (path) notImportedSourcePaths.set(row.key, path);
        notImportedSourceSnapshots.set(row.key, snapshotHomeLibrarySource(row.actionRow, path));
        continue;
      }
      const checked = revalidateHomeLibrarySource(row.actionRow, previous);
      if (checked.kind === "changed") {
        notImportedSourcePaths.delete(row.key); notImportedSourceNeedsReview.add(row.key);
        if (previous.path) setNotImportedSourceError(row.actionRow, text("The selected source is no longer available. Choose a current path."), previous.path);
        else {
          const errorEvidence = notImportedSourceErrorSnapshots.get(row.key);
          if (errorEvidence && !sameSourceEvidence(errorEvidence, currentEvidence)) clearNotImportedSourceError(row.key);
        }
        notImportedSourceSnapshots.set(row.key, currentEvidence);
      } else if (checked.kind === "missing") {
        notImportedSourcePaths.delete(row.key); notImportedSourceSnapshots.set(row.key, currentEvidence);
      } else {
        notImportedSourcePaths.set(row.key, checked.path);
        notImportedSourceSnapshots.set(row.key, snapshotHomeLibrarySource(row.actionRow, checked.path));
        clearNotImportedSourceError(row.key);
      }
    }
  }
  async function runNotImportedAction(action: "import" | "delete-file" | "delete-records", row: HomeLibraryNotImportedActionRow, path?: string) {
    const callback = action === "delete-file" ? (row.kind === "file" && path && row.deletablePaths?.includes(path) && options.onDeleteNotImportedFile
      ? (item: HomeLibraryNotImportedActionRow, signal: AbortSignal) => options.onDeleteNotImportedFile!(item, path, signal) : undefined)
      : action === "delete-records" ? (hasMissingRegisteredOriginal(row) ? options.onDeleteNotImportedRecords : undefined)
      : undefined;
    if ((action === "import" ? !options.onImportNotImported : !callback) || !current() || !notImportedActive || notImportedAction) return;
    if (action === "import" && !canStartNotImportedImport()) return;
    const sourceSnapshot = action === "import" && row.kind === "file"
      ? notImportedSourceSnapshots.get(row.key) || snapshotHomeLibrarySource(row,
        resolveHomeLibrarySource(row, path || notImportedSourcePaths.get(row.key), notImportedSourceNeedsReview.has(row.key)))
      : undefined;
    notImportedPosition = capturePosition();
    cancelNotImportedScan(); clearNotImportedRefreshTimer();
    const controller = new AbortController(), owner = { controller, epoch };
    notImportedAction = owner; notImportedActionError = ""; pendingNotImportedRefresh = false;
    let sourceFocusKey: string | null = null, dispatchStarted = false, preflightRejected = false;
    let dispatchRow = row, dispatchPath = path;
    const focused = ownsPassiveFocus(); render(notImportedPosition, focused);
    try {
      if (action === "import") {
        const fresh = await options.scanNotImported!(controller.signal, true);
        if (notImportedAction !== owner || !current() || owner.epoch !== epoch || controller.signal.aborted) return;
        if (!fresh || !Array.isArray(fresh.rows) || !Array.isArray(fresh.issues)
          || !["complete", "partial", "cancelled"].includes(fresh.status)) {
          notImportedActionError = text("Could not verify selected files. Refresh the list before importing."); preflightRejected = true; return;
        }
        if (fresh.importDirectoryIssue) {
          const next = structuredClone(fresh);
          if (next.status === "complete") reconcileNotImportedSources(next);
          notImportedResult = next; notImportedState = next.status === "cancelled" ? "error" : "ready";
          notImportedActionError = homeLibraryImportDirectoryIssueText(fresh.importDirectoryIssue, text); preflightRejected = true; return;
        }
        if (fresh.status !== "complete") {
          notImportedResult = structuredClone(fresh); notImportedState = fresh.status === "cancelled" ? "error" : "ready";
          notImportedActionError = text("Could not verify selected files. Refresh the list before importing."); preflightRejected = true; return;
        }
        const freshRows = notImportedRows(fresh, notImportedCompletedKeys);
        const freshRow = freshRows.find(item => item.key === row.key && item.kind === row.kind);
        if (!freshRow) {
          reconcileNotImportedSources(fresh); notImportedResult = structuredClone(fresh); notImportedState = "ready";
          notImportedActionError = text("Some selected files are no longer available. The list was refreshed."); preflightRejected = true; return;
        }
        reconcileNotImportedSources(fresh, row.kind === "file" ? row.key : undefined);
        notImportedResult = structuredClone(fresh); notImportedState = "ready"; notImportedError = "";
        dispatchRow = freshRow.actionRow;
        if (row.kind === "file" && freshRow.actionRow.kind === "file" && sourceSnapshot) {
          const source = revalidateHomeLibrarySource(freshRow.actionRow, sourceSnapshot, notImportedSourceNeedsReview.has(row.key));
          if (source.kind === "changed") {
            notImportedSourcePaths.delete(row.key); notImportedSourceNeedsReview.add(row.key);
            setNotImportedSourceError(freshRow.actionRow, text("The selected source is no longer available. Choose a current path."), sourceSnapshot.path);
            notImportedSourceSnapshots.set(row.key, snapshotHomeLibrarySource(freshRow.actionRow));
            sourceFocusKey = row.key; preflightRejected = true; return;
          }
          if (source.kind === "missing") {
            const errorEvidence = notImportedSourceErrorSnapshots.get(row.key);
            const errorStillMatchesRow = notImportedSourceErrors.has(row.key) && errorEvidence
              && sameSourceEvidence(errorEvidence, snapshotHomeLibrarySource(freshRow.actionRow));
            if (!notImportedSourceNeedsReview.has(row.key) || !errorStillMatchesRow)
              setNotImportedSourceError(freshRow.actionRow, text("Choose a source file before importing."));
            sourceFocusKey = row.key; preflightRejected = true; return;
          }
          dispatchPath = source.path;
          notImportedSourcePaths.set(row.key, source.path);
          notImportedSourceSnapshots.set(row.key, snapshotHomeLibrarySource(freshRow.actionRow, source.path));
          notImportedSourceNeedsReview.delete(row.key); clearNotImportedSourceError(row.key);
        }
        dispatchStarted = true;
        const outcome = await options.onImportNotImported!(dispatchRow, controller.signal, dispatchPath);
        if (outcome === false) notImportedActionError = text("Import cancelled.");
        else if (outcome !== true) throw new Error(text("Could not verify the operation result."));
        else {
          notImportedCompletedKeys.add(row.key); notImportedSourcePaths.delete(row.key);
          notImportedSourceSnapshots.delete(row.key); notImportedSourceNeedsReview.delete(row.key); clearNotImportedSourceError(row.key);
        }
      } else {
        dispatchStarted = true;
        await callback!(row, controller.signal);
      }
    } catch (error) {
      if (notImportedAction === owner && current() && owner.epoch === epoch && !controller.signal.aborted) {
        if (!dispatchStarted) preflightRejected = true;
        const directoryIssue = homeLibraryImportDirectoryIssueFrom(error);
        notImportedActionError = directoryIssue
          ? error instanceof Error ? error.message : homeLibraryImportDirectoryIssueText(directoryIssue, text)
          : dispatchStarted ? text("Action failed: {0}", errorMessage(error))
            : text("Could not verify selected files. Refresh the list before importing.");
      }
    } finally {
      if (notImportedAction === owner) {
        notImportedAction = null;
        if (current() && notImportedActive && owner.epoch === epoch) {
          const shouldRefresh = pendingNotImportedRefresh || !controller.signal.aborted && !preflightRejected;
          pendingNotImportedRefresh = false;
          render(notImportedPosition, ownsPassiveFocus());
          if (sourceFocusKey) {
            const focusKey = `source:${sourceFocusKey}`;
            Array.from(scroll.querySelectorAll<HTMLElement>("[data-focus]"))
              .find(node => node.dataset.focus === focusKey)?.focus({ preventScroll: false });
          }
          if (shouldRefresh) scheduleNotImportedRefresh();
        }
      }
    }
  }
  async function runNotImportedRecords(bookId: string) {
    if (!current() || !notImportedActive || notImportedAction || hostAction) return;
    if (options.onViewNotImportedRecords) {
      notImportedPosition = capturePosition(); cancelNotImportedScan(); clearNotImportedRefreshTimer();
      const controller = new AbortController(), owner = { controller, epoch };
      notImportedAction = owner; notImportedActionError = ""; pendingNotImportedRefresh = false;
      render(notImportedPosition, ownsPassiveFocus());
      try { await options.onViewNotImportedRecords(bookId, controller.signal); }
      catch (error) {
        if (notImportedAction === owner && current() && owner.epoch === epoch && !controller.signal.aborted)
          notImportedActionError = text("Action failed: {0}", errorMessage(error));
      } finally {
        if (notImportedAction === owner) {
          notImportedAction = null;
          if (current() && notImportedActive && owner.epoch === epoch) {
            const shouldRefresh = pendingNotImportedRefresh || !controller.signal.aborted;
            pendingNotImportedRefresh = false; render(notImportedPosition, ownsPassiveFocus());
            if (shouldRefresh) scheduleNotImportedRefresh();
          }
        }
      }
    } else if (options.onOpenReview) {
      void invokeHost(() => options.onOpenReview!(bookId, context()));
    }
  }
  function renderSnapshotRemovedRecords(panel: HTMLElement) {
    const books = removedBooks();
    if (!books.length) {
      make("p", "obe-home-library-state", panel, text("There are no items in this list yet.")); return;
    }
    const list = make("div", "obe-home-library-removed-record-list", panel);
    for (const book of books) {
      const item = make("article", "obe-home-library-removed-record", list); item.dataset.bookId = book.bookId;
      const head = make("div", "obe-home-library-removed-record-heading", item);
      make("h3", "", head, book.title);
      if (book.source.status === "ready") make("span", "obe-home-library-candidate-kind", head,
        text(book.source.value === "available" ? "EPUB file found" : book.source.value === "missing" ? "Original missing" : "Original changed"));
      more(item, book);
      if (options.onViewNotImportedRecords || options.onOpenReview) {
        const actions = make("div", "obe-home-library-candidate-actions", item);
        const view = button(actions, text("View records"), "view-removed-record", "notebook-pen", `removed-view:${book.bookId}`, true);
        view.setAttribute("aria-label", text("View saved reading records for {0}", book.title)); view.dataset.book = book.bookId;
      }
    }
  }
  function notImportedView(panel: HTMLElement, headerRefresh = false) {
    if (!options.scanNotImported) { renderSnapshotRemovedRecords(panel); return; }
    make("p", "obe-home-library-candidate-intro", panel, text("Files and saved records found outside the active library."));
    if (!headerRefresh) {
      const refresh = button(panel, text("Refresh list"), "refresh-not-imported", "refresh-cw", "refresh-not-imported", true);
      refresh.disabled = notImportedState === "loading" || Boolean(notImportedAction);
      refresh.classList.add("obe-home-library-secondary");
    }
    notifications(panel);
    if (notImportedState === "idle" || notImportedState === "loading") {
      const status = make("p", "obe-home-library-notice", panel, text("Scanning book files…")); status.setAttribute("role", "status");
      if (!notImportedResult) { const skeleton = make("div", "obe-home-library-skeleton", panel); skeleton.setAttribute("aria-hidden", "true");
        for (let i = 0; i < 2; i++) make("div", "obe-home-library-skeleton-row", skeleton); }
    }
    if (notImportedState === "error") {
      const message = make("p", "obe-home-library-error", panel, notImportedError || text("Could not scan book files.")); message.setAttribute("role", "alert");
      if (!headerRefresh) button(panel, text("Retry"), "refresh-not-imported", undefined, "retry-not-imported", true).classList.add("obe-home-library-secondary");
    }
    if (notImportedActionError) { const error = make("p", "obe-home-library-error", panel, notImportedActionError); error.setAttribute("role", "alert"); }
    const result = notImportedResult;
    if (result?.importDirectoryIssue) {
      const blocked = make("p", "obe-home-library-error", panel, homeLibraryImportDirectoryIssueText(result.importDirectoryIssue, text));
      blocked.setAttribute("role", "alert");
    }
    if (result?.status === "partial") {
      const partial = make("p", "obe-home-library-notice", panel, text("Partial scan: some files could not be checked."));
      partial.setAttribute("role", "status");
      const issueLabels: Record<NotImportedScanIssueKind, string> = {
        "invalid-request": "The scan request was invalid",
        "invalid-workspace-root": "The workspace folder could not be checked",
        "records-incomplete": "Library records are incomplete",
        "invalid-book": "A library record could not be checked",
        "invalid-index-entry": "A book-file entry could not be checked",
        "unsafe-path": "An unsafe book-file path was skipped",
        "vault-unavailable": "Book files could not be listed",
        "read-failed": "A book file could not be read",
        "invalid-file-bytes": "A file could not be verified",
        "file-changed": "A file changed during the scan",
        "index-changed": "The book-file index changed during the scan",
        "books-changed": "The library changed during the scan",
      };
      if (result.issues.length) {
        const details = make("details", "obe-home-library-candidate-disclosure", panel);
        make("summary", "", details, text("Scan details ({0})", result.issues.length));
        const issues = make("ul", "obe-home-library-candidate-issues", details);
        for (const issue of result.issues) {
          const reason = text(issueLabels[issue.kind]);
          make("li", "", issues, issue.path ? text("Scan issue at {0}: {1}", issue.path, reason) : text("Scan issue: {0}", reason));
        }
      }
    }
    if (result) {
      const rows = notImportedRows(result, notImportedCompletedKeys);
      const records = rows.filter(row => row.kind === "missing");
      const conflicts = rows.filter(row => row.kind === "conflict");
      const files = rows.filter(row => row.kind === "file"
        && (Boolean(row.bookId) || row.actionRow.kind === "file" && (
          Boolean(row.actionRow.deletablePaths?.length && options.onDeleteNotImportedFile)
          || Boolean(hasMissingRegisteredOriginal(row.actionRow) && options.onDeleteNotImportedRecords))));
      const bookFiles = files.filter(row => Boolean(row.bookId));
      const workspaceFiles = files.filter(row => !row.bookId);
      if (!files.length && !records.length && !conflicts.length && !result.importDirectoryIssue) {
        const empty = make("section", "obe-home-library-state", panel);
        make("p", "", empty, text("There are no items in this list yet."));
      }
      const renderFile = (row: HomeLibraryNotImportedViewRow, list: HTMLElement, canImport: boolean) => {
        const index = rows.indexOf(row), item = make("article", "obe-home-library-candidate", list);
        item.dataset.candidateKey = row.key; item.dataset.candidateIndex = String(index);
        if (row.bookId) item.dataset.bookId = row.bookId;
        item.dataset.kind = row.kind;
        const head = make("div", "obe-home-library-candidate-heading", item);
        const mark = make("div", "obe-home-library-candidate-mark", head); icon(mark, "book-open");
        const identity = make("div", "obe-home-library-book-copy", head);
        const registration = row.bookId ? bookById(row.bookId) : undefined;
        const title = registration?.title || row.title;
        make("h2", "", identity, title); make("span", "obe-home-library-candidate-kind", identity, text("EPUB file found"));
        const removed = registration && homeLibraryMembership(registration) === "removed";
        const missingOriginal = hasMissingRegisteredOriginal(row.actionRow);
        if (removed) more(item, registration);
        else if ((missingOriginal && options.onDeleteNotImportedRecords)
          || (row.actionRow.kind === "file" && row.actionRow.deletablePaths?.length && options.onDeleteNotImportedFile)) {
          const trigger = button(item, text("More actions for {0}", title), "candidate-menu", "ellipsis", `candidate-menu:${row.key}`);
          trigger.setAttribute("aria-haspopup", "menu"); trigger.setAttribute("aria-expanded", "false");
        }
        const body = make("div", "obe-home-library-candidate-body", item);
        for (const path of row.paths) make("p", "obe-home-library-candidate-path", body, path);
        if (canImport && (row.paths.length > 1 || notImportedSourceNeedsReview.has(row.key))) {
          if (row.paths.length > 1) make("p", "obe-home-library-candidate-detail", body, text("{0} copies contain the same verified EPUB.", row.paths.length));
          const label = make("label", "obe-home-library-candidate-source-label", body,
            text("Choose a source file for {0}", row.paths[0] || title));
          const source = make("select", "obe-home-library-candidate-source", label);
          source.dataset.sourceChoice = "true"; source.dataset.candidateIndex = String(index); source.dataset.focus = `source:${row.key}`;
          source.setAttribute("aria-label", text("Choose a source file for {0}", title));
          const placeholder = make("option", "", source, text("Choose a source file")); placeholder.value = ""; placeholder.disabled = true;
          for (const path of row.paths) { const option = make("option", "", source, path); option.value = path; }
          source.value = selectedNotImportedPath(row) || ""; source.disabled = Boolean(notImportedAction) || notImportedState !== "ready" || result?.status !== "complete";
          const sourceError = notImportedSourceErrors.get(row.key);
          if (sourceError || !selectedNotImportedPath(row)) {
            const detail = make("p", sourceError ? "obe-home-library-error" : "obe-home-library-candidate-detail", body,
              sourceError || text("Choose a source file before importing."));
            if (sourceError) detail.setAttribute("role", "alert");
          }
        }
        const actions = make("div", "obe-home-library-candidate-actions", item);
        if (canImport && row.bookId && options.onImportNotImported) {
          const label = text(missingOriginal ? "Restore and add to library" : "Put back in library");
          const btn = button(actions, label, "import-not-imported", "plus", `candidate-import:${row.key}`, true);
          btn.setAttribute("aria-label", `${label}: ${title}`); btn.classList.add("obe-home-library-secondary"); btn.dataset.candidateIndex = String(index);
          btn.disabled = Boolean(notImportedAction) || !canStartNotImportedImport();
        }
        if (row.bookId && (options.onViewNotImportedRecords || options.onOpenReview)) {
          const btn = button(actions, text("View records"), "view-not-imported", "notebook-pen", `candidate-view:${row.key}`, true);
          const label = text("View saved reading records for {0}", title); btn.setAttribute("aria-label", label); btn.title = label;
          btn.dataset.candidateIndex = String(index); btn.dataset.candidateBook = row.bookId;
        }
      };
      if (bookFiles.length) {
        const section = make("section", "obe-home-library-removed-book-files", panel);
        make("h2", "", section, text("Files for removed books"));
        make("p", "obe-home-library-result-count", section, text("Candidate files: {0}",bookFiles.length));
        const list = make("div", "obe-home-library-candidates", section);
        bookFiles.forEach(row => renderFile(row, list, true));
      }
      if (workspaceFiles.length) {
        const section = make("section", "obe-home-library-workspace-files", panel);
        make("h2", "", section, text("Workspace files available for deletion"));
        make("p", "obe-home-library-result-count", section, text("Candidate files: {0}",workspaceFiles.length));
        const list = make("div", "obe-home-library-candidates", section);
        workspaceFiles.forEach(row => renderFile(row, list, false));
      }
      if (records.length) {
        const section = make("section", "obe-home-library-removed-records", panel);
        make("h2", "", section, text("Saved records without an EPUB"));
        const list = make("div", "obe-home-library-removed-record-list", section);
        records.forEach(row => {
          const index = rows.indexOf(row), item = make("article", "obe-home-library-removed-record", list);
          item.dataset.recordKey = row.key; item.dataset.candidateIndex = String(index);
          if (row.bookId) item.dataset.bookId = row.bookId;
          const head = make("div", "obe-home-library-removed-record-heading", item);
          const registration = row.bookId ? bookById(row.bookId) : undefined, title = registration?.title || row.title;
          make("h3", "", head, title); make("span", "obe-home-library-candidate-kind", head, text("Original missing"));
          if (registration && homeLibraryMembership(registration) === "removed") more(item, registration);
          const actions = make("div", "obe-home-library-candidate-actions", item);
          if (options.onImportNotImported) {
            const label = text("Restore and add to library"), btn = button(actions, label, "import-not-imported", "plus", `candidate-import:${row.key}`, true);
            btn.setAttribute("aria-label", `${label}: ${title}`); btn.classList.add("obe-home-library-secondary"); btn.dataset.candidateIndex = String(index);
            btn.disabled = Boolean(notImportedAction) || !canStartNotImportedImport();
          }
          if (row.bookId && (options.onViewNotImportedRecords || options.onOpenReview)) {
            const btn = button(actions, text("View records"), "view-not-imported", "notebook-pen", `candidate-view:${row.key}`, true);
            const label = text("View saved reading records for {0}", title); btn.setAttribute("aria-label", label); btn.title = label;
            btn.dataset.candidateIndex = String(index); btn.dataset.candidateBook = row.bookId;
          }
        });
      }
      if (conflicts.length) {
        const section = make("section", "obe-home-library-removed-conflicts", panel);
        const list = make("div", "obe-home-library-candidates", section);
        conflicts.forEach(row => {
          const item = make("article", "obe-home-library-candidate", list);
          item.dataset.kind = "conflict"; item.dataset.conflictKey = row.key;
          const head = make("div", "obe-home-library-candidate-heading", item);
          const mark = make("div", "obe-home-library-candidate-mark", head); icon(mark, "triangle-alert");
          const identity = make("div", "obe-home-library-book-copy", head);
          make("h2", "", identity, row.title);
          make("span", "obe-home-library-candidate-kind", identity, text("Original changed"));
          const body = make("div", "obe-home-library-candidate-body", item);
          for (const path of row.paths) make("p", "obe-home-library-candidate-path", body, path);
        });
      }
    }
    if (notImportedAction) {
      const busy = make("p", "obe-home-library-notice", panel, text("Working…")); busy.setAttribute("role", "status");
    }
  }
  function render(position: HomeLibraryPosition = notImportedActive ? notImportedPosition : session[session.route], focus = false,
    reuseList = false) {
    const previous = reuseList && libraryCards.size ? libraryCards : undefined;
    if (previous) libraryCards = new Map();
    releaseCovers(); results = null; listedBatch = null;
    if (notImportedActive) notImportedPosition = position;
    page = make("div", `obe-home-library-page obe-home-library-${firstRead ? "home" : session.route}-page`);
    const listLoading = !firstRead && (notImportedActive || session.route !== "home") && snapshot.status === "loading";
    scroll.replaceChildren(page); scroll.setAttribute("aria-busy", String(listLoading || Boolean(hostAction || notImportedAction)));
    const homeSurface = !firstRead && !notImportedActive && session.route === "home";
    let homePending = false;
    if (firstRead) homeView();
    else if (notImportedActive) removedManagementView();
    else if (homeSurface) homePending = homeView() === true;
    else {
      try { libraryView(previous); }
      finally { if (previous) for (const entry of previous.values()) entry.release?.(); }
    }
    if (searchState) byFocus(searchState.trigger)?.setAttribute("aria-expanded", "true");
    if (hostAction || notImportedAction) disableHostActions();
    resize(); restorePosition(position, focus);
    options.onHomeCoverSurface?.(homeSurface ? { page, scroll, pending: homePending } : null);
    if (pointer?.track) {
      // A passive metadata update replaces the shelf DOM mid-gesture. Capture on the
      // stable scroll root and continue on the replacement shelf of this same visit.
      const previous = pointer.track, next = Array.from(page.querySelectorAll<HTMLElement>("[data-shelf]"))
        .find(track => track.dataset.shelf === previous.dataset.shelf);
      if (!next) finishPointer(true);
      else { pointer.track = next; if (previous.dataset.dragging) next.dataset.dragging = "true"; }
    }
  }
  function disableHostActions() {
    for (const node of Array.from(scroll.querySelectorAll<HTMLButtonElement>("button[data-action]"))) {
      if (["read", "review", "import", "retry", "stats", "undo-removal", "book-menu", "page-menu",
        "import-not-imported", "candidate-menu", "view-not-imported", "view-removed-record", "refresh-not-imported"].includes(node.dataset.action || "")) node.disabled = true;
    }
  }
  function cancelQuery() { queryRevision++; composing = false; if (queryTimer !== undefined) win?.clearTimeout(queryTimer); queryTimer = undefined; }
  function clearNotImportedSourceChoices() {
    notImportedSourcePaths.clear(); notImportedSourceSnapshots.clear(); notImportedSourceNeedsReview.clear();
    notImportedSourceErrors.clear(); notImportedSourceErrorSnapshots.clear();
  }
  function resetRemovedManagement() {
    clearNotImportedWork(); notImportedState = "idle"; notImportedResult = null; notImportedError = "";
    notImportedActionError = ""; clearNotImportedSourceChoices(); notImportedRefreshAfterSearch = false;
  }
  function setRemovedManagement(open: boolean) {
    if (!current() || composing || notImportedActive === open) return;
    if (open && !options.scanNotImported && !removedBooks().length) return;
    if (open) {
      notImportedCompletedKeys.clear(); // An explicitly removed book may be eligible again on this visit.
      clearNotImportedSourceChoices();
      session[session.route] = capturePosition(); notImportedPosition = blankPosition();
      notImportedState = "idle"; notImportedResult = null; notImportedError = ""; notImportedActionError = "";
      notImportedRefreshAfterSearch = false; notImportedActive = true;
      render(notImportedPosition, true); focusKey("manage-removed-back"); capture(); runNotImportedScan();
      return;
    }
    clearNotImportedWork(); notImportedActive = false;
    notImportedState = "idle"; notImportedResult = null; notImportedError = ""; notImportedActionError = "";
    clearNotImportedSourceChoices(); notImportedRefreshAfterSearch = false;
    render(session[session.route], true); focusKey("library-actions"); capture();
  }
  function navigate(route: "home" | "library", focusSearch = false, beforeRender?: () => void) {
    if (!current()) return;
    if (pointer) finishPointer(true);
    if (vaultDrawer?.isOpen) vaultDrawer.close(false);
    // Keep a completed search draft on navigation, without submitting an IME's half-composed text.
    if (searchState) closeSearch(false);
    capture(); closeMenu(false); cancelQuery(); beforeRender?.(); session.route = route;
    // Explicit route entry wins over an open removed-book screen, regardless of its origin.
    if (notImportedActive) { resetRemovedManagement(); notImportedActive = false; }
    if (route === "home") {
      session.home = { ...session.home, top: 0, anchor: null, focus: null };
      delete session.home.shelves.reading;
    }
    render(session[route], true);
    if (focusSearch) openSearch();
    options.onSessionChange?.(structuredClone(session));
  }
  function showLibrary(value: { status?: HomeLibraryStatus; membership?: HomeLibraryMembership; focusSearch?: boolean } = {}) {
    navigate("library", Boolean(value.focusSearch && value.membership !== "removed"), () => {
      session.membership = "active";
      if (validStatus(value.status)) session.status = value.status;
    });
    if (value.membership === "removed") setRemovedManagement(true);
    else if (value.membership === "active") setRemovedManagement(false);
  }
  function updateResults() {
    const position = capturePosition(); session.library = position;
    releaseCovers(); renderResults(); refreshToolbarCount(); restorePosition(position, false);
    const matched = selection().books.length;
    live.textContent = text(matched === 1 ? "{0} matching book" : "{0} matching books", matched);
    options.onSessionChange?.(structuredClone(session));
  }
  function queueQuery(value: string) {
    const revision = ++queryRevision, ownedEpoch = epoch;
    if (queryTimer !== undefined) win?.clearTimeout(queryTimer);
    queryTimer = win?.setTimeout(() => {
      queryTimer = undefined;
      if (!current() || ownedEpoch !== epoch || revision !== queryRevision || composing) return;
      commitSearchQuery(value);
    }, 200);
  }
  function resetFilterConditions() {
    session.status = "all"; session.withNotes = false; session.missingSource = false;
  }
  function clearFilters() {
    if (composing) return;
    resetFilterConditions();
    if (session.route === "library") updateResults();
    else { capture(); options.onSessionChange?.(structuredClone(session)); }
    if (searchState) renderSearchResults();
  }
  function savePreferences() {
    const revision = ++preferenceRevision, ownedEpoch = epoch, prefs = { sort: session.sort, mode: session.mode };
    preferenceError = "";
    if (!options.onPreferencesChange) return;
    // The host serializes persistence. Failure never claims a durable preference or reverts newer UI choices.
    void Promise.resolve().then(() => {
      if (!current() || ownedEpoch !== epoch) return;
      return options.onPreferencesChange!(prefs);
    }).catch(error => {
      if (!current() || ownedEpoch !== epoch || revision !== preferenceRevision) return;
      preferenceError = text("View preference was not saved: {0}", errorMessage(error));
      const position = capturePosition(); render(position, ownsPassiveFocus());
    });
  }
  function context(): HomeLibraryOpenContext { return { route: session.route, session: structuredClone(session) }; }
  function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
  async function invokeHost(callback: () => void | Promise<unknown>) {
    if (!current() || hostAction) return;
    const owner = hostAction = {}, ownedEpoch = epoch; actionError = "";
    clearUndoExpiry(); updateUndoButton();
    capture(); scroll.setAttribute("aria-busy", "true"); disableHostActions();
    try { await callback(); }
    catch (error) { if (current() && ownedEpoch === epoch && hostAction === owner) actionError = text("Action failed: {0}", errorMessage(error)); }
    finally {
      if (hostAction === owner) {
        hostAction = null; updateUndoButton();
        if (current() && ownedEpoch === epoch) {
          const focused = ownsPassiveFocus(), position = capturePosition();
          render(position, focused && !menu); if (menu) renderMenu();
        }
        scheduleUndoExpiry();
      }
    }
  }
  function undoRemoval() {
    const offer = pendingUndo;
    if (!offer || hostAction || undoInFlight || !current()) return;
    const restoreFocus = undoHost.contains(doc.activeElement), route = session.route, ownedEpoch = epoch;
    clearUndoExpiry(); undoInFlight = offer; updateUndoButton();
    const operation = invokeHost(async () => {
      try {
        await offer.run();
        if (pendingUndo === offer) retireUndoOffer();
      } catch (error) {
        // A rejected host-owned receipt cannot safely be retried from the UI.
        // Retire it; the Removed filter keeps source recovery reachable when put-back is unsafe.
        if (pendingUndo === offer) retireUndoOffer();
        throw error;
      }
    });
    return operation.then(() => {
      // The transient button is removed when its one-use receipt settles. Return
      // keyboard focus to the restored book only if that removal left focus on body;
      // another leaf or a page navigation remains the newer focus owner.
      if (!restoreFocus || !current() || ownedEpoch !== epoch || session.route !== route
        || doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement) return;
      if (!focusKey(`read:${offer.bookId}`)) titleFocus();
    });
  }
  function openStats(returnKey: string | null) {
    if (!options.onOpenStats || !current() || hostAction) return;
    const ownedEpoch = epoch, route = session.route;
    const routePage = page, controls = returnFocusCandidates(routePage);
    const sourceIndex = Math.max(0, controls.indexOf(byFocus(returnKey)!));
    capture();
    // Release the menu's lease before statistics snapshots the background. The
    // overlay must not later restore an inert=true owned by a retired menu.
    closeMenu(false);
    return invokeHost(() => options.onOpenStats!(() => {
      if (!current() || epoch !== ownedEpoch || session.route !== route) return null;
      const original = byFocus(returnKey);
      if (canReturnFocus(original)) return original;
      // A cleared/hidden statistics entry may be gone when the native Modal closes.
      // Resolve the closest surviving control in this same route's document order;
      // never borrow focus from a replaced page or another owning leaf.
      const candidates = returnFocusCandidates(page || element);
      return candidates[Math.min(sourceIndex, candidates.length - 1)] || null;
    }));
  }
  function openMaintenance(returnKey: string | null,
    dispatch: (getReturnFocus: () => HTMLElement | null) => void | Promise<unknown> = options.onOpenMaintenance || (() => undefined)) {
    if (!current() || hostAction) return;
    const ownedEpoch = epoch, route = session.route;
    capture(); closeMenu(false);
    return invokeHost(() => dispatch(() =>
      current() && epoch === ownedEpoch && session.route === route ? byFocus(returnKey) : null));
  }
  function openBook(book: HomeLibraryBook, trigger?: HTMLElement) {
    const ctx = context();
    // Touch and programmatic clicks need not focus the button. Preserve the
    // clicked book and shelf even if the Library rerenders during reading.
    if (trigger) ctx.session[ctx.route].focus = focusBookmark(trigger);
    if (book.source.status === "ready" && book.source.value !== "available") {
      if (options.onOpenMissingBook) return options.onOpenMissingBook(book.bookId, ctx);
      // A missing capability is an honest, recoverable state, never a blank Reader or a fake relink button.
      actionError = text("Original unavailable for {0}. Use the available note or recovery actions.", book.title);
      render(capturePosition(), element.contains(doc.activeElement)); return;
    }
    return options.onOpenBook(book.bookId, ctx);
  }
  function bookForMenu(owner: MenuState): HomeLibraryBook | undefined {
    const registered = bookById(owner.bookId), candidate = owner.candidate;
    if (!registered) return;
    // A loose verified copy does not make the registered original available.
    // Let the scan override a lagging positive shelf projection for this menu only.
    const missing = candidate && notImportedActive && notImportedResult?.rows.includes(candidate)
      && hasMissingRegisteredOriginal(candidate) && candidate.bookId === registered.bookId;
    return missing ? { ...registered, source: { status: "ready", value: "missing" } } : registered;
  }
  function canOfferSample(): boolean {
    if (!options.onImportSample || snapshot.status !== "ready" || snapshot.partial) return false;
    const books = registeredBooks;
    if (books.some(book => homeLibraryMembership(book) === "unknown")) return false;
    for (const book of books) {
      if (homeLibraryMembership(book) !== "active") continue;
      if (book.source.status !== "ready") return false;
      if (book.source.value === "available") return false;
    }
    return true;
  }
  function menuActions(owner: MenuState): HomeLibraryAction[] {
    const action = (id: string, label: string, run: () => void | Promise<unknown>, name?: string): HomeLibraryAction => ({ id, label: text(label), run, icon: name });
    const candidate = owner.candidate;
    const disposal: HomeLibraryAction[] = [];
    if (candidate && notImportedActive && notImportedResult?.rows.includes(candidate)) {
      const remove = (kind: "delete-file" | "delete-records", path?: string) => {
        if (menu !== owner || !notImportedResult?.rows.includes(candidate)) return;
        closeMenu(); // The next prompt, if any, belongs to Obsidian, not this popover.
        return runNotImportedAction(kind, candidate, path);
      };
      if (candidate.kind === "file" && options.onDeleteNotImportedFile) {
        for (const path of candidate.deletablePaths || []) if (candidate.paths.includes(path)) {
          disposal.push({ id: `delete-file:${path}`, label: text("Delete file: {0}", path), icon: "trash-2", danger: true, run: () => remove("delete-file", path) });
        }
      }
      if (hasMissingRegisteredOriginal(candidate) && options.onDeleteNotImportedRecords) {
        disposal.push({ id: "delete-records", label: text("Delete records"), icon: "trash-2", danger: true, run: () => remove("delete-records") });
      }
    }
    if (owner.kind === "candidate") return disposal;
    if (owner.kind === "book") {
      const book = bookForMenu(owner); if (!book) return [];
      const unavailable = book.source.status === "ready" && book.source.value !== "available";
      const items: HomeLibraryAction[] = [];
      // Normal reading stays on the book card. A missing source still needs its
      // distinct recovery choice, rather than silently trying to open a Reader.
      const hostActions = options.getBookActions?.(book, context()) || [];
      if (unavailable && !owner.sourceChoice && !hostActions.some(item => item.id === "restore-original")) {
        const locate = action("read", "Locate original", () => openBook(book), "book-open");
        if (!options.onOpenMissingBook) {
          locate.disabled = true; locate.disabledReason = text("Use the available note or recovery actions.");
        }
        items.push(locate);
      }
      const reviewMayExist = book.notes.status !== "ready" || book.notes.value.highlights > 0;
      if (options.onOpenReview && reviewMayExist) {
        items.push(action("review", "Notes and exports", () => options.onOpenReview!(book.bookId, context()), "notebook-pen"));
      }
      if (homeLibraryMembership(book) === "removed" && options.onOpenRemovedBookBackup) {
        const readingDataOnly = book.source.status === "ready" && book.source.value === "missing";
        items.push(action("backup-removed-book", readingDataOnly ? "Back up reading data" : "Back up this book",
          () => openMaintenance(owner.trigger, getReturnFocus => options.onOpenRemovedBookBackup!(book, context(), getReturnFocus)), "archive"));
      }
      const ids = new Set(items.map(item => item.id));
      for (const command of hostActions) if (!ids.has(command.id)) {
        ids.add(command.id);
        // Recovery is an owner-local floating surface. Release this book menu's
        // inert lease before handing off, just as the page-level maintenance entry does.
        items.push(command.id === "recover-source" && options.onOpenMaintenance
          ? { ...command, run: () => openMaintenance(owner.trigger) } : command);
      }
      const membershipActions = items.filter(item => item.id === "remove-book" || item.id === "restore-book");
      return [...items.filter(item => !item.danger && item.id !== "remove-book" && item.id !== "restore-book"),
        ...membershipActions, ...items.filter(item => item.danger), ...disposal];
    }
    if (owner.kind === "page") {
      const items = [action("import", "Import books", options.onImport, "plus")];
      if (canOfferSample()) items.push(action("import-sample", "Import sample book", options.onImportSample!, "book-open"));
      if (options.scanNotImported && options.onImportNotImported) {
        items.push(action("vault-import", "Import from Vault", () => openVaultImport(owner.trigger), "folder-open"));
      }
      if (options.onOpenMaintenance) items.push({ ...action("maintenance", "Backup and restore", () => openMaintenance(owner.trigger), "archive-restore"), separatorBefore: true });
      if (options.scanNotImported || removedBooks().length) items.push({
        ...action("manage-removed", "Removed books and saved records", () => setRemovedManagement(true), "archive"), separatorBefore: true,
      });
      return items;
    }
    if (owner.kind === "display") {
      const items: HomeLibraryAction[] = (["recent", "added", "title"] as const).map(sort => ({
        id: `sort:${sort}`, label: text(sortLabels[sort]), group: text("Sort"), checked: session.sort === sort, checkRole: "radio",
        run: () => {
          // Sorting starts a new list. Restoring the old BookId here scrolls to its new rank.
          session.library = { ...blankPosition(), focus: owner.trigger };
          limit = initialBatchSize;
          session.sort = sort; savePreferences();
        },
      }));
      for (const mode of ["list", "grid"] as const) items.push({
        id: `mode:${mode}`, label: text(mode === "list" ? "List view" : "Grid view"), icon: mode === "list" ? "list" : "layout-grid",
        group: text("Display"), checked: session.mode === mode, checkRole: "radio",
        run: () => { session.mode = mode; savePreferences(); },
      });
      return items;
    }
    if (owner.kind === "filter") {
      const items: HomeLibraryAction[] = [];
      const canReset = activeFilterCount() > 0;
      if (canReset) items.push(action("clear-all-filters", "Reset", resetFilterConditions));
      for (const status of Object.keys(statusSummaryLabels) as HomeLibraryStatus[]) items.push({
        id: `status:${status}`, label: text(statusSummaryLabels[status]), group: text("Reading status"),
        separatorBefore: canReset && status === "all", checked: session.status === status, checkRole: "radio",
        run: () => { session.status = status; },
      });
      for (const [key, label] of [["withNotes", "With notes"], ["missingSource", "Original unavailable"]] as const) {
        const checked = session[key];
        items.push({ id: `additional:${key}`, label: text(label), group: text("Record status"),
          checked, checkRole: "checkbox", run: () => { session[key] = !checked; } });
      }
      return items;
    }
    return [];
  }
  function menuItems(owner: MenuState): HomeLibraryAction[] { return owner.stack.length ? owner.stack[owner.stack.length - 1] : menuActions(owner); }
  function openMenu(kind: MenuState["kind"], trigger: HTMLElement, bookId?: string, { sourceChoice = false, triggerEvent }: {
    sourceChoice?: boolean; triggerEvent?: MouseEvent;
  } = {}) {
    if (!current() || notImportedAction || hostAction && !sourceChoice) return;
    vaultDrawer?.close(false); closeSearch(false);
    const sourceRow = trigger.closest<HTMLElement>("[data-candidate-key], [data-record-key]");
    const rowKey = sourceRow?.dataset.candidateKey || sourceRow?.dataset.recordKey;
    const candidate = rowKey ? notImportedResult?.rows.find(row => row.key === rowKey) : undefined;
    clearUndoExpiry(); capture(); closeMenu(false);
    const owner: MenuState = { kind, bookId, candidate, sourceChoice, trigger: focusBookmark(trigger), anchor: trigger,
      surface: null, menuRevision: 0, stack: [], busy: false, error: "" };
    menu = owner;
    clearUndoExpiry(); trigger.setAttribute("aria-expanded", "true"); renderMenu(triggerEvent);
  }
  function closeMenu(restore = true) {
    const owner = menu ?? hiddenNativeMenu; if (!owner) return;
    owner.surface?.close(restore);
    finishMenu(owner, restore);
  }
  function collapseMenuTrigger(owner: MenuState) {
    owner.anchor.setAttribute("aria-expanded", "false");
    byFocus(owner.trigger)?.setAttribute("aria-expanded", "false");
  }
  function restoreMenuFocus(owner: MenuState) {
    if (current() && !focusKey(owner.trigger)) restorePosition(notImportedActive ? notImportedPosition : session[session.route], true);
  }
  function canReturnNativeMenuFocus() {
    const focused = doc.activeElement;
    return !focused || focused === doc.body || focused === doc.documentElement || ownsUiNode(focused);
  }
  function finishMenu(owner: MenuState, restore: boolean) {
    if (hiddenNativeMenu === owner) {
      hiddenNativeMenu = null; owner.surface = null;
      if (restore && canReturnNativeMenuFocus()) restoreMenuFocus(owner);
      return;
    }
    if (menu !== owner) return;
    owner.passiveError?.remove(); owner.surface = null;
    menu = null;
    collapseMenuTrigger(owner);
    if (restore) restoreMenuFocus(owner);
    scheduleUndoExpiry();
  }
  function renderMenu(triggerEvent?: MouseEvent) {
    const owner = menu;
    if (!owner || !current() || owner.busy || owner.passiveError) return;
    byFocus(owner.trigger)?.setAttribute("aria-expanded", "true");
    if (owner.surface) return;
    const anchor = byFocus(owner.trigger) || owner.anchor;
    const ownedEpoch = epoch, revision = ++owner.menuRevision;
    const stillOwns = () => current() && (menu === owner || hiddenNativeMenu === owner) && epoch === ownedEpoch
      && revision === owner.menuRevision && (!owner.bookId || Boolean(bookById(owner.bookId)))
      && (!owner.candidate || Boolean(notImportedActive && notImportedResult?.rows.includes(owner.candidate)));
    // Dispatch the command the user actually saw. A refresh can change membership
    // before the SDK delivers the click; rebuilding actions here could change its target.
    const renderedActions = menuItems(owner), renderedRetry = owner.retry;
    const items: LibraryMenuEntry[] = renderedActions.map(item => ({ ...item,
      label: item.disabledReason ? `${item.label}: ${item.disabledReason}` : item.label,
      disabled: Boolean(item.disabled || !item.run && !item.children?.length) }));
    const notice = (id: string, label: string) => items.unshift({ id, label: text(label), labelOnly: true });
    const menuBook = owner.kind === "book" ? bookForMenu(owner) : undefined;
    if (menuBook && homeLibraryMembership(menuBook) === "removed") {
      if (menuBook.source.status === "ready" && menuBook.source.value === "missing") {
        notice("__backup-notice", "The original book is unavailable; a backup can include saved reading data only.");
      }
      notice("__removed-notice", "This book is removed from your library; its saved reading data is retained.");
    }
    if (owner.sourceChoice) notice("__source-notice", "Original unavailable. Your reading assets are retained.");
    if (owner.stack.length) items.unshift({ id: "__back", label: text("Back to previous menu"), icon: "arrow-left" });
    if (owner.error) items.push({ id: "__error", label: owner.error, labelOnly: true, separatorBefore: true });
    if (owner.retry) items.push({ id: "__retry", label: text("Retry"), disabled: false });
    const bookTitle = menuBook?.title ?? (owner.kind === "candidate" ? owner.candidate?.title : undefined);
    if (options.phone && bookTitle?.trim()) items.unshift({ id: "__book-title", label: bookTitle, labelOnly: true });
    const lease = options.surfaceHost.openMenu({ anchor, triggerEvent, items, isCurrent: stillOwns,
      onHide() {
        if (!stillOwns() || menu !== owner) return;
        menu = null; hiddenNativeMenu = owner; collapseMenuTrigger(owner);
        scheduleUndoExpiry();
        // Let the presenter release its focus first. This microtask does not
        // constrain how late the native item callback can arrive.
        queueMicrotask(() => {
          if (hiddenNativeMenu === owner && stillOwns() && canReturnNativeMenuFocus()) restoreMenuFocus(owner);
        });
      },
      onClose: restore => { if (revision === owner.menuRevision) finishMenu(owner, restore); },
      onSelect(id) {
        if (!stillOwns()) return;
        hiddenNativeMenu = null; menu = owner;
        owner.surface = null; owner.menuRevision++; collapseMenuTrigger(owner);
        if (id === "__back") { owner.stack.pop(); owner.error = ""; renderMenu(); return; }
        const action = id === "__retry" ? renderedRetry : renderedActions.find(item => item.id === id);
        if (!action || action.disabled) { finishMenu(owner, canReturnNativeMenuFocus()); return; }
        if (canReturnNativeMenuFocus()) focusKey(owner.trigger);
        void runMenuAction(action);
      },
    });
    if (stillOwns() && lease) owner.surface = lease;
    else {
      lease?.close(false);
      if (revision === owner.menuRevision) finishMenu(owner, false);
    }
  }
  function searchFocusables(): HTMLElement[] {
    return Array.from(searchPanel.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)"));
  }
  function searchResultButtons(): HTMLButtonElement[] {
    return Array.from(searchResults.querySelectorAll<HTMLButtonElement>('[data-action="search-result"]:not(:disabled)'));
  }
  function revealSearchResult(target: HTMLElement) {
    const viewport = searchResults.getBoundingClientRect(), rect = target.getBoundingClientRect();
    const visibleTop = viewport.top + searchResults.clientTop;
    const visibleHeight = searchResults.clientHeight || Math.max(0, viewport.height - searchResults.clientTop * 2);
    if (visibleHeight <= 0 || rect.height <= 0) return;
    const visibleBottom = visibleTop + visibleHeight;
    // Change only the results scroller; scrollIntoView may also move the native panel or Library leaf.
    if (rect.height > visibleHeight) {
      if (rect.top < visibleTop || rect.top >= visibleBottom)
        searchResults.scrollTop = Math.max(0, searchResults.scrollTop + rect.top - visibleTop);
    } else if (rect.top < visibleTop) searchResults.scrollTop = Math.max(0, searchResults.scrollTop - (visibleTop - rect.top));
    else if (rect.bottom > visibleBottom) searchResults.scrollTop += rect.bottom - visibleBottom;
  }
  function focusSearchResult(target: HTMLButtonElement) {
    target.focus({ preventScroll: true });
    revealSearchResult(target);
  }
  function commitSearchDraftForKeyboard() {
    if (composing || queryTimer === undefined && searchInput.value === session.query) return;
    cancelQuery(); commitSearchQuery(searchInput.value);
  }
  async function runMenuAction(item: HomeLibraryAction) {
    const owner = menu; if (!owner || owner.busy || item.disabled || !current()) return;
    if (item.children?.length) { owner.stack.push([...item.children]); owner.error = ""; renderMenu(); return; }
    if (!item.run) return;
    if (item.id === "manage-removed") {
      const open = !notImportedActive;
      closeMenu(false);
      setRemovedManagement(open); return;
    }
    // Snapshot the old shelf and the semantic trigger before filtering changes its rows.
    if (owner.kind === "filter") session.library = capturePosition();
    if (item.id === "trash-original") {
      // Return focus to the book before Obsidian takes ownership of any native prompt.
      closeMenu(); return invokeHost(item.run);
    }
    owner.busy = true; owner.error = ""; renderMenu(); const ownedEpoch = epoch;
    try {
      const operation = item.run();
      const result = operation && typeof operation.then === "function" ? await operation : operation;
      if (!current() || ownedEpoch !== epoch) return;
      // The SDK menu is already gone. A different panel may own focus now,
      // but the same Library epoch still owns the confirmed command receipt.
      if (isUndoOffer(result) && owner.bookId === result.bookId) setUndoOffer(result);
      if (menu !== owner) return;
      const position = notImportedActive ? notImportedPosition : session[session.route], focused = ownsPassiveFocus();
      closeMenu(false); render(position, focused); capture();
    } catch (error) {
      if (!current() || menu !== owner || ownedEpoch !== epoch) return;
      owner.busy = false; owner.error = text("Action failed: {0}", errorMessage(error)); owner.retry = item;
      if (!ownsPassiveFocus() && (doc.activeElement !== doc.body || outsideSelectionKey())) {
        // Opening an SDK Menu takes keyboard focus. Keep the error and the exact retry
        // in the initiating leaf if the user has already moved to another surface.
        const notice = owner.passiveError = make("div", "obe-home-library-notice");
        make("p", "obe-home-library-error", notice, owner.error).setAttribute("role", "alert");
        button(notice, text("Retry"), "menu-retry", undefined, "menu-retry", true);
        element.prepend(notice); byFocus(owner.trigger)?.setAttribute("aria-expanded", "false");
      } else renderMenu();
    }
  }
  function resize() {
    if (!current()) return;
    const width = element.clientWidth || element.getBoundingClientRect().width;
    element.dataset.layout = width >= 960 ? "wide" : width >= 600 ? "medium" : width >= 360 ? "compact" : "narrow";
    const grid = scroll.querySelector<HTMLElement>(".obe-home-library-grid");
    if (grid) {
      const base = parseFloat(win?.getComputedStyle(element).fontSize || "14"), factor = Math.max(1, base / 14);
      const padding = width >= 960 ? 64 : width >= 600 ? 48 : width >= 360 ? 40 : 32;
      grid.style.setProperty("--obe-home-library-columns", String(homeLibraryGridColumns(grid.clientWidth || Math.max(0, width - padding), factor)));
    }
  }
  function hasSelectedText() {
    const selected = win?.getSelection();
    return Boolean(selected && !selected.isCollapsed && selected.anchorNode
      && (scroll.contains(selected.anchorNode) || searchState && searchHost.contains(selected.anchorNode)));
  }
  function notImportedSourceChanged(event: Event) {
    const target = event.target as HTMLSelectElement;
    if (!current() || target.dataset.sourceChoice !== "true" || !notImportedResult) return;
    const rows = notImportedRows(notImportedResult, notImportedCompletedKeys), index = Number(target.dataset.candidateIndex);
    const row = Number.isInteger(index) && index >= 0 ? rows[index] : undefined;
    if (!row || row.kind !== "file" || !row.paths.includes(target.value)) return;
    notImportedSourcePaths.set(row.key, target.value);
    notImportedSourceNeedsReview.delete(row.key); clearNotImportedSourceError(row.key);
    notImportedSourceSnapshots.set(row.key, snapshotHomeLibrarySource(row.actionRow, target.value));
    const position = capturePosition(); render(position, ownsPassiveFocus()); capture();
  }
  function clicked(event: MouseEvent) {
    if (!current()) return;
    const target = event.target as Element | null, node = target?.closest<HTMLElement>("[data-action]");
    if (!node || !ownsUiNode(node) || node.closest("[inert]") || (node as HTMLButtonElement).disabled) return;
    const action = node.dataset.action, book = bookById(node.dataset.book);
    if (composing && ["status", "mode", "sort-menu", "toggle-filters", "additional-filter", "remove-filter", "more-results", "search-result"].includes(action || "")) {
      event.preventDefault(); return;
    }
    const opensContent = action === "read" || action === "review" || action === "search-result";
    if (opensContent && hasSelectedText() || event.detail > 0 && now() < blockedClickUntil && (opensContent || node.closest("[data-shelf]"))) {
      event.preventDefault(); return;
    }
    event.preventDefault();
    if (action === "refresh-not-imported") runNotImportedScan();
    else if (["import-not-imported", "view-not-imported"].includes(action || "")) {
      const index = Number(node.dataset.candidateIndex), rows = notImportedResult ? notImportedRows(notImportedResult, notImportedCompletedKeys) : [];
      const candidate = Number.isInteger(index) && index >= 0 ? rows[index] : undefined;
      const bookId = candidate?.bookId;
      if (candidate && action === "view-not-imported" && bookId) void runNotImportedRecords(bookId);
      else if (candidate && action === "import-not-imported") {
        void runNotImportedAction("import", candidateActionRow(candidate), selectedNotImportedPath(candidate));
      }

    }
    else if (action === "view-removed-record" && node.dataset.book) void runNotImportedRecords(node.dataset.book);
    else if (action === "home") navigate("home");
    else if (action === "close-removed-management") setRemovedManagement(false);
    else if (action === "library") showLibrary({ status: "all", membership: "active" });
    else if (action === "open-search") openSearch(node);
    else if (action === "search-result" && book) {
      closeSearch(false); void invokeHost(() => openBook(book));
    } else if (action === "read" && book) void invokeHost(() => openBook(book, node));
    else if (action === "review" && book && options.onOpenReview) void invokeHost(() => options.onOpenReview!(book.bookId, context()));
    else if (action === "import") void invokeHost(options.onImport);
    else if (action === "import-sample" && options.onImportSample) void invokeHost(options.onImportSample);
    else if (action === "retry" && options.onRetry) void invokeHost(options.onRetry);
    else if (action === "undo-removal") void undoRemoval();
    else if (action === "stats" && options.onOpenStats) void openStats(node.dataset.focus || null);
    else if (action === "collection") {
      const collection = node.dataset.collection;
      resetFilterConditions(); // “View all” shows this whole collection, regardless of the last library filters.
      session.library = blankPosition();
      showLibrary({ membership: "active", status: validStatus(collection) ? collection : "all" });
    } else if (action === "clear") { clearFilters(); focusKey("filters"); }
    else if (action === "clear-search" && !composing) {
      cancelQuery(); searchInput.value = ""; commitSearchQuery("");
      searchInput.focus({ preventScroll: true });
    } else if (action === "more-results") appendLibraryResults();
    else if (action === "search-more-results") {
      searchLimit += initialBatchSize; renderSearchResults(); focusKey("search-more-results");
    } else if (action === "book-menu" && book) openMenu("book", node, book.bookId, { triggerEvent: event });
    else if (action === "candidate-menu") openMenu("candidate", node, undefined, { triggerEvent: event });
    else if (action === "page-menu") openMenu("page", node, undefined, { triggerEvent: event });
    else if (action === "display-menu") openMenu("display", node, undefined, { triggerEvent: event });
    else if (action === "filter-menu") openMenu("filter", node, undefined, { triggerEvent: event });
    else if (action === "close-search" || action === "dismiss-search") closeSearch();
    else if (action === "menu-retry" && menu?.retry) {
      if (menu.passiveError) {
        if (!menu.passiveError.contains(node)) return;
        menu.passiveError.remove(); menu.passiveError = undefined; focusKey(menu.trigger);
      }
      void runMenuAction(menu.retry);
    }
  }
  function openRowMenu(target: Element | null, triggerEvent?: MouseEvent) {
    const row = target?.closest<HTMLElement>("article[data-book-id], article[data-candidate-key], article[data-record-key]");
    const trigger = row?.querySelector<HTMLButtonElement>('[data-action="book-menu"], [data-action="candidate-menu"]');
    if (!trigger || trigger.disabled) return false;
    openMenu(trigger.dataset.action === "book-menu" ? "book" : "candidate", trigger, row?.dataset.bookId, { triggerEvent });
    return true;
  }
  function keydown(event: KeyboardEvent) {
    if (!current() || event.defaultPrevented) return;
    if (searchState && searchHost.contains(event.target as Node)) {
      const inputExitKey = event.target === searchInput && event.key === "Enter";
      if (isLibraryComposingKey(event, composing)) {
        if (inputExitKey) event.stopPropagation(); // The IME still gets the default action.
        return;
      }
      if (options.mobile && inputExitKey) {
        commitSearchDraftForKeyboard(); event.preventDefault(); event.stopPropagation(); hideSearchKeyboard(); return;
      }
      if (!options.mobile && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        commitSearchDraftForKeyboard();
        const rows = searchResultButtons();
        if (rows.length) {
          const at = rows.indexOf(doc.activeElement as HTMLButtonElement);
          const next = at < 0 ? (event.key === "ArrowDown" ? 0 : rows.length - 1) : at + (event.key === "ArrowDown" ? 1 : -1);
          event.preventDefault();
          if (event.key === "ArrowUp" && at === 0) searchInput.focus({ preventScroll: true });
          else {
            const selected = rows[Math.max(0, Math.min(rows.length - 1, next))];
            if (selected) focusSearchResult(selected);
          }
        }
        return;
      }
      if (!options.mobile && event.key === "Enter") {
        commitSearchDraftForKeyboard();
        const rows = searchResultButtons(), eventTarget = event.target as HTMLButtonElement;
        const focused = rows.includes(eventTarget) ? eventTarget : doc.activeElement as HTMLButtonElement | null;
        const target = event.target === searchInput ? rows[0] : focused && rows.includes(focused) ? focused : undefined;
        if (target) {
          event.preventDefault();
          if (doc.activeElement !== target) focusSearchResult(target);
          else revealSearchResult(target);
          target.click();
        }
        return;
      }
      if (event.key === "Tab") {
        const nodes = searchFocusables(), at = nodes.indexOf(doc.activeElement as HTMLElement);
        if (!nodes.length) { event.preventDefault(); searchInput.focus({ preventScroll: true }); return; }
        const next = event.shiftKey ? (at <= 0 ? nodes.length - 1 : at - 1) : (at < 0 || at === nodes.length - 1 ? 0 : at + 1);
        if (at < 0 || next !== at + (event.shiftKey ? -1 : 1)) {
          event.preventDefault(); nodes[next].focus({ preventScroll: true });
        }
      }
      return;
    }
    if (event.isComposing) return;
    const target = event.target as HTMLElement;
    if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") {
      if (openRowMenu(target)) event.preventDefault();
    }
  }
  for (const eventRoot of [element, searchHost]) {
    listen<FocusEvent>(eventRoot, "focusin", () => { selectionAtLocalFocus = outsideSelectionKey(); });
    listen<MouseEvent>(eventRoot, "click", clicked);
    listen<KeyboardEvent>(eventRoot, "keydown", keydown);
  }
  listen<FocusEvent>(undoHost, "focusin", clearUndoExpiry);
  listen<FocusEvent>(undoHost, "focusout", event => {
    if (!undoHost.contains(event.relatedTarget as Node | null)) scheduleUndoExpiry();
  });
  listen<PointerEvent>(undoHost, "pointerenter", () => { undoHovered = true; clearUndoExpiry(); });
  listen<PointerEvent>(undoHost, "pointerleave", () => { undoHovered = false; scheduleUndoExpiry(); });
  const externalGesture = (event: Event) => {
    // Selecting identical text again is a new gesture even if its endpoints match.
    if (!ownsUiNode(event.target as Node)) selectionAtLocalFocus = null;
  };
  listen<PointerEvent>(doc, "pointerdown", externalGesture, true);
  listen<Event>(doc, "selectstart", externalGesture, true);
  listen<Event>(scroll, "change", notImportedSourceChanged);
  listen<MouseEvent>(element, "contextmenu", event => {
    if (!current() || hasSelectedText() || menu) return;
    if (openRowMenu(event.target as Element, event)) event.preventDefault();
  });
  listen<InputEvent>(searchHost, "input", event => {
    const input = event.target as HTMLInputElement;
    if (current() && searchState && input === searchInput && !composing && !event.isComposing) queueQuery(input.value);
  });
  listen<CompositionEvent>(searchHost, "compositionstart", event => {
    if (current() && searchState && event.target === searchInput) { cancelQuery(); composing = true; }
  });
  listen<CompositionEvent>(searchHost, "compositionend", event => {
    if (current() && searchState && event.target === searchInput) { composing = false; queueQuery(searchInput.value); }
  });
  listen<PointerEvent>(scroll, "pointerdown", event => {
    if (!current()) return;
    if (event.isPrimary === false) { finishPointer(true); return; }
    // Touch and trackpads already pan the overflow container natively. Only a
    // primary mouse drag needs emulation; do not capture a button's normal click.
    const track = !options.mobile && event.pointerType === "mouse" && event.button === 0
      ? (event.target as Element).closest<HTMLElement>("[data-shelf]") : null;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false,
      track: track && track.scrollWidth > track.clientWidth ? track : undefined, left: track?.scrollLeft ?? 0 };
    blockedClickUntil = 0;
  }, { passive: true });
  function finishPointer(blockClick: boolean) {
    const last = pointer; pointer = null;
    if (blockClick) blockedClickUntil = now() + 450;
    if (last?.track) delete last.track.dataset.dragging;
    if (last && scroll.hasPointerCapture?.(last.id)) scroll.releasePointerCapture(last.id);
  }
  if (win) {
    listen<PointerEvent>(win, "pointermove", event => {
      if (!pointer || pointer.id !== event.pointerId) return;
      if (!current()) { finishPointer(true); return; }
      const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
      if (Math.hypot(dx, dy) > 8) pointer.moved = true;
      const track = pointer.track;
      if (!track || !pointer.moved || !track.isConnected) return;
      if (!track.dataset.dragging) {
        if (Math.abs(dx) <= Math.abs(dy)) { pointer.track = undefined; return; }
        track.dataset.dragging = "true";
        scroll.setPointerCapture?.(event.pointerId);
      }
      event.preventDefault(); track.scrollLeft = pointer.left - dx;
    }, { passive: false });
    const endPointer = (event: PointerEvent) => {
      if (pointer && pointer.id === event.pointerId) finishPointer(pointer.moved || event.type !== "pointerup");
    };
    listen<PointerEvent>(win, "pointerup", endPointer, true); listen<PointerEvent>(win, "pointercancel", endPointer, true);
    listen<PointerEvent>(element, "lostpointercapture", endPointer);
    listen<Event>(win, "blur", () => { if (pointer) finishPointer(true); });
  }
  if (!options.mobile) listen<WheelEvent>(scroll, "wheel", event => {
    // Leave native horizontal/Shift scrolling and pinch-to-zoom alone. An ordinary
    // mouse wheel pans the shelf until its edge, then scrolls the page normally.
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.deltaX || !event.deltaY) return;
    const track = (event.target as Element).closest<HTMLElement>("[data-shelf]");
    if (!track || track.scrollWidth <= track.clientWidth) return;
    const before = track.scrollLeft;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientWidth : 1;
    track.scrollLeft += event.deltaY * unit;
    if (track.scrollLeft !== before) event.preventDefault();
  }, { passive: false });
  listen<Event>(scroll, "scroll", () => { if (pointer) pointer.moved = true; }, { capture: true, passive: true });
  const Observer = win?.ResizeObserver;
  const observer = Observer ? new Observer(resize) : null; observer?.observe(element);
  if (win) listen<Event>(win, "resize", resize, { passive: true });

  const ui: HomeLibraryUi = {
    element, scrollElement: scroll,
    update(next) {
      if (!current()) return;
      const oldWorkspace = snapshot.workspaceKey, focused = ownsPassiveFocus();
      // Source refresh always passes through loading and retires the old cover
      // host. Explicit mode, locale and workspace changes also remount normally.
      const reuseList = !firstRead && !notImportedActive && session.route === "library" && oldWorkspace === next.workspaceKey
        && snapshot.status === "ready" && next.status === "ready" && !menu && !hiddenNativeMenu
        && !hostAction && !notImportedAction && scroll.getAttribute("aria-busy") === "false";
      const registryChanged = (notImportedActive || vaultDrawer?.isOpen) &&
        notImportedRegistryFingerprint(snapshot.books) !== notImportedRegistryFingerprint(next.books);
      const position = capturePosition(menu?.bookId);
      if (notImportedActive) notImportedPosition = position; else session[session.route] = position;
      snapshot = structuredClone(next);
      identityLabels = undefined;
      registeredBooks = uniqueHomeLibraryBooks(snapshot.books);
      selections.clear();
      if (oldWorkspace !== next.workspaceKey) {
        if (pointer) finishPointer(true);
        epoch++; closeSurfaces();
        clearNotImportedWork(); notImportedActive = false; notImportedPosition = blankPosition();
        clearNotImportedSourceChoices(); notImportedCompletedKeys.clear();
        hostAction = null; clearUndoExpiry(); pendingUndo = null; undoInFlight = null; renderUndoOffer(); cancelQuery(); closeMenu(false); actionError = ""; preferenceError = ""; session = freshSession();
        limit = initialBatchSize; searchLimit = initialBatchSize; render(session.home, focused); return;
      }
      if (pendingUndo && undoInFlight !== pendingUndo) {
        const undoBook = snapshot.books.find(book => book.bookId === pendingUndo?.bookId);
        if (!undoBook || homeLibraryMembership(undoBook) === "active") retireUndoOffer();
      }
      if (notImportedActive) {
        render(position, focused && !menu && !searchState);
        if (menu) renderMenu();
        if (searchState) renderSearchResults();
        if (registryChanged) { scheduleNotImportedRefresh(); if (vaultDrawer?.isOpen) vaultDrawer.refresh(); }
        return;
      }
      const bookMenu = menu ?? hiddenNativeMenu;
      if (bookMenu?.bookId && !bookById(bookMenu.bookId)) { closeMenu(false); position.focus = bookMenu.trigger; }
      render(position, focused && !menu && !searchState, reuseList);
      if (menu) renderMenu();
      if (searchState) renderSearchResults();
      if (registryChanged && vaultDrawer?.isOpen) vaultDrawer.refresh();
    },
    refresh(nextLocale) {
      if (!current()) return;
      if (nextLocale && nextLocale !== locale) {
        locale = nextLocale;
        selections.clear();
        countFormat = new Intl.NumberFormat(locale);
        element.lang = locale;
      }
      syncSearchLabels();
      vaultDrawer?.refreshLocale(locale);
      if (notImportedActive) {
        const position = capturePosition(), focused = ownsPassiveFocus();
        notImportedPosition = position; render(position, focused && scroll.contains(doc.activeElement) && !searchState);
        if (menu) renderMenu(); if (searchState) renderSearchResults();
        if (vaultDrawer?.isOpen) vaultDrawer.refresh(); return;
      }
      const position = capturePosition(), focused = ownsPassiveFocus();
      render(position, focused && scroll.contains(doc.activeElement) && !searchState);
      if (menu) renderMenu(); if (searchState) renderSearchResults();
      if (vaultDrawer?.isOpen) vaultDrawer.refresh();
    },
    showHome() { navigate("home"); }, showLibrary,
    resetHomeScroll() {
      if (!current() || session.route !== "home" || notImportedActive) return;
      if (scroll.contains(doc.activeElement) && doc.activeElement?.closest("[data-shelf]")) titleFocus();
      scroll.scrollTop = 0;
      session.home = capturePosition();
    },
    refreshNotImported() {
      if (!current()) return;
      if (notImportedActive) scheduleNotImportedRefresh();
      if (vaultDrawer?.isOpen) vaultDrawer.refresh();
    },
    openVaultImport, closeSurfaces,
    setFirstReadContent(content) {
      if (!current() || firstRead === content) return;
      firstReadLayer?.close(); firstReadLayer = null;
      firstRead = content; render();
    },
    openFirstReadLayer(title, back) {
      const owner = firstRead;
      if (!current() || !owner?.isConnected) return null;
      const content = make("section", "obe-initialization-choice-layer");
      let released = false;
      const lease = options.surfaceHost.openPanel({ kind: "initialization", label: title, content,
        isCurrent: () => !released && current() && firstRead === owner && owner.isConnected,
        onEscape(event) {
          if (event.isComposing || event.keyCode === 229) return true;
          event.preventDefault(); back(); return true;
        },
        onClose(restore) {
          if (released) return;
          released = true; back(true, restore);
        },
      });
      if (!lease) return null;
      const handle = { content, setTitle(label: string) { lease.setTitle?.(label); },
        close() { if (!released) { released = true; lease.close(false); } } };
      firstReadLayer = handle;
      return handle;
    },
    showMissingBook(bookId) {
      const trigger = byFocus(`menu:${bookId}`) || byFocus(`read:${bookId}`);
      if (trigger && bookById(bookId)) openMenu("book", trigger, bookId, { sourceChoice: true });
    },
    captureSession: capture,
    restoreSession(value, focus = true) {
      if (!current()) return;
      if (value && value.workspaceKey !== snapshot.workspaceKey) return;
      if (pointer) finishPointer(true);
      if (vaultDrawer?.isOpen) vaultDrawer.close(false);
      if (searchState) closeSearch(false);
      const wasManagementOpen = notImportedActive;
      if (notImportedActive) clearNotImportedWork();
      closeMenu(false); cancelQuery();
      if (value) session = { ...withoutLegacyHistoryFilter(value), membership: "active" };
      notImportedActive = Boolean(options.scanNotImported && session.route === "library"
        && (value?.membership === "removed" || !value && wasManagementOpen));
      notImportedPosition = blankPosition(); notImportedState = "idle"; notImportedResult = null;
      notImportedError = ""; notImportedActionError = ""; clearNotImportedSourceChoices();
      if (session.route === "home") delete session.home.shelves.reading;
      render(session[session.route], focus);
      if (notImportedActive) runNotImportedScan();
    },
    dispose() {
      if (disposed) return;
      if (pointer) finishPointer(false);
      disposed = true; epoch++; hostAction = null; clearUndoExpiry(); pendingUndo = null; undoInFlight = null; clearNotImportedWork(); cancelQuery(); observer?.disconnect();
      firstReadLayer?.close(); firstReadLayer = null;
      closeSurfaces(); vaultDrawer?.dispose();
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
      releaseCovers(); listedBatch = null; selections.clear(); options.onHomeCoverSurface?.(null); menu = null; element.remove();
      if (owners.get(options.root) === ui) owners.delete(options.root);
    },
  };
  if (options.scanNotImported && options.onImportNotImported) {
    vaultDrawer = createHomeLibraryVaultDrawer({
      root: element, surfaceHost: options.surfaceHost, uiText: text, icon: options.icon, locale, isCurrent: current,
      scan: (signal, freshDigests) => options.scanNotImported!(signal, freshDigests),
      importFile: (row, signal, selectedPath) => options.onImportNotImported!(row, signal, selectedPath),
      beginImportBatch: options.beginVaultImportBatch,
      onImportSuccess: options.onRetry,
      onClose: vaultDrawerClosed,
    });
  }
  // Entry starts at the latest book; later passive refreshes preserve a user's swipe.
  if (session.route === "home") delete session.home.shelves.reading;
  owners.set(options.root, ui); render();
  if (notImportedActive) runNotImportedScan();
  return ui;
}
