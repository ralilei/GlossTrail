import { describe, expect, it, vi } from "vitest";
import { okResult } from "../src/data/contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { readerDataCommandForIntent, type BackupInventory, type BackupInventoryRequest } from "../src/data/reader-data-contracts";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function report(request: BackupInventoryRequest): BackupInventory {
  return { workspaceId: "observed-workspace", ...request, files: [], issues: [], canPackage: true, observationDigest: "a".repeat(64),
    counts: { books: 0, notes: 0, states: 0, sources: 0, annotations: 0, bookmarks: 0, pendingAnnotations: 0, pendingDeletions: 0, finalizedDeletions: 0 } };
}
async function fixture() {
  const f = await createG4RuntimeFixture("normal", 2);
  const inspect = vi.spyOn(f.store, "inspectBackup").mockImplementation(async (request, context) => okResult(context.operationId, report(request)));
  return { ...f, inspect };
}
function changeColor(f: Awaited<ReturnType<typeof fixture>>) {
  return f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId, annotationId: f.annotationId,
    expectedRevision: f.book.revision, color: "green" }), g4FixtureContext(f.bookId));
}
async function holdBookWrite(f: Awaited<ReturnType<typeof fixture>>) {
  const entered = deferred(), release = deferred();
  let held = false;
  f.vault.hook = async (call, phase) => {
    if (!held && call.method === "rename" && call.path === `ob-ebook/workspace/books/${f.bookId}.json` && phase === "after") {
      held = true; entered.resolve(); await release.promise;
    }
  };
  const write = changeColor(f);
  await entered.promise;
  return { release, write };
}

