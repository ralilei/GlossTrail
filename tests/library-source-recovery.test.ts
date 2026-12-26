// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { SOURCE_PLACEMENT_UNAVAILABLE, type RestoreBookSourceRequest } from "../src/data/library-source-recovery";
import type { PublicationService } from "../src/data/publication-contracts";
import type { BookSourceRestorePlacement, BookSourceRestorePlacementReceipt } from "../src/data/adapter-contracts";
import type { BookDocumentV3, WorkspaceMarkerV3 } from "../src/data/v3-models";
import { createWorkspacePaths, V3_DIRECTORIES } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const workspaceId = "source-restore-fixture", bookId = "123e4567-e89b-42d3-a456-426614174000";
const createdAt = "2026-11-19T00:00:00.000Z";
const paths = createWorkspacePaths("Reading/Collection");
const bookPath = paths.v3BookPath(bookId, "books") as string, statePath = paths.v3BookPath(bookId, "states") as string;
const marker: WorkspaceMarkerV3 = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 3,
  bookNoteOwnership: "markdown-id-v1", workspaceId, createdAt };
const encode = (text: string) => new TextEncoder().encode(text);
const json = (value: unknown) => encode(JSON.stringify(value));
const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const denied = (c: OperationContext, code: "conflict" | "failed") => errorResult<never>(c.operationId, createDomainError(code));
const gate = () => { let release!: () => void; const waiting = new Promise<void>(done => { release = done; }); return { waiting, release }; };
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }

