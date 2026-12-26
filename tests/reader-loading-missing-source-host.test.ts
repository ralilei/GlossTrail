import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { isStableId, okResult, errorResult, createDomainError } from "../src/data/contracts";
import { validateReaderBookProjection, isProjectionCoverageV1 } from "../src/data/reader-data-contracts";
import { createWorkspacePaths } from "../src/data/v3-paths";
import { NEW_LIBRARY_ROOT, DEFAULT_WORKSPACE_ROOT } from "../src/data/workspace-location";

const ast = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const node = ast.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!node) throw Error(`Missing function ${name}`);
  return node.getText(ast);
}
const bookId = "123e4567-e89b-12d3-a456-426614174001", workspaceId = "asset-target", digest = "a".repeat(64);
const stamp = "2026-10-30T00:00:00.000Z";
function fixture(mobile = false) {
  const book = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
    metadata: { title: "Retained knowledge", authors: [], format: "epub" },
    source: { path: "library/missing.epub", sha256: digest, byteSize: 42 },
    note: { path: "notes/owned.md", format: "reading-notes-v3" },
    annotations: [], bookmarks: [], createdAt: stamp, updatedAt: stamp };
  const projection: any = { book, entries: [], markdownStatus: "available", diagnostics: [],
    coverage: { kind: "book-notes-v1", bookId, workspaceId, notePath: "ob-ebook/notes/owned.md", bookHash: `sha256:${digest}`, noteHash: `sha256:${digest}` } };
  const service = {
    validateExistingWorkspace: vi.fn(async () => okResult("check", { workspaceId })),
    queryBook: vi.fn(async () => okResult("query", projection)),
  };
  class TFile { extension = "md"; constructor(readonly path: string) {} }
  const openFile = vi.fn(async () => undefined), exists = vi.fn(async (_path: string) => okResult("exists", false));
  const plugin: any = { settings: { v3DataEnabled: true }, _v3WorkspaceId: workspaceId, _v3ExpectedWorkspaceId: workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: service } }, openLibrary: vi.fn(),
    app: { plugins: { plugins: {} }, vault: { getAbstractFileByPath: vi.fn((path: string) => new TFile(path)) },
      workspace: { getLeaf: vi.fn(() => ({ openFile })) } } };
  plugin.app.plugins.plugins["glosstrail"] = plugin;
  class Modal {}
  const session = { currentGeneration: 1, isCurrent: () => true };
  const reader: any = Object.assign(mobile ? new Modal() : {}, { plugin, _v3Session: session, _v3Token: 2, _v3SwitchRequest: 3 });
  if (mobile) plugin._openReaderModal = reader;
  else reader.leaf = { view: reader };
  const requestClose = vi.fn(async () => true), closeHost = vi.fn();
  const owner: any = { plugin, reader, bookId, runtime: plugin._v3RuntimeState, routed: true, session,
    generation: 1, token: 2, switchRequest: 3, ui: { fail: vi.fn() } };
  plugin._v3ReaderLoading = owner; reader._v3Loading = owner;
  const dependencies = { DEFAULT_WORKSPACE_ROOT, NEW_LIBRARY_ROOT, isStableId, validateReaderBookProjection, isProjectionCoverageV1, createWorkspacePaths,
    TFile, Modal, requestV3ReaderClose: requestClose, closeOwnedV3ReaderHost: closeHost,
    ObsidianVaultAdapter: class { exists = exists; }, Notice: class {},
    uiText: (text: string) => text, invokeV3UiAction: (action: () => Promise<void>) => action(),
    settleV3ReaderLoadingTask: vi.fn(), disposeV3ReaderLoading: vi.fn(), v3IntentIsCurrent: () => true };
  const names = ["g2Context", "unboundLibraryRoot", "v3WorkspacePaths", "v3ReaderLoadingIsCurrent", "inspectV3ReaderMissingSource", "showV3ReaderMissingSource", "failV3ReaderLoading"];
  const helpers = names.map(declaration).join("\n");
  const host = new Function(...Object.keys(dependencies), `${helpers}\nreturn { inspectV3ReaderMissingSource, showV3ReaderMissingSource, failV3ReaderLoading };`)(...Object.values(dependencies));
  return { host, owner, plugin, reader, session, projection, service, exists, openFile, requestClose, closeHost };
}

