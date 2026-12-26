import contractsSource from "../src/data/contracts.ts?raw";
import readerDataContractsSource from "../src/data/reader-data-contracts.ts?raw";
import { describe, expect, it } from "vitest";
import { createDomainError, okResult, type OperationContext } from "../src/data/contracts";
import {
  type BookNotes,
  type CreateHighlightIntent,
  DEFAULT_HIGHLIGHT_COLOR,
  type BookSnapshot,
  type ReaderDataService,
  type ReadingStateSnapshot,
  type ReconcileReport,
  type WorkspaceSnapshot,
  type WorkspaceStore,
  validateBookDocumentWrite,
  validateBookNoteBinding,
  validateEntryHashPrecondition,
  validateMarkdownPatchCommand,
  validateNewBookInput,
  validateReaderDataCommand,
  validateReadingStateWrite,
  validateReadingStatePatch,
  type ReadingStatePatchPayload,
  validateRevisionPrecondition,
  validateSourceImport,
  readerDataCommandForIntent,
  validateDataOutcome,
  validateG3ReaderIntent,
  validateMarkdownAggregate,
  validateMarkdownPatchReceipt,
  validateSemanticMarkdownPatchCommand,
  validateReconcileReport,
} from "../src/data/reader-data-contracts";

const context: OperationContext = {
  operationId: "data-op",
  generation: 0,
  signal: new AbortController().signal,
};

const input = {
  source: {
    sourceId: "source-1",
    format: "epub" as const,
    relativePath: "library/book.epub",
  },
  metadata: {
    title: "A readable title",
    authors: ["An Author"],
    format: "epub" as const,
  },
};

const readerDataService: ReaderDataService = {
  initialize: async () => okResult("data-op", {} as WorkspaceSnapshot),
  listBooks: async () => okResult("data-op", []),
  importBook: async () => okResult("data-op", { kind: "duplicate-source", existingBookIds: [] }),
  loadBook: async () => okResult("data-op", {} as BookSnapshot),
  loadReadingState: async () => okResult("data-op", { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 } as ReadingStateSnapshot),
  apply: async () => okResult("data-op", { kind: "color-updated", bookId: "book-1", annotationId: "annotation-1", revision: 1, color: "yellow" }),
  saveReadingState: async () => okResult("data-op", { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 } as ReadingStateSnapshot),
  reconcile: async () => okResult("data-op", { kind: "reconciled", bookId: "book-1", diagnostics: [] } as ReconcileReport),
};

const workspaceStore: WorkspaceStore = {
  validateOrInitialize: async () => okResult("data-op", {} as WorkspaceSnapshot),
  scanBookDocuments: async () => okResult("data-op", []),
  readBook: async () => okResult("data-op", {}),
  writeBook: async () => okResult("data-op", {}),
  readState: async () => okResult("data-op", { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 }),
  writeState: async () => okResult("data-op", {}),
  stageSource: async () => okResult("data-op", {}),
};

const bookConstructionSnapshot = {
  kind: "ob-ebook-book", schemaVersion: 1, bookId: "book-1", revision: 0,
  metadata: input.metadata,
  source: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 1 },
  note: { path: "notes/book.md", format: "reading-notes-v3" }, annotations: [],
  createdAt: "2026-10-02T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z",
};

const noteBookId = "12345678-1234-4234-8234-123456789abc";
const noteAnnotationId = "11111111-1234-4234-8234-123456789abc";
const bookNotes: BookNotes = {
  load: async () => okResult("data-op", { bookId: noteBookId, units: [] }),
  patch: async () => okResult("data-op", { bookId: noteBookId, annotationId: noteAnnotationId, operation: "remove-unit",
    previousEntryHash: `sha256:${"a".repeat(64)}`, entryHash: null, removed: true }),
  subscribe: (_bookId, _listener) => () => undefined,
};

