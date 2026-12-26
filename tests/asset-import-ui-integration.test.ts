import { isBackupRoot } from "../src/data/v3-paths";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";
import { disposeBackupRestoreTaskState, getBackupRestoreTaskState, mountBackupRestoreSettings } from "../src/backup-restore-ui.js";
import { isBackupSourceId, resolveBackupSource } from "../src/data/backup-source";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { exportBackupArchive } from "../src/data/backup-transfer";
import { captureAssetImportRequest, captureAssetImportCommitRequest, captureAssetImportContinuationRequest,
  captureAssetImportContinuationCommitRequest, readAssetImportNote } from "../src/data/asset-import";
import { createDomainError, errorResult, isResult, isStableId, okResult, operationContextError, type Result } from "../src/data/contracts";
import { isProjectionCoverageV1 } from "../src/data/reader-data-contracts";
import { mountBookRecordImport } from "../src/book-record-import-ui";
import { loadCandidateBook, requireCurrent } from "../src/not-imported-host";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";

const ast = ts.createSourceFile("main.js", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function hostMethod(name: string) {
  let found: ts.MethodDeclaration | undefined;
  function visit(node: ts.Node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(ast) === name) found = node;
    else if (!found) ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!found) throw Error(`Missing host method ${name}`);
  return found.getText(ast).replace(name, "function");
}
function hostDeclaration(name: string) {
  const node = ast.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error(`Missing host helper ${name}`);
  return node.getText(ast);
}
const value = <T>(result: Result<T>): T => { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; };
const mutations = new Set(["create", "mkdir", "write", "rename", "delete", "cleanup", "activate"]);
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 500; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw Error("Timed out waiting for real asset-import UI flow");
}

