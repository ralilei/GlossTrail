import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";
import { createDomainError, isStableId, okResult, type OperationContext } from "../src/data/contracts";
import { createWorkspacePaths } from "../src/data/v3-paths";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const context = (): OperationContext => ({ operationId: "source-route-test", generation: 0, signal: new AbortController().signal });
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const sourcePath = "ob-ebook/library/book.epub";
const documentPath = "ob-ebook/workspace/books/book-1.json";
const book = (bookId = "book-1") => ({
  kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata: { title: "Route fixture", authors: [], format: "epub" },
  source: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 4 },
  note: { path: `notes/${bookId}.md`, format: "reading-notes-v3" }, annotations: [],
  createdAt: "2026-11-06T00:00:00.000Z", updatedAt: "2026-11-06T00:00:00.000Z",
});
async function storeFixture() {
  const vault = new G3MemoryVault(), store = new V3WorkspaceStore(vault, vi.fn());
  expect((await store.validateOrInitialize(context(), true)).ok).toBe(true);
  vault.files.set(documentPath, encode(book()));
  vault.files.set(sourcePath, new Uint8Array([1, 2, 3, 4]));
  vault.files.set("ob-ebook/notes/book-1.md", new TextEncoder().encode("Must not read Markdown"));
  vault.calls.length = 0;
  return { vault, store };
}