describe("typed G3 creation contracts", () => {
  const intent = (): CreateHighlightIntent => ({ kind: "create-highlight", bookId: noteBookId, annotationId: noteAnnotationId,
    expectedRevision: 0, expectedSource: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 12 }, sectionPath: ["Chapter"],
    locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 4 },
      quote: { normalization: "safe-content-utf16-v1", exact: "text", prefix: "", suffix: "" } } } });
  it.each([undefined, "yellow", "green", "blue", "pink"] as const)("converts valid creation color=%s without a user body or persisted source field", (color) => {
    const value = intent(); if (color) value.color = color;
    expect(DEFAULT_HIGHLIGHT_COLOR).toBe("yellow"); expect(validateG3ReaderIntent(value)).toBeNull();
    const command = readerDataCommandForIntent(value);
    expect(validateReaderDataCommand(command)).toBeNull();
    expect(command).toMatchObject({ kind: "create-highlight", bookId: noteBookId, annotationId: noteAnnotationId, payload: { expectedRevision: 0, locator: value.locator } });
    expect(command.payload).not.toHaveProperty("userMarkdown"); expect(command.payload).not.toHaveProperty("excerpt");
  });
  it.each(["point", "blank", "unsafe", "bad-uuid", "bad-revision", "bad-color", "unknown", "source-extra", "source-path", "source-hash", "source-size", "section", "getter"])("rejects %s creation DTO", (problem) => {
    const value = intent(); let invalid: unknown = value;
    if (problem === "point") { value.locator.payload.range.end = 0; value.locator.payload.quote.exact = ""; }
    if (problem === "blank") value.locator.payload.quote.exact = "    ";
    if (problem === "unsafe") value.locator.payload.href = "../chapter.xhtml";
    if (problem === "bad-uuid") value.annotationId = "not-a-uuid";
    if (problem === "bad-revision") value.expectedRevision = -1;
    if (problem === "bad-color") invalid = { ...value, color: "red" };
    if (problem === "unknown") invalid = { ...value, userMarkdown: "no attached note at creation" };
    if (problem === "source-extra") invalid = { ...value, expectedSource: { ...value.expectedSource, verified: true } };
    if (problem === "source-path") value.expectedSource.path = "library/../book.epub";
    if (problem === "source-hash") value.expectedSource.sha256 = `sha256:${"a".repeat(64)}`;
    if (problem === "source-size") value.expectedSource.byteSize = -1;
    if (problem === "section") invalid = { ...value, sectionPath: [1] };
    if (problem === "getter") Object.defineProperty(value, "locator", { enumerable: true, get: () => { throw new Error("must not execute getter"); } });
    expect(validateG3ReaderIntent(invalid)?.code).toBe("invalid-input");
  });
  it("validates created outcomes with canonical identities, real hash shape, and explicit reuse", () => {
    const value = { kind: "annotation-created", bookId: noteBookId, annotationId: noteAnnotationId, revision: 2, entryHash: `sha256:${"a".repeat(64)}`, reused: false };
    expect(validateDataOutcome(value)).toBeNull();
    for (const invalid of [{ ...value, reused: undefined }, { ...value, entryHash: "fake" }, { ...value, annotationId: "other" }, { ...value, status: "created" }]) {
      expect(validateDataOutcome(invalid)?.code).toBe("invalid-input");
    }
  });
});

