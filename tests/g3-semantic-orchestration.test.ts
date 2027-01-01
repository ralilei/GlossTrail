import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import { readerDataCommandForIntent, type CreateHighlightIntent, type BookNotes, type MarkdownAggregate, type MarkdownPatchReceipt, type ReaderDataCommand, type ReadingStateSnapshot, type WorkspaceStore } from "../src/data/reader-data-contracts";
import { patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createReaderDataService } from "../src/data/reader-data-service";
import { projectionBookHash, projectionNoteHash } from "../src/data/projection-coverage-v1";
import { validateBookDocumentTransitionV3, type AnnotationV3, type BookDocumentV3 } from "../src/data/v3-models";

const bookId = "12345678-1234-4234-8234-123456789abc";
const otherBookId = "87654321-1234-4234-8234-123456789abc";
const annotationId = "11111111-1234-4234-8234-123456789abc";
const otherAnnotationId = "22222222-1234-4234-8234-123456789abc";
const orphanId = "33333333-1234-4234-8234-123456789abc";
const hash = `sha256:${"a".repeat(64)}`;
const nextHash = `sha256:${"b".repeat(64)}`;
const timestamp = "2026-09-23T00:00:00.000Z";
const updatedAt = "2026-09-27T00:00:00.000Z";
const context = (controller = new AbortController()): OperationContext => ({ operationId: "semantic-op", generation: 0, signal: controller.signal });
const failure = (code: Parameters<typeof createDomainError>[0] = "failed"): Result<never> => errorResult("semantic-op", createDomainError(code));
const annotation = (id = annotationId): AnnotationV3 => ({ annotationId: id, type: "highlight", color: "yellow",
  locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} }, sectionPath: ["Chapter"],
  excerpt: "text", projectionState: "consistent", createdAt: timestamp, updatedAt: timestamp });
const document = (id = bookId): BookDocumentV3 => ({ kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 1,
  metadata: { title: "Title", authors: ["Author"], format: "epub" },
  source: { path: `library/${id}.epub`, sha256: "a".repeat(64), byteSize: 10 },
  note: { path: `notes/${id}.md`, format: "reading-notes-v3" },
  annotations: [annotation(), annotation(otherAnnotationId)], libraryMetadata: { tags: ["keep"] }, createdAt: timestamp, updatedAt: timestamp });
const command = (kind = "set-note", payload: ReaderDataCommand["payload"] = { expectedEntryHash: hash, userMarkdown: "user draft" }, id = bookId): ReaderDataCommand => ({ kind, bookId: id, annotationId, payload });
const remove = (combined = false) => command(combined ? "remove-highlight-and-note" : "remove-highlight", { expectedEntryHash: hash, ...(combined ? { confirmed: true } : {}) });
function deferred() { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; }

function setup(noteMarkdown: string | null = null) {
  const documents = new Map<string, BookDocumentV3>([bookId, otherBookId].map((id) => [id, document(id)]));
  const aggregates = new Map<string, MarkdownAggregate>([bookId, otherBookId].map((id) => [id, { bookId: id, units: [
    { annotationId, entryHash: hash, excerpt: "text", noteMarkdown },
    { annotationId: otherAnnotationId, entryHash: hash, excerpt: "text", noteMarkdown: "preserved" },
  ] }]));
  const states = new Map<string, ReadingStateSnapshot>([bookId, otherBookId].map((id) => [id, { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 0 }]));
  const events: string[] = [];
  const store = {
    readBookNoteBinding: vi.fn<NonNullable<WorkspaceStore["readBookNoteBinding"]>>(async (id, ctx) => {
      const doc = documents.get(id);
      return doc ? okResult(ctx.operationId, { bookId: id, workspaceId: "semantic-workspace", notePath: `ob-ebook/${doc.note.path}` }) : failure("missing");
    }),
    validateOrInitialize: vi.fn<WorkspaceStore["validateOrInitialize"]>(async (ctx) => okResult(ctx.operationId, {})),
    scanBookDocuments: vi.fn<WorkspaceStore["scanBookDocuments"]>(async (ctx) => okResult(ctx.operationId, [])),
    readBook: vi.fn<WorkspaceStore["readBook"]>(async (id, ctx) => { events.push("read-book"); const value = documents.get(id); return value ? okResult(ctx.operationId, structuredClone(value)) : failure("missing"); }),
    writeBook: vi.fn<WorkspaceStore["writeBook"]>(async (request, ctx) => {
      const previous = documents.get(request.bookId);
      if (!previous || request.precondition.kind !== "update" || previous.revision !== request.precondition.expectedRevision) return failure("conflict");
      const checked = validateBookDocumentTransitionV3(previous, request.payload);
      if (!checked.ok) return errorResult(ctx.operationId, createDomainError("security-rejected", { cause: checked.issues }));
      events.push(checked.value.tombstones?.some((item) => item.status === "finalized") ? "write-finalized" : checked.value.tombstones?.length ? "write-pending" : "write-book");
      documents.set(request.bookId, structuredClone(checked.value)); return okResult(ctx.operationId, { revision: checked.value.revision });
    }),
    readState: vi.fn<WorkspaceStore["readState"]>(async (id, ctx) => { events.push("read-state"); const state = states.get(id); return state ? okResult(ctx.operationId, structuredClone(state)) : failure("missing"); }),
    writeState: vi.fn<WorkspaceStore["writeState"]>(async () => failure("unsupported")),
    stageSource: vi.fn<WorkspaceStore["stageSource"]>(async () => failure("unsupported")),
  };
  const notes = {
    load: vi.fn<BookNotes["load"]>(async (id, ctx) => { events.push("load-notes"); const value = aggregates.get(id); return value ? okResult(ctx.operationId, structuredClone(value)) : failure("missing"); }),
    patch: vi.fn<BookNotes["patch"]>(async (request, ctx) => {
      events.push(`patch-${request.payload.operation}`);
      const aggregate = aggregates.get(request.bookId);
      const target = aggregate?.units.filter((unit) => unit.annotationId === request.annotationId);
      if (request.payload.operation === "create-unit") {
        const { requireExistingFile, ...payload } = request.payload;
        if (request.precondition.kind !== "create" || target?.length || requireExistingFile === true && !aggregate) return failure("conflict");
        // This fixture proves existence with its aggregate; only canonical unit bytes are synthesized from null.
        const planned = await patchSemanticBookNoteV3(null, request.bookId, "semantic-workspace", { ...request, payload });
        if (!planned.ok) return failure("security-rejected");
        aggregates.set(request.bookId, { bookId: request.bookId, units: [...(aggregate?.units ?? []), ...planned.value.aggregate.units] });
        return okResult(ctx.operationId, planned.value.receipt);
      }
      if (!aggregate || !target || target.length !== 1 || request.precondition.kind !== "update" || target[0].entryHash !== request.precondition.expectedEntryHash) return failure("conflict");
      const operation = request.payload.operation as MarkdownPatchReceipt["operation"];
      aggregates.set(request.bookId, { ...aggregate, units: aggregate.units.flatMap((unit) => unit.annotationId !== request.annotationId ? [unit]
        : operation === "remove-unit" ? [] : [{ ...unit, entryHash: nextHash, noteMarkdown: operation === "remove-note" ? null : request.payload.noteMarkdown as string }]) });
      return okResult(ctx.operationId, { bookId: request.bookId, annotationId: request.annotationId!, operation,
        previousEntryHash: target[0].entryHash, entryHash: operation === "remove-unit" ? null : nextHash, removed: operation === "remove-unit" });
    }),
    subscribe: vi.fn<BookNotes["subscribe"]>(() => () => undefined),
  };
  // This semantic fixture models known source integrity explicitly; actual EPUB/source bytes are covered separately.
  const sourceSnapshots = new Map([bookId, otherBookId].map((id) => [id, structuredClone(document(id).source)]));
  const handle: PublicationHandle = {
    metadata: () => ({ title: "Title", authors: ["Author"], format: "epub" }), navigation: () => ({ entries: [] }),
    search: async (_query, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    captureLocator: async (_selection, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    resolveLocator: async (_locator, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    close: vi.fn(async (ctx: OperationContext) => okResult(ctx.operationId, undefined)),
  };
  const publicationService: PublicationService = {
    inspect: async (_source, ctx) => okResult(ctx.operationId, handle.metadata()),
    open: vi.fn<PublicationService["open"]>(async (source, ctx, options) => {
      const snapshot = sourceSnapshots.get(source.sourceId);
      if (!snapshot || source.relativePath !== snapshot.path) return errorResult(ctx.operationId, createDomainError("missing"));
      if (source.format !== "epub" || options?.expectedSha256 !== snapshot.sha256) return errorResult(ctx.operationId, createDomainError("source-changed"));
      return okResult(ctx.operationId, handle);
    }),
  };
  const dependencies = { workspaceStore: store, bookNotes: notes, publicationService, now: () => updatedAt };
  return { documents, aggregates, states, events, store, notes, dependencies, service: createV3ReaderDataService(dependencies) };
}
function withJointObservation(fixture: ReturnType<typeof setup>) {
  const observe = vi.fn<NonNullable<BookNotes["loadMutationObservation"]>>(async (id, ctx) => {
    const book = fixture.documents.get(id);
    const aggregate = fixture.aggregates.get(id);
    if (!book || !aggregate) return failure("missing");
    fixture.events.push(`joint-${book.revision}`);
    return okResult(ctx.operationId, structuredClone({ binding: { bookId: id, workspaceId: "semantic-workspace", notePath: `ob-ebook/${book.note.path}` }, book, aggregate }));
  });
  const bookNotes = { ...fixture.notes, loadMutationObservation: observe };
  return { ...fixture, observe, service: createV3ReaderDataService({ ...fixture.dependencies, bookNotes }) };
}

function pending(fixture: ReturnType<typeof setup>) {
  const doc = fixture.documents.get(bookId)!;
  fixture.documents.set(bookId, { ...doc, tombstones: [{ annotationId, status: "pending", expectedEntryHash: hash, createdAt: timestamp }] });
}
function targetNote(fixture: ReturnType<typeof setup>) { return fixture.aggregates.get(bookId)!.units.find((unit) => unit.annotationId === annotationId); }

const createIntent = (): CreateHighlightIntent => ({ kind: "create-highlight", bookId, annotationId, expectedRevision: 0,
  expectedSource: { ...document().source }, sectionPath: ["Chapter"],
  locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 4 },
    quote: { normalization: "safe-content-utf16-v1", exact: "text", prefix: "", suffix: "" } } } });
const createCommand = (intent = createIntent()) => readerDataCommandForIntent(intent);
const readingPatch = () => ({ payload: { expectedRevision: 0, expectedSource: { ...document().source }, reason: "toc",
  resume: { locator: { ...createIntent().locator, payload: { ...createIntent().locator.payload } } } } });
