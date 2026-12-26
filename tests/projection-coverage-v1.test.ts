import { describe, expect, it } from "vitest";
import { captureCoverageBook, projectionBookHash, projectionNoteHash } from "../src/data/projection-coverage-v1";
import { isProjectionCoverageV1, sameProjectionCoverage, validateReaderBookProjection } from "../src/data/reader-data-contracts";

const bookId = "12345678-1234-4234-8234-123456789abc";
const otherId = "22345678-1234-4234-8234-123456789abc";
const timestamp = "2026-10-24T00:00:00.000Z";
const input = {
  kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 1,
  metadata: { title: "Title", authors: ["First", "Second"], format: "epub" },
  source: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 10 },
  note: { path: "notes/book.md", format: "reading-notes-v3" },
  annotations: [{ annotationId: otherId, type: "highlight", color: "yellow",
    locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} },
    sectionPath: ["Chapter"], excerpt: "text", projectionState: "consistent", createdAt: timestamp, updatedAt: timestamp }],
  createdAt: timestamp, updatedAt: timestamp,
};
function book() { const value = captureCoverageBook(structuredClone(input)); if (!value) throw Error("Invalid fixture"); return value; }
const bytes = (text: string) => new TextEncoder().encode(text);
const coverage = () => ({ kind: "book-notes-v1", bookId, workspaceId: "coverage-workspace", notePath: "ob-ebook/notes/book.md",
  bookHash: `sha256:${"a".repeat(64)}`, noteHash: `sha256:${"b".repeat(64)}` });

describe("G4 exact projection coverage evidence", () => {
  it("canonicalizes full object keys without changing nested data or array order", async () => {
    const first = book();
    const reordered = Object.fromEntries(Object.entries(first).reverse());
    reordered.metadata = Object.fromEntries(Object.entries(first.metadata).reverse());
    const second = captureCoverageBook(reordered)!;
    expect(await projectionBookHash(first)).toBe(await projectionBookHash(second));
    const changed = book(); changed.metadata.authors = [...changed.metadata.authors].reverse();
    expect(await projectionBookHash(first)).not.toBe(await projectionBookHash(changed));
  });
  it("preserves the lexical wire order of numeric-looking JSON keys in the digest", async () => {
    const captured = captureCoverageBook({ ...input, annotations: [], extension: { "2": "two", "10": "ten" } });
    expect(captured?.extension).toEqual({ "2": "two", "10": "ten" });
    // A sorted object passed to JSON.stringify would reorder these as "2", "10".
    expect(await projectionBookHash(captured!)).toBe("sha256:aff119ba7e3ee47b430026dee7c079e79b69e855e534a48d3eb56036efab5c9c");
  });
  it.each(["metadata", "color", "locator", "identity", "binding", "source", "createdAt"])("includes full same-revision %s changes", async field => {
    const original = book(), changed = book();
    if (field === "metadata") changed.metadata.title = "Changed";
    if (field === "color") changed.annotations[0].color = "green";
    if (field === "locator") changed.annotations[0].locator = { ...changed.annotations[0].locator, href: "other.xhtml" };
    if (field === "identity") changed.bookId = otherId;
    if (field === "binding") changed.note.path = "notes/other.md";
    if (field === "source") changed.source.sha256 = "b".repeat(64);
    if (field === "createdAt") changed.createdAt = "2026-10-23T00:00:00.000Z";
    expect(changed.revision).toBe(original.revision);
    expect(await projectionBookHash(original)).not.toBe(await projectionBookHash(changed));
  });
  it.each(["free area\n", "free area\r\n", "unit A\nunit B\n", "unit B\nunit A\n"])("hashes every raw byte of %j", async raw => {
    expect(await projectionNoteHash(bytes(raw))).toBe(`sha256:${Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(raw)))).map(byte => byte.toString(16).padStart(2, "0")).join("")}`);
    expect(await projectionNoteHash(bytes(raw))).not.toBe(await projectionNoteHash(bytes(raw + "\n")));
  });
  it("does not normalize CRLF or discard free bytes even when managed units are unchanged", async () => {
    const hashes = await Promise.all(["owned\n", "owned\r\n", "owned\n\n# Free\n"].map(text => projectionNoteHash(bytes(text))));
    expect(new Set(hashes).size).toBe(3);
  });
  it("captures a detached validated document rather than hashing later mutable port data", () => {
    const raw = structuredClone(input), captured = captureCoverageBook(raw)!;
    raw.metadata.title = "later"; expect(captured.metadata.title).toBe("Title");
    expect(captureCoverageBook({ ...input, source: { ...input.source, byteSize: -1 } })).toBeUndefined();
  });
  it("validates optional projection identity and binding strictly", () => {
    const projection = { book: book(), entries: [], markdownStatus: "available", diagnostics: [], coverage: coverage() };
    expect(validateReaderBookProjection(projection)).toBeNull();
    for (const invalid of [{ ...coverage(), bookId: otherId }, { ...coverage(), notePath: "ob-ebook/notes/other.md" }, { ...coverage(), kind: "future-version" }]) {
      expect(validateReaderBookProjection({ ...projection, coverage: invalid })).toMatchObject({ code: "security-rejected" });
    }
    expect(validateReaderBookProjection({ ...projection, markdownStatus: "missing" })).toMatchObject({ code: "security-rejected" });
  });
  it("rejects unknown, non-JSON and accessor evidence without invoking it", () => {
    expect(isProjectionCoverageV1({ ...coverage(), extra: true })).toBe(false);
    expect(isProjectionCoverageV1({ ...coverage(), noteHash: () => undefined })).toBe(false);
    let invoked = false; const value = { ...coverage() };
    Object.defineProperty(value, "noteHash", { enumerable: true, get() { invoked = true; return coverage().noteHash; } });
    expect(isProjectionCoverageV1(value)).toBe(false); expect(invoked).toBe(false);
    expect(sameProjectionCoverage(coverage(), coverage())).toBe(true);
    expect(sameProjectionCoverage(undefined, undefined)).toBe(false);
    expect(sameProjectionCoverage(coverage(), { ...coverage(), workspaceId: "other" })).toBe(false);
  });
});