/** Production UI, extracted production host methods and real data services; all persistence is in disposable memory. */
async function fixture(profile: "workspace" | "full" = "workspace", purpose: "import" | "recover" = "import") {
  const source = await createG4RuntimeFixture("normal", 2, 3);
  const savedState = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: source.bookId, revision: 23,
    resume: { locator: source.book.annotations[0].locator, progress: 0.61, updatedAt: "2026-11-08T00:00:00.000Z" },
    portableView: { readingMode: "scroll" }, lastOpenedAt: "2026-11-08T00:00:00.000Z" };
  if (purpose === "recover") source.vault.files.set(`ob-ebook/workspace/states/${source.bookId}.json`, new TextEncoder().encode(JSON.stringify(savedState)));
  const sourceService = createV3ReaderDataService({ workspaceStore: source.store, bookNotes: source.notes,
    publicationService: source.publication, vaultAdapter: source.vault });
  const backup = value(await sourceService.createBackup!({ profile }, g4FixtureContext()));
  const target = await createG4RuntimeFixture("normal", 2);
  const original = new Map([...target.vault.files].filter(([path]) => path.startsWith("ob-ebook/")).map(([path, bytes]) => [path, Array.from(bytes)]));
  for (const path of source.vault.dirs) if (path === backup.root || path.startsWith(`${backup.root}/`)) target.vault.dirs.add(path);
  for (const [path, bytes] of source.vault.files) if (path.startsWith(`${backup.root}/`)) target.vault.files.set(path, bytes.slice());
  const service = createV3ReaderDataService({ workspaceStore: target.store, bookNotes: target.notes,
    publicationService: target.publication, vaultAdapter: target.vault });
  const marker = JSON.parse(new TextDecoder().decode(target.vault.files.get("ob-ebook/workspace/workspace.json")));
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://app.obsidian.md/" });
  const refresh = vi.fn(async () => { value(await service.listBooks(g4FixtureContext())); return true; });
  class NativeNoteFile { extension = "md"; constructor(readonly path: string) {} }
  const openFile = vi.fn(async (_file: NativeNoteFile) => undefined);
  const plugin: any = { settings: { language: "en", v3DataEnabled: true }, _dataDisposed: false,
    _v3WorkspaceId: marker.workspaceId, _v3ExpectedWorkspaceId: marker.workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: service, vaultAdapter: target.vault } },
    app: { plugins: { plugins: {} }, vault: { getAbstractFileByPath: (path: string) => target.vault.files.has(path) ? new NativeNoteFile(path) : null },
      workspace: { getLeaf: () => ({ openFile }) } },
    _initializeV3RuntimeBoundary: vi.fn(), _createV3EmptyWorkspaceFromSettings: vi.fn(), openLibrary: vi.fn() };
  plugin.app.plugins.plugins["glosstrail"] = plugin;
  const view = { plugin, _g2Controller: new AbortController(), _g2Service: service, refreshG2Library: refresh };
  plugin.app.workspace.getLeavesOfType = () => [{ view }];
  const globals = { createDomainError, errorResult, isResult, isStableId, okResult, operationContextError,
    captureAssetImportRequest, captureAssetImportCommitRequest, captureAssetImportContinuationRequest,
    captureAssetImportContinuationCommitRequest, readAssetImportNote, isProjectionCoverageV1,
    ObsidianVaultAdapter: class { constructor() { return target.vault; } }, TFile: NativeNoteFile, Notice: class {},
    LIBRARY_VIEW_TYPE: "library", g2Context: () => g4FixtureContext(), uiText: (text: string) => text };
  const helpers = ["captureV3AssetImportHostRequest", "captureV3AssetContinuationHostRequest", "v3AssetImportRuntimeIsCurrent"].map(hostDeclaration).join("\n");
  for (const name of ["_getV3AssetImportRuntime", "_canImportV3BookAssetsFromSettings", "_runV3BookAssetsFromSettings",
    "_inspectV3BookAssetsFromSettings", "_importV3BookAssetsFromSettings", "_runV3BookAssetContinuationFromSettings",
    "_listOriginalV3BookAssetImportsFromSettings", "_previewV3BookAssetImportFromSettings", "_continueV3BookAssetImportFromSettings", "_settleV3BookAssetImportFromSettings",
    "_refreshV3AssetImportViews", "_openV3AssetImportNote"]) {
    plugin[name] = new Function(...Object.keys(globals), `${helpers}\nreturn ${hostMethod(name)};`)(...Object.values(globals));
  }
  const commits = vi.spyOn(service, "importBookAssets");
  const directoryRoot = "Incoming/source";
  const physical = (path: string) => path === directoryRoot ? backup.root
    : path.startsWith(`${directoryRoot}/`) ? backup.root + path.slice(directoryRoot.length) : "outside-selected-folder";
  const directoryAdapter = {
    async stat(path: string) {
      const at = physical(path);
      return source.vault.dirs.has(at) ? { type: "folder" as const, size: 0, ctime: 0, mtime: 0 }
        : source.vault.files.has(at) ? { type: "file" as const, size: source.vault.files.get(at)!.length, ctime: 0, mtime: 0 } : null;
    },
    async list(path: string) {
      const parent = physical(path), direct = (child: string) => child.startsWith(`${parent}/`) && !child.slice(parent.length + 1).includes("/");
      const relative = (child: string) => directoryRoot + child.slice(backup.root.length);
      return { files: [...source.vault.files.keys()].filter(direct).map(relative), folders: [...source.vault.dirs].filter(direct).map(relative) };
    },
    async readBinary(path: string) {
      const bytes = source.vault.files.get(physical(path));
      if (!bytes) throw Error("Missing selected source");
      return Uint8Array.from(bytes).buffer as ArrayBuffer;
    },
  };
  let delayedActions: (() => Promise<void>)[] | null = null;
  const deps = { vaultAdapter: () => target.vault, sourceDirectoryAdapter: () => directoryAdapter,
    createContext: (operationId: string, signal: AbortSignal) => ({ operationId, generation: 0, signal }),
    runAction: (action: () => Promise<void>) => { if (delayedActions) delayedActions.push(action); else void action(); } };
  let mounted = mountBackupRestoreSettings(plugin, dom.window.document.body, deps);
  dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
  const sourceMode = dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-source-mode")!;
  sourceMode.value = "existing"; sourceMode.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  const task = () => getBackupRestoreTaskState(plugin);
  const waitTask = async (kind: string) => {
    if (kind === "asset-selection") { await Promise.resolve(); expect(task().operation).toBeNull(); return; }
    try { await waitFor(() => task().operation === null
      && (task().lastResult?.kind === kind || task().lastBusinessResult?.kind === kind)); }
    catch {
      throw new Error(`Timed out waiting for task ${kind}; lastResult=${JSON.stringify(task().lastResult)}`);
    }
  };
  const waitAssetCatalog = async () => waitFor(() => {
    const rows = Array.from(dom.window.document.querySelectorAll<HTMLElement>(".obe-v3-asset-import-book"));
    return task().operation === null && rows.length > 0 && rows.every(row => row.classList.contains("obe-v3-asset-import-plan"));
  });
  dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-discover")!.click(); await waitTask("discover");
  const choices = dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
  choices.value = backup.root; choices.dispatchEvent(new dom.window.Event("change", { bubbles: true })); await waitAssetCatalog();
  const bookIds = Array.from(dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox"), item => item.value);
  expect(bookIds).toHaveLength(3);
  expect(dom.window.document.querySelector(".obe-v3-import-mode")).toBeNull();
  const savedPositionCheckbox = (bookId: string) => {
    const row = dom.window.document.querySelector<HTMLElement>(`.obe-v3-asset-import-book[data-obe-asset-book-id="${bookId}"]`);
    const details = Array.from(row?.querySelectorAll<HTMLDetailsElement>("details") || [])
      .find(item => item.textContent?.includes("Use the saved position from this backup"));
    if (!details || details.hidden) return null;
    details.open = true;
    return details.querySelector<HTMLInputElement>('input[type="checkbox"]');
  };
  const selectPosition = (bookId: string, checked = true) => {
    const input = savedPositionCheckbox(bookId);
    if (input && input.checked !== checked) input.click();
    return input;
  };
  const restoreSelected = () => {
    const button = dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary");
    expect(button?.textContent).toBe("Restore selected");
    expect(button?.disabled).toBe(false);
    button!.click();
    return button!;
  };
  const confirm = (withPosition = purpose === "recover") => {
    const selected = Array.from(dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox")).some(item => item.checked);
    if (!selected) dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click();
    if (withPosition) selectPosition(source.bookId);
    return restoreSelected();
  };
  expect(commits).not.toHaveBeenCalled();
  expect([...target.vault.dirs].filter(path => path.startsWith("ob-ebook-asset-import-"))).toEqual([]);
  const statuses = () => Object.fromEntries(Array.from(dom.window.document.querySelectorAll<HTMLElement>(".obe-v3-asset-import-result"),
    row => [row.dataset.obeAssetBookId!, row.dataset.obeAssetStatus!]));
  const unchanged = () => { for (const [path, bytes] of original) expect(Array.from(target.vault.files.get(path)!)).toEqual(bytes); };
  return { source, target, backup, service, plugin, dom, commits, refresh, openFile, task, waitTask, waitAssetCatalog, bookIds, confirm, selectPosition, restoreSelected, statuses, unchanged, savedState,
    delayActions() { delayedActions = []; return delayedActions; },
    remount() { mounted.dispose(); dom.window.document.body.replaceChildren(); mounted = mountBackupRestoreSettings(plugin, dom.window.document.body, deps); },
    close() { mounted.dispose(); disposeBackupRestoreTaskState(plugin); sourceService.dispose?.(); service.dispose?.(); dom.window.close(); } };
}

async function selectDirectZip(f: Awaited<ReturnType<typeof fixture>>) {
  const archive = value(await exportBackupArchive(f.source.vault, f.backup.root, g4FixtureContext()));
  const input = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-import-file")!;
  Object.defineProperty(input, "files", { configurable: true, value: [{ name: archive.fileName, size: archive.bytes.length,
    arrayBuffer: () => { throw Error("Whole archive read is forbidden"); },
    slice: (start: number, end: number) => ({ arrayBuffer: async () => Uint8Array.from(archive.bytes.slice(start, end)).buffer }) }] });
  input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
}

async function reviewOriginalBook(f: Awaited<ReturnType<typeof fixture>>, bookId: string) {
  f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-maintenance-entry")!.click();
  f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-original-check")!.click();
  await f.waitTask("asset-original-list");
  const operations = (f.task().lastResult?.result as { operations: { operationRoot: string; bookId: string; readingStatePolicy: string }[] }).operations.filter(item => item.bookId === bookId);
  expect(operations).toHaveLength(1);
  const record = operations[0]!;
  const row = f.dom.window.document.querySelector<HTMLElement>(`[data-obe-asset-operation-root="${record.operationRoot}"]`)!;
  expect(row).not.toBeNull();
  row.querySelector<HTMLButtonElement>(".obe-v3-asset-original-inspect")!.click();
  await f.waitTask("asset-original-preview");
  expect(f.task().lastResult).toMatchObject({ outcome: "completed", result: { operationRoot: record.operationRoot, bookId } });
  return record;
}

async function recheckAvailability(f: Awaited<ReturnType<typeof fixture>>) {
  const inspected = vi.spyOn(f.service, "inspectBookAssets");
  f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-recheck-catalog")!.click();
  await f.waitAssetCatalog();
  return inspected;
}

it("hands a conflicting same-book row to record review with the selected package and revokes it on leaving", async () => {
  const f = await fixture("full");
  try {
    f.confirm(); await f.waitTask("asset-import");
    const bookId = f.source.bookId;
    f.target.vault.files.delete(`ob-ebook/workspace/states/${bookId}.json`);
    const open = vi.fn(async (_request: unknown, _owner: { signal: AbortSignal; current(): boolean; container: HTMLElement; close(): void;
      run(kind: string, execute: (context: unknown) => Promise<unknown>): Promise<unknown> }) => {});
    f.plugin._openV3BookRecordImportFromBackup = open;
    const doc = f.dom.window.document;
    doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-choose-again")!.click();
    await recheckAvailability(f);
    const actions = doc.querySelectorAll<HTMLButtonElement>(".obe-v3-asset-record-review");
    expect(actions).toHaveLength(1);
    const row = actions[0]!.closest(".obe-v3-asset-import-book");
    expect(row?.querySelector<HTMLInputElement>(".obe-v3-asset-import-checkbox")?.disabled).toBe(true);
    actions[0]!.click();
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: f.plugin._v3WorkspaceId, bookId,
      selection: { kind: "selected-backup", root: f.backup.root, manifestSha256: f.backup.manifestSha256, bookId },
    }), expect.objectContaining({ container: expect.any(f.dom.window.HTMLElement), close: expect.any(Function), run: expect.any(Function),
      current: expect.any(Function), refresh: expect.any(Function) }));
    const owner = open.mock.calls[0]![1];
    expect(owner.container.isConnected).toBe(true);
    expect(owner.current()).toBe(true);
    owner.close();
    expect(owner.current()).toBe(false);
    expect(owner.signal.aborted).toBe(true);
    expect(f.commits).toHaveBeenCalledTimes(3);
    expect(f.target.vault.files.has(`ob-ebook/workspace/states/${bookId}.json`)).toBe(false);
  } finally { f.close(); }
});

