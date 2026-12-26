import { describe, expect, it } from "vitest";
import {
  decodeEpubLocatorV3,
  encodeEpubLocatorV3,
  validateBookDocumentTransitionV3,
  validateBookDocumentV3,
  validateReadingStateV3,
  validateTombstoneStatusTransitionV3,
  validateWorkspaceMarkerV3,
} from "../src/data/v3-models";

describe("EPUB domain and flat locator codec", () => {
  const locator = () => ({ kind: "epub-text" as const, payload: {
    href: "OPS/chapter%20one.xhtml",
    range: { unit: "utf16" as const, start: 0, end: 5 },
    quote: { normalization: "safe-content-utf16-v1" as const, exact: "Hello", prefix: "", suffix: "\n" },
    cfi: "opaque-cfi", sectionFingerprint: "opaque-section-hint",
  } });

  it("stores selector fields flat and round-trips opaque hints without interpretation", () => {
    const domain = locator();
    const stored = encodeEpubLocatorV3(domain);
    expect(stored.ok).toBe(true);
    if (!stored.ok) throw new Error("codec fixture failed");
    expect(stored.value).toEqual({ kind: "epub-text", ...domain.payload });
    expect(stored.value).not.toHaveProperty("payload");
    expect(decodeEpubLocatorV3(JSON.parse(JSON.stringify(stored.value)))).toEqual({ ok: true, value: domain, issues: [] });
  });

  it("copies nested selector records instead of retaining caller aliases", () => {
    const domain = locator();
    const stored = encodeEpubLocatorV3(domain);
    if (!stored.ok) throw new Error("codec fixture failed");
    domain.payload.range.start = 1;
    domain.payload.quote.exact = "Later";
    expect(stored.value.range.start).toBe(0);
    expect(stored.value.quote.exact).toBe("Hello");
    const decoded = decodeEpubLocatorV3(stored.value);
    if (!decoded.ok) throw new Error("codec fixture failed");
    stored.value.quote.exact = "Other";
    expect(decoded.value.payload.quote.exact).toBe("Hello");
  });

  it("retains point selector syntax without manufacturing Source or image proof", () => {
    const domain = locator();
    domain.payload.range.end = 0;
    domain.payload.quote.exact = "";
    domain.payload.quote.suffix = "";
    const stored = encodeEpubLocatorV3(domain);
    if (!stored.ok) throw new Error("point codec fixture failed");
    expect(decodeEpubLocatorV3(stored.value)).toEqual({ ok: true, value: domain, issues: [] });
  });

  it("rejects the wrong envelope in either direction", () => {
    expect(decodeEpubLocatorV3(locator()).ok).toBe(false);
    expect(encodeEpubLocatorV3({ kind: "epub-text", ...locator().payload }).ok).toBe(false);
    expect(decodeEpubLocatorV3({ kind: "pdf", page: 0 }).ok).toBe(false);
  });

  it.each([
    { sourceId: "book-1" }, { generation: 1 }, { purpose: "resume" }, { workspaceId: "workspace-1" },
  ])("refuses runtime provenance rather than persisting it: %j", (extra) => {
    const domain = locator();
    expect(encodeEpubLocatorV3({ ...domain, payload: { ...domain.payload, ...extra } }).ok).toBe(false);
    expect(decodeEpubLocatorV3({ kind: "epub-text", ...domain.payload, ...extra }).ok).toBe(false);
  });

  it.each([
    { href: "OPS/chapter one.xhtml" },
    { href: "../chapter.xhtml" },
    { range: { unit: "utf8", start: 0, end: 5 } },
    { range: { unit: "utf16", start: -1, end: 4 } },
    { quote: { normalization: "text-v1", exact: "Hello", prefix: "", suffix: "" } },
    { quote: { normalization: "safe-content-utf16-v1", exact: "wrong length", prefix: "", suffix: "" } },
  ])("rejects non-conforming selectors without repair: %j", (extra) => {
    expect(decodeEpubLocatorV3({ kind: "epub-text", ...locator().payload, ...extra }).ok).toBe(false);
  });

  it("does not evaluate accessor input", () => {
    const stored = { kind: "epub-text", ...locator().payload };
    Object.defineProperty(stored, "href", { enumerable: true, get: () => { throw new Error("must not read getter"); } });
    expect(decodeEpubLocatorV3(stored).ok).toBe(false);
  });
});