function creationSetup(virgin = false) {
  const f = setup();
  const other = { ...annotation(otherAnnotationId), locator: { ...annotation(otherAnnotationId).locator, href: "other.xhtml" } };
  f.documents.set(bookId, { ...document(), revision: 0, annotations: virgin ? [] : [other] });
  if (virgin) f.aggregates.delete(bookId);
  else f.aggregates.set(bookId, { bookId, units: [f.aggregates.get(bookId)!.units[1]] });
  return f;
}
async function pendingProjectionSetup(ids = [annotationId]) {
  const f = setup();
  const annotations = ids.map((id, index): AnnotationV3 => {
    const { kind, payload } = createIntent().locator;
    return { ...annotation(id), projectionState: "pending", locator: { kind, ...payload,
      range: { ...payload.range, start: index * 8, end: index * 8 + 4 } } };
  });
  f.documents.set(bookId, { ...document(), annotations });
  const units: MarkdownAggregate["units"][number][] = [];
  for (const annotation of annotations) {
    // Recovery needs the new representation's raw-byte hash, not an arbitrary fake aggregate hash.
    const canonical = await patchSemanticBookNoteV3(null, bookId, "semantic-workspace", { bookId,
      annotationId: annotation.annotationId, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: annotation.createdAt, excerpt: annotation.excerpt, bookTitle: "Title", chapterTitle: "Chapter" } });
    if (!canonical.ok) throw new Error(canonical.reason);
    units.push(...canonical.value.aggregate.units);
  }
  f.aggregates.set(bookId, { bookId, units });
  return f;
}

describe("G3 joint Book/Markdown mutation stages", () => {
  const modes = ["create", "delete"] as const;
  const fixtureFor = (mode: typeof modes[number]) => mode === "create" ? creationSetup() : setup();
  const commandFor = (mode: typeof modes[number]) => mode === "create" ? createCommand() : remove();
  const patchFor = (mode: typeof modes[number]) => mode === "create" ? "patch-create-unit" : "patch-remove-unit";

  it.each(modes)("observes fresh %s inputs once per stage and independently reads back each Book write", async mode => {
    const legacy = fixtureFor(mode);
    const f = withJointObservation(fixtureFor(mode));
    const firstRevision = f.documents.get(bookId)!.revision;
    const [previous, actual] = await Promise.all([
      legacy.service.apply(commandFor(mode), context()), f.service.apply(commandFor(mode), context()),
    ]);
    expect(actual.ok).toBe(true);
    expect(actual).toEqual(previous);
    expect(f.documents.get(bookId)).toEqual(legacy.documents.get(bookId));
    expect(f.aggregates.get(bookId)).toEqual(legacy.aggregates.get(bookId));
    const writes = mode === "create" ? ["write-book", "write-book"] : ["write-pending", "write-finalized"];
    expect(f.events).toEqual([
      "read-book", `joint-${firstRevision}`, writes[0], "read-book", `joint-${firstRevision + 1}`,
      patchFor(mode), `joint-${firstRevision + 1}`, writes[1], "read-book", `joint-${firstRevision + 2}`,
      ...(mode === "create" ? ["read-book"] : []),
    ]);
    expect(f.notes.load).not.toHaveBeenCalled();
    expect(f.store.readBookNoteBinding).toHaveBeenCalledTimes(mode === "create" ? 1 : 0);
    const countReads = (x: ReturnType<typeof setup>) => x.notes.load.mock.calls.length
      + x.store.readBook.mock.calls.length + x.store.readBookNoteBinding.mock.calls.length;
    expect(countReads(legacy)).toBe(mode === "create" ? 18 : 11);
    expect(countReads(f) + f.observe.mock.calls.length).toBe(mode === "create" ? 9 : 7);
  });

  it.each(modes)("does not downgrade a %s after pending when the joint adapter returns null", async mode => {
    const f = withJointObservation(fixtureFor(mode));
    const sample = f.observe.getMockImplementation()!;
    f.observe.mockImplementation(async (id, ctx) => f.observe.mock.calls.length === 2 ? okResult(ctx.operationId, null) : sample(id, ctx));
    expect(await f.service.apply(commandFor(mode), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.store.writeBook).toHaveBeenCalledTimes(1);
    expect(f.notes.patch).not.toHaveBeenCalled();
    expect(f.notes.load).not.toHaveBeenCalled();
    const retained = f.documents.get(bookId)!;
    if (mode === "create") expect(retained.annotations.find(a => a.annotationId === annotationId)?.projectionState).toBe("pending");
    else expect(retained.tombstones).toMatchObject([{ annotationId, status: "pending", expectedEntryHash: hash }]);
    f.observe.mockImplementation(sample);
    expect((await f.service.apply(commandFor(mode), context())).ok).toBe(true);
    expect(f.store.writeBook).toHaveBeenCalledTimes(2);
    expect(f.notes.patch).toHaveBeenCalledTimes(1);
  });

  it.each(modes)("retains the pending %s if patch readback changes a non-target unit", async mode => {
    const f = withJointObservation(fixtureFor(mode));
    const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (...args) => {
      const result = await patch(...args);
      f.aggregates.get(bookId)!.units.find(unit => unit.annotationId === otherAnnotationId)!.noteMarkdown = "external";
      return result;
    });
    expect(await f.service.apply(commandFor(mode), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.store.writeBook).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1)).toBe(mode === "create" ? "joint-1" : "joint-2");
    expect(f.aggregates.get(bookId)!.units.find(unit => unit.annotationId === otherAnnotationId)?.noteMarkdown).toBe("external");
  });

  it.each(modes)("merges fresh unrelated Book edits during %s without accepting changed final Markdown", async mode => {
    const f = withJointObservation(fixtureFor(mode));
    const observe = f.observe.getMockImplementation()!;
    const initialTarget = targetNote(f);
    f.observe.mockImplementation(async (id, ctx) => {
      if (f.observe.mock.calls.length === 3) {
        const current = f.documents.get(bookId)!;
        f.documents.set(bookId, { ...current, revision: current.revision + 1, libraryMetadata: { tags: ["external"] } });
      }
      if (f.observe.mock.calls.length === 4) {
        const aggregate = f.aggregates.get(bookId)!;
        const units = mode === "create" ? aggregate.units.filter(unit => unit.annotationId !== annotationId) : [...aggregate.units, initialTarget!];
        f.aggregates.set(bookId, { ...aggregate, units });
      }
      return observe(id, ctx);
    });
    const committedRevision = mode === "create" ? 3 : 4;
    expect(await f.service.apply(commandFor(mode), context())).toMatchObject({ ok: false, error: { code: "partial", cause: { committedRevision } } });
    expect(f.documents.get(bookId)).toMatchObject({ revision: committedRevision, libraryMetadata: { tags: ["external"] } });
    if (mode === "delete") {
      expect(f.documents.get(bookId)?.tombstones).toMatchObject([{ status: "finalized", expectedEntryHash: hash }]);
      expect((await f.service.apply(remove(), context())).ok).toBe(true);
      expect(f.notes.patch).toHaveBeenCalledTimes(1);
      expect(targetNote(f)).toEqual(initialTarget);
    }
  });

  it("uses the original click's Book and entry hashes, not values from a later joint read", async () => {
    const f = withJointObservation(setup());
    const expectedBookHash = await projectionBookHash(f.documents.get(bookId)!);
    const requested = command("remove-highlight", { expectedEntryHash: hash, expectedBookHash });
    const first = f.documents.get(bookId)!;
    f.documents.set(bookId, { ...first, libraryMetadata: { tags: ["external"] } });
    expect(await f.service.apply(requested, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.observe).not.toHaveBeenCalled();
    f.documents.set(bookId, first);
    const observe = f.observe.getMockImplementation()!;
    f.observe.mockImplementationOnce(async (id, ctx) => { targetNote(f)!.entryHash = nextHash; return observe(id, ctx); });
    expect(await f.service.apply(requested, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.writeBook).not.toHaveBeenCalled();
    expect(f.notes.patch).not.toHaveBeenCalled();
  });

  it("checks the frozen deletion hash in a new observation after tombstone activation", async () => {
    const f = withJointObservation(setup());
    const observe = f.observe.getMockImplementation()!;
    f.observe.mockImplementation(async (id, ctx) => {
      if (f.observe.mock.calls.length === 2) targetNote(f)!.entryHash = nextHash;
      return observe(id, ctx);
    });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.notes.patch).not.toHaveBeenCalled();
    expect(f.documents.get(bookId)?.tombstones).toMatchObject([{ status: "pending", expectedEntryHash: hash }]);
  });

  it("does not treat joint missing as virgin creation; explicit legacy null still permits original first materialization", async () => {
    const f = withJointObservation(creationSetup(true));
    expect(await f.service.apply(createCommand(), context())).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(f.store.writeBook).not.toHaveBeenCalled();
    expect(f.notes.load).not.toHaveBeenCalled();
    f.observe.mockClear();
    f.observe.mockResolvedValue(okResult(context().operationId, null));
    expect((await f.service.apply(createCommand(), context())).ok).toBe(true);
    expect(f.observe).toHaveBeenCalledTimes(1);
    expect(f.notes.patch.mock.calls[0][0].payload.requireExistingFile).toBeUndefined();
  });

  it.each(["throw", "foreign-path", "malformed-aggregate"] as const)("rejects %s joint evidence without fallback or writes", async fault => {
    const f = withJointObservation(setup());
    const observe = f.observe.getMockImplementation()!;
    f.observe.mockImplementation(async (id, ctx) => {
      if (fault === "throw") throw new Error("observation failed");
      const result = await observe(id, ctx);
      if (result.ok && result.value) {
        if (fault === "foreign-path") result.value.binding.notePath = "ob-ebook/notes/foreign.md";
        else result.value.aggregate.units[0].entryHash = "invalid";
      }
      return result;
    });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: fault === "throw" ? "failed" : "security-rejected" } });
    expect(f.notes.load).not.toHaveBeenCalled();
    expect(f.store.writeBook).not.toHaveBeenCalled();
    expect(f.notes.patch).not.toHaveBeenCalled();
  });
});

