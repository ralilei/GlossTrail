import { describe, expect, it, vi } from "vitest";
import { errorResult, createDomainError, okResult, type OperationContext } from "../src/data/contracts";
import { libraryIdentityLabels, readLibraryBookCover } from "../src/data/library-cover";
import type { PublicationService } from "../src/data/publication-contracts";
import { BUNDLED_SAMPLE, BUNDLED_SAMPLE_HISTORY } from "../src/initialization-sample-resource";

const id = "12345678-1234-4234-8234-123456789abc";
function fixture() {
  const controller = new AbortController();
  const context: OperationContext = { operationId: "cover-test", generation: 0, signal: controller.signal };
  const book = { kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 0,
    metadata: { title: "Shared", authors: ["Same author"], format: "epub" },
    source: { path: `library/shared--${id.slice(0, 8)}.epub`, sha256: "a".repeat(64), byteSize: 123 },
    note: { path: "notes/shared.md", format: "reading-notes-v3" }, annotations: [],
    createdAt: "2026-10-17T00:00:00.000Z", updatedAt: "2026-10-17T00:00:00.000Z" };
  const src = "data:image/png;base64,iVBORw0KGgo=";
  const loadBook = vi.fn(async (_id: string, operation: OperationContext) => okResult(operation.operationId, book));
  const readCover = vi.fn(async (_source: unknown, operation: OperationContext) => okResult<string | null>(operation.operationId, src));
  const publications = { readCover, inspect: vi.fn(), open: vi.fn() } as PublicationService;
  return { controller, context, book, src, loadBook, readCover, publications };
}

describe("Library cover read-only bridge", () => {
  it("loads the current book identity and forwards only its validated EPUB source", async () => {
    const f = fixture(), before = structuredClone(f.book);
    const observe = vi.fn((source) => { source.path = "different.epub"; });
    const result = await readLibraryBookCover(id, f, f.publications, f.context, observe);
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.invocationCallOrder[0]).toBeLessThan(f.readCover.mock.invocationCallOrder[0]!);
    expect(result).toEqual(okResult(f.context.operationId, f.src));
    expect(f.loadBook).toHaveBeenCalledExactlyOnceWith(id, { ...f.context, bookId: id });
    expect(f.readCover).toHaveBeenCalledExactlyOnceWith({ sourceId: id, format: "epub", relativePath: f.book.source.path }, { ...f.context, bookId: id });
    expect(f.publications.open).not.toHaveBeenCalled(); expect(f.publications.inspect).not.toHaveBeenCalled();
    expect(f.book).toEqual(before);
  });
  it("requires the validated sample fingerprint for a late attempt, not its title or file name", async () => {
    const f = fixture();
    f.book.metadata.title = BUNDLED_SAMPLE.title;
    f.book.source.path = `library/${BUNDLED_SAMPLE.fileName}`;
    f.book.source.byteSize = BUNDLED_SAMPLE.byteSize;
    expect(await readLibraryBookCover(id, f, f.publications, f.context, undefined, true)).toEqual(okResult("cover-test", null));
    expect(f.readCover).not.toHaveBeenCalled();
    f.book.source.sha256 = BUNDLED_SAMPLE.sha256;
    f.book.metadata.title = "Retitled sample";
    expect(await readLibraryBookCover(id, f, f.publications, f.context, undefined, true)).toEqual(okResult("cover-test", f.src));
    expect(f.readCover).toHaveBeenCalledExactlyOnceWith(
      { sourceId: id, format: "epub", relativePath: f.book.source.path }, { ...f.context, bookId: id },
      { sha256: BUNDLED_SAMPLE.sha256, byteSize: BUNDLED_SAMPLE.byteSize },
    );
  });
  it.each(BUNDLED_SAMPLE_HISTORY)("keeps exact legacy edition $contentVersion cover reads on the guarded publication path", async ({ sha256, byteSize }) => {
    const f = fixture();
    Object.assign(f.book.source, { sha256, byteSize });
    await expect(readLibraryBookCover(id, f, f.publications, f.context, undefined, true)).resolves.toEqual(okResult("cover-test", f.src));
    expect(f.readCover).toHaveBeenCalledExactlyOnceWith(
      { sourceId: id, format: "epub", relativePath: f.book.source.path }, { ...f.context, bookId: id }, { sha256, byteSize },
    );
    expect(f.publications.open).not.toHaveBeenCalled();
  });
  it.each(["book", "cover"])("rejects a %s receipt for another operation", async phase => {
    const f = fixture();
    if (phase === "book") f.loadBook.mockResolvedValueOnce(okResult("other", f.book));
    else f.readCover.mockResolvedValueOnce(okResult("other", f.src));
    expect(await readLibraryBookCover(id, f, f.publications, f.context)).toMatchObject({
      ok: false, error: { code: "security-rejected" },
    });
    if (phase === "book") expect(f.readCover).not.toHaveBeenCalled();
  });
  it("treats an absent capability as a placeholder without reading a book", async () => {
    const f = fixture(); delete f.publications.readCover;
    expect(await readLibraryBookCover(id, f, f.publications, f.context)).toEqual(okResult("cover-test", null));
    expect(f.loadBook).not.toHaveBeenCalled();
  });
  it.each(["identity", "path"])("rejects an invalid %s before forwarding source data", async (kind) => {
    const f = fixture();
    if (kind === "identity") f.book.bookId = "87654321-1234-4234-8234-123456789abc";
    else f.book.source.path = "../outside.epub";
    expect((await readLibraryBookCover(id, f, f.publications, f.context)).ok).toBe(false);
    expect(f.readCover).not.toHaveBeenCalled();
  });
  it("rejects a mismatched context identity without I/O", async () => {
    const f = fixture(); f.context.bookId = "another-book";
    expect((await readLibraryBookCover(id, f, f.publications, f.context)).ok).toBe(false);
    expect(f.loadBook).not.toHaveBeenCalled();
  });
  it.each(["book", "cover"])("preserves a typed %s failure", async (stage) => {
    const f = fixture(), failure = errorResult<never>("cover-test", createDomainError("missing", { message: "missing synthetic source" }));
    if (stage === "book") f.loadBook.mockResolvedValue(failure);
    else f.readCover.mockResolvedValue(failure);
    expect(await readLibraryBookCover(id, f, f.publications, f.context)).toBe(failure);
  });
  it.each(["https://example.invalid/cover.png", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,not base64"])("refuses unsafe capability data %s", async (url) => {
    const f = fixture(); f.readCover.mockResolvedValue(okResult("cover-test", url));
    const result = await readLibraryBookCover(id, f, f.publications, f.context);
    expect(result.ok).toBe(false); if (!result.ok) expect(result.error.code).toBe("security-rejected");
  });
  it("does no read after cancellation before entry", async () => {
    const f = fixture(); f.controller.abort();
    const result = await readLibraryBookCover(id, f, f.publications, f.context);
    expect(result.ok).toBe(false); expect(f.loadBook).not.toHaveBeenCalled();
  });
  it.each(["book", "cover"])("does not publish cancellation after %s awaits", async (stage) => {
    const f = fixture();
    if (stage === "book") f.loadBook.mockImplementation(async () => { f.controller.abort(); return okResult("cover-test", f.book); });
    else f.readCover.mockImplementation(async () => { f.controller.abort(); return okResult("cover-test", f.src); });
    const result = await readLibraryBookCover(id, f, f.publications, f.context);
    expect(result.ok).toBe(false); if (!result.ok) expect(result.error.code).toBe("cancelled");
    if (stage === "book") expect(f.readCover).not.toHaveBeenCalled();
  });
});