const timestamp = "2026-09-23T12:34:56.000Z";
const sourceHash = "e17a656acbc39748541a4a5bfafd0a9ea877842bdaa579fae8cf691ff7957cb4";
const entryHash = `sha256:${"a".repeat(64)}`;

function annotation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    annotationId: "annotation-1",
    type: "highlight",
    color: "yellow",
    locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} },
    sectionPath: ["Chapter 1"],
    excerpt: "Selected text",
    projectionState: "consistent",
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function tombstone(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    annotationId: "annotation-1",
    status: "pending",
    expectedEntryHash: entryHash,
    createdAt: timestamp,
    ...overrides,
  };
}

function workspaceMarker(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "ob-ebook-workspace",
    dataModel: "ob-ebook-v3",
    schemaVersion: 1,
    workspaceId: "workspace-independent",
    createdAt: timestamp,
    ...overrides,
  };
}

function bookDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "ob-ebook-book",
    schemaVersion: 1,
    bookId: "opaque-book-id",
    revision: 0,
    metadata: {
      title: "Display title unrelated to identity",
      authors: ["An Author"],
      format: "epub",
    },
    source: {
      path: "library/a-completely-different-name.epub",
      sha256: sourceHash,
      byteSize: 42,
    },
    note: {
      path: "notes/a-planned-note.md",
      format: "reading-notes-v3",
    },
    annotations: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function readingState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "ob-ebook-reading-state",
    schemaVersion: 1,
    bookId: "unrelated-book-id",
    revision: 0,
    ...overrides,
  };
}