it("keeps a failed fixed-source review open, then completes before the real parent revokes it and reloads", async () => {
  const f = await fixture("full");
  const doc = f.dom.window.document, notices: string[] = [];
  class Modal {
    modalEl = doc.createElement("div");
    titleEl = Object.assign(doc.createElement("h2"), { setText(this: HTMLHeadingElement, text: string) { this.textContent = text; } });
    contentEl = doc.createElement("div");
    onOpen?: () => void; onClose?: () => void;
    open() { this.modalEl.append(this.titleEl, this.contentEl); doc.body.append(this.modalEl); this.onOpen?.(); }
    close() { if (this.modalEl.isConnected) { this.onClose?.(); this.modalEl.remove(); } }
  }
  const globals = { Modal, loadCandidateBook, requireCurrent, mountBookRecordImport, LIBRARY_VIEW_TYPE: "library",
    g2Context: (operationId: string, signal: AbortSignal) => ({ operationId, generation: 0, signal }), uiText: (text: string) => text,
    applyLibraryDialogChrome: vi.fn(), applyReaderOverlayTheme: vi.fn(), resolveLibraryTheme: vi.fn(), isMobileHost: () => false,
    Notice: class { constructor(text: string) { notices.push(text); } } };
  const helpers = ["openG2ReadingRecordDialog", "refreshG2BookRemovalViews"].map(hostDeclaration).join("\n");
  f.plugin._openV3BookRecordImportFromBackup = new Function(...Object.keys(globals),
    `${helpers}\nreturn ${hostMethod("_openV3BookRecordImportFromBackup")};`)(...Object.values(globals));
  try {
    f.confirm(); await f.waitTask("asset-import");
    const bookId = f.source.bookId, statePath = `ob-ebook/workspace/states/${bookId}.json`;
    const saved = value(await f.service.createBackup!({ profile: "workspace", bookId }, g4FixtureContext(bookId)));
    const state = f.target.vault.files.get(statePath)!.slice();
    f.target.vault.files.delete(statePath);
    // Model the host's create-only SDK receipt; the general memory vault omits receipt paths.
    const create = f.target.vault.create.bind(f.target.vault);
    vi.spyOn(f.target.vault, "create").mockImplementation(async (path, bytes, context) => {
      const receipt = await create(path, bytes, context);
      return receipt.ok && path === statePath ? okResult(context.operationId, { path }) : receipt;
    });
    doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-choose-again")!.click();
    doc.querySelector<HTMLButtonElement>(".obe-v3-backup-discover")!.click(); await f.waitTask("discover");
    const choices = doc.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
    choices.value = saved.root; choices.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    await f.waitAssetCatalog();

    const preview = vi.spyOn(f.service, "previewBookRecordImport");
    const commitReal = f.service.commitBookRecordImport!.bind(f.service);
    const commit = vi.spyOn(f.service, "commitBookRecordImport").mockImplementationOnce(async (_target, _token, context) =>
      errorResult(context.operationId, createDomainError("stale", { cause: { kind: "book-record-target-changed" } })));
    const open = vi.spyOn(f.plugin, "_openV3BookRecordImportFromBackup");
    const reviews = doc.querySelectorAll<HTMLButtonElement>(".obe-v3-asset-record-review");
    expect(reviews).toHaveLength(1);
    const start = f.target.vault.calls.length;
    const submitReview = async () => {
      const trigger = doc.querySelector<HTMLButtonElement>(".obe-v3-asset-record-review");
      if (!trigger) throw new Error("Selected-book record review action disappeared before retry");
      trigger.click();
      const submit = () => doc.querySelector<HTMLButtonElement>(".obe-v3-backup-record-fill");
      await waitFor(() => submit()?.disabled === false);
      expect(submit()?.textContent).toBe("Restore only missing reading records");
      submit()!.click();
    };
    await submitReview();
    await waitFor(() => !!doc.querySelector(".obe-g2-record-import [role=status]")?.textContent?.includes("reading records changed"));
    expect(open.mock.calls[0]?.[1]).toMatchObject({ container: expect.any(f.dom.window.HTMLElement), close: expect.any(Function),
      run: expect.any(Function), signal: expect.objectContaining({ aborted: false }) });
    expect((open.mock.calls[0]![1] as { container: HTMLElement }).container.isConnected).toBe(true);
    expect(preview.mock.calls[0]?.[1]).toEqual({ kind: "selected-backup", root: saved.root, manifestSha256: saved.manifestSha256, bookId });
    const [first] = commit.mock.calls;
    expect(await commitReal(first![0], first![1], g4FixtureContext(bookId))).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.target.vault.calls.slice(start).filter(call => mutations.has(call.method))).toEqual([]);
    expect(notices).toEqual([]);
    (await open.mock.results[0]!.value as { container: HTMLElement; close(): void }).close();

    await submitReview();
    expect(value(await commit.mock.results[1]!.value)).toMatchObject({ kind: "book-reading-records-imported", bookId });
    await waitFor(() => {
      const business = f.task().lastBusinessResult;
      return business?.kind === "record-review-fill" && business.outcome === "completed";
    });
    await f.waitAssetCatalog();
    expect(f.dom.window.document.querySelector(".obe-v3-backup-statebar-text")?.textContent).toBe("Missing reading records restored.");
    expect(open.mock.calls[1]?.[1]).toMatchObject({ signal: expect.objectContaining({ aborted: true }) });
    expect(doc.querySelector(".obe-g2-record-import")).toBeNull();
    expect(doc.querySelector(".obe-v3-asset-record-review")).toBeNull();
    expect(f.target.vault.files.get(statePath)).toEqual(state);
    expect(f.commits).toHaveBeenCalledTimes(3);
    expect(notices).toEqual([]);
  } finally { f.close(); }
});

describe("whole missing-book recovery original UI", () => {
  it.each(["workspace", "full"] as const)("recovers selected missing %s books and scopes an eligible saved position to its book", async profile => {
    const f = await fixture(profile, "recover");
    try {
      expect(f.task().operation).toBeNull();
      expect(f.task().lastResult?.result).toMatchObject({ root: f.backup.root });
      if (profile === "full") {
        const position = f.selectPosition(f.source.bookId);
        expect(position).not.toBeNull();
        expect(position!.checked).toBe(true);
        expect(f.dom.window.document.body.textContent).toContain("The backup contains a saved reading position.");
      } else {
        const row = f.dom.window.document.querySelector<HTMLElement>(`.obe-v3-asset-import-book[data-obe-asset-book-id="${f.source.bookId}"]`)!;
        const position = row.querySelector<HTMLInputElement>('details input[type="checkbox"]')!;
        expect(position.closest("details")!.hidden).toBe(false);
        // A valid position in a records-only package remains opt-in; the ordinary action still resets it.
        expect(position.checked).toBe(false);
      }
      f.confirm(profile === "full"); await f.waitTask("asset-import");
      expect(f.task().lastBusinessResult).toMatchObject({ outcome: "completed", result: {
        books: expect.arrayContaining([expect.objectContaining({ bookId: f.source.bookId, status: "published",
          ...(profile === "full" ? { readingStatePolicy: "from-backup", savedPosition: "available" } : {}) })]) } });
      expect(f.commits).toHaveBeenCalledTimes(3);
      const requests = new Map(f.commits.mock.calls.map(([request]) => [request.bookId, request]));
      if (profile === "full") {
        expect(requests.get(f.source.bookId)?.readingStatePolicy).toBe("from-backup");
        expect(value(await f.service.loadReadingState(f.source.bookId, g4FixtureContext(f.source.bookId))))
          .toEqual({ ...f.savedState, revision: 0 });
        expect(f.dom.window.document.body.textContent).toContain("The book and its saved reading position were recovered.");
      } else {
        expect(Object.hasOwn(requests.get(f.source.bookId)!, "readingStatePolicy")).toBe(false);
        const current = value(await f.service.loadReadingState(f.source.bookId, g4FixtureContext(f.source.bookId)));
        expect(current.resume?.progress).not.toBe(f.savedState.resume.progress);
      }
      for (const [bookId, request] of requests) {
        if (bookId !== f.source.bookId) expect(Object.hasOwn(request, "readingStatePolicy")).toBe(false);
      }
      f.remount();
      expect(f.dom.window.document.querySelector(".obe-v3-import-mode")).toBeNull();
      expect(f.task().lastBusinessResult?.result).toMatchObject({ books: expect.arrayContaining([
        expect.objectContaining({ bookId: f.source.bookId, status: "published" })]) });
      expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
      expect(f.plugin._createV3EmptyWorkspaceFromSettings).not.toHaveBeenCalled();
      f.unchanged();
    } finally { f.close(); }
  });
});

