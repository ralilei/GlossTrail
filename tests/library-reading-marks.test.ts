import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import type { WorkspaceStore } from "../src/data/reader-data-contracts";
import { validateSetLibraryMarkRequest, type SetLibraryMarkRequest } from "../src/data/library-reading-marks";
import { validateBookDocumentTransitionV3, validateBookDocumentV3, type BookDocumentV3 } from "../src/data/v3-models";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createWorkspaceArtifacts } from "../src/data/workspace-artifacts";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const createdAt = "2026-09-23T00:00:00.000Z", now = "2026-11-09T10:00:00.000Z";
const context: OperationContext = { operationId: "library-mark", generation: 0, signal: new AbortController().signal };
function book(): BookDocumentV3 {
  return { kind: "ob-ebook-book", schemaVersion: 1, bookId: "book-1", revision: 1,
    metadata: { title: "Book", authors: [], format: "epub" },
    source: { path: "library/book-1.epub", sha256: "a".repeat(64), byteSize: 10 },
    note: { path: "notes/book-1.md", format: "reading-notes-v3" },
    annotations: [{ annotationId: "highlight-1", type: "highlight", color: "yellow", locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} },
      sectionPath: [], excerpt: "Text", projectionState: "consistent", createdAt, updatedAt: createdAt }],
    libraryMetadata: { tags: ["keep"], category: "Test", foreign: { untouched: true } },
    foreign: { keep: [1, 2] }, createdAt, updatedAt: createdAt };
}
function fixture(managed = true) {
  let current = book();
  const store = {
    readBook: vi.fn(async () => okResult(context.operationId, structuredClone(current))),
    writeBook: vi.fn(async (request: { payload: BookDocumentV3; expectedDocument: BookDocumentV3 }) => {
      if (JSON.stringify(request.expectedDocument) !== JSON.stringify(current)) return errorResult(context.operationId, createDomainError("conflict"));
      const checked = validateBookDocumentTransitionV3(current, request.payload);
      if (!checked.ok) return errorResult(context.operationId, createDomainError("invalid-input"));
      current = structuredClone(request.payload);
      return okResult(context.operationId, { revision: current.revision });
    }),
    readState: vi.fn(), writeState: vi.fn(), stageSource: vi.fn(), scanBookDocuments: vi.fn(),
  };
  const workspaceStore = store as unknown as WorkspaceStore;
  if (managed) Object.assign(store, { artifacts: createWorkspaceArtifacts({
    begin: () => ({ owner: {}, end() {} }), read: (id, ctx) => workspaceStore.readBook(id, ctx), write: (_owner, command, ctx) => workspaceStore.writeBook(command, ctx),
    retire: async () => okResult(context.operationId, { cleanup: { status: 'retired' } }),
  }) });
  const service = createV3ReaderDataService({ workspaceStore,
    publicationService: {} as PublicationService, now: () => now });
  const request = (mark: SetLibraryMarkRequest["mark"], value: boolean, expectedRevision = current.revision): SetLibraryMarkRequest => ({
    bookId: current.bookId, mark, value, expectedRevision, expectedDocument: structuredClone(current),
  });
  return { service, store, request, current: () => current, replace: (value: BookDocumentV3) => { current = value; } };
}