describe("V3 model validators", () => {
  it("accepts a marker schema 1 with an opaque workspace ID", () => {
    expect(validateWorkspaceMarkerV3(workspaceMarker())).toMatchObject({ ok: true });
    expect(validateWorkspaceMarkerV3(workspaceMarker({ workspaceId: "../unsafe" }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "workspaceId", code: "invalid-id" })],
    });
    expect(validateWorkspaceMarkerV3(workspaceMarker({ books: [] }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "books" })],
    });
  });

  it.each([[2, "paired-v1"], [3, "markdown-id-v1"]] as const)("accepts only the declared ownership of marker schema %i", (schemaVersion, bookNoteOwnership) => {
    const value = workspaceMarker({ schemaVersion, bookNoteOwnership });
    expect(validateWorkspaceMarkerV3(value)).toMatchObject({ ok: true, value });
    expect(validateWorkspaceMarkerV3(workspaceMarker({ schemaVersion }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "bookNoteOwnership", code: "unsupported" })],
    });
    expect(validateWorkspaceMarkerV3(workspaceMarker({ schemaVersion, bookNoteOwnership: schemaVersion === 2 ? "markdown-id-v1" : "paired-v1" }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "bookNoteOwnership", code: "unsupported" })],
    });
    expect(validateWorkspaceMarkerV3(workspaceMarker({ bookNoteOwnership }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "bookNoteOwnership", code: "invalid-field" })],
    });
  });

  it("rejects unknown schema versions for all three models", () => {
    expect(validateWorkspaceMarkerV3(workspaceMarker({ schemaVersion: 4 }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "schemaVersion", code: "unsupported" })],
    });
    expect(validateBookDocumentV3(bookDocument({ schemaVersion: 3 }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "schemaVersion", code: "unsupported" })],
    });
    expect(validateReadingStateV3(readingState({ schemaVersion: 2 }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "schemaVersion", code: "unsupported" })],
    });
  });

  it("accepts the initial EPUB BookDocument and preserves safe same-version fields", () => {
    const value = bookDocument({
      extensionData: { origin: "importer", flags: ["safe", 1] },
    });
    const result = validateBookDocumentV3(value);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toBe(value);
    expect(result.value.extensionData).toEqual({ origin: "importer", flags: ["safe", 1] });
    expect(result.value.annotations).toEqual([]);
    expect(result.value.source).not.toHaveProperty("contentFingerprint");
    expect(result.value.note.path).toBe("notes/a-planned-note.md");
  });

  it("accepts only valid stable IDs without binding them to title, path, or hash", () => {
    expect(validateBookDocumentV3(bookDocument({ bookId: "opaque-9_Z" })).ok).toBe(true);
    expect(validateWorkspaceMarkerV3(workspaceMarker({ workspaceId: "another-opaque-id" })).ok).toBe(true);
    expect(validateReadingStateV3(readingState({ bookId: "a-different-opaque-id" })).ok).toBe(true);

    expect(validateBookDocumentV3(bookDocument({ bookId: "../book" }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "bookId", code: "invalid-id" })],
    });
    expect(validateReadingStateV3(readingState({ bookId: "x".repeat(129) }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "bookId", code: "invalid-id" })],
    });
  });

  it.each(["fb2", "pdf", "docx"])("rejects non-EPUB BookDocument format %s", (format) => {
    const value = bookDocument({
      metadata: { title: "A book", authors: [], format },
    });
    expect(validateBookDocumentV3(value)).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "metadata.format", code: "invalid-format" })],
    });
  });

  it("validates source SHA-256 and byte size", () => {
    expect(validateBookDocumentV3(bookDocument()).ok).toBe(true);
    expect(validateBookDocumentV3(bookDocument({
      source: { path: "library/book.epub", sha256: "a".repeat(64).toUpperCase(), byteSize: 0 },
    })).ok).toBe(true);

    for (const sha256 of ["sha256:test", "a".repeat(63), "g".repeat(64)]) {
      const result = validateBookDocumentV3(bookDocument({
        source: { path: "library/book.epub", sha256, byteSize: 1 },
      }));
      expect(result).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([expect.objectContaining({ path: "source.sha256" })]),
      });
    }

    for (const byteSize of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "42"]) {
      const result = validateBookDocumentV3(bookDocument({
        source: { path: "library/book.epub", sha256: sourceHash, byteSize },
      }));
      expect(result).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([expect.objectContaining({ path: "source.byteSize" })]),
      });
    }
  });

  it("validates required UTC timestamps and rejects invalid calendar values", () => {
    expect(validateWorkspaceMarkerV3(workspaceMarker({ createdAt: "2026-09-23T12:34:56Z" })).ok).toBe(true);
    expect(validateBookDocumentV3(bookDocument()).ok).toBe(true);

    expect(validateWorkspaceMarkerV3(workspaceMarker({ createdAt: "2026-09-23T12:34:56+00:00" }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "createdAt" })],
    });
    expect(validateBookDocumentV3(bookDocument({ createdAt: "2026-02-30T12:34:56.000Z" }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "createdAt" })],
    });
    expect(validateBookDocumentV3(bookDocument({ updatedAt: "not-a-timestamp" }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "updatedAt" })],
    });
  });

  it.each([
    ["library/../outside.epub", "notes/planned.md"],
    ["/library/book.epub", "notes/planned.md"],
    ["library\\book.epub", "notes/planned.md"],
    ["other/book.epub", "notes/planned.md"],
    ["library/book.pdf", "notes/planned.md"],
    ["library/book.epub", "notes/../../outside.md"],
    ["library/book.epub", "workspace/books/book.md"],
    ["library/book.epub", "notes/book.txt"],
  ])("rejects unsafe or out-of-scope source/note paths", (sourcePath, notePath) => {
    const result = validateBookDocumentV3(bookDocument({
      source: { path: sourcePath, sha256: sourceHash, byteSize: 1 },
      note: { path: notePath, format: "reading-notes-v3" },
    }));
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.path === "source.path" || issue.path === "note.path")).toBe(true);
    }
  });

  it("accepts the approved empty bookmark list but still rejects undecided source fingerprints", () => {
    expect(validateBookDocumentV3(bookDocument({ bookmarks: [] })).ok).toBe(true);
    expect(validateBookDocumentV3(bookDocument({
      source: { path: "library/book.epub", sha256: sourceHash, byteSize: 1, contentFingerprint: "placeholder" },
    }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "source.contentFingerprint", code: "unsupported" })],
    });
  });

  it("keeps G2's empty annotations and missing tombstones without inventing a migration", () => {
    const document = bookDocument();
    expect(validateBookDocumentV3(document)).toMatchObject({ ok: true });
    expect(document).not.toHaveProperty("tombstones");
    expect(validateBookDocumentV3(bookDocument({ tombstones: [] })).ok).toBe(true);
    expect(validateBookDocumentV3(bookDocument({ annotations: [{ locator: null }] }))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: "annotations[0].locator" })]),
    });
  });

  it("validates only frozen persisted locator outer branches, not unresolved range/quote/Rect internals", () => {
    for (const locator of [
      { kind: "epub-text", href: "", range: {}, quote: {} },
      { kind: "epub-text", href: "chapter.xhtml", range: [1], quote: "opaque" },
    ]) {
      expect(validateBookDocumentV3(bookDocument({ annotations: [annotation({ locator })] })).ok).toBe(true);
    }
    for (const locator of [
      { kind: "fb2-text", sectionId: "s1", range: {}, quote: {} },
      { kind: "pdf", page: 1, quote: {}, normalizedRects: [{}] },
    ]) {
      expect(validateBookDocumentV3(bookDocument({ annotations: [annotation({ locator })] }))).toMatchObject({
        ok: false, issues: expect.arrayContaining([expect.objectContaining({ path: "annotations[0].locator.kind" })]),
      });
    }
    for (const [locator, path] of [
      [{ kind: "epub-text", payload: {} }, "href"],
      [{ kind: "epub-text", href: "a", range: {} }, "quote"],
      [{ kind: "fb2-text", sectionId: "a", range: null, quote: {} }, "range"],
      [{ kind: "pdf", page: "1" }, "page"],
      [{ kind: "unknown", payload: {} }, "kind"],
    ] as const) {
      const result = validateBookDocumentV3(bookDocument({ annotations: [annotation({ locator })] }));
      expect(result).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([expect.objectContaining({ path: `annotations[0].locator.${path}` })]),
      });
    }
  });

  it("rejects invalid AnnotationV3 fields and duplicate annotation identities", () => {
    const invalid = annotation({
      type: "bookmark", color: "orange", sectionPath: [2], excerpt: null,
      projectionState: "conflict", createdAt: "bad", updatedAt: "bad",
    });
    const result = validateBookDocumentV3(bookDocument({ annotations: [invalid, annotation()] }));
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) {
      for (const path of ["type", "color", "sectionPath", "excerpt", "projectionState", "createdAt", "updatedAt", "annotationId"]) {
        expect(result.issues.some((issue) => issue.path.endsWith(`.${path}`))).toBe(true);
      }
    }
  });

  it("requires unique tombstone IDs and an exactly one consistent annotation for pending", () => {
    expect(validateBookDocumentV3(bookDocument({ annotations: [annotation()], tombstones: [tombstone()] })).ok).toBe(true);
    for (const annotations of [[], [annotation({ projectionState: "pending" })],
      [annotation({ projectionState: "detached" })], [annotation(), annotation()]]) {
      const result = validateBookDocumentV3(bookDocument({ annotations, tombstones: [tombstone()] }));
      expect(result).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([expect.objectContaining({ path: "tombstones[0].annotationId" })]),
      });
    }
    expect(validateBookDocumentV3(bookDocument({ annotations: [annotation()], tombstones: [tombstone(), tombstone()] }))).toMatchObject({
      ok: false, issues: expect.arrayContaining([expect.objectContaining({ path: "tombstones[1].annotationId" })]),
    });
  });

  it("requires finalized tombstones to have no annotation and a later valid UTC timestamp", () => {
    const finalized = tombstone({ status: "finalized", finalizedAt: "2026-09-23T12:34:57Z" });
    expect(validateBookDocumentV3(bookDocument({ tombstones: [finalized] })).ok).toBe(true);
    expect(validateBookDocumentV3(bookDocument({ annotations: [annotation()], tombstones: [finalized] }))).toMatchObject({
      ok: false, issues: expect.arrayContaining([expect.objectContaining({ path: "tombstones[0].annotationId" })]),
    });
    expect(validateBookDocumentV3(bookDocument({ tombstones: [tombstone({ status: "finalized" })] }))).toMatchObject({
      ok: false, issues: expect.arrayContaining([expect.objectContaining({ path: "tombstones[0].finalizedAt" })]),
    });
    for (const finalizedAt of [null, "2026-02-30T12:34:56Z", "2026-09-23T12:34:55Z"]) {
      const result = validateBookDocumentV3(bookDocument({ tombstones: [tombstone({ status: "finalized", finalizedAt })] }));
      expect(result).toMatchObject({
        ok: false, issues: expect.arrayContaining([expect.objectContaining({ path: "tombstones[0].finalizedAt" })]),
      });
    }
  });

  it("fails closed on malformed tombstones, statuses, hashes, and pending finalizedAt", () => {
    for (const [value, path] of [
      [null, "tombstones"],
      [[null], "tombstones[0]"],
      [[tombstone({ annotationId: "../bad" })], "tombstones[0].annotationId"],
      [[tombstone({ expectedEntryHash: `sha256:${"A".repeat(64)}` })], "tombstones[0].expectedEntryHash"],
      [[tombstone({ expectedEntryHash: "a".repeat(64) })], "tombstones[0].expectedEntryHash"],
      [[tombstone({ createdAt: "not-a-date" })], "tombstones[0].createdAt"],
      [[tombstone({ status: "orphan" })], "tombstones[0].status"],
      [[tombstone({ finalizedAt: timestamp })], "tombstones[0].finalizedAt"],
    ] as const) {
      const result = validateBookDocumentV3(bookDocument({ annotations: [annotation()], tombstones: value }));
      expect(result).toMatchObject({ ok: false, issues: expect.arrayContaining([expect.objectContaining({ path })]) });
    }
  });

  it("allows pending→finalized and idempotent status, but not finalized→pending", () => {
    expect(validateTombstoneStatusTransitionV3("pending", "pending").ok).toBe(true);
    expect(validateTombstoneStatusTransitionV3("pending", "finalized").ok).toBe(true);
    expect(validateTombstoneStatusTransitionV3("finalized", "finalized").ok).toBe(true);
    expect(validateTombstoneStatusTransitionV3("finalized", "pending")).toMatchObject({
      ok: false, issues: [expect.objectContaining({ path: "status" })],
    });
    expect(validateTombstoneStatusTransitionV3("unknown", "pending").ok).toBe(false);
    expect(validateTombstoneStatusTransitionV3("pending", "unknown").ok).toBe(false);
  });

  it("accepts G2 updates and the frozen pending→finalized lifecycle across revisions", () => {
    const initial = bookDocument();
    expect(validateBookDocumentTransitionV3(initial, bookDocument({ revision: 1 })).ok).toBe(true);
    const pending = bookDocument({ annotations: [annotation()], tombstones: [tombstone()] });
    const finalized = bookDocument({ revision: 1, tombstones: [tombstone({
      status: "finalized", finalizedAt: "2026-09-23T12:34:57Z",
    })] });
    expect(validateBookDocumentTransitionV3(pending, bookDocument({
      revision: 1, annotations: [annotation()], tombstones: [tombstone()],
    })).ok).toBe(true);
    expect(validateBookDocumentTransitionV3(pending, finalized).ok).toBe(true);
    expect(validateBookDocumentTransitionV3(finalized, bookDocument({
      revision: 2, tombstones: finalized.tombstones,
    })).ok).toBe(true);
  });

  it("freezes an Annotation during pending deletion without depending on JSON object key order", () => {
    const initialAnnotation = annotation({ extensionData: { first: 1, nested: { left: "a", right: "b" } } });
    const before = bookDocument({ annotations: [initialAnnotation], tombstones: [tombstone()] });
    const reordered = Object.fromEntries(Object.entries(initialAnnotation).reverse());
    reordered.locator = { quote: {}, range: {}, href: "chapter.xhtml", kind: "epub-text" };
    reordered.extensionData = { nested: { right: "b", left: "a" }, first: 1 };
    expect(validateBookDocumentTransitionV3(before, bookDocument({
      revision: 1, annotations: [reordered], tombstones: [tombstone()],
    })).ok).toBe(true);
    for (const altered of [
      annotation({ color: "green", extensionData: initialAnnotation.extensionData }),
      annotation({ locator: { kind: "epub-text", href: "different.xhtml", range: {}, quote: {} }, extensionData: initialAnnotation.extensionData }),
      annotation({ excerpt: "Different text", extensionData: initialAnnotation.extensionData }),
      annotation({ extensionData: { first: 1, nested: { left: "changed", right: "b" } } }),
    ]) {
      expect(validateBookDocumentTransitionV3(before, bookDocument({
        revision: 1, annotations: [altered], tombstones: [tombstone()],
      }))).toMatchObject({
        ok: false, issues: expect.arrayContaining([expect.objectContaining({ path: "annotations" })]),
      });
    }
    expect(validateBookDocumentTransitionV3(before, bookDocument({ revision: 1, tombstones: [tombstone({
      status: "finalized", finalizedAt: "2026-09-23T12:34:57Z",
    })] })).ok).toBe(true);
  });

  it("rejects dropped, rewritten, newly finalized or resurrected tombstones", () => {
    const pending = bookDocument({ annotations: [annotation()], tombstones: [tombstone()] });
    const finalized = bookDocument({ revision: 1, tombstones: [tombstone({
      status: "finalized", finalizedAt: "2026-09-23T12:34:57Z",
    })] });
    for (const [before, after, path] of [
      [bookDocument({ annotations: [annotation()] }), bookDocument({ revision: 1 }), "annotations[0].annotationId"],
      [pending, bookDocument({ revision: 1, annotations: [annotation()] }), "tombstones[0].annotationId"],
      [pending, bookDocument({ revision: 1, annotations: [annotation()], tombstones: [tombstone({ expectedEntryHash: `sha256:${"b".repeat(64)}` })] }), "tombstones[0].expectedEntryHash"],
      [pending, bookDocument({ revision: 1, annotations: [annotation()], tombstones: [tombstone({ createdAt: "2026-09-23T12:34:55Z" })] }), "tombstones[0].createdAt"],
      [bookDocument(), bookDocument({ revision: 1, tombstones: [tombstone({ status: "finalized", finalizedAt: timestamp })] }), "tombstones[0].status"],
      [finalized, bookDocument({ revision: 2 }), "tombstones[0].annotationId"],
      [finalized, bookDocument({ revision: 2, annotations: [annotation()], tombstones: [tombstone()] }), "tombstones[0].status"],
      [finalized, bookDocument({ revision: 2, tombstones: [tombstone({ status: "finalized", finalizedAt: "2026-09-23T12:34:58Z" })] }), "tombstones[0].finalizedAt"],
      [pending, bookDocument({ revision: 1, annotations: [annotation({ annotationId: "another" })], tombstones: [tombstone({ annotationId: "another" })] }), "tombstones[0].annotationId"],
    ] as const) {
      const result = validateBookDocumentTransitionV3(before, after);
      expect(result).toMatchObject({ ok: false, issues: expect.arrayContaining([expect.objectContaining({ path })]) });
    }
  });

  it("accepts an initial no-resume ReadingState and rejects an invalid empty resume", () => {
    expect(validateReadingStateV3(readingState())).toMatchObject({ ok: true });
    expect(validateReadingStateV3(readingState({ resume: {} }))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: "resume.locator", code: "invalid-locator" })]),
    });
    expect(validateReadingStateV3(readingState({ portableView: { readingMode: "scroll" } })).ok).toBe(true);
    expect(validateReadingStateV3(readingState({ portableView: { theme: "dark" } }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "portableView.theme" })],
    });
    expect(validateReadingStateV3(readingState({ lastOpenedAt: "invalid" }))).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ path: "lastOpenedAt" })],
    });
  });
});