describe("formal EPUB source ownership", () => {
  it("forwards Store through G2 and G3 without expanding shelf DTOs or reading source/Markdown", async () => {
    const { vault, store } = await storeFixture();
    const service = createV3ReaderDataService({ workspaceStore: store, publicationService: {} as PublicationService });
    const result = await service.resolveBookIdBySourcePath!(sourcePath, context());
    expect(result).toMatchObject({ ok: true, value: "book-1" });
    expect(vault.calls.filter(call => call.method === "read").every(call => call.path === "ob-ebook/workspace/workspace.json"
      || /^ob-ebook\/workspace\/books\/[^/]+\.json$/.test(call.path))).toBe(true);
    expect(vault.calls.every(call => ["read", "exists", "list"].includes(call.method))).toBe(true);
    const shelf = await service.listBooks(context());
    expect(shelf.ok && Object.keys(shelf.value[0]).sort()).toEqual(["bookId", "metadata"]);
  });

  it.each(["Other/book.epub", "ob-ebook/library/sub/book.epub", "ob-ebook/library/../book.epub", "ob-ebook/library/book.pdf", "ob-ebook/library/a\\b.epub"])("rejects a non-formal path before I/O (%s)", async path => {
    const { vault, store } = await storeFixture();
    expect((await store.resolveBookIdBySourcePath(path, context())).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it("returns null for a safe unmanaged source and rejects scoped lookup", async () => {
    const { vault, store } = await storeFixture();
    expect(await store.resolveBookIdBySourcePath("ob-ebook/library/unmanaged.epub", context())).toMatchObject({ ok: true, value: null });
    vault.calls.length = 0;
    expect((await store.resolveBookIdBySourcePath(sourcePath, { ...context(), bookId: "book-1" })).ok).toBe(false);
    expect(vault.calls).toHaveLength(0);
  });

  it.each(["invalid-json", "invalid-document", "wrong-id", "duplicate-source", "unexpected-entry", "duplicate-list"])("cannot infer uniqueness from a tolerant scan (%s)", async kind => {
    const { vault, store } = await storeFixture();
    const otherPath = "ob-ebook/workspace/books/book-2.json";
    if (kind === "invalid-json") vault.files.set(otherPath, new TextEncoder().encode("{"));
    if (kind === "invalid-document") vault.files.set(otherPath, encode({ bookId: "book-2" }));
    if (kind === "wrong-id") vault.files.set(otherPath, encode(book("wrong-id")));
    if (kind === "duplicate-source") vault.files.set(otherPath, encode(book("book-2")));
    if (kind === "unexpected-entry") vault.files.set("ob-ebook/workspace/books/unknown.txt", encode({}));
    if (kind === "duplicate-list") {
      const list = vault.list.bind(vault);
      vi.spyOn(vault, "list").mockImplementation(async (path, operation) => {
        const result = await list(path, operation);
        return path.endsWith("/books") && result.ok ? okResult(operation.operationId, [...result.value, result.value[0]]) : result;
      });
    }
    expect((await store.resolveBookIdBySourcePath(sourcePath, context())).ok).toBe(false);
    expect(vault.calls.every(call => ["read", "exists", "list"].includes(call.method))).toBe(true);
  });

  it.each(["document", "listing", "workspace", "abort", "read-failure"])("rejects changing or incomplete authority (%s)", async kind => {
    const { vault, store } = await storeFixture();
    const controller = new AbortController(); let reads = 0;
    vault.hook = (call, phase) => {
      if (call.path !== documentPath || call.method !== "read" || phase !== "after" || ++reads !== 1) return;
      if (kind === "document") vault.files.set(documentPath, encode({ ...book(), revision: 1 }));
      if (kind === "listing") vault.files.set("ob-ebook/workspace/books/book-2.json", encode(book("book-2")));
      if (kind === "workspace") {
        const markerPath = "ob-ebook/workspace/workspace.json";
        const marker = JSON.parse(new TextDecoder().decode(vault.files.get(markerPath)!));
        vault.files.set(markerPath, encode({ ...marker, workspaceId: "replacement-workspace" }));
      }
      if (kind === "abort") controller.abort();
      if (kind === "read-failure") return createDomainError("failed");
    };
    expect((await store.resolveBookIdBySourcePath(sourcePath, { ...context(), signal: controller.signal })).ok).toBe(false);
  });
});

const mainFile = ts.createSourceFile("main.js", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const found = mainFile.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!found) throw new Error(`Missing function ${name}`);
  return found.getText(mainFile);
}
function method(name: string) {
  for (const statement of mainFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const value = statement.declarationList.declarations.find(node => node.name.getText(mainFile) === "V3ReaderView")?.initializer;
    if (!value || !ts.isClassExpression(value)) continue;
    const found = value.members.find(node => ts.isMethodDeclaration(node) && node.name.getText(mainFile) === name);
    if (found) return found.getText(mainFile);
  }
  throw new Error(`Missing reader method ${name}`);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
class TFile { extension = "epub"; constructor(public path: string) {} }
function routeFixture(root = "ob-ebook") {
  const sourcePath = `${root}/library/book.epub`;
  const file = new TFile(sourcePath), files = new Map([[sourcePath, file]]), notices: string[] = [];
  const query = deferred<any>();
  const service = { resolveBookIdBySourcePath: vi.fn(() => query.promise) };
  const runtime = { readerDataService: service, vaultAdapter: { workspaceRoot: root } };
  const plugin: any = { settings: { v3DataEnabled: true }, _v3RuntimeState: { enabled: true, application: runtime },
    _v3WorkspaceId: "workspace-1", _v3ExpectedWorkspaceId: "workspace-1", _readerUiRoute: 0,
    app: { workspace: { layoutReady: true }, vault: { getAbstractFileByPath: (path: string) => files.get(path) } } };
  const leaf: any = { containerEl: document.createElement("div") };
  const reader: any = { plugin, app: plugin.app, leaf, _v3SwitchRequest: 0,
    areaEl: document.createElement("div"), _v3Session: { currentBookId: "previous-book" }, _v3BookId: "previous-book" };
  reader.areaEl.textContent = "Previous content must survive lookup";
  leaf.view = reader;
  const loading = vi.fn();
  const names = ["beginV3OrdinaryLeafRoute", "settleV3OrdinaryLeafRoute", "publishV3ReaderRoute", "retireV3ReaderRoute",
    "v3SourceFileRequestIsCurrent", "openV3SourceFile"];
  const bindings: Record<string, any> = { Platform: { isAndroidApp: false }, TFile, isStableId, createWorkspacePaths, g2Context: context, beginV3ReaderLoading: loading,
    disposeV3ReaderLoading: vi.fn(),
    uiText: (text: string) => text, Notice: class { constructor(text: string) { notices.push(text); } } };
  const api = Function(...Object.keys(bindings), `${names.map(declaration).join("\n")} return {openV3SourceFile, v3SourceFileRequestIsCurrent};`)(...Object.values(bindings));
  reader._testBookHost = vi.fn(async (target: any, bookId: string) => {
    ++target._v3SwitchRequest;
    target._v3BookId = bookId;
    target._v3Session = { currentBookId: bookId };
    target._v3Token = 1;
    target._v3LayoutReady = Promise.resolve({ bookId, session: target._v3Session, hostToken: 1 });
  });
  const setState = Function("openV3SourceFile", "v3SourceFileRequestIsCurrent", "startV3ReaderHost", "isStableId",
    `${declaration("v3OrdinaryOpeningIsCancelled")} return ({${method("setState")}}).setState;`)(
    api.openV3SourceFile, api.v3SourceFileRequestIsCurrent, reader._testBookHost, isStableId);
  reader.setState = setState;
  return { reader, leaf, plugin, file, files, query, service, notices, loading, open: () => reader.setState({ file: sourcePath }) };
}

describe("V3 source file route ownership", () => {
  it.each(["阅读资料/ob-ebook", "Books/My Reading"])("preserves the owned-ready route for %s without changing leaves", async root => {
    const f = routeFixture(root), ready = f.open();
    f.query.resolve(okResult("source-route-test", "book-1"));
    await ready;
    expect(await f.leaf._v3RouteReady).toBe(f.reader);
    expect(f.service.resolveBookIdBySourcePath).toHaveBeenCalledWith(`${root}/library/book.epub`, expect.anything());
    expect(f.reader._v3FileRequest.workspaceRoot).toBe(root);
    expect(f.leaf.view).toBe(f.reader);
    expect(f.notices).toEqual([]);
  });
  it("claims ownership before lookup and enters shared book state without changing the leaf", async () => {
    const f = routeFixture(), ready = f.open();
    expect(f.leaf._v3RouteOwner).toBeTruthy(); expect(f.plugin._v3OrdinaryOpening).toBeTruthy();
    expect(f.reader._testBookHost).not.toHaveBeenCalled(); expect(f.loading).not.toHaveBeenCalled();
    expect(f.reader.areaEl.textContent).toContain("Previous content"); expect(f.reader._v3BookId).toBe("previous-book");
    f.query.resolve(okResult("source-route-test", "book-1")); await ready;
    expect(f.reader._testBookHost).toHaveBeenCalledExactlyOnceWith(f.reader, "book-1", undefined, false);
    expect(await f.leaf._v3RouteReady).toBe(f.reader); expect(f.leaf.view).toBe(f.reader);
  });

  it.each(["file-object", "renamed", "view", "close", "close-request", "unload", "workspace", "expected-workspace", "runtime", "service", "library-route", "book-state"])("does not resurrect a superseded click (%s)", async change => {
    const f = routeFixture(), ready = f.open();
    if (change === "file-object") f.files.set(sourcePath, new TFile(sourcePath));
    if (change === "renamed") f.file.path = "ob-ebook/library/renamed.epub";
    if (change === "view") f.leaf.view = {};
    if (change === "close") f.reader._v3HostClosePromise = Promise.resolve();
    if (change === "close-request") f.reader._readerUiCloseRequest = {};
    if (change === "unload") f.plugin._dataDisposed = true;
    if (change === "workspace") f.plugin._v3WorkspaceId = "workspace-2";
    if (change === "expected-workspace") f.plugin._v3ExpectedWorkspaceId = "workspace-2";
    if (change === "runtime") f.plugin._v3RuntimeState = { ...f.plugin._v3RuntimeState };
    if (change === "service") f.plugin._v3RuntimeState.application.readerDataService = {};
    if (change === "library-route") f.plugin._readerUiRoute++;
    if (change === "book-state") await f.reader.setState({ bookId: "other-book" });
    f.query.resolve(okResult("source-route-test", "book-1")); await ready;
    const fileCalls = f.reader._testBookHost.mock.calls.filter((args: any[]) => args[1] === "book-1");
    expect(fileCalls).toHaveLength(0); expect(f.notices).toEqual([]);
    expect(f.reader.areaEl.textContent).toContain("Previous content");
  });

  it("rapid file clicks allow only the latest result", async () => {
    const f = routeFixture(), first = f.open(), secondQuery = deferred<any>();
    f.service.resolveBookIdBySourcePath.mockImplementation(() => secondQuery.promise);
    const second = f.open();
    secondQuery.resolve(okResult("source-route-test", "book-2")); await second;
    f.query.resolve(okResult("source-route-test", "book-1")); await first;
    expect(f.reader._v3BookId).toBe("book-2"); expect(f.reader._testBookHost).toHaveBeenCalledTimes(1);
  });

  it.each([null, { ok: false, operationId: "source-route-test", error: createDomainError("conflict") }])("never guesses on unmanaged or rejected lookup (%s)", async result => {
    const f = routeFixture(), ready = f.open();
    f.query.resolve(result ?? okResult("source-route-test", null)); await ready;
    expect(f.reader._testBookHost).not.toHaveBeenCalled(); expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toContain("Import it explicitly from Library");
    expect(f.reader._v3BookId).toBe("previous-book");
  });

  it("rejects an external EPUB without querying or autoimporting", async () => {
    const f = routeFixture(); f.files.set("External.epub", new TFile("External.epub"));
    await f.reader.setState({ file: "External.epub" });
    expect(f.service.resolveBookIdBySourcePath).not.toHaveBeenCalled();
    expect(f.reader._testBookHost).not.toHaveBeenCalled(); expect(f.notices).toHaveLength(1);
  });

  it("releases the SDK setState hook before layout-ready and keeps the owned continuation", async () => {
    const f = routeFixture(), startup = deferred<void>();
    f.plugin._v3Startup = startup.promise; f.plugin.app.workspace.layoutReady = false;
    await f.open(); expect(f.service.resolveBookIdBySourcePath).not.toHaveBeenCalled();
    f.plugin.app.workspace.layoutReady = true; startup.resolve(); await Promise.resolve();
    f.query.resolve(okResult("source-route-test", "book-1"));
    expect(await f.leaf._v3RouteReady).toBe(f.reader);
  });
});
