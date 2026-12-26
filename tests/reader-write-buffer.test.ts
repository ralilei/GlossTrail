import { afterEach, describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { ReaderWriteBuffer, READER_WRITE_POLICY, type BufferedWrite } from "../src/data/reader-write-buffer";

const context = (): OperationContext => ({ operationId: "buffer", generation: 0, signal: new AbortController().signal });
const color = { kind: "color-updated" as const, bookId: "book", annotationId: "annotation", revision: 1, color: "green" as const };
const admit = (buffer: ReaderWriteBuffer<number>, value: number, key?: string, kind: BufferedWrite<number>["kind"] = "set-color", bookId = "book") =>
  buffer.admit({ bookId, kind, payload: value, bytes: 10, key, context: context() });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => vi.useRealTimers());

describe("application-owned reader write buffer", () => {
  it.each(["create-highlight", "set-color"] as const)("admits %s before asynchronous dispatch, without a timer or explicit flush", async kind => {
    vi.useFakeTimers();
    const events: string[] = [], release = deferred();
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => {
      events.push("execute"); await release.promise; return items.map(() => okResult("buffer", color));
    });
    const buffer = new ReaderWriteBuffer<number>(execute);
    buffer.subscribe(writes => { events.push(writes[0]?.phase ?? "settled"); });
    const ticket = admit(buffer, 1, undefined, kind); if (!ticket.ok) throw ticket.error;
    events.push("ticket returned");
    const settled = vi.fn(); void ticket.value.completion.then(settled);
    expect(events).toEqual(["pending", "ticket returned"]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["pending", "ticket returned", "saving", "execute"]);
    expect(settled).not.toHaveBeenCalled();
    release.resolve(); expect(await ticket.value.completion).toMatchObject({ ok: true, value: color });
    expect(buffer.pending()).toEqual([]);
  });
  it("naturally batches waiting highlights, superseding only a waiting color and not holding other books", async () => {
    vi.useFakeTimers();
    const release = deferred();
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => {
      if (items[0].payload === 1) await release.promise;
      return items.map(() => okResult("buffer", color));
    });
    const calls = () => execute.mock.calls.map(([items]) => items.map(item => item.payload));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const first = admit(buffer, 1, "color"); if (!first.ok) throw first.error;
    await vi.advanceTimersByTimeAsync(0); expect(calls()).toEqual([[1]]);
    const old = admit(buffer, 2, "color"); if (!old.ok) throw old.error;
    await vi.advanceTimersByTimeAsync(600); expect(calls()).toEqual([[1]]);
    const next = admit(buffer, 3, "color"); if (!next.ok) throw next.error;
    const other = admit(buffer, 4, undefined, "set-color", "other"); if (!other.ok) throw other.error;
    expect(await old.value.completion).toMatchObject({ ok: true, value: { kind: "superseded", supersededBy: next.value.sequence } });
    await vi.advanceTimersByTimeAsync(4000); expect(calls()).toEqual([[1], [4]]);
    const later = admit(buffer, 5, "another-color"); if (!later.ok) throw later.error;
    expect(buffer.pending("book")).toMatchObject([{ phase: "saving" }, { phase: "pending" }, { phase: "pending" }]);
    expect(vi.getTimerCount()).toBe(0);
    release.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toEqual([[1], [4], [3, 5]]);
    for (const ticket of [first, next, other, later]) expect(await ticket.value.completion).toMatchObject({ ok: true, value: color });
    expect(buffer.pending()).toEqual([]);
  });
  it("leaves an independent state behind its 1s quiet deadline and still bounds continuous state input at 5s", async () => {
    vi.useFakeTimers();
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => items.map(() => okResult("buffer", color)));
    const calls = () => execute.mock.calls.map(([items]) => items.map(item => item.payload));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const state = admit(buffer, 0, "state", "reading-state"); if (!state.ok) throw state.error;
    await vi.advanceTimersByTimeAsync(500);
    admit(buffer, 1);
    await vi.advanceTimersByTimeAsync(0); expect(calls()).toEqual([[1]]);
    expect(buffer.pending()).toMatchObject([{ sequence: state.value.sequence, phase: "pending" }]);
    await vi.advanceTimersByTimeAsync(499); expect(calls()).toEqual([[1]]);
    await vi.advanceTimersByTimeAsync(1); expect(calls()).toEqual([[1], [0]]);
    admit(buffer, 2, "state", "reading-state");
    for (let n = 3; n <= 7; n++) { await vi.advanceTimersByTimeAsync(900); admit(buffer, n, "state", "reading-state"); }
    await vi.advanceTimersByTimeAsync(499); expect(calls()).toEqual([[1], [0]]);
    await vi.advanceTimersByTimeAsync(1); expect(calls()).toEqual([[1], [0], [7]]);
  });
  it("reserves due state in order while leaving later highlights to batch across its deadline", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => {
      if (items[0].payload === 1) await gate.promise;
      return items.map(() => okResult("buffer", color));
    });
    const buffer = new ReaderWriteBuffer<number>(execute);
    admit(buffer, 1);
    await vi.advanceTimersByTimeAsync(0);
    admit(buffer, 2); admit(buffer, 3, "state", "reading-state"); admit(buffer, 4);
    await vi.advanceTimersByTimeAsync(1000);
    expect(buffer.pending().map(write => write.phase)).toEqual(["saving", "saving", "saving", "pending"]);
    admit(buffer, 5);
    gate.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(execute.mock.calls.map(([items]) => items.map(item => item.payload))).toEqual([[1], [2, 3], [4, 5]]);
    expect(buffer.pending()).toEqual([]);
  });
  it("freezes earlier work before a barrier and starts later input only after that barrier releases", async () => {
    vi.useFakeTimers();
    const order: number[] = [], firstGate = deferred(), barrierGate = deferred();
    const buffer = new ReaderWriteBuffer<number>(async (items: readonly BufferedWrite<number>[]) => {
      order.push(...items.map(item => item.payload));
      if (items[0].payload === 1) await firstGate.promise;
      return items.map(() => okResult("buffer", color));
    });
    const first = admit(buffer, 1, "color"); if (!first.ok) throw first.error;
    const barrier = buffer.barrier("book", async () => { order.push(2); await barrierGate.promise; });
    const next = admit(buffer, 3, "color"); if (!next.ok) throw next.error;
    await vi.advanceTimersByTimeAsync(0); expect(order).toEqual([1]);
    firstGate.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual([1, 2]);
    expect(buffer.pending()).toMatchObject([{ sequence: next.value.sequence, phase: "pending" }]);
    barrierGate.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual([1, 2, 3]); await barrier;
    expect(await next.value.completion).toMatchObject({ ok: true });
  });
  it("reserves the barrier before a saving listener can reserve a later barrier", async () => {
    const order: number[] = [];
    const buffer = new ReaderWriteBuffer<number>(async items => { order.push(items[0].payload); return [okResult("buffer", color)]; });
    admit(buffer, 1);
    let later: Promise<void> | undefined;
    const unsubscribe = buffer.subscribe(writes => {
      if (writes[0]?.phase !== "saving") return;
      unsubscribe();
      later = buffer.barrier("book", async () => { order.push(3); });
    });
    const first = buffer.barrier("book", async () => { order.push(2); });
    expect(later).toBeDefined(); await first; await later;
    expect(order).toEqual([1, 2, 3]);
  });
  it("retains failures and blocks dependent work without replay, then permits explicit discard", async () => {
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => items.map(() => errorResult<never>("buffer", createDomainError("partial"))));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const ticket = admit(buffer, 1); if (!ticket.ok) throw ticket.error;
    expect(await buffer.flush(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(buffer.pending()).toMatchObject([{ phase: "failed" }]);
    expect(admit(buffer, 2)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await buffer.flush(context())).toMatchObject({ ok: false }); expect(execute).toHaveBeenCalledOnce();
    expect(buffer.discard("book", ticket.value.sequence, context()).ok).toBe(true);
    expect(buffer.pending()).toEqual([]);
  });
  it("lets knowledge work pass a failed position ticket without admitting another position write", async () => {
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => items.map(item => item.kind === "reading-state"
      ? errorResult<never>("buffer", createDomainError("partial", { message: "state dispatch failed" }))
      : okResult("buffer", color)));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const state = admit(buffer, 1, undefined, "reading-state"); if (!state.ok) throw state.error;
    expect(await buffer.flush(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await state.value.completion).toMatchObject({ ok: false, error: { code: "partial" } });

    expect(admit(buffer, 2, undefined, "reading-state")).toMatchObject({ ok: false, error: { code: "conflict" } });
    const knowledge = admit(buffer, 3);
    expect(knowledge.ok).toBe(true);
    if (!knowledge.ok) throw knowledge.error;
    expect(await buffer.flush(context())).toMatchObject({ ok: false }); // The old position obligation remains visible to drains.
    expect(await knowledge.value.completion).toMatchObject({ ok: true, value: color });
    expect(execute.mock.calls[1][0].map(item => item.kind)).toEqual(["set-color"]);
    expect(buffer.pending()).toMatchObject([{ sequence: state.value.sequence, kind: "reading-state", phase: "failed" }]);
    buffer.dispose();
  });
  it("blocks a pre-admitted later position after failure but dispatches following knowledge in sequence", async () => {
    const started = deferred(), release = deferred(); let calls = 0;
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => {
      if (calls++ === 0) { started.resolve(); await release.promise; return items.map(() => errorResult<never>("buffer", createDomainError("partial"))); }
      return items.map(() => okResult("buffer", color));
    });
    const buffer = new ReaderWriteBuffer<number>(execute);
    const first = admit(buffer, 1, undefined, "reading-state"); if (!first.ok) throw first.error;
    const firstFlush = buffer.flush(context()); await started.promise;
    const second = admit(buffer, 2, undefined, "reading-state"); if (!second.ok) throw second.error;
    release.resolve(); expect(await firstFlush).toMatchObject({ ok: false });
    const knowledge = admit(buffer, 3); if (!knowledge.ok) throw knowledge.error;
    expect(await buffer.flush(context())).toMatchObject({ ok: false });
    expect(await second.value.completion).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await knowledge.value.completion).toMatchObject({ ok: true, value: color });
    expect(execute.mock.calls.map(call => call[0].map(item => item.payload))).toEqual([[1], [3]]);
    buffer.dispose();
  });
  it("does not let a later state retry overtake an earlier failed knowledge write", async () => {
    const started = deferred(), release = deferred();
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => {
      if (items[0].kind === "set-color") {
        started.resolve(); await release.promise;
        return items.map(() => errorResult<never>("buffer", createDomainError("partial")));
      }
      return items.map(() => okResult("buffer", color));
    });
    const buffer = new ReaderWriteBuffer<number>(execute);
    const knowledge = admit(buffer, 1); if (!knowledge.ok) throw knowledge.error;
    const firstFlush = buffer.flush(context()); await started.promise;
    const state = admit(buffer, 2, undefined, "reading-state"); if (!state.ok) throw state.error;
    release.resolve(); expect(await firstFlush).toMatchObject({ ok: false });
    expect(await buffer.flush(context())).toMatchObject({ ok: false });
    expect(await state.value.completion).toMatchObject({ ok: false, error: { code: "conflict" } });
    const retry = vi.fn(async () => okResult("retry", color));
    expect(await buffer.retryFailed("book", state.value.sequence, context(), retry)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(retry).not.toHaveBeenCalled(); buffer.dispose();
  });
  it.each(["all", "reading-state", "immediate-gate"] as const)("reports the original knowledge error in %s without changing the non-dispatched state's receipt", async scope => {
    vi.useFakeTimers();
    const root = createDomainError("partial", { message: "Book activation needs inspection", cause: { activation: "uncertain" }, userAction: "resolve" });
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => items.map(() => errorResult<never>("buffer", root)));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const state = admit(buffer, 1, undefined, "reading-state"); if (!state.ok) throw state.error;
    const knowledge = admit(buffer, 2); if (!knowledge.ok) throw knowledge.error;
    await vi.advanceTimersByTimeAsync(0);
    expect(await knowledge.value.completion).toMatchObject({ ok: false, error: root });
    await vi.advanceTimersByTimeAsync(1000);
    const original = await state.value.completion;
    if (original.ok) throw new Error("State was not dispatched");
    expect(original.error.code).toBe("conflict");
    expect(execute.mock.calls.map(([items]) => items.map(item => item.payload))).toEqual([[2]]);
    const lookup = async () => {
      if (scope === "immediate-gate") return buffer.blockingFailure("book", "reading-state");
      const result = await buffer.flush(context(), "book", scope);
      if (result.ok) throw new Error("An unresolved failure should block the flush");
      return result;
    };
    expect((await lookup())?.error).toBe(root);
    if (scope === "immediate-gate") {
      expect(await lookup()).toMatchObject({ sequence: knowledge.value.sequence });
      // A pre-root watermark still sees its own failed state, not the later ticket.
      expect(buffer.blockingFailure("book", "reading-state", knowledge.value.sequence)).toMatchObject({
        sequence: state.value.sequence, error: original.error,
      });
    }
    const retry = vi.fn(async () => okResult("retry", color));
    expect(await buffer.retryFailed("book", state.value.sequence, context(), retry)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(retry).not.toHaveBeenCalled();
    expect(await buffer.retryFailed("book", knowledge.value.sequence, context(), retry)).toMatchObject({ ok: true });
    expect((await lookup())?.error).toBe(original.error);
    expect(await buffer.retryFailed("book", state.value.sequence, context(), retry)).toMatchObject({ ok: true });
    expect(await state.value.completion).toBe(original);
    expect(buffer.pending()).toEqual([]);
  });
  it.each(["all", "reading-state"] as const)("does not promote a later failure into an in-flight %s flush watermark", async scope => {
    const firstGate = deferred();
    const original = createDomainError("conflict", { message: "The state snapshot changed" });
    const newer = createDomainError("partial", { message: "Uncertain Book activation", userAction: "resolve" });
    const buffer = new ReaderWriteBuffer<number>(async items => {
      if (items[0].payload === 1) { await firstGate.promise; return [errorResult("state", original)]; }
      return [errorResult("knowledge", newer)];
    });
    const state = admit(buffer, 1, undefined, "reading-state"); if (!state.ok) throw state.error;
    const flushing = buffer.flush(context(), undefined, scope);
    const later = admit(buffer, 2, undefined, "set-color", "other"); if (!later.ok) throw later.error;
    try { expect(await later.value.completion).toMatchObject({ ok: false, error: newer }); }
    finally { firstGate.resolve(); }
    expect(await flushing).toMatchObject({ ok: false, error: original });
  });
  it.each([["reserved", true], ["running", true], ["reserved", false], ["running", false]] as const)(
    "flush follows the %s retry settlement (success=%s), not its immutable original failure", async (window, success) => {
      const oldError = createDomainError("partial", { message: "original failure" }), newError = createDomainError("conflict", { message: "retry failure" });
      const buffer = new ReaderWriteBuffer<number>(async items => items.map(() => errorResult<never>("buffer", oldError)));
      const admitted = admit(buffer, 1); if (!admitted.ok) throw admitted.error;
      expect((await buffer.flush(context())).ok).toBe(false);
      const original = await admitted.value.completion, started = deferred(), gate = deferred();
      const retry = buffer.retryFailed("book", admitted.value.sequence, context(), async () => {
        started.resolve(); await gate.promise;
        return success ? okResult("retry", color) : errorResult<never>("retry", newError);
      });
      if (window === "running") await started.promise;
      const flushing = buffer.flush(context()); // Reserved branch has no intervening microtask.
      gate.resolve(); expect((await retry).ok).toBe(success);
      if (success) { expect((await flushing).ok).toBe(true); expect(buffer.pending()).toEqual([]); }
      else {
        expect(await flushing).toMatchObject({ ok: false, error: newError });
        expect(buffer.pending()).toMatchObject([{ phase: "failed", error: newError }]);
        expect(admit(buffer, 2)).toMatchObject({ ok: false, error: { code: "conflict" } });
      }
      expect(await admitted.value.completion).toBe(original);
      expect(original).toMatchObject({ ok: false, error: oldError }); buffer.dispose();
    });
  it.each(["before-settlement", "during-settlement"] as const)("flush sees reconciliation's current settlement when started %s", async window => {
    const buffer = new ReaderWriteBuffer<number>(async items => items.map(() => errorResult<never>("buffer", createDomainError("partial"))));
    const admitted = admit(buffer, 1); if (!admitted.ok) throw admitted.error;
    await buffer.flush(context()); const original = await admitted.value.completion;
    const before = deferred(), entered = deferred(), gate = deferred();
    const reconciling = buffer.barrier("book", async () => {
      await before.promise;
      return buffer.settleFailed("book", admitted.value.sequence, context(), async () => {
        entered.resolve(); await gate.promise; return okResult("reconcile", color);
      });
    });
    if (window === "during-settlement") { before.resolve(); await entered.promise; }
    const flushing = buffer.flush(context()); before.resolve(); gate.resolve();
    expect((await reconciling).ok).toBe(true); expect((await flushing).ok).toBe(true);
    expect(buffer.pending()).toEqual([]); expect(await admitted.value.completion).toBe(original); buffer.dispose();
  });
  it("flush captures a watermark and does not wait for subsequently admitted work", async () => {
    const firstGate = deferred(), nextGate = deferred();
    const buffer = new ReaderWriteBuffer<number>(async (items: readonly BufferedWrite<number>[]) => {
      await (items[0].payload === 1 ? firstGate : nextGate).promise;
      return items.map(() => okResult("buffer", color));
    });
    const first = admit(buffer, 1); if (!first.ok) throw first.error;
    const flushing = buffer.flush(context());
    const next = admit(buffer, 2); if (!next.ok) throw next.error;
    try {
      firstGate.resolve();
      expect(await flushing).toMatchObject({ ok: true, value: { throughSequence: first.value.sequence } });
      expect(buffer.pending()).toMatchObject([{ sequence: next.value.sequence }]);
    } finally { nextGate.resolve(); }
    expect(await next.value.completion).toMatchObject({ ok: true });
  });
  it("retains capacity backpressure and all accepted receipts while a barrier is held", async () => {
    const gate = deferred(), execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => items.map(() => okResult("buffer", color)));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const barrier = buffer.barrier("book", () => gate.promise);
    const tickets = Array.from({ length: READER_WRITE_POLICY.maxBookItems }, (_, index) => {
      const ticket = admit(buffer, index); if (!ticket.ok) throw ticket.error;
      return ticket.value;
    });
    expect(admit(buffer, tickets.length)).toMatchObject({ ok: false, error: { code: "conflict", retryable: true } });
    expect(buffer.pending()).toHaveLength(tickets.length); expect(execute).not.toHaveBeenCalled();
    gate.resolve(); await barrier;
    for (const ticket of tickets) expect(await ticket.completion).toMatchObject({ ok: true });
    expect(execute).toHaveBeenCalledOnce(); expect(execute.mock.calls[0][0]).toHaveLength(tickets.length);
    expect(buffer.pending()).toEqual([]);
  });
  it("does not start scheduled work after discarding a waiting write or disposing the idle buffer", async () => {
    vi.useFakeTimers();
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => items.map(() => okResult("buffer", color)));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const discarded = admit(buffer, 1); if (!discarded.ok) throw discarded.error;
    expect(buffer.discard("book", discarded.value.sequence, context()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(await discarded.value.completion).toMatchObject({ ok: false, error: { code: "cancelled" } });
    const queued = admit(buffer, 2); if (!queued.ok) throw queued.error;
    buffer.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(await queued.value.completion).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(execute).not.toHaveBeenCalled(); expect(buffer.pending()).toEqual([]);
  });
  it("keeps the dispatched result and cancels the waiting ticket when disposed mid-save", async () => {
    const started = deferred(), release = deferred();
    const failure = createDomainError("partial", { message: "Host write needs independent inspection" });
    const execute = vi.fn(async () => { started.resolve(); await release.promise; return [errorResult<never>("first-write", failure)]; });
    const retire = vi.fn();
    const buffer = new ReaderWriteBuffer<number>(execute, retire);
    const dispatched = admit(buffer, 1, "color"); if (!dispatched.ok) throw dispatched.error;
    await started.promise;
    const waiting = admit(buffer, 2, "color"); if (!waiting.ok) throw waiting.error;
    buffer.dispose();
    try {
      expect(await waiting.value.completion).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(buffer.pending()).toMatchObject([{ sequence: dispatched.value.sequence, phase: "saving" }]);
    } finally { release.resolve(); }
    expect(await dispatched.value.completion).toMatchObject({ ok: false, operationId: "first-write", error: failure });
    expect(buffer.pending()).toMatchObject([{ sequence: dispatched.value.sequence, phase: "failed", error: failure }]);
    expect(retire.mock.calls).toEqual([[2, "discarded"]]);
    expect(execute).toHaveBeenCalledOnce();
  });
  it("excludes a nested barrier reserved by a flush listener from the captured tail", async () => {
    const lateStarted = deferred(), lateRelease = deferred();
    const buffer = new ReaderWriteBuffer<number>(async items => items.map(() => okResult("buffer", color)));
    const ticket = admit(buffer, 1, "state", "reading-state"); if (!ticket.ok) throw ticket.error;
    let nested: Promise<void> | undefined;
    const unsubscribe = buffer.subscribe(writes => {
      if (nested || !writes.some(write => write.phase === "saving")) return;
      nested = buffer.barrier("book", async () => { lateStarted.resolve(); await lateRelease.promise; });
    });
    try {
      const flushing = buffer.flush(context(), "book");
      await lateStarted.promise;
      expect(await flushing).toMatchObject({ ok: true, value: { throughSequence: ticket.value.sequence } });
    } finally {
      lateRelease.resolve();
      await nested;
      unsubscribe();
    }
  });
  it("dispatches a legal oversized singleton rather than adding an incompatible size rejection", async () => {
    const execute = vi.fn(async (items: readonly BufferedWrite<number>[]) => items.map(() => okResult("buffer", color)));
    const buffer = new ReaderWriteBuffer<number>(execute);
    const ticket = buffer.admit({ bookId: "book", kind: "set-color", payload: 1, bytes: READER_WRITE_POLICY.maxBookBytes + 1, context: context() });
    expect(ticket.ok).toBe(true); await buffer.flush(context()); expect(execute).toHaveBeenCalledOnce();
  });
});