describe("G1 ReaderDataService and WorkspaceStore contracts", () => {
  it("keeps service ports platform-neutral and result-based", async () => {
    expect((await readerDataService.initialize(context)).ok).toBe(true);
    expect((await workspaceStore.validateOrInitialize(context)).ok).toBe(true);
    expect((await bookNotes.load(noteBookId, context)).ok).toBe(true);
  });

  it("keeps the read-only note binding optional and validates runtime authority without persisted fields", () => {
    expect(workspaceStore.readBookNoteBinding).toBeUndefined();
    const binding = { bookId: noteBookId, workspaceId: "workspace-1", notePath: "ob-ebook/notes/user-selected.md" };
    expect(validateBookNoteBinding(binding)).toBeNull();
    for (const invalid of [
      { ...binding, notePath: "notes/user-selected.md" },
      { ...binding, notePath: "ob-ebook/notes/../escape.md" },
      { ...binding, notePath: "ob-ebook/notes/nested/note.md" },
      { ...binding, notePath: "ob-ebook-staging-123/notes/proposed.md" },
      { ...binding, notePath: "ob-ebook/notes/name.md.old" },
      { ...binding, workspaceId: "../workspace" },
      { ...binding, revision: 1 },
    ]) expect(validateBookNoteBinding(invalid)?.code).toBe("security-rejected");
  });

  it.each(["Books/My Reading", "阅读资料/ob-ebook", "Books/ob-ebook-staging-123", "ob-ebook-stagingguidebook"])(
    "accepts a syntactically valid custom note root without granting ownership: %s", (root) => {
      expect(validateBookNoteBinding({ bookId: noteBookId, workspaceId: "workspace-1", notePath: `${root}/notes/user-selected.md` })).toBeNull();
    },
  );

  it.each([
    "ob-ebook-staging-123",
    "ob-ebook-empty-123",
    "ob-ebook-staging-guidebook",
    "ob-ebook-staging-import-11111111-1111-4111-8111-111111111111",
    "Books/My Reading/workspace/artifacts/ob-ebook-staging-import-11111111-1111-4111-8111-111111111111",
    "Books/My Reading/workspace/artifacts/retained-11111111-1111-4111-8111-111111111111",
  ])("rejects reserved operation roots as formal note locations: %s", (root) => {
    expect(validateBookNoteBinding({ bookId: noteBookId, workspaceId: "workspace-1", notePath: `${root}/notes/proposed.md` })?.code)
      .toBe("security-rejected");
  });

  it("keeps explicit reconcile source diagnostics book-level and runtime-only", () => {
    for (const kind of ["source-missing", "source-changed"]) {
      const report = { kind: "reconciled", bookId: noteBookId, diagnostics: [{ kind }] };
      expect(validateReconcileReport(report)).toBeNull();
      expect(validateReconcileReport({ ...report, diagnostics: [{ kind, annotationId: noteAnnotationId }] })?.code).toBe("invalid-input");
      expect(validateReconcileReport({ ...report, diagnostics: [{ kind, sha256: "a".repeat(64) }] })?.code).toBe("invalid-input");
    }
  });

  it("validates new book input without freezing BookDocument fields", () => {
    expect(validateNewBookInput(input)).toBeNull();
    expect(validateNewBookInput({
      ...input,
      source: { ...input.source, format: "pdf" },
    })?.code).toBe("invalid-input");
    expect(validateNewBookInput({
      ...input,
      metadata: { ...input.metadata, title: "" },
    })?.code).toBe("invalid-input");
  });

  it("keeps source import validation at the publication boundary", () => {
    expect(validateSourceImport(input)).toBeNull();
    expect(validateSourceImport({
      ...input,
      source: { ...input.source, relativePath: "../book.epub" },
    })?.code).toBe("security-rejected");
  });

  it("validates opaque reader commands by stable identity and JSON payload", () => {
    expect(validateReaderDataCommand({
      kind: "highlight",
      bookId: "book-1",
      annotationId: "annotation-1",
      payload: { color: "yellow" },
    })).toBeNull();
    expect(validateReaderDataCommand({
      kind: "highlight",
      bookId: "books/book-1",
      payload: {},
    })?.code).toBe("invalid-input");
    expect(validateReaderDataCommand({
      kind: "highlight",
      bookId: "book-1",
      payload: { callback: () => undefined },
    })?.code).toBe("invalid-input");
  });

  it("requires explicit revision and entry-hash preconditions for updates", () => {
    expect(validateRevisionPrecondition({ kind: "create" })).toBeNull();
    expect(validateRevisionPrecondition({ kind: "update", expectedRevision: 3 })).toBeNull();
    expect(validateRevisionPrecondition({ kind: "update", expectedRevision: -1 })?.code).toBe("invalid-input");
    expect(validateRevisionPrecondition({ kind: "update", expectedRevision: 1.5 })?.code).toBe("invalid-input");
    expect(validateRevisionPrecondition({ kind: "update", expectedRevision: Number.NaN })?.code).toBe("invalid-input");
    expect(validateRevisionPrecondition({ kind: "update" })?.code).toBe("invalid-input");

    expect(validateEntryHashPrecondition({ kind: "create" })).toBeNull();
    expect(validateEntryHashPrecondition({ kind: "update", expectedEntryHash: `sha256:${"a".repeat(64)}` })).toBeNull();
    for (const expectedEntryHash of ["", "sha256:abc", `sha256:${"A".repeat(64)}`, "a".repeat(64)]) {
      expect(validateEntryHashPrecondition({ kind: "update", expectedEntryHash })?.code).toBe("invalid-input");
    }
    expect(validateEntryHashPrecondition({ kind: "update" })?.code).toBe("invalid-input");

    expect(validateBookDocumentWrite({
      bookId: "book-1",
      precondition: { kind: "update", expectedRevision: 0 },
      payload: {},
      expectedDocument: bookConstructionSnapshot,
    })).toBeNull();
    expect(validateReadingStateWrite({
      bookId: "book-1",
      precondition: { kind: "update", expectedRevision: 0 },
      payload: {},
    })).toBeNull();
    expect(validateMarkdownPatchCommand({
      bookId: "book-1",
      annotationId: "annotation-1",
      precondition: { kind: "update", expectedEntryHash: `sha256:${"a".repeat(64)}` },
      payload: {},
    })).toBeNull();
    expect(validateMarkdownPatchCommand({
      bookId: "book-1",
      annotationId: "annotation-1",
      precondition: { kind: "update" },
      payload: {},
    })?.code).toBe("invalid-input");
  });

  it("validates explicit application intents without inventing Markdown or locator wire", () => {
    const bookId = "12345678-1234-4234-8234-123456789abc";
    const annotationId = "11111111-1234-4234-8234-123456789abc";
    const expectedEntryHash = `sha256:${"a".repeat(64)}`;
    const intent = { kind: "set-note" as const, bookId, annotationId, expectedEntryHash, userMarkdown: "opaque user Markdown" };
    expect(validateG3ReaderIntent(intent)).toBeNull();
    expect(readerDataCommandForIntent(intent)).toEqual({ kind: "set-note", bookId, annotationId, payload: { expectedEntryHash, userMarkdown: "opaque user Markdown" } });
    for (const invalid of [{ ...intent, userMarkdown: " " }, { ...intent, hasNote: true }, { ...intent, annotationId: "not-a-uuid" },
      { ...intent, expectedEntryHash: "sha256:abc" }, { kind: "remove-highlight-and-note", bookId, annotationId, expectedEntryHash, confirmed: false }]) {
      expect(validateG3ReaderIntent(invalid)?.code).toBe("invalid-input");
    }
    expect(validateG3ReaderIntent({ kind: "remove-highlight-and-note", bookId, annotationId, expectedEntryHash, confirmed: true })).toBeNull();
    const expectedBookHash = `sha256:${"b".repeat(64)}`;
    const combined = { kind: "remove-highlight-and-note" as const, bookId, annotationId, expectedEntryHash, expectedBookHash, confirmed: true as const };
    expect(validateG3ReaderIntent(combined)).toBeNull();
    expect(readerDataCommandForIntent(combined)).toEqual({ kind: combined.kind, bookId, annotationId,
      payload: { expectedEntryHash, expectedBookHash, confirmed: true } });
    expect(validateG3ReaderIntent({ ...combined, expectedBookHash: "sha256:abc" })?.code).toBe("invalid-input");
    expect(validateG3ReaderIntent({ ...combined, confirmed: false })?.code).toBe("invalid-input");
    expect(validateG3ReaderIntent({ kind: "set-color", bookId, annotationId, expectedRevision: 0, color: "blue" })).toBeNull();
  });

  it("validates semantic aggregates and targeted receipts, rejecting raw document fields and unsafe objects", () => {
    const bookId = "12345678-1234-4234-8234-123456789abc";
    const annotationId = "11111111-1234-4234-8234-123456789abc";
    const entryHash = `sha256:${"a".repeat(64)}`;
    const unit = { annotationId, entryHash, noteMarkdown: null };
    const aggregate = { bookId, units: [unit] };
    expect(validateMarkdownAggregate(aggregate)).toBeNull();
    expect(validateMarkdownAggregate({ bookId, units: [] })).toBeNull();
    expect(validateMarkdownAggregate({ bookId, units: [unit, unit] })).toBeNull();
    for (const invalid of [{ ...aggregate, rawDocument: "forbidden" }, { ...aggregate, schemaVersion: 99 },
      { bookId, units: [{ ...unit, entryHash: "sha256:abc" }] }, { bookId, units: [{ ...unit, start: 0 }] },
      { bookId, units: [{ ...unit, get noteMarkdown() { throw new Error("must not evaluate getter"); } }] },
      { bookId, units: [{ ...unit, [Symbol("unsafe")]: true }] }]) expect(validateMarkdownAggregate(invalid)?.code).toBe("security-rejected");
    const receipt = { bookId, annotationId, operation: "remove-unit", previousEntryHash: entryHash, entryHash: null, removed: true };
    expect(validateMarkdownPatchReceipt(receipt)).toBeNull();
    expect(validateMarkdownPatchReceipt({ ...receipt, removed: false })?.code).toBe("security-rejected");
    expect(validateMarkdownPatchReceipt({ ...receipt, operation: "remove-note", entryHash, removed: false })).toBeNull();
    expect(validateMarkdownPatchReceipt({ ...receipt, operation: "set-note", entryHash, removed: false })).toBeNull();
    expect(validateMarkdownPatchReceipt({ ...receipt, heading: "guessed" })?.code).toBe("security-rejected");
  });

  it("validates create-unit receipts without loosening previous-hash requirements for updates", () => {
    const entryHash = `sha256:${"a".repeat(64)}`;
    const receipt = { bookId: noteBookId, annotationId: noteAnnotationId, operation: "create-unit", previousEntryHash: null, entryHash, removed: false };
    expect(validateMarkdownPatchReceipt(receipt)).toBeNull();
    for (const invalid of [{ ...receipt, previousEntryHash: entryHash }, { ...receipt, entryHash: null }, { ...receipt, removed: true },
      { ...receipt, operation: "set-note" }, { ...receipt, operation: "remove-note" }, { ...receipt, operation: "remove-unit", entryHash: null, removed: true },
      { ...receipt, operation: "create-highlight" }, { ...receipt, body: "forbidden" }]) {
      expect(validateMarkdownPatchReceipt(invalid)?.code).toBe("security-rejected");
    }
  });

  it("validates runtime requireExistingFile only for semantic create-unit and preserves default grammar", () => {
    const command = { bookId: noteBookId, annotationId: noteAnnotationId, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: "2026-10-24T12:34:56.789Z", excerpt: "quote" } };
    expect(validateSemanticMarkdownPatchCommand(command)).toBeNull();
    for (const requireExistingFile of [true, false]) expect(validateSemanticMarkdownPatchCommand({ ...command,
      payload: { ...command.payload, requireExistingFile } })).toBeNull();
    for (const requireExistingFile of ["true", 1, null]) expect(validateSemanticMarkdownPatchCommand({ ...command,
      payload: { ...command.payload, requireExistingFile } })?.code).toBe("invalid-input");
    expect(validateSemanticMarkdownPatchCommand({ ...command, payload: { ...command.payload, requireExistingFile: true, allowReplacement: true } })?.code).toBe("invalid-input");
    for (const operation of ["set-note", "remove-note", "remove-unit"]) expect(validateSemanticMarkdownPatchCommand({ ...command,
      precondition: { kind: "update", expectedEntryHash: `sha256:${"a".repeat(64)}` },
      payload: { operation, ...(operation === "set-note" ? { noteMarkdown: "body" } : {}), requireExistingFile: true } })?.code).toBe("invalid-input");
    const payload = { ...command.payload }; Object.defineProperty(payload, "requireExistingFile", { enumerable: true, get: () => { throw new Error("must not evaluate getter"); } });
    expect(validateSemanticMarkdownPatchCommand({ ...command, payload })?.code).toBe("invalid-input");
  });
  it("narrows semantic creation/update commands without changing generic patch compatibility", () => {
    const expectedEntryHash = `sha256:${"a".repeat(64)}`;
    const command = { bookId: noteBookId, annotationId: noteAnnotationId, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: "2026-10-24T12:34:56.789Z", excerpt: "plaintext 📚", noteMarkdown: "draft\r", noteHeading: "笔记", eol: "\r\n", bookTitle: "Title", chapterTitle: "Chapter" } };
    expect(validateMarkdownPatchCommand(command)).toBeNull();
    expect(validateSemanticMarkdownPatchCommand(command)).toBeNull();
    expect(validateSemanticMarkdownPatchCommand({ ...command, payload: { operation: "create-unit", annotationCreatedAt: "2026-10-24T12:34:56.789Z", excerpt: "source", noteMarkdown: " " } })).toBeNull();
    for (const invalid of [{ ...command, annotationId: "annotation-1" }, { ...command, precondition: { kind: "update", expectedEntryHash } },
      { ...command, precondition: { kind: "create", expectedEntryHash } }, { ...command, workspaceId: "implicit" },
      { ...command, payload: { ...command.payload, excerpt: " " } }, { ...command, payload: { ...command.payload, excerpt: undefined } },
      { ...command, payload: { ...command.payload, hasNote: true } }, { ...command, payload: { ...command.payload, path: "notes/other.md" } },
      { ...command, payload: { ...command.payload, noteHeading: "Unknown" } }, { ...command, payload: { ...command.payload, eol: "\n\n" } },
      { ...command, payload: { ...command.payload, backlinkLabel: "Return" } },
      { ...command, payload: { ...command.payload, backlinkLabel: "label\nextra" } },
      { ...command, payload: { ...command.payload, bookTitle: "title\nextra" } },
      { ...command, payload: { ...command.payload, chapterTitle: "chapter\nextra" } },
      { ...command, payload: { ...command.payload, userMarkdown: "alternate field is not accepted" } }]) {
      expect(validateSemanticMarkdownPatchCommand(invalid)?.code).toBe("invalid-input");
    }
    const update = { ...command, precondition: { kind: "update", expectedEntryHash }, payload: { operation: "set-note", noteMarkdown: "existing service field" } };
    expect(validateSemanticMarkdownPatchCommand(update)).toBeNull();
    expect(validateSemanticMarkdownPatchCommand({ ...update, payload: { operation: "set-note", noteMarkdown: " " } })?.code).toBe("invalid-input");
    expect(validateSemanticMarkdownPatchCommand({ ...update, payload: { operation: "remove-note" } })).toBeNull();
    expect(validateSemanticMarkdownPatchCommand({ ...update, payload: { operation: "remove-unit" } })).toBeNull();
    expect(validateSemanticMarkdownPatchCommand({ bookId: "book-1", precondition: { kind: "create" }, payload: {} })?.code).toBe("invalid-input");
    expect(validateMarkdownPatchCommand({ bookId: "book-1", precondition: { kind: "create" }, payload: {} })).toBeNull();
  });

  it("validates typed outcomes and runtime-only reconcile diagnostics", () => {
    const identity = { bookId: "book-1", annotationId: "annotation-1", revision: 1 };
    expect(validateDataOutcome({ ...identity, kind: "color-updated", color: "green" })).toBeNull();
    const committedWithWarning = { ...identity, kind: "color-updated", color: "green", cleanupWarning: createDomainError("partial") };
    expect(validateDataOutcome(committedWithWarning)).toBeNull();
    expect(validateDataOutcome({ ...committedWithWarning, cleanupWarning: { code: "invented", retryable: false } })?.code).toBe("invalid-input");
    expect(validateDataOutcome({ ...committedWithWarning, unexpected: true })?.code).toBe("invalid-input");
    expect(validateDataOutcome({ ...identity, kind: "note-updated", entryHash: `sha256:${"a".repeat(64)}` })).toBeNull();
    expect(validateDataOutcome({ ...identity, kind: "annotation-removed", mode: "recovered" })).toBeNull();
    expect(validateDataOutcome({ ...identity, kind: "note-removed", entryHash: "sha256:abc" })?.code).toBe("invalid-input");
    expect(validateDataOutcome({ ...identity, kind: "color-updated", color: "orange" })?.code).toBe("invalid-input");
    const report = { kind: "reconciled", bookId: "book-1", diagnostics: [{ kind: "note-missing" }, { kind: "orphan", annotationId: "annotation-1" }] };
    expect(validateReconcileReport(report)).toBeNull();
    expect(validateReconcileReport({ ...report, cleanupWarning: createDomainError("partial") })).toBeNull();
    expect(validateReconcileReport({ ...report, cleanupWarning: { code: "invented" } })?.code).toBe("invalid-input");
    expect(validateReconcileReport({ ...report, cleanupWarning: createDomainError("partial"), unexpected: true })?.code).toBe("invalid-input");
    expect(validateReconcileReport({ ...report, diagnostics: [{ kind: "unknown-source-diagnostic" }] })?.code).toBe("invalid-input");
    expect(validateReconcileReport({ ...report, diagnostics: [{ kind: "orphan" }] })?.code).toBe("invalid-input");
    expect(validateReconcileReport({ ...report, diagnostics: [{ kind: "state-missing", annotationId: "annotation-1" }] })?.code).toBe("invalid-input");
  });

  const stateIntent = (): { payload: ReadingStatePatchPayload } => ({ payload: {
    expectedRevision: 0, expectedSource: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 4 }, reason: "toc",
    resume: { locator: { kind: "epub-text", payload: { href: "OPS/chapter.xhtml",
      range: { unit: "utf16", start: 0, end: 0 }, quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } },
  } });
  it.each(["page", "scroll-stable", "toc", "search", "highlight", "backlink", "return"])("permits qualified %s resume intent", (reason) => {
    const value = stateIntent(); Object.assign(value.payload, { reason, portableView: { readingMode: "scroll" }, lastOpenedAt: "2026-10-03T00:00:00Z" });
    expect(validateReadingStatePatch(value)).toBeNull();
  });
  it("allows explicit missing-state creation or an update precondition, never both forms", () => {
    const value = stateIntent(); delete value.payload.expectedRevision;
    value.payload.existingRevisionPrecondition = { kind: "create" }; expect(validateReadingStatePatch(value)).toBeNull();
    value.payload.existingRevisionPrecondition = { kind: "update", expectedRevision: 0 }; expect(validateReadingStatePatch(value)).toBeNull();
    value.payload.expectedRevision = 0; expect(validateReadingStatePatch(value)?.code).toBe("invalid-input");
  });
  it.each(["initialization", "reflow", "rotation", "layout", "settings", "close-derived", "scroll", "book-start"])("rejects %s as a save reason", (reason) => {
    const value = stateIntent(); Object.assign(value.payload, { reason }); expect(validateReadingStatePatch(value)?.code).toBe("invalid-input");
  });
  it.each([
    { expectedRevision: -1 }, { expectedRevision: 0.5 }, { page: 4 }, { resume: {} }, { progress: 0.5 },
    { expectedSource: { path: "../book.epub", sha256: "a".repeat(64), byteSize: 4 } },
    { expectedSource: { path: "library/book.epub", sha256: "wrong", byteSize: 4 } },
    { expectedSource: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: -1 } },
    { portableView: { theme: "dark" } }, { lastOpenedAt: "not-utc" },
    { existingRevisionPrecondition: { kind: "create", expectedRevision: 0 } },
  ])("rejects malformed state intent: %j", (extra) => {
    const value = stateIntent(); Object.assign(value.payload, extra); expect(validateReadingStatePatch(value)?.code).toBe("invalid-input");
  });
  it("refuses accessors and inherited payloads without evaluating them", () => {
    const value = stateIntent();
    Object.defineProperty(value, "payload", { enumerable: true, get: () => { throw new Error("must not evaluate"); } });
    expect(validateReadingStatePatch(value)?.code).toBe("invalid-input");
    expect(validateReadingStatePatch(Object.create(stateIntent()))?.code).toBe("invalid-input");
    expect(validateReadingStateWrite(value)?.code).toBe("invalid-input");
  });

  it.each(["missing", "empty", "wrong-book", "wrong-revision", "higher-schema", "create", "getter", "prototype"])("validates runtime expected state evidence for %s without invoking accessors", (problem) => {
    const intent = stateIntent().payload;
    const expectedState = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 };
    const command = { bookId: "book-1", precondition: { kind: "update", expectedRevision: 0 }, expectedSource: intent.expectedSource,
      payload: { ...expectedState, revision: 1, resume: { locator: { kind: "epub-text", ...intent.resume.locator.payload }, updatedAt: "2026-10-03T00:00:00Z" } },
      expectedState,
    };
    expect(validateReadingStateWrite(command)).toBeNull();
    if (problem === "missing") { const { expectedState: _state, ...withoutEvidence } = command; expect(validateReadingStateWrite(withoutEvidence)?.code).toBe("invalid-input"); return; }
    if (problem === "empty") Object.assign(command, { expectedState: {} });
    if (problem === "wrong-book") expectedState.bookId = "foreign-book";
    if (problem === "wrong-revision") expectedState.revision = 1;
    if (problem === "higher-schema") expectedState.schemaVersion = 99;
    if (problem === "create") command.precondition.kind = "create";
    if (problem === "getter") Object.defineProperty(expectedState, "revision", { enumerable: true, get: () => { throw new Error("must not evaluate"); } });
    if (problem === "prototype") Object.setPrototypeOf(expectedState, { inherited: true });
    expect(validateReadingStateWrite(command)?.code).toBe("invalid-input");
  });

  it("keeps contracts free of host, filesystem and parser imports", () => {
    const source = `${contractsSource}\n${readerDataContractsSource}`
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(source).not.toMatch(/from ["'](?:obsidian|node:fs|node:path|epubjs|pdfjs-dist)["']/);
    expect(source).not.toMatch(/\b(?:TFile|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});


describe("BM typed bookmark contracts", () => {
  const bookmark = () => ({ bookmarkId: "bookmark-one", createdAt: "2026-10-02T00:00:00Z", locator: { kind: "epub-text" as const, href: "chapter.xhtml",
    range: { unit: "utf16" as const, start: 0, end: 0 }, quote: { normalization: "safe-content-utf16-v1" as const, exact: "", prefix: "", suffix: "text" } } });
  const expected = () => ({ ...bookConstructionSnapshot, kind: "ob-ebook-book" as const, schemaVersion: 1 as const,
    metadata: { ...input.metadata }, note: { ...bookConstructionSnapshot.note, format: "reading-notes-v3" as const } });
  it("converts add/remove intents without inventing annotationId or layout fields", () => {
    const add = { kind: "add-bookmark" as const, bookId: "book-1", bookmark: bookmark(), expectedDocument: expected() };
    expect(validateG3ReaderIntent(add)).toBeNull(); const command = readerDataCommandForIntent(add);
    expect(command).toEqual({ kind: "add-bookmark", bookId: "book-1", payload: { bookmark: bookmark(), expectedDocument: expected() } });
    expect(command).not.toHaveProperty("annotationId"); expect(validateReaderDataCommand(command)).toBeNull();
    const remove = { kind: "remove-bookmark" as const, bookId: "book-1", bookmarkId: "bookmark-one", expectedDocument: { ...expected(), bookmarks: [bookmark()] } };
    expect(validateG3ReaderIntent(remove)).toBeNull(); expect(readerDataCommandForIntent(remove)).not.toHaveProperty("annotationId");
  });
  it.each(["missing-snapshot", "wrong-book", "annotation-id", "non-point", "unsafe", "unfrozen-fields", "getter"])("rejects %s before data operations", (fault) => {
    let add: unknown = { kind: "add-bookmark", bookId: "book-1", bookmark: bookmark(), expectedDocument: expected() };
    if (fault === "missing-snapshot") add = { kind: "add-bookmark", bookId: "book-1", bookmark: bookmark(), expectedRevision: 0 };
    if (fault === "wrong-book") add = { kind: "add-bookmark", bookId: "book-1", bookmark: bookmark(), expectedDocument: { ...expected(), bookId: "other-book" } };
    if (fault === "annotation-id") add = { ...(add as object), annotationId: "not-a-bookmark" };
    if (fault === "non-point") { const value = bookmark(); value.locator.range.end = 1; value.locator.quote.exact = "x"; add = { ...(add as object), bookmark: value }; }
    if (fault === "unsafe") { const value = bookmark(); value.locator.href = "../bad.xhtml"; add = { ...(add as object), bookmark: value }; }
    if (fault === "unfrozen-fields") add = { ...(add as object), bookmark: { ...bookmark(), label: "not approved" } };
    if (fault === "getter") Object.defineProperty(add, "bookmark", { enumerable: true, get: () => { throw new Error("must not read"); } });
    expect(validateG3ReaderIntent(add)?.code).toBe("invalid-input");
  });
  it("validates receipts against the complete book and rejects wrong item or revision", () => {
    const book = { ...expected(), revision: 1, bookmarks: [bookmark()] };
    const receipt = { kind: "bookmark-added", bookId: "book-1", bookmarkId: "bookmark-one", revision: 1, reused: false, bookmark: bookmark(), book };
    expect(validateDataOutcome(receipt)).toBeNull();
    for (const invalid of [{ ...receipt, revision: 2 }, { ...receipt, bookmark: { ...bookmark(), createdAt: "2026-10-03T00:00:00Z" } },
      { ...receipt, book: { ...book, bookmarks: [] } }, { ...receipt, annotationId: "not-relevant" }]) expect(validateDataOutcome(invalid)?.code).toBe("invalid-input");
    expect(validateDataOutcome({ kind: "bookmark-removed", bookId: "book-1", bookmarkId: "bookmark-one", revision: 1, book: { ...book, bookmarks: [] } })).toBeNull();
    expect(validateDataOutcome({ kind: "bookmark-removed", bookId: "book-1", bookmarkId: "bookmark-one", revision: 1, book })?.code).toBe("invalid-input");
  });
});


describe("G4 projection coverage contracts", () => {
  const coverage = { kind: "book-notes-v1", bookId: noteBookId, workspaceId: "coverage-workspace",
    notePath: "ob-ebook/notes/coverage.md", bookHash: `sha256:${"a".repeat(64)}`, noteHash: `sha256:${"b".repeat(64)}` };
  it("accepts optional exact runtime coverage on an aggregate", () => {
    expect(validateMarkdownAggregate({ bookId: noteBookId, units: [], coverage })).toBeNull();
  });
  it.each(["kind", "bookId", "workspaceId", "notePath", "bookHash", "noteHash"])("rejects malformed coverage %s", field => {
    expect(validateMarkdownAggregate({ bookId: noteBookId, units: [], coverage: { ...coverage, [field]: "invalid value" } })).toMatchObject({ code: "security-rejected" });
  });
  it("rejects unknown evidence members rather than granting coverage", () => {
    expect(validateMarkdownAggregate({ bookId: noteBookId, units: [], coverage: { ...coverage, extra: true } })).toMatchObject({ code: "security-rejected" });
  });
});


describe("G4 retained annotation creation timestamp contract", () => {
  const creation = (annotationCreatedAt?: string) => ({ bookId: noteBookId, annotationId: noteAnnotationId,
    precondition: { kind: "create" }, payload: { operation: "create-unit", excerpt: "quote", ...(annotationCreatedAt === undefined ? {} : { annotationCreatedAt }) } });
  it("requires the retained timestamp instead of accepting a clock-dependent implicit default", () => {
    expect(validateSemanticMarkdownPatchCommand(creation())).toMatchObject({ code: "invalid-input" });
  });
  it.each(["set-note", "remove-note", "remove-unit"])("does not permit creation metadata to leak into %s", operation => {
    expect(validateSemanticMarkdownPatchCommand({ ...creation("2026-10-24T12:34:56Z"),
      precondition: { kind: "update", expectedEntryHash: `sha256:${"a".repeat(64)}` },
      payload: { operation, annotationCreatedAt: "2026-10-24T12:34:56Z", ...(operation === "set-note" ? { noteMarkdown: "body" } : {}) },
    })).toMatchObject({ code: "invalid-input" });
  });
  it.each(["2026-10-24T12:34:56Z", "2026-10-24T12:34:56.789Z"])("accepts strict UTC %s", timestamp => {
    expect(validateSemanticMarkdownPatchCommand(creation(timestamp))).toBeNull();
  });
  it.each(["2026-02-30T12:34:56Z", "2026-10-24T24:00:00Z", "2026-10-24T12:34:56+00:00", "2026-10-24", "2026-10-24T12:34:56.7Z"])("rejects non-roundtrip or noncanonical UTC %s", timestamp => {
    expect(validateSemanticMarkdownPatchCommand(creation(timestamp))).toMatchObject({ code: "invalid-input" });
  });
});