describe("G3 typed highlight creation", () => {
  it.each([undefined, "yellow", "green", "blue", "pink"] as const)("creates pending then consistent with color=%s and no attached note", async (color) => {
    const f = creationSetup(true); const intent = createIntent(); if (color) intent.color = color;
    const result = await f.service.apply(createCommand(intent), context());
    expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", bookId, annotationId, revision: 2, reused: false } });
    expect(f.store.writeBook.mock.calls.map(([req]) => [req.payload.revision, (req.payload.annotations as AnnotationV3[])[0].projectionState])).toEqual([[1, "pending"], [2, "consistent"]]);
    expect(f.documents.get(bookId)!.annotations[0]).toMatchObject({ color: color ?? "yellow", excerpt: "text", sectionPath: ["Chapter"], locator: { kind: "epub-text", href: "chapter.xhtml" } });
    expect(targetNote(f)?.noteMarkdown).toBeNull(); expect(targetNote(f)?.entryHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(f.notes.patch.mock.calls[0][0].payload).toEqual({ operation: "create-unit", annotationCreatedAt: updatedAt, excerpt: "text", bookTitle: "Title", chapterTitle: "Chapter" });
    expect(f.store.writeState).not.toHaveBeenCalled(); expect(f.store.stageSource).not.toHaveBeenCalled();
    expect(f.dependencies.publicationService.open).not.toHaveBeenCalled();
  });
  it("requires existing Markdown at the write seam for owned-file creation without persisting the runtime flag", async () => {
    const f = creationSetup(); expect((await f.service.apply(createCommand(), context())).ok).toBe(true);
    expect(f.notes.patch.mock.calls[0][0].payload).toEqual({ operation: "create-unit", annotationCreatedAt: updatedAt, excerpt: "text", bookTitle: "Title", chapterTitle: "Chapter", requireExistingFile: true });
    expect(JSON.stringify(f.documents.get(bookId))).not.toContain("requireExistingFile");
    expect(f.aggregates.get(bookId)!.units[0]).toMatchObject({ annotationId: otherAnnotationId, entryHash: hash, noteMarkdown: "preserved" });
  });
  it.each(["point", "blank", "unsafe", "unknown", "envelope", "getter", "foreign", "revision", "source", "tombstone", "opaque", "capacity"])("makes zero mutations for %s", async (problem) => {
    const f = creationSetup(); const intent = createIntent(); let cmd = createCommand(intent); let ctx = context();
    if (problem === "point") { intent.locator.payload.range.end = 0; intent.locator.payload.quote.exact = ""; }
    if (problem === "blank") { intent.locator.payload.quote.exact = "    "; }
    if (problem === "unsafe") intent.locator.payload.href = "../chapter.xhtml";
    if (problem === "unknown") cmd.payload = { ...cmd.payload, userMarkdown: "not allowed" };
    if (problem === "envelope") Object.assign(cmd, { extra: "not allowed" });
    if (problem === "getter") Object.defineProperty(cmd, "kind", { enumerable: true, get: () => { throw new Error("getter must not run"); } });
    if (problem === "foreign") ctx = { ...ctx, bookId: otherBookId };
    if (problem === "revision") cmd.payload = { ...cmd.payload, expectedRevision: 1 };
    if (problem === "source") cmd.payload = { ...cmd.payload, expectedSource: { ...intent.expectedSource, byteSize: 11 } };
    if (problem === "tombstone") f.documents.set(bookId, { ...f.documents.get(bookId)!, tombstones: [{ annotationId, status: "finalized", expectedEntryHash: hash, createdAt: timestamp, finalizedAt: timestamp }] });
    if (problem === "opaque") f.documents.set(bookId, { ...f.documents.get(bookId)!, annotations: [annotation(otherAnnotationId)] });
    if (problem === "capacity") { f.documents.set(bookId, { ...f.documents.get(bookId)!, revision: Number.MAX_SAFE_INTEGER - 1 }); cmd.payload = { ...cmd.payload, expectedRevision: Number.MAX_SAFE_INTEGER - 1 }; }
    expect((await f.service.apply(cmd, ctx)).ok).toBe(false);
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("reuses same-id and different-id exact selectors without using opaque hints as identity or recoloring", async () => {
    const f = creationSetup(); const cmd = createCommand(); expect((await f.service.apply(cmd, context())).ok).toBe(true);
    f.store.writeBook.mockClear(); f.notes.patch.mockClear();
    expect(await createV3ReaderDataService(f.dependencies).apply(cmd, context())).toMatchObject({ ok: true, value: { annotationId, reused: true, revision: 2 } });
    const hintOnly = createIntent(); hintOnly.locator.payload.cfi = "new-opaque-retry-hint";
    expect(await f.service.apply(createCommand(hintOnly), context())).toMatchObject({ ok: true, value: { annotationId, reused: true } });
    const intent = createIntent(); intent.annotationId = orphanId; intent.color = "pink"; intent.locator.payload.cfi = "opaque-new-hint";
    expect(await f.service.apply(createCommand(intent), context())).toMatchObject({ ok: true, value: { annotationId, reused: true } });
    expect(f.documents.get(bookId)!.annotations.find((item) => item.annotationId === annotationId)!.color).toBe("yellow");
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["hash", "body", "excerpt", "unit-removed", "duplicate", "source", "note-binding", "target-json"])
  ("consistent reuse refuses a changed live proof during readback: %s", async (change) => {
    const f = creationSetup(); expect((await f.service.apply(createCommand(), context())).ok).toBe(true);
    f.store.writeBook.mockClear(); f.notes.patch.mockClear();
    const load = f.notes.load.getMockImplementation()!;
    f.notes.load.mockImplementationOnce(async (id, ctx) => {
      const result = await load(id, ctx); const aggregate = f.aggregates.get(id)!;
      const target = aggregate.units.find((unit) => unit.annotationId === annotationId)!;
      if (change === "unit-removed") f.aggregates.set(id, { ...aggregate, units: aggregate.units.filter((unit) => unit.annotationId !== annotationId) });
      else if (change === "duplicate") f.aggregates.set(id, { ...aggregate, units: [...aggregate.units, target] });
      else if (["hash", "body", "excerpt"].includes(change)) f.aggregates.set(id, { ...aggregate,
        units: aggregate.units.map((unit) => unit.annotationId === annotationId ? { ...unit,
          ...(change === "hash" ? { entryHash: hash } : change === "body" ? { noteMarkdown: "external body" } : { excerpt: "external quote" }) } : unit) });
      else {
        const doc = structuredClone(f.documents.get(id)!);
        if (change === "source") doc.source.byteSize++;
        if (change === "note-binding") doc.note.path = "notes/replacement.md";
        if (change === "target-json") doc.annotations = doc.annotations.map((item) => item.annotationId === annotationId ? { ...item, color: "blue" } : item);
        f.documents.set(id, doc);
      }
      return result;
    });
    expect(await f.service.apply(createCommand(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["missing-unit", "missing-file", "duplicate", "detached", "tombstone"])
  ("consistent reuse still rejects %s without mutations", async (problem) => {
    const f = creationSetup(); expect((await f.service.apply(createCommand(), context())).ok).toBe(true);
    const aggregate = f.aggregates.get(bookId)!; const target = aggregate.units.find((unit) => unit.annotationId === annotationId)!;
    if (problem === "missing-unit") f.aggregates.set(bookId, { ...aggregate, units: aggregate.units.filter((unit) => unit.annotationId !== annotationId) });
    if (problem === "missing-file") f.aggregates.delete(bookId);
    if (problem === "duplicate") f.aggregates.set(bookId, { ...aggregate, units: [...aggregate.units, target] });
    if (problem === "detached") { const doc = f.documents.get(bookId)!; f.documents.set(bookId, { ...doc,
      annotations: doc.annotations.map((item) => item.annotationId === annotationId ? { ...item, projectionState: "detached" } : item) }); }
    if (problem === "tombstone") { const doc = f.documents.get(bookId)!; f.documents.set(bookId, { ...doc,
      tombstones: [{ annotationId, status: "pending", expectedEntryHash: target.entryHash, createdAt: updatedAt }] }); }
    f.store.writeBook.mockClear(); f.notes.patch.mockClear();
    expect((await f.service.apply(createCommand(), context())).ok).toBe(false);
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("rejects partial overlap and mismatching same-id retry instead of merging", async () => {
    const f = creationSetup(); expect((await f.service.apply(createCommand(), context())).ok).toBe(true);
    const overlap = createIntent(); overlap.annotationId = orphanId; overlap.locator.payload.range = { unit: "utf16", start: 2, end: 6 };
    f.store.writeBook.mockClear(); f.notes.patch.mockClear();
    expect(await f.service.apply(createCommand(overlap), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    const changed = createIntent(); changed.color = "blue";
    expect(await f.service.apply(createCommand(changed), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["pending-throw", "pending-error", "pending-readback", "patch-failure", "patch-throw", "patch-error", "receipt", "finalize-failure", "finalize-throw", "finalize-error", "finalize-readback"])("restarts with an owned existing Markdown file after %s with observed rather than assumed commits", async (boundary) => {
    const f = creationSetup(); const write = f.store.writeBook.getMockImplementation()!; const patch = f.notes.patch.getMockImplementation()!;
    f.store.writeBook.mockImplementation(async (req, ctx) => {
      const pending = req.payload.revision === 1;
      if (!pending && boundary === "finalize-failure") { f.store.writeBook.mockImplementation(write); return failure(); }
      const result = await write(req, ctx);
      if (boundary === (pending ? "pending-throw" : "finalize-throw")) { f.store.writeBook.mockImplementation(write); throw new Error("committed then threw"); }
      if (boundary === (pending ? "pending-error" : "finalize-error")) { f.store.writeBook.mockImplementation(write); return failure(); }
      if (boundary === (pending ? "pending-readback" : "finalize-readback")) f.store.readBook.mockResolvedValueOnce(failure());
      return result;
    });
    f.notes.patch.mockImplementationOnce(async (req, ctx) => {
      if (boundary === "patch-failure") return failure();
      const result = await patch(req, ctx);
      if (boundary === "patch-throw") throw new Error("MD committed then threw");
      if (boundary === "patch-error") return failure();
      if (boundary === "receipt" && result.ok) return okResult(ctx.operationId, { ...result.value, entryHash: hash });
      return result;
    });
    const first = await f.service.apply(createCommand(), context());
    expect(first).toMatchObject({ ok: false, error: { code: "partial" } });
    if (["patch-throw", "patch-error", "receipt", "finalize-throw", "finalize-error", "finalize-readback"].includes(boundary)) expect(first).toMatchObject({ error: { cause: { observedCommitted: true } } });
    f.store.writeBook.mockImplementation(write);
    expect(await createV3ReaderDataService(f.dependencies).apply(createCommand(), context())).toMatchObject({ ok: true, value: { revision: 2 } });
    expect(f.documents.get(bookId)!.annotations.find((item) => item.annotationId === annotationId)!.projectionState).toBe("consistent");
    expect(f.aggregates.get(bookId)!.units).toHaveLength(2);
    expect(f.aggregates.get(bookId)!.units[0]).toMatchObject({ annotationId: otherAnnotationId, entryHash: hash, noteMarkdown: "preserved" });
  });
  it.each(["quote", "note", "hash", "duplicate", "missing"])("preserves user-edited pending Markdown on retry/reconcile: %s", async (problem) => {
    const f = creationSetup(true); const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { await patch(req, ctx); return failure(); });
    expect((await f.service.apply(createCommand(), context())).ok).toBe(false);
    const aggregate = f.aggregates.get(bookId)!; const unit = aggregate.units[0];
    if (problem === "missing") f.aggregates.delete(bookId);
    else f.aggregates.set(bookId, { bookId, units: problem === "duplicate" ? [unit, unit] : [{ ...unit,
      ...(problem === "quote" ? { excerpt: "edit" } : problem === "note" ? { noteMarkdown: "User" } : { entryHash: hash }) }] });
    const before = structuredClone(f.documents.get(bookId)); const md = structuredClone(f.aggregates.get(bookId));
    f.store.writeBook.mockClear(); f.notes.patch.mockClear();
    // Reconcile must not interpret a missing whole file as an owned empty aggregate.
    expect(await createV3ReaderDataService(f.dependencies).apply(createCommand(), context())).toMatchObject({ ok: false, error: { code: problem === "missing" ? "partial" : "conflict" } });
    expect((await createV3ReaderDataService(f.dependencies).reconcile(bookId, context())).ok).toBe(true);
    expect(f.documents.get(bookId)).toEqual(before); expect(f.aggregates.get(bookId)).toEqual(md);
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("uses the final two safe revisions but never patches an exhausted pending creation", async () => {
    const f = creationSetup(true); f.documents.set(bookId, { ...f.documents.get(bookId)!, revision: Number.MAX_SAFE_INTEGER - 2 });
    const intent = createIntent(); intent.expectedRevision = Number.MAX_SAFE_INTEGER - 2;
    expect(await f.service.apply(createCommand(intent), context())).toMatchObject({ ok: true, value: { revision: Number.MAX_SAFE_INTEGER } });
    const exhausted = creationSetup(); exhausted.notes.patch.mockResolvedValueOnce(failure());
    expect((await exhausted.service.apply(createCommand(), context())).ok).toBe(false);
    exhausted.documents.set(bookId, { ...exhausted.documents.get(bookId)!, revision: Number.MAX_SAFE_INTEGER });
    exhausted.store.writeBook.mockClear(); exhausted.notes.patch.mockClear();
    expect(await createV3ReaderDataService(exhausted.dependencies).apply(createCommand(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(exhausted.store.writeBook).not.toHaveBeenCalled(); expect(exhausted.notes.patch).not.toHaveBeenCalled();
  });
  it("reconciles the canonical unit committed before a patch error without rewriting Markdown", async () => {
    const f = creationSetup(true); const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { await patch(req, ctx); throw new Error("after MD activation"); });
    expect((await f.service.apply(createCommand(), context())).ok).toBe(false);
    f.notes.patch.mockClear();
    expect(await createV3ReaderDataService(f.dependencies).reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "recovered-pending", annotationId }] } });
    expect(f.documents.get(bookId)!.revision).toBe(2); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["source", "note", "annotation"])("does not finalize a replaced %s after Markdown commit", async (field) => {
    const f = creationSetup(); const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx); const doc = f.documents.get(bookId)!;
      const edited = structuredClone(doc);
      if (field === "source") edited.source.sha256 = "b".repeat(64);
      if (field === "note") edited.note.path = "notes/elsewhere.md";
      if (field === "annotation") edited.annotations = edited.annotations.map((item) => item.annotationId === annotationId ? { ...item, color: "pink" } : item);
      f.documents.set(bookId, edited);
      return result; });
    expect(await f.service.apply(createCommand(), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.store.writeBook).toHaveBeenCalledTimes(1);
  });
  it("merges unrelated fresh JSON edits after Markdown activation", async () => {
    const f = creationSetup(); const patch = f.notes.patch.getMockImplementation()!; const other = f.aggregates.get(bookId)!.units[0];
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx); const doc = f.documents.get(bookId)!;
      f.documents.set(bookId, { ...doc, revision: doc.revision + 1, libraryMetadata: { tags: ["external"] },
        annotations: doc.annotations.map((item) => item.annotationId === otherAnnotationId ? { ...item, color: "blue" } : item) }); return result; });
    expect(await f.service.apply(createCommand(), context())).toMatchObject({ ok: true, value: { revision: 3 } });
    expect(f.documents.get(bookId)!.libraryMetadata).toEqual({ tags: ["external"] });
    expect(f.documents.get(bookId)!.annotations[0].color).toBe("blue"); expect(f.aggregates.get(bookId)!.units[0]).toEqual(other);
  });
  it.each(["pending", "markdown", "final"])("reports actual progress when cancelled after %s dispatch", async (boundary) => {
    const f = creationSetup(true); const controller = new AbortController();
    const write = f.store.writeBook.getMockImplementation()!; const patch = f.notes.patch.getMockImplementation()!;
    f.store.writeBook.mockImplementation(async (req, ctx) => { const result = await write(req, ctx); if (req.payload.revision === (boundary === "pending" ? 1 : boundary === "final" ? 2 : -1)) controller.abort(); return result; });
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx); if (boundary === "markdown") controller.abort(); return result; });
    expect(await f.service.apply(createCommand(), context(controller))).toMatchObject(boundary === "pending"
      ? { ok: false, error: { code: "partial" } } : { ok: true, value: { revision: 2 } });
    expect(f.documents.get(bookId)!.revision).toBe(boundary === "pending" ? 1 : 2);
  });
  it("holds creation's queue through final Markdown verification while another book proceeds", async () => {
    const f = creationSetup(true); const gate = deferred(); const load = f.notes.load.getMockImplementation()!;
    let finalLoad = false;
    f.notes.load.mockImplementation(async (id, ctx) => {
      if (id === bookId && !finalLoad && f.documents.get(id)!.annotations[0]?.projectionState === "consistent") {
        finalLoad = true; await gate.promise;
      }
      return load(id, ctx);
    });
    const creating = f.service.apply(createCommand(), context());
    await vi.waitFor(() => expect(f.store.writeBook).toHaveBeenCalledTimes(2));
    const reads = f.store.readBook.mock.calls.length;
    const color = f.service.apply(command("set-color", { expectedRevision: 2, color: "blue" }), context());
    const state = f.service.saveReadingState(bookId, readingPatch(), context());
    await Promise.resolve(); expect(f.store.readBook).toHaveBeenCalledTimes(reads);
    expect((await f.service.apply(command("set-note", { expectedEntryHash: hash, userMarkdown: "parallel" }, otherBookId), context())).ok).toBe(true);
    gate.release(); expect((await creating).ok).toBe(true); expect((await color).ok).toBe(true);
    expect(await state).toMatchObject({ ok: false, error: { code: "unsupported" } });
  });
  it("captures nested DTOs/context and keeps creation in the shared queue through final proof", async () => {
    const f = creationSetup(true); const gate = deferred(); const read = f.store.readBook.getMockImplementation()!;
    f.store.readBook.mockImplementationOnce(async (id, ctx) => { await gate.promise; return read(id, ctx); });
    const intent = createIntent(); const cmd = createCommand(intent); const operation = context();
    const creating = f.service.apply(cmd, operation);
    await vi.waitFor(() => expect(f.store.readBook).toHaveBeenCalledTimes(1));
    intent.locator.payload.quote.exact = "evil"; intent.expectedSource.byteSize = 999; (intent.sectionPath as string[])[0] = "evil";
    Object.assign(operation, { bookId: otherBookId, operationId: "mutated", generation: 99 });
    const color = f.service.apply(command("set-color", { expectedRevision: 2, color: "green" }), context());
    const controller = new AbortController(); const cancelled = f.service.apply(createCommand(), context(controller)); controller.abort();
    gate.release(); expect(await creating).toMatchObject({ ok: true, operationId: "semantic-op", value: { revision: 2 } });
    expect(await color).toMatchObject({ ok: true, value: { revision: 3, color: "green" } });
    expect(await cancelled).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.documents.get(bookId)!.annotations[0]).toMatchObject({ excerpt: "text", sectionPath: ["Chapter"] });
  });
});

describe("G3 semantic note writes", () => {
  it.each(["set-note", "edit-note"])("%s preserves JSON exactly and verifies note body, hash, and non-target units", async (kind) => {
    const f = setup(); const before = structuredClone(f.documents.get(bookId)); const other = structuredClone(f.aggregates.get(bookId)!.units[1]);
    expect(await f.service.apply(command(kind), context())).toMatchObject({ ok: true, value: { kind: "note-updated", revision: 1, entryHash: nextHash } });
    expect(f.documents.get(bookId)).toEqual(before); expect(targetNote(f)?.noteMarkdown).toBe("user draft");
    expect(f.aggregates.get(bookId)!.units[1]).toEqual(other);
    expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.store.writeState).not.toHaveBeenCalled();
    expect(f.notes.patch.mock.calls[0][0]).toMatchObject({ precondition: { kind: "update", expectedEntryHash: hash }, payload: { operation: "set-note", noteMarkdown: "user draft" } });
  });
  it.each(["set-note", "edit-note", "remove-note"])("%s preserves an independently edited Markdown excerpt when the current hash matches", async (kind) => {
    const f = setup("existing"); const currentHash = `sha256:${"c".repeat(64)}`;
    const aggregate = f.aggregates.get(bookId)!;
    f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], entryHash: currentHash, excerpt: "user-edited readable quotation" }, aggregate.units[1]] });
    const before = structuredClone(f.documents.get(bookId));
    expect(await f.service.apply(command(kind, { expectedEntryHash: currentHash, ...(kind === "remove-note" ? {} : { userMarkdown: "new user draft" }) }), context()))
      .toMatchObject({ ok: true, value: { kind: kind === "remove-note" ? "note-removed" : "note-updated", entryHash: nextHash, revision: 1 } });
    expect(targetNote(f)?.excerpt).toBe("user-edited readable quotation");
    expect(targetNote(f)?.noteMarkdown).toBe(kind === "remove-note" ? null : "new user draft");
    expect(f.documents.get(bookId)).toEqual(before);
    expect(f.aggregates.get(bookId)!.units[1]).toEqual(aggregate.units[1]);
    expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it("treats an existing empty note as attached and requires explicit remove-note", async () => {
    const f = setup("");
    expect(await f.service.apply(command("set-note", { expectedEntryHash: hash, userMarkdown: "" }), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.apply(command("remove-note", { expectedEntryHash: hash }), context())).toMatchObject({ ok: true, value: { kind: "note-removed" } });
    expect(f.notes.patch).toHaveBeenCalledTimes(1);
  });
  it("refuses to patch after an external BookDocument change during the initial Markdown load", async () => {
    const f = setup(); const load = f.notes.load.getMockImplementation()!;
    f.notes.load.mockImplementationOnce(async (id, ctx) => { const result = await load(id, ctx); pending(f); return result; });
    expect(await f.service.apply(command(), context())).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("uses explicit remove-note and never deletes the managed unit", async () => {
    const f = setup("existing");
    expect(await f.service.apply(command("remove-note", { expectedEntryHash: hash }), context())).toMatchObject({ ok: true, value: { kind: "note-removed", revision: 1, entryHash: nextHash } });
    expect(targetNote(f)?.noteMarkdown).toBeNull(); expect(f.aggregates.get(bookId)!.units).toHaveLength(2); expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it.each([null, "existing"])("rejects an empty edit without inserting headings (existing=%s)", async (body) => {
    const f = setup(body); expect(await f.service.apply(command("set-note", { expectedEntryHash: hash, userMarkdown: " \n" }), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } }); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("rejects absent remove-note and missing/inconsistent/tombstoned targets", async () => {
    const f = setup(); expect(await f.service.apply(command("remove-note", { expectedEntryHash: hash }), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    for (const state of ["pending", "detached"] as const) {
      f.documents.set(bookId, { ...document(), annotations: [{ ...annotation(), projectionState: state }] });
      expect(await f.service.apply(command(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    }
    f.documents.set(bookId, document()); pending(f);
    expect(await f.service.apply(command(), context())).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["hash", "duplicate", "wrong-book", "unsafe", "schema", "missing-unit", "missing-file"])("fails closed before patch for %s", async (problem) => {
    const f = setup(); const aggregate = f.aggregates.get(bookId)!;
    if (problem === "hash") f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], entryHash: nextHash }] });
    if (problem === "duplicate") f.aggregates.set(bookId, { ...aggregate, units: [...aggregate.units, aggregate.units[0]] });
    if (problem === "wrong-book") f.aggregates.set(bookId, { ...aggregate, bookId: otherBookId });
    if (problem === "unsafe") f.aggregates.set(bookId, { ...aggregate, rawDocument: "forbidden" } as unknown as MarkdownAggregate);
    if (problem === "schema") f.aggregates.set(bookId, { ...aggregate, schemaVersion: 99 } as unknown as MarkdownAggregate);
    if (problem === "missing-unit") f.aggregates.set(bookId, { ...aggregate, units: [] });
    if (problem === "missing-file") f.aggregates.delete(bookId);
    expect((await f.service.apply(command(), context())).ok).toBe(false); expect(f.notes.patch).not.toHaveBeenCalled(); expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it.each(["bad-hash", "uppercase-hash", "bad-ann", "wrong-scope", "wrong-document", "bad-document"])("rejects %s", async (problem) => {
    const f = setup(); let cmd = command(); let ctx = context();
    if (problem === "bad-hash") cmd = command("set-note", { expectedEntryHash: "sha256:abc", userMarkdown: "draft" });
    if (problem === "uppercase-hash") cmd = command("set-note", { expectedEntryHash: `sha256:${"A".repeat(64)}`, userMarkdown: "draft" });
    if (problem === "bad-ann") cmd = { ...cmd, annotationId: "not-a-uuid" };
    if (problem === "wrong-scope") ctx = { ...ctx, bookId: otherBookId };
    if (problem === "wrong-document") f.documents.set(bookId, document(otherBookId));
    if (problem === "bad-document") f.documents.set(bookId, { ...document(), schemaVersion: 99 } as unknown as BookDocumentV3);
    expect((await f.service.apply(cmd, ctx)).ok).toBe(false); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["receipt", "create-receipt", "malformed-result", "readback-throws", "readback-failed", "target-body", "target-disappears", "non-target", "excerpt", "patch-throws"])("reports partial after possibly committed patch: %s", async (problem) => {
    const f = setup(); const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => {
      const result = await patch(req, ctx);
      if (problem === "patch-throws") throw new Error("activated then threw");
      if (problem === "malformed-result") return null as unknown as Result<MarkdownPatchReceipt>;
      if (problem === "receipt") return okResult(ctx.operationId, { ...(result as { ok: true; value: MarkdownPatchReceipt }).value, bookId: otherBookId });
      if (problem === "create-receipt") return okResult(ctx.operationId, { bookId, annotationId, operation: "create-unit", previousEntryHash: null, entryHash: nextHash, removed: false });
      if (problem === "readback-throws") f.notes.load.mockRejectedValueOnce(new Error("readback"));
      if (problem === "readback-failed") f.notes.load.mockResolvedValueOnce(failure());
      const aggregate = f.aggregates.get(bookId)!;
      if (problem === "target-body") f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], noteMarkdown: "not requested" }, aggregate.units[1]] });
      if (problem === "target-disappears") f.aggregates.set(bookId, { ...aggregate, units: [aggregate.units[1]] });
      if (problem === "non-target") f.aggregates.set(bookId, { ...aggregate, units: [aggregate.units[0], { ...aggregate.units[1], noteMarkdown: "changed" }] });
      if (problem === "excerpt") f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], excerpt: "changed" }, aggregate.units[1]] });
      return result;
    });
    expect(await f.service.apply(command(), context())).toMatchObject({ ok: false, error: { code: "partial" } }); expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it("verifies committed notes using a signal independent of view cancellation", async () => {
    const f = setup(); const controller = new AbortController(); const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx); controller.abort(); return result; });
    expect((await f.service.apply(command(), context(controller))).ok).toBe(true);
    expect(f.notes.load.mock.calls[1][1].signal.aborted).toBe(false);
  });
});

