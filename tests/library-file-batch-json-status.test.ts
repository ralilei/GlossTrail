import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource, extractRuntimeFunction, findRuntimeClassMethod, parseRuntimeSourceFile } from "./helpers/runtime-sources";
import { createDomainError, errorResult, isStableId, okResult, type OperationContext } from "../src/data/contracts";
import { formatG2LibraryImportFailure, importG2LibraryFile } from "../src/data/g2-library-import";
import { libraryImportDirectoryIssue } from "../src/data/library-import-directory";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { checkedResult, requireCurrent } from "../src/not-imported-host";
import { isSupportedBookFilePath } from "../src/not-imported-scan";
import type { ReaderDataService } from "../src/data/reader-data-contracts";
import { createG4RuntimeFixture, g4FixtureContext, g4FixturePorts } from "./helpers/g4-runtime-fixtures";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const source = parseRuntimeSourceFile(combinedRuntimeSource);
const createG2LibraryImportChanges = new Function("LIBRARY_VIEW_TYPE",
  `${extractRuntimeFunction(source, "captureG2LibraryRefresh")}\n${extractRuntimeFunction(source, "createG2LibraryImportChanges")}\nreturn createG2LibraryImportChanges;`)("ob-ebook-library");
function hostMethod(name: string, globals: Record<string, unknown>) {
  const method = findRuntimeClassMethod(source, "LibraryView", name);
  if (!method) throw Error(`Missing Library method ${name}`);
  return new Function(...Object.keys(globals), `return ${method.getText(source).replace(name, "function")}`)(...Object.values(globals));
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
type FixtureNode = HTMLElement & { empty(): void; setText(text: string): void; addClass(name: string): void; removeClass(name: string): void;
  createDiv(): FixtureNode; createEl(tag: string, options: { text: string }): FixtureNode };
function node(tag = "div"): FixtureNode {
  const el = document.createElement(tag);
  return Object.assign(el, {
    empty: () => el.replaceChildren(), setText: (text: string) => { el.textContent = text; },
    addClass: (name: string) => el.classList.add(name), removeClass: (name: string) => el.classList.remove(name),
    createDiv: () => el.appendChild(node()),
    createEl: (tag: string, options: { text: string }) => { const child = el.appendChild(node(tag)); child.setText(options.text); return child; },
  });
}
function attachLibrary(service: ReaderDataService, workspaceId: string) {
  let sequence = 0;
  const controller = new AbortController(), imports = node(), status = node();
  imports.className = "obe-home-library-imports obe-hidden"; status.className = "obe-home-library-import-status obe-hidden";
  const leaves: Array<{ view: any }> = [], app = { vault: {}, workspace: { getLeavesOfType: () => leaves } };
  const plugin = { app, settings: { v3DataEnabled: true }, _v3WorkspaceId: workspaceId,
    _v3RuntimeState: { enabled: true, application: { readerDataService: service } } };
  const refresh = vi.fn(async (_change: { changedBookIds: ReadonlySet<string> }) => true);
  const library: any = { plugin, app, _g2Controller: controller, _g2Closed: false, _g2HomeHost: { refresh }, _g2Service: service,
    _g2HomeWorkspace: workspaceId, _g2HomeSnapshot: { workspaceKey: workspaceId }, _g2ListGeneration: 0, _g2LibraryUi: { imports, status } };
  const globals = { checkedResult, requireCurrent, importG2LibraryFile, isSupportedBookFilePath, formatG2LibraryImportFailure, isStableId, createG2LibraryImportChanges, libraryImportDirectoryIssue,
    readCandidateFile: async () => new Uint8Array([1]),
    g2Context: (name: string, signal: AbortSignal) => ({ operationId: `${name}-${++sequence}`, generation: 0, signal }),
    uiText: (text: string, arg?: string) => arg === undefined ? text : text.replace("{0}", arg), console: { error: vi.fn() } };
  for (const name of ["_g2CandidateScope", "_setG2LibraryStatus", "_refreshV3LibraryImports", "_importG2LibraryFiles",
    "_beginG2CandidateImportBatch", "_importG2Candidate", "_finishCandidateImport"]) library[name] = hostMethod(name, globals);
  library._requireG2CandidateImportDirectory = async () => undefined;
  leaves.push({ view: library });
  return { library, controller, imports, status, refresh, leaves };
}

const conflictMessage = "Book activity changed during JSON interruption inspection";
const mutation = (method: string) => ["create", "rename", "delete", "write", "mkdir"].includes(method);

describe("retained JSON status during a Library file-picker batch", () => {
  it("discards a real activity-fence conflict while importing 29 EPUBs and rechecks retained bytes after settling", async () => {
    const origin = await createG4RuntimeFixture("normal", 2, 29), vault = new G3MemoryVault();
    const workspaceId = "batch-status-workspace", marker = JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
      schemaVersion: 1, workspaceId, createdAt: "2026-10-27T12:00:00.000Z" });
    for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(directory => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
    vault.files.set(V3_MARKER, new TextEncoder().encode(marker));
    const ports = g4FixturePorts(vault);
    expect((await ports.service.initialize(g4FixtureContext())).ok).toBe(true);
    const root = `${V3_ARTIFACTS}/ob-ebook-staging-11111111-2222-4333-8444-555555555555`;
    for (const path of [root, `${root}/workspace`, `${root}/workspace/states`]) vault.dirs.add(path);
    const retainedPath = `${root}/workspace/states/retained-book.json.old`;
    const retainedBytes = new TextEncoder().encode('{"retained":"do not adopt or delete"}');
    vault.files.set(retainedPath, retainedBytes.slice());
    const f = attachLibrary(ports.service, workspaceId), scanEntered = deferred(), releaseScan = deferred(), releaseImport = deferred();
    const releasePeer = deferred(), peerController = new AbortController();
    const peerRefresh = vi.fn(async (_change: { changedBookIds: ReadonlySet<string>; isCurrent: () => boolean }) => releasePeer.promise);
    const unrelatedRefresh = vi.fn();
    const peer = { ...f.library, _g2Controller: peerController, _g2HomeHost: { refresh: peerRefresh } };
    const unrelated = { ...f.library, app: { vault: {} }, _g2HomeHost: { refresh: unrelatedRefresh } };
    f.leaves.push({ view: peer }, { view: unrelated });
    let scanContext = "", importHeld = false, tenthContext = "", concurrentInspection: Promise<void> | undefined;
    const inspectReal = ports.service.queryJsonReplacements!.bind(ports.service);
    const inspect = vi.spyOn(ports.service, "queryJsonReplacements").mockImplementation(inspectReal);
    const importReal = ports.service.importBook.bind(ports.service);
    const imports = vi.spyOn(ports.service, "importBook").mockImplementation((request, ctx) => {
      if (request.fileName === "incoming-10.epub") tenthContext = ctx.operationId;
      return importReal(request, ctx);
    });
    try {
      await f.library._refreshV3LibraryImports(0);
      expect(f.imports.textContent).toContain(retainedPath);
      vault.hook = (call, phase) => {
        if (phase !== "before") return;
        if (!scanContext && call.context.operationId.startsWith("g2-json-replacements-") && call.method === "json-roots") {
          scanContext = call.context.operationId; scanEntered.resolve(); return releaseScan.promise;
        }
        if (!importHeld && tenthContext && call.context.operationId === tenthContext) { importHeld = true; return releaseImport.promise; }
      };
      const bytes = [...origin.vault.files].filter(([path]) => path.startsWith(`${V3_ROOT}/library/`));
      expect(bytes).toHaveLength(29);
      const files = bytes.map(([, raw], index) => ({ name: `incoming-${index + 1}.epub`, async arrayBuffer() {
        if (index === 9) {
          // A locale/manual read can still overlap the batch without a shelf redraw per success.
          concurrentInspection = f.library._refreshV3LibraryImports(0);
          await scanEntered.promise;
        }
        return Uint8Array.from(raw).buffer;
      } }));
      const running = f.library._importG2LibraryFiles(files);
      await vi.waitFor(() => expect(importHeld).toBe(true), { timeout: 5000 });
      releaseScan.resolve();
      await concurrentInspection;
      const observed = inspect.mock.calls.findIndex(([ctx]) => ctx.operationId === scanContext);
      expect(observed).toBeGreaterThanOrEqual(0);
      expect(await inspect.mock.results[observed]!.value).toMatchObject({ ok: false, error: { code: "conflict", message: conflictMessage } });
      expect(f.imports.textContent).not.toContain(conflictMessage);
      expect(f.imports.textContent).toContain(retainedPath); // Last conclusive evidence is not cleared by the transient miss.
      expect(f.refresh).not.toHaveBeenCalled(); expect(peerRefresh).not.toHaveBeenCalled();
      releaseImport.resolve();
      await expect(running).resolves.toBe(29); // The held peer projection does not block the file-picker outcome.
      expect(f.refresh).toHaveBeenCalledOnce(); expect(peerRefresh).toHaveBeenCalledOnce();
      expect(peerRefresh.mock.calls[0]![0].changedBookIds.size).toBe(29);
      expect(unrelatedRefresh).not.toHaveBeenCalled();
      peerController.abort(); expect(peerRefresh.mock.calls[0]![0].isCurrent()).toBe(false);
      await vi.waitFor(() => {
        expect(f.library._g2FileImportBatch).toBeNull();
        expect(f.imports.textContent).toContain(retainedPath);
        expect(f.imports.textContent).not.toContain("Could not inspect retained JSON replacements");
      });
      const latest = inspect.mock.results.at(-1)!.value;
      expect(await latest).toMatchObject({ ok: true, value: { replacements: [{ backupPath: retainedPath }] } });
      expect(imports).toHaveBeenCalledTimes(29);
      const stored = await ports.service.listBooks(g4FixtureContext());
      expect(stored.ok && stored.value).toHaveLength(29);
      expect(vault.files.get(retainedPath)).toEqual(retainedBytes);
      expect(vault.calls.some(call => mutation(call.method) && (call.path === retainedPath || call.next === retainedPath))).toBe(false);
      expect(vault.files.has(`${V3_ROOT}/workspace/states/retained-book.json`)).toBe(false);
    } finally { releaseScan.resolve(); releaseImport.resolve(); releasePeer.resolve(); peerController.abort(); f.controller.abort(); ports.service.dispose?.(); origin.service.dispose?.(); }
  }, 20000);

  it("does not invalidate a shelf when every selected file produces no write", async () => {
    const importBook = vi.fn(async () => ({ ok: false, error: createDomainError("failed") }));
    const f = attachLibrary({ importBook } as unknown as ReaderDataService, "workspace-test");
    try {
      await expect(f.library._importG2LibraryFiles([{ name: "invalid.epub", arrayBuffer: async () => new ArrayBuffer(1) }])).resolves.toBe(0);
      expect(importBook).toHaveBeenCalledOnce(); expect(f.refresh).not.toHaveBeenCalled();
    } finally { f.controller.abort(); }
  });

  it("coalesces a partially successful Vault batch including put-back, and flushes verified receipts after drawer retirement", async () => {
    const entered = deferred(), release = deferred(), drawer = new AbortController();
    const archived = { bookId: "archived-book", source: { path: "library/archived.epub" }, libraryMetadata: { removedFromLibraryAt: "previous" } };
    const membership = vi.fn(async (_request, context: OperationContext) => okResult(context.operationId,
      { kind: "library-removal-updated", book: { ...archived, libraryMetadata: {} } }));
    const importBook = vi.fn(async ({ fileName }, context: OperationContext) => {
      if (fileName === "failed.epub") return errorResult(context.operationId, createDomainError("failed"));
      entered.resolve(); await release.promise;
      return okResult(context.operationId, { kind: "imported", bookId: "new-book" });
    });
    const service = { workspaceRoot: V3_ROOT, importBook, setLibraryRemoval: membership,
      resolveBookIdBySourcePath: async (_path: string, context: OperationContext) => okResult(context.operationId, archived.bookId) } as unknown as ReaderDataService;
    const f = attachLibrary(service, "workspace-test");
    f.library._candidateTarget = async () => ({ book: archived });
    const peerController = new AbortController(), peerRefresh = vi.fn(async (_change: { changedBookIds: ReadonlySet<string> }) => true);
    f.leaves.push({ view: { ...f.library, _g2Controller: peerController, _g2HomeHost: { refresh: peerRefresh } } });
    const row = (path: string, bookId?: string) => ({ kind: "file", paths: [path], ...(bookId ? { bookId } : {}) });
    try {
      const finish = f.library._beginG2CandidateImportBatch("workspace-test", drawer.signal);
      const importRow = (path: string, bookId?: string) => f.library._importG2Candidate("workspace-test", row(path, bookId), drawer.signal, path);
      await expect(importRow(`${V3_ROOT}/library/archived.epub`, archived.bookId)).resolves.toBe(true);
      await expect(importRow("Loose/failed.epub")).rejects.toThrow("failed");
      const pending = importRow("Loose/new.epub"); await entered.promise;
      expect(membership).toHaveBeenCalledOnce(); expect(peerRefresh).not.toHaveBeenCalled();
      drawer.abort(); release.resolve();
      await expect(pending).resolves.toBe(false); // The retired drawer cannot display the returned receipt.
      await finish(); await finish();
      expect(f.refresh).toHaveBeenCalledOnce(); expect(peerRefresh).toHaveBeenCalledOnce();
      expect(peerRefresh.mock.calls[0]![0].changedBookIds).toEqual(new Set([archived.bookId, "new-book"]));
    } finally { release.resolve(); drawer.abort(); peerController.abort(); f.controller.abort(); }
  });

  it.each(["ambiguous", "IO", "persistent"])("keeps %s diagnostics and a genuine failed file visible after later successes", async failure => {
    const release = deferred();
    const nonActivity = failure === "ambiguous" ? "ambiguous JSON staging identity across artifact layouts" : "disk read refused";
    const queryJsonReplacements = vi.fn(async () => {
      const deferredConflict = failure === "persistent";
      if (failure === "IO") throw new Error(nonActivity);
      return { ok: false, error: createDomainError("conflict", { message: deferredConflict ? conflictMessage : nonActivity }) };
    });
    const service = { queryJsonReplacements, importBook: vi.fn(async (request: { fileName: string }) => request.fileName === "bad.epub"
      ? { ok: false, error: createDomainError("failed", { message: "EPUB parsing or cleanup failed" }) }
      : { ok: true, value: { kind: "imported", bookId: "imported-book" } }) } as unknown as ReaderDataService;
    const f = attachLibrary(service, "test-workspace");
    try {
      const running = f.library._importG2LibraryFiles([{ name: "bad.epub", arrayBuffer: async () => new ArrayBuffer(1) },
        { name: "valid.epub", arrayBuffer: async () => { await release.promise; return new ArrayBuffer(1); } }]);
      await vi.waitFor(() => expect(queryJsonReplacements).toHaveBeenCalledOnce());
      if (failure === "persistent") expect(f.imports.textContent).not.toContain(conflictMessage);
      else await vi.waitFor(() => expect(f.imports.textContent).toContain(nonActivity));
      expect(f.status.textContent).toContain("Could not import EPUB");
      release.resolve(); await expect(running).resolves.toBe(1);
      await vi.waitFor(() => expect(f.imports.textContent).toContain(failure === "persistent" ? conflictMessage : nonActivity));
      expect(f.status.textContent).toContain("Could not import EPUB");
      expect(service.importBook).toHaveBeenCalledTimes(2);
    } finally { release.resolve(); f.controller.abort(); }
  });
});
