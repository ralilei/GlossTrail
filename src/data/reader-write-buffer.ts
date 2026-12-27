import { createDomainError, errorResult, okResult, type BookId, type OperationContext, type Result } from "./contracts";
import type { BufferedReaderWriteOutcome, BufferedReaderWriteTicket, PendingReaderWrite, ReaderWriteFlushOutcome, Unsubscribe } from "./reader-data-contracts";

// Pending reading state outlives any individual reader window.
function stateTimers() {
  return typeof window === "undefined" ? { setTimeout, clearTimeout } : window;
}

/** Deadlines reserve dispatch; they do not promise persistence or bound crash loss. */
export const READER_WRITE_POLICY = Object.freeze({
  stateQuietMs: 1000,
  stateMaxMs: 5000,
  maxBookItems: 32,
  maxBookBytes: 1024 * 1024,
  maxItems: 256,
  maxBytes: 8 * 1024 * 1024,
})

export interface BufferedWrite<T> {
  sequence: number;
  bookId: BookId;
  kind: PendingReaderWrite["kind"];
  payload: T;
  context: OperationContext;
}
export interface FailedBufferedWrite<T> extends BufferedWrite<T> {
  /** False proves this buffer never dispatched the entry; caller payload proof covers later stages. */
  dispatched: boolean;
  error?: PendingReaderWrite["error"];
}
interface Entry<T> extends FailedBufferedWrite<T> {
  bytes: number;
  key?: string;
  firstAt: number;
  lastAt: number;
  /** Reservation order can differ from admission when knowledge passes not-yet-due state. */
  dispatchOrder?: number;
  /** The blocking ticket, only for a failure produced without dispatch by this buffer. */
  blockedBy?: number;
  phase: PendingReaderWrite["phase"];
  error?: PendingReaderWrite["error"];
  completion: Promise<Result<BufferedReaderWriteOutcome>>;
  /** Current owned attempt; the public completion above remains the original immutable receipt. */
  settlement: Promise<Result<BufferedReaderWriteOutcome>>;
  resolve(result: Result<BufferedReaderWriteOutcome>): void;
}
interface Lane<T> {
  pending: Entry<T>[];
  tail?: Promise<void>;
  stateTimer?: ReturnType<typeof setTimeout>;
  knowledgeScheduled?: boolean;
}

function failureCause<T extends { blockedBy?: number }>(
  failure: T,
  blocker: (sequence: number) => T | undefined,
): T {
  let cause = failure
  while (cause.blockedBy !== undefined) {
    const previous = blocker(cause.blockedBy)
    if (!previous) break
    cause = previous
  }
  return cause
}

function failedWorkBlocks(
  failedKind: PendingReaderWrite['kind'],
  nextKind: PendingReaderWrite['kind'],
): boolean {
  return failedKind !== 'reading-state' || nextKind === 'reading-state'
}

export class ReaderWriteBuffer<T> {
  private sequence = 0
  private dispatchOrder = 0
  private disposed = false
  private readonly entries = new Map<number, Entry<T>>()
  private readonly lanes = new Map<BookId, Lane<T>>()
  private readonly listeners = new Set<(writes: readonly PendingReaderWrite[]) => void>()

  constructor(
    private readonly execute: (
      items: readonly BufferedWrite<T>[],
    ) => Promise<readonly Result<BufferedReaderWriteOutcome>[]>,
    private readonly retire: (payload: T, reason: 'settled' | 'discarded' | 'superseded') => void = () => undefined,
    private readonly blocks: (failed: FailedBufferedWrite<T>, next: PendingReaderWrite['kind']) => boolean =
      (failed, next) => failedWorkBlocks(failed.kind, next),
  ) {}

  private findFailure(
    bookId: BookId,
    next: PendingReaderWrite['kind'],
    includes: (entry: Entry<T>) => boolean,
  ): Entry<T> | undefined {
    for (const entry of this.entries.values()) {
      if (entry.bookId === bookId && entry.phase === 'failed' && includes(entry)
        && this.blocks(entry, next)) {
        return entry
      }
    }
    return undefined
  }

