import { describe, expect, it, vi } from "vitest";
import { okResult } from "../src/data/contracts";
import type { OperationContext } from "../src/data/contracts";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import type { ReaderDataService } from "../src/data/reader-data-contracts";
import { G2ReadonlySession } from "../src/data/g2-readonly-session";

const context = (): OperationContext => ({ operationId: "g2-test", generation: 0, signal: new AbortController().signal });
const book = {
  kind: "ob-ebook-book", schemaVersion: 1, bookId: "book-1", revision: 0,
  metadata: { title: "Book", authors: [], format: "epub" },
  source: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 4 },
  note: { path: "notes/book.md", format: "reading-notes-v3" }, annotations: [],
  createdAt: "2026-09-23T00:00:00.000Z", updatedAt: "2026-09-23T00:00:00.000Z",
};
const handle = (close: PublicationHandle["close"]): PublicationHandle => ({
  metadata: () => ({ title: "Book", authors: [], format: "epub" }),
  navigation: () => ({ entries: [] }), content: () => [],
  search: async () => okResult("g2-test", []),
  captureLocator: async () => okResult("g2-test", { kind: "epub-text", payload: {} }),
  resolveLocator: async () => okResult("g2-test", { status: "exact", payload: {} }), close,
});
const data = (value: unknown): ReaderDataService => ({
  loadBook: async () => okResult("g2-test", value as never),
} as unknown as ReaderDataService);

describe("G2 read-only session", () => {
  it("validates BookDocument and supplies its source SHA before opening", async () => {
    const close = vi.fn(async () => okResult("g2-test", undefined));
    const open = vi.fn(async () => okResult("g2-test", handle(close)));
    const session = new G2ReadonlySession(data(book), { open } as unknown as PublicationService);
    expect((await session.open("book-1", context())).ok).toBe(true);
    expect(open).toHaveBeenCalledWith(
      { sourceId: "book-1", format: "epub", relativePath: "library/book.epub" },
      expect.objectContaining({ bookId: "book-1", generation: 1 }),
      { expectedSha256: "a".repeat(64) },
    );
    await session.close(context());
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects invalid or mismatched documents without opening a source", async () => {
    const open = vi.fn();
    const session = new G2ReadonlySession(data({ ...book, bookId: "other" }), { open } as unknown as PublicationService);
    expect(await session.open("book-1", context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(open).not.toHaveBeenCalled();
  });

  it("closes a late publication when the reader is disposed", async () => {
    let resolve!: (value: ReturnType<typeof okResult<PublicationHandle>>) => void;
    const open = vi.fn(() => new Promise<ReturnType<typeof okResult<PublicationHandle>>>((done) => { resolve = done; }));
    const close = vi.fn(async () => okResult("g2-test", undefined));
    const session = new G2ReadonlySession(data(book), { open } as unknown as PublicationService);
    const pending = session.open("book-1", context());
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    await session.close(context());
    resolve(okResult("g2-test", handle(close)));
    expect(await pending).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(close).toHaveBeenCalledOnce();
  });
});