describe("G3 deletion recovery", () => {
  it("retains annotation in pending, proves Markdown removal, then finalizes in a later revision", async () => {
    const f = setup(); const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementation(async (req, ctx) => { if (req.payload.revision === 2) expect(req.payload.annotations).toEqual(document().annotations); return write(req, ctx); });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: true, value: { kind: "annotation-removed", mode: "without-note", revision: 3 } });
    // The extra fresh read after the first Markdown load preserves unrelated edits before pending creation.
    expect(f.events).toEqual(["read-book", "load-notes", "read-book", "write-pending", "read-book", "read-book", "load-notes", "patch-remove-unit", "load-notes", "read-book", "load-notes", "write-finalized", "read-book", "load-notes"]);
    expect(f.documents.get(bookId)!.tombstones).toEqual([{ annotationId, status: "finalized", expectedEntryHash: hash, createdAt: updatedAt, finalizedAt: updatedAt }]);
    expect(f.documents.get(bookId)!.annotations.map((a) => a.annotationId)).toEqual([otherAnnotationId]);
    expect(f.store.writeState).not.toHaveBeenCalled();
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: true, value: { revision: 3 } }); expect(f.store.writeBook).toHaveBeenCalledTimes(2); expect(f.notes.patch).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])("permits current-hash deletion after the readable quote was independently edited (combined=%s)", async (combined) => {
    const f = setup(combined ? "attached" : null); const currentHash = `sha256:${"c".repeat(64)}`;
    const aggregate = f.aggregates.get(bookId)!;
    f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], entryHash: currentHash, excerpt: "user-edited readable quotation" }, aggregate.units[1]] });
    expect(await f.service.apply(command(combined ? "remove-highlight-and-note" : "remove-highlight", { expectedEntryHash: currentHash, ...(combined ? { confirmed: true } : {}) }), context()))
      .toMatchObject({ ok: true, value: { kind: "annotation-removed", mode: combined ? "with-note" : "without-note", revision: 3 } });
    expect(f.documents.get(bookId)!.tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: currentHash });
    expect(targetNote(f)).toBeUndefined();
  });
  it.each(["retry", "reconcile"])("recovers a matching pending deletion whose original readable quote differs from JSON (%s)", async (action) => {
    const f = setup(); const aggregate = f.aggregates.get(bookId)!;
    f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], excerpt: "quotation edited before deletion began" }, aggregate.units[1]] });
    pending(f);
    const result = action === "retry" ? await f.service.apply(remove(), context()) : await f.service.reconcile(bookId, context());
    expect(result.ok).toBe(true);
    expect(f.documents.get(bookId)!.tombstones?.[0].status).toBe("finalized");
    expect(targetNote(f)).toBeUndefined();
  });
  it("rejects attached notes for simple removal and requires explicit confirmed combined intent", async () => {
    const f = setup("note"); expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.apply(command("remove-highlight-and-note", { expectedEntryHash: hash }), context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.store.writeBook).not.toHaveBeenCalled();
    expect(await f.service.apply(remove(true), context())).toMatchObject({ ok: true, value: { mode: "with-note" } });
  });
  it.each(["missing", "changed", "duplicate", "max-revision"])("does not start tombstone for initial %s", async (problem) => {
    const f = setup(); const aggregate = f.aggregates.get(bookId)!;
    if (problem === "missing") f.aggregates.set(bookId, { ...aggregate, units: [] });
    if (problem === "changed") f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], entryHash: nextHash }] });
    if (problem === "duplicate") f.aggregates.set(bookId, { ...aggregate, units: [...aggregate.units, aggregate.units[0]] });
    if (problem === "max-revision") f.documents.set(bookId, { ...document(), revision: Number.MAX_SAFE_INTEGER - 1 });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["pending-readback", "reload", "patch-failure", "patch-throws", "receipt", "create-receipt", "markdown-readback", "finalization-read", "finalization-write", "finalization-readback"])("survives %s and restarts from the same persisted stores", async (problem) => {
    const f = setup(); const write = f.store.writeBook.getMockImplementation()!; const patch = f.notes.patch.getMockImplementation()!;
    f.store.writeBook.mockImplementationOnce(async (req, ctx) => {
      const result = await write(req, ctx);
      if (problem === "pending-readback") f.store.readBook.mockResolvedValueOnce(failure());
      if (problem === "reload") f.notes.load.mockRejectedValueOnce(new Error("reload"));
      return result;
    });
    f.notes.patch.mockImplementationOnce(async (req, ctx) => {
      if (problem === "patch-failure") return failure();
      const result = await patch(req, ctx);
      if (problem === "patch-throws") throw new Error("after removal");
      if (problem === "receipt") return okResult(ctx.operationId, { ...(result as { ok: true; value: MarkdownPatchReceipt }).value, removed: false });
      if (problem === "create-receipt") return okResult(ctx.operationId, { bookId, annotationId, operation: "create-unit", previousEntryHash: null, entryHash: nextHash, removed: false });
      if (problem === "markdown-readback") f.notes.load.mockResolvedValueOnce(failure());
      if (problem === "finalization-read") f.store.readBook.mockRejectedValueOnce(new Error("final read"));
      if (problem === "finalization-write") f.store.writeBook.mockResolvedValueOnce(failure());
      if (problem === "finalization-readback") f.store.writeBook.mockImplementationOnce(async (request, operation) => { const value = await write(request, operation); f.store.readBook.mockResolvedValueOnce(failure()); return value; });
      return result;
    });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    const persisted = f.documents.get(bookId)!; expect(persisted.tombstones![0].expectedEntryHash).toBe(hash);
    if (persisted.tombstones![0].status === "pending") expect(persisted.annotations.some((a) => a.annotationId === annotationId)).toBe(true);
    const restarted = createV3ReaderDataService(f.dependencies);
    expect(await restarted.apply(remove(), context())).toMatchObject({ ok: true, value: { revision: 3 } });
    expect(f.documents.get(bookId)!.tombstones![0].status).toBe("finalized");
  });
  it.each(["pending", "finalized"])("preserves committed %s and the original exception when Store throws", async (boundary) => {
    const f = setup(); const write = f.store.writeBook.getMockImplementation()!; const thrown = new Error("Store activated then threw");
    f.store.writeBook.mockImplementation(async (req, ctx) => { const result = await write(req, ctx);
      if (req.payload.revision === (boundary === "pending" ? 2 : 3)) throw thrown;
      return result; });
    const result = await f.service.apply(remove(), context());
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    if (!result.ok) expect(boundary === "pending" ? result.error.cause : (result.error.cause as { cause: unknown }).cause).toBe(thrown);
    expect(f.documents.get(bookId)!.tombstones![0].status).toBe(boundary);
    f.store.writeBook.mockImplementation(write);
    expect((await createV3ReaderDataService(f.dependencies).apply(remove(), context())).ok).toBe(true);
    expect(f.documents.get(bookId)!.tombstones![0].status).toBe("finalized");
  });
  it.each(["missing-file", "restored-unit", "duplicate"])("rechecks owned absence against external %s before finalization", async (problem) => {
    const f = setup(); const patch = f.notes.patch.getMockImplementation()!; const read = f.store.readBook.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx);
      f.store.readBook.mockImplementationOnce(async (id, operation) => {
        const doc = await read(id, operation);
        if (problem === "missing-file") f.aggregates.delete(bookId);
        else { const aggregate = f.aggregates.get(bookId)!; const restored = { annotationId, entryHash: nextHash };
          f.aggregates.set(bookId, { ...aggregate, units: problem === "duplicate" ? [...aggregate.units, restored, restored] : [...aggregate.units, restored] }); }
        return doc;
      }); return result;
    });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.documents.get(bookId)!.tombstones![0].status).toBe("pending"); expect(f.store.writeBook).toHaveBeenCalledTimes(1);
  });
  it("reports the actual finalized revision if an external editor restores Markdown during JSON activation", async () => {
    const f = setup(); const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementation(async (req, ctx) => { const result = await write(req, ctx);
      if (req.payload.revision === 3) { const aggregate = f.aggregates.get(bookId)!; f.aggregates.set(bookId, { ...aggregate, units: [...aggregate.units, { annotationId, entryHash: nextHash }] }); }
      return result; });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "partial", cause: { committedRevision: 3, annotationId } } });
    expect(f.documents.get(bookId)!.tombstones![0].status).toBe("finalized"); expect(f.documents.get(bookId)!.annotations.some((item) => item.annotationId === annotationId)).toBe(false);
  });
  it("finishes at the final safe revision but never patches an already exhausted pending deletion", async () => {
    const f = setup(); f.documents.set(bookId, { ...document(), revision: Number.MAX_SAFE_INTEGER - 2 });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: true, value: { revision: Number.MAX_SAFE_INTEGER } });
    const exhausted = setup(); pending(exhausted); exhausted.documents.set(bookId, { ...exhausted.documents.get(bookId)!, revision: Number.MAX_SAFE_INTEGER });
    expect(await exhausted.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(exhausted.notes.patch).not.toHaveBeenCalled();
  });
  it("rejects an initially missing whole file without creating a tombstone", async () => {
    const f = setup(); f.aggregates.delete(bookId);
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "conflict", cause: { code: "missing" } } }); expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it("checks the frozen hash again after pending was committed", async () => {
    const f = setup(); const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementationOnce(async (req, ctx) => { const result = await write(req, ctx); const aggregate = f.aggregates.get(bookId)!; f.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], entryHash: nextHash }, aggregate.units[1]] }); return result; });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(f.notes.patch).not.toHaveBeenCalled(); expect(f.documents.get(bookId)!.tombstones![0].status).toBe("pending");
    expect(await createV3ReaderDataService(f.dependencies).apply(command("remove-highlight", { expectedEntryHash: nextHash }), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
  });
  it.each(["annotation", "tombstone"])("refuses to finalize an externally replaced %s while preserving unrelated edits", async (problem) => {
    const f = setup(); const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx); const doc = f.documents.get(bookId)!;
      f.documents.set(bookId, problem === "annotation" ? { ...doc, annotations: [{ ...doc.annotations[0], excerpt: "external replacement" }, doc.annotations[1]] }
        : { ...doc, tombstones: [{ ...doc.tombstones![0], createdAt: timestamp }] }); return result; });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "partial" } }); expect(f.documents.get(bookId)!.tombstones![0].status).toBe("pending");
  });
  it("preserves unrelated external BookDocument edits before finalization", async () => {
    const f = setup(); const patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx); const doc = f.documents.get(bookId)!;
      f.documents.set(bookId, { ...doc, revision: doc.revision + 1, libraryMetadata: { tags: ["external"] }, annotations: [doc.annotations[0], { ...doc.annotations[1], color: "blue" }] }); return result; });
    expect(await f.service.apply(remove(), context())).toMatchObject({ ok: true, value: { revision: 4 } });
    expect(f.documents.get(bookId)!.libraryMetadata).toEqual({ tags: ["external"] }); expect(f.documents.get(bookId)!.annotations[0].color).toBe("blue");
  });
  it("distinguishes absent managed unit in an owned file from whole Markdown file missing", async () => {
    const f = setup(); pending(f); f.aggregates.set(bookId, { bookId, units: [] });
    expect((await f.service.apply(remove(), context())).ok).toBe(true); expect(f.notes.patch).not.toHaveBeenCalled();
    const missing = setup(); pending(missing); missing.aggregates.delete(bookId);
    expect(await missing.service.apply(remove(), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await missing.service.reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "note-missing" }] } });
    expect(missing.store.writeBook).not.toHaveBeenCalled(); expect(missing.documents.get(bookId)!.tombstones![0].status).toBe("pending");
  });
  it.each(["pending", "markdown"])("does not pretend cancellation erased committed %s", async (boundary) => {
    const f = setup(); const controller = new AbortController(); const write = f.store.writeBook.getMockImplementation()!; const patch = f.notes.patch.getMockImplementation()!;
    if (boundary === "pending") f.store.writeBook.mockImplementationOnce(async (req, ctx) => { const result = await write(req, ctx); controller.abort(); return result; });
    else f.notes.patch.mockImplementationOnce(async (req, ctx) => { const result = await patch(req, ctx); controller.abort(); return result; });
    const result = await f.service.apply(remove(), context(controller));
    expect(result).toMatchObject(boundary === "pending" ? { ok: false, error: { code: "partial" } } : { ok: true, value: { revision: 3 } });
    expect(f.documents.get(bookId)!.tombstones).toHaveLength(1);
  });
});