const storedResume = () => ({ locator: { kind: "epub-text", href: "OPS/chapter.xhtml",
  range: { unit: "utf16", start: 1, end: 3 },
  quote: { normalization: "safe-content-utf16-v1", exact: "书页", prefix: "", suffix: "" },
  cfi: "opaque", sectionFingerprint: "hint-only" }, progress: 0.5, updatedAt: timestamp, deviceId: "device-1" });

describe("schema-1 EPUB ReadingState resume", () => {
  it.each([0, 0.5, 1])("accepts flat selector resume with progress %s without changing schema or dropping hints", (progress) => {
    const value = readingState({ resume: { ...storedResume(), progress }, portableView: { readingMode: "paged" }, lastOpenedAt: timestamp });
    const checked = validateReadingStateV3(value);
    expect(checked).toMatchObject({ ok: true, value });
    expect(value).not.toHaveProperty("resume.locator.payload");
  });
  it("accepts image-only point syntax without claiming an exact publication position", () => {
    const resume = storedResume(); resume.locator.range = { unit: "utf16", start: 0, end: 0 }; resume.locator.quote.exact = "";
    expect(validateReadingStateV3(readingState({ resume })).ok).toBe(true);
  });
  it.each([
    { progress: -0.1 }, { progress: 1.1 }, { progress: NaN }, { progress: Infinity }, { progress: "0.5" },
    { updatedAt: "2026-02-30T00:00:00Z" }, { updatedAt: "2026-09-23T12:34:56+00:00" }, { updatedAt: "invalid" },
    { deviceId: "../device" }, { deviceId: "" }, { page: 3 }, { generation: 1 },
    { locator: { kind: "epub-text", payload: {} } }, { locator: { kind: "pdf", page: 0 } },
    { locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} } },
  ])("rejects invalid resume without repair: %j", (extra) => {
    expect(validateReadingStateV3(readingState({ resume: { ...storedResume(), ...extra } })).ok).toBe(false);
  });
  it.each([{ schemaVersion: 99 }, { bookId: "../book" }, { extra: "unknown" }, { portableView: { page: 4 } }])("retains read-only rejection policy: %j", (extra) => {
    expect(validateReadingStateV3(readingState({ resume: storedResume(), ...extra })).ok).toBe(false);
  });
  it("refuses nested getters/prototypes without evaluating accessors", () => {
    const resume = storedResume();
    Object.defineProperty(resume.locator, "href", { enumerable: true, get: () => { throw new Error("getter evaluated"); } });
    expect(validateReadingStateV3(readingState({ resume })).ok).toBe(false);
    expect(validateReadingStateV3(readingState({ resume: Object.assign(Object.create({ external: true }), storedResume()) })).ok).toBe(false);
  });
});