describe("whole missing-book recovery selection boundaries", () => {
  it.each(["beginning", "saved-position"] as const)("requires a current selected-book action for the %s policy", async policy => {
    const f = await fixture("full", "recover"), bookId = f.source.bookId;
    try {
      const position = f.selectPosition(bookId, policy === "saved-position");
      expect(position).not.toBeNull();
      expect(position!.checked).toBe(policy === "saved-position");
      const selected = f.dom.window.document.querySelector<HTMLInputElement>(`.obe-v3-asset-import-checkbox[value="${bookId}"]`)!;
      selected.click();
      const stale = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      expect(stale.textContent).toBe("Restore selected");
      expect(stale.disabled).toBe(false);
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      selected.click();
      stale.click();
      await f.waitTask("asset-selection");
      expect(f.commits).not.toHaveBeenCalled();
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
      expect(selected.checked).toBe(false);
      expect(stale.disabled).toBe(true);
      selected.click();
      f.restoreSelected(); await f.waitTask("asset-import");
      expect(f.commits).toHaveBeenCalledOnce();
      const [request] = f.commits.mock.calls[0]!;
      expect(request.bookId).toBe(bookId);
      if (policy === "saved-position") expect(request.readingStatePolicy).toBe("from-backup");
      else expect(Object.hasOwn(request, "readingStatePolicy")).toBe(false);
      f.unchanged();
    } finally { f.close(); }
  });

  it("keeps later current progress when recovering an already returned book", async () => {
    const f = await fixture("full", "recover");
    const open = vi.fn(async (_request: unknown, _owner: { signal: AbortSignal; current(): boolean; container: HTMLElement; close(): void;
      run(kind: string, execute: (context: unknown) => Promise<unknown>): Promise<unknown> }) => {});
    f.plugin._openV3BookRecordImportFromBackup = open;
    try {
      f.confirm(); await f.waitTask("asset-import");
      const statePath = `ob-ebook/workspace/states/${f.source.bookId}.json`;
      const current = { ...f.savedState, revision: 9, resume: { ...f.savedState.resume, progress: 0.83,
        updatedAt: "2026-11-08T08:00:00.000Z" } };
      const bytes = new TextEncoder().encode(JSON.stringify(current));
      f.target.vault.files.set(statePath, bytes.slice());
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-choose-again")!.click();
      const inspected = await recheckAvailability(f);
      const selected = f.dom.window.document.querySelector<HTMLInputElement>(`.obe-v3-asset-import-checkbox[value="${f.source.bookId}"]`)!;
      expect(selected.disabled).toBe(true); expect(selected.checked).toBe(false);
      selected.click();
      const observation = inspected.mock.calls.findIndex(([request]) => request.bookId === f.source.bookId);
      expect(observation).toBeGreaterThanOrEqual(0);
      expect(await inspected.mock.results[observation]!.value).toMatchObject({ ok: true, value: {
        bookId: f.source.bookId, status: "candidate", readingRecordsDiffer: true, canReviewReadingRecords: true,
      } });
      expect(f.task().operation).toBeNull();
      expect(f.task().lastResult?.result).toMatchObject({ root: f.backup.root });
      expect(f.dom.window.document.body.textContent).toContain("The backup reading records differ; review them separately");
      const review = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-record-review");
      expect(review?.textContent).toBe("Review existing reading records");
      expect(review?.disabled).toBe(false);
      review!.click();
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: f.plugin._v3WorkspaceId,
        bookId: f.source.bookId, selection: { kind: "selected-backup", root: f.backup.root,
          manifestSha256: f.backup.manifestSha256, bookId: f.source.bookId } }),
      expect.objectContaining({ container: expect.any(f.dom.window.HTMLElement), close: expect.any(Function), run: expect.any(Function),
        current: expect.any(Function), refresh: expect.any(Function) }));
      const restore = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary");
      expect(restore?.hidden).toBe(true);
      expect(restore?.disabled).toBe(true);
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
      expect(f.target.vault.files.get(statePath)).toEqual(bytes);
      expect(f.commits).toHaveBeenCalledTimes(3);
      f.unchanged();
    } finally { f.close(); }
  });
});

describe("whole missing-book recovery original-operation UI", () => {
  it.each(["unchanged", "runtime"] as const)("rechecks the captured scope when a confirmed task is dispatched later (%s)", async change => {
    const f = await fixture("full", "recover"), bookId = f.source.bookId;
    try {
      f.target.vault.hook = (call, phase) => phase === "before" && call.method === "rename"
        && call.next === `ob-ebook/workspace/books/${bookId}.json` ? createDomainError("failed") : undefined;
      f.confirm(); await f.waitTask("asset-import"); f.target.vault.hook = undefined;
      await reviewOriginalBook(f, bookId);
      f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-original-consent")!.click();
      const continued = vi.spyOn(f.service, "continueBookAssetImport"), queued = f.delayActions();
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-original-commit")!.click();
      expect(queued).toHaveLength(1); expect(continued).not.toHaveBeenCalled();
      if (change === "runtime") f.plugin._v3RuntimeState = { ...f.plugin._v3RuntimeState };
      f.remount(); // Subscription teardown is not task cancellation.
      await queued.shift()!(); await f.waitTask("asset-resume");
      if (change === "runtime") {
        expect(continued).not.toHaveBeenCalled();
        expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
        expect(f.task().lastBusinessResult).toMatchObject({ outcome: "failed", result: { code: "stale" } });
      } else {
        expect(continued).toHaveBeenCalledOnce();
        expect(f.task().lastBusinessResult).toMatchObject({ outcome: "completed" });
      }
      f.unchanged();
    } finally { f.close(); }
  });

  it.each(["policy", "runtime"] as const)("does not commit an old original-operation confirmation after %s changes", async change => {
    const f = await fixture("full", "recover"), bookId = f.source.bookId;
    try {
      f.target.vault.hook = (call, phase) => phase === "before" && call.method === "rename"
        && call.next === `ob-ebook/workspace/books/${bookId}.json` ? createDomainError("failed") : undefined;
      f.confirm(); await f.waitTask("asset-import"); f.target.vault.hook = undefined;
      await reviewOriginalBook(f, bookId);
      f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-original-consent")!.click();
      const stale = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-original-commit")!;
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      const continueHost = vi.spyOn(f.plugin, "_continueV3BookAssetImportFromSettings");
      if (change === "policy") {
        // Leave the original-operation confirmation, return to the form, then explicitly change intent.
        f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-back")!.click();
        f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-back")!.click();
        f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-choose-again")!.click();
        const position = f.selectPosition(bookId, false);
        expect(position).not.toBeNull();
        expect(position!.checked).toBe(false);
      } else f.plugin._v3RuntimeState = { ...f.plugin._v3RuntimeState };
      stale.click();
      if (change === "policy") await f.waitTask("asset-selection");
      expect(continueHost).not.toHaveBeenCalled();
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
      expect(f.target.vault.files.has(`ob-ebook/workspace/books/${bookId}.json`)).toBe(false);
      f.unchanged();
    } finally { f.close(); }
  });

  it("rechecks the selected source to complete only the original interrupted candidate", async () => {
    const f = await fixture("full", "recover");
    try {
      let interrupted = false;
      f.target.vault.hook = (call, phase) => {
        if (!interrupted && phase === "before" && call.method === "create" && call.path.includes("/candidate/")) {
          interrupted = true; return createDomainError("failed");
        }
      };
      // Only this book has a verified saved position, which keeps a true pending v3 intent.
      // Other books use reset and can settle an interrupted pre-copy attempt without continuation.
      const bookId = f.source.bookId;
      f.dom.window.document.querySelector<HTMLInputElement>(`.obe-v3-asset-import-checkbox[value="${bookId}"]`)!.click();
      f.confirm(); await f.waitTask("asset-import"); f.target.vault.hook = undefined;
      expect(interrupted).toBe(true);
      expect(f.commits).toHaveBeenCalledOnce();
      expect(f.commits.mock.calls[0]![0]).toMatchObject({ bookId, readingStatePolicy: "from-backup" });
      expect(f.dom.window.document.querySelector<HTMLElement>(".obe-v3-backup-maintenance-bar")?.hidden).toBe(false);
      await reviewOriginalBook(f, bookId);
      expect(f.task().lastResult).toMatchObject({ outcome: "completed", result: { status: "source-required" } });
      expect(f.dom.window.document.querySelector(".obe-v3-asset-original-commit")).toBeNull();
      const root = (f.task().lastResult!.result as any).operationRoot;
      const beforeCreates = f.target.vault.calls.filter(call => call.method === "create" && call.path.endsWith("/intent.json")).length;
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-original-source")!.click();
      await f.waitTask("asset-original-preview");
      expect(f.task().lastResult).toMatchObject({ outcome: "completed", result: { operationRoot: root, status: "continue" } });
      expect(JSON.stringify(f.task())).not.toMatch(/previewId|sourceRoot/);
      f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-original-consent")!.click();
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-original-commit")!.click();
      await f.waitTask("asset-resume");
      expect(f.task().lastBusinessResult, JSON.stringify(f.task())).toMatchObject({ outcome: "completed", result: { operationRoot: root, books: [{ bookId, status: "published" }] } });
      expect(f.target.vault.calls.filter(call => call.method === "create" && call.path.endsWith("/intent.json"))).toHaveLength(beforeCreates);
      expect(f.commits).toHaveBeenCalledOnce();
      f.unchanged();
    } finally { f.close(); }
  });

  it.each(["continue", "settle"] as const)("explicitly %s the selected original operation without replaying confirmed roles", async action => {
    const f = await fixture("full", "recover"), bookId = f.source.bookId;
    try {
      let interrupted = false;
      f.target.vault.hook = (call, phase) => {
        if (!interrupted && phase === "before" && (action === "continue"
          ? call.method === "rename" && call.next === `ob-ebook/workspace/books/${bookId}.json`
          : call.method === "create" && call.path.endsWith("/result.json"))) {
          interrupted = true; return createDomainError("failed", { message: "controlled original operation interruption" });
        }
      };
      f.confirm(); await f.waitTask("asset-import"); f.target.vault.hook = undefined;
      expect(interrupted).toBe(true);
      const commits = f.commits.mock.calls.length;
      const record = await reviewOriginalBook(f, bookId);
      expect(record).toMatchObject({ bookId, readingStatePolicy: "from-backup" });
      const root = record.operationRoot;
      const protectedBytes = new Map([...f.target.vault.files].filter(([path]) => path.startsWith("ob-ebook/") && !path.includes("/artifacts/")
        && path !== `ob-ebook/workspace/books/${bookId}.json`).map(([path, bytes]) => [path, bytes.slice()]));
      expect(f.task().lastResult).toMatchObject({ outcome: "completed", result: { operationRoot: root, bookId, status: action } });
      expect(JSON.stringify(f.task())).not.toMatch(/previewId|sourceRoot/);
      const beforeRenames = f.target.vault.calls.filter(call => call.method === "rename").length;
      f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-original-consent")!.click();
      f.remount();
      const consent = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-original-consent")!;
      const commit = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-original-commit")!;
      expect(consent.checked).toBe(false);
      expect(commit.disabled).toBe(true);
      commit.click();
      expect(f.target.vault.calls.filter(call => call.method === "rename")).toHaveLength(beforeRenames);
      consent.click();
      expect(commit.disabled).toBe(false);
      commit.click();
      await f.waitTask("asset-resume");
      expect(f.task().lastBusinessResult, JSON.stringify(f.task())).toMatchObject({ outcome: "completed", result: { operationRoot: root,
        books: [{ bookId, status: "published", readingStatePolicy: "from-backup" }] } });
      expect(f.commits).toHaveBeenCalledTimes(commits);
      expect(f.target.vault.calls.filter(call => call.method === "rename")).toHaveLength(beforeRenames + (action === "continue" ? 1 : 0));
      for (const [path, bytes] of protectedBytes) expect(f.target.vault.files.get(path)).toEqual(bytes);
      expect(f.target.vault.files.has(`ob-ebook/workspace/books/${bookId}.json`)).toBe(true);
      expect(f.dom.window.document.body.textContent).toMatch(/were recovered|no saved reading position/);
      expect(JSON.stringify(f.task())).not.toMatch(/previewId|sourceRoot/);
      f.unchanged();
    } finally { f.close(); }
  });
});

