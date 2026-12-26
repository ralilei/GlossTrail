import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import type { WorkspaceStore } from "../src/data/reader-data-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { validateBookDocumentTransitionV3 } from "../src/data/v3-models";

const bookId = "12345678-1234-4234-8234-123456789abc";
const otherBookId = "87654321-1234-4234-8234-123456789abc";
const annotationId = "annotation-1";
const timestamp = "2026-09-23T00:00:00.000Z";
const updatedAt = "2026-09-27T00:00:00.000Z";
const context: OperationContext = { operationId: "set-color-op", generation: 0, signal: new AbortController().signal };
const tombstone = { annotationId, status: "pending", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp };

function document(id = bookId) {
  return {
    kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 1,
    metadata: { title: "Title", authors: ["Author"], format: "epub" },
    source: { path: `library/${id}.epub`, sha256: "a".repeat(64), byteSize: 10 },
    note: { path: `notes/${id}.md`, format: "reading-notes-v3" },
    annotations: [{ annotationId, type: "highlight", color: "yellow",
      locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} },
      sectionPath: ["Chapter"], excerpt: "text", projectionState: "consistent", createdAt: timestamp, updatedAt: timestamp }],
    libraryMetadata: { tags: ["keep"] }, createdAt: timestamp, updatedAt: timestamp,
  };
}

function setup() {
  const documents = new Map<string, ReturnType<typeof document>>([[bookId, document()], [otherBookId, document(otherBookId)]]);
  const store = {
    readBook: vi.fn(async (id: string, _operationContext?: OperationContext) => {
      const value = documents.get(id);
      return value ? okResult(context.operationId, structuredClone(value))
        : errorResult(context.operationId, createDomainError("missing"));
    }),
    writeBook: vi.fn(async (request: { bookId: string; precondition: { expectedRevision: number }; payload: ReturnType<typeof document> }) => {
      const previous = documents.get(request.bookId);
      if (!previous || previous.revision !== request.precondition.expectedRevision) {
        return errorResult(context.operationId, createDomainError("conflict"));
      }
      const transition = validateBookDocumentTransitionV3(previous, request.payload);
      if (!transition.ok) return errorResult(context.operationId, createDomainError("security-rejected", { cause: transition.issues }));
      documents.set(request.bookId, structuredClone(request.payload));
      return okResult(context.operationId, { revision: request.payload.revision });
    }),
    validateOrInitialize: vi.fn(async () => okResult(context.operationId, { workspaceId: "ws-1" })),
    readState: vi.fn(async (id: string) => okResult(context.operationId, { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: id, revision: 0 })),
    writeState: vi.fn(async () => errorResult(context.operationId, createDomainError("unsupported"))),
    stageSource: vi.fn(async () => errorResult(context.operationId, createDomainError("unsupported"))),
    scanBookDocuments: vi.fn(async () => okResult(context.operationId, [])),
  };
  const dependencies = { workspaceStore: store as unknown as WorkspaceStore,
    publicationService: {} as PublicationService, now: () => updatedAt };
  return { documents, store, service: createV3ReaderDataService(dependencies), dependencies };
}