  blockingFailure(
    bookId: BookId,
    next: PendingReaderWrite['kind'],
    beforeSequence = Infinity,
  ): PendingReaderWrite | undefined {
    const failure = this.findFailure(bookId, next, entry => entry.sequence < beforeSequence)
    if (!failure) return undefined
    const cause = failureCause(failure, sequence => {
      const candidate = this.entries.get(sequence)
      return candidate?.phase === 'failed' && sequence < beforeSequence
        && this.blocks(candidate, next)
        ? candidate
        : undefined
    })
    return {
      bookId,
      sequence: cause.sequence,
      kind: cause.kind,
      phase: cause.phase,
      ...(cause.error ? { error: cause.error } : {}),
    }
  }

  private earlierFailure(entry: Entry<T>): Entry<T> | undefined {
    return this.findFailure(entry.bookId, entry.kind, candidate =>
      candidate.dispatchOrder! < entry.dispatchOrder!,
    )
  }

  private lane(bookId: BookId): Lane<T> {
    let lane = this.lanes.get(bookId)
    if (!lane) {
      lane = { pending: [] }
      this.lanes.set(bookId, lane)
    }
    return lane
  }

  pending(bookId?: BookId): readonly PendingReaderWrite[] {
    return [...this.entries.values()]
      .filter(entry => bookId === undefined || entry.bookId === bookId)
      .map(entry => ({
        bookId: entry.bookId,
        sequence: entry.sequence,
        kind: entry.kind,
        phase: entry.phase,
        ...(entry.error ? { error: entry.error } : {}),
      }))
  }