describe("shared explicit library reading marks", () => {
  it("keeps old schema-1 books unmarked without migration and validates only the new known fields", () => {
    expect(validateBookDocumentV3(book()).ok).toBe(true);
    for (const bad of [true, "2026-99-30T00:00:00Z", null]) {
      expect(validateBookDocumentV3({ ...book(), libraryMetadata: { completedAt: bad } }).ok).toBe(false);
    }
    expect(validateSetLibraryMarkRequest({ bookId: "book-1", mark: "completed", value: true, expectedRevision: -1 })).not.toBeNull();
  });
  it("sets independent marks, preserves unknown fields, and does not access source/state/Markdown", async () => {
    const f = fixture(), original = book();
    expect(await f.service.setLibraryMark!(f.request("want-to-read", true), context)).toMatchObject({ ok: true, value: { reused: false } });
    expect(await f.service.setLibraryMark!(f.request("completed", true), context)).toMatchObject({ ok: true });
    expect(f.current()).toEqual({ ...original, revision: 3, updatedAt: now,
      libraryMetadata: { ...original.libraryMetadata, wantToReadAt: now, completedAt: now } });
    expect(await f.service.setLibraryMark!(f.request("completed", false), context)).toMatchObject({ ok: true });
    expect(f.current().libraryMetadata).toEqual({ ...original.libraryMetadata, wantToReadAt: now });
    expect(f.store.readState).not.toHaveBeenCalled(); expect(f.store.writeState).not.toHaveBeenCalled();
    expect(f.store.stageSource).not.toHaveBeenCalled(); expect(f.store.scanBookDocuments).not.toHaveBeenCalled();
  });
  it("does not use an unscoped Book writer if artifact management is unavailable", async () => {
    const f = fixture(false);
    expect(await f.service.setLibraryMark!(f.request('completed', false), context)).toMatchObject({ ok: true, value: { reused: true } });
    expect(await f.service.setLibraryMark!(f.request('completed', true), context)).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it("retries an explicit desired state without another write or timestamp", async () => {
    const f = fixture(), intent = f.request("completed", true);
    await f.service.setLibraryMark!(intent, context);
    expect(await f.service.setLibraryMark!(intent, context)).toMatchObject({ ok: true, value: { reused: true, book: { revision: 2 } } });
    expect(f.store.writeBook).toHaveBeenCalledTimes(1);
  });
  it("rejects stale and same-revision changed construction snapshots", async () => {
    const f = fixture(), intent = f.request("completed", true);
    f.replace({ ...f.current(), foreign: "external change with same revision" });
    expect(await f.service.setLibraryMark!(intent, context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.writeBook).not.toHaveBeenCalled();
    // Optional means absent on the JSON command wire, not an own property with undefined.
    const withoutSnapshot = { bookId: intent.bookId, mark: intent.mark, value: intent.value, expectedRevision: 0 };
    expect(await f.service.setLibraryMark!(withoutSnapshot, context))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.setLibraryMark!({ ...withoutSnapshot, expectedDocument: undefined }, context))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it("rejects same-revision external changes to a service observation when the caller omits its snapshot", async () => {
    const f = fixture();
    expect(await f.service.loadBook("book-1", context)).toMatchObject({ ok: true, value: { revision: 1 } });
    const external = { ...f.current(), foreign: { sameRevisionExternalEdit: true } };
    f.replace(external);
    expect(await f.service.setLibraryMark!({ bookId: "book-1", mark: "completed", value: true, expectedRevision: 1 }, context))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.current()).toEqual(external);
  });
  it("requires a captured construction snapshot rather than using a bare revision as write authority", async () => {
    const f = fixture(), original = structuredClone(f.current());
    const intent: SetLibraryMarkRequest = { bookId: "book-1", mark: "completed", value: true, expectedRevision: 1 };
    expect(await f.service.setLibraryMark!(intent, context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.current()).toEqual(original);
    // A fresh explicit load supplies the missing observation; no silent rebase occurred in the rejected call.
    expect(await f.service.loadBook("book-1", context)).toMatchObject({ ok: true });
    expect(await f.service.setLibraryMark!(intent, context)).toMatchObject({ ok: true, value: { reused: false } });
    expect(f.store.writeBook).toHaveBeenCalledTimes(1);
  });
  it("advances only its owned draft lineage through the barrier without self-conflict", async () => {
    const f = fixture(); await f.service.loadBook("book-1", context);
    const intent = f.request("completed", true);
    const ticket = f.service.bufferMutation!({ kind: "set-color", bookId: "book-1", annotationId: "highlight-1",
      payload: { color: "green", expectedRevision: 1 } }, context);
    expect(ticket.ok).toBe(true);
    expect(await f.service.setLibraryMark!(intent, context)).toMatchObject({ ok: true, value: { book: { revision: 3 } } });
    expect(f.current().annotations[0].color).toBe("green"); expect(f.current().libraryMetadata?.completedAt).toBe(now);
  });
  it("persists through the real store and a verified backup, and permits marks when the source is missing", async () => {
    const vault = new G3MemoryVault(), encoder = new TextEncoder();
    for (const path of [V3_ROOT, ...V3_DIRECTORIES.map(directory => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
    vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
      workspaceId: "library-mark-workspace", createdAt })));
    const store = new V3WorkspaceStore(vault);
    const publication = { inspectBytes: async () => okResult(context.operationId, { title: "Marked book", authors: [], format: "epub" }) } as unknown as PublicationService;
    const service = createV3ReaderDataService({ workspaceStore: store, vaultAdapter: vault, publicationService: publication,
      newBookId: () => "12345678-1234-4234-8234-123456789abc", newBackupId: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", now: () => now });
    expect((await service.initialize(context)).ok).toBe(true);
    const imported = await service.importBook({ bytes: encoder.encode("disposable synthetic publication"), fileName: "marked.epub" }, context);
    if (!imported.ok || imported.value.kind !== "imported") throw new Error(`Fixture import failed: ${JSON.stringify(imported, (_key, v) => v?.stack || v)}`);
    const checked = validateBookDocumentV3(imported.value.book);
    if (!checked.ok) throw new Error("Invalid fixture book");
    const marked = await service.setLibraryMark!({ bookId: checked.value.bookId, mark: "completed", value: true,
      expectedRevision: checked.value.revision, expectedDocument: checked.value }, context);
    expect(marked).toMatchObject({ ok: true });
    const backup = await service.createBackup!({ profile: "full" }, context);
    if (!backup.ok) throw new Error(JSON.stringify(backup));
    const entry = backup.value.manifest.files.find(file => file.kind === "workspace")!;
    const backed = JSON.parse(new TextDecoder().decode(vault.files.get(`${backup.value.root}/${entry.path}`)!));
    expect(validateBookDocumentV3(backed).ok).toBe(true);
    expect(backed.libraryMetadata.completedAt).toBe(now);
    expect(await service.verifyBackup!(backup.value.root, context)).toMatchObject({ ok: true });
    expect(backup.value.manifest.files.every(file => !file.path.includes("local-reading-stats"))).toBe(true);
    vault.files.delete(`${V3_ROOT}/${checked.value.source.path}`);
    if (!marked.ok) throw new Error("Mark failed");
    expect(await service.setLibraryMark!({ bookId: checked.value.bookId, mark: "want-to-read", value: true,
      expectedRevision: marked.value.book.revision, expectedDocument: marked.value.book }, context)).toMatchObject({ ok: true });
  });
  it("does not report success when the committed readback cannot be proved", async () => {
    const f = fixture(), intent = f.request("completed", true);
    const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementation(async request => {
      const result = await write(request);
      f.replace({ ...f.current(), foreign: "external post-commit change" }); return result;
    });
    expect(await f.service.setLibraryMark!(intent, context)).toMatchObject({ ok: false, error: { code: "partial" } });
  });
});