describe("whole missing-book recovery host policy", () => {
  it("rejects getter, unknown policy and extra fields without reading accessors or dispatching a write", async () => {
    const f = await fixture("full"), bookId = f.bookIds[0];
    try {
      const getter = vi.fn(() => "from-backup");
      const accessor = { root: f.backup.root, bookId, workspaceId: f.plugin._v3WorkspaceId };
      Object.defineProperty(accessor, "readingStatePolicy", { enumerable: true, get: getter });
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      for (const request of [accessor, { root: f.backup.root, bookId, workspaceId: f.plugin._v3WorkspaceId, readingStatePolicy: "future" },
        { root: f.backup.root, bookId, workspaceId: f.plugin._v3WorkspaceId, readingStatePolicy: undefined },
        { root: f.backup.root, bookId, workspaceId: f.plugin._v3WorkspaceId, force: true }]) {
        expect(await f.plugin._inspectV3BookAssetsFromSettings(request, g4FixtureContext(bookId)))
          .toMatchObject({ ok: false, error: { code: "security-rejected" } });
      }
      expect(getter).not.toHaveBeenCalled();
      const workspaceGetter = vi.fn(() => f.plugin._v3WorkspaceId), discovery = {};
      Object.defineProperty(discovery, "workspaceId", { enumerable: true, get: workspaceGetter });
      for (const input of [discovery, { workspaceId: f.plugin._v3WorkspaceId, force: true }]) {
        expect(await f.plugin._listOriginalV3BookAssetImportsFromSettings(input, g4FixtureContext()))
          .toMatchObject({ ok: false, error: { code: "security-rejected" } });
      }
      expect(workspaceGetter).not.toHaveBeenCalled();
      expect(f.commits).not.toHaveBeenCalled();
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
    } finally { f.close(); }
  });

  it.each(["workspace", "full"] as const)("carries the explicit saved-position policy through the production %s host", async profile => {
    const f = await fixture(profile), bookId = f.bookIds[0];
    try {
      const plan = await f.plugin._inspectV3BookAssetsFromSettings({ root: f.backup.root, bookId,
        workspaceId: f.plugin._v3WorkspaceId, readingStatePolicy: "from-backup" }, g4FixtureContext(bookId));
      expect(plan).toMatchObject({ ok: true, value: { status: "new", readingStatePolicy: "from-backup", savedPosition: "not-saved" } });
      const result = await f.plugin._importV3BookAssetsFromSettings({ root: f.backup.root, bookId,
        workspaceId: f.plugin._v3WorkspaceId, token: plan.value.token, readingStatePolicy: "from-backup" }, g4FixtureContext(bookId));
      expect(result).toMatchObject({ ok: true, value: { status: "published", readingStatePolicy: "from-backup", savedPosition: "not-saved" } });
      expect(f.commits.mock.calls[0][0]).toMatchObject({ readingStatePolicy: "from-backup" });
      f.unchanged();
    } finally { f.close(); }
  });
});

