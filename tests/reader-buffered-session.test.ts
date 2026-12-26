import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import type {
  BookSnapshot, BufferedReaderWriteOutcome, BufferedReaderWriteTicket, PendingReaderWrite,
  ReaderDataCommand, ReaderDataService, ReadingStateCommitOutcome, ReadingStatePatch, ReadingStateSnapshot,
} from "../src/data/reader-data-contracts";
import { V3ReaderSession } from "../src/data/reader-session";

const bookId = "book-1";
const workspaceId = "123e4567-e89b-42d3-a456-426614174000";
const source = { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 4 };
const metadata = { title: "Book", authors: ["Author"], format: "epub" as const };
const book = (id = bookId): BookSnapshot => ({
  kind: "ob-ebook-book", schemaVersion: 1, bookId: id, revision: 0, metadata,
  source, note: { path: "notes/book.md", format: "reading-notes-v3" }, annotations: [],
  createdAt: "2026-09-23T00:00:00.000Z", updatedAt: "2026-09-23T00:00:00.000Z",
});
const context = (operationId = "buffered-session"): OperationContext => ({
  operationId, generation: 0, signal: new AbortController().signal,
});
const readingState = (revision: number): ReadingStateSnapshot => ({
  kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision,
  resume: { locator: { kind: "epub-text", href: "OPS/chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 },
    quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } },
    progress: 0.2, updatedAt: "2026-10-03T00:00:00Z" },
});
const statePatch = (start: number): ReadingStatePatch => ({ payload: {
  expectedRevision: 0, expectedSource: source, reason: "toc",
  resume: { locator: { kind: "epub-text", payload: { href: "OPS/chapter.xhtml",
    range: { unit: "utf16", start, end: start },
    quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } },
} });
const statePatchAtBase = (start: number, base: { revision: number; snapshot?: ReadingStateSnapshot } | { create: true }): ReadingStatePatch => {
  const { expectedRevision: _defaultRevision, ...common } = statePatch(start).payload;
  return "create" in base
    ? { payload: { ...common, existingRevisionPrecondition: { kind: "create" } } }
    : { payload: { ...common, expectedRevision: base.revision,
      ...(base.snapshot ? { expectedSnapshot: structuredClone(base.snapshot) } : {}) } };
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

function fixture() {
  let sequence = 0;
  let canonicalState = readingState(0);
  let retryHandler = async (operation: OperationContext): Promise<Result<ReadingStateCommitOutcome>> =>
    okResult(operation.operationId, { kind: "committed", state: readingState(canonicalState.revision + 1) });
  const pending = new Map<number, PendingReaderWrite>();
  const completion = new Map<number, (result: Result<BufferedReaderWriteOutcome>) => void>();
  const stateBases = new Map<number, ReadingStateSnapshot>();
  const listeners = new Set<(writes: readonly PendingReaderWrite[]) => void>();
  const notify = () => { for (const listener of [...listeners]) listener([...pending.values()]); };
  const admit = (writeBookId: string, kind: PendingReaderWrite["kind"], operation: OperationContext): Result<BufferedReaderWriteTicket> => {
    const next = ++sequence;
    const gate = deferred<Result<BufferedReaderWriteOutcome>>();
    completion.set(next, gate.resolve);
    pending.set(next, { bookId: writeBookId, sequence: next, kind, phase: "pending" });
    notify();
    return okResult(operation.operationId, { bookId: writeBookId, sequence: next, completion: gate.promise });
  };
  const service = {
    initialize: async (ctx: OperationContext) => okResult(ctx.operationId, {}),
    listBooks: async (ctx: OperationContext) => okResult(ctx.operationId, []),
    importBook: async (ctx: OperationContext) => okResult(ctx.operationId, { kind: "duplicate-source", existingBookIds: [] }),
    validateWorkspace: vi.fn(async (ctx: OperationContext, expectedWorkspaceId?: string) => expectedWorkspaceId && expectedWorkspaceId !== workspaceId
      ? errorResult(ctx.operationId, createDomainError("conflict")) : okResult(ctx.operationId, { workspaceId })),
    loadBook: vi.fn(async (id: string, ctx: OperationContext) => okResult(ctx.operationId, book(id))),
    apply: vi.fn(async (_command: ReaderDataCommand, ctx: OperationContext) => okResult(ctx.operationId, {
      kind: "color-updated" as const, bookId, annotationId: "annotation-1", revision: 1, color: "yellow" as const,
    })),
    loadReadingState: async (_id: string, ctx: OperationContext) => okResult(ctx.operationId, structuredClone(canonicalState)),
    saveReadingState: vi.fn(async (_id: string, _patch: ReadingStatePatch, ctx: OperationContext) => okResult(ctx.operationId, readingState(1))),
    reconcile: async (ctx: OperationContext) => okResult(ctx.operationId, { kind: "reconciled", bookId, diagnostics: [] }),
    bufferMutation: vi.fn((command: ReaderDataCommand, ctx: OperationContext) => admit(command.bookId,
      command.kind as PendingReaderWrite["kind"], ctx)),
    bufferReadingState: vi.fn((id: string, _patch: ReadingStatePatch, ctx: OperationContext) => {
      const accepted = admit(id, "reading-state", ctx);
      if (accepted.ok) stateBases.set(accepted.value.sequence, structuredClone(canonicalState));
      return accepted;
    }),
    flushPendingWrites: vi.fn(async (ctx: OperationContext, id?: string) => okResult(ctx.operationId, {
      kind: "reader-writes-flushed" as const,
      throughSequence: Math.max(0, ...[...pending.values()].filter(write => id === undefined || write.bookId === id).map(write => write.sequence)),
    })),
    pendingWrites: vi.fn((id?: string) => [...pending.values()].filter(write => id === undefined || write.bookId === id)),
    subscribePendingWrites: vi.fn((listener: (writes: readonly PendingReaderWrite[]) => void) => {
      listeners.add(listener); return () => { listeners.delete(listener); };
    }),
    discardPendingWrite: vi.fn((id: string, seq: number, ctx: OperationContext) => {
      const write = pending.get(seq);
      if (!write || write.bookId !== id) return errorResult(ctx.operationId, createDomainError("missing"));
      pending.delete(seq); stateBases.delete(seq);
      completion.get(seq)?.(errorResult(ctx.operationId, createDomainError("cancelled", { message: "discarded" })));
      notify(); return okResult(ctx.operationId, undefined);
    }),
    retryPendingReadingState: vi.fn(async (id: string, seq: number, ctx: OperationContext) => {
      const write = pending.get(seq);
      if (!write || write.bookId !== id || write.kind !== "reading-state" || write.phase !== "failed") {
        return errorResult(ctx.operationId, createDomainError("missing"));
      }
      pending.set(seq, { ...write, phase: "saving" }); notify();
      const base = stateBases.get(seq);
      const result = base && JSON.stringify(base) !== JSON.stringify(canonicalState)
        ? errorResult<ReadingStateCommitOutcome>(ctx.operationId, createDomainError("conflict", {
          message: "Failed state baseline changed independently; original state was retained",
        }))
        : await retryHandler(ctx);
      if (result.ok) {
        canonicalState = structuredClone(result.value.state);
        pending.delete(seq); stateBases.delete(seq);
      } else {
        const retrying = pending.get(seq);
        if (retrying) pending.set(seq, { ...retrying, phase: "failed", error: result.error });
      }
      notify(); return result;
    }),
    complete(seq: number, result: Result<BufferedReaderWriteOutcome>) {
      const write = pending.get(seq);
      if (result.ok) {
        pending.delete(seq);
        if ((result.value.kind === "committed" || result.value.kind === "committed-cleanup-pending")
          && write?.kind === "reading-state") {
          canonicalState = structuredClone(result.value.state);
          stateBases.delete(seq);
        }
      } else if (write) pending.set(seq, { ...write, phase: "failed", error: result.error });
      completion.get(seq)?.(result); notify();
    },
    setPhase(seq: number, phase: PendingReaderWrite["phase"]) {
      const write = pending.get(seq); if (write) pending.set(seq, { ...write, phase }); notify();
    },
  } as unknown as ReaderDataService & {
    complete(seq: number, result: Result<BufferedReaderWriteOutcome>): void;
    setPhase(seq: number, phase: PendingReaderWrite["phase"]): void;
  };
  const publicationHandle: PublicationHandle = {
    metadata: () => metadata, navigation: () => ({ entries: [] }),
    search: async (_query, ctx) => okResult(ctx.operationId, []),
    captureLocator: async (_selection, ctx) => okResult(ctx.operationId, { kind: "epub-text", payload: {
      href: "OPS/chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 },
      quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" },
    } }),
    resolveLocator: async (_locator, ctx) => okResult(ctx.operationId, { status: "exact", payload: {} }),
    close: vi.fn(async ctx => okResult(ctx.operationId, undefined)),
  };
  const publicationService: PublicationService = {
    inspect: async (_source, ctx) => okResult(ctx.operationId, metadata),
    open: async (_source, ctx) => okResult(ctx.operationId, publicationHandle),
  };
  const session = new V3ReaderSession({ publicationService, readerDataService: service });
  return { session, service, publicationHandle, publicationService,
    setCanonicalState(state: ReadingStateSnapshot) { canonicalState = structuredClone(state); },
  };
}

const mutation = (id = bookId): ReaderDataCommand => ({ kind: "set-color", bookId: id, annotationId: "annotation-1",
  payload: { color: "yellow", expectedRevision: 0 } });

async function openedFixture() {
  const f = fixture();
  expect(await f.session.load(bookId, context("open"))).toMatchObject({ ok: true });
  return f;
}

async function disposedFailedStateOwner() {
  const f = await openedFixture();
  const accepted = f.session.bufferReadingState(statePatch(4), context("old-state-owner"));
  expect(accepted.ok).toBe(true);
  if (!accepted.ok) throw accepted.error;
  f.service.complete(accepted.value.sequence, errorResult("old-state-owner", createDomainError("partial")));
  expect(await accepted.value.completion).toMatchObject({ ok: false, error: { code: "partial" } });
  const retained = f.session.readingStateDraft!;
  const disposed = await f.session.dispose(context("dispose-old-state-owner"));
  expect(disposed).toMatchObject({ ok: false });
  expect(f.service.pendingWrites!(bookId)).toMatchObject([
    { bookId, sequence: accepted.value.sequence, kind: "reading-state", phase: "failed" },
  ]);
  return { ...f, sequence: accepted.value.sequence, retained };
}

describe("V3ReaderSession buffered-write contract", () => {
  it("returns immediate admission and pending feedback without calling it saved before the real completion", async () => {
    const { session, service } = await openedFixture();
    const apply = vi.spyOn(service, "apply");
    const updates: (readonly PendingReaderWrite[])[] = [];
    const unsubscribe = session.subscribePendingWrites(writes => updates.push(writes));

    const accepted = session.bufferMutation(mutation(), context("admit-highlight"));
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) throw accepted.error;
    expect(session.pendingWrites).toMatchObject([{ bookId, sequence: accepted.value.sequence, kind: "set-color", phase: "pending" }]);
    expect(apply).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject([{ sequence: accepted.value.sequence, phase: "pending" }]);

    let settled = false;
    void accepted.value.completion.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(session.pendingWrites).toHaveLength(1);

    service.setPhase(accepted.value.sequence, "saving");
    expect(updates.at(-1)).toMatchObject([{ sequence: accepted.value.sequence, phase: "saving" }]);
    const committed = okResult<BufferedReaderWriteOutcome>("admit-highlight", {
      kind: "color-updated", bookId, annotationId: "annotation-1", revision: 1, color: "yellow",
    });
    service.complete(accepted.value.sequence, committed);
    expect(await accepted.value.completion).toBe(committed);
    expect(session.pendingWrites).toEqual([]);
    unsubscribe();
    await session.dispose(context("dispose"));
  });

  it("does not let A's committed reading-state ticket clear newer B; B advances only from A's commit", async () => {
    const { session, service } = await openedFixture();
    const a = session.bufferReadingState(statePatch(4), context("state-A"));
    const b = session.bufferReadingState(statePatch(12), context("state-B"));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) throw new Error("state admission failed");
    expect(session.readingStateDraft?.patch.payload.expectedRevision).toBe(0);
    expect(session.pendingWrites.map(write => write.sequence)).toEqual([a.value.sequence, b.value.sequence]);

    const committedA: ReadingStateCommitOutcome = { kind: "committed", state: readingState(1) };
    service.complete(a.value.sequence, okResult("state-A", committedA));
    expect(await a.value.completion).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
    expect(session.readingStateDraft?.patch.payload).toMatchObject({
      expectedRevision: 1, expectedSnapshot: { revision: 1 },
      resume: { locator: { payload: { range: { start: 12, end: 12 } } } },
    });
    expect(session.pendingWrites).toMatchObject([{ sequence: b.value.sequence, phase: "pending" }]);

    const committedB: ReadingStateCommitOutcome = { kind: "committed", state: readingState(2) };
    service.complete(b.value.sequence, okResult("state-B", committedB));
    expect(await b.value.completion).toMatchObject({ ok: true, value: { state: { revision: 2 } } });
    expect(session.readingStateDraft).toBeUndefined();
    expect(session.pendingWrites).toEqual([]);
    await session.dispose(context("dispose"));
  });

  it("rebases B when the complete write base matches across revision and update-precondition representations", async () => {
    const { session, service } = await openedFixture();
    const snapshotA = readingState(0);
    const a = session.bufferReadingState(statePatchAtBase(4, { revision: 0, snapshot: snapshotA }), context("equivalent-base-A"));
    expect(a.ok).toBe(true);
    if (!a.ok) throw a.error;

    const encodedB = statePatchAtBase(12, { revision: 0, snapshot: snapshotA });
    const { expectedRevision: _revision, ...payload } = encodedB.payload;
    const updateB: ReadingStatePatch = { payload: { ...payload, existingRevisionPrecondition: { kind: "update", expectedRevision: 0 } } };
    expect(session.markReadingStateDirty(updateB, context("equivalent-base-B"))).toMatchObject({ ok: true });
    const bBefore = session.readingStateDraft!;
    expect(bBefore).toMatchObject({ bookId, generation: session.currentGeneration, workspaceId,
      patch: { payload: { expectedSource: source, expectedSnapshot: snapshotA,
        existingRevisionPrecondition: { kind: "update", expectedRevision: 0 },
        resume: { locator: { payload: { range: { start: 12, end: 12 } } } } } } });

    const committedA: ReadingStateCommitOutcome = { kind: "committed", state: readingState(1) };
    service.complete(a.value.sequence, okResult("equivalent-base-A", committedA));
    expect(await a.value.completion).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
    expect(session.readingStateDraft).toMatchObject({ draftId: bBefore.draftId, bookId, generation: session.currentGeneration,
      patch: { payload: { expectedRevision: 1, expectedSnapshot: { bookId, revision: 1 },
        resume: { locator: { payload: { range: { start: 12, end: 12 } } } } } } });
    expect(session.readingStateDraft?.patch.payload).not.toHaveProperty("existingRevisionPrecondition");
    expect(session.pendingWrites).toEqual([]);

    const advanced = session.readingStateDraft!;
    expect(await session.resolveReadingStateDraft({ draftId: advanced.draftId, choice: "discard" }, context("discard-advanced-B")))
      .toMatchObject({ ok: true, value: { kind: "discarded" } });
    expect(await session.dispose(context("close-equivalent-base"))).toMatchObject({ ok: true });
  });

  it("explicitly retries its failed state receipt, then close drains a newer buffered save", async () => {
    const { session, service, publicationHandle } = await openedFixture();
    const failed = session.bufferReadingState(statePatchAtBase(4, { revision: 0, snapshot: readingState(0) }), context("retry-original"));
    expect(failed.ok).toBe(true);
    if (!failed.ok) throw failed.error;
    service.complete(failed.value.sequence, errorResult("retry-original", createDomainError("partial")));
    const originalFailure = await failed.value.completion;
    expect(originalFailure).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(session.pendingWrites).toMatchObject([{ sequence: failed.value.sequence, kind: "reading-state", phase: "failed" }]);

    const retried = await session.retryReadingState(context("explicit-state-retry"));
    expect(retried).toMatchObject({ ok: true, value: { bookId, revision: 1 } });
    expect(vi.mocked(service.retryPendingReadingState!).mock.calls.map(([id, sequence]) => [id, sequence]))
      .toEqual([[bookId, failed.value.sequence]]);
    expect(await failed.value.completion).toBe(originalFailure);
    expect(session.pendingWrites).toEqual([]);
    expect(session.readingStateDraft).toBeUndefined();
    if (!retried.ok || !retried.value) throw new Error("explicit retry returned no committed snapshot");

    const next = session.bufferReadingState(statePatchAtBase(12, { revision: retried.value.revision, snapshot: retried.value }), context("post-retry-state"));
    expect(next.ok).toBe(true);
    if (!next.ok) throw next.error;
    const closeFlush = deferred<Result<{ kind: "reader-writes-flushed"; throughSequence: number }>>();
    vi.mocked(service.flushPendingWrites!).mockImplementation(async () => closeFlush.promise);
    const disposing = session.dispose(context("close-post-retry"));
    await vi.waitFor(() => expect(service.flushPendingWrites).toHaveBeenCalledOnce());
    expect(publicationHandle.close).not.toHaveBeenCalled();

    service.complete(next.value.sequence, okResult("post-retry-state", { kind: "committed", state: readingState(2) }));
    closeFlush.resolve(okResult("close-post-retry", { kind: "reader-writes-flushed", throughSequence: next.value.sequence }));
    expect(await next.value.completion).toMatchObject({ ok: true, value: { kind: "committed", state: { revision: 2 } } });
    expect(await disposing).toMatchObject({ ok: true });
    expect(publicationHandle.close).toHaveBeenCalledOnce();
    expect(service.pendingWrites!(bookId)).toEqual([]);
    expect(await service.loadReadingState(bookId, context())).toMatchObject({ ok: true, value: { revision: 2 } });
  });

  it("preserves newer B and the failed ticket when retry rejects an externally changed state baseline", async () => {
    const { session, service, setCanonicalState } = await openedFixture();
    const failed = session.bufferReadingState(statePatchAtBase(4, { revision: 0, snapshot: readingState(0) }), context("external-A"));
    expect(failed.ok).toBe(true);
    if (!failed.ok) throw failed.error;
    service.complete(failed.value.sequence, errorResult("external-A", createDomainError("partial")));
    const originalFailure = await failed.value.completion;

    const bPatch = statePatchAtBase(12, { revision: 0, snapshot: readingState(0) });
    expect(session.markReadingStateDirty(bPatch, context("external-B"))).toMatchObject({ ok: true });
    const retainedB = session.readingStateDraft!;
    const external = readingState(0); external.resume!.progress = 0.91;
    setCanonicalState(external);

    expect(await session.retryReadingState(context("external-state-retry"))).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(vi.mocked(service.retryPendingReadingState!).mock.calls.map(([id, sequence]) => [id, sequence]))
      .toEqual([[bookId, failed.value.sequence]]);
    expect(session.readingStateDraft).toEqual(retainedB);
    expect(session.pendingWrites).toMatchObject([{ sequence: failed.value.sequence, kind: "reading-state", phase: "failed" }]);
    expect(await failed.value.completion).toBe(originalFailure);
    expect(service.discardPendingWrite).not.toHaveBeenCalled();

    expect(await session.resolveReadingStateDraft({ draftId: retainedB.draftId, choice: "discard" }, context("explicitly-discard-B")))
      .toMatchObject({ ok: true, value: { kind: "discarded" } });
    expect(session.pendingWrites).toEqual([]);
    expect(session.readingStateDraft).toBeUndefined();
    expect(await session.dispose(context("close-after-external-conflict"))).toMatchObject({ ok: true });
  });

  it("retries only this Session's failed state ticket and leaves another Session's failed ticket owned there", async () => {
    const first = await openedFixture();
    const otherHandle: PublicationHandle = { ...first.publicationHandle, close: vi.fn(async ctx => okResult(ctx.operationId, undefined)) };
    const otherPublicationService: PublicationService = { ...first.publicationService,
      open: async (_source, ctx) => okResult(ctx.operationId, otherHandle),
    };
    const other = new V3ReaderSession({ publicationService: otherPublicationService, readerDataService: first.service });
    expect(await other.load(bookId, context("other-session-open"))).toMatchObject({ ok: true });

    const owned = first.session.bufferReadingState(statePatchAtBase(4, { revision: 0, snapshot: readingState(0) }), context("owner-A"));
    const foreign = other.bufferReadingState(statePatchAtBase(12, { revision: 0, snapshot: readingState(0) }), context("owner-B"));
    expect(owned.ok && foreign.ok).toBe(true);
    if (!owned.ok || !foreign.ok) throw new Error("state admission failed");
    first.service.complete(owned.value.sequence, errorResult("owner-A", createDomainError("partial")));
    first.service.complete(foreign.value.sequence, errorResult("owner-B", createDomainError("partial")));
    const failedA = await owned.value.completion, failedB = await foreign.value.completion;
    expect(failedA).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(failedB).toMatchObject({ ok: false, error: { code: "partial" } });
    const retainedB = other.readingStateDraft!;

    expect(await first.session.retryReadingState(context("retry-only-A"))).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(vi.mocked(first.service.retryPendingReadingState!).mock.calls.map(([, sequence]) => sequence)).toEqual([owned.value.sequence]);
    expect(first.service.pendingWrites!(bookId)).toMatchObject([{ sequence: foreign.value.sequence, kind: "reading-state", phase: "failed" }]);
    expect(other.readingStateDraft).toEqual(retainedB);
    expect(await foreign.value.completion).toBe(failedB);
    expect(first.service.discardPendingWrite).not.toHaveBeenCalled();

    expect(await other.resolveReadingStateDraft({ draftId: retainedB.draftId, choice: "discard" }, context("other-resolves-B")))
      .toMatchObject({ ok: true, value: { kind: "discarded" } });
    expect(vi.mocked(first.service.discardPendingWrite!).mock.calls.map(([, sequence]) => sequence)).toEqual([foreign.value.sequence]);
    expect(await first.session.dispose(context("close-owner-A"))).toMatchObject({ ok: true });
    expect(await other.dispose(context("close-owner-B"))).toMatchObject({ ok: true });
    expect(first.publicationHandle.close).toHaveBeenCalledOnce();
    expect(otherHandle.close).toHaveBeenCalledOnce();
  });

  it.each(["discard", "save-local"] as const)("retires only this Session's settled failed state ticket after explicit %s so close can drain", async (choice) => {
    const { session, service, publicationService } = await openedFixture();
    const other = new V3ReaderSession({ publicationService, readerDataService: service });
    expect(await other.load("book-2", context("other-open"))).toMatchObject({ ok: true });

    const failed = session.bufferReadingState(statePatch(4), context("failed-state"));
    expect(failed.ok).toBe(true);
    if (!failed.ok) throw failed.error;
    service.setPhase(failed.value.sequence, "saving");
    service.complete(failed.value.sequence, errorResult("failed-state", createDomainError("partial")));
    expect(await failed.value.completion).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(session.pendingWrites).toMatchObject([{ sequence: failed.value.sequence, kind: "reading-state", phase: "failed" }]);
    const draft = session.readingStateDraft!;

    const unrelated = other.bufferMutation(mutation("book-2"), context("other-book-color"));
    expect(unrelated.ok).toBe(true);
    if (!unrelated.ok) throw unrelated.error;
    const resolution = choice === "discard"
      ? await session.resolveReadingStateDraft({ draftId: draft.draftId, choice }, context("resolve-discard"))
      : await session.resolveReadingStateDraft({ draftId: draft.draftId, choice, expectedSnapshot: readingState(0),
        patch: statePatch(12) }, context("resolve-save-local"));
    expect(resolution).toMatchObject({ ok: true, value: { kind: choice === "discard" ? "discarded" : "saved" } });
    expect(session.pendingWrites).toEqual([]);
    expect(session.readingStateDraft).toBeUndefined();
    expect(other.pendingWrites).toMatchObject([{ sequence: unrelated.value.sequence, bookId: "book-2", phase: "pending" }]);
    expect(vi.mocked(service.discardPendingWrite!).mock.calls.map(call => call[1])).toEqual([failed.value.sequence]);

    service.complete(unrelated.value.sequence, okResult("other-book-color", {
      kind: "color-updated", bookId: "book-2", annotationId: "annotation-1", revision: 1, color: "yellow",
    }));
    expect(await unrelated.value.completion).toMatchObject({ ok: true, value: { bookId: "book-2" } });
    expect(await session.dispose(context("close-after-resolution"))).toMatchObject({ ok: true });
    expect(await other.dispose(context("close-other"))).toMatchObject({ ok: true });
  });

  it("keeps a failed state ticket when save-local has no confirmed shared snapshot", async () => {
    const { session, service } = await openedFixture();
    const buffered = session.bufferReadingState(statePatch(4), context("unconfirmed-state"));
    if (!buffered.ok) throw buffered.error;
    const { sequence, completion } = buffered.value;
    service.complete(sequence, errorResult("unconfirmed-state", createDomainError("partial")));
    expect(await completion).toMatchObject({ ok: false, error: { code: "partial" } });
    const draft = session.readingStateDraft!;
    expect(await session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "save-local" }, context("unconfirmed-save-local")))
      .toMatchObject({ ok: false, error: { code: "invalid-input", message: "save-local requires the complete confirmed shared snapshot" } });
    expect(service.discardPendingWrite).not.toHaveBeenCalled();
    expect(session.pendingWrites).toMatchObject([{ sequence, kind: "reading-state", phase: "failed" }]);
    expect(session.readingStateDraft).toEqual(draft);
    expect(await session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "discard" }, context("discard-confirmed")))
      .toMatchObject({ ok: true, value: { kind: "discarded" } });
    expect(await session.dispose(context("close-confirmed"))).toMatchObject({ ok: true });
  });

  it("explicit position abandonment releases only its own failed state ticket, not same-book knowledge work", async () => {
    const { session, service } = await openedFixture();
    const state = session.bufferReadingState(statePatch(4), context("abandoned-position"));
    const knowledge = session.bufferMutation(mutation(), context("retained-knowledge"));
    expect(state.ok && knowledge.ok).toBe(true);
    if (!state.ok || !knowledge.ok) throw new Error("write admission failed");
    service.complete(state.value.sequence, errorResult("abandoned-position", createDomainError("partial")));
    const failed = await state.value.completion;
    expect(failed).toMatchObject({ ok: false, error: { code: "partial" } });

    expect(await session.resolveReadingStateDraft({ draftId: session.readingStateDraft!.draftId, choice: "discard" },
      context("continue-without-position"))).toMatchObject({ ok: true, value: { kind: "discarded" } });
    expect(service.discardPendingWrite).toHaveBeenCalledExactlyOnceWith(bookId, state.value.sequence, expect.anything());
    expect(service.pendingWrites!(bookId)).toMatchObject([{ sequence: knowledge.value.sequence, kind: "set-color", phase: "pending" }]);
    expect(await state.value.completion).toBe(failed);

    service.complete(knowledge.value.sequence, okResult("retained-knowledge", {
      kind: "color-updated", bookId, annotationId: "annotation-1", revision: 1, color: "yellow",
    }));
    expect(await knowledge.value.completion).toMatchObject({ ok: true, value: { kind: "color-updated" } });
    expect(await session.dispose(context("close-after-position-abandon"))).toMatchObject({ ok: true });
  });
  it.each(["discard", "save-local"] as const)("adopts the disposed owner's exact failed ticket and permits explicit %s without clearing another Reader", async choice => {
    const { session: oldOwner, publicationService, service, sequence, retained } = await disposedFailedStateOwner();
    const other = new V3ReaderSession({ publicationService, readerDataService: service });
    expect(await other.load("book-2", context("handoff-other-open"))).toMatchObject({ ok: true });
    const unrelated = other.bufferMutation(mutation("book-2"), context("handoff-other-ticket"));
    expect(unrelated.ok).toBe(true);
    if (!unrelated.ok) throw unrelated.error;

    const next = new V3ReaderSession({ publicationService, readerDataService: service });
    expect(await next.load(bookId, context("handoff-next-open"))).toMatchObject({ ok: true });
    const adopted = await next.adoptReadingStateDraft(retained, context("handoff-adopt"));
    expect(adopted).toMatchObject({ ok: true, value: { bookId, workspaceId, patch: retained.patch } });
    if (!adopted.ok) throw adopted.error;
    expect(adopted.value.generation).toBe(next.currentGeneration);
    expect(adopted.value.draftId).not.toBe(retained.draftId);
    expect(service.pendingWrites!(bookId)).toMatchObject([{ sequence, kind: "reading-state", phase: "failed" }]);

    const resolution = choice === "discard"
      ? await next.resolveReadingStateDraft({ draftId: adopted.value.draftId, choice }, context("handoff-discard"))
      : await next.resolveReadingStateDraft({ draftId: adopted.value.draftId, choice, expectedSnapshot: readingState(0),
        patch: statePatch(12) }, context("handoff-save-local"));
    expect(resolution).toMatchObject({ ok: true, value: { kind: choice === "discard" ? "discarded" : "saved" } });
    expect(service.pendingWrites!(bookId)).toEqual([]);
    expect(other.pendingWrites).toMatchObject([{ sequence: unrelated.value.sequence, bookId: "book-2", phase: "pending" }]);
    expect(vi.mocked(service.discardPendingWrite!).mock.calls.map(call => call[1])).toEqual([sequence]);
    if (choice === "save-local") {
      expect(vi.mocked(service.saveReadingState!).mock.calls).toHaveLength(1);
      expect(vi.mocked(service.saveReadingState!).mock.calls[0]![1].payload).toMatchObject({
        expectedRevision: 0, expectedSnapshot: { bookId, revision: 0 },
        resume: { locator: { payload: { range: { start: 12, end: 12 } } } },
      });
    } else expect(vi.mocked(service.saveReadingState!).mock.calls).toHaveLength(0);

    service.complete(unrelated.value.sequence, okResult("handoff-other-ticket", {
      kind: "color-updated", bookId: "book-2", annotationId: "annotation-1", revision: 1, color: "yellow",
    }));
    expect(await unrelated.value.completion).toMatchObject({ ok: true });
    expect(await next.dispose(context("handoff-next-close"))).toMatchObject({ ok: true });
    expect(await other.dispose(context("handoff-other-close"))).toMatchObject({ ok: true });
    expect(oldOwner.readingStateDraft).toBeDefined();
  });

  it("does not transfer failed-ticket ownership across services and rejects a modified same-service patch", async () => {
    const { publicationService, service, sequence, retained } = await disposedFailedStateOwner();
    const otherFixture = await openedFixture();
    const foreignAdoption = await otherFixture.session.adoptReadingStateDraft(retained, context("foreign-service-adopt"));
    expect(foreignAdoption).toMatchObject({ ok: true });
    if (!foreignAdoption.ok) throw foreignAdoption.error;
    expect(await otherFixture.session.resolveReadingStateDraft({ draftId: foreignAdoption.value.draftId, choice: "discard" },
      context("foreign-service-discard"))).toMatchObject({ ok: true, value: { kind: "discarded" } });
    expect(otherFixture.service.pendingWrites!(bookId)).toEqual([]);
    expect(service.pendingWrites!(bookId)).toMatchObject([{ sequence, kind: "reading-state", phase: "failed" }]);
    expect(await otherFixture.session.dispose(context("foreign-service-close"))).toMatchObject({ ok: true });

    const next = new V3ReaderSession({ publicationService, readerDataService: service });
    expect(await next.load(bookId, context("exact-handoff-open"))).toMatchObject({ ok: true });
    const modified = structuredClone(retained);
    modified.patch = statePatch(12);
    expect(await next.adoptReadingStateDraft(modified, context("modified-handoff-adopt"))).toMatchObject({ ok: false });
    expect(next.readingStateDraft).toBeUndefined();
    expect(service.pendingWrites!(bookId)).toMatchObject([{ sequence, kind: "reading-state", phase: "failed" }]);

    const adopted = await next.adoptReadingStateDraft(retained, context("exact-handoff-adopt"));
    expect(adopted).toMatchObject({ ok: true });
    if (!adopted.ok) throw adopted.error;
    expect(await next.resolveReadingStateDraft({ draftId: adopted.value.draftId, choice: "discard" }, context("exact-handoff-discard")))
      .toMatchObject({ ok: true, value: { kind: "discarded" } });
    expect(vi.mocked(service.discardPendingWrite!).mock.calls.map(call => call[1])).toEqual([sequence]);
    expect(await next.dispose(context("exact-handoff-close"))).toMatchObject({ ok: true });
  });

  it.each(["same-revision-different-snapshot", "different-revision", "create-precondition"] as const)(
    "does not rebase B on A's commit when B has a different complete write base (%s)", async (difference) => {
      const { session, service } = await openedFixture();
      const snapshotA = readingState(0);
      const first = session.bufferReadingState(statePatchAtBase(4, { revision: 0, snapshot: snapshotA }), context("base-A"));
      expect(first.ok).toBe(true);
      if (!first.ok) throw first.error;

      let nextPatch: ReadingStatePatch;
      if (difference === "same-revision-different-snapshot") {
        const otherSnapshot = readingState(0); otherSnapshot.resume!.progress = 0.3;
        nextPatch = statePatchAtBase(12, { revision: 0, snapshot: otherSnapshot });
      } else if (difference === "different-revision") {
        nextPatch = statePatchAtBase(12, { revision: 1, snapshot: readingState(1) });
      } else nextPatch = statePatchAtBase(12, { create: true });
      expect(session.markReadingStateDirty(nextPatch, context("base-B"))).toMatchObject({ ok: true });
      const bBeforeASettles = structuredClone(session.readingStateDraft!);

      service.complete(first.value.sequence, okResult("base-A", { kind: "committed", state: readingState(1) }));
      expect(await first.value.completion).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
      expect(session.readingStateDraft).toEqual(bBeforeASettles);
      expect(session.pendingWrites).toEqual([]);

      expect(await session.resolveReadingStateDraft({ draftId: bBeforeASettles.draftId, choice: "discard" }, context("discard-B")))
        .toMatchObject({ ok: true, value: { kind: "discarded" } });
      expect(await session.dispose(context("dispose"))).toMatchObject({ ok: true });
    },
  );

  it("keeps the publication open while close drains an admitted timer-held write", async () => {
    const { session, service, publicationHandle } = await openedFixture();
    const flush = deferred<Result<{ kind: "reader-writes-flushed"; throughSequence: number }>>();
    vi.mocked(service.flushPendingWrites!).mockImplementation(async () => flush.promise);
    const accepted = session.bufferMutation(mutation(), context("close-held-write"));
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) throw accepted.error;

    let closed: Result<void> | undefined;
    const disposing = session.dispose(context("close" )).then(result => { closed = result; return result; });
    await Promise.resolve();
    expect(service.flushPendingWrites).toHaveBeenCalledOnce();
    expect(publicationHandle.close).not.toHaveBeenCalled();
    expect(closed).toBeUndefined();

    service.complete(accepted.value.sequence, okResult("close-held-write", {
      kind: "color-updated", bookId, annotationId: "annotation-1", revision: 1, color: "yellow",
    }));
    flush.resolve(okResult("close", { kind: "reader-writes-flushed", throughSequence: accepted.value.sequence }));
    expect(await disposing).toMatchObject({ ok: true });
    expect(publicationHandle.close).toHaveBeenCalledOnce();
    expect(session.pendingWrites).toEqual([]);
  });
});