describe("G3 observable reconciliation", () => {
  it("recovers pending projection, detaches missing projection, reports orphans and absent state without writes to Markdown/state", async () => {
    const f = await pendingProjectionSetup();
    f.documents.set(bookId, { ...document(), annotations: [f.documents.get(bookId)!.annotations[0], annotation(otherAnnotationId)] }); f.states.delete(bookId);
    f.aggregates.set(bookId, { bookId, units: [targetNote(f)!, { annotationId: orphanId, entryHash: hash }] });
    expect(await f.service.reconcile(bookId, context())).toEqual(okResult("semantic-op", { kind: "reconciled", bookId, diagnostics: [
      { kind: "state-missing" }, { kind: "recovered-pending", annotationId }, { kind: "detached", annotationId: otherAnnotationId }, { kind: "orphan", annotationId: orphanId },
    ] }));
    expect(f.documents.get(bookId)!.annotations.map((a) => a.projectionState)).toEqual(["consistent", "detached"]);
    expect(f.notes.patch).not.toHaveBeenCalled(); expect(f.store.writeState).not.toHaveBeenCalled(); expect(f.store.stageSource).not.toHaveBeenCalled();
  });
  it("preserves and reports a unit restored beside a finalized tombstone without resurrecting JSON", async () => {
    const f = setup(); await f.service.apply(remove(), context()); const doc = structuredClone(f.documents.get(bookId));
    const aggregate = f.aggregates.get(bookId)!; f.aggregates.set(bookId, { ...aggregate, units: [...aggregate.units, { annotationId, entryHash: hash }] });
    f.store.writeBook.mockClear(); f.notes.patch.mockClear();
    expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "orphan", annotationId }] } });
    expect(f.documents.get(bookId)).toEqual(doc); expect(targetNote(f)).toBeDefined(); expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each([undefined, "different excerpt"])("requires a present matching excerpt proof before pending projection recovery (proof=%s)", async (excerpt) => {
    const f = await pendingProjectionSetup();
    f.aggregates.set(bookId, { bookId, units: [{ annotationId, entryHash: targetNote(f)!.entryHash, ...(excerpt === undefined ? {} : { excerpt }) }] });
    expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "projection-conflict", annotationId }] } });
    expect(f.documents.get(bookId)!.annotations[0].projectionState).toBe("pending");
    expect(f.store.writeBook).not.toHaveBeenCalled();
    expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("does not diagnose a legitimate independently edited quote on an already consistent projection", async () => {
    const f = setup(); f.documents.set(bookId, { ...document(), annotations: [annotation()] });
    f.aggregates.set(bookId, { bookId, units: [{ annotationId, entryHash: nextHash, excerpt: "user-edited readable quotation" }] });
    const before = structuredClone(f.documents.get(bookId));
    expect(await f.service.reconcile(bookId, context())).toEqual(okResult("semantic-op", { kind: "reconciled", bookId, diagnostics: [] }));
    expect(f.documents.get(bookId)).toEqual(before);
    expect(f.store.writeBook).not.toHaveBeenCalled();
    expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("reports partial if a later pending deletion conflicts after an earlier deletion was recovered", async () => {
    const f = setup(); pending(f); const doc = f.documents.get(bookId)!;
    f.documents.set(bookId, { ...doc, tombstones: [...doc.tombstones!, { annotationId: otherAnnotationId, status: "pending", expectedEntryHash: nextHash, createdAt: timestamp }] });
    const result = await f.service.reconcile(bookId, context());
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { report: { diagnostics: [
      { kind: "recovered-delete", annotationId }, { kind: "delete-conflict", annotationId: otherAnnotationId },
    ] } } } });
    expect(f.documents.get(bookId)!.tombstones!.map((item) => item.status)).toEqual(["finalized", "pending"]);
  });
  it("reports pending missing units without manufacturing a Markdown projection", async () => {
    const f = await pendingProjectionSetup(); f.aggregates.set(bookId, { bookId, units: [] });
    expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "pending-missing-projection", annotationId }] } }); expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it.each(["duplicate", "unsafe", "missing-file", "unknown-schema"])("stops all auto-writes for %s", async (problem) => {
    const f = setup(); pending(f); const aggregate = f.aggregates.get(bookId)!;
    if (problem === "duplicate") f.aggregates.set(bookId, { ...aggregate, units: [...aggregate.units, aggregate.units[0]] });
    if (problem === "unsafe") f.aggregates.set(bookId, { ...aggregate, offsets: [] } as unknown as MarkdownAggregate);
    if (problem === "missing-file") f.aggregates.delete(bookId);
    if (problem === "unknown-schema") f.documents.set(bookId, { ...f.documents.get(bookId)!, schemaVersion: 99 } as unknown as BookDocumentV3);
    await f.service.reconcile(bookId, context()); expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("recovers persisted pending deletion but reports changed hashes as conflicts", async () => {
    const f = setup(); pending(f); expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "recovered-delete", annotationId }] } });
    const changed = setup(); pending(changed); const aggregate = changed.aggregates.get(bookId)!;
    changed.aggregates.set(bookId, { ...aggregate, units: [{ ...aggregate.units[0], entryHash: nextHash }, aggregate.units[1]] });
    expect(await changed.service.reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "delete-conflict", annotationId }] } }); expect(changed.notes.patch).not.toHaveBeenCalled(); expect(changed.store.writeBook).not.toHaveBeenCalled();
  });
  it("reports a committed projection revision rather than success if its Markdown proof disappears during activation", async () => {
    const f = await pendingProjectionSetup();
    const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementationOnce(async (req, ctx) => { const result = await write(req, ctx); f.aggregates.delete(bookId); return result; });
    expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: false, error: { code: "partial", cause: { error: { cause: { committedRevision: 2, annotationId, projectionState: "consistent" } } } } });
    expect(f.documents.get(bookId)!.annotations[0].projectionState).toBe("consistent");
    expect(f.store.writeBook).toHaveBeenCalledTimes(1); expect(f.notes.patch).not.toHaveBeenCalled();
  });
  it("rechecks Markdown evidence and source projection state before repairing JSON", async () => {
    const f = await pendingProjectionSetup();
    const load = f.notes.load.getMockImplementation()!; let count = 0;
    f.notes.load.mockImplementation(async (id, ctx) => { count++; if (count === 2) f.aggregates.set(bookId, { bookId, units: [] }); return load(id, ctx); });
    expect((await f.service.reconcile(bookId, context())).ok).toBe(false); expect(f.store.writeBook).not.toHaveBeenCalled();
    expect(count).toBeGreaterThanOrEqual(2); expect(f.aggregates.get(bookId)!.units).toEqual([]);
    expect(f.documents.get(bookId)!.annotations[0].projectionState).toBe("pending");
    const changed = await pendingProjectionSetup();
    const read = changed.store.readBook.getMockImplementation()!; let reads = 0;
    changed.store.readBook.mockImplementation(async (id, ctx) => { if (++reads === 2) changed.documents.set(bookId, { ...changed.documents.get(bookId)!, annotations: changed.documents.get(bookId)!.annotations.map((annotation) => ({ ...annotation, projectionState: "detached" as const })) }); return read(id, ctx); });
    expect((await changed.service.reconcile(bookId, context())).ok).toBe(false); expect(changed.store.writeBook).not.toHaveBeenCalled();
    expect(reads).toBeGreaterThanOrEqual(2); expect(changed.documents.get(bookId)!.annotations[0].projectionState).toBe("detached");
  });
  it.each(["failure", "throw", "missing-file"])("reports actual partial progress if %s follows a committed recovery", async (problem) => {
    const f = await pendingProjectionSetup([annotationId, otherAnnotationId]);
    const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementationOnce(async (req, ctx) => { const result = await write(req, ctx);
      if (problem === "failure") f.store.writeBook.mockResolvedValueOnce(failure());
      if (problem === "throw") f.notes.load.mockRejectedValueOnce(new Error("later load"));
      if (problem === "missing-file") f.aggregates.delete(bookId);
      return result; });
    expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.documents.get(bookId)!.annotations[0].projectionState).toBe("consistent"); expect(f.documents.get(bookId)!.annotations[1].projectionState).toBe("pending");
  });
});

