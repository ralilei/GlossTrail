import { describe, expect, it, vi } from "vitest";
import { okResult } from "../src/data/contracts";
import type { OperationContext } from "../src/data/contracts";
import type { ReaderDataService } from "../src/data/reader-data-contracts";
import { loadG2DuplicateChoices } from "../src/data/g2-duplicate-choices";

const book = (bookId: string) => ({
  kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata: { title: "Same title", authors: ["Author"], format: "epub" },
  source: { path: `library/same-title--${bookId.slice(0, 8)}.epub`, sha256: "a".repeat(64), byteSize: 12 },
  note: { path: `notes/same-title--${bookId.slice(0, 8)}.md`, format: "reading-notes-v3" },
  annotations: [], createdAt: "2026-09-23T00:00:00.000Z", updatedAt: "2026-09-23T00:00:00.000Z",
});
const context = (): OperationContext => ({ operationId: "choices", generation: 0, signal: new AbortController().signal });
const first = "aaaaaaaa-0000-4000-8000-000000000001";
const second = "bbbbbbbb-0000-4000-8000-000000000002";

describe("G2 duplicate choice labels", () => {
  it("loads distinct validated books instead of exposing only opaque IDs", async () => {
    const loadBook = vi.fn(async (id: string) => okResult("choices", book(id)));
    const result = await loadG2DuplicateChoices([first, second], { loadBook } as unknown as ReaderDataService, context());
    expect(result).toMatchObject({ ok: true, value: [
      { bookId: first, label: `Same title (same-title--aaaaaaaa.epub, aaaaaaaa)` },
      { bookId: second, label: `Same title (same-title--bbbbbbbb.epub, bbbbbbbb)` },
    ] });
    expect(loadBook).toHaveBeenCalledTimes(2);
  });

  it("fails closed on identity mismatch or invalid document", async () => {
    const loadBook = vi.fn(async () => okResult("choices", book(second)));
    const result = await loadG2DuplicateChoices([first], { loadBook } as unknown as ReaderDataService, context());
    expect(result).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });
});