describe("Library visible identity labels", () => {
  const book = (bookId: string, title = "Shared", authors = ["Same author"]) => ({ bookId, metadata: { title, authors, format: "epub" } });
  it("adds distinct stable labels only to displayed metadata collisions", () => {
    const other = "87654321-1234-4234-8234-123456789abc";
    const books = [book(id), book(other), book("single", "Different")];
    const labels = libraryIdentityLabels(books);
    expect(labels.get(id)).toBe("12345678"); expect(labels.get(other)).toBe("87654321"); expect(labels.has("single")).toBe(false);
    expect(libraryIdentityLabels([...books].reverse())).toEqual(labels);
  });
  it("extends a colliding prefix rather than exposing the same short identity", () => {
    const other = "12345678-1234-4234-8234-123456789abd";
    const labels = libraryIdentityLabels([book(id), book(other)]);
    expect(labels.get(id)).not.toBe(labels.get(other));
    expect(id.startsWith(labels.get(id)!)).toBe(true); expect(other.startsWith(labels.get(other)!)).toBe(true);
  });
  it("uses the shortest unique label across a large shuffled metadata group", () => {
    const ids = Array.from({ length: 512 }, (_, at) => `shared-identity-${String((at * 113) % 512).padStart(4, "0")}-tail`);
    ids.push("shared-identity-", "shared-identity-0000-tail-extra", ids[19]);
    const labels = libraryIdentityLabels(ids.map(value => book(value)));
    const distinct = [...new Set(ids)];
    expect([...labels.keys()]).toEqual(distinct);
    for (const id of distinct) {
      let length = Math.min(8, id.length);
      while (length < id.length && distinct.some(other => other !== id && other.startsWith(id.slice(0, length)))) length++;
      expect(labels.get(id)).toBe(id.slice(0, length));
    }
  });
  it("groups equal rendered author text and compatibility-normalized titles", () => {
    const labels = libraryIdentityLabels([book(id, "Ｓｈａｒｅｄ", ["A, B"]), book("other-id", "Shared", ["A", "B"])]);
    expect(labels.size).toBe(2);
  });
});