describe("G5 backup inventory admission", () => {
  it("waits accepted book writes without misreporting their deliberate JSON vacancy", async () => {
    const f = await fixture(), held = await holdBookWrite(f);
    const inspection = f.service.inspectBackup!({ profile: "full" }, g4FixtureContext());
    await Promise.resolve(); await Promise.resolve();
    expect(f.inspect).not.toHaveBeenCalled();
    held.release.resolve(); expect((await held.write).ok).toBe(true);
    expect(await inspection).toMatchObject({ ok: true, value: { profile: "full" } });
    expect(f.inspect).toHaveBeenCalledOnce();
  });

  it("captures request and context before waiting rather than inspecting a caller's changed scope", async () => {
    const f = await fixture(), held = await holdBookWrite(f);
    const request: BackupInventoryRequest = { profile: "full", bookId: f.bookId };
    const context = g4FixtureContext(f.bookId), operationId = context.operationId;
    const inspection = f.service.inspectBackup!(request, context);
    request.profile = "knowledge"; request.bookId = f.otherBookId;
    context.operationId = "changed"; context.bookId = f.otherBookId; context.signal = AbortSignal.abort();
    held.release.resolve(); expect((await held.write).ok).toBe(true);
    expect(await inspection).toMatchObject({ ok: true, operationId, value: { profile: "full", bookId: f.bookId } });
    expect(f.inspect).toHaveBeenCalledWith({ profile: "full", bookId: f.bookId }, expect.objectContaining({ operationId, bookId: f.bookId }));
  });

  it.each(["abort", "dispose"])("does not start an inspection after %s while accepted work drains", async (action) => {
    const f = await fixture(), held = await holdBookWrite(f), controller = new AbortController();
    const inspection = f.service.inspectBackup!({ profile: "full" }, { ...g4FixtureContext(), signal: controller.signal });
    if (action === "abort") controller.abort(); else f.service.dispose!();
    held.release.resolve(); expect((await held.write).ok).toBe(true);
    expect(await inspection).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.inspect).not.toHaveBeenCalled();
  });

  it("does not block a newly admitted user write; it rejects the overlapped inspection", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    f.inspect.mockImplementation(async (request, context) => { entered.resolve(); await release.promise; return okResult(context.operationId, report(request)); });
    const inspection = f.service.inspectBackup!({ profile: "full" }, g4FixtureContext());
    await entered.promise;
    expect((await changeColor(f)).ok).toBe(true);
    release.resolve();
    expect(await inspection).toMatchObject({ ok: false, error: { code: "conflict" } });
    const book = await f.store.readBook(f.bookId, g4FixtureContext(f.bookId));
    expect(book).toMatchObject({ ok: true, value: { annotations: [expect.objectContaining({ color: "green" })] } });
  });

  it("waits both running and queued imports before inspecting, including explicit copies", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    const bytes = f.vault.files.get(`ob-ebook/${f.book.source.path}`)!.slice();
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const first = f.service.importBook({ bytes, fileName: "same.epub" }, g4FixtureContext());
    await entered.promise;
    const second = f.service.importBook({ bytes, fileName: "same.epub", duplicateDecision: "separate-copy" }, g4FixtureContext());
    const inspection = f.service.inspectBackup!({ profile: "workspace" }, g4FixtureContext());
    await Promise.resolve(); await Promise.resolve(); expect(f.inspect).not.toHaveBeenCalled();
    release.resolve();
    expect(await first).toMatchObject({ ok: true, value: { kind: "duplicate-source" } });
    expect(await second).toMatchObject({ ok: true, value: { kind: "imported" } });
    expect(await inspection).toMatchObject({ ok: true }); expect(f.inspect).toHaveBeenCalledOnce();
  });

  it("rejects its report when an import is admitted during inspection, even if that import already settled", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    f.inspect.mockImplementation(async (request, context) => { entered.resolve(); await release.promise; return okResult(context.operationId, report(request)); });
    const inspection = f.service.inspectBackup!({ profile: "full" }, g4FixtureContext());
    await entered.promise;
    const bytes = f.vault.files.get(`ob-ebook/${f.book.source.path}`)!.slice();
    expect(await f.service.importBook({ bytes, fileName: "duplicate.epub" }, g4FixtureContext())).toMatchObject({ ok: true });
    release.resolve(); expect(await inspection).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it("keeps recovery from activating during an accepted read-only inspection", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    f.inspect.mockImplementation(async (request, context) => { entered.resolve(); await release.promise; return okResult(context.operationId, report(request)); });
    const inspection = f.service.inspectBackup!({ profile: "full" }, g4FixtureContext()); await entered.promise;
    expect(await f.service.prepareWorkspaceRecovery!({ mode: "new-identity" }, g4FixtureContext())).toMatchObject({ ok: false, error: { code: "conflict" } });
    release.resolve(); expect((await inspection).ok).toBe(true);
  });

  it("does not require closing reader subscriptions or external-file observation", async () => {
    const f = await fixture();
    const service = createV3ReaderDataService({ workspaceStore: f.store, publicationService: f.publication, bookNotes: f.notes, vaultAdapter: f.vault });
    const subscribed = service.subscribeBook!(f.bookId, () => {}, g4FixtureContext(f.bookId));
    const watching = service.startExternalFileEvents!(g4FixtureContext());
    expect(subscribed.ok).toBe(true); expect(watching.ok).toBe(true);
    const before = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    f.vault.calls.length = 0;
    expect(await service.inspectBackup!({ profile: "full" }, g4FixtureContext())).toMatchObject({ ok: true });
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
    expect(f.vault.calls.some((call) => ["create", "write", "rename", "mkdir", "cleanup", "delete", "activate"].includes(call.method))).toBe(false);
    service.dispose!();
  });

  it.each(["scope", "accessor", "unknown-field"])("rejects invalid %s before any I/O or queue wait", async (kind) => {
    const f = await fixture(), getter = vi.fn(() => "full");
    const request = kind === "scope" ? { profile: "full", bookId: f.otherBookId }
      : kind === "accessor" ? Object.defineProperty({}, "profile", { enumerable: true, get: getter })
        : { profile: "full", destination: "../anything" };
    f.vault.calls.length = 0;
    expect(await f.service.inspectBackup!(request as BackupInventoryRequest, g4FixtureContext(f.bookId)))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(getter).not.toHaveBeenCalled(); expect(f.vault.calls).toEqual([]); expect(f.inspect).not.toHaveBeenCalled();
  });

  it("integrates the real G3 pending-deletion fixture without finalizing or changing any bytes", async () => {
    const f = await createG4RuntimeFixture("pending-delete-present", 2);
    const beforeFiles = [...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
    const beforeDirs = [...f.vault.dirs]; f.vault.calls.length = 0;
    const inspection = await f.service.inspectBackup!({ profile: "workspace", bookId: f.bookId }, g4FixtureContext(f.bookId));
    expect(inspection).toMatchObject({ ok: true, value: { bookId: f.bookId, profile: "workspace", counts: { pendingDeletions: 1 } } });
    if (!inspection.ok) throw new Error("expected a read-only inventory report");
    expect(inspection.value.files.some((file) => file.path === `workspace/books/${f.bookId}.json`)).toBe(true);
    expect(inspection.value.files.some((file) => file.kind === "source")).toBe(false);
    expect(inspection.value.files.some((file) => file.path.includes(f.otherBookId))).toBe(false);
    expect([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(beforeFiles);
    expect([...f.vault.dirs]).toEqual(beforeDirs);
    expect(f.vault.calls.some((call) => ["create", "write", "rename", "mkdir", "cleanup", "delete", "activate"].includes(call.method))).toBe(false);
  });

  it("also drains accepted imports for a direct G2 caller", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    const service = createReaderDataService({ workspaceStore: f.store, publicationService: f.publication });
    let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const bytes = f.vault.files.get(`ob-ebook/${f.book.source.path}`)!.slice();
    const imported = service.importBook({ bytes, fileName: "same.epub" }, g4FixtureContext()); await entered.promise;
    const inspection = service.inspectBackup!({ profile: "full" }, g4FixtureContext());
    await Promise.resolve(); expect(f.inspect).not.toHaveBeenCalled();
    release.resolve(); expect((await imported).ok).toBe(true); expect((await inspection).ok).toBe(true);
  });
});
