import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { readerDataCommandForIntent, type AssetImportContinuationPreview, type AssetImportCommitRequest, type AssetImportOutcome, type AssetImportPlan, type WorkspaceStore } from "../src/data/reader-data-contracts";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";

const root = "ob-ebook-backup-123e4567-e89b-12d3-a456-426614174090";
const token = "a".repeat(64);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const ticks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

async function fixture(g2 = false) {
  const f = await createG4RuntimeFixture("normal", 2);
  const store: WorkspaceStore = f.store;
  const result = (request: AssetImportCommitRequest): AssetImportOutcome => ({
    kind: "asset-import", bookId: request.bookId, status: "existing", sourceMissing: false, association: "unproven", reasons: [],
  });
  const commit = vi.fn(async (request: AssetImportCommitRequest, context: OperationContext) => okResult(context.operationId, result(request)));
  const inspect = vi.fn(async (request: { root: string; bookId: string }, context: OperationContext) => okResult<AssetImportPlan>(context.operationId, {
    ...request, manifestSha256: "b".repeat(64), token, status: "existing", sourceMissing: false, association: "unproven", reasons: [],
  }));
  store.importBookAssets = commit; store.inspectBookAssets = inspect;
  const dependencies = { workspaceStore: store, publicationService: f.publication, bookNotes: f.notes, vaultAdapter: f.vault };
  const service = g2 ? createReaderDataService(dependencies) : createV3ReaderDataService(dependencies);
  const request = (): AssetImportCommitRequest => ({ root, bookId: f.bookId, token });
  const raw = () => service.importBook({ bytes: f.vault.files.get(`ob-ebook/${f.book.source.path}`)!.slice(), fileName: "existing.epub" }, g4FixtureContext());
  return { ...f, store, service, commit, inspect, result, request, raw };
}

async function holdImport(f: Awaited<ReturnType<typeof fixture>>) {
  const entered = deferred(), release = deferred();
  f.commit.mockImplementationOnce(async (request, context) => {
    entered.resolve(); await release.promise; return okResult(context.operationId, f.result(request));
  });
  const operation = f.service.importBookAssets!(f.request(), g4FixtureContext());
  await entered.promise;
  return { operation, release };
}

