import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import type { WorkspaceStore } from "../src/data/reader-data-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";

const context: OperationContext = { operationId: "import-op", generation: 0, signal: new AbortController().signal };
const bytes = new TextEncoder().encode("test epub bytes");
const bookId = "12345678-1234-4234-8234-123456789abc";
const nextId = "87654321-1234-4234-8234-123456789abc";
const input = { fileName: "A Title.epub", bytes };
const sha = "d9b9fc83290b8875009e72edb5bb709764223b77a65749ace1fdc4e5c13e72369";

function setup() {
  const calls: string[] = [];
  const documents = new Map<string, Record<string, unknown>>();
  const store = {
    validateOrInitialize: vi.fn(async () => { calls.push("initialize"); return okResult(context.operationId, { workspaceId: "ws-1" }); }),
    scanBookDocuments: vi.fn(async () => { calls.push("scan"); return okResult(context.operationId,
      [...documents].map(([id, document]) => ({ bookId: id, metadata: document.metadata }))); }),
    readBook: vi.fn(async (id: string) => { calls.push("readBook"); const document = documents.get(id); return document
      ? okResult(context.operationId, document) : errorResult(context.operationId, createDomainError("missing")); }),
    stageSource: vi.fn(async (request: { source: { relativePath: string }; bytes: Uint8Array }) => {
      calls.push("stageSource");
      const hash = await crypto.subtle.digest("SHA-256", request.bytes);
      return okResult(context.operationId, {
        path: request.source.relativePath,
        sha256: Array.from(new Uint8Array(hash)).map((byte) => byte.toString(16).padStart(2, "0")).join(""),
        byteSize: request.bytes.byteLength,
      });
    }),
    writeState: vi.fn(async (_request: unknown) => { calls.push("writeState"); return okResult(context.operationId, {}); }),
    writeBook: vi.fn(async (request: { bookId: string; payload: Record<string, unknown> }) => {
      calls.push("writeBook"); documents.set(request.bookId, request.payload); return okResult(context.operationId, {});
    }),
    readState: vi.fn(async (id: string) => okResult(context.operationId,
      { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 0 })),
  };
  const publication = { inspectBytes: vi.fn(async () => {
    calls.push("inspectBytes"); return okResult(context.operationId, { title: "Same title", authors: ["Author"], format: "epub" as const });
  }) } as unknown as PublicationService;
  const create = (id = bookId) => createReaderDataService({
    workspaceStore: store as unknown as WorkspaceStore, publicationService: publication,
    newBookId: () => id, now: () => "2026-09-23T00:00:00.000Z",
  });
  return { store, publication, create, calls, documents };
}