  subscribe(listener: (writes: readonly PendingReaderWrite[]) => void): Unsubscribe {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(this.pending())
      } catch (cause) {
        console.error('Reader pending-write listener failed', cause)
      }
    }
  }

  admit(
    input: Omit<BufferedWrite<T>, 'sequence'> & { bytes: number; key?: string },
    canSupersede?: (previous: T) => boolean,
  ): Result<BufferedReaderWriteTicket> {
    const { bookId, context } = input
    if (this.disposed || context.signal.aborted) {
      return errorResult(context.operationId, createDomainError('cancelled'))
    }
    if (this.blockingFailure(bookId, input.kind)) {
      return errorResult(context.operationId, createDomainError('conflict', {
        message: 'Resolve or explicitly discard the failed pending write before accepting dependent work',
      }))
    }
    const lane = this.lane(bookId)
    const previous = input.key === undefined ? undefined : lane.pending.find(entry => entry.key === input.key)
    if (previous && canSupersede && !canSupersede(previous.payload)) {
      return errorResult(context.operationId, createDomainError('conflict', {
        message: 'The pending write cannot be superseded by this request',
      }))
    }
    const retained = [...this.entries.values()].filter(entry => entry !== previous)
    const local = retained.filter(entry => entry.bookId === bookId)
    if (retained.length !== 0 && (
      retained.length >= READER_WRITE_POLICY.maxItems
      || retained.reduce((sum, entry) => sum + entry.bytes, 0) + input.bytes > READER_WRITE_POLICY.maxBytes
      || local.length >= READER_WRITE_POLICY.maxBookItems
      || local.reduce((sum, entry) => sum + entry.bytes, 0) + input.bytes > READER_WRITE_POLICY.maxBookBytes
    )) {
      if (this.freeze(bookId)) this.emit()
      return errorResult(context.operationId, createDomainError('conflict', {
        message: 'Pending-write budget reached; retain the draft and retry after the current save settles',
        retryable: true,
      }))
    }

    const sequence = ++this.sequence
    const now = Date.now()
    let resolve!: Entry<T>['resolve']
    const completion = new Promise<Result<BufferedReaderWriteOutcome>>(done => { resolve = done })
    const entry: Entry<T> = {
      ...input,
      sequence,
      context: { ...context },
      phase: 'pending',
      completion,
      settlement: completion,
      resolve,
      firstAt: previous?.firstAt ?? now,
      lastAt: now,
      dispatched: false,
    }

    if (previous) {
      lane.pending.splice(lane.pending.indexOf(previous), 1)
      this.entries.delete(previous.sequence)
      this.retire(previous.payload, 'superseded')
      previous.resolve(okResult(previous.context.operationId, {
        kind: 'superseded',
        bookId,
        sequence: previous.sequence,
        supersededBy: sequence,
      }))
    }
    this.entries.set(sequence, entry)
    lane.pending.push(entry)

    const pendingBytes = lane.pending.reduce((sum, pending) => sum + pending.bytes, 0)
    if (lane.pending.length >= READER_WRITE_POLICY.maxBookItems
      || pendingBytes >= READER_WRITE_POLICY.maxBookBytes
      || this.entries.size >= READER_WRITE_POLICY.maxItems
      || retained.reduce((sum, entry) => sum + entry.bytes, 0) + input.bytes >= READER_WRITE_POLICY.maxBytes) {
      this.freeze(bookId)
    } else if (entry.kind === 'reading-state') {
      this.armState(bookId, lane)
    } else {
      this.scheduleKnowledge(bookId, lane)
    }
    this.emit()
    return okResult(context.operationId, { bookId, sequence, completion })
  }

  private stateDeadline(lane: Lane<T>): number {
    let firstAt = Infinity
    let lastAt = -Infinity
    for (const entry of lane.pending) {
      if (entry.kind !== 'reading-state') continue
      firstAt = Math.min(firstAt, entry.firstAt)
      lastAt = Math.max(lastAt, entry.lastAt)
    }
    if (firstAt === Infinity) return Infinity
    return Math.min(lastAt + READER_WRITE_POLICY.stateQuietMs, firstAt + READER_WRITE_POLICY.stateMaxMs)
  }

  private armState(bookId: BookId, lane: Lane<T>): void {
    if (lane.stateTimer !== undefined) {
      stateTimers().clearTimeout(lane.stateTimer)
      lane.stateTimer = undefined
    }
    if (this.disposed) return
    const deadline = this.stateDeadline(lane)
    if (deadline === Infinity) return
    lane.stateTimer = stateTimers().setTimeout(() => {
      lane.stateTimer = undefined
      if (this.freeze(bookId, lane.tail ? 'through-state' : 'all')) this.emit()
    }, Math.max(0, deadline - Date.now()))
  }

  private scheduleKnowledge(bookId: BookId, lane: Lane<T>): void {
    if (this.disposed || lane.tail || lane.knowledgeScheduled
      || !lane.pending.some(entry => entry.kind !== 'reading-state')) return
    lane.knowledgeScheduled = true
    queueMicrotask(() => {
      lane.knowledgeScheduled = false
      if (this.disposed || lane.tail) return
      const scope = lane.stateTimer !== undefined && this.stateDeadline(lane) <= Date.now()
        ? 'all'
        : 'knowledge'
      if (this.freeze(bookId, scope)) this.emit()
    })
  }

  private trackTail(bookId: BookId, lane: Lane<T>, tail: Promise<void>): void {
    lane.tail = tail
    const advance = () => {
      if (lane.tail !== tail) return
      lane.tail = undefined
      this.scheduleKnowledge(bookId, lane)
    }
    void tail.then(advance, advance)
  }
  private freeze(bookId: BookId, scope: 'all' | 'knowledge' | 'through-state' = 'all'): boolean {
    const lane = this.lane(bookId);
    let end = lane.pending.length;
    if (scope === 'through-state') {
      while (end > 0 && lane.pending[end - 1].kind !== 'reading-state') end--;
    }
    const frozen = scope === 'knowledge'
      ? lane.pending.filter((entry) => entry.kind !== 'reading-state')
      : lane.pending.splice(0, end);
    if (frozen.length === 0) return false;

    if (scope === 'knowledge') {
      lane.pending = lane.pending.filter((entry) => entry.kind === 'reading-state');
    } else {
      this.armState(bookId, lane);
    }
    for (const entry of frozen) {
      entry.phase = 'saving';
      entry.dispatchOrder = ++this.dispatchOrder;
    }

    const tail = (lane.tail ?? Promise.resolve()).then(async () => {
      const settled = new Map<number, Result<BufferedReaderWriteOutcome>>();
      const runnable: Entry<T>[] = [];
      if (this.disposed) {
        for (const entry of frozen) {
          settled.set(entry.sequence, errorResult(entry.context.operationId, createDomainError('cancelled')));
        }
      } else {
        for (const entry of frozen) {
          const blocker = this.earlierFailure(entry);
          if (blocker) {
            entry.blockedBy = blocker.sequence;
            settled.set(entry.sequence, errorResult(entry.context.operationId, createDomainError('conflict', {
              message: 'An earlier pending write did not settle; dependent work was not dispatched',
            })));
          } else {
            runnable.push(entry);
          }
        }

        if (runnable.length > 0) {
          try {
            for (const entry of runnable) entry.dispatched = true;
            const results = await this.execute(runnable);
            if (results.length !== runnable.length) throw new Error('Invalid buffered writer result count');
            for (const [index, entry] of runnable.entries()) {
              settled.set(entry.sequence, results[index]);
            }
          } catch (cause) {
            for (const entry of runnable) {
              settled.set(entry.sequence, errorResult(entry.context.operationId, createDomainError('partial', {
                message: 'Buffered save outcome requires inspection',
                cause,
              })));
            }
          }
        }
      }

      for (const entry of frozen) {
        const result = settled.get(entry.sequence)!;
        if (result.ok) {
          this.entries.delete(entry.sequence);
          this.retire(entry.payload, 'settled');
        } else {
          entry.phase = 'failed';
          entry.error = result.error;
        }
        entry.resolve(result);
      }
      this.emit();
    });
    this.trackTail(bookId, lane, tail);
    return true;
  }

  barrier<R>(bookId: BookId, run: () => Promise<R>): Promise<R> {
    const frozen = this.freeze(bookId);
    const lane = this.lane(bookId);
    const result = (lane.tail ?? Promise.resolve()).then(run);
    this.trackTail(bookId, lane, result.then(() => undefined, () => undefined));
    if (frozen) this.emit();
    return result;
  }

  async flush(
    context: BufferedWrite<T>['context'],
    bookId?: BookId,
    scope: 'all' | 'reading-state' = 'all',
  ): Promise<Result<ReaderWriteFlushOutcome>> {
    if (scope !== 'all' && scope !== 'reading-state') {
      return errorResult(context.operationId, createDomainError('invalid-input', {
        message: 'Unknown pending-write flush scope',
      }));
    }
    const throughSequence = this.sequence;
    const members = Array.from(this.entries.values()).filter((entry) => (
      entry.sequence <= throughSequence && (bookId === undefined || entry.bookId === bookId)
    ));
    const ids = bookId === undefined ? Array.from(this.lanes.keys()) : [bookId];
    let frozen = false;
    for (const id of ids) {
      if (this.freeze(id)) frozen = true;
    }
    // Capture reservations before a listener can synchronously admit more work.
    const tails = ids.map((id) => this.lane(id).tail ?? Promise.resolve());
    if (frozen) this.emit();
    await Promise.all(tails);

    // A captured barrier may have installed a new settlement. Do not reread membership.
    const attempts = members.map((entry) => ({ settlement: entry.settlement, blockedBy: entry.blockedBy }));
    const results = await Promise.all(attempts.map((attempt) => attempt.settlement));
    const idx = results.findIndex((result, index) => (
      !result.ok && (scope === 'all' || members[index].kind === 'reading-state')
    ));
    const failure = results[idx];
    if (failure && !failure.ok) {
      const capturedFailures = new Map<number, {
        error: typeof failure.error;
        blockedBy: Entry<T>['blockedBy'];
      }>();
      for (const [index, entry] of members.entries()) {
        const result = results[index];
        if (!result.ok && this.entries.get(entry.sequence) === entry
          && (scope === 'all' || this.blocks(entry, 'reading-state'))) {
          capturedFailures.set(entry.sequence, { error: result.error, blockedBy: attempts[index].blockedBy });
        }
      }
      const cause = failureCause(
        { error: failure.error, blockedBy: attempts[idx].blockedBy },
        (sequence) => capturedFailures.get(sequence),
      );
      return errorResult(context.operationId, cause.error);
    }

    if (scope === 'reading-state') {
      const blocker = ids.map((id) => this.blockingFailure(id, 'reading-state', throughSequence + 1)).find(Boolean);
      if (blocker) {
        return errorResult(context.operationId, blocker.error ?? createDomainError('conflict', {
          message: 'Unsettled work still affects reading-state authority',
        }));
      }
      return okResult(context.operationId, {
        kind: 'reader-writes-flushed',
        throughSequence,
        scope,
        remainingWrites: this.pending(bookId).filter((item) => item.sequence <= throughSequence),
      });
    }
    return okResult(context.operationId, { kind: 'reader-writes-flushed', throughSequence });
  }

  retryFailed<R extends BufferedReaderWriteOutcome>(
    bookId: BookId,
    sequence: number,
    context: BufferedWrite<T>['context'],
    run: (item: BufferedWrite<T>) => Promise<Result<R>>,
  ): Promise<Result<R>> {
    const entry = this.entries.get(sequence);
    if (!entry || entry.bookId !== bookId || entry.phase !== 'failed') {
      return Promise.resolve(errorResult(context.operationId, createDomainError('missing')));
    }
    if (this.disposed || context.signal.aborted) {
      return Promise.resolve(errorResult(context.operationId, createDomainError('cancelled')));
    }
    if (this.earlierFailure(entry)) {
      return Promise.resolve(errorResult(context.operationId, createDomainError('conflict', {
        message: 'An earlier failed write blocks retry of this work',
      })));
    }
    for (const item of this.entries.values()) {
      if (item.bookId === bookId && item.phase !== 'failed') {
        return Promise.resolve(errorResult(context.operationId, createDomainError('conflict', {
          message: 'Settle in-flight work before explicitly resuming a failed creation',
        })));
      }
    }
    const settlement = this.barrier<Result<R>>(bookId, () => (
      this.entries.get(sequence) !== entry || entry.phase !== 'failed'
        ? Promise.resolve(errorResult<R>(context.operationId, createDomainError('stale')))
        : this.settleFailed(bookId, sequence, context, run)
    ));
    // Publish this attempt before the reservation callback can start.
    entry.settlement = settlement;
    return settlement;
  }

  // The caller already owns the book barrier; do not reserve a nested barrier.
  async settleFailed<R extends BufferedReaderWriteOutcome>(
    bookId: BookId,
    sequence: number,
    context: BufferedWrite<T>['context'],
    run: (item: BufferedWrite<T>) => Promise<Result<R>>,
  ): Promise<Result<R>> {
    const entry = this.entries.get(sequence);
    if (!entry || entry.bookId !== bookId || entry.phase !== 'failed') {
      return errorResult(context.operationId, createDomainError('missing'));
    }
    if (this.disposed || context.signal.aborted) {
      return errorResult(context.operationId, createDomainError('cancelled'));
    }
    const blocker = this.earlierFailure(entry);
    if (blocker) {
      return errorResult(context.operationId, blocker.error ?? createDomainError('conflict', {
        message: 'An earlier obligation still blocks this retry',
      }));
    }

    let resolve!: (result: Result<R>) => void;
    entry.settlement = new Promise<Result<R>>((settle) => { resolve = settle; });
    entry.phase = 'saving';
    entry.dispatched = true;
    entry.blockedBy = undefined;
    this.emit();

    let result: Result<R>;
    try {
      result = await run(entry);
    } catch (cause) {
      result = errorResult(context.operationId, createDomainError('partial', {
        message: 'Explicit pending write settlement requires inspection',
        cause,
      }));
    }
    if (result.ok) {
      this.entries.delete(sequence);
      this.retire(entry.payload, 'settled');
    } else {
      entry.phase = 'failed';
      entry.error = result.error;
    }
    resolve(result);
    this.emit();
    return result;
  }

  discard(bookId: BookId, sequence: number, context: BufferedWrite<T>['context']): Result<void> {
    const entry = this.entries.get(sequence);
    if (!entry || entry.bookId !== bookId) {
      return errorResult(context.operationId, createDomainError('missing'));
    }
    if (entry.phase === 'saving') {
      return errorResult(context.operationId, createDomainError('conflict', {
        message: 'A dispatched save cannot be discarded',
      }));
    }
    const lane = this.lane(bookId);
    const index = lane.pending.indexOf(entry);
    if (index >= 0) lane.pending.splice(index, 1);
    this.entries.delete(sequence);
    this.retire(entry.payload, 'discarded');
    entry.resolve(errorResult(entry.context.operationId, createDomainError('cancelled')));
    if (entry.kind === 'reading-state' && index >= 0) this.armState(bookId, lane);
    this.emit();
    return okResult(context.operationId, undefined);
  }

  dispose(): void {
    this.disposed = true;
    for (const [bookId, lane] of this.lanes) {
      if (lane.stateTimer !== undefined) {
        stateTimers().clearTimeout(lane.stateTimer);
        lane.stateTimer = undefined;
      }
      for (const entry of [...lane.pending]) {
        this.discard(bookId, entry.sequence, entry.context);
      }
    }
    this.listeners.clear();
  }
}