describe("BM approved bookmark wire", () => {
  const bookmark = () => ({ bookmarkId: "bookmark-1", createdAt: timestamp, locator: { kind: "epub-text", href: "chapter.xhtml",
    range: { unit: "utf16", start: 4, end: 4 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "Text", suffix: " next" } } });
  it.each([{ bookmarks: [] }, { bookmarks: [bookmark()] }])("accepts approved optional bookmarks without modifying document: %j", ({ bookmarks }) => {
    const document = bookDocument({ bookmarks }); const before = JSON.stringify(document);
    expect(validateBookDocumentV3(document).ok).toBe(true); expect(JSON.stringify(document)).toBe(before);
  });
  it("does not synthesize bookmarks when the field is absent", () => {
    const document = bookDocument(); expect(validateBookDocumentV3(document).ok).toBe(true); expect(document).not.toHaveProperty("bookmarks");
  });
  it.each(["duplicate", "range", "unsafe", "extra", "bad-time", "layout", "missing-id", "getter"])("rejects %s bookmarks", (fault) => {
    const first = bookmark(); let bookmarks: unknown = [first];
    if (fault === "duplicate") bookmarks = [first, bookmark()];
    if (fault === "range") { first.locator.range.end = 5; first.locator.quote.exact = "x"; }
    if (fault === "unsafe") first.locator.href = "../escape.xhtml";
    if (fault === "extra") bookmarks = [{ ...first, note: "not in the approved wire" }];
    if (fault === "bad-time") first.createdAt = "2026-02-30T00:00:00Z";
    if (fault === "layout") bookmarks = [{ ...first, locator: { kind: "pdf", page: 1 } }];
    if (fault === "missing-id") first.bookmarkId = "";
    if (fault === "getter") Object.defineProperty(first, "bookmarkId", { enumerable: true, get: () => { throw new Error("must not evaluate"); } });
    expect(validateBookDocumentV3(bookDocument({ bookmarks })).ok).toBe(false);
  });
});
