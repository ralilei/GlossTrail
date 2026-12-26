import { resolveLibraryTheme } from "../src/reader-layout/preferences";
import { applyLibraryDialogChrome } from "../src/library-dialog-chrome";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { isManagedLibraryEpubPath } from "../src/not-imported-host";
import { portableSourcePathKey } from "../src/data/v3-paths";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";
import { createHomeLibraryUi, type HomeLibraryAction, type HomeLibraryUiOptions } from "../src/home-library-ui";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";
import type { HomeLibraryBook } from "../src/home-library-model";

const mainAst = ts.createSourceFile("main.js", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function functionSource(name: string): string {
  const node = mainAst.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error(`Missing production helper ${name}`);
  return node.getText(mainAst);
}
function methodSource(name: string): string {
  let found: ts.MethodDeclaration | undefined;
  function visit(node: ts.Node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(mainAst) === name) found = node;
    else if (!found) ts.forEachChild(node, visit);
  }
  visit(mainAst);
  if (!found) throw Error(`Missing production method ${name}`);
  return found.getText(mainAst).replace(name, "function");
}
function arrowPropertySource(methodName: string, propertyName: string): string {
  let method: ts.MethodDeclaration | undefined, found: ts.ArrowFunction | undefined;
  function findMethod(node: ts.Node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(mainAst) === methodName) method = node;
    else if (!method) ts.forEachChild(node, findMethod);
  }
  findMethod(mainAst);
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(mainAst) === propertyName && ts.isArrowFunction(node.initializer)) found = node.initializer;
    else if (!found) ts.forEachChild(node, visit);
  }
  if (method) visit(method);
  if (!found) throw Error(`Missing production callback ${propertyName}`);
  return found.getText(mainAst);
}
const createBackupAction = new Function(`${functionSource("createG2RemovedBookBackupAction")}; return createG2RemovedBookBackupAction;`)() as
  (book: HomeLibraryBook, workspaceId: string, owner: object, openBackup: (request: unknown) => unknown,
    translate: (key: string) => string, getReturnFocus?: () => HTMLElement | null) => HomeLibraryAction;
const refreshBookViews = new Function("LIBRARY_VIEW_TYPE",
  `${functionSource("refreshG2BookRemovalViews")}; return refreshG2BookRemovalViews;`) ("ob-ebook-library") as
  (owner: any, bookId: string, workspaceId: string, service: object) => Promise<void>;
const productionBookActions = new Function("workspaceKey", "uiText", "createG2RemovedBookBackupAction", "refreshG2BookRemovalViews",
  `return ${arrowPropertySource("_mountG2HomeLibraryUi", "getBookActions")};`) as
  (this: any, workspaceId: string, translate: typeof text,
    backupAction: typeof createBackupAction, refreshViews: typeof refreshBookViews) => (book: HomeLibraryBook) => HomeLibraryAction[];
const renderFallback = new Function("searchSortG2LibraryBooks", "getIntlLocale", "libraryIdentityLabels", "uiText",
  `return ${methodSource("_renderG2LibraryBooks")};`) as
  (search: (books: unknown[], query: string, locale: string) => unknown[], locale: () => string,
    labels: (books: unknown[]) => ReadonlyMap<string, string>, text: (key: string, ...args: unknown[]) => string) => (this: any) => void;

