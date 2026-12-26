import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type Result } from "../src/data/contracts";
import type { AssetImportCatalog } from "../src/data/reader-data-contracts";
import { getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";

const root = "ob-ebook-backup-2026-10-30_12-00-00-000Z--deadbeef";
const manifestSha256 = "a".repeat(64);
const token = "b".repeat(64);
const workspaceId = "11111111-2222-4333-8444-555555555555";
type Context = { operationId: string; generation: number; signal: AbortSignal; bookId?: string };
type Book = { bookId: string; title: string; hasNote: boolean };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function catalog(books: Book[]) {
  return { root, manifestSha256, profile: "full" as const, sourceWorkspaceId: workspaceId, books };
}

function plan(bookId: string, status: "new" | "reuse" | "existing" | "candidate" = "new", digest = manifestSha256,
  readingStatePolicy: "reset" | "from-backup" = "reset") {
  return { root, bookId, manifestSha256: digest, status, token, sourceMissing: false,
    ...(status === "reuse" ? { existingBookAction: "restore-source" as const, existingBookSha256: digest } : {}),
    ...(readingStatePolicy === "from-backup" ? { readingStatePolicy, savedPosition: "available" as const } : {}),
    association: "unproven" as const,
    reasons: status === "candidate" ? ["target-occupied-or-different"] : [] };
}

function discovery(context: Context, profile: "full" | "workspace" | "knowledge" = "full") {
  return okResult(context.operationId, [{ root, kind: "backup", status: "unverified", manifest: {
    backupId: "11111111-2222-4333-8444-555555555555", createdAt: "2026-10-30T12:00:00.000Z", profile, files: [],
  } }]);
}

function backupPreview(selectedRoot: string, profile: "full" | "workspace" | "knowledge" = "full", bookCount = 1) {
  return {
    kind: "restore-preview", root: selectedRoot, targetRoot: "ob-ebook", createdAt: "2026-10-30T12:00:00.000Z",
    backupId: "11111111-2222-4333-8444-555555555555", profile, workspaceId, manifestSha256,
    manifest: { createdAt: "2026-10-30T12:00:00.000Z", backupId: "11111111-2222-4333-8444-555555555555", workspaceId, profile, files: [] },
    inventory: { issues: [], counts: { books: bookCount, notes: 0, states: 0, annotations: 0, bookmarks: 0, sources: 0 } },
    blockers: [], canStage: true,
  };
}

function replaceRuntimeWithSameWorkspace(f: ReturnType<typeof fixture>): void {
  f.target._v3RuntimeState = { enabled: true, application: { readerDataService: { replacement: true } } };
}

function fixture(options: {
  books?: Book[];
  status?: "new" | "existing" | "candidate";
  inspect?: (request: { root: string; bookId: string; workspaceId: string; readingStatePolicy?: "from-backup" }, context: Context) => unknown;
  importBook?: (request: { root: string; bookId: string; token: string; workspaceId: string; readingStatePolicy?: "from-backup" }, context: Context) => unknown;
  canImport?: boolean;
  profile?: "full" | "workspace" | "knowledge";
  refresh?: () => Promise<boolean>;
} = {}) {
  const dom = new JSDOM("<!doctype html><body></body>");
  const books = options.books || [{ bookId: "book_one", title: "UI Book One", hasNote: true }];
  const profile = options.profile || "full";
  const previewRestoreNew = vi.fn(async (selectedRoot: string, context: Context) =>
    okResult(context.operationId, backupPreview(selectedRoot, profile, books.length)));
  const target: any = {
    app: { vault: {} }, settings: { v3DataEnabled: true, language: "en" }, _dataDisposed: false,
    _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: { previewRestoreNew } } },
    _canImportV3BookAssetsFromSettings: vi.fn(() => options.canImport !== false),
    _inspectV3BookAssetsFromSettings: vi.fn(async (request: { root: string; bookId: string; workspaceId: string; readingStatePolicy?: "from-backup" }, context: Context) =>
      options.inspect ? options.inspect(request, context) : okResult(context.operationId,
        plan(request.bookId, options.status || "new", manifestSha256, request.readingStatePolicy || "reset"))),
    _importV3BookAssetsFromSettings: vi.fn(async (request: { root: string; bookId: string; token: string; workspaceId: string; readingStatePolicy?: "from-backup" }, context: Context) =>
      options.importBook ? options.importBook(request, context) : okResult(context.operationId, {
        kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [],
        ...(request.readingStatePolicy === "from-backup" ? { readingStatePolicy: "from-backup", savedPosition: "available" } : {}),
      })),
    _refreshV3AssetImportViews: vi.fn(options.refresh || (async () => true)),
    _openV3AssetImportNote: vi.fn(async (_request: unknown, context: Context) => okResult(context.operationId, true)),
    _createV3EmptyWorkspaceFromSettings: vi.fn(),
    openLibrary: vi.fn(async () => undefined),
    _v3BackupRestoreDialog: { close: vi.fn() },
  };
  const listAssetImportBooks = vi.fn(async (_vault: unknown, selectedRoot: string, context: Context): Promise<Result<AssetImportCatalog>> =>
    profile === "knowledge"
      ? errorResult(context.operationId, createDomainError("unsupported", { message: "Knowledge-only packages cannot import complete book assets" }))
      : okResult(context.operationId, { ...catalog(books), root: selectedRoot,
        profile: profile === "workspace" ? "workspace" as const : "full" as const }));
  const discoverBackups = vi.fn(async (_vault: unknown, context: Context) => discovery(context, profile));
  const deps = {
    createContext: (operationId: string, signal: AbortSignal) => ({ operationId: `${operationId}-${crypto.randomUUID()}`, generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { void action(); },
    vaultAdapter: () => ({} as never),
    discoverBackups,
    listAssetImportBooks,
  };
  const mount = () => mountBackupRestoreSettings(target, dom.window.document.body, deps);
  let mounted = mount();
  return { dom, target, books, deps, previewRestoreNew, listAssetImportBooks, discoverBackups, mount, get mounted() { return mounted; },
    remount() { mounted.dispose(); dom.window.document.body.replaceChildren(); mounted = mount(); } };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for selected-book UI task");
}

async function waitTask(f: ReturnType<typeof fixture>, kind: string): Promise<void> {
  if (kind === "asset-inspect") { await settle(); return; } // Row selection is intent; commit-time inspection happens inside Restore selected.
  await waitFor(() => getBackupRestoreTaskState(f.target).operation === null
    && (kind === "asset-import" ? getBackupRestoreTaskState(f.target).lastBusinessResult?.kind === kind
      : kind === "asset-books" ? f.listAssetImportBooks.mock.calls.length > 0
        : getBackupRestoreTaskState(f.target).lastResult?.kind === kind));
}

async function selectDiscoveredBackup(f: ReturnType<typeof fixture>): Promise<void> {
  const doc = f.dom.window.document;
  doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
  const sourceMode = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-source-mode")!;
  sourceMode.value = "existing"; sourceMode.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
  expect((doc.querySelector(".obe-v3-restore-card") as HTMLElement).hidden).toBe(false);
  expect((doc.querySelector(".obe-v3-backup-card") as HTMLElement).hidden).toBe(true);
  doc.querySelector<HTMLButtonElement>(".obe-v3-backup-discover")!.click();
  await waitTask(f, "discover");
  const choices = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
  choices.value = root; choices.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
  await waitFor(() => getBackupRestoreTaskState(f.target).operation === null && f.previewRestoreNew.mock.calls.length === 1);
}

async function selectAssetPackage(f: ReturnType<typeof fixture>): Promise<void> {
  await selectDiscoveredBackup(f);
  await waitFor(() => getBackupRestoreTaskState(f.target).operation === null
    && f.listAssetImportBooks.mock.calls.length === 1
    && f.dom.window.document.querySelectorAll(".obe-v3-asset-import-book").length === f.books.length);
}

function selectBook(dom: JSDOM, bookId: string): HTMLInputElement {
  const checkbox = Array.from(dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox"))
    .find(input => input.value === bookId);
  if (!checkbox) throw new Error(`Book checkbox missing: ${bookId}`);
  checkbox.click();
  return checkbox;
}

function primaryActionButton(dom: JSDOM): HTMLButtonElement | null {
  return dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary");
}

function restoreSelected(dom: JSDOM): HTMLButtonElement {
  const button = primaryActionButton(dom);
  if (!button) throw new Error("Catalog-level Restore selected action was not offered");
  expect(button.textContent).toBe("Restore selected");
  expect(button.disabled).toBe(false);
  button.click();
  return button;
}

describe("selected-book backup import UI", () => {
  it("offers one workflow and one source method at a time without starting any task", () => {
    const f = fixture(), doc = f.dom.window.document;
    expect((doc.querySelector(".obe-v3-backup-card") as HTMLElement).hidden).toBe(false);
    expect((doc.querySelector(".obe-v3-restore-card") as HTMLElement).hidden).toBe(true);
    doc.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
    const source = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-source-mode")!;
    for (const mode of ["zip", "directory", "existing"]) {
      source.value = mode; source.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      for (const candidate of ["zip", "directory", "existing"]) {
        expect((doc.querySelector(`.obe-v3-backup-source-${candidate}`) as HTMLElement).hidden).toBe(candidate !== mode);
      }
    }
    expect(doc.querySelector(".obe-v3-workflow-restore")?.getAttribute("aria-pressed")).toBe("true");
    expect(getBackupRestoreTaskState(f.target).operation).toBeNull();
    expect(f.discoverBackups).not.toHaveBeenCalled();
    expect(f.target._inspectV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("merges checks into stable selection rows and hides them behind a compact result", async () => {
    const f = fixture({ books: [{ bookId: "book_one", title: "One", hasNote: true }, { bookId: "book_two", title: "Two", hasNote: true }] });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click(); await waitTask(f, "asset-inspect");
    const doc = f.dom.window.document;
    expect(doc.querySelectorAll(".obe-v3-asset-import-book")).toHaveLength(2);
    expect(doc.querySelectorAll(".obe-v3-asset-import-book.obe-v3-asset-import-plan")).toHaveLength(2);
    expect(doc.querySelectorAll(".obe-v3-asset-import-open-note")).toHaveLength(2);
    expect(Array.from(doc.querySelectorAll<HTMLElement>(".obe-v3-asset-import-book")).map(row => row.dataset.obeAssetStatus)).toEqual(["new", "new"]);
    const stableSelection = doc.querySelector<HTMLElement>(".obe-v3-asset-import-selection")!;
    restoreSelected(f.dom); await waitTask(f, "asset-import");
    expect(doc.querySelector(".obe-v3-asset-import-selection") === stableSelection).toBe(true);
    expect(stableSelection.hidden).toBe(true);
    expect(doc.querySelector<HTMLElement>(".obe-v3-asset-import-controls")!.hidden).toBe(true);
    const completedChecks = f.target._inspectV3BookAssetsFromSettings.mock.calls.length;
    doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-checkbox")!.click();
    await settle();
    expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes(completedChecks);
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledTimes(2);
    expect(doc.querySelector(".obe-v3-asset-import-confirm")).toBeNull();
    expect((doc.querySelector(".obe-v3-backup-source-picker") as HTMLElement).hidden).toBe(true);
    expect(doc.querySelector(".obe-v3-asset-import-summary")?.textContent).toContain("New books added: 2 · Existing books restored: 0 · Already present: 0 · Needs review: 0 · Not processed: 0");
    expect(doc.querySelector<HTMLDetailsElement>(".obe-v3-asset-import-result-details")!.open).toBe(false);
    expect(doc.querySelectorAll(".obe-v3-asset-import-result-published")).toHaveLength(2);
    expect(f.target.openLibrary).not.toHaveBeenCalled();
    doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-open-library")!.click(); await settle();
    expect(f.target.openLibrary).toHaveBeenCalledOnce();
    expect(f.target._v3BackupRestoreDialog.close).toHaveBeenCalledOnce();
    doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-choose-again")!.click();
    expect(doc.querySelector(".obe-v3-asset-import-summary")).toBeNull();
    expect(doc.querySelectorAll(".obe-v3-asset-import-checkbox")).toHaveLength(2);
    expect(Array.from(doc.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox")).every(input => !input.checked)).toBe(true);
    expect(Array.from(doc.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox")).every(input => input.disabled)).toBe(true);
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledTimes(2);
    f.mounted.dispose(); f.dom.window.close();
  });

  it.each(["published", "existing"]) ("does not rebind an old %s result note to another workspace", async status => {
    const f = fixture({ importBook: async (request, context) => okResult(context.operationId, {
      kind: "asset-import", bookId: request.bookId, status, sourceMissing: false, association: "proven", reasons: [],
    }) });
    await selectAssetPackage(f); selectBook(f.dom, "book_one"); await waitTask(f, "asset-inspect");
    restoreSelected(f.dom); await waitTask(f, "asset-import");
    const oldNote = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-result .obe-v3-asset-import-open-note")!;
    expect(oldNote.textContent).toBe("Open Markdown note");
    const nextWorkspace = "22222222-3333-4444-8555-666666666666";
    f.target._v3WorkspaceId = f.target._v3ExpectedWorkspaceId = nextWorkspace;
    replaceRuntimeWithSameWorkspace(f);
    oldNote.click(); await settle();
    expect(f.target._openV3AssetImportNote).not.toHaveBeenCalled();
    f.remount();
    const backupNote = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-result .obe-v3-asset-import-open-note")!;
    expect(backupNote.textContent).toBe("Open note from backup");
    backupNote.click(); await settle();
    expect(f.target._openV3AssetImportNote).toHaveBeenCalledOnce();
    expect(f.target._openV3AssetImportNote.mock.calls[0]![0]).toMatchObject({ root, bookId: "book_one", workspaceId: nextWorkspace, origin: "backup" });
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("counts books while importing and reports completion when a late Stop did not leave any book unprocessed", async () => {
    const pending = deferred<unknown>();
    const f = fixture({ books: [{ bookId: "book_one", title: "One", hasNote: false }, { bookId: "book_two", title: "Two", hasNote: false }],
      importBook: async (request, context) => request.bookId === "book_two" ? pending.promise
        : okResult(context.operationId, { kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [] }) });
    await selectAssetPackage(f); f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    await waitTask(f, "asset-inspect"); restoreSelected(f.dom);
    await waitFor(() => f.target._importV3BookAssetsFromSettings.mock.calls.length === 2);
    expect(f.dom.window.document.querySelector(".obe-v3-backup-progress-count")?.textContent).toBe("Processed 1 of 2 books");
    expect(f.dom.window.document.querySelector<HTMLElement>(".obe-v3-asset-import-selection")!.hidden).toBe(true);
    expect(f.dom.window.document.querySelector<HTMLElement>(".obe-v3-asset-import-controls")!.hidden).toBe(true);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!.click();
    pending.resolve(okResult("late", { kind: "asset-import", bookId: "book_two", status: "published", sourceMissing: false, association: "proven", reasons: [] }));
    await waitTask(f, "asset-import");
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.outcome).toBe("completed");
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-summary")?.textContent).toContain("Selected-book task finished");
    expect(f.dom.window.document.querySelectorAll(".obe-v3-asset-import-result-published")).toHaveLength(2);
    f.mounted.dispose(); f.dom.window.close();
  });

  it("selects only unprocessed books after Stop and requires a fresh direct restore action", async () => {
    const pending = deferred<unknown>();
    let imports = 0;
    const f = fixture({ books: [{ bookId: "book_one", title: "One", hasNote: false }, { bookId: "book_two", title: "Two", hasNote: false }],
      importBook: async (request, context) => ++imports === 1 ? pending.promise
        : okResult(context.operationId, { kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [] }) });
    await selectAssetPackage(f); f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    await waitTask(f, "asset-inspect"); restoreSelected(f.dom);
    await waitFor(() => f.target._importV3BookAssetsFromSettings.mock.calls.length === 1);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!.click();
    pending.resolve(okResult("late", { kind: "asset-import", bookId: "book_one", status: "published", sourceMissing: false, association: "proven", reasons: [] }));
    await waitTask(f, "asset-import");
    f.target._inspectV3BookAssetsFromSettings.mockClear();
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-check-remaining")!.click();
    expect(f.target._inspectV3BookAssetsFromSettings).not.toHaveBeenCalled(); // Selecting leftovers does not perform a write check.
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect(primaryActionButton(f.dom)?.disabled).toBe(false);
    expect(Array.from(f.dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox")).filter(input => input.checked).map(input => input.value)).toEqual(["book_two"]);
    restoreSelected(f.dom); await waitTask(f, "asset-import");
    expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect(f.target._inspectV3BookAssetsFromSettings.mock.calls[0]![0].bookId).toBe("book_two");
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledTimes(2);
    expect(f.target._importV3BookAssetsFromSettings.mock.calls[1]![0].bookId).toBe("book_two");
    f.mounted.dispose(); f.dom.window.close();
  });

  it("uses the direct restore action, freshly re-inspects before writing, and never exposes plan tokens", async () => {
    const f = fixture();
    f.target._v3RuntimeState.runtimePrivateMarker = "runtime-private-marker";
    f.target._v3RuntimeState.application.readerDataService.servicePrivateMarker = "service-private-marker";
    await selectAssetPackage(f);
    expect((f.dom.window.document.querySelector(".obe-v3-asset-import-checkbox") as HTMLInputElement).checked).toBe(false);
    selectBook(f.dom, "book_one");
    await waitTask(f, "asset-inspect");
    const initial = getBackupRestoreTaskState(f.target);
    expect(initial.operation).toBeNull();
    expect(JSON.stringify(initial)).not.toContain(token);
    expect(JSON.stringify(initial)).not.toContain("runtime-private-marker");
    expect(JSON.stringify(initial)).not.toContain("service-private-marker");
    expect(primaryActionButton(f.dom)?.disabled).toBe(false);

    const action = restoreSelected(f.dom);
    await waitTask(f, "asset-import");
    expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes(3); // Catalog reset, position option, and fresh pre-write observations.
    expect(f.target._inspectV3BookAssetsFromSettings.mock.calls.map((call: [unknown, Context]) => call[1].operationId)).toEqual([
      expect.stringMatching(/^backup-restore-asset-books-/), expect.stringMatching(/^backup-restore-asset-books-/),
      expect.stringMatching(/^backup-restore-asset-import-/),
    ]);
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect(f.target._importV3BookAssetsFromSettings.mock.calls[0]![0]).toMatchObject({ root, bookId: "book_one", token, workspaceId });
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.outcome).toBe("completed");
    expect(f.dom.window.document.body.textContent).toContain("New book assets imported");
    expect(action.isConnected).toBe(true);
    expect(action.hidden).toBe(true);
    f.mounted.dispose(); f.dom.window.close();
  });

  it("uses current selected-book inputs at dispatch rather than a stale selection", async () => {
    const f = fixture({ books: [{ bookId: "book_one", title: "One", hasNote: false }, { bookId: "book_two", title: "Two", hasNote: false }] });
    await selectAssetPackage(f);
    selectBook(f.dom, "book_one");
    const action = primaryActionButton(f.dom)!;
    selectBook(f.dom, "book_one");
    expect(action.disabled).toBe(true);
    action.click();
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    selectBook(f.dom, "book_two");
    action.click();
    await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect(f.target._importV3BookAssetsFromSettings.mock.calls[0]![0].bookId).toBe("book_two");
    f.mounted.dispose(); f.dom.window.close();
  });

  it("rejects a direct restore action after the captured reader runtime changes, even if the workspace ID is unchanged", async () => {
    const f = fixture();
    await selectAssetPackage(f);
    selectBook(f.dom, "book_one");
    replaceRuntimeWithSameWorkspace(f);
    primaryActionButton(f.dom)!.click();
    await settle();
    expect(f.target._v3WorkspaceId).toBe(workspaceId);
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("keeps the first published book and stops after the runtime changes to another service", async () => {
    const f = fixture({ books: [
      { bookId: "book_one", title: "One", hasNote: false },
      { bookId: "book_two", title: "Two", hasNote: false },
    ], importBook: async (request, context) => {
      if (request.bookId === "book_one") replaceRuntimeWithSameWorkspace(f);
      return okResult(context.operationId, { kind: "asset-import", bookId: request.bookId,
        status: "published", sourceMissing: false, association: "proven", reasons: [] });
    } });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    restoreSelected(f.dom);
    await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect((getBackupRestoreTaskState(f.target).lastBusinessResult?.result as any).books).toMatchObject([
      { bookId: "book_one", status: "published" }, { bookId: "book_two", status: "unprocessed" },
    ]);
    f.mounted.dispose(); f.dom.window.close();
  });

  it("does not commit when the runtime changes while a fresh per-book inspection is pending", async () => {
    const pending = deferred<unknown>();
    let inspections = 0;
    const f = fixture({ books: [
      { bookId: "book_one", title: "One", hasNote: false },
      { bookId: "book_two", title: "Two", hasNote: false },
    ], inspect: async (request, context) => {
      inspections++;
      // Four catalog checks (reset + position for each book) precede the first fresh pre-write check.
      return inspections === 5 ? pending.promise : okResult(context.operationId, plan(request.bookId,
        request.readingStatePolicy ? "new" : "new", manifestSha256, request.readingStatePolicy || "reset"));
    } });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    restoreSelected(f.dom);
    await waitFor(() => inspections === 5);
    replaceRuntimeWithSameWorkspace(f);
    pending.resolve(okResult("fresh", plan("book_one")));
    await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect((getBackupRestoreTaskState(f.target).lastBusinessResult?.result as any).books).toMatchObject([
      { bookId: "book_one", status: "failed" }, { bookId: "book_two", status: "unprocessed" },
    ]);
    f.mounted.dispose(); f.dom.window.close();
  });

  it.each(["new", "existing", "candidate"] as const)("routes %s native-note requests to the safe source", async status => {
    const f = fixture({ status });
    await selectAssetPackage(f);
    const selector = f.dom.window.document.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="book_one"]')!;
    expect(selector.disabled).toBe(status !== "new");
    selectBook(f.dom, "book_one");
    if (status !== "new") {
      expect(selector.checked).toBe(false);
      expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledOnce();
      expect(getBackupRestoreTaskState(f.target).lastResult?.kind).toBe("preview");
    }
    expect(primaryActionButton(f.dom)?.disabled).toBe(status !== "new");
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    if (status === "candidate") expect(f.dom.window.document.body.textContent).toContain("needs review");
    if (status === "existing") {
      expect(f.dom.window.document.body.textContent).toContain("no files were written and current progress is kept");
      expect(f.dom.window.document.body.textContent).not.toContain("association is not proven");
    }
    const note = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-plan .obe-v3-asset-import-open-note")!;
    expect(note.textContent).toBe(status === "existing" ? "Open Markdown note" : "Open note from backup");
    note.click(); await settle();
    const openRequest = f.target._openV3AssetImportNote.mock.calls[0]![0];
    expect(openRequest).toMatchObject({ bookId: "book_one", ...(status !== "existing" ? { origin: "backup" } : {}) });
    if (status === "existing") expect(openRequest).not.toHaveProperty("origin");
    f.mounted.dispose(); f.dom.window.close();
  });

  it("counts same-ID original restoration separately from newly added books", async () => {
    const books = [
      { bookId: "new_book", title: "New book", hasNote: false },
      { bookId: "existing_book", title: "Existing book", hasNote: false },
    ];
    const inspect = (request: { root: string; bookId: string; workspaceId: string; readingStatePolicy?: "from-backup" }, context: Context) => {
      const planned = plan(request.bookId, request.bookId === "existing_book" ? "reuse" : "new", manifestSha256,
        request.readingStatePolicy || "reset");
      return okResult(context.operationId, request.bookId === "existing_book"
        ? { ...planned, readingRecordsDiffer: true as const, canReviewReadingRecords: true as const } : planned);
    };
    const importBook = vi.fn(async (request: { root: string; bookId: string; token: string; workspaceId: string; readingStatePolicy?: "from-backup" }, context: Context) =>
      okResult(context.operationId, { kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false,
        association: "proven", reasons: [], ...(request.bookId === "existing_book"
          ? { existingBookAction: "restore-source", readingRecordsDiffer: true } : {}) }));
    const f = fixture({ books, inspect, importBook });
    const open = vi.fn(async (_request: unknown, _owner: { signal: AbortSignal; current(): boolean }) => {});
    f.target._openV3BookRecordImportFromBackup = open;
    try {
      await selectAssetPackage(f);
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
      expect(f.dom.window.document.querySelector(".obe-v3-asset-import-selection-summary")?.textContent).toContain("Selected: 2");
      expect(Array.from(f.dom.window.document.querySelectorAll<HTMLElement>(".obe-v3-asset-import-book")).map(row => row.dataset.obeAssetStatus))
        .toEqual(["new", "reuse"]);
      const review = f.dom.window.document.querySelector<HTMLButtonElement>('.obe-v3-asset-import-book[data-obe-asset-book-id="existing_book"] .obe-v3-asset-record-review')!;
      expect(review.disabled).toBe(false); review.click(); await settle();
      expect(open).toHaveBeenCalledOnce();
      expect(primaryActionButton(f.dom)?.hidden).toBe(true); // Review has its own screen; it does not dispatch the selected restore.
      Array.from(f.dom.window.document.querySelectorAll<HTMLButtonElement>(".obe-v3-backup-record-review button"))
        .find(button => button.textContent === "Cancel")!.click();
      expect(primaryActionButton(f.dom)?.disabled).toBe(false);
      restoreSelected(f.dom); await waitTask(f, "asset-import");
      const summary = f.dom.window.document.querySelector(".obe-v3-asset-import-summary")?.textContent;
      expect(summary).toContain("New books added: 1 · Existing books restored: 1 · Already present: 0 · Needs review: 0 · Not processed: 0");
      expect(summary).not.toContain("New books added: 2");
      expect(f.dom.window.document.querySelector<HTMLElement>(".obe-v3-backup-statebar-text")?.hidden).toBe(true);
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ books: [
        { bookId: "new_book", status: "published" },
        { bookId: "existing_book", status: "published", existingBookAction: "restore-source" },
      ] });
    } finally { f.mounted.dispose(); f.dom.window.close(); }
  });

  it("keeps record review separate from the selected-book restore action", async () => {
    const books = [{ bookId: "review_me", title: "Needs review", hasNote: true }, { bookId: "add_me", title: "New book", hasNote: false }];
    const importBook = vi.fn(async (request: { root: string; bookId: string; token: string; workspaceId: string; readingStatePolicy?: "from-backup" }, context: Context) =>
      okResult(context.operationId, { kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false,
        association: "proven", reasons: [], ...(request.readingStatePolicy === "from-backup"
          ? { readingStatePolicy: "from-backup", savedPosition: "available" } : {}) }));
    const f = fixture({ books, importBook, inspect: (request, context) => {
      const status = request.bookId === "review_me" ? "candidate" : "new";
      const inspected = plan(request.bookId, status, manifestSha256, request.readingStatePolicy || "reset");
      return okResult(context.operationId, status === "candidate"
        ? { ...inspected, readingRecordsDiffer: true as const, canReviewReadingRecords: true as const } : inspected);
    } });
    const open = vi.fn(async (_request: unknown, _owner: { signal: AbortSignal; current(): boolean }) => {});
    f.target._openV3BookRecordImportFromBackup = open;
    try {
      await selectAssetPackage(f);
      selectBook(f.dom, "add_me");
      const doc = f.dom.window.document;
      const review = doc.querySelector<HTMLButtonElement>('.obe-v3-asset-import-book[data-obe-asset-book-id="review_me"] .obe-v3-asset-record-review')!;
      expect(review.disabled).toBe(false);
      expect(doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="review_me"]')?.disabled).toBe(true);
      review.click(); await settle();
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bookId: "review_me",
        selection: { kind: "selected-backup", root, manifestSha256, bookId: "review_me" } }),
      expect.objectContaining({ current: expect.any(Function), refresh: expect.any(Function) }));
      expect(primaryActionButton(f.dom)?.hidden).toBe(true);
      Array.from(doc.querySelectorAll<HTMLButtonElement>(".obe-v3-backup-record-review button"))
        .find(button => button.textContent === "Cancel")!.click();
      expect(primaryActionButton(f.dom)?.disabled).toBe(false);
      restoreSelected(f.dom); await waitTask(f, "asset-import");
      expect(importBook).toHaveBeenCalledOnce();
      expect(importBook.mock.calls[0]![0].bookId).toBe("add_me");
    } finally { f.mounted.dispose(); f.dom.window.close(); }
  });

  it.each([false, true])("uses actual existing-original-missing evidence, not package sourceMissing (domain flag=%s)", async existingOriginalMissing => {
    const f = fixture({ inspect: (request, context) => okResult(context.operationId, {
      ...plan(request.bookId, "existing"), sourceMissing: true,
      ...(existingOriginalMissing ? { existingOriginalMissing: true as const } : {}),
    }) });
    try {
      await selectAssetPackage(f);
      const status = f.dom.window.document.querySelector(".obe-v3-asset-import-book-status")?.textContent;
      if (existingOriginalMissing) expect(status).toBe("Reading records already exist; the original book is still missing");
      else {
        expect(status).toBe("Book assets already exist; no files were written and current progress is kept");
        expect(status).not.toContain("original book is still missing");
      }
    } finally { f.mounted.dispose(); f.dom.window.close(); }
  });

  it("keeps an inspection conflict read-only and does not offer a writable plan", async () => {
    const f = fixture({ inspect: async (_request, context) => errorResult(context.operationId,
      createDomainError("conflict", { message: "target observation changed" })) });
    await selectAssetPackage(f);
    const selector = f.dom.window.document.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="book_one"]')!;
    expect(selector.disabled).toBe(true);
    selectBook(f.dom, "book_one");
    expect(selector.checked).toBe(false);
    expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect(primaryActionButton(f.dom)?.disabled).toBe(true);
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect(f.dom.window.document.body.textContent).toContain("Book needs review; no files will be written");
    expect(f.dom.window.document.body.textContent).toContain("target observation changed");
    const details = f.dom.window.document.querySelector<HTMLDetailsElement>(".obe-v3-asset-import-panel details");
    expect(details?.open).toBe(false);
    f.mounted.dispose(); f.dom.window.close();
  });

  it("fails closed when V3 identity/gate is unavailable and never initializes a workspace", async () => {
    const f = fixture({ canImport: false });
    await selectAssetPackage(f);
    const checkbox = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-import-checkbox")!;
    expect(checkbox.disabled).toBe(true);
    expect(f.dom.window.document.body.textContent).toContain("To import reading assets, open an enabled reading library whose identity has been verified.");
    expect(f.target._inspectV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect(f.target._createV3EmptyWorkspaceFromSettings).not.toHaveBeenCalled();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("does not migrate knowledge-only Markdown packages as book assets", async () => {
    const f = fixture({ profile: "knowledge" });
    await selectDiscoveredBackup(f);
    expect(f.dom.window.document.body.textContent).toContain("contains readable Markdown notes only and cannot create a reading library.");
    expect(f.listAssetImportBooks).not.toHaveBeenCalled();
    expect(f.target._inspectV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("counts two workspace-only outcomes as reading records rather than new books with originals", async () => {
    const f = fixture({ profile: "workspace", books: [{ bookId: "book_one", title: "One", hasNote: true }, { bookId: "book_two", title: "Two", hasNote: true }],
      inspect: async (request, context) => okResult(context.operationId, { ...plan(request.bookId), sourceMissing: true }),
      importBook: async (request, context) => okResult(context.operationId, { kind: "asset-import", bookId: request.bookId,
        status: "published", sourceMissing: true, association: "proven", reasons: [] }) });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    await waitTask(f, "asset-inspect");
    expect(f.dom.window.document.querySelector(".obe-v3-backup-catalog-summary")?.textContent).toContain("Reading data only, without original books");
    restoreSelected(f.dom);
    await waitTask(f, "asset-import");
    const summary = f.dom.window.document.querySelector(".obe-v3-asset-import-summary")?.textContent;
    expect(summary).toContain("Books with restored reading records: 2 · no originals included");
    expect(summary).not.toContain("New books added");
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-panel")?.textContent).toContain("original text remains unavailable");
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ books: [{ sourceMissing: true }, { sourceMissing: true }] });
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-result .obe-v3-asset-import-open-note")).not.toBeNull();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("preserves earlier publication, reports a failed book and leaves later books unprocessed", async () => {
    const f = fixture({ books: [
      { bookId: "book_one", title: "One", hasNote: false },
      { bookId: "book_two", title: "Two", hasNote: true },
      { bookId: "book_three", title: "Three", hasNote: true },
    ], importBook: async (request, context) => request.bookId === "book_one"
      ? okResult(context.operationId, { kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [] })
      : errorResult(context.operationId, createDomainError("partial", { message: "publication interrupted" })) });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    restoreSelected(f.dom);
    await waitTask(f, "asset-import");
    const result = getBackupRestoreTaskState(f.target).lastBusinessResult;
    expect(result?.outcome).toBe("partial");
    expect((result?.result as any).books).toMatchObject([
      { bookId: "book_one", status: "published" },
      { bookId: "book_two", status: "failed", needsReview: true },
      { bookId: "book_three", status: "unprocessed" },
    ]);
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledTimes(2);
    expect(f.target._refreshV3AssetImportViews).toHaveBeenCalledOnce();
    expect(result?.result).toMatchObject({ refreshPending: false });
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-refresh")).toBeNull();
    expect(f.dom.window.document.body.textContent).toContain("New book assets imported");
    expect(f.dom.window.document.body.textContent).toContain("verify before any further action");
    expect(f.dom.window.document.body.textContent).toContain("Book not processed");
    expect(f.dom.window.document.body.textContent).not.toContain("Selected-book import completed");
    const details = f.dom.window.document.querySelector<HTMLDetailsElement>(".obe-v3-asset-import-result-details")!;
    expect(details.open).toBe(true);
    const detailsSummary = details.querySelector("summary")!;
    detailsSummary.click(); await settle();
    expect(details.open).toBe(false);
    detailsSummary.click(); await settle();
    expect(details.open).toBe(true);
    for (const status of ["failed", "unprocessed"]) {
      const note = f.dom.window.document.querySelector<HTMLButtonElement>(`.obe-v3-asset-import-result-${status} .obe-v3-asset-import-open-note`)!;
      expect(note.textContent).toBe("Open note from backup");
      note.click(); await settle();
      expect(f.target._openV3AssetImportNote.mock.calls.at(-1)![0]).toMatchObject({ origin: "backup" });
    }
    f.mounted.dispose(); f.dom.window.close();
  });

  it.each([true, false])("preserves a stopped book's late success and the observed refresh result (refreshed=%s)", async refreshed => {
    const pending = deferred<unknown>();
    const refresh = vi.fn().mockResolvedValueOnce(refreshed).mockResolvedValue(true);
    const f = fixture({ refresh, books: [
      { bookId: "book_one", title: "One", hasNote: false },
      { bookId: "book_two", title: "Two", hasNote: false },
    ], importBook: async (_request, _context) => pending.promise });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    restoreSelected(f.dom);
    await waitFor(() => f.target._importV3BookAssetsFromSettings.mock.calls.length === 1);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!.click();
    expect(getBackupRestoreTaskState(f.target).operation?.status).toBe("stopping");
    pending.resolve(okResult("late", { kind: "asset-import", bookId: "book_one", status: "published", sourceMissing: false, association: "proven", reasons: [] }));
    await waitTask(f, "asset-import");
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.outcome).toBe("partial");
    expect((getBackupRestoreTaskState(f.target).lastBusinessResult?.result as any).books).toMatchObject([
      { bookId: "book_one", status: "published" }, { bookId: "book_two", status: "unprocessed" },
    ]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-summary")?.textContent).toContain("Selected-book import stopped");
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-summary")?.textContent).toContain("New books added: 1 · Existing books restored: 0 · Already present: 0 · Needs review: 0 · Not processed: 1");
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-summary")?.textContent).not.toContain("failed book");
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ refreshPending: !refreshed, stopRequested: true });
    const retry = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-refresh");
    expect(Boolean(retry)).toBe(!refreshed);
    if (retry) {
      retry.click(); await waitTask(f, "asset-refresh");
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(getBackupRestoreTaskState(f.target).lastBusinessResult).toMatchObject({ outcome: "partial", result: { refreshPending: false } });
    }
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("keeps a running batch application-owned across settings hide/remount", async () => {
    const pending = deferred<unknown>();
    const f = fixture({ importBook: async (_request, _context) => pending.promise });
    await selectAssetPackage(f);
    selectBook(f.dom, "book_one");
    restoreSelected(f.dom);
    await waitFor(() => f.target._importV3BookAssetsFromSettings.mock.calls.length === 1);
    f.remount();
    expect(getBackupRestoreTaskState(f.target).operation?.kind).toBe("asset-import");
    expect(f.dom.window.document.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Importing selected books");
    expect(f.dom.window.document.querySelector<HTMLElement>(".obe-v3-asset-import-selection")!.hidden).toBe(true);
    expect(f.dom.window.document.querySelector<HTMLElement>(".obe-v3-asset-import-controls")!.hidden).toBe(true);
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    pending.resolve(okResult("late", { kind: "asset-import", bookId: "book_one", status: "published", sourceMissing: false, association: "proven", reasons: [] }));
    await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("retries a failed view refresh without repeating any asset import", async () => {
    const refresh = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const f = fixture({ refresh });
    await selectAssetPackage(f);
    selectBook(f.dom, "book_one");
    restoreSelected(f.dom);
    await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ refreshPending: true });
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-refresh")!.click();
    await waitTask(f, "asset-refresh");
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ refreshPending: false });
    f.mounted.dispose(); f.dom.window.close();
  });

  it("stops before writing if the source manifest changes after selection", async () => {
    const f = fixture({ books: [
      { bookId: "book_one", title: "One", hasNote: false },
      { bookId: "book_two", title: "Two", hasNote: false },
    ], inspect: async (request, context) => {
      const call = f.target._inspectV3BookAssetsFromSettings.mock.calls.length;
      // The source changes after the catalog observations, at the first commit-time check.
      return okResult(context.operationId, plan(request.bookId, "new", call > 4 ? "c".repeat(64) : manifestSha256,
        request.readingStatePolicy || "reset"));
    } });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    restoreSelected(f.dom);
    await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect((getBackupRestoreTaskState(f.target).lastBusinessResult?.result as any).books).toMatchObject([
      { bookId: "book_one", status: "failed" }, { bookId: "book_two", status: "unprocessed" },
    ]);
    f.mounted.dispose(); f.dom.window.close();
  });

  it("records a late first-book success but refuses the next book after target identity changes", async () => {
    const f = fixture({ books: [
      { bookId: "book_one", title: "One", hasNote: false },
      { bookId: "book_two", title: "Two", hasNote: false },
    ], importBook: async (request, context) => {
      f.target._v3WorkspaceId = "another-target";
      return okResult(context.operationId, { kind: "asset-import", bookId: request.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [] });
    } });
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    restoreSelected(f.dom);
    await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).toHaveBeenCalledOnce();
    expect((getBackupRestoreTaskState(f.target).lastBusinessResult?.result as any).books).toMatchObject([
      { bookId: "book_one", status: "published" }, { bookId: "book_two", status: "unprocessed" },
    ]);
    f.mounted.dispose(); f.dom.window.close();
  });

  it("opens only the selected source note through the host action", async () => {
    const f = fixture();
    await selectAssetPackage(f);
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-open-note")!.click();
    await settle();
    expect(f.target._openV3AssetImportNote).toHaveBeenCalledOnce();
    expect(f.target._openV3AssetImportNote.mock.calls[0]![0]).toEqual({
      workspaceId, bookId: "book_one", root, manifestSha256, origin: "backup",
    });
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    f.mounted.dispose(); f.dom.window.close();
  });

  it("preserves selection across filtering and selects all only among visible eligible rows", async () => {
    const f = fixture({ books: [
      { bookId: "alpha", title: "Alpha", hasNote: false },
      { bookId: "beta", title: "Beta", hasNote: false },
      { bookId: "gamma", title: "Gamma", hasNote: false },
    ] });
    await selectAssetPackage(f);
    const doc = f.dom.window.document;
    const search = doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
    const catalogInspections = f.target._inspectV3BookAssetsFromSettings.mock.calls.length;
    selectBook(f.dom, "alpha");
    search.value = "Beta"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    expect(doc.querySelector<HTMLElement>('.obe-v3-asset-import-book[data-obe-asset-book-id="alpha"]')!.hidden).toBe(true);
    expect(doc.querySelector<HTMLInputElement>('.obe-v3-asset-import-checkbox[value="alpha"]')!.checked).toBe(true);
    selectBook(f.dom, "beta");
    expect(doc.querySelector(".obe-v3-asset-import-selection-summary")?.textContent).toContain("Selected: 2 · Hidden by filter: 1");
    search.value = "Gamma"; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    expect(doc.querySelector(".obe-v3-asset-import-selection-summary")?.textContent).toContain("Selected: 3 · Hidden by filter: 2");
    search.value = ""; search.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    expect(doc.querySelector(".obe-v3-asset-import-selection-summary")?.textContent).toContain("Selected: 3 · Hidden by filter: 0");
    expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes(catalogInspections);
    restoreSelected(f.dom); await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings.mock.calls.map(([request]: [any]) => request.bookId)).toEqual(["alpha", "beta", "gamma"]);
    f.mounted.dispose(); f.dom.window.close();
  });

  it("blocks import when a fresh pre-write plan no longer matches the catalog plan", async () => {
    let resetInspections = 0;
    const f = fixture({ inspect: (request, context) => {
      if (!request.readingStatePolicy && ++resetInspections === 2) {
        return okResult(context.operationId, plan(request.bookId, "candidate"));
      }
      return okResult(context.operationId, plan(request.bookId, "new", manifestSha256, request.readingStatePolicy || "reset"));
    } });
    await selectAssetPackage(f);
    selectBook(f.dom, "book_one");
    restoreSelected(f.dom); await waitTask(f, "asset-import");
    expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ books: [
      { bookId: "book_one", status: "candidate", reason: expect.stringContaining("impact changed") },
    ] });
    expect(resetInspections).toBeGreaterThanOrEqual(3); // Changed plan plus automatic read-only catalog recheck.
  });

  it("supports mixed per-book position policy on the same asset catalog page", async () => {
    const f = fixture({ books: [
      { bookId: "book_one", title: "One", hasNote: false },
      { bookId: "book_two", title: "Two", hasNote: false },
    ] });
    await selectAssetPackage(f);
    const doc = f.dom.window.document;
    expect(doc.querySelector(".obe-v3-import-mode")).toBeNull();
    const firstRow = doc.querySelector<HTMLElement>('.obe-v3-asset-import-book[data-obe-asset-book-id="book_one"]')!;
    const positionDetails = Array.from(firstRow.querySelectorAll<HTMLDetailsElement>("details"))
      .find(item => item.textContent?.includes("Use the saved position from this backup"))!;
    positionDetails.open = true;
    const position = positionDetails.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    position.click();
    selectBook(f.dom, "book_one"); selectBook(f.dom, "book_two");
    restoreSelected(f.dom); await waitTask(f, "asset-import");
    const requests = f.target._importV3BookAssetsFromSettings.mock.calls.map(([request]: [any]) => request);
    expect(requests.map((request: any) => [request.bookId, request.readingStatePolicy || "reset"]))
      .toEqual([["book_one", "from-backup"], ["book_two", "reset"]]);
    expect(getBackupRestoreTaskState(f.target).lastBusinessResult?.result).toMatchObject({ books: [
      { bookId: "book_one", status: "published", readingStatePolicy: "from-backup", savedPosition: "available" },
      { bookId: "book_two", status: "published" },
    ] });
    f.mounted.dispose(); f.dom.window.close();
  });

  it("applies catalog filtering only after the search composition commits", async () => {
    const f = fixture({ books: [
      { bookId: "alpha", title: "Alpha", hasNote: false },
      { bookId: "beta", title: "Beta", hasNote: false },
    ] });
    try {
      await selectAssetPackage(f);
      const doc = f.dom.window.document;
      const search = doc.querySelector<HTMLInputElement>(".obe-v3-asset-import-search")!;
      const alpha = doc.querySelector<HTMLElement>('[data-obe-asset-book-id="alpha"].obe-v3-asset-import-book')!;
      const beta = doc.querySelector<HTMLElement>('[data-obe-asset-book-id="beta"].obe-v3-asset-import-book')!;
      const beforeChecks = f.target._inspectV3BookAssetsFromSettings.mock.calls.length;
      const composing = (name: string) => new f.dom.window.CompositionEvent(name, { bubbles: true });
      search.dispatchEvent(composing("compositionstart"));
      search.value = "Beta";
      search.dispatchEvent(new f.dom.window.InputEvent("input", { bubbles: true, isComposing: true }));
      expect(alpha.hidden).toBe(false);
      expect(beta.hidden).toBe(false);
      search.dispatchEvent(composing("compositionend"));
      expect(alpha.hidden).toBe(true);
      expect(beta.hidden).toBe(false);
      expect(doc.querySelector(".obe-v3-asset-import-search") === search).toBe(true);
      expect(f.target._inspectV3BookAssetsFromSettings).toHaveBeenCalledTimes(beforeChecks);
      expect(f.target._importV3BookAssetsFromSettings).not.toHaveBeenCalled();
    } finally { f.mounted.dispose(); f.dom.window.close(); }
  });
});