describe("actual Reader missing-source host boundary (not Native acceptance)", () => {
  it.each(["source-missing", "book-missing", "failed"])("routes the actual failed-load branch safely for %s", async kind => {
    const f = fixture();
    if (kind === "book-missing") f.service.queryBook.mockResolvedValueOnce(errorResult("query", createDomainError("missing")) as any);
    let branch = "";
    function visit(node: ts.Node) {
      if (ts.isIfStatement(node) && node.expression.getText(ast) === "!opened.ok"
        && node.getText(ast).includes("showV3ReaderMissingSource")) branch = node.getText(ast);
      else ts.forEachChild(node, visit);
    }
    visit(ast); expect(branch).not.toBe("");
    const status = vi.fn(), settle = vi.fn();
    const session = { ...f.session, isCurrent: () => true }; f.owner.session = session; f.reader._v3Session = session;
    const deps = { ...f.host, reader: f.reader, loading: f.owner, session,
      opened: { ok: false, error: { code: kind === "failed" ? "failed" : "missing" } }, bookId,
      canRecordOpening: () => true, isCurrentOpening: () => true,
      recordV3Diagnostic: vi.fn(), setV3ReaderStatus: status, settleLayout: settle,
      uiText: (text: string) => text, console: { error: vi.fn() } };
    await new Function(...Object.keys(deps), `return (async () => { ${branch} })();`)(...Object.values(deps));
    expect(settle).toHaveBeenCalledWith(null);
    const message = f.owner.ui.fail.mock.calls[0][0];
    if (kind === "source-missing") expect(message).toContain("original book file is missing");
    else expect(message).toBe("Could not open book: {0}");
    if (kind === "failed") expect(f.service.queryBook).not.toHaveBeenCalled();
  });

  it("proves an existing valid book and absent source, then opens only its freshly queried Markdown binding", async () => {
    const f = fixture();
    expect(validateReaderBookProjection(f.projection)).toBeNull();
    expect(await f.host.showV3ReaderMissingSource(f.owner)).toBe(true);
    expect(f.exists).toHaveBeenCalledWith("ob-ebook/library/missing.epub", expect.objectContaining({ bookId }));
    const [message, retryable, action] = f.owner.ui.fail.mock.calls[0];
    expect(message).toContain("original book file is missing"); expect(retryable).toBe(false);
    expect(action.label).toBe("Open Markdown note"); expect(f.owner.nonRetryable).toBe(true);
    // Failure cleanup may dispose the failed Session; the surviving UI still rechecks the current owner.
    f.owner.session = null; f.owner.generation = undefined; f.reader._v3Session = null;
    await action.onClick();
    expect(f.service.queryBook).toHaveBeenCalledTimes(2);
    expect(f.openFile).toHaveBeenCalledWith(expect.objectContaining({ path: "ob-ebook/notes/owned.md" }));
  });

  it.each(["note", "library", "drained"])("reveals the mobile %s destination through the existing close path", async kind => {
    const f = fixture(true);
    if (kind === "library") { f.projection.markdownStatus = "missing"; delete f.projection.coverage; }
    await f.host.showV3ReaderMissingSource(f.owner);
    if (kind === "drained") { f.owner.session = null; f.reader._v3Session = null; }
    await f.owner.ui.fail.mock.calls[0][2].onClick();
    if (kind === "library") expect(f.plugin.openLibrary).toHaveBeenCalledOnce();
    else expect(f.openFile).toHaveBeenCalledOnce();
    if (kind === "drained") {
      expect(f.closeHost).toHaveBeenCalledWith(f.reader); expect(f.requestClose).not.toHaveBeenCalled();
    } else {
      expect(f.requestClose).toHaveBeenCalledWith(f.reader); expect(f.closeHost).not.toHaveBeenCalled();
    }
  });

  it.each(["open-failed", "owner-changed"])("does not close the mobile Reader after %s", async kind => {
    const f = fixture(true); await f.host.showV3ReaderMissingSource(f.owner);
    const action = f.owner.ui.fail.mock.calls[0][2];
    if (kind === "open-failed") {
      f.openFile.mockRejectedValueOnce(Error("cannot open note"));
      await expect(action.onClick()).rejects.toThrow("cannot open note");
    } else {
      f.openFile.mockImplementationOnce(async () => { f.plugin._openReaderModal = {}; });
      await action.onClick();
    }
    expect(f.closeHost).not.toHaveBeenCalled(); expect(f.requestClose).not.toHaveBeenCalled();
  });

  it.each(["marker-missing", "book-missing", "invalid-book", "source-present", "source-error", "wrong-book"])("does not misclassify %s as missing original", async kind => {
    const f = fixture();
    if (kind === "marker-missing") f.service.validateExistingWorkspace.mockResolvedValueOnce(errorResult("check", createDomainError("missing")) as any);
    if (kind === "book-missing") f.service.queryBook.mockResolvedValueOnce(errorResult("query", createDomainError("missing")) as any);
    if (kind === "invalid-book") f.projection.book.source.path = "../outside.epub";
    if (kind === "source-present") f.exists.mockResolvedValueOnce(okResult("exists", true));
    if (kind === "source-error") f.exists.mockResolvedValueOnce(errorResult("exists", createDomainError("failed")) as any);
    if (kind === "wrong-book") f.projection.book.bookId = "123e4567-e89b-12d3-a456-426614174002";
    expect(await f.host.showV3ReaderMissingSource(f.owner)).toBe(false);
    expect(f.owner.ui.fail).not.toHaveBeenCalled(); expect(f.openFile).not.toHaveBeenCalled();
  });

  it.each(["no-note", "no-coverage", "foreign-workspace"])("offers the Library instead of an unproved Markdown entry for %s", async kind => {
    const f = fixture();
    if (kind === "no-note") { f.projection.markdownStatus = "missing"; delete f.projection.coverage; }
    if (kind === "no-coverage") delete f.projection.coverage;
    if (kind === "foreign-workspace") f.projection.coverage.workspaceId = "other";
    expect(await f.host.showV3ReaderMissingSource(f.owner)).toBe(true);
    const action = f.owner.ui.fail.mock.calls[0][2]; expect(action.label).toBe("Back to library");
    action.onClick(); expect(f.plugin.openLibrary).toHaveBeenCalledOnce(); expect(f.openFile).not.toHaveBeenCalled();
  });

  it.each(["owner", "session", "generation", "token", "workspace", "service"])("fences %s changes during the asynchronous source check", async kind => {
    const f = fixture();
    f.exists.mockImplementationOnce(async () => {
      if (kind === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
      if (kind === "session") f.reader._v3Session = {};
      if (kind === "generation") f.session.currentGeneration++;
      if (kind === "token") f.reader._v3Token++;
      if (kind === "workspace") f.plugin._v3ExpectedWorkspaceId = "other";
      if (kind === "service") f.plugin._v3RuntimeState.application.readerDataService = {};
      return okResult("exists", false);
    });
    expect(await f.host.showV3ReaderMissingSource(f.owner)).toBe(false);
    expect(f.owner.ui.fail).not.toHaveBeenCalled();
  });

  it.each(["path", "owner", "source"])("rechecks %s before activating Markdown", async kind => {
    const f = fixture(); await f.host.showV3ReaderMissingSource(f.owner);
    const action = f.owner.ui.fail.mock.calls[0][2];
    if (kind === "path") f.projection.coverage.notePath = "outside.md";
    if (kind === "owner") f.plugin.app.plugins.plugins["glosstrail"] = {};
    if (kind === "source") f.exists.mockResolvedValueOnce(okResult("exists", true));
    await action.onClick(); expect(f.openFile).not.toHaveBeenCalled();
  });
});