const ready = <T>(value: T) => ({ status: "ready" as const, value });
const text = (key: string, ...args: unknown[]) => args.reduce<string>((out, value, at) => out.replace(`{${at}}`, String(value)), key);
function book(id: string, change: Partial<HomeLibraryBook> = {}): HomeLibraryBook {
  return { bookId: id, title: id, authors: [], libraryMembership: ready("removed" as const),
    reading: ready({ hasResume: false, hasHistory: false }), intent: ready({ wanted: false, completed: false }),
    source: ready("available" as const), notes: ready({ highlights: 0, withNotes: 0 }), ...change };
}
const uiOwners: Array<{ dispose(): void }> = [];
afterEach(() => { for (const ui of uiOwners.splice(0).reverse()) ui.dispose(); document.body.replaceChildren(); vi.restoreAllMocks(); });
function mountLibraryUi(root: HTMLElement, options: Omit<HomeLibraryUiOptions, "surfaceHost" | "root">) {
  const surfaces = createLibrarySurfaceHostFixture(root);
  const ui = createHomeLibraryUi({ ...options, root, surfaceHost: surfaces.surfaceHost });
  uiOwners.push(ui, surfaces);
  return { ui, surfaces };
}
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

function mountWithBackupAction(entry: HomeLibraryBook, workspaceId: string, owner: object, openBackup: (request: unknown) => unknown) {
  const root = document.createElement("div"); document.body.append(root);
  const surfaces = createLibrarySurfaceHostFixture(root);
  let ui!: ReturnType<typeof createHomeLibraryUi>;
  ui = createHomeLibraryUi({ root, snapshot: { workspaceKey: workspaceId, status: "ready", books: [entry] }, surfaceHost: surfaces.surfaceHost,
    isCurrent: () => true, uiText: text, onOpenBook: vi.fn(), onImport: vi.fn(), onOpenMaintenance: vi.fn(),
    onOpenRemovedBookBackup: (book, _context, getReturnFocus) => {
      const action = createBackupAction(book, workspaceId, owner, request => {
        expect(surfaces.scope.querySelector("[role=menu]")).toBeNull();
        expect(ui.scrollElement.hasAttribute("inert")).toBe(false);
        return openBackup(request);
      }, key => key, getReturnFocus);
      return action.run?.();
    } });
  uiOwners.push(ui, surfaces);
  ui.showLibrary({ membership: "removed" });
  const trigger = ui.element.querySelector<HTMLButtonElement>(`[data-focus="menu:${entry.bookId}"]`)!;
  trigger.click();
  return { ui, surfaces, trigger };
}

