import { uiText } from "../src/i18n";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { createDomainError, errorResult, isResult, isStableId, okResult, operationContextError } from "../src/data/contracts";
import { captureAssetImportRequest, captureAssetImportCommitRequest } from "../src/data/asset-import";
import { isProjectionCoverageV1 } from "../src/data/reader-data-contracts";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function method(name: string) {
  let found: ts.MethodDeclaration | undefined;
  function visit(node: ts.Node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(file) === name) found = node;
    else if (!found) ts.forEachChild(node, visit);
  }
  visit(file);
  if (!found) throw Error(`Missing host method ${name}`);
  return found.getText(file).replace(name, "function");
}
function declaration(name: string) {
  const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error(`Missing host function ${name}`);
  return node.getText(file);
}
const workspaceId = "asset-target", bookId = "123e4567-e89b-12d3-a456-426614174001";
const root = "ob-ebook-backup-123e4567-e89b-12d3-a456-426614174090", digest = "a".repeat(64);
const request = { root, bookId, workspaceId, token: digest };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

/** Actual host methods with SDK-shaped dependencies; not a Native filesystem test. */
function fixture() {
  const controller = new AbortController();
  const context = { operationId: "asset-host", generation: 0, signal: controller.signal };
  const published = { kind: "asset-import", bookId, status: "published", sourceMissing: false, association: "proven", reasons: [] };
  const service = {
    validateExistingWorkspace: vi.fn(async (operation: typeof context) => okResult(operation.operationId, { workspaceId })),
    inspectBookAssets: vi.fn(async () => okResult(context.operationId, { root, bookId, token: digest, manifestSha256: digest,
      status: "new", sourceMissing: false, association: "unproven", reasons: [] })),
    importBookAssets: vi.fn(async () => okResult(context.operationId, published)),
    queryBook: vi.fn(async () => okResult(context.operationId, { markdownStatus: "available", book: { bookId, note: { path: "notes/owned.md" } },
      coverage: { kind: "book-notes-v1", bookId, workspaceId, notePath: "ob-ebook/notes/owned.md", bookHash: `sha256:${digest}`, noteHash: `sha256:${digest}` } })),
  };
  class TFile { extension = "md"; constructor(readonly path: string) {} }
  const openFile = vi.fn(async () => undefined), leaves: any[] = [], notices: string[] = [];
  const sourceNote = vi.fn(async () => okResult(context.operationId, { path: `${root}/notes/original.md`, sha256: digest }));
  const plugin: any = {
    settings: { v3DataEnabled: true }, _dataDisposed: false, _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: service, vaultAdapter: { workspaceRoot: "ob-ebook" } } },
    app: { plugins: { plugins: {} }, vault: { getAbstractFileByPath: vi.fn((path: string) => new TFile(path)) },
      workspace: { getLeavesOfType: vi.fn(() => leaves), getLeaf: vi.fn(() => ({ openFile })) } },
    _initializeV3RuntimeBoundary: vi.fn(), _retryV3WorkspaceInitialization: null,
    _createV3EmptyWorkspaceFromSettings: vi.fn(), openLibrary: vi.fn(),
  };
  plugin.app.plugins.plugins["glosstrail"] = plugin;
  const dependencies = { createDomainError, errorResult, isResult, isStableId, okResult, operationContextError,
    captureAssetImportRequest, captureAssetImportCommitRequest, isProjectionCoverageV1, readAssetImportNote: sourceNote,
    uiText: (text: string) => text, ObsidianVaultAdapter: class {}, TFile, LIBRARY_VIEW_TYPE: "library",
    g2Context: new Function(`${declaration("g2Context")}\nreturn g2Context;`)(),
    Notice: class { constructor(text: string) { notices.push(text); } } };
  const helpers = ["captureV3AssetImportHostRequest", "v3AssetImportRuntimeIsCurrent"].map(declaration).join("\n");
  for (const name of ["_getV3AssetImportRuntime", "_canImportV3BookAssetsFromSettings", "_runV3BookAssetsFromSettings",
    "_inspectV3BookAssetsFromSettings", "_importV3BookAssetsFromSettings", "_refreshV3AssetImportViews", "_openV3AssetImportNote"]) {
    plugin[name] = new Function(...Object.keys(dependencies), `${helpers}\nreturn ${method(name)};`)(...Object.values(dependencies));
  }
  return { plugin, controller, context, service, published, openFile, sourceNote, leaves, notices };
}

