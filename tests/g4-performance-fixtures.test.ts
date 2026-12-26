import { describe, expect, it, vi } from "vitest";
import { decodeEpubLocatorV3, validateBookDocumentV3 } from "../src/data/v3-models";
import { V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import {
  createG4PerformanceFixture,
  G4_PERFORMANCE_PROFILES,
  selectG4PerformanceBooks,
  type G4PerformanceFixtureSpec,
} from "./helpers/g4-performance-fixtures";
import { g4FixtureContext, g4FixturePorts } from "./helpers/g4-runtime-fixtures";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const writeMethods = new Set(["mkdir", "create", "write", "activate", "rename", "delete", "cleanup"]);

function restoredVault(files: readonly { path: string; bytes: Uint8Array }[]): G3MemoryVault {
  const vault = new G3MemoryVault();
  for (const { path, bytes } of files) {
    vault.files.set(path, Uint8Array.from(bytes));
    let parent = path.slice(0, path.lastIndexOf("/"));
    while (parent) {
      vault.dirs.add(parent);
      parent = parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) : "";
    }
  }
  return vault;
}

describe("G4 performance raw-byte fixtures", () => {
  it("exports a detached, service-generated input that initializes and queries without writes", async () => {
    const spec: G4PerformanceFixtureSpec = { paragraphs: 8, annotations: 4, noteBytes: 1024, freeAreaBytes: 512 };
    const fixture = await createG4PerformanceFixture(spec);
    const originalFiles = new Map(fixture.files.map(({ path, bytes }) => [path, Uint8Array.from(bytes)]));
    const originalSnapshot = [...originalFiles].map(([path, bytes]) => ({ path, bytes: Array.from(bytes) }));
    const vault = restoredVault(fixture.files);
    const ports = g4FixturePorts(vault);
    const context = g4FixtureContext(fixture.bookId);

    try {
      expect(Object.keys(fixture).sort()).toEqual(["annotationId", "book", "bookId", "files", "notePath", "otherBookId", "stats"].sort());
      expect(() => JSON.stringify(fixture)).not.toThrow();
      expect(fixture.files.every(({ path }) => path.startsWith(`${V3_ROOT}/`))).toBe(true);
      expect(fixture.stats).toMatchObject({ paragraphs: spec.paragraphs, annotations: spec.annotations,
        userMarkdownBytes: spec.noteBytes, freeAreaBytes: spec.freeAreaBytes });
      expect(fixture.stats.totalBytes).toBe(fixture.files.reduce((total, file) => total + file.bytes.byteLength, 0));

      const initialized = await ports.service.initialize(g4FixtureContext());
      expect(initialized.ok).toBe(true);
      const queried = await ports.service.queryBook!(fixture.bookId, context);
      expect(queried.ok).toBe(true);
      const read = await ports.store.readBook(fixture.bookId, context);
      expect(read.ok).toBe(true);
      if (!read.ok) throw new Error(JSON.stringify(read));
      const book = validateBookDocumentV3(read.value);
      expect(book.ok).toBe(true);
      if (!book.ok) throw new Error(JSON.stringify(book.issues));
      expect(book.value).toEqual(fixture.book);
      expect(book.value.annotations).toHaveLength(spec.annotations);
      expect(new Set(book.value.annotations.map((annotation) => annotation.excerpt))).toEqual(new Set(
        Array.from({ length: spec.annotations }, (_, index) => `G4 passage 1-${index}.`),
      ));
      const locators = book.value.annotations.map((annotation) => {
        const decoded = decodeEpubLocatorV3(annotation.locator);
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) throw new Error(JSON.stringify(decoded.issues));
        expect(decoded.value.payload.quote.exact).toBe(annotation.excerpt);
        return JSON.stringify(decoded.value);
      });
      expect(new Set(locators).size).toBe(spec.annotations);

      const other = await ports.store.readBook(fixture.otherBookId, g4FixtureContext(fixture.otherBookId));
      expect(other.ok).toBe(true);
      if (!other.ok) throw new Error(JSON.stringify(other));
      const checkedOther = validateBookDocumentV3(other.value);
      expect(checkedOther.ok).toBe(true);
      if (!checkedOther.ok) throw new Error(JSON.stringify(checkedOther.issues));
      expect(book.value.bookId).not.toBe(checkedOther.value.bookId);
      expect(book.value.metadata.title).toBe(checkedOther.value.metadata.title);

      const aggregate = await ports.notes.load(fixture.bookId, context);
      expect(aggregate.ok).toBe(true);
      if (!aggregate.ok) throw new Error(JSON.stringify(aggregate));
      const unit = aggregate.value.units.find((candidate) => candidate.annotationId === fixture.annotationId);
      expect(unit?.noteMarkdown).toContain("G4 性能札记 🚀");
      expect(unit?.noteMarkdown).toContain("```text\n");
      expect(unit?.noteMarkdown?.endsWith("\n```")).toBe(true);
      expect(encoder.encode(unit?.noteMarkdown ?? "").byteLength).toBe(fixture.stats.userMarkdownBytes);

      const rawNote = vault.files.get(fixture.notePath);
      expect(rawNote).toBeDefined();
      expect(rawNote?.byteLength).toBe(fixture.stats.noteBytes);
      const markdown = decoder.decode(rawNote);
      expect(markdown).toContain("G4 user free area");
      expect(markdown).toContain("Do not rewrite 用户自由区.");
      const freeAreaStart = markdown.lastIndexOf("\n# G4 performance free area 用户区 📚\n");
      expect(freeAreaStart).toBeGreaterThanOrEqual(0);
      expect(encoder.encode(markdown.slice(freeAreaStart)).byteLength).toBe(fixture.stats.freeAreaBytes);

      const activeSource = vault.files.get(`${V3_ROOT}/${book.value.source.path}`);
      expect(activeSource).toBeDefined();
      expect(activeSource?.byteLength).toBe(fixture.stats.sourceBytes);
      for (const { path, bytes } of originalSnapshot) {
        expect(Array.from(fixture.files.find((file) => file.path === path)!.bytes)).toEqual(bytes);
        expect(Array.from(vault.files.get(path) ?? [])).toEqual(bytes);
      }
      expect(vault.calls.filter((call) => writeMethods.has(call.method))).toEqual([]);
    } finally {
      const dispose = ports.service.dispose;
      if (typeof dispose !== "function") throw new Error("fixture service disposal is unavailable");
      dispose.call(ports.service);
    }
  });

  it("varies only the synthetic book count and preserves read-only initialization and listing", async () => {
    const fixture = await createG4PerformanceFixture({ paragraphs: 8, annotations: 4, noteBytes: 1024, freeAreaBytes: 512 }, 5);
    const vault = restoredVault(fixture.files), ports = g4FixturePorts(vault);
    const books = fixture.files.filter(({ path }) => /^ob-ebook\/workspace\/books\/[^/]+\.json$/.test(path))
      .map(({ bytes }) => JSON.parse(decoder.decode(bytes)));
    try {
      expect(books).toHaveLength(5);
      expect(new Set(books.map((book) => book.bookId)).size).toBe(5);
      expect(new Set(books.map((book) => book.source.sha256)).size).toBe(5);
      expect(new Set(books.map((book) => book.metadata.title)).size).toBe(1);
      expect(fixture.stats.bookCount).toBe(5);
      expect(fixture.stats.fileCount).toBe(fixture.files.length);
      for (const book of books) {
        expect(validateBookDocumentV3(book).ok).toBe(true);
        expect(fixture.files.some(({ path }) => path === `${V3_ROOT}/${book.source.path}`)).toBe(true);
        // Normal import does not materialize an empty Markdown file for an unannotated book.
        expect(fixture.files.some(({ path }) => path === `${V3_ROOT}/${book.note.path}`)).toBe(book.bookId === fixture.bookId);
        expect(book.annotations).toHaveLength(book.bookId === fixture.bookId ? 4 : 0);
      }
      const before = [...vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
      expect((await ports.service.initialize(g4FixtureContext())).ok).toBe(true);
      const listed = await ports.service.listBooks(g4FixtureContext());
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error(JSON.stringify(listed));
      expect(listed.value).toHaveLength(5);
      expect([...vault.files].map(([path, bytes]) => [path, Array.from(bytes)])).toEqual(before);
      expect(vault.calls.filter((call) => writeMethods.has(call.method))).toEqual([]);
    } finally { ports.service.dispose?.(); }
  });

  it("exports a smaller legal corpus without changing any common bytes or retaining excluded books", async () => {
    const corpus = await createG4PerformanceFixture({ paragraphs: 8, annotations: 4, noteBytes: 1024, freeAreaBytes: 512 }, 5);
    const before = corpus.files.map(({ path, bytes }) => [path, Array.from(bytes)]);
    const smaller = selectG4PerformanceBooks(corpus, 2), vault = restoredVault(smaller.files), ports = g4FixturePorts(vault);
    try {
      expect(smaller.bookId).toBe(corpus.bookId); expect(smaller.otherBookId).toBe(corpus.otherBookId);
      expect(smaller.stats.bookCount).toBe(2); expect(smaller.stats.fileCount).toBe(smaller.files.length);
      expect(smaller.stats.totalBytes).toBe(smaller.files.reduce((total, file) => total + file.bytes.length, 0));
      expect(smaller.files.length).toBeLessThan(corpus.files.length);
      for (const file of smaller.files) {
        const original = corpus.files.find(({ path }) => path === file.path)!;
        expect(file.bytes).toEqual(original.bytes); expect(file.bytes).not.toBe(original.bytes);
      }
      expect(corpus.files.map(({ path, bytes }) => [path, Array.from(bytes)])).toEqual(before);
      expect((await ports.service.initialize(g4FixtureContext())).ok).toBe(true);
      const listed = await ports.service.listBooks(g4FixtureContext());
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error(JSON.stringify(listed));
      expect(listed.value.map((book) => book.bookId).sort()).toEqual([corpus.bookId, corpus.otherBookId].sort());
      expect(vault.calls.filter((call) => writeMethods.has(call.method))).toEqual([]);
      for (const count of [1, 6, 2.5, NaN]) expect(() => selectG4PerformanceBooks(corpus, count)).toThrow("book count");
    } finally { ports.service.dispose?.(); }
  });

  it("rejects unsupported book counts before generating identities", async () => {
    const uuid = vi.spyOn(globalThis.crypto, "randomUUID");
    try {
      for (const count of [0, 1, 101, 2.5, NaN, Infinity]) {
        await expect(createG4PerformanceFixture(G4_PERFORMANCE_PROFILES.ordinary, count)).rejects.toThrow("book count");
      }
      expect(uuid).not.toHaveBeenCalled();
    } finally { uuid.mockRestore(); }
  });

  it("keeps the ordinary and large profiles fixed and rejects bad inputs before generation", async () => {
    expect(G4_PERFORMANCE_PROFILES).toEqual({
      ordinary: { paragraphs: 24, annotations: 8, noteBytes: 4096, freeAreaBytes: 4096 },
      large: { paragraphs: 5000, annotations: 64, noteBytes: 262144, freeAreaBytes: 131072 },
    });
    const base: G4PerformanceFixtureSpec = { paragraphs: 8, annotations: 4, noteBytes: 1024, freeAreaBytes: 512 };
    const invalid: unknown[] = [
      { ...base, paragraphs: 1 },
      { ...base, paragraphs: 10001 },
      { ...base, paragraphs: 2.5 },
      { ...base, annotations: 0 },
      { ...base, paragraphs: 2, annotations: 3 },
      { ...base, paragraphs: 1000, annotations: 257 },
      { ...base, noteBytes: 0 },
      { ...base, noteBytes: 2 * 1024 * 1024 + 1 },
      { ...base, noteBytes: 1024.5 },
      { ...base, freeAreaBytes: 1 },
      { ...base, freeAreaBytes: 2 * 1024 * 1024 + 1 },
      { paragraphs: base.paragraphs, annotations: base.annotations, noteBytes: base.noteBytes },
      { ...base, unexpected: true },
    ];
    const uuid = vi.spyOn(globalThis.crypto, "randomUUID");
    try {
      for (const input of invalid) {
        await expect(createG4PerformanceFixture(input as G4PerformanceFixtureSpec)).rejects.toThrow("invalid G4 performance fixture spec");
      }
      expect(uuid).not.toHaveBeenCalled();
    } finally {
      uuid.mockRestore();
    }
  });
});