describe("P1 single-book service admission", () => {
  const operationRoot = "ob-ebook-asset-import-123e4567-e89b-12d3-a456-426614174099";
  const previewId = "123e4567-e89b-12d3-a456-426614174099";
  async function issueOriginalPreview(f: Awaited<ReturnType<typeof fixture>>) {
    vi.spyOn(f.store, "previewBookAssetImport").mockImplementation(async (request, context) => okResult<AssetImportContinuationPreview>(context.operationId, {
      operationRoot: request.operationRoot, bookId: request.bookId, previewId, readingStatePolicy: "from-backup", status: "continue",
      sourceMissing: false, publishedRoles: [], remainingRoles: ["state", "book"],
    }));
    expect((await f.service.previewBookAssetImport!({ operationRoot, bookId: f.bookId }, g4FixtureContext())).ok).toBe(true);
  }
  it.each([true, false].flatMap(g2 => (["continueBookAssetImport", "settleBookAssetImport"] as const).map(method => ({ g2, method }))))("captures $method through the shared import queue (G2=$g2)", async ({ g2, method }) => {
    const f = await fixture(g2); await issueOriginalPreview(f); const held = await holdImport(f);
    const original = vi.spyOn(f.store, method).mockImplementation(async (request, context) => okResult(context.operationId, f.result({ root, bookId: request.bookId, token })));
    const request = { operationRoot, bookId: f.bookId, previewId };
    const pending = f.service[method]!(request, g4FixtureContext());
    request.previewId = "00000000-0000-0000-0000-000000000000"; request.bookId = f.otherBookId;
    await ticks(); expect(original).not.toHaveBeenCalled();
    held.release.resolve(); expect((await held.operation).ok).toBe(true); expect((await pending).ok).toBe(true);
    expect(original).toHaveBeenCalledExactlyOnceWith({ operationRoot, bookId: f.bookId, previewId }, expect.objectContaining({ bookId: f.bookId }));
  });

  it.each([true, false])("forwards read-only original preview with captured fresh source scope (G2=%s)", async g2 => {
    const f = await fixture(g2), entered = deferred(), release = deferred();
    const preview = vi.spyOn(f.store, "previewBookAssetImport").mockImplementation(async (request, context) => {
      entered.resolve(); await release.promise;
      return okResult<AssetImportContinuationPreview>(context.operationId, { operationRoot: request.operationRoot, bookId: request.bookId, previewId,
        readingStatePolicy: "from-backup", status: "continue", sourceMissing: false, publishedRoles: [], remainingRoles: ["state", "book"] });
    });
    const request = { operationRoot, bookId: f.bookId, sourceRoot: root };
    const pending = f.service.previewBookAssetImport!(request, g4FixtureContext()); await entered.promise;
    request.sourceRoot = "ob-ebook-backup-123e4567-e89b-12d3-a456-426614174091"; request.bookId = f.otherBookId;
    release.resolve(); expect((await pending).ok).toBe(true);
    expect(preview).toHaveBeenCalledExactlyOnceWith({ operationRoot, bookId: f.bookId, sourceRoot: root }, expect.objectContaining({ bookId: f.bookId }));
    expect(f.commit).not.toHaveBeenCalled();
  });

  it.each(["continueBookAssetImport", "settleBookAssetImport"] as const)("counts queued %s as accepted work for backup/recovery barriers", async method => {
    const f = await fixture(); await issueOriginalPreview(f); const held = await holdImport(f), order: string[] = [];
    vi.spyOn(f.store, method).mockImplementation(async (request, context) => { order.push("original"); return okResult(context.operationId, f.result({ root, bookId: request.bookId, token })); });
    const pending = f.service[method]!({ operationRoot, bookId: f.bookId, previewId }, g4FixtureContext());
    expect(await f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, g4FixtureContext())).toMatchObject({ ok: false, error: { code: "conflict" } });
    const inspect = f.store.inspectBackup!.bind(f.store);
    vi.spyOn(f.store, "inspectBackup").mockImplementation(async (...args) => { order.push("backup"); return inspect(...args); });
    const backup = f.service.createBackup!({ profile: "workspace" }, g4FixtureContext());
    held.release.resolve(); expect((await held.operation).ok).toBe(true); expect((await pending).ok).toBe(true); expect((await backup).ok).toBe(true);
    // Backup captures and rechecks its inventory; both passes must remain after original work.
    expect(order).toEqual(["original", "backup", "backup"]);
  });

  it.each([true, false])("captures source-independent discovery scope through G2/G3 (G2=%s)", async g2 => {
    const f = await fixture(g2), entered = deferred(), release = deferred();
    const discover = vi.spyOn(f.store, "listOriginalBookAssetImports").mockImplementation(async (_request, context) => {
      entered.resolve(); await release.promise;
      return okResult(context.operationId, [{ operationRoot, bookId: f.bookId, readingStatePolicy: "from-backup" as const, responsibility: "pending" as const }]);
    });
    const request = { bookId: f.bookId }, pending = f.service.listOriginalBookAssetImports!(request, g4FixtureContext()); await entered.promise;
    request.bookId = f.otherBookId; release.resolve();
    expect(await pending).toMatchObject({ ok: true, value: [{ operationRoot, bookId: f.bookId }] });
    expect(discover).toHaveBeenCalledExactlyOnceWith({ bookId: f.bookId }, expect.objectContaining({ bookId: f.bookId }));
    expect(f.commit).not.toHaveBeenCalled();
  });

  it.each([true, false])("does not revive a preview finishing after service disposal (G2=%s)", async g2 => {
    const f = await fixture(g2), entered = deferred(), release = deferred();
    vi.spyOn(f.store, "previewBookAssetImport").mockImplementation(async (request, context) => {
      entered.resolve(); await release.promise;
      return okResult<AssetImportContinuationPreview>(context.operationId, { operationRoot, bookId: request.bookId, previewId,
        readingStatePolicy: "from-backup", status: "settle", publishedRoles: ["state", "book"], remainingRoles: [], sourceMissing: false });
    });
    const settled = vi.spyOn(f.store, "settleBookAssetImport");
    const pending = f.service.previewBookAssetImport!({ operationRoot, bookId: f.bookId }, g4FixtureContext()); await entered.promise;
    f.service.dispose?.(); release.resolve();
    expect(await pending).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await f.service.settleBookAssetImport!({ operationRoot, bookId: f.bookId, previewId }, g4FixtureContext())).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(settled).not.toHaveBeenCalled();
  });

  it.each([true, false])("revokes a queued original confirmation on dispose before any Store commit (G2=%s)", async g2 => {
    const f = await fixture(g2); await issueOriginalPreview(f); const held = await holdImport(f);
    const commit = vi.spyOn(f.store, "continueBookAssetImport");
    const pending = f.service.continueBookAssetImport!({ operationRoot, bookId: f.bookId, previewId }, g4FixtureContext());
    f.service.dispose?.(); held.release.resolve();
    expect((await held.operation).ok).toBe(true);
    expect(await pending).toMatchObject({ ok: false, error: { code: "cancelled" } }); expect(commit).not.toHaveBeenCalled();
  });

  it.each([true, false])("captures and forwards whole-book recovery policy through queued G2/G3 calls (G2=%s)", async g2 => {
    const f = await fixture(g2), held = await holdImport(f);
    const request = { ...f.request(), readingStatePolicy: "from-backup" as "reset" | "from-backup" };
    const queued = f.service.importBookAssets!(request, g4FixtureContext());
    request.readingStatePolicy = "reset";
    held.release.resolve();
    expect((await held.operation).ok).toBe(true); expect((await queued).ok).toBe(true);
    expect(f.commit).toHaveBeenNthCalledWith(2, { root, bookId: f.bookId, token, readingStatePolicy: "from-backup" },
      expect.objectContaining({ bookId: f.bookId }), ...(g2 ? [] : [expect.any(Function)]));
    expect((await f.service.inspectBookAssets!({ root, bookId: f.bookId, readingStatePolicy: "from-backup" }, g4FixtureContext())).ok).toBe(true);
    expect(f.inspect).toHaveBeenCalledWith({ root, bookId: f.bookId, readingStatePolicy: "from-backup" }, expect.objectContaining({ bookId: f.bookId }));
  });

  it.each([true, false])("shares the raw EPUB queue while an asset import runs (G2=%s)", async g2 => {
    const f = await fixture(g2), held = await holdImport(f);
    const byteInspection = vi.spyOn(f.publication, "inspectBytes");
    const raw = f.raw();
    await ticks(); expect(byteInspection).not.toHaveBeenCalled();
    held.release.resolve();
    expect((await held.operation).ok).toBe(true);
    expect(await raw).toMatchObject({ ok: true, value: { kind: "duplicate-source" } });
    expect(byteInspection).toHaveBeenCalledOnce();
  });

  it.each([true, false])("waits a raw EPUB import before asset publication (G2=%s)", async g2 => {
    const f = await fixture(g2), entered = deferred(), release = deferred();
    const inspectBytes = f.publication.inspectBytes!.bind(f.publication);
    vi.spyOn(f.publication, "inspectBytes").mockImplementationOnce(async (...args) => {
      entered.resolve(); await release.promise; return inspectBytes(...args);
    });
    const raw = f.raw(); await entered.promise;
    const assets = f.service.importBookAssets!(f.request(), g4FixtureContext());
    await ticks(); expect(f.commit).not.toHaveBeenCalled();
    release.resolve();
    expect((await raw).ok).toBe(true); expect((await assets).ok).toBe(true);
  });

  it("holds the book mutation tail until asset settlement, without blocking another book read", async () => {
    const f = await fixture(), held = await holdImport(f);
    const write = vi.spyOn(f.store, "writeBook");
    const change = f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
      annotationId: f.annotationId, expectedRevision: f.book.revision, color: "green" }), g4FixtureContext(f.bookId));
    await ticks(); expect(write).not.toHaveBeenCalled();
    expect((await f.service.loadReadingState(f.otherBookId, g4FixtureContext(f.otherBookId))).ok).toBe(true);
    held.release.resolve();
    expect((await held.operation).ok).toBe(true); expect((await change).ok).toBe(true);
    expect(write).toHaveBeenCalled();
  });

  it("captures a queued request and context before callers can change them", async () => {
    const f = await fixture(), held = await holdImport(f);
    const request = f.request(), context = g4FixtureContext(), operationId = context.operationId;
    const second = f.service.importBookAssets!(request, context);
    request.root = "ob-ebook-backup-123e4567-e89b-12d3-a456-426614174091";
    request.bookId = f.otherBookId; request.token = "b".repeat(64);
    context.bookId = f.otherBookId; context.operationId = "changed"; context.signal = AbortSignal.abort();
    held.release.resolve();
    expect((await held.operation).ok).toBe(true); expect((await second).ok).toBe(true);
    expect(f.commit).toHaveBeenNthCalledWith(2, { root, bookId: f.bookId, token }, expect.objectContaining({ operationId, bookId: f.bookId }), expect.any(Function));
  });

  it("cancels queued work without poisoning the shared import tail", async () => {
    const f = await fixture(), held = await holdImport(f), controller = new AbortController();
    const second = f.service.importBookAssets!(f.request(), { ...g4FixtureContext(), signal: controller.signal });
    controller.abort(); held.release.resolve();
    expect((await held.operation).ok).toBe(true);
    expect(await second).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.commit).toHaveBeenCalledOnce();
    expect((await f.raw()).ok).toBe(true);
  });

  it("returns a failed Store result without freezing future imports", async () => {
    const f = await fixture();
    f.commit.mockImplementationOnce(async (_request, context) => errorResult(context.operationId, createDomainError("partial")));
    expect(await f.service.importBookAssets!(f.request(), g4FixtureContext())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect((await f.raw()).ok).toBe(true);
  });

  it("drains an accepted asset import before backup even before its queue callback starts", async () => {
    const f = await fixture(), order: string[] = [];
    f.commit.mockImplementationOnce(async (request, context) => { order.push("assets"); return okResult(context.operationId, f.result(request)); });
    const inspect = f.store.inspectBackup!.bind(f.store);
    vi.spyOn(f.store, "inspectBackup").mockImplementation(async (...args) => { order.push("backup"); return inspect(...args); });
    const imported = f.service.importBookAssets!(f.request(), g4FixtureContext());
    const backup = f.service.createBackup!({ profile: "workspace" }, g4FixtureContext());
    expect((await imported).ok).toBe(true); expect((await backup).ok).toBe(true);
    expect(order[0]).toBe("assets"); expect(order).toContain("backup");
  });

  it("waits running assets and queued raw import without entering a later backup barrier", async () => {
    const f = await fixture(), held = await holdImport(f);
    const raw = f.raw();
    const inspect = vi.spyOn(f.store, "inspectBackup");
    const backup = f.service.createBackup!({ profile: "workspace" }, g4FixtureContext());
    await ticks(); expect(inspect).not.toHaveBeenCalled();
    held.release.resolve();
    expect((await held.operation).ok).toBe(true); expect((await raw).ok).toBe(true);
    expect((await backup).ok).toBe(true);
  });

  it("keeps a post-barrier import outside the backup drain set and freezes its request", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    const original = f.store.inspectBackup!.bind(f.store);
    vi.spyOn(f.store, "inspectBackup").mockImplementationOnce(async (...args) => {
      entered.resolve(); await release.promise; return original(...args);
    });
    const backup = f.service.createBackup!({ profile: "workspace" }, g4FixtureContext()); await entered.promise;
    const request = f.request(), imported = f.service.importBookAssets!(request, g4FixtureContext());
    request.token = "b".repeat(64); request.bookId = f.otherBookId;
    await ticks(); expect(f.commit).not.toHaveBeenCalled();
    release.resolve();
    expect((await backup).ok).toBe(true); expect((await imported).ok).toBe(true);
    expect(f.commit).toHaveBeenCalledWith({ root, bookId: f.bookId, token }, expect.objectContaining({ bookId: f.bookId }), expect.any(Function));
  });

  it("protects workspace recovery while accepted P1 work waits", async () => {
    const f = await fixture(), held = await holdImport(f);
    expect(await f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, g4FixtureContext()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    held.release.resolve(); expect((await held.operation).ok).toBe(true);
  });

  it("rejects P1 immediately after recovery maintenance has started", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    vi.spyOn(f.store, "prepareWorkspaceRecovery").mockImplementationOnce(async (_request, context) => {
      entered.resolve(); await release.promise; return errorResult(context.operationId, createDomainError("unsupported"));
    });
    const recovery = f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, g4FixtureContext()); await entered.promise;
    expect(await f.service.importBookAssets!(f.request(), g4FixtureContext()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.commit).not.toHaveBeenCalled();
    release.resolve(); expect((await recovery).ok).toBe(false);
  });

  it("counts P1 waiting behind an existing book write as accepted work", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    const original = f.store.writeBook.bind(f.store);
    vi.spyOn(f.store, "writeBook").mockImplementationOnce(async (...args) => {
      entered.resolve(); await release.promise; return original(...args);
    });
    const writing = f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
      annotationId: f.annotationId, expectedRevision: f.book.revision, color: "green" }), g4FixtureContext(f.bookId));
    await entered.promise;
    const imported = f.service.importBookAssets!(f.request(), g4FixtureContext());
    expect(await f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, g4FixtureContext()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.commit).not.toHaveBeenCalled();
    release.resolve(); expect((await writing).ok).toBe(true); expect((await imported).ok).toBe(true);
  });

  it.each(["scope", "getter", "extra", "invalid-root"])("rejects invalid %s before I/O or a queue wait", async variant => {
    const f = await fixture(), getter = vi.fn(() => root);
    const request = variant === "scope" ? { ...f.request(), bookId: f.otherBookId }
      : variant === "getter" ? Object.defineProperty(f.request(), "root", { enumerable: true, get: getter })
        : variant === "extra" ? { ...f.request(), overwrite: true } : { ...f.request(), root: "../unrelated" };
    f.vault.calls.length = 0;
    expect(await f.service.importBookAssets!(request, g4FixtureContext(f.bookId)))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(getter).not.toHaveBeenCalled(); expect(f.commit).not.toHaveBeenCalled(); expect(f.vault.calls).toEqual([]);
  });

  it("exposes an explicitly read-only inspection and rejects new work after disposal", async () => {
    const f = await fixture();
    expect(await f.service.inspectBookAssets!({ root, bookId: f.bookId }, g4FixtureContext()))
      .toMatchObject({ ok: true, value: { status: "existing", association: "unproven" } });
    expect(f.commit).not.toHaveBeenCalled();
    f.service.dispose!();
    expect(await f.service.importBookAssets!(f.request(), g4FixtureContext())).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.commit).not.toHaveBeenCalled();
  });
});