describe("P1 real selected-book UI integration", () => {
  it.each(["workspace", "full"] as const)("imports three %s books after one confirmation, including a full-mode remount", async profile => {
    const f = await fixture(profile), entered = deferred(), release = deferred();
    let held = false;
    if (profile === "full") f.target.vault.hook = async (call, phase) => {
      if (!held && call.method === "rename" && phase === "after" && call.next === `ob-ebook/workspace/books/${f.bookIds[0]}.json`) {
        held = true; entered.resolve(); await release.promise;
      }
    };
    f.confirm();
    if (profile === "full") { await entered.promise; f.remount(); release.resolve(); }
    await f.waitTask("asset-import");
    expect(f.task().lastBusinessResult?.outcome).toBe("completed");
    expect(f.statuses()).toEqual(Object.fromEntries(f.bookIds.map(id => [id, "published"])));
    expect(f.commits).toHaveBeenCalledTimes(3); expect(f.refresh).toHaveBeenCalledOnce();
    expect(value(await f.service.listBooks(g4FixtureContext()))).toHaveLength(5);
    f.unchanged();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(f.plugin._createV3EmptyWorkspaceFromSettings).not.toHaveBeenCalled();
    f.close();
  });

  it.each(["zip", "directory"] as const)("selects an imported %s package and retires the prior book selection", async route => {
    const f = await fixture();
    const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
    const beforeBackupRoots = [...f.target.vault.dirs].filter(isBackupRoot).sort();
    const priorBook = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-import-checkbox")!;
    priorBook.click();
    const stale = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
    expect(stale.textContent).toBe("Restore selected");
    expect(stale.disabled).toBe(false);
    if (route === "zip") await selectDirectZip(f);
    else {
      const input = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-directory-path")!;
      input.value = "Incoming/source"; input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-import-directory")!.click();
    }
    await f.waitAssetCatalog();
    expect(f.dom.window.document.querySelector(".obe-v3-backup-statebar-text")?.textContent).toBe(route === "zip"
      ? "Selected ZIP verified; no restore has been performed."
      : "Selected Vault folder verified; no restore has been performed.");
    expect(f.task().lastBusinessResult).toBeNull(); // Read-only source selection is not a business data outcome.
    expect(f.task().operation).toBeNull();
    expect(f.task().lastResult).toMatchObject({ kind: "import", outcome: "completed" });
    const selected = f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!.value;
    expect(isBackupSourceId(selected)).toBe(true);
    expect(Array.from(f.dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox"), input => input.value))
      .toContain(f.source.bookId);
    expect(resolveBackupSource(selected, f.plugin)).toBeDefined();
    expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
    expect([...f.target.vault.dirs].filter(isBackupRoot).sort()).toEqual(beforeBackupRoots);
    expect(Array.from(f.dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox"))).toHaveLength(3);
    expect(Array.from(f.dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox")).every(input => !input.checked)).toBe(true);
    stale.click(); expect(f.commits).not.toHaveBeenCalled();
    f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-select-all")!.click(); await f.waitTask("asset-selection");
    f.confirm(); await f.waitTask("asset-import");
    expect(f.task().lastBusinessResult?.outcome).toBe("completed"); expect(f.commits).toHaveBeenCalledTimes(3);
    for (const [request] of f.commits.mock.calls) expect(request.root).toBe(selected);
    f.unchanged(); f.close();
  });

  it.each([false, true])("separates ZIP verification, one-book impact/cancellation and publication in an occupied library (prior backup=%s)", async priorBackup => {
    const f = await fixture("full", "recover"), doc = f.dom.window.document;
    const click = (selector: string) => doc.querySelector<HTMLButtonElement>(selector)!.click();
    const headline = () => doc.querySelector(".obe-v3-backup-statebar-text")?.textContent;
    const verified = "Selected ZIP verified; no restore has been performed.";
    const completed = "New books added: 1 · Existing books restored: 0 · Already present: 0 · Needs review: 0 · Not processed: 0";
    const publish = deferred();
    try {
      if (priorBackup) {
        click(".obe-v3-workflow-backup");
        const create = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-create-folder")!;
        expect(create.disabled).toBe(false); create.click(); await f.waitTask("create");
        expect(f.task().lastBusinessResult).toMatchObject({ kind: "create", outcome: "completed" });
        click(".obe-v3-workflow-restore"); await f.waitTask("asset-selection");
      }
      const assetReceipt = f.task().lastBusinessResult;
      const bytes = () => [...f.target.vault.files].map(([path, data]) => [path, [...data]]);
      const writes = () => f.target.vault.calls.filter(call => mutations.has(call.method));
      const before = { bytes: bytes(), dirs: [...f.target.vault.dirs], writes: writes() };
      const wholeRestore = vi.fn(); f.plugin._restoreV3BackupSourceFromSettings = wholeRestore;
      const unchanged = () => {
        expect(bytes()).toEqual(before.bytes); expect([...f.target.vault.dirs]).toEqual(before.dirs);
        expect(writes()).toEqual(before.writes); expect(f.commits).not.toHaveBeenCalled();
        expect(f.task().lastBusinessResult).toEqual(assetReceipt);
        expect(wholeRestore).not.toHaveBeenCalled();
        expect(doc.querySelector<HTMLElement>(".obe-v3-restore-confirmation")!.hidden).toBe(true);
      };
      const readPhases: Array<[string | undefined, string | null | undefined]> = [];
      doc.body.addEventListener("obe-backup-panel-state", () => {
        if (!f.task().operation) readPhases.push([f.task().lastResult?.kind, headline()]);
      });
      await selectDirectZip(f); await f.waitAssetCatalog();
      expect(readPhases.some(([kind]) => kind === "import")).toBe(true);
      const retainedHeadline = verified;
      expect(headline()).toBe(retainedHeadline); unchanged();
      const bookId = f.source.bookId;
      const position = f.selectPosition(bookId);
      expect(position).not.toBeNull();
      expect(position!.checked).toBe(true);
      const selected = doc.querySelector<HTMLInputElement>(`.obe-v3-asset-import-checkbox[value="${bookId}"]`)!;
      selected.click(); await f.waitTask("asset-selection");
      expect(headline()).toBe(retainedHeadline); unchanged();
      const stale = doc.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")!;
      expect(stale.textContent).toBe("Restore selected");
      expect(stale.disabled).toBe(false);
      selected.click(); stale.click();
      expect(headline()).toBe(retainedHeadline);
      expect(stale.disabled).toBe(true); unchanged();
      selected.click();
      click(".obe-v3-asset-import-recheck-catalog"); await f.waitAssetCatalog();
      expect(headline()).toBe(""); unchanged();
      const rechecked = doc.querySelector<HTMLInputElement>(`.obe-v3-asset-import-checkbox[value="${bookId}"]`)!;
      expect(rechecked.checked).toBe(true);
      expect(f.selectPosition(bookId)?.checked).toBe(true);
      let publishing = false;
      const bookPath = `ob-ebook/workspace/books/${bookId}.json`;
      f.target.vault.hook = (call, phase) => {
        if (phase === "before" && call.method === "rename" && call.next === bookPath) { publishing = true; return publish.promise; }
      };
      f.confirm(); await waitFor(() => publishing);
      expect(f.task().operation?.kind).toBe("asset-import"); expect(headline()).not.toBe(completed);
      expect(f.target.vault.files.has(bookPath)).toBe(false);
      publish.resolve(); await f.waitTask("asset-import");
      expect(headline()).not.toContain("New books added");
      expect(doc.querySelector(".obe-v3-asset-import-summary")?.textContent).toContain(completed);
      expect(f.statuses()).toEqual({ [bookId]: "published" });
      expect(f.commits.mock.calls).toHaveLength(1);
      expect(f.commits.mock.calls[0]?.[0]).toMatchObject({ bookId, readingStatePolicy: "from-backup" });
      expect(value(await f.service.loadReadingState(bookId, g4FixtureContext(bookId)))).toEqual({ ...f.savedState, revision: 0 });
      expect(value(await f.service.listBooks(g4FixtureContext()))).toHaveLength(3);
      expect(wholeRestore).not.toHaveBeenCalled(); f.unchanged();
    } finally { publish.resolve(); f.close(); }
  });

  it("previews a direct note read-only, keeps its handle across remount and imports only the selected book before native target-note open", async () => {
    const f = await fixture("full");
    try {
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      const input = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-directory-path")!;
      input.value = "Incoming/source"; input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-import-directory")!.click();
      await f.waitAssetCatalog();
      const selectedSource = f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!.value;
      const noteButton = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-book .obe-v3-asset-import-open-note")!;
      const selectedBook = noteButton.closest<HTMLElement>(".obe-v3-asset-import-book")!.dataset.obeAssetBookId!;
      noteButton.click();
      await waitFor(() => !!f.dom.window.document.querySelector(".obe-v3-source-note-text"));
      expect(f.dom.window.document.querySelector(".obe-v3-source-note-preview")!.textContent).toContain("Read-only backup note preview");
      expect(f.openFile).not.toHaveBeenCalled();
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
      f.remount();
      expect(resolveBackupSource(selectedSource, f.plugin)).toBeDefined();
      expect(f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!.value).toBe(selectedSource);
      const checkbox = Array.from(f.dom.window.document.querySelectorAll<HTMLInputElement>(".obe-v3-asset-import-checkbox")).find(item => item.value === selectedBook)!;
      checkbox.click(); await f.waitTask("asset-selection");
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
      f.confirm(); await f.waitTask("asset-import");
      expect(f.commits).toHaveBeenCalledOnce();
      expect(f.commits.mock.calls[0][0]).toMatchObject({ root: selectedSource, bookId: selectedBook });
      for (const other of f.bookIds.filter(id => id !== selectedBook)) {
        expect(f.target.vault.files.has(`ob-ebook/workspace/books/${other}.json`)).toBe(false);
        expect(f.target.vault.files.has(`ob-ebook/workspace/states/${other}.json`)).toBe(false);
      }
      const resultNote = f.dom.window.document.querySelector<HTMLButtonElement>(`.obe-v3-asset-import-outcome [data-obe-asset-book-id="${selectedBook}"] .obe-v3-asset-import-open-note`)!;
      expect(resultNote.textContent).toBe("Open Markdown note"); resultNote.click();
      await waitFor(() => f.openFile.mock.calls.length === 1);
      expect(f.openFile.mock.calls[0][0].path).toMatch(/^ob-ebook\/notes\/.*\.md$/);
      expect(f.dom.window.document.querySelector(".obe-v3-source-note-preview")).toBeNull();
      f.unchanged();
    } finally { f.close(); }
  });

  it("keeps a direct source alive through independent publication settlement when the plugin unloads after dispatch", async () => {
    const f = await fixture("full");
    try {
      const input = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-backup-directory-path")!;
      input.value = "Incoming/source"; input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-import-directory")!.click(); await f.waitAssetCatalog();
      const sourceId = f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!.value;
      const chosen = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-import-checkbox")!;
      const bookId = chosen.value; chosen.click(); await f.waitTask("asset-selection");
      let unloaded = false;
      f.target.vault.hook = (call, phase) => {
        if (!unloaded && phase === "after" && call.method === "rename" && call.next === `ob-ebook/workspace/books/${bookId}.json`) {
          unloaded = true; f.plugin._dataDisposed = true; disposeBackupRestoreTaskState(f.plugin);
          expect(resolveBackupSource(sourceId, f.plugin)).toBeDefined();
        }
      };
      f.confirm(); await f.waitTask("asset-import");
      expect(unloaded).toBe(true);
      expect(f.task().lastBusinessResult?.result).toMatchObject({ books: [{ bookId, status: "published", association: "proven" }] });
      expect(f.commits).toHaveBeenCalledOnce();
      expect(resolveBackupSource(sourceId, f.plugin)).toBeUndefined();
    } finally { f.close(); }
  });

  it("keeps the first publication when the second fails and does not start the third", async () => {
    const f = await fixture();
    f.target.vault.hook = (call, phase) => {
      if (call.method === "rename" && phase === "before" && call.next === `ob-ebook/workspace/books/${f.bookIds[1]}.json`) return createDomainError("failed");
    };
    f.confirm(); await f.waitTask("asset-import");
    expect(f.statuses()).toEqual({ [f.bookIds[0]!]: "published", [f.bookIds[1]!]: "failed", [f.bookIds[2]!]: "unprocessed" });
    expect(f.commits).toHaveBeenCalledTimes(2);
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.task().lastBusinessResult?.result).toMatchObject({ refreshPending: false });
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-refresh")).toBeNull();
    expect(f.target.vault.files.has(`ob-ebook/workspace/books/${f.bookIds[0]}.json`)).toBe(true);
    expect(f.target.vault.files.has(`ob-ebook/workspace/books/${f.bookIds[1]}.json`)).toBe(false);
    expect(f.target.vault.files.has(`ob-ebook/workspace/states/${f.bookIds[2]}.json`)).toBe(false);
    f.unchanged(); f.close();
  });

  it("reports a real late publication after Stop and leaves later books unprocessed", async () => {
    const f = await fixture(); let stopped = false;
    f.target.vault.hook = (call, phase) => {
      if (!stopped && call.method === "rename" && phase === "after" && call.next === `ob-ebook/workspace/books/${f.bookIds[0]}.json`) {
        stopped = true; f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-stop")!.click();
      }
    };
    f.confirm(); await f.waitTask("asset-import");
    expect(stopped).toBe(true);
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.task().lastBusinessResult?.result).toMatchObject({ refreshPending: false });
    expect(f.dom.window.document.querySelector(".obe-v3-asset-import-refresh")).toBeNull();
    expect(f.statuses()).toEqual({ [f.bookIds[0]!]: "published", [f.bookIds[1]!]: "unprocessed", [f.bookIds[2]!]: "unprocessed" });
    expect(f.dom.window.document.querySelector<HTMLElement>(".obe-v3-backup-maintenance-bar")?.hidden).toBe(true);
    expect(f.commits).toHaveBeenCalledOnce(); f.unchanged(); f.close();
  });

  it.each(["manifest", "missing EPUB"] as const)("retires old restore authorization when the verified source changes (%s)", async change => {
    const f = await fixture(change === "missing EPUB" ? "full" : "workspace");
    const path = `${f.backup.root}/backup-manifest.json`;
    const manifest = JSON.parse(new TextDecoder().decode(f.target.vault.files.get(path)));
    if (change === "manifest") {
      manifest.createdAt = "2026-10-30T12:00:01.000Z";
      f.target.vault.files.set(path, new TextEncoder().encode(JSON.stringify(manifest)));
    } else {
      const member = [...f.target.vault.files.keys()].find(path => path.startsWith(`${f.backup.root}/library/`) && path.endsWith(".epub"));
      expect(member).toBeDefined();
      f.target.vault.files.delete(member!);
    }
    f.confirm(); await f.waitTask("asset-import");
    expect(f.commits).not.toHaveBeenCalled();
    expect([...f.target.vault.dirs].filter(name => name.startsWith("ob-ebook-asset-import-"))).toEqual([]);
    const doc = f.dom.window.document;
    const headline = () => doc.querySelector(".obe-v3-backup-statebar-text")?.textContent;
    expect(headline()).toBe(change === "manifest" ? "The selected backup changed. Select it again before restoring."
      : "The selected backup could no longer be verified. Select it again before restoring.");
    expect(doc.querySelector(".obe-v3-asset-import-feedback")?.textContent).not.toContain(headline());
    expect(doc.querySelector(".obe-v3-asset-import-results")?.textContent).not.toContain("Check the current library before taking further action");
    expect(doc.querySelector(".obe-v3-asset-import-check-remaining")).toBeNull();
    const changeBackup = doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-choose-again")!;
    expect(changeBackup.textContent).toBe("Change backup");
    changeBackup.click();
    expect(doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-source-picker")?.open).toBe(true);
    await selectDirectZip(f); await f.waitAssetCatalog();
    expect(headline()).toBe("Selected ZIP verified; no restore has been performed.");
    expect(doc.querySelector(".obe-v3-backup-task-status")?.textContent).toContain("Needs review: 1");
    expect(doc.querySelector<HTMLDetailsElement>(".obe-v3-backup-task")?.open).toBe(false);
    expect(f.commits).not.toHaveBeenCalled();
    f.unchanged(); f.close();
  });

  it("names a changed target identity even while the in-memory runtime has not changed", async () => {
    const f = await fixture();
    try {
      const path = "ob-ebook/workspace/workspace.json", original = f.target.vault.files.get(path)!;
      const other = f.source.vault.files.get(path)!;
      expect(other).not.toEqual(original);
      f.target.vault.files.set(path, other.slice());
      const writes = () => f.target.vault.calls.filter(call => mutations.has(call.method));
      const before = writes();
      f.confirm(); await f.waitTask("asset-import");
      expect(f.commits).not.toHaveBeenCalled();
      expect(writes()).toEqual(before);
      expect(f.target.vault.files.get(path)).toEqual(other);
      expect(f.dom.window.document.querySelector(".obe-v3-backup-statebar-text")?.textContent)
        .toBe("The reading library changed. Select the backup and books again.");
    } finally { f.close(); }
  });

  it("retries only view refresh after the real publications are already complete", async () => {
    const f = await fixture(); f.refresh.mockRejectedValueOnce(Error("view refresh failed"));
    f.confirm(); await f.waitTask("asset-import");
    expect(f.commits).toHaveBeenCalledTimes(3);
    const retry = f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-refresh")!;
    expect(retry).not.toBeNull(); retry.click();
    await waitFor(() => f.refresh.mock.calls.length === 2 && f.task().operation === null);
    expect(f.commits).toHaveBeenCalledTimes(3);
    expect(f.statuses()).toEqual(Object.fromEntries(f.bookIds.map(id => [id, "published"])));
    f.unchanged(); f.close();
  });

  it("carries a real result-create-before failure as receiptPending through the snapshot and remount warning without retrying publication", async () => {
    const f = await fixture("full");
    try {
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      const sourceMode = f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-source-mode")!;
      sourceMode.value = "existing"; sourceMode.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-discover")!.click(); await f.waitTask("discover");
      const choices = f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
      choices.value = f.backup.root; choices.dispatchEvent(new f.dom.window.Event("change", { bubbles: true })); await f.waitAssetCatalog();
      const selected = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-import-checkbox")!;
      const bookId = selected.value; selected.click(); await f.waitTask("asset-selection");
      let refused = false;
      f.target.vault.hook = (call, phase) => {
        if (!refused && phase === "before" && call.method === "create" && call.path.endsWith("/result.json")) {
          refused = true; return createDomainError("failed", { message: "controlled result create-before refusal" });
        }
      };
      f.confirm(); await f.waitTask("asset-import"); f.target.vault.hook = undefined;
      expect(refused).toBe(true);
      expect(f.statuses()).toMatchObject({ [bookId]: "published" });
      expect(f.target.vault.files.has(`ob-ebook/workspace/books/${bookId}.json`)).toBe(true);
      expect(f.target.vault.files.has(`ob-ebook/workspace/states/${bookId}.json`)).toBe(true);
      const roots = [...f.target.vault.dirs].filter(path => path.startsWith("ob-ebook/workspace/artifacts/ob-ebook-asset-import-")
        && !path.endsWith("/candidate"));
      expect(roots).toHaveLength(1);
      expect(f.target.vault.files.has(`${roots[0]}/result.json`)).toBe(false);
      expect(f.task().lastBusinessResult?.result).toMatchObject({
        books: [{ bookId, status: "published", association: "unproven", receiptPending: true }],
      });
      expect(f.dom.window.document.body.textContent).toContain("Book assets were kept, but a publication receipt is not confirmed. Check the current library; do not import these books again.");
      expect(f.commits).toHaveBeenCalledOnce();
      f.remount();
      expect(f.dom.window.document.body.textContent).toContain("Book assets were kept, but a publication receipt is not confirmed. Check the current library; do not import these books again.");
      expect(f.task().lastBusinessResult?.result).toMatchObject({ books: [{ bookId, receiptPending: true }] });
      expect(f.commits).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it("treats a normal completed root's consistent current assets as warning-free existing and preserves edited progress without writes", async () => {
    const f = await fixture("full");
    try {
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-workflow-restore")!.click();
      const sourceMode = f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-source-mode")!;
      sourceMode.value = "existing"; sourceMode.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-discover")!.click(); await f.waitTask("discover");
      const choices = f.dom.window.document.querySelector<HTMLSelectElement>(".obe-v3-backup-choices")!;
      choices.value = f.backup.root; choices.dispatchEvent(new f.dom.window.Event("change", { bubbles: true })); await f.waitAssetCatalog();
      const selected = f.dom.window.document.querySelector<HTMLInputElement>(".obe-v3-asset-import-checkbox")!;
      const bookId = selected.value; selected.click(); await f.waitTask("asset-selection");
      f.confirm(); await f.waitTask("asset-import");
      expect(f.commits).toHaveBeenCalledOnce();
      const imported = f.task().lastBusinessResult?.result as any;
      expect(imported.books).toMatchObject([{ bookId, status: "published", cleanup: { status: "retained" }, receiptPending: false }]);
      const processRoot = imported.books[0].cleanup.root;
      expect(f.target.vault.dirs.has(processRoot)).toBe(true);

      const statePath = `ob-ebook/workspace/states/${bookId}.json`;
      const progress = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 8,
        lastOpenedAt: "2026-11-06T13:00:00.000Z", portableView: { readingMode: "paged" } };
      const progressBytes = new TextEncoder().encode(JSON.stringify(progress));
      f.target.vault.files.set(statePath, progressBytes.slice());
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-asset-import-choose-again")!.click();
      const inspected = await recheckAvailability(f);
      const reselected = f.dom.window.document.querySelector<HTMLInputElement>(`.obe-v3-asset-import-checkbox[value="${bookId}"]`)!;
      expect(reselected.disabled).toBe(true); expect(reselected.checked).toBe(false);
      reselected.click();
      const observation = inspected.mock.calls.findIndex(([request]) => request.bookId === bookId);
      expect(observation).toBeGreaterThanOrEqual(0);
      expect(await inspected.mock.results[observation]!.value).toMatchObject({ ok: true, value: { bookId, status: "existing", association: "unproven", reasons: [] } });
      expect(f.task().operation).toBeNull();
      expect(f.task().lastResult?.result).toMatchObject({ root: f.backup.root });
      expect(f.dom.window.document.body.textContent).toContain("Book assets already exist; no files were written and current progress is kept");
      expect(f.dom.window.document.querySelector<HTMLButtonElement>(".obe-v3-backup-primary")?.disabled).toBe(true);
      expect(f.dom.window.document.body.textContent).not.toContain("association is not proven");
      expect(f.dom.window.document.body.textContent).not.toContain("publication receipt is not confirmed");
      expect(f.dom.window.document.querySelector(`[data-obe-asset-book-id="${bookId}"] .obe-v3-asset-import-warning`)).toBeNull();
      expect(f.target.vault.files.get(statePath)).toEqual(progressBytes);
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
      expect(f.commits).toHaveBeenCalledOnce();
      expect(f.target.vault.dirs.has(processRoot)).toBe(true);
    } finally { f.close(); }
  });

  it("does not paint a deferred direct note into a retired Backup panel", async () => {
    const f = await fixture("full");
    try {
      const doc = f.dom.window.document;
      const input = doc.querySelector<HTMLInputElement>(".obe-v3-backup-directory-path")!;
      input.value = "Incoming/source";
      input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      doc.querySelector<HTMLButtonElement>(".obe-v3-backup-import-directory")!.click();
      await f.waitAssetCatalog();
      const button = doc.querySelector<HTMLButtonElement>(".obe-v3-asset-import-book .obe-v3-asset-import-open-note")!;
      const retiredPanel = button.closest<HTMLElement>(".obe-v3-asset-import-panel")!;
      expect(retiredPanel).not.toBeNull();
      const queued = f.delayActions();
      button.click();
      expect(queued).toHaveLength(1);
      const beforeWrites = f.target.vault.calls.filter(call => mutations.has(call.method)).length;
      f.remount();
      expect(retiredPanel.isConnected).toBe(false);
      await queued[0]!();
      expect(retiredPanel.querySelector(".obe-v3-source-note-preview") === null).toBe(true);
      expect(doc.querySelector(".obe-v3-source-note-preview") === null).toBe(true);
      expect(f.openFile).not.toHaveBeenCalled();
      expect(f.target.vault.calls.filter(call => mutations.has(call.method))).toHaveLength(beforeWrites);
    } finally { f.close(); }
  });
});

it("fences a detached record review by its live workspace and exact open book or note", () => {
  const dom = new JSDOM("<main></main>");
  const container = dom.window.document.querySelector("main")!;
  const controller = new AbortController();
  const close = vi.fn(), dispose = vi.fn(), run = vi.fn();
  const note = "Synthetic/Notes/Book.md";
  const target = { bookId: "synthetic-book" };
  const readers = new Set<{ _v3BookId: string }>();
  let editors: { view: { file: { path: string } } }[] = [];
  let pageCurrent = true, workspaceCurrent = true;
  // The UI calls the guard without a path; the host's commit port can also supply the canonical path.
  let captured!: Omit<Parameters<typeof mountBookRecordImport>[2], "canPublish"> & {
    canPublish: (canonicalNotePath?: string) => boolean;
  };
  const mount = vi.fn((_root, _target, options: typeof captured) => { captured = options; return dispose; });
  const open = new Function("mountBookRecordImport", `${hostDeclaration("openG2ReadingRecordDialog")}\nreturn openG2ReadingRecordDialog;`)(mount);
  try {
    const plugin = { app: { workspace: { getLeavesOfType: () => editors } }, _g2Readers: readers };
    const review = open(plugin, target, { container, title: "Test", signal: controller.signal,
      current: () => pageCurrent, scopeCurrent: () => workspaceCurrent, notePath: () => note,
      refresh: vi.fn(), embeddedClose: close, run, service: {} });
    expect(mount).toHaveBeenCalledOnce();
    expect(captured.canPublish?.(undefined)).toBe(true);
    controller.abort();
    pageCurrent = false;
    review.close(); // The already-retired child must not dispatch another parent close.
    expect(dispose).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled();
    expect(captured.canPublish?.(note)).toBe(true);
    readers.add({ _v3BookId: target.bookId });
    expect(captured.canPublish?.(note)).toBe(false);
    readers.clear();
    editors = [{ view: { file: { path: "Synthetic/Notes/Another.md" } } }];
    expect(captured.canPublish?.(note)).toBe(true);
    expect(captured.canPublish?.("Synthetic/Notes/Another.md")).toBe(false);
    workspaceCurrent = false;
    expect(captured.canPublish?.(note)).toBe(false);
  } finally { dom.window.close(); }
});