describe("P1 asset import host admission", () => {
  it.each(["disabled", "no-runtime", "identity", "owner", "disposed", "service-missing"])("rejects %s without initializing or publishing", async kind => {
    const f = fixture();
    if (kind === "disabled") f.plugin.settings.v3DataEnabled = false;
    if (kind === "no-runtime") f.plugin._v3RuntimeState = { enabled: false };
    if (kind === "identity") f.plugin._v3ExpectedWorkspaceId = "other";
    if (kind === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
    if (kind === "disposed") f.plugin._dataDisposed = true;
    if (kind === "service-missing") f.plugin._v3RuntimeState.application.readerDataService = {};
    expect(f.plugin._canImportV3BookAssetsFromSettings()).toBe(false);
    expect(await f.plugin._importV3BookAssetsFromSettings(request, f.context)).toMatchObject({ ok: false });
    expect(f.service.importBookAssets).not.toHaveBeenCalled();
    expect(f.plugin._initializeV3RuntimeBoundary).not.toHaveBeenCalled();
    expect(f.plugin._createV3EmptyWorkspaceFromSettings).not.toHaveBeenCalled();
    expect(f.plugin.openLibrary).not.toHaveBeenCalled();
  });

  it.each(["_v3RestoreActivation", "_v3RestoreReloadRequired", "_v3WorkspaceRecoveryOperation", "_v3RecoveryVolatileCheckpoint",
    "_v3InitializationAttempt", "_v3WorkspaceRetry", "_v3LibraryCreation"])("rejects protected host state %s", async name => {
    const f = fixture(); f.plugin[name] = {};
    expect(f.plugin._canImportV3BookAssetsFromSettings()).toBe(false);
    expect(await f.plugin._importV3BookAssetsFromSettings(request, f.context)).toMatchObject({ ok: false });
    expect(f.service.validateExistingWorkspace).not.toHaveBeenCalled();
  });

  it.each([{ checkpoint: {} }, { invalid: true }])("rejects a persistent recovery record", async state => {
    const f = fixture(); f.plugin._v3WorkspaceRecoveryState = state;
    expect((await f.plugin._importV3BookAssetsFromSettings(request, f.context)).ok).toBe(false);
  });

  it("captures input before fresh validation and forwards only the data request", async () => {
    const f = fixture(), entered = deferred(), release = deferred();
    f.service.validateExistingWorkspace.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return okResult(f.context.operationId, { workspaceId }); });
    const input = { ...request }, context = { ...f.context };
    const operation = f.plugin._importV3BookAssetsFromSettings(input, context); await entered.promise;
    input.bookId = "other"; input.workspaceId = "other"; input.token = "b".repeat(64); context.operationId = "mutated";
    release.resolve();
    expect(await operation).toMatchObject({ ok: true, value: { status: "published" } });
    expect(f.service.importBookAssets).toHaveBeenCalledWith({ root, bookId, token: digest }, expect.objectContaining({ operationId: "asset-host", bookId }));
  });

  it.each(["abort", "owner", "runtime", "marker"])("rejects %s changing during pre-dispatch validation", async kind => {
    const f = fixture();
    f.service.validateExistingWorkspace.mockImplementationOnce(async () => {
      if (kind === "abort") f.controller.abort();
      if (kind === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (kind === "runtime") f.plugin._v3RuntimeState = { ...f.plugin._v3RuntimeState };
      return okResult(f.context.operationId, { workspaceId: kind === "marker" ? "changed" : workspaceId });
    });
    expect((await f.plugin._importV3BookAssetsFromSettings(request, f.context)).ok).toBe(false);
    expect(f.service.importBookAssets).not.toHaveBeenCalled();
  });

  it.each(["abort", "owner", "unload"])("preserves a dispatched publication after %s", async kind => {
    const f = fixture();
    f.service.importBookAssets.mockImplementationOnce(async () => {
      if (kind === "abort") f.controller.abort();
      if (kind === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (kind === "unload") f.plugin._dataDisposed = true;
      return okResult(f.context.operationId, f.published);
    });
    expect(await f.plugin._importV3BookAssetsFromSettings(request, f.context)).toMatchObject({ ok: true, value: f.published });
    expect(f.service.importBookAssets).toHaveBeenCalledOnce();
  });

  it.each(["operation", "book"])("rejects a mismatched %s result without redispatching", async kind => {
    const f = fixture();
    f.service.importBookAssets.mockResolvedValueOnce(okResult(kind === "operation" ? "other-operation" : f.context.operationId,
      { ...f.published, bookId: kind === "book" ? "other-book" : bookId }));
    expect(await f.plugin._importV3BookAssetsFromSettings(request, f.context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.service.importBookAssets).toHaveBeenCalledOnce();
  });

  it("keeps a thrown dispatch uncertain instead of implying no files were written", async () => {
    const f = fixture(); f.service.importBookAssets.mockRejectedValueOnce(Error("late throw"));
    expect(await f.plugin._importV3BookAssetsFromSettings(request, f.context)).toMatchObject({ ok: false, error: { code: "partial" } });
  });

  it("invalidates read-only plans if runtime identity changes during inspection", async () => {
    const f = fixture();
    f.service.inspectBookAssets.mockImplementationOnce(async () => {
      f.plugin._v3WorkspaceId = "changed";
      return okResult(f.context.operationId, { root, bookId, token: digest, manifestSha256: digest, status: "new", sourceMissing: false, association: "unproven", reasons: [] });
    });
    expect((await f.plugin._inspectV3BookAssetsFromSettings({ root, bookId, workspaceId }, f.context)).ok).toBe(false);
    expect(f.service.importBookAssets).not.toHaveBeenCalled();
  });

  it.each(["getter", "extra", "scope"])("rejects invalid %s requests before I/O", async kind => {
    const f = fixture(), getter = vi.fn(() => root);
    const input = kind === "getter" ? Object.defineProperty({ ...request }, "root", { enumerable: true, get: getter })
      : kind === "extra" ? { ...request, path: "outside.md" } : { ...request, workspaceId: "other" };
    expect((await f.plugin._importV3BookAssetsFromSettings(input, f.context)).ok).toBe(false);
    expect(getter).not.toHaveBeenCalled(); expect(f.service.validateExistingWorkspace).not.toHaveBeenCalled();
  });

  it("refreshes an already-open same-service Library without importing or opening another view", async () => {
    const f = fixture(), refresh = vi.fn(async (current: () => boolean) => { expect(current()).toBe(true); });
    f.leaves.push({ view: { plugin: f.plugin, _g2Controller: new AbortController(), _g2Service: f.service, refreshG2Library: refresh } });
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(true);
    expect(refresh).toHaveBeenCalledOnce(); expect(f.service.importBookAssets).not.toHaveBeenCalled();
    expect(f.plugin.openLibrary).not.toHaveBeenCalled();
  });

  it("reports refresh failure without retrying a publication", async () => {
    const f = fixture(), refresh = vi.fn(async () => { throw Error("view failure"); });
    f.leaves.push({ view: { plugin: f.plugin, _g2Controller: new AbortController(), _g2Service: f.service, refreshG2Library: refresh } });
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(false);
    expect(f.service.importBookAssets).not.toHaveBeenCalled();
  });

  function actualLibrary(f: ReturnType<typeof fixture>) {
    const listBooks = vi.fn(async (_context: any) => okResult("list", [{ bookId }]));
    Object.assign(f.service, { listBooks });
    const view: any = { plugin: f.plugin, _g2Controller: new AbortController(), _g2Service: f.service,
      _disposeG2LibraryCovers: vi.fn(), _setG2LibraryStatus: vi.fn(),
      _renderG2LibraryBooks: vi.fn(function(this: any) { this._g2LibraryState = { kind: "books" }; }),
      _showG2LibraryState: vi.fn(function(this: any, kind: string) { this._g2LibraryState = { kind }; }) };
    const g2Context = new Function(`${declaration("g2Context")}\nreturn g2Context;`)();
    view.refreshG2Library = new Function("g2Context", "uiText", `return ${method("refreshG2Library")};`)(g2Context, uiText);
    f.leaves.push({ view });
    return { view, listBooks };
  }

  it("refreshes actual Library after Stop using live read-only contexts, without importing again", async () => {
    const f = fixture(), { view, listBooks } = actualLibrary(f);
    expect((await f.plugin._importV3BookAssetsFromSettings(request, f.context)).ok).toBe(true);
    f.controller.abort();
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(true);
    expect(f.service.validateExistingWorkspace.mock.calls.at(-1)![0].signal.aborted).toBe(false);
    expect(listBooks.mock.calls[0]![0].signal.aborted).toBe(false);
    expect(view._g2Books).toEqual([{ bookId }]); expect(view._renderG2LibraryBooks).toHaveBeenCalledOnce();
    expect(f.service.importBookAssets).toHaveBeenCalledOnce();
  });

  it.each(["generation", "controller", "service", "owner", "workspace", "runtime"])("does not accept actual Library refresh after %s changes", async kind => {
    const f = fixture(), { view, listBooks } = actualLibrary(f);
    listBooks.mockImplementationOnce(async () => {
      if (kind === "generation") view._g2ListGeneration++;
      if (kind === "controller") view._g2Controller = new AbortController();
      if (kind === "service") view._g2Service = {};
      if (kind === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (kind === "workspace") f.plugin._v3ExpectedWorkspaceId = "other";
      if (kind === "runtime") f.plugin._v3RuntimeState = { ...f.plugin._v3RuntimeState };
      return okResult("list", [{ bookId }]);
    });
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(false);
    expect(view._renderG2LibraryBooks).not.toHaveBeenCalled();
    expect(f.service.importBookAssets).not.toHaveBeenCalled();
  });

  it("does not claim an open Library with an aborted controller was refreshed", async () => {
    const f = fixture(), { view, listBooks } = actualLibrary(f); view._g2Controller.abort();
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(false);
    expect(listBooks).not.toHaveBeenCalled(); expect(f.service.importBookAssets).not.toHaveBeenCalled();
  });

  it("keeps actual list and settings refresh failures visible and retries only refresh", async () => {
    const f = fixture(), { view, listBooks } = actualLibrary(f);
    listBooks.mockResolvedValueOnce(errorResult("list", createDomainError("failed")) as any);
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(false);
    expect(view._g2LibraryState.kind).toBe("error");
    f.plugin._v3WorkspaceSettingsState = { refresh: () => { throw Error("settings refresh"); } };
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(false);
    f.plugin._v3WorkspaceSettingsState = null;
    expect(await f.plugin._refreshV3AssetImportViews(workspaceId)).toBe(true);
    expect(f.service.importBookAssets).not.toHaveBeenCalled();
  });

  it("opens only a current Markdown coverage binding, not a caller-supplied path", async () => {
    const f = fixture(), input = { root, bookId, workspaceId, manifestSha256: digest };
    expect(await f.plugin._openV3AssetImportNote(input, f.context)).toMatchObject({ ok: true, value: true });
    expect(f.plugin.app.vault.getAbstractFileByPath).toHaveBeenCalledWith("ob-ebook/notes/owned.md");
    expect(f.sourceNote).not.toHaveBeenCalled(); expect(f.openFile).toHaveBeenCalledOnce();
    expect((await f.plugin._openV3AssetImportNote({ ...input, path: "outside.md" }, f.context)).ok).toBe(false);
    expect(f.openFile).toHaveBeenCalledOnce();
  });

  it("opens a verified backup note when no usable current note is available", async () => {
    const f = fixture(); f.service.queryBook.mockResolvedValueOnce(errorResult(f.context.operationId, createDomainError("missing")));
    expect((await f.plugin._openV3AssetImportNote({ root, bookId, workspaceId, manifestSha256: digest }, f.context)).ok).toBe(true);
    expect(f.sourceNote).toHaveBeenCalledWith(expect.anything(), { root, bookId, manifestSha256: digest }, expect.objectContaining({ bookId }));
    expect(f.plugin.app.vault.getAbstractFileByPath).toHaveBeenCalledWith(`${root}/notes/original.md`);
    expect(f.notices).toEqual(["Opened the note from the selected backup. The current reading library was not changed."]);
  });

  it("opens the selected backup candidate rather than an unrelated same-ID current note", async () => {
    const f = fixture();
    expect((await f.plugin._openV3AssetImportNote({ root, bookId, workspaceId, manifestSha256: digest, origin: "backup" }, f.context)).ok).toBe(true);
    expect(f.service.queryBook).not.toHaveBeenCalled();
    expect(f.plugin.app.vault.getAbstractFileByPath).toHaveBeenCalledWith(`${root}/notes/original.md`);
    expect(f.sourceNote).toHaveBeenCalledOnce();
  });

  it("does not replace an unavailable explicit backup note with current content", async () => {
    const f = fixture(); f.sourceNote.mockResolvedValueOnce(errorResult(f.context.operationId, createDomainError("stale")));
    expect((await f.plugin._openV3AssetImportNote({ root, bookId, workspaceId, manifestSha256: digest, origin: "backup" }, f.context)).ok).toBe(false);
    expect(f.service.queryBook).not.toHaveBeenCalled(); expect(f.openFile).not.toHaveBeenCalled();
  });

  it("does not open native Markdown after owner loss", async () => {
    const f = fixture(); f.service.queryBook.mockImplementationOnce(async () => {
      f.plugin.app.plugins.plugins["glosstrail"] = {}; return errorResult(f.context.operationId, createDomainError("missing"));
    });
    expect((await f.plugin._openV3AssetImportNote({ root, bookId, workspaceId, manifestSha256: digest }, f.context)).ok).toBe(false);
    expect(f.openFile).not.toHaveBeenCalled(); expect(f.sourceNote).not.toHaveBeenCalled();
  });
});