async function fixture() {
  const vault = new G3MemoryVault(paths.V3_ROOT);
  // The shared fixture's discovery is fixed to ob-ebook; this isolated root has no artifacts.
  vault.listJsonStagingRoots = async c => okResult(c.operationId, []);
  const bytes = encode("exact publication bytes, synthetic");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 9,
    metadata: { title: "Original identity", authors: [], format: "epub" },
    source: { path: "library/Café.epub", sha256: Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join(""), byteSize: bytes.byteLength },
    note: { path: "notes/Reading.md", format: "reading-notes-v3" }, annotations: [], createdAt, updatedAt: createdAt,
    libraryMetadata: { removedFromLibraryAt: createdAt } };
  const sourcePath = paths.v3VaultPath(book.source.path) as string, notePath = paths.v3VaultPath(book.note.path) as string;
  for (const path of [paths.V3_ROOT, ...V3_DIRECTORIES.map(name => `${paths.V3_ROOT}/${name}`)]) vault.dirs.add(path);
  vault.files.set(paths.V3_MARKER, json(marker));
  vault.files.set(bookPath, json(book));
  vault.files.set(statePath, json({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 15 }));
  vault.files.set(notePath, encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n\nIndependent markdown.\n`));
  const before = new Map(vault.files);
  const store = new V3WorkspaceStore(vault);
  const makeService = () => createV3ReaderDataService({ workspaceStore: store, vaultAdapter: vault,
    publicationService: {} as PublicationService, newBackupId: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  const service = makeService();
  value(await store.validateExistingWorkspace(context(), workspaceId));
  vault.calls.length = 0;
  const request = (): RestoreBookSourceRequest => ({ workspaceId, bookId, expectedSource: { ...book.source }, bytes: Uint8Array.from(bytes) });
  return { vault, before, paths, service, store, makeService, book, request, sourcePath, notePath, bytes };
}

function expectOnlyReads(vault: G3MemoryVault) {
  expect(vault.calls.filter(call => !["read", "list", "exists", "json-roots"].includes(call.method))).toEqual([]);
}

describe("ReaderDataService restores only the registered original EPUB", () => {
  it("freezes the selection, refuses placement without a verified host writer and never treats preparation as restoration", async () => {
    const f = await fixture(), request = f.request(); const pending = f.service.restoreBookSource!(request, context());
    request.bytes.fill(0); request.expectedSource.path = "library/new.epub";
    expect(await pending).toMatchObject({ ok: false, error: { code: "unsupported", message: SOURCE_PLACEMENT_UNAVAILABLE } });
    expect(f.vault.files).toEqual(f.before);
    expect(await f.service.restoreBookSource!({ ...f.request(), verifyOnly: true }, context())).toMatchObject({ ok: false, error: { code: "missing" } });
    f.vault.files.set(f.sourcePath, f.bytes);
    expect(value(await f.makeService().restoreBookSource!({ ...f.request(), verifyOnly: true }, context())))
      .toEqual({ kind: "book-source-restored", bookId, workspaceId, status: "already-present" }); expectOnlyReads(f.vault);
  });

  it("refuses a same-sized different edition, unsafe source path, wrong Book scope and wrong workspace", async () => {
    const f = await fixture(), different = f.request(); different.bytes[0] ^= 1;
    expect(await f.service.restoreBookSource!(different, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.restoreBookSource!({ ...f.request(), expectedSource: { ...f.book.source, path: "library/../wrong.epub" } }, context()))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await f.service.restoreBookSource!(f.request(), { ...context(), bookId: "wrong-book" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.restoreBookSource!({ ...f.request(), workspaceId: "wrong-workspace" }, context()))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.vault.files).toEqual(f.before); expectOnlyReads(f.vault);
  });

  it.each(["source-change", "book-recreated", "workspace-change"] as const)("rechecks %s in the final dispatch scope", async change => {
    const f = await fixture();
    f.vault.hook = (call, phase) => {
      if (call.method !== "list" || call.path !== `${paths.V3_ROOT}/library` || phase !== "after") return;
      if (change === "workspace-change") f.vault.files.set(paths.V3_MARKER, json({ ...marker, workspaceId: "other" }));
      else if (change === "book-recreated") f.vault.files.set(bookPath, json({ ...f.book, createdAt: "2026-11-20T00:00:00.000Z" }));
      else f.vault.files.set(bookPath, json({ ...f.book, source: { ...f.book.source, path: "library/renamed.epub" } }));
    };
    const result = await f.service.restoreBookSource!(f.request(), context());
    expect(result).toMatchObject({ ok: false });
    expectOnlyReads(f.vault);
    expect(f.vault.files.has(f.sourcePath)).toBe(false);
    expectOnlyReads(f.vault);
  });

  it.each(["exact-file", "portable-nfc", "portable-case", "exact-folder", "shared-portable-book"] as const)
  ("refuses occupied or shared slots: %s", async occupied => {
    const f = await fixture();
    const different = encode("someone else's bytes");
    let protectedPath = f.sourcePath;
    if (occupied === "portable-nfc") protectedPath = f.sourcePath.normalize("NFD");
    if (occupied === "portable-case") protectedPath = f.sourcePath.replace("Café", "CAFÉ");
    if (occupied === "shared-portable-book") {
      const other = "123e4567-e89b-42d3-a456-426614174001";
      protectedPath = paths.v3BookPath(other, "books") as string;
      f.vault.files.set(protectedPath, json({ ...f.book, bookId: other, source: { ...f.book.source, path: "library/CAFÉ.epub" } }));
    } else if (occupied === "exact-folder") f.vault.dirs.add(protectedPath);
    else f.vault.files.set(protectedPath, different);
    const result = await f.service.restoreBookSource!(f.request(), context());
    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expectOnlyReads(f.vault);
    if (occupied === "exact-folder") expect(f.vault.dirs.has(protectedPath)).toBe(true);
    else if (occupied !== "shared-portable-book") expect(f.vault.files.get(protectedPath)).toEqual(different);
  });

  it.each(["late-throw", "wrong-operation"] as const)("keeps an ambiguous %s partial without repeating the placement", async mode => {
    const f = await fixture();
    const place = vi.fn(async (request: BookSourceRestorePlacement, operation: OperationContext): Promise<Result<BookSourceRestorePlacementReceipt>> => {
      expect(request.path).toBe(f.sourcePath);
      expect(request.isCurrent()).toBe(true);
      expect((await request.verifyScope(operation)).ok).toBe(true);
      expect(f.vault.files.has(request.path)).toBe(false);
      f.vault.files.set(request.path, request.bytes.slice());
      if (mode === "late-throw") throw new Error("fixture placement committed without an acknowledgement");
      return okResult("foreign-operation", { path: request.path, staging: "cleared" });
    });
    (f.vault as G3MemoryVault & { restoreBookSourceIfAbsent?: typeof place }).restoreBookSourceIfAbsent = place;
    const operation = context();
    expect(await f.service.restoreBookSource!(f.request(), operation)).toMatchObject({ ok: false, operationId: operation.operationId, error: { code: "partial" } });
    expect(place).toHaveBeenCalledOnce();
    expect(f.vault.files).toEqual(new Map([...f.before, [f.sourcePath, f.bytes]]));
    expectOnlyReads(f.vault);
  });

  it("does not overtake an earlier maintenance capture", async () => {
    const f = await fixture(), entered = gate(), blocked = gate();
    vi.spyOn(f.store, "inspectBackup").mockImplementationOnce(async (_request, c) => {
      entered.release(); await blocked.waiting; return denied(c, "failed");
    });
    const backup = f.service.createBackup!({ profile: "full" }, context());
    await entered.waiting;
    const restore = f.service.restoreBookSource!(f.request(), context());
    expect(f.vault.files).toEqual(f.before);
    blocked.release(); await backup;
    expect(await restore).toMatchObject({ ok: false, error: { code: "unsupported" } }); expectOnlyReads(f.vault);
  });

  it("fences workspace switching before its book tail is entered", async () => {
    const f = await fixture();
    const restore = f.service.restoreBookSource!(f.request(), context());
    expect(f.service.retireForWorkspaceChange!(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await restore).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.service.retireForWorkspaceChange!(context())).toMatchObject({ ok: true });
    expect(await f.service.restoreBookSource!(f.request(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it.each(["delete", "replace", "silent-delete", "silent-replace", "same-bytes", "ancestor", "portable-alias", "other", "stable"] as const)
  ("keeps an occupied original current through the final ownership check: %s", async change => {
    const f = await fixture(), { vault, sourcePath: path } = f;
    const different = Uint8Array.from(f.bytes);
    different[0] ^= 1;
    vault.files.set(path, f.bytes);
    const initial = new Set(vault.listeners);
    let observed = false, injected = false;
    vault.hook = (call, phase) => {
      if (call.method !== "read") return;
      if (call.path === path && phase === "after") observed = true;
      if (!observed || injected || phase !== "before" || call.path === path) return;
      injected = true;
      if (change === "delete" || change === "silent-delete") {
        vault.files.delete(path);
        if (change === "delete") vault.emit({ kind: "delete", path });
      } else if (change === "replace" || change === "silent-replace") {
        vault.files.set(path, different);
        if (change === "replace") vault.emit({ kind: "modify", path });
      } else if (change === "same-bytes") {
        vault.emit({ kind: "rename", previousPath: path, path: "Elsewhere/book.epub" });
        vault.files.set(path, Uint8Array.from(f.bytes));
        vault.emit({ kind: "create", path });
      } else if (change === "ancestor") {
        vault.emit({ kind: "rename", previousPath: "Reading", path: "Archive" });
        vault.emit({ kind: "rename", previousPath: "Archive", path: "Reading" });
      } else if (change === "portable-alias") {
        const alias = path.replace("Café", "CAFÉ").normalize("NFD");
        vault.files.set(alias, different);
        vault.emit({ kind: "create", path: alias });
      } else if (change === "other") {
        vault.emit({ kind: "modify", path: f.notePath });
        vault.emit({ kind: "create", path: paths.V3_ROOT + "/library/unrelated.epub" });
      }
    };
    const request = change === "other" || change === "replace" ? { ...f.request(), verifyOnly: true as const } : f.request();
    const result = await f.service.restoreBookSource!(request, context());
    expect(injected).toBe(true);
    expectOnlyReads(vault);
    expect(vault.listeners).toEqual(initial);
    if (change === "other" || change === "stable") {
      expect(result).toMatchObject({ ok: true, value: { status: "already-present" } });
      return;
    }
    expect(result.ok).toBe(false);
    if (change.endsWith("delete")) expect(vault.files.has(path)).toBe(false);
    if (change.endsWith("replace")) expect(vault.files.get(path)).toEqual(different);
  });

  it.each(["book", "marker", "duplicate-owner", "change-after-read", "aborted", "throw", "identity"] as const)
  ("releases the occupied-source observation and refuses a late %s", async change => {
    const f = await fixture(), { vault, sourcePath: path } = f;
    vault.files.set(path, f.bytes);
    const initial = new Set(vault.listeners), controller = new AbortController();
    let reads = 0, current = true;
    const guarded = Object.assign(vault, { captureWorkspaceMarker: () => () => current });
    guarded.hook = (call, phase) => {
      if (call.method !== "read" || call.path !== path || phase !== "after" || ++reads !== 2) return;
      if (change === "aborted") controller.abort();
      else if (change === "throw") throw new Error("read interrupted");
      else if (change === "identity") current = false;
      else if (change === "duplicate-owner") {
        const other = "123e4567-e89b-42d3-a456-426614174001";
        const duplicate = paths.v3BookPath(other, "books") as string;
        vault.files.set(duplicate, json({ ...f.book, bookId: other }));
        vault.emit({ kind: "create", path: duplicate });
      } else {
        const changed = change === "book" ? bookPath : change === "marker" ? paths.V3_MARKER : path;
        vault.emit({ kind: "modify", path: changed });
      }
    };
    const result = await f.service.restoreBookSource!(f.request(), { ...context(), signal: controller.signal });
    expect(vault.listeners).toEqual(initial);
    expectOnlyReads(vault);
    expect(reads).toBe(2);
    expect(result.ok).toBe(false);
    if (change === "aborted") expect(result).toMatchObject({ error: { code: "cancelled" } });
  });

  it("rechecks workspace identity after observing stored source bytes", async () => {
    const f = await fixture();
    f.vault.files.set(f.sourcePath, f.bytes);
    f.vault.hook = (call, phase) => {
      if (call.method === "read" && call.path === f.sourcePath && phase === "after") {
        f.vault.files.set(paths.V3_MARKER, json({ ...marker, workspaceId: "other" }));
      }
    };
    expect(await f.service.restoreBookSource!(f.request(), context())).toMatchObject({ ok: false });
    expect(f.vault.files.get(f.sourcePath)).toEqual(f.bytes);
    expectOnlyReads(f.vault);
  });
});