describe("G2 EPUB ReaderDataService", () => {
  it("initializes, imports in publication order, uses readback receipt and lists validated summaries", async () => {
    const { create, store, calls } = setup(); const service = create();
    expect((await service.initialize(context)).ok).toBe(true);
    const result = await service.importBook(input, context);
    expect(result).toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    expect(calls).toEqual(["initialize", "inspectBytes", "scan", "stageSource", "writeState", "writeBook"]);
    expect(store.stageSource.mock.calls[0][0].source.relativePath).toBe("library/same-title--12345678.epub");
    expect(store.writeState.mock.calls[0][0]).toMatchObject({ bookId, precondition: { kind: "create" }, payload: { revision: 0 } });
    expect(store.writeBook.mock.calls[0][0]).toMatchObject({
      bookId, precondition: { kind: "create" }, payload: {
        revision: 0, annotations: [], source: { sha256: expect.any(String), byteSize: bytes.length },
        note: { path: "notes/same-title--12345678.md" },
      },
    });
    expect(store.writeBook.mock.calls[0][0].payload).not.toHaveProperty("resume");
    expect(await service.listBooks(context)).toMatchObject({ ok: true, value: [{ bookId, metadata: { title: "Same title" } }] });
  });

  it("preserves CJK-only metadata titles in generated filenames", async () => {
    const { create, publication, store } = setup();
    vi.mocked(publication.inspectBytes!).mockResolvedValue(okResult(context.operationId, {
      title: "中文電子書", authors: ["作者"], format: "epub",
    }));

    const result = await create().importBook(input, context);

    expect(result).toMatchObject({ ok: true, value: { kind: "imported", book: { metadata: { title: "中文電子書" } } } });
    expect(store.stageSource.mock.calls[0][0].source.relativePath).toBe("library/中文電子書--12345678.epub");
    expect(store.writeBook.mock.calls[0][0].payload.note).toMatchObject({ path: "notes/中文電子書--12345678.md" });
  });

  it("replaces unsafe punctuation and path separators in generated filenames", async () => {
    const { create, publication, store } = setup();
    vi.mocked(publication.inspectBytes!).mockResolvedValue(okResult(context.operationId, {
      title: "../Book: 1\\Part", authors: ["Author"], format: "epub",
    }));

    expect((await create().importBook(input, context)).ok).toBe(true);
    expect(store.stageSource.mock.calls[0][0].source.relativePath).toBe("library/book-1-part--12345678.epub");
    expect(store.writeBook.mock.calls[0][0].payload.note).toMatchObject({ path: "notes/book-1-part--12345678.md" });
  });

  it("truncates slugs by Unicode code point without splitting surrogate pairs", async () => {
    const { create, publication, store } = setup();
    vi.mocked(publication.inspectBytes!).mockResolvedValue(okResult(context.operationId, {
      title: `${"a".repeat(59)}\u{10400}z`, authors: ["Author"], format: "epub",
    }));

    expect((await create().importBook(input, context)).ok).toBe(true);
    const sourcePath = store.stageSource.mock.calls[0][0].source.relativePath;
    const slug = sourcePath.slice("library/".length, sourcePath.length - "--12345678.epub".length);
    expect(Array.from(slug)).toHaveLength(60);
    expect(slug).toBe(`${"a".repeat(59)}\u{10428}`);
  });

  it("uses the OPF metadata title instead of an input filename for the slug", async () => {
    const { create, publication, store } = setup();
    vi.mocked(publication.inspectBytes!).mockResolvedValue(okResult(context.operationId, {
      title: "OPF Metadata Title", authors: ["Author"], format: "epub",
    }));
    const service = create();

    const result = await service.importBook({ ...input, fileName: "24-2--872f5daf.epub" }, context);

    expect(result).toMatchObject({ ok: true, value: { kind: "imported", book: { metadata: { title: "OPF Metadata Title" } } } });
    expect(store.stageSource.mock.calls[0][0].source.relativePath).toBe("library/opf-metadata-title--12345678.epub");
    expect(store.stageSource.mock.calls[0][0].source.relativePath).not.toContain("24-2--872f5daf");
    expect(await service.listBooks(context)).toMatchObject({
      ok: true, value: [{ bookId, metadata: { title: "OPF Metadata Title" } }],
    });
  });

  it("prompts without writes for matching bytes; explicit retry creates a separate ID and passes choice to Store", async () => {
    const { create, store } = setup();
    expect((await create().importBook(input, context)).ok).toBe(true);
    const duplicate = await create(nextId).importBook(input, context);
    expect(duplicate).toEqual({ ok: true, value: { kind: "duplicate-source", existingBookIds: [bookId] }, operationId: context.operationId });
    expect(store.stageSource).toHaveBeenCalledTimes(1);
    const copy = await create(nextId).importBook({ ...input, duplicateDecision: "separate-copy" }, context);
    expect(copy).toMatchObject({ ok: true, value: { kind: "imported", bookId: nextId } });
    expect(store.stageSource.mock.calls[1][0]).toMatchObject({ duplicateDecision: "separate-copy" });
    const listed = await create().listBooks(context);
    expect(listed.ok && listed.value).toHaveLength(2);
  });

  it("keeps same-title different bytes distinct without duplicate prompt", async () => {
    const { create } = setup();
    await create().importBook(input, context);
    expect(await create(nextId).importBook({ ...input, bytes: new TextEncoder().encode("other book") }, context))
      .toMatchObject({ ok: true, value: { kind: "imported", bookId: nextId } });
  });

  it.each(["inspectBytes", "scanBookDocuments", "stageSource", "writeState", "writeBook"])("never publishes on %s failure", async (step) => {
    const { create, store, publication, documents } = setup();
    const failure = errorResult(context.operationId, createDomainError("conflict", { message: step }));
    if (step === "inspectBytes") vi.mocked(publication.inspectBytes!).mockResolvedValue(failure as never);
    else if (step === "scanBookDocuments") store.scanBookDocuments.mockResolvedValue(failure as never);
    else if (step === "stageSource") store.stageSource.mockResolvedValue(failure as never);
    else if (step === "writeState") store.writeState.mockResolvedValue(failure as never);
    else store.writeBook.mockResolvedValue(failure as never);
    const result = await create().importBook(input, context);
    expect(result).toMatchObject({ ok: false, error: ["writeState", "writeBook"].includes(step)
      ? { code: "partial", retryable: false, cause: { kind: "incomplete-import", bookId, cause: { message: step } } }
      : { code: "conflict", message: step } });
    expect(documents.size).toBe(0);
  });

  it("rejects receipt mismatch, invalid input and missing byte inspection without publishing", async () => {
    const { create, store, documents } = setup();
    store.stageSource.mockResolvedValueOnce(okResult(context.operationId, { path: "library/wrong.epub", sha256: sha, byteSize: bytes.length }));
    expect(await create().importBook(input, context)).toMatchObject({ ok: false, error: { code: "partial",
      cause: { kind: "incomplete-import", cause: { code: "security-rejected" } } } });
    expect(store.writeState).not.toHaveBeenCalled();
    expect(documents.size).toBe(0);
    expect(await create().importBook({ ...input, duplicateDecision: "open" as never }, context))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    const missing = createReaderDataService({ workspaceStore: store as unknown as WorkspaceStore,
      publicationService: {} as PublicationService });
    expect(await missing.importBook(input, context)).toMatchObject({ ok: false, error: { code: "unsupported" } });
  });

  it("trims trailing filename whitespace and lets invalid EPUB bytes reach the inspector", async () => {
    const { create, publication, store } = setup();
    vi.mocked(publication.inspectBytes!).mockResolvedValue(errorResult(context.operationId,
      createDomainError("failed", { message: "corrupt EPUB archive" })));
    expect(await create().importBook({ fileName: "broken.EPUB  ", bytes: new Uint8Array([1, 2, 3]) }, context))
      .toMatchObject({ ok: false, error: { message: "corrupt EPUB archive" } });
    expect(publication.inspectBytes).toHaveBeenCalledTimes(1);
    expect(store.stageSource).not.toHaveBeenCalled();
    expect(await create().importBook({ fileName: "not-epub.pdf", bytes }, context))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(publication.inspectBytes).toHaveBeenCalledTimes(1);
  });

  it("offers a separate read-only ReadingState query without changing loadBook meaning or restoring on open", async () => {
    const { create, store } = setup(); const service = create();
    expect(await service.loadReadingState(bookId, context)).toEqual(okResult(context.operationId,
      { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 }));
    expect(store.readBook).not.toHaveBeenCalled(); expect(store.writeState).not.toHaveBeenCalled();
    expect(store.writeBook).not.toHaveBeenCalled(); expect(store.stageSource).not.toHaveBeenCalled();
    expect(await service.loadReadingState(bookId, { ...context, bookId: nextId })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(store.readState).toHaveBeenCalledTimes(1);
  });

  it("does not activate G3 commands", async () => {
    const service = setup().create();
    expect(await service.apply({ kind: "highlight", bookId, payload: {} }, context)).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(await service.saveReadingState(bookId, { payload: {} }, context)).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(await service.reconcile(bookId, context)).toMatchObject({ ok: false, error: { code: "unsupported" } });
  });
});