describe("removed-library production main wiring", () => {
  it.each([true, false])("opens source-only restore for the captured missing Book (removed: %s), without changing shelf state", removed => {
    const expectedSource = { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 12 };
    const putBack = vi.fn(async () => undefined);
    const host = { getBookDocument: () => ({ source: expectedSource }), getMarkActions: () => [], getRemovalAction: () => ({ removed: true, run: putBack }) };
    const service = { restoreBookSource: vi.fn() }, controller = new AbortController();
    const view: any = { _g2HomeHost: host, _g2Service: service, _g2Controller: controller, _openG2SourceRecovery: vi.fn() };
    const getActions = productionBookActions.call(view, "workspace-A", text, createBackupAction, refreshBookViews);
    const row = book("target", { source: ready("missing" as const), libraryMembership: ready(removed ? "removed" as const : "active" as const) });
    const shown = getActions(row); expect(shown.filter(a => a.id === "recover-source")).toHaveLength(0);
    expect(shown.some(a => a.id === "restore-book")).toBe(false);
    expect(getActions({ ...row, source: ready("available" as const) }).some(a => a.id === "restore-original")).toBe(false);
    const original = { ...expectedSource }; expectedSource.path = "library/rebound.epub";
    shown.find(a => a.id === "restore-original")!.run!();
    expect(view._openG2SourceRecovery).toHaveBeenCalledWith({ workspaceId: "workspace-A", bookId: "target", expectedSource: original }, row.title, service, host, controller);
    expect(service.restoreBookSource).not.toHaveBeenCalled(); expect(putBack).not.toHaveBeenCalled();
  });

  it("keeps only restore, the single backup, and applicable notes in a removed-book menu", () => {
    const service = {}, marks = vi.fn(() => [{ id: "mark", label: "Want to read", run: vi.fn() }]);
    const removal = vi.fn(() => ({ removed: true, run: vi.fn() }));
    const host = { getBookDocument: () => undefined, getMarkActions: marks, getRemovalAction: removal };
    const view: any = { _g2HomeHost: host, _g2Service: service, plugin: { _openV3BackupRestoreDialog: vi.fn() } };
    const getBookActions = productionBookActions.call(view, "workspace-A", text, createBackupAction, refreshBookViews);
    const entry = book("removed-id", { source: ready("missing" as const), notes: ready({ highlights: 2, withNotes: 1 }) });
    const hostActions = getBookActions(entry);
    expect(hostActions.map(action => action.id)).toEqual([]);
    expect(marks).not.toHaveBeenCalled();

    const root = document.createElement("div"); document.body.append(root);
    const { ui, surfaces } = mountLibraryUi(root, { snapshot: { workspaceKey: "workspace-A", status: "ready", books: [entry] },
      isCurrent: () => true, uiText: text, onOpenBook: vi.fn(), onImport: vi.fn(), onOpenReview: vi.fn(),
      onOpenMaintenance: vi.fn(), onOpenRemovedBookBackup: vi.fn(), getBookActions });
    ui.showLibrary({ membership: "removed" });
    ui.element.querySelector<HTMLButtonElement>(`[data-focus="menu:${entry.bookId}"]`)!.click();
    const labels = Array.from(surfaces.scope.querySelectorAll<HTMLButtonElement>(".obe-home-library-menu-item"), item => item.textContent || "");
    expect(labels.some(label => label.includes("Notes and exports"))).toBe(true);
    expect(labels.some(label => label.includes("Back up reading data"))).toBe(true);
    expect(labels.some(label => label.includes("Put back in library"))).toBe(false);
    expect(labels.some(label => label.includes("Locate original"))).toBe(true);
    expect(labels.some(label => label.includes("Backup and restore"))).toBe(false);
    expect(labels.some(label => label.includes("Want to read") || label.includes("Mark completed"))).toBe(false);
  });

  it("offers original EPUB trash only for removed books with the native deletion API", () => {
    const expectedSource = { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 12 };
    const service = { resolveRemovedBookSource: vi.fn() };
    const host = { getBookDocument: () => ({ source: expectedSource }), getMarkActions: () => [], getRemovalAction: () => undefined };
    const controller = new AbortController(), view: any = { _g2HomeHost: host, _g2Service: service, _g2Controller: controller, app: { fileManager: { promptForDeletion: vi.fn() } }, _requestG2NativeDeletion: vi.fn() };
    const actions = productionBookActions.call(view, "workspace-A", text, createBackupAction, refreshBookViews);
    const removed = book("trash-target", { libraryMembership: ready("removed" as const), source: ready("available" as const) });
    const eligible = actions(removed).find(action => action.id === "trash-original");
    expect(eligible?.label).toBe("Delete original file");
    const root = document.createElement("div"); document.body.append(root);
    const { ui, surfaces } = mountLibraryUi(root, { snapshot: { workspaceKey: "workspace-A", status: "ready", books: [removed] },
      isCurrent: () => true, uiText: text, onOpenBook: vi.fn(), onImport: vi.fn(), onOpenReview: vi.fn(), onOpenMaintenance: vi.fn(),
      onOpenRemovedBookBackup: vi.fn(), getBookActions: actions });
    ui.showLibrary({ membership: "removed" });
    ui.element.querySelector<HTMLButtonElement>(`[data-focus="menu:${removed.bookId}"]`)!.click();
    expect(Array.from(surfaces.scope.querySelectorAll<HTMLButtonElement>(".obe-home-library-menu-item"), item => item.textContent || ""))
      .toContain("Delete original file");
    expectedSource.path = "library/rebound.epub";
    eligible!.run!();
    expect(view._requestG2NativeDeletion).toHaveBeenCalledWith({ workspaceId: "workspace-A", bookId: "trash-target",
      expectedSource: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 12 } }, service, host, controller);
    expect(actions(book("active", { libraryMembership: ready("active" as const), source: ready("available" as const) }))
      .some(action => action.id === "trash-original")).toBe(false);
    expect(actions(book("missing", { libraryMembership: ready("removed" as const), source: ready("missing" as const) }))
      .some(action => action.id === "trash-original")).toBe(false);

    const unavailableView = { ...view, app: { fileManager: { trashFile: vi.fn() } } };
    expect(productionBookActions.call(unavailableView, "workspace-A", text, createBackupAction, refreshBookViews)(removed)
      .some(action => action.id === "trash-original")).toBe(false);
    const noApiView = { ...view, _g2Service: {} };
    expect(productionBookActions.call(noApiView, "workspace-A", text, createBackupAction, refreshBookViews)(removed)
      .some(action => action.id === "trash-original")).toBe(false);
  });

  it.each(["stale", "replace", "double", "host-error", "missing-events", "subscribe-error", "resolve-error", "lookup-event", "release-error"] as const)(
    "never passes a stale file or retries a host handoff (%s)", async mode => {
    class File { path = "root/library/book.epub"; stat = { ctime: 1, mtime: 2, size: 2 }; }
    const file = new File(), target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/book.epub", byteSize: 2 } };
    let indexed = file, resolve!: (v: unknown) => void, op = "";
    const service = { workspaceRoot: "root", resolveRemovedBookSource: vi.fn((_target, c) => {
      if (mode === "resolve-error") throw Error("could not verify");
      op = c.operationId;
      return new Promise(r => { resolve = r; });
    }) };
    const host = {}, controller = new AbortController(), promptForDeletion = vi.fn(async () => { if (mode === "host-error") throw Error("unknown outcome"); return true; });
    const refs = new Map<object, { event: string; callback: (node: File) => void }>(), notice = vi.fn(), trashFile = vi.fn();
    let triggerLookupEvent = false;
    const vault = {
      getAbstractFileByPath: () => {
        if (triggerLookupEvent) {
          triggerLookupEvent = false;
          for (const { event, callback } of refs.values()) if (event === "modify") callback(indexed);
        }
        return indexed;
      },
      on: mode === "missing-events" ? undefined : (event: string, callback: (node: File) => void) => {
        if (mode === "subscribe-error" && event === "rename") throw Error("subscription failed");
        const ref = {}; refs.set(ref, { event, callback }); return ref;
      },
      offref: (ref: object) => {
        const event = refs.get(ref)?.event;
        refs.delete(ref);
        if (mode === "release-error" && event === "rename") throw Error("subscription release could not be verified");
      },
    };
    const view = { plugin: { _v3WorkspaceId: "workspace", _v3RuntimeState: { application: { readerDataService: service } } },
      _g2Service: service, _g2HomeHost: host, _g2Controller: controller, app: { vault, fileManager: { promptForDeletion, trashFile } } };
    const request = new Function("isManagedLibraryEpubPath", "portableSourcePathKey", "TFile", "pendingNativeBookDeletions", "Notice", "uiText", "refreshG2BookRemovalViews",
      `return ${methodSource("_requestG2NativeDeletion")}`)(isManagedLibraryEpubPath, portableSourcePathKey, File, new WeakSet(),
      class { constructor(message: string) { notice(message); } }, text, vi.fn());
    const run = () => request.call(view, target, service, host, controller);
    const pending = run();
    if (mode === "stale") {
      expect(refs.size).toBe(4);
      controller.abort();
      expect(refs.size).toBe(0);
    }
    if (mode === "replace") indexed = new File();
    if (mode === "double") await run();
    if (mode === "lookup-event") triggerLookupEvent = true;
    resolve?.({ operationId: op, ok: true, value: file.path }); await pending;
    const unsupported = mode === "missing-events" || mode === "subscribe-error";
    expect(service.resolveRemovedBookSource).toHaveBeenCalledTimes(unsupported ? 0 : 1);
    expect(promptForDeletion.mock.calls).toEqual(mode === "double" || mode === "host-error" ? [[file]] : []);
    if (unsupported || ["resolve-error", "lookup-event", "release-error"].includes(mode)) expect(notice).toHaveBeenCalledOnce();
    expect(refs.size).toBe(0);
    expect(trashFile).not.toHaveBeenCalled();
  });

  it("dispatches explicit put-back, remove and Undo through the authorized host closures", async () => {
    const controller = new AbortController(), undoCommit = vi.fn(async () => { removed = false; });
    let removed = true;
    const run = vi.fn(async () => {
      if (removed) { removed = false; return {}; }
      removed = true; return { undo: undoCommit };
    });
    const host = { getBookDocument: () => undefined, getMarkActions: () => [], getRemovalAction: () => ({ removed, run }) };
    const view = { _g2HomeHost: host, _g2Service: {}, _g2Controller: controller };
    const actions = productionBookActions.call(view, "workspace-A", text, createBackupAction, refreshBookViews);
    const removedRow = book("removed", { libraryMembership: ready("removed" as const) });
    await actions(removedRow).find(action => action.id === "restore-book")!.run!();
    expect(run).toHaveBeenCalledOnce(); expect(removed).toBe(false);

    const activeRow = book("removed", { source: ready("missing" as const), libraryMembership: ready("active" as const) });
    const removal = actions(activeRow).find(action => action.id === "remove-book")!;
    const undo = await removal.run!() as { kind: string; run: () => Promise<unknown> };
    expect(undo.kind).toBe("home-library-undo"); expect(removed).toBe(true);
    await undo.run();
    expect(run).toHaveBeenCalledTimes(2); expect(undoCommit).toHaveBeenCalledOnce(); expect(removed).toBe(false);
  });

  it.each([
    ["missing original", ready("missing" as const), "Back up reading data", true],
    ["available original", ready("available" as const), "Back up this book", false],
  ] as const)("dispatches the production single-book backup action for a %s", async (_caseName, source, label, readingDataOnly) => {
    const entry = book("removed-id", { title: "Removed title", source });
    const owner = { id: "library-owner" }, openBackup = vi.fn();
    let currentWorkspaceId = "workspace-shown";
    const shownWorkspaceId = currentWorkspaceId;
    const f = mountWithBackupAction(entry, shownWorkspaceId, owner, openBackup);
    // A live plugin may now point elsewhere; the menu must retain its captured identity.
    currentWorkspaceId = "workspace-after-transition";
    expect(currentWorkspaceId).not.toBe(shownWorkspaceId);
    const item = Array.from(f.surfaces.scope.querySelectorAll<HTMLButtonElement>(".obe-home-library-menu-item"))
      .find(node => node.textContent?.includes(label))!;
    expect(item).toBeDefined(); item.click(); await settle();
    expect(openBackup).toHaveBeenCalledOnce();
    expect(openBackup).toHaveBeenCalledWith({ kind: "plugin-page", owner, ownerKind: "library",
      backupBook: { bookId: "removed-id", title: "Removed title", workspaceId: shownWorkspaceId,
        ...(readingDataOnly ? { readingDataOnly: true } : {}) },
      returnFocus: f.trigger });
    expect(f.ui.captureSession()).toMatchObject({ route: "library", membership: "active" });
    expect(f.ui.element.querySelector('.obe-home-library-removed-content')).not.toBeNull();
    expect(f.ui.element.querySelector('[data-book-id="removed-id"]')).not.toBeNull();
  });

  it("refreshes only matching open views for one book, without a full-library refresh", async () => {
    const service = {}, otherService = {}, workspaceId = "workspace-A";
    const refreshBook = vi.fn(async (_bookId: string) => undefined), otherRefresh = vi.fn(async (_bookId: string) => undefined);
    const fullRefresh = vi.fn(async () => true);
    const view = (reader: object, workspace: string, refresh: typeof refreshBook) => ({ _g2HomeHost: { refreshBook: refresh, refresh: fullRefresh },
      _g2Service: reader, _g2HomeWorkspace: workspace, _g2HomeSnapshot: { workspaceKey: workspace } });
    const matching = view(service, workspaceId, refreshBook);
    const wrongService = view(otherService, workspaceId, otherRefresh);
    const wrongWorkspace = view(service, "workspace-B", otherRefresh);
    const owner = { app: { workspace: { getLeavesOfType: vi.fn(() => [
      { view: matching }, { view: wrongService }, { view: wrongWorkspace },
    ]) } } };
    await refreshBookViews(owner, "book-1", workspaceId, service);
    expect(owner.app.workspace.getLeavesOfType).toHaveBeenCalledWith("ob-ebook-library");
    expect(refreshBook).toHaveBeenCalledOnce(); expect(refreshBook).toHaveBeenCalledWith("book-1");
    expect(otherRefresh).not.toHaveBeenCalled(); expect(fullRefresh).not.toHaveBeenCalled();
  });

  it("filters removed registrations only in the fallback renderer without mutating its backup source list", () => {
    const registered = [
      { bookId: "active", metadata: { title: "Active", authors: [] } },
      { bookId: "removed", metadata: { title: "Removed", authors: [] }, removedFromLibraryAt: "2026-11-20T00:00:00.000Z" },
    ];
    const cards: unknown[] = [], labels = vi.fn((books: unknown[]) => new Map(books.map((entry: any) => [entry.bookId, entry.bookId])));
    const grid = { empty: vi.fn(), createDiv: vi.fn(() => ({ setText: vi.fn() })) };
    const view: any = { _g2HomeUi: null, _g2LibraryUi: { input: { value: "" }, grid, count: { setText: vi.fn() } }, _g2Books: registered,
      _prepareG2LibraryCovers: vi.fn(), _showG2LibraryState: vi.fn(), _renderG2LibraryCard: (_grid: unknown, entry: unknown) => cards.push(entry),
      _g2CoverState: { updateVisible: vi.fn() }, _scheduleG2CoverSizing: vi.fn() };
    renderFallback(books => books, () => "en", labels, text).call(view);
    expect(cards).toEqual([registered[0]]);
    expect(labels).toHaveBeenCalledWith(registered);
    expect(view._g2Books).toEqual(registered);
    expect(view._g2LibraryUi.count.setText).toHaveBeenCalledWith("Books: 1");
  });

  it("renders retained records in a labeled, theme-aware mobile dialog", async () => {
    const controller = new AbortController(), signal = controller.signal, operationId = "retained-read";
    const book = { metadata: { title: "Retained title" }, libraryMetadata: { removedFromLibraryAt: "2026-11-20T00:00:00Z" },
      bookmarks: [{ locator: { quote: { exact: "Saved bookmark quote" } }, createdAt: "2026-11-20T00:00:00Z" }],
      annotations: [{ excerpt: "Saved highlight excerpt", noteMarkdown: "Saved note text" }] };
    const service = {
      loadReadingState: async () => ({ ok: true, operationId, value: { bookId: "retained-book", resume: { progress: 0.42 } } }),
      queryBook: async () => ({ ok: false, operationId, error: { code: "failed" } }),
    };
    const scope = { signal, service, current: () => true };
    const decorate = (element: HTMLElement): any => {
      const target: any = element;
      target.setText = (value: unknown) => { element.textContent = String(value); return element; };
      target.createEl = (tag: string, options: any = {}) => {
        const child = document.createElement(tag);
        if (options.cls) child.className = options.cls;
        if (options.text !== undefined) child.textContent = options.text;
        element.append(child); return decorate(child);
      };
      target.createDiv = (cls?: string) => target.createEl("div", { cls });
      return target;
    };
    class FakeModal {
      static instances: FakeModal[] = [];
      app: unknown; modalEl = document.createElement("div"); titleEl = document.createElement("h2"); contentEl = decorate(document.createElement("div"));
      onOpen?: () => void; onClose?: () => void; closed = false;
      constructor(app: unknown) {
        this.app = app; this.modalEl.className = "modal"; this.titleEl.className = "modal-title";
        const close = document.createElement("button"); close.className = "modal-close-button";
        this.modalEl.append(this.titleEl, close, this.contentEl); FakeModal.instances.push(this);
        decorate(this.titleEl);
      }
      containerEl = document.createElement('div');
      open() { this.containerEl.className = 'modal-container'; this.containerEl.append(this.modalEl); document.body.append(this.containerEl); this.onOpen?.(); }
      close() { if (this.closed) return; this.closed = true; this.onClose?.(); this.containerEl.remove(); }
    }
    const styleOverlay = new Function(`${functionSource("applyReaderOverlayTheme")}; return applyReaderOverlayTheme;`)();
    const showRetained = new Function("Modal", "loadCandidateBook", "g2Context", "requireCurrent", "getIntlLocale", "uiText",
      "applyLibraryDialogChrome", "isMobileHost", "resolveLibraryTheme", "applyReaderOverlayTheme", `return (${methodSource("_viewG2CandidateRecords")});`)(
      FakeModal, async (_service: unknown, id: string) => { expect(id).toBe("retained-book"); return book; },
      () => ({ operationId, signal }), (current: () => boolean) => { if (!current()) throw Error("stale"); }, () => "en-US", text,
      applyLibraryDialogChrome, () => true, resolveLibraryTheme, styleOverlay) as (this: unknown, workspaceId: string, bookId: string, signal: AbortSignal) => Promise<void>;
    const view = { _g2CandidateScope: () => scope, _g2HomeSession: { membership: "removed", route: "library" }, _g2Controller: controller,
      app: {}, plugin: { settings: { theme: "dark", libTheme: "sepia" } } };
    try {
      await showRetained.call(view, "workspace", "retained-book", controller.signal);
      const modal = FakeModal.instances[0];
      expect(modal.modalEl.classList.contains("obe-g2-lifecycle-modal")).toBe(true);
      expect(modal.modalEl.classList.contains("obe-g2-retained-record-modal")).toBe(true);
      expect(modal.modalEl.style.getPropertyValue("--modal-background")).toBe("#f8efdc");
      expect(modal.modalEl.style.getPropertyValue("--obe-text")).toBe("#403022");
      expect(modal.modalEl.classList.contains("obe-g2-lifecycle-modal-mobile")).toBe(false);
      expect(modal.containerEl.classList.contains("obe-g2-library-sheet-host")).toBe(true);
      expect(modal.contentEl.querySelector("button")).toBeNull();
      expect(modal.modalEl.querySelectorAll(".obe-g2-sheet-close")).toHaveLength(1);
      expect(modal.titleEl.textContent).toBe("Retained title");
      expect(modal.modalEl.querySelector(".modal-close-button")?.getAttribute("aria-label")).toBe("Close");
      expect(modal.contentEl.querySelector(".obe-g2-dialog-body")).toBeTruthy();
      expect(modal.contentEl.querySelector('[role="group"][aria-label="Progress"]')?.textContent).toContain("42%");
      expect(modal.contentEl.querySelector('[aria-label="Bookmarks"]')?.textContent).toContain("Saved bookmark quote");
      expect(modal.contentEl.querySelector('[aria-label="Notes and exports"]')?.textContent).toContain("Saved highlight excerpt");
      expect(modal.contentEl.textContent).toContain("Saved note text");
      expect(modal.contentEl.textContent).toContain("Notes unavailable");
      expect(modal.contentEl.textContent).not.toContain("retained-book");
    } finally { controller.abort(); }
  });
});