describe("G3 queue and read-only state query", () => {
  it("shares one queue across note/color/delete/reconcile/state and captures immutable payloads", async () => {
    const f = setup(); const gate = deferred(); const load = f.notes.load.getMockImplementation()!; let loads = 0;
    f.notes.load.mockImplementation(async (id, ctx) => { if (++loads === 2) await gate.promise; return load(id, ctx); });
    const first = f.service.apply(command(), context()); await vi.waitFor(() => expect(f.notes.load).toHaveBeenCalledTimes(2));
    const color = command("set-color", { expectedRevision: 1, color: "green" }); const second = f.service.apply(color, context());
    Object.assign(color.payload, { color: "blue", expectedRevision: 99 });
    const state = f.service.saveReadingState(bookId, readingPatch(), context());
    const reconcile = f.service.reconcile(bookId, context());
    const deletion = f.service.apply(command("remove-highlight-and-note", { expectedEntryHash: nextHash, confirmed: true }), context());
    let stateSettled = false; void state.then(() => { stateSettled = true; }); await Promise.resolve(); expect(stateSettled).toBe(false); expect(f.store.writeBook).not.toHaveBeenCalled();
    gate.release(); expect((await first).ok).toBe(true); expect(await second).toMatchObject({ ok: true, value: { color: "green", revision: 2 } });
    expect(await state).toMatchObject({ ok: false, error: { code: "unsupported" } }); expect((await reconcile).ok).toBe(true); expect((await deletion).ok).toBe(true); expect(f.store.writeState).toHaveBeenCalledTimes(1);
  });
  it("holds deletion's book queue through final readback, including queued unsupported state and generic intents", async () => {
    const f = setup(); const gate = deferred(); const read = f.store.readBook.getMockImplementation()!;
    f.store.readBook.mockImplementation(async (id, ctx) => { if (id === bookId && f.documents.get(id)?.tombstones?.[0].status === "finalized") await gate.promise; return read(id, ctx); });
    const deletion = f.service.apply(remove(), context()); await vi.waitFor(() => expect(f.store.writeBook).toHaveBeenCalledTimes(2));
    const reads = f.store.readBook.mock.calls.length;
    const color = f.service.apply({ ...command("set-color", { color: "green", expectedRevision: 3 }), annotationId: otherAnnotationId }, context());
    const state = f.service.saveReadingState(bookId, readingPatch(), context());
    const unsupported = f.service.apply({ kind: "highlight", bookId, payload: {} }, context());
    let settled = 0; void state.then(() => { settled++; }); void unsupported.then(() => { settled++; });
    await Promise.resolve(); expect(settled).toBe(0); expect(f.store.readBook).toHaveBeenCalledTimes(reads);
    expect((await f.service.apply(command("set-note", { expectedEntryHash: hash, userMarkdown: "parallel" }, otherBookId), context())).ok).toBe(true);
    gate.release(); expect((await deletion).ok).toBe(true); expect(await color).toMatchObject({ ok: true, value: { revision: 4 } });
    expect(await state).toMatchObject({ ok: false, error: { code: "unsupported" } }); expect(await unsupported).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.store.writeState).toHaveBeenCalledTimes(1);
  });
  it("captures queued note payloads, cancels queued intentions without writes, and permits another book in parallel", async () => {
    const f = setup(); const gate = deferred(); const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementationOnce(async (req, ctx) => { await gate.promise; return write(req, ctx); });
    const first = f.service.apply(command("set-color", { expectedRevision: 1, color: "green" }), context()); await vi.waitFor(() => expect(f.store.writeBook).toHaveBeenCalledTimes(1));
    const draft = command(); const queued = f.service.apply(draft, context()); Object.assign(draft.payload, { userMarkdown: "mutated", expectedEntryHash: nextHash }); draft.annotationId = orphanId;
    const controller = new AbortController(); const aborted = f.service.apply(remove(), context(controller)); controller.abort();
    expect((await f.service.apply(command("set-note", { expectedEntryHash: hash, userMarkdown: "parallel" }, otherBookId), context())).ok).toBe(true);
    gate.release(); await first; expect((await queued).ok).toBe(true); expect(targetNote(f)?.noteMarkdown).toBe("user draft"); expect(await aborted).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.documents.get(bookId)!.tombstones).toBeUndefined();
  });
  it("captures a semantic command's context identity and original signal before enqueueing", async () => {
    const f = setup(); const gate = deferred(); const write = f.store.writeBook.getMockImplementation()!;
    f.store.writeBook.mockImplementationOnce(async (request, ctx) => { await gate.promise; return write(request, ctx); });
    const first = f.service.apply(command("set-color", { expectedRevision: 1, color: "green" }), context());
    await vi.waitFor(() => expect(f.store.writeBook).toHaveBeenCalledTimes(1));
    const controller = new AbortController();
    const queuedContext = { ...context(controller), operationId: "queued-original", bookId, generation: 4 };
    const queued = f.service.apply(command("set-color", { expectedRevision: 2, color: "blue" }), queuedContext);
    controller.abort();
    Object.assign(queuedContext, { signal: new AbortController().signal, operationId: "reused-context", bookId: otherBookId, generation: 99 });
    gate.release();
    expect((await first).ok).toBe(true);
    expect(await queued).toMatchObject({ ok: false, operationId: "queued-original", error: { code: "cancelled" } });
    expect(f.store.writeBook).toHaveBeenCalledTimes(1);
    expect(f.documents.get(bookId)!.annotations[0].color).toBe("green");
    expect(f.store.readBook.mock.calls.some(([, ctx]) => ctx.operationId === "reused-context")).toBe(false);
  });
  it("does not poison the queue after errors or throws, and preserves port failure identity", async () => {
    const f = setup(); const original = failure("conflict"); f.notes.load.mockResolvedValueOnce(original);
    expect(await f.service.apply(command(), context())).toBe(original);
    const thrown = new Error("port throw"); f.notes.load.mockRejectedValueOnce(thrown);
    expect(await f.service.apply(command(), context())).toMatchObject({ ok: false, error: { code: "failed", cause: thrown } });
    expect((await f.service.apply(command(), context())).ok).toBe(true);
  });
  it("queries ReadingState distinctly from BookDocument without implicit restore or any writes", async () => {
    const f = setup(); expect(await f.service.loadReadingState(bookId, context())).toMatchObject({ ok: true, value: { kind: "ob-ebook-reading-state", revision: 0 } });
    expect(f.store.readBook).not.toHaveBeenCalled(); expect(f.notes.load).not.toHaveBeenCalled(); expect(f.store.writeState).not.toHaveBeenCalled();
    const g2 = createReaderDataService(f.dependencies); expect(await g2.loadBook(bookId, context())).toMatchObject({ ok: true, value: { kind: "ob-ebook-book", annotations: document().annotations } });
    for (const kind of ["set-note", "remove-note", "remove-highlight", "remove-highlight-and-note", "set-color"]) expect(await g2.apply(command(kind), context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
  });
  it.each(["missing", "schema", "wrong-book", "resume", "malformed-result", "invalid-id", "scope", "cancelled", "cancelled-after-read"])("state query validates %s", async (problem) => {
    const f = setup(); let id = bookId; let ctx = context(); const controller = new AbortController();
    if (problem === "missing") f.states.delete(bookId);
    if (problem === "schema") f.states.set(bookId, { kind: "ob-ebook-reading-state", schemaVersion: 2, bookId, revision: 0 } as unknown as ReadingStateSnapshot);
    if (problem === "wrong-book") f.states.set(bookId, { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: otherBookId, revision: 0 });
    if (problem === "resume") f.states.set(bookId, { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0, resume: {} } as unknown as ReadingStateSnapshot);
    if (problem === "malformed-result") f.store.readState.mockResolvedValueOnce(null as unknown as Result<ReadingStateSnapshot>);
    if (problem === "invalid-id") id = "../bad";
    if (problem === "scope") ctx = { ...ctx, bookId: otherBookId };
    if (problem === "cancelled") { controller.abort(); ctx = context(controller); }
    if (problem === "cancelled-after-read") { ctx = context(controller); const read = f.store.readState.getMockImplementation()!; f.store.readState.mockImplementationOnce(async (book, operation) => { const result = await read(book, operation); controller.abort(); return result; }); }
    const expected = problem === "missing" ? "missing" : problem.startsWith("cancelled") ? "cancelled" : problem === "invalid-id" ? "invalid-input" : problem === "scope" ? "conflict" : "security-rejected";
    expect(await f.service.loadReadingState(id, ctx)).toMatchObject({ ok: false, error: { code: expected } }); expect(f.store.writeBook).not.toHaveBeenCalled(); expect(f.store.writeState).not.toHaveBeenCalled();
  });
});