const command = (id = bookId, expectedRevision = 1, color = "green") => ({
  kind: "set-color", bookId: id, annotationId, payload: { color, expectedRevision },
});
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe("G3 set-color boundary", () => {
  it("writes only the target color and timestamps with revision precondition, then reads back", async () => {
    const { service, store, documents } = setup();
    const original = structuredClone(documents.get(bookId)!);
    expect(await service.apply(command(), context)).toEqual({ ok: true, operationId: context.operationId,
      value: { kind: "color-updated", bookId, annotationId, revision: 2, color: "green" } });
    const write = store.writeBook.mock.calls[0][0];
    expect(write.precondition).toEqual({ kind: "update", expectedRevision: 1 });
    expect(write.payload).toEqual({ ...original, revision: 2, updatedAt,
      annotations: [{ ...original.annotations[0], color: "green", updatedAt }] });
    expect(store.readBook).toHaveBeenCalledTimes(2);
    // The only color dependencies are BookDocument reads and writes; no source, state, Markdown, or legacy API is supplied.
    expect(store.readState).not.toHaveBeenCalled();
    expect(store.writeState).not.toHaveBeenCalled();
    expect(store.stageSource).not.toHaveBeenCalled();
    expect(store.scanBookDocuments).not.toHaveBeenCalled();
    expect(await service.initialize(context)).toMatchObject({ ok: true });
    expect(await service.loadBook(bookId, context)).toMatchObject({ ok: true, value: { revision: 2 } });
    const stateReads = store.readState.mock.calls.length;
    expect(await service.saveReadingState(bookId, { payload: {} }, context)).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(store.readState).toHaveBeenCalledTimes(stateReads);
    expect(store.writeState).not.toHaveBeenCalled();
    expect(await service.reconcile(bookId, context)).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(await service.apply({ kind: "highlight", bookId, payload: {} }, context)).toMatchObject({ ok: false, error: { code: "unsupported" } });
  });

  it("rejects stale, invalid, missing, non-consistent, and tombstoned targets without writes", async () => {
    const { service, store, documents } = setup();
    expect(await service.apply(command(bookId, 0), context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    for (const invalid of [command(bookId, 1, "orange"), { ...command(), annotationId: undefined },
      { ...command(), payload: { color: "green", expectedRevision: -1 } },
      { ...command(), payload: { color: "green", expectedRevision: 1, extra: true } }]) {
      expect(await service.apply(invalid, context)).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    }
    expect(await service.apply(command(), { ...context, bookId: otherBookId }))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await service.apply({ ...command(), annotationId: "missing-id" }, context))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    for (const state of ["pending", "detached"]) {
      documents.get(bookId)!.annotations[0].projectionState = state;
      expect(await service.apply(command(), context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    }
    documents.get(bookId)!.annotations[0].projectionState = "consistent";
    Object.assign(documents.get(bookId)!, { tombstones: [tombstone] });
    expect(await service.apply(command(), context)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(store.writeBook).not.toHaveBeenCalled();
  });

  it("serializes same-book intents through verified readback; a second stale intent conflicts", async () => {
    const { service, store } = setup();
    const gate = deferred();
    const read = store.readBook.getMockImplementation()!;
    let readCount = 0;
    store.readBook.mockImplementation(async (id, operationContext) => {
      readCount++;
      if (readCount === 2) await gate.promise;
      return read(id, operationContext);
    });
    const first = service.apply(command(), context);
    await vi.waitFor(() => expect(store.readBook).toHaveBeenCalledTimes(2));
    const second = service.apply(command(bookId, 1, "blue"), context);
    await Promise.resolve();
    expect(store.readBook).toHaveBeenCalledTimes(2);
    expect(store.writeBook).toHaveBeenCalledTimes(1);
    gate.release();
    expect(await first).toMatchObject({ ok: true, value: { revision: 2 } });
    expect(await second).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(store.readBook).toHaveBeenCalledTimes(3);
    expect(store.writeBook).toHaveBeenCalledTimes(1);
  });

  it("completes verification after the caller aborts following a successful write", async () => {
    const { service, store } = setup();
    const callerController = new AbortController();
    const callerContext = { ...context, signal: callerController.signal };
    const write = store.writeBook.getMockImplementation()!;
    store.writeBook.mockImplementationOnce(async (request) => {
      const result = await write(request);
      callerController.abort();
      return result;
    });

    expect(await service.apply(command(), callerContext)).toEqual({ ok: true, operationId: context.operationId,
      value: { kind: "color-updated", bookId, annotationId, revision: 2, color: "green" } });
    expect(callerController.signal.aborted).toBe(true);
    expect(store.readBook).toHaveBeenCalledTimes(2);
    const verificationContext = store.readBook.mock.calls[1][1];
    expect(verificationContext?.signal).not.toBe(callerController.signal);
    expect(verificationContext?.signal.aborted).toBe(false);
  });

  it("reads back a write that throws after commit without replaying or signing a full flush", async () => {
    const { service, store, documents } = setup();
    const caller = new AbortController();
    const cause = new Error("reply lost after activation");
    const write = store.writeBook.getMockImplementation()!;
    store.writeBook.mockImplementationOnce(async (request) => {
      await write(request);
      caller.abort();
      throw cause;
    });

    const result = await service.apply(command(), { ...context, signal: caller.signal });
    expect(result).toMatchObject({ ok: false, error: {
      code: "partial", retryable: true, message: "color update was observed committed after the write threw", cause,
    } });
    expect(store.writeBook).toHaveBeenCalledTimes(1);
    expect(store.readBook).toHaveBeenCalledTimes(2);
    const verification = store.readBook.mock.calls[1][1];
    expect(verification?.signal).not.toBe(caller.signal);
    expect(verification?.signal.aborted).toBe(false);
    expect(documents.get(bookId)).toMatchObject({ revision: 2, annotations: [{ color: "green" }] });
    expect(await service.flushPendingWrites!(context, bookId)).toMatchObject({ ok: false, error: {
      code: "partial", userAction: "resolve", message: "An original Book activation still needs independent settlement",
    } });
    expect(store.writeBook).toHaveBeenCalledTimes(1);
  });

  it("runs different books independently and releases the queue after a failed write", async () => {
    const { service, store } = setup();
    const gate = deferred();
    store.writeBook.mockImplementationOnce(async () => { await gate.promise;
      return errorResult(context.operationId, createDomainError("failed")); });
    const first = service.apply(command(), context);
    await vi.waitFor(() => expect(store.writeBook).toHaveBeenCalledTimes(1));
    expect(await service.apply(command(otherBookId), context)).toMatchObject({ ok: true, value: { bookId: otherBookId } });
    gate.release();
    expect(await first).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(await service.apply(command(), context)).toMatchObject({ ok: true, value: { revision: 2 } });
    expect(store.writeBook).toHaveBeenCalledTimes(3);
  });

  it("does not evict active business receipts when more than 32 books commit concurrently", async () => {
    const f = setup();
    const ids = Array.from({ length: 40 }, (_, index) => `parallel-book-${index}`);
    for (const id of ids) f.documents.set(id, document(id));
    const retired = vi.fn(async (id: string, committed: unknown, ctx: OperationContext) => {
      expect(committed).toEqual(f.documents.get(id));
      return okResult(ctx.operationId, { cleanup: { status: "retired" } });
    });
    Object.assign(f.store, { retireBookWorkingCopies: retired });
    try {
      const results = await Promise.all(ids.map(id => f.service.apply(command(id), context)));
      expect(results.every(result => result.ok)).toBe(true);
      expect(retired).toHaveBeenCalledTimes(ids.length);
      expect(retired.mock.calls.map(call => call[0]).sort()).toEqual(ids.slice().sort());
      for (const id of ids) expect(f.documents.get(id)).toMatchObject({ revision: 2, annotations: [{ color: "green" }] });
    } finally { f.service.dispose?.(); }
  });

  it("does not claim success on a mismatched readback; G2 remains unsupported", async () => {
    const { service, store, dependencies } = setup();
    store.readBook.mockImplementationOnce(async () => okResult(context.operationId, document()));
    store.readBook.mockImplementationOnce(async () => okResult(context.operationId, document()));
    expect(await service.apply(command(), context)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await createReaderDataService(dependencies).apply(command(), context))
      .toMatchObject({ ok: false, error: { code: "unsupported" } });
  });
});