describe("G4 coverage service authority and conservative notification forwarding", () => {
  async function covered() {
    const f = setup();
    const coverage = { kind: "book-notes-v1" as const, bookId, workspaceId: "semantic-workspace", notePath: `ob-ebook/${document().note.path}`,
      bookHash: await projectionBookHash(f.documents.get(bookId)!), noteHash: nextHash };
    f.aggregates.set(bookId, { ...f.aggregates.get(bookId)!, coverage });
    return { ...f, coverage };
  }
  it("returns the same verified summary without issuing optional reader coverage", async () => {
    const f = await covered();
    const summary = await f.service.queryBook!(bookId, context(), "summary");
    expect(f.notes.load).toHaveBeenCalledOnce();
    expect(f.store.readBook).toHaveBeenCalledTimes(2);
    expect(f.store.readBookNoteBinding).not.toHaveBeenCalled();
    const reader = await f.service.queryBook!(bookId, context());
    if (!reader.ok || !summary.ok) throw Error("Read failed");
    const { coverage, ...projection } = reader.value;
    expect(coverage).toEqual(f.coverage);
    expect(summary.value).toStrictEqual(projection);
    expect(f.store.readBookNoteBinding).toHaveBeenCalledOnce();
  });
  it("still rejects malformed aggregate evidence and intervening edits in summaries", async () => {
    const f = await covered();
    f.coverage.bookId = otherBookId;
    expect(await f.service.queryBook!(bookId, context(), "summary")).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    f.coverage.bookId = bookId;
    const load = f.notes.load.getMockImplementation()!;
    f.notes.load.mockImplementationOnce(async (id, ctx) => {
      const result = await load(id, ctx);
      const current = f.documents.get(id)!;
      f.documents.set(id, { ...current, annotations: current.annotations.map(item => ({ ...item, color: "green" })) });
      return result;
    });
    expect(await f.service.queryBook!(bookId, context(), "summary")).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.writeBook).not.toHaveBeenCalled();
  });
  it("retains exact coverage only after independently validating workspace and full book", async () => {
    const f = await covered(), result = await f.service.queryBook!(bookId, context());
    expect(result).toMatchObject({ ok: true, value: { coverage: f.coverage } });
    expect(f.store.readBookNoteBinding).toHaveBeenCalledOnce(); expect(f.store.readBook).toHaveBeenCalledTimes(2);
  });
  it.each(["workspace", "bookHash", "binding-failed", "binding-threw", "binding-identity", "no-capability"])("omits optional coverage on unproved %s but preserves the original read", async mode => {
    const f = await covered();
    if (mode === "workspace") f.coverage.workspaceId = "unproved-workspace";
    if (mode === "bookHash") f.coverage.bookHash = hash;
    if (mode === "binding-failed") f.store.readBookNoteBinding.mockResolvedValue(failure());
    if (mode === "binding-threw") f.store.readBookNoteBinding.mockRejectedValue(Error("Optional authority unavailable"));
    if (mode === "binding-identity") f.store.readBookNoteBinding.mockResolvedValue(okResult("semantic-op", { bookId: otherBookId, workspaceId: "semantic-workspace", notePath: f.coverage.notePath }));
    if (mode === "no-capability") Reflect.deleteProperty(f.dependencies.workspaceStore, "readBookNoteBinding");
    const result = await f.service.queryBook!(bookId, context());
    expect(result.ok).toBe(true); if (!result.ok) throw Error("Read failed");
    expect(result.value.coverage).toBeUndefined(); expect(f.store.readBook).toHaveBeenCalledTimes(2);
  });
  it("keeps the final full-document comparison after optional authority work", async () => {
    const f = await covered(), binding = f.store.readBookNoteBinding.getMockImplementation()!;
    f.store.readBookNoteBinding.mockImplementation(async (id, ctx) => {
      const current = f.documents.get(bookId)!;
      f.documents.set(bookId, { ...current, annotations: current.annotations.map(item => ({ ...item, color: "green" })) });
      return binding(id, ctx);
    });
    expect(await f.service.queryBook!(bookId, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.store.readBook.mock.calls.length).toBe(2);
  });
  it.each(["function", "bigint", "symbol", "cycle", "accessor", "non-enumerable", "non-enumerable-accessor", "unknown-version", "wrong-book"])("forwards a valid refreshed envelope with bad %s proof as unproved", async bad => {
    const f = await covered(); let forward!: (event: any) => void;
    f.notes.subscribe.mockImplementation((_id, listener) => { forward = listener; return () => undefined; });
    const listener = vi.fn(); expect(f.service.subscribeBook!(bookId, listener, context()).ok).toBe(true);
    let proof: any = structuredClone(f.coverage), invoked = false;
    if (bad === "function") proof = () => undefined;
    if (bad === "bigint") proof = 1n;
    if (bad === "symbol") proof = Symbol("unproved");
    if (bad === "cycle") proof.self = proof;
    if (bad === "unknown-version") proof.kind = "unknown";
    if (bad === "wrong-book") proof.bookId = otherBookId;
    const payload: any = { kind: "refreshed", coverage: proof };
    if (bad === "accessor") Object.defineProperty(payload, "coverage", { enumerable: true, get() { invoked = true; return proof; } });
    if (bad === "non-enumerable" || bad === "non-enumerable-accessor") {
      delete payload.coverage;
      Object.defineProperty(payload, "coverage", bad === "non-enumerable" ? { value: proof }
        : { get() { invoked = true; return proof; } });
    }
    forward({ bookId, payload });
    expect(listener).toHaveBeenCalledExactlyOnceWith({ bookId, payload: { kind: "refreshed" } }); expect(invoked).toBe(false);
  });
  it("keeps read coverage out of existing partial diagnostic payloads", async () => {
    const f = await covered(), patch = f.notes.patch.getMockImplementation()!;
    f.notes.patch.mockImplementation(async (request, ctx) => {
      const result = await patch(request, ctx), aggregate = f.aggregates.get(bookId)!;
      f.aggregates.set(bookId, { ...aggregate, units: aggregate.units.map(unit => unit.annotationId === annotationId ? { ...unit, noteMarkdown: "External readback body" } : unit) });
      return result;
    });
    const result = await f.service.apply(command(), context());
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    if (result.ok) throw Error("Expected genuine readback conflict");
    expect(JSON.stringify(result.error)).not.toContain("book-notes-v1"); expect(JSON.stringify(result.error)).not.toContain("bookHash");
  });

  it("does not launder invalid envelopes or application-reserved events while stripping optional proof", async () => {
    const f = await covered(); let forward!: (event: any) => void;
    f.notes.subscribe.mockImplementation((_id, listener) => { forward = listener; return () => undefined; });
    const listener = vi.fn(), errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(f.service.subscribeBook!(bookId, listener, context()).ok).toBe(true);
    try {
      forward({ bookId, payload: { kind: "refreshed", coverage: () => undefined }, invalid: () => undefined });
      forward({ bookId, payload: { kind: "source-verified", coverage: () => undefined } });
      expect(listener).not.toHaveBeenCalled(); expect(errors).toHaveBeenCalledTimes(2);
      forward({ bookId, payload: { kind: "diagnostic", code: "failed", coverage: f.coverage } });
      expect(listener).toHaveBeenCalledExactlyOnceWith({ bookId, payload: { kind: "diagnostic", code: "failed" } });
    } finally { errors.mockRestore(); }
  });
});


describe("G4 creation coverage diagnostic boundaries", () => {
  function noCoverage(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (value instanceof Set) { for (const item of value) noCoverage(item); return; }
    for (const [key, item] of Object.entries(value)) {
      expect(["coverage", "bookHash", "noteHash"], "runtime read proof must not escape in an error cause").not.toContain(key);
      expect(item).not.toBe("book-notes-v1"); noCoverage(item);
    }
  }
  it.each(["postcommit-partial", "bad-receipt", "observed-result", "final-result"] as const)(
    "G4 creation %s preserves actual readback detail without runtime coverage", async mode => {
      const f = creationSetup(true), patch = f.notes.patch.getMockImplementation()!, load = f.notes.load.getMockImplementation()!, binding = f.store.readBookNoteBinding.getMockImplementation()!;
      let raw: Uint8Array | undefined, dispatched: Parameters<BookNotes["patch"]>[0] | undefined;
      let committed = false, observedRead = false, foreignWritten = false;
      const retained = { paths: { stage: "ob-ebook-staging-probe/notes/proposed.md", backup: "ob-ebook-staging-probe/notes/previous.md" }, revision: 1 };
      const foreign = async () => {
        if (!dispatched || dispatched.payload.operation !== "create-unit") throw Error("No actual dispatched creation");
        const changed = await patchSemanticBookNoteV3(null, bookId, "semantic-workspace", { ...dispatched,
          payload: { ...dispatched.payload, excerpt: "Foreign raw quote after actual activation" } });
        if (!changed.ok) throw Error(changed.reason);
        raw = changed.value.bytes;
        f.aggregates.set(bookId, changed.value.aggregate); foreignWritten = true;
      };
      f.notes.patch.mockImplementation(async (request, ctx) => {
        const result = await patch(request, ctx); expect(result.ok).toBe(true);
        const canonical = await patchSemanticBookNoteV3(null, bookId, "semantic-workspace", request);
        if (!canonical.ok) throw Error(canonical.reason);
        raw = canonical.value.bytes; dispatched = structuredClone(request); committed = true;
        expect(f.aggregates.get(bookId)!.units[0].entryHash).toBe(canonical.value.receipt.entryHash);
        if (mode === "postcommit-partial") return errorResult(ctx.operationId, createDomainError("partial", { cause: retained }));
        if (mode === "bad-receipt" && result.ok) return okResult(ctx.operationId, { ...result.value, entryHash: hash });
        if (mode === "observed-result") await foreign();
        return result;
      });
      f.notes.load.mockImplementation(async (id, ctx) => {
        const result = await load(id, ctx);
        if (!result.ok || !raw) return result;
        observedRead = true;
        return okResult(ctx.operationId, { ...result.value, coverage: { kind: "book-notes-v1", bookId,
          workspaceId: "semantic-workspace", notePath: `ob-ebook/${f.documents.get(bookId)!.note.path}`,
          bookHash: await projectionBookHash(f.documents.get(bookId)!), noteHash: await projectionNoteHash(raw) } });
      });
      f.store.readBookNoteBinding.mockImplementation(async (id, ctx) => {
        // The second independent raw edit occurs at the actual post-readback
        // binding boundary, not an ordinal read counter or a forged receipt.
        if (mode === "final-result" && committed && observedRead && !foreignWritten) await foreign();
        return binding(id, ctx);
      });
      const result = await f.service.apply(createCommand(), context());
      expect(committed).toBe(true); expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      if (result.ok) throw Error("Expected actual post-activation inspection failure");
      const cause = result.error.cause as any, aggregate = f.aggregates.get(bookId)!;
      expect(f.documents.get(bookId)!.revision).toBe(retained.revision);
      expect(f.documents.get(bookId)!.annotations[0].projectionState).toBe("pending");
      if (mode === "postcommit-partial" || mode === "bad-receipt") {
        expect(cause.observedCommitted).toBe(true);
        expect(cause.readback).toMatchObject({ bookId, units: aggregate.units });
        if (mode === "postcommit-partial") expect(cause.patch.error.cause).toEqual(retained);
        else expect(cause.patch).toMatchObject({ ok: true, operationId: "semantic-op", value: { entryHash: hash } });
      } else {
        expect(foreignWritten).toBe(true);
        expect(cause).toMatchObject({ ok: true, operationId: "semantic-op", value: { aggregate: { bookId, units: aggregate.units } } });
        expect(cause.value.duplicateIds).toBeInstanceOf(Set);
        expect(aggregate.units[0].excerpt).toBe("Foreign raw quote after actual activation");
      }
      noCoverage(result.error);
    });
  it("G4 enumerable immutable proof remains a valid forwarded refreshed observation", async () => {
    const f = setup(); let forward!: (event: any) => void;
    f.notes.subscribe.mockImplementation((_id, listener) => { forward = listener; return () => undefined; });
    const listener = vi.fn(); expect(f.service.subscribeBook!(bookId, listener, context()).ok).toBe(true);
    const coverage = { kind: "book-notes-v1", bookId, workspaceId: "semantic-workspace", notePath: `ob-ebook/${document().note.path}`,
      bookHash: await projectionBookHash(document()), noteHash: nextHash };
    const payload = { kind: "refreshed" };
    Object.defineProperty(payload, "coverage", { value: coverage, enumerable: true });
    forward({ bookId, payload });
    expect(listener).toHaveBeenCalledExactlyOnceWith({ bookId, payload: { kind: "refreshed", coverage } });
  });
});
