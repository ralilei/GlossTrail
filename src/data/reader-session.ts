import { workspacePaths } from "./v3-paths";
import {
  createDomainError,
  errorResult,
  isErrorCode,
  okResult,
  operationContextError,
  isJsonObject,
  isSafeRelativePath,
  isResult,
  type SelectionSnapshot,
  type BookId,
  type DomainError,
  type OperationContext,
  type Result,
  type LocatorResolution,
  type LocatorV3,
  type TypedEpubTextLocator,
  EPUB_QUOTE_CONTEXT_LENGTH,
} from "./contracts";
import type { PublicationCaptureResult, PublicationCaptureSource, PublicationHandle, PublicationOpenOptions, PublicationService } from "./publication-contracts";
import { decodeEpubLocatorV3, validateBookDocumentV3, validateReadingStateV3, type PersistedEpubTextLocatorV3 } from "./v3-models";
import {
  validateG3ReaderIntent, validateReadingStatePatch, validateReaderBookProjection, captureReadingStateCopiesResult,
  readingStateCopyProtectionDetail,
  type ReadingStateCopyProtectionDetail, type ReadingStateCopiesSnapshot, type ReadingStatePatch, type ReadingStateSnapshot, type ReadingStateCommitOutcome,
  type ReadingNavigationReason, type ReaderBookProjection, type DirectNotification, type Unsubscribe,
} from "./reader-data-contracts";
import type {
  BookSnapshot,
  DataOutcome,
  ReaderDataCommand,
  ReaderDataService,
  AddBookmarkIntent, RemoveBookmarkIntent, BookmarkMutationObservation,
  BufferedReaderWriteTicket, BufferedReaderWriteOutcome, PendingReaderWrite, ReaderWriteFlushOutcome,
} from "./reader-data-contracts";

export interface ReadingStateDraft {
  draftId: string;
  bookId: BookId;
  generation: number;
  workspaceId?: string;
  patch: ReadingStatePatch;
}

interface RetainedStateWriteOwnership {
  draft: ReadingStateDraft;
  sequences: readonly number[];
}
// Only a disposed Session can hand off its failed volatile writes. A copied draft alone does not own a ticket.
const retainedStateWrites = new WeakMap<ReaderDataService, Map<string, RetainedStateWriteOwnership>>();

const sameRuntimeJson = (left: unknown, right: unknown): boolean => {
  const serialize = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => {
    if (!isJsonObject(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
  return serialize(left) === serialize(right);
};

const ownErrorField = (value: unknown, key: string): unknown => {
  if (!value || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
};

const canonicalReadingStateReadUnavailable = (error: DomainError, bookId: BookId, workspaceId?: string): boolean => {
  if (!workspaceId) return false;
  const detail = ownErrorField(error, "cause");
  const original = ownErrorField(detail, "originalError");
  const code = ownErrorField(error, "code");
  return ownErrorField(detail, "kind") === "reading-state-read-unavailable"
    && ownErrorField(detail, "workspaceId") === workspaceId && ownErrorField(detail, "bookId") === bookId
    && ownErrorField(detail, "canonicalPath") === `workspace/states/${bookId}.json`
    && isErrorCode(code) && ownErrorField(original, "code") === code;
};

const safeReadingStateCopyProtection = (detail: ReadingStateCopyProtectionDetail): ReadingStateCopyProtectionSummary => {
  const original = detail.originalError;
  return {
    ...detail,
    originalError: { code: original.code, retryable: original.retryable,
      ...(original.userAction === undefined ? {} : { userAction: original.userAction }),
      ...(original.message === undefined ? {} : { message: original.message }) },
  };
};

const readingStateUnavailable = (error: DomainError, bookId: BookId, workspaceId?: string): {
  reason: ReadingStateUnavailableReason; error: Pick<DomainError, "code" | "message">; copyProtection?: ReadingStateCopyProtectionSummary;
} | null => {
  const code = ownErrorField(error, "code"), message = ownErrorField(error, "message");
  const protectedState = readingStateCopyProtectionDetail(error);
  let reason: ReadingStateUnavailableReason | undefined;
  if (protectedState) reason = protectedState.reason === "canonical-invalid" ? "corrupt-state" : "state-copy-protected";
  else if (canonicalReadingStateReadUnavailable(error, bookId, workspaceId)) reason = "canonical-read-unavailable";
  else if (code === "security-rejected" && ["invalid V3 JSON", "invalid V3 ReadingState identity or schema"].includes(message as string)) reason = "corrupt-state";
  else if (code === "failed" && ["state copy inventory unavailable", "state vacancy recheck unavailable"].includes(message as string)) reason = "state-inspection-unavailable";
  if (!reason || !isErrorCode(code)) return null;
  return { reason, error: { code, ...(typeof message === "string" ? { message } : {}) },
    ...(protectedState ? { copyProtection: safeReadingStateCopyProtection(protectedState) } : {}) };
};

export interface ReadingStateResolutionInput {
  draftId: string;
  choice: "discard" | "save-local";
  expectedSnapshot?: ReadingStateSnapshot;
  patch?: ReadingStatePatch;
}

export type ReadingStateResolution =
  | { kind: "discarded"; draftId: string }
  | { kind: "saved"; draftId: string; commit: ReadingStateCommitOutcome };

export type ReaderNavigationOrigin = "explicit" | "highlight-backlink" | "reflow-anchor";

export interface ReaderSessionOptions {
  publicationService: PublicationService;
  readerDataService: ReaderDataService;
}

export interface ReaderSessionSnapshot {
  bookId: BookId;
  generation: number;
  publication: PublicationHandle;
  data: BookSnapshot;
}

export type ReadingStateUnavailableReason = "corrupt-state" | "state-copy-protected" | "state-inspection-unavailable" | "canonical-read-unavailable";
export type ReadingStateCopyProtectionSummary = Omit<ReadingStateCopyProtectionDetail, "originalError"> & {
  originalError: Omit<DomainError, "cause">;
};

export type ReadingStateRestore =
  | { kind: "no-resume"; reason: "missing-state" | "empty-state"; state?: ReadingStateSnapshot; generation: number; navigationToken: number }
  | { kind: "resume-unavailable"; reason: ReadingStateUnavailableReason; error: Pick<DomainError, "code" | "message">;
      copyProtection?: ReadingStateCopyProtectionSummary; generation: number; navigationToken: number }
  | { kind: "resolved-resume"; state: ReadingStateSnapshot; resolution: LocatorResolution; generation: number; navigationToken: number;
      terminalResume?: PersistedEpubTextLocatorV3;
      legacyScrollPoint?: { sectionIndex: number; locator: TypedEpubTextLocator } };

// An older reader can still decode this optional, opaque selector hint.
// Keep it confined to scroll resumes, never use it to authorize annotation lookup.
function scrollFingerprint(source: PublicationCaptureSource): string {
  return `epub-scroll-v1:${source.sha256.toLowerCase()}:${source.byteSize}`;
}

function repeatedScrollPoint(locator: TypedEpubTextLocator, progress?: number): boolean {
  const { range, quote, cfi } = locator.payload;
  if (progress === undefined || !(progress > 0 && progress < 1) || cfi !== undefined
    || range.start !== range.end || quote.exact !== "" || quote.prefix.length !== EPUB_QUOTE_CONTEXT_LENGTH
    || quote.suffix.length !== EPUB_QUOTE_CONTEXT_LENGTH) return false;
  // Overlapping copies of the same context (e.g. a long repeated caption)
  // necessarily repeat the suffix within the two context windows.
  return (quote.prefix + quote.suffix).indexOf(quote.suffix) < quote.prefix.length;
}

export function bindRepeatedScrollPoint(locator: TypedEpubTextLocator, progress: number | undefined,
  captured: PublicationCaptureSource | undefined, expected: PublicationCaptureSource): TypedEpubTextLocator {
  if (!captured || !/^[a-f0-9]{64}$/.test(captured.sha256) || !Number.isSafeInteger(captured.byteSize)
    || captured.byteSize <= 0 || captured.sha256 !== expected.sha256.toLowerCase() || captured.byteSize !== expected.byteSize
    || locator.payload.sectionFingerprint !== undefined || !repeatedScrollPoint(locator, progress)) return locator;
  return { ...locator, payload: { ...locator.payload, sectionFingerprint: scrollFingerprint(captured) } };
}

/**
 * G1 application seam for a V3 reader. The existing legacy ReaderSession is
 * intentionally unchanged; this class only coordinates the two V3 services.
 */
export class V3ReaderSession {
  private generation = 0;
  private navigationToken = 0;
  private disposed = false;
  private activeBookId?: BookId;
  private publication?: PublicationHandle;
  private controller?: AbortController;
  private loadedSource?: { path: string; sha256: string; byteSize: number };
  private navigationPriority = 0;
  private dirtyState?: ReadingStateDraft;
  private activeWorkspaceId?: string;
  private lastStateCommit?: ReadingStateCommitOutcome;
  private lastStateCommitBinding?: { bookId: BookId; generation: number; workspaceId?: string;
    source: { path: string; sha256: string; byteSize: number } };
  private resolvingState = false;
  private flushingState?: Promise<Result<ReadingStateSnapshot | undefined>>;
  private drainingWrites?: Promise<Result<ReadingStateSnapshot | undefined>>;
  private retryingState?: Promise<Result<ReadingStateSnapshot | undefined>>;
  private readonly bufferedStateCompletions = new Set<Promise<Result<BufferedReaderWriteOutcome>>>();
  private readonly bufferedStateTickets = new Map<number, ReadingStateDraft>();
  private closing = false;
  private publicationGeneration = 0;
  private readonly bookSubscriptions = new Set<Unsubscribe>();

  private readonly paths;
  constructor(private readonly options: ReaderSessionOptions) {
    this.paths = workspacePaths(options.readerDataService);
  }

  get currentGeneration(): number { return this.generation; }
  get currentBookId(): BookId | undefined { return this.activeBookId; }

  isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }

  async load(
    bookId: BookId,
    parentContext: OperationContext,
    options: Pick<PublicationOpenOptions, "expectedSha256" | "onLoadingCover"> = {},
  ): Promise<Result<ReaderSessionSnapshot>> {
    if (this.disposed || this.closing) {
      return this.failed(parentContext.operationId, "reader session is disposed or closing");
    }

    const contextError = operationContextError(parentContext);
    if (contextError) {
      return errorResult(parentContext.operationId, contextError);
    }

    const previousBookId = this.activeBookId;
    const responsibilityError = this.unsettledBookResponsibilityError(previousBookId);
    if (responsibilityError) {
      return errorResult(parentContext.operationId, responsibilityError);
    }

    if (this.hasPendingHighlightActions) {
      const flushedHighlights = await this.flushPendingWrites(parentContext);
      if (!flushedHighlights.ok) return flushedHighlights;
    }

    if (
      this.activeBookId &&
      this.supportsBufferedWrites &&
      (this.pendingWrites.length > 0 || this.dirtyState)
    ) {
      const flushedState = await this.flushReadingState(parentContext);
      if (!flushedState.ok) return flushedState;
      const flushedWrites = await this.flushPendingWrites(parentContext);
      if (!flushedWrites.ok) return flushedWrites;
    }

    const responsibilityAfterFlush = this.unsettledBookResponsibilityError(previousBookId);
    if (responsibilityAfterFlush) {
      return errorResult(parentContext.operationId, responsibilityAfterFlush);
    }
    if (this.hasPendingHighlightActions) {
      return errorResult(
        parentContext.operationId,
        createDomainError("conflict", { message: "A later highlight action is still pending" }),
      );
    }

    const subscriptionErrors = this.releaseBookSubscriptions();
    if (subscriptionErrors.length > 0) {
      return this.cleanupFailure(parentContext.operationId, subscriptionErrors);
    }

    const generation = ++this.generation;
    // Later navigation belongs to this generation, even while its book is opening.
    this.navigationPriority = 0;
    this.navigationToken += 1;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;

    const abortFromParent = () => controller.abort();
    parentContext.signal.addEventListener("abort", abortFromParent, { once: true });
    if (parentContext.signal.aborted) controller.abort();

    const ctx: OperationContext = {
      ...parentContext,
      bookId,
      generation,
      signal: controller.signal,
    };

    try {
      if (controller.signal.aborted) return this.cancelled(ctx.operationId);

      const workspace = this.options.readerDataService.validateWorkspace
        ? await this.options.readerDataService.validateWorkspace(ctx) : undefined;
      if (controller.signal.aborted || !this.isCurrent(generation)) return this.stale(ctx.operationId);
      if (workspace && !workspace.ok) return workspace;
      const workspaceId = workspace?.ok && typeof workspace.value.workspaceId === "string" ? workspace.value.workspaceId : undefined;

      const data = await this.options.readerDataService.loadBook(bookId, ctx);
      if (controller.signal.aborted || !this.isCurrent(generation)) {
        return this.stale(ctx.operationId);
      }
      if (!data.ok) return data;

      const checked = validateBookDocumentV3(data.value);
      if (!checked.ok || checked.value.bookId !== bookId) {
        return errorResult(ctx.operationId, createDomainError("security-rejected", {
          message: "invalid V3 BookDocument", cause: checked.ok ? undefined : checked.issues,
        }));
      }
      if (checked.value.metadata.format !== "epub") {
        return errorResult(
          ctx.operationId,
          createDomainError("unsupported", {
            message: "Phase A supports EPUB publications only",
          }),
        );
      }

      const opened = await this.options.publicationService.open(
        {
          sourceId: bookId,
          format: "epub",
          relativePath: checked.value.source.path,
        },
        ctx,
        {
          locatorSourceSha256: checked.value.source.sha256,
          expectedSha256: options.expectedSha256,
          onLoadingCover: options.onLoadingCover,
        },
      );
      if (!opened.ok) return opened;

      if (controller.signal.aborted || !this.isCurrent(generation)) {
        const closed = await this.closeOpened(opened.value, ctx);
        if (!closed.ok) return this.cleanupFailure(ctx.operationId, closed.error);
        return this.stale(ctx.operationId);
      }

      const responsibilityAfterOpen = this.unsettledBookResponsibilityError(previousBookId);
      if (responsibilityAfterOpen) {
        const closed = await this.closeOpened(opened.value, ctx);
        if (!closed.ok) {
          return this.cleanupFailure(ctx.operationId, {
            state: responsibilityAfterOpen,
            close: closed.error,
          });
        }
        return errorResult(ctx.operationId, responsibilityAfterOpen);
      }

      const previousPublication = this.publication;
      if (previousPublication && previousPublication !== opened.value) {
        const closedPrevious = await this.closeOpened(previousPublication, ctx);
        if (!closedPrevious.ok) {
          const closedNext = await this.closeOpened(opened.value, ctx);
          return this.cleanupFailure(ctx.operationId, {
            previous: closedPrevious.error,
            next: closedNext.ok ? undefined : closedNext.error,
          });
        }
      }

      if (controller.signal.aborted || !this.isCurrent(generation)) {
        const closed = await this.closeOpened(opened.value, ctx);
        if (!closed.ok) return this.cleanupFailure(ctx.operationId, closed.error);
        return this.stale(ctx.operationId);
      }

      const responsibilityAfterPreviousClose = this.unsettledBookResponsibilityError(previousBookId);
      if (responsibilityAfterPreviousClose) {
        const closed = await this.closeOpened(opened.value, ctx);
        if (!closed.ok) {
          return this.cleanupFailure(ctx.operationId, {
            state: responsibilityAfterPreviousClose,
            close: closed.error,
          });
        }
        return errorResult(ctx.operationId, responsibilityAfterPreviousClose);
      }

      this.publication = opened.value;
      this.activeBookId = bookId;
      this.activeWorkspaceId = workspaceId;
      this.loadedSource = {
        path: checked.value.source.path,
        sha256: checked.value.source.sha256,
        byteSize: checked.value.source.byteSize,
      };
      this.publicationGeneration = generation;

      return okResult(ctx.operationId, {
        bookId,
        generation,
        publication: opened.value,
        data: data.value,
      });
    } catch (cause) {
      return errorResult(
        ctx.operationId,
        createDomainError("failed", {
          retryable: true,
          message: "reader session load failed",
          cause,
        }),
      );
    } finally {
      parentContext.signal.removeEventListener("abort", abortFromParent);
    }
  }

  async captureLocator(selection: SelectionSnapshot, context: OperationContext): Promise<PublicationCaptureResult> {
    const handle = this.publication;
    const bookId = this.activeBookId;
    if (!handle || !bookId) return errorResult(context.operationId, this.missing("no publication is open"));
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    if (context.bookId !== undefined && context.bookId !== bookId) {
      return errorResult(context.operationId,
        createDomainError("conflict", { message: "selection book scope does not match the active session" }));
    }
    if (context.signal.aborted) return this.cancelled(context.operationId);

    const operationContext = this.sessionContext(context, bookId);
    try {
      if (!isJsonObject(selection) || selection.format !== "epub" || !isJsonObject(selection.payload)
          || Object.keys(selection).some(key => key !== "format" && key !== "payload")) {
        return errorResult(context.operationId, createDomainError("invalid-input", { message: "invalid selection snapshot" }));
      }
      // Copy the original selection, not a replacement with this session's current identity.
      const captured = structuredClone(selection);
      const result = await handle.captureLocator(captured, operationContext);
      if (!this.isCurrent(operationContext.generation)) return this.stale(context.operationId);
      if (context.signal.aborted || operationContext.signal.aborted) return this.cancelled(context.operationId);
      return result;
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { retryable: true, message: "locator capture failed", cause }));
    }
  }

  async resolveLocator(locator: LocatorV3, context: OperationContext,
    options?: { origin?: ReaderNavigationOrigin; captureSource?: PublicationCaptureSource },
  ): Promise<Result<LocatorResolution>> {
    const handle = this.publication;
    const bookId = this.activeBookId;
    if (!handle || !bookId) return errorResult(context.operationId, this.missing("no publication is open"));
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    if (context.bookId !== undefined && context.bookId !== bookId) {
      return errorResult(context.operationId, createDomainError("conflict", { message: "navigation book scope mismatch" }));
    }
    if (options !== undefined && (!isJsonObject(options) || Object.keys(options).some(key => key !== "origin" && key !== "captureSource")
        || (options.origin !== undefined && !["explicit", "highlight-backlink", "reflow-anchor"].includes(options.origin)))) {
      return errorResult(context.operationId, createDomainError("invalid-input", { message: "invalid navigation options" }));
    }
    const originalSource = options?.captureSource;
    if (originalSource !== undefined && (!isJsonObject(originalSource) || Object.keys(originalSource).some(key => key !== "sha256" && key !== "byteSize")
        || typeof originalSource.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(originalSource.sha256)
        || !Number.isSafeInteger(originalSource.byteSize) || originalSource.byteSize <= 0)) {
      return errorResult(context.operationId, createDomainError("invalid-input", { message: "invalid locator capture source" }));
    }
    // This transient capture fact is not the current Book hash, nor a State write capability.
    const captureSource = originalSource === undefined ? undefined
      : Object.freeze({ sha256: originalSource.sha256, byteSize: originalSource.byteSize });
    if (context.signal.aborted || this.controller?.signal.aborted) return this.cancelled(context.operationId);

    const token = this.recordNavigation(options?.origin ?? "explicit");
    const linked = this.linkedStateContext(context, bookId);
    const operationContext = linked.context;
    try {
      const result = await (captureSource === undefined ? handle.resolveLocator(locator, operationContext)
        : handle.resolveLocator(locator, operationContext, { captureSource }));
      if (!this.isCurrent(operationContext.generation) || token !== this.navigationToken) return this.stale(context.operationId);
      if (operationContext.signal.aborted) return this.cancelled(context.operationId);
      return result;
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { retryable: true, message: "locator resolution failed", cause }));
    } finally {
      linked.release();
    }
  }

  async confirmBookmarkMutation(intent: AddBookmarkIntent | RemoveBookmarkIntent, context: OperationContext): Promise<Result<BookmarkMutationObservation>> {
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    const inputError = validateG3ReaderIntent(intent);
    if (inputError || (intent.kind !== "add-bookmark" && intent.kind !== "remove-bookmark")) {
      return errorResult(context.operationId,
        inputError ?? createDomainError("invalid-input", { message: "bookmark observation requires a bookmark intent" }));
    }
    if (intent.bookId !== this.activeBookId || !this.sourceMatches(intent.expectedDocument.source)) {
      return errorResult(context.operationId, createDomainError("conflict", { message: "bookmark observation does not match the open book/source" }));
    }
    if (!this.options.readerDataService.confirmBookmarkMutation) {
      return errorResult(context.operationId, createDomainError("unsupported", { message: "bookmark observation capability is unavailable" }));
    }
    const bookmarkId = intent.kind === "add-bookmark" ? intent.bookmark.bookmarkId : intent.bookmarkId;
    const operation = intent.kind;
    const linked = this.linkedStateContext(context, intent.bookId);
    try {
      const result = await this.options.readerDataService.confirmBookmarkMutation(intent, linked.context);
      if (!this.isCurrent(linked.context.generation)) return this.stale(context.operationId);
      if (linked.context.signal.aborted) return this.cancelled(context.operationId);
      if (!isResult(result)) return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid bookmark observation Result" }));
      if (!result.ok) return result;
      const parsedBook = validateBookDocumentV3(result.value.book);
      if (result.value.kind !== "bookmark-mutation-observed" || result.value.operation !== operation || result.value.bookId !== this.activeBookId
          || result.value.bookmarkId !== bookmarkId || !parsedBook.ok || parsedBook.value.bookId !== this.activeBookId
          || !this.sourceMatches(parsedBook.value.source)) {
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid bookmark observation scope or snapshot" }));
      }
      return okResult(context.operationId, structuredClone(result.value));
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "bookmark observation failed", cause }));
    } finally {
      linked.release();
    }
  }

  async apply(command: ReaderDataCommand, context: OperationContext): Promise<Result<DataOutcome>> {
    const activeBookId = this.activeBookId;
    if (!activeBookId) return errorResult(context.operationId, this.missing("no publication is open"));
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    if (command.bookId !== activeBookId) {
      return errorResult(context.operationId, createDomainError("conflict", {
        retryable: false, userAction: "resolve", message: "reader command bookId does not match the active session",
      }));
    }
    const linked = this.linkedStateContext(context, activeBookId);
    try {
      // The service owns settlement; a retired view cannot invalidate a successful write.
      return await this.options.readerDataService.apply(command, linked.context);
    } finally {
      linked.release();
    }
  }

  get supportsBufferedWrites(): boolean {
    return typeof this.options.readerDataService.bufferMutation === "function"
      && typeof this.options.readerDataService.bufferReadingState === "function"
      && typeof this.options.readerDataService.flushPendingWrites === "function";
  }

  get pendingWrites(): readonly PendingReaderWrite[] {
    if (!this.activeBookId) return [];
    return this.options.readerDataService.pendingWrites?.(this.activeBookId) ?? [];
  }

  get hasPendingHighlightActions(): boolean {
    return this.activeBookId !== undefined && this.options.readerDataService.hasPendingHighlightActions?.(this.activeBookId) === true;
  }

  /** An empty ticket list does not settle a write with an uncertain outcome. */
  hasUnsettledBookResponsibility(bookId = this.activeBookId): boolean {
    return bookId !== undefined && this.options.readerDataService.hasUnsettledBookResponsibility?.(bookId) === true;
  }

  private unsettledBookResponsibilityError(bookId: BookId | undefined): DomainError | null {
    if (bookId === undefined || !this.hasUnsettledBookResponsibility(bookId)) return null;
    return createDomainError("partial", { message: "An original Book activation still needs independent settlement", userAction: "resolve" });
  }

  get hasBufferedReadingState(): boolean {
    return this.pendingWrites.some(write => write.kind === "reading-state" && write.phase !== "failed");
  }

  subscribePendingWrites(listener: (writes: readonly PendingReaderWrite[]) => void): Unsubscribe {
    const bookId = this.activeBookId;
    const svc = this.options.readerDataService;
    return svc.subscribePendingWrites?.(writes => listener(writes.filter(write => write.bookId === bookId))) ?? (() => undefined);
  }

  bufferMutation(command: ReaderDataCommand, context: OperationContext): Result<BufferedReaderWriteTicket> {
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    if (command.bookId !== this.activeBookId) {
      return errorResult(context.operationId, createDomainError("conflict", { message: "buffered command does not match the open book" }));
    }
    const buffer = this.options.readerDataService.bufferMutation?.bind(this.options.readerDataService);
    if (!buffer) return errorResult(context.operationId, createDomainError("unsupported"));
    const linked = this.linkedStateContext(context, this.activeBookId);
    try {
      const accepted = buffer(command, linked.context);
      if (!accepted.ok) {
        linked.release();
        return accepted;
      }
      const { highlightAction, bookId } = accepted.value;
      const generation = this.currentGeneration;
      return okResult(context.operationId, {
        ...accepted.value,
        completion: accepted.value.completion.finally(() => linked.release()),
        ...(highlightAction ? {
          highlightAction: ((action, entryHash, actionContext) => {
            const actionScope = this.stateScopeError(actionContext);
            if (actionScope) return Promise.resolve(actionScope);
            if (this.activeBookId !== bookId || !this.isCurrent(generation)) {
              return Promise.resolve(errorResult(actionContext.operationId, createDomainError("stale")));
            }
            const actionLink = this.linkedStateContext(actionContext, bookId);
            return highlightAction(action, entryHash, actionLink.context).finally(() => actionLink.release());
          }) satisfies NonNullable<BufferedReaderWriteTicket["highlightAction"]>,
        } : {}),
      });
    } catch (cause) {
      linked.release();
      return errorResult(context.operationId, createDomainError("failed", { message: "buffer admission failed", cause }));
    }
  }

  flushPendingWrites(context: OperationContext): Promise<Result<ReaderWriteFlushOutcome>> {
    return this.flushReaderWrites(context, "all");
  }

  private async flushReaderWrites(context: OperationContext, flushScope: "all" | "reading-state"): Promise<Result<ReaderWriteFlushOutcome>> {
    const scope = this.stateScopeError(context, true);
    if (scope) return scope;
    const flush = this.options.readerDataService.flushPendingWrites?.bind(this.options.readerDataService);
    if (!flush) return okResult(context.operationId, { kind: "reader-writes-flushed", throughSequence: 0 });
    const result = await flush({ ...context, bookId: this.activeBookId }, this.activeBookId, flushScope);
    // The service's settlement and the session's draft acknowledgement are distinct.
    await Promise.allSettled([...this.bufferedStateCompletions]);
    return result;
  }

  discardPendingWrite(sequence: number, context: OperationContext): Result<void> {
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    const discard = this.options.readerDataService.discardPendingWrite?.bind(this.options.readerDataService);
    if (!discard) return errorResult(context.operationId, createDomainError("unsupported"));
    return discard(this.activeBookId!, sequence, context);
  }

  async retryPendingHighlight(sequence: number, context: OperationContext): Promise<Result<DataOutcome>> {
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    const retry = this.options.readerDataService.retryPendingHighlight?.bind(this.options.readerDataService);
    if (!retry) return errorResult(context.operationId, createDomainError("unsupported"));
    const linked = this.linkedStateContext(context, this.activeBookId!);
    try {
      return await retry(this.activeBookId!, sequence, linked.context);
    } finally {
      linked.release();
    }
  }

  bufferReadingState(patch: ReadingStatePatch, context: OperationContext): Result<BufferedReaderWriteTicket> {
    const buffer = this.options.readerDataService.bufferReadingState?.bind(this.options.readerDataService);
    if (!buffer) return errorResult(context.operationId, createDomainError("unsupported"));
    const marked = this.markReadingStateDirty(patch, context);
    if (!marked.ok) return marked;
    const draft = this.dirtyState!;
    const linked = this.linkedStateContext(context, draft.bookId);
    let accepted: Result<BufferedReaderWriteTicket>;
    try { accepted = buffer(draft.bookId, structuredClone(draft.patch), linked.context); }
    catch (cause) {
      linked.release();
      return errorResult(context.operationId, createDomainError("failed", { message: "state buffer admission failed", cause }));
    }
    if (!accepted.ok) {
      linked.release();
      return accepted;
    }
    return okResult(context.operationId, this.observeBufferedStateTicket(accepted.value, draft, context, () => linked.release()));
  }

  private observeBufferedStateTicket(ticket: BufferedReaderWriteTicket, draft: ReadingStateDraft,
    context: OperationContext, release: () => void): BufferedReaderWriteTicket {
    const { sequence } = ticket;
    this.bufferedStateTickets.set(sequence, draft);
    const completion: Promise<Result<BufferedReaderWriteOutcome>> = ticket.completion.then((result): Result<BufferedReaderWriteOutcome> => {
      if (result.ok) this.bufferedStateTickets.delete(sequence);
      if (!result.ok || result.value.kind === "superseded") return result;
      if (result.value.kind !== "committed" && result.value.kind !== "committed-cleanup-pending") {
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid buffered state outcome" }));
      }
      const checked = validateReadingStateV3(result.value.state);
      const precondition = draft.patch.payload.existingRevisionPrecondition as { kind: string; expectedRevision?: number } | undefined;
      const expected = draft.patch.payload.expectedRevision ?? precondition?.expectedRevision;
      const firstRevision = precondition?.kind === "create" ? 0 : (expected as number) + 1;
      const binding = this.lastStateCommitBinding;
      const source = draft.patch.payload.expectedSource as { path: string; sha256: string; byteSize: number };
      const prior = binding?.bookId === draft.bookId && binding.generation === draft.generation
        && binding.workspaceId === draft.workspaceId && binding.source.path === source.path
        && binding.source.sha256 === source.sha256 && binding.source.byteSize === source.byteSize ? this.lastStateCommit?.state : undefined;
      if (!checked.ok || checked.value.bookId !== draft.bookId
          || (checked.value.revision !== firstRevision && (!prior || prior.bookId !== draft.bookId
            || prior.revision < firstRevision || checked.value.revision !== prior.revision + 1))) {
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "buffered state revision is not an owned commit chain" }));
      }
      if (result.value.kind === "committed-cleanup-pending" && result.value.cleanupWarning?.code !== "partial") {
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid buffered state cleanup receipt" }));
      }

      this.lastStateCommit = this.copyStateCommit(result.value);
      this.lastStateCommitBinding = { bookId: draft.bookId, generation: draft.generation, workspaceId: draft.workspaceId, source: { ...source } };
      if (this.isCurrent(draft.generation) && this.activeBookId === draft.bookId) {
        const latest = this.dirtyState;
        if (latest?.draftId === draft.draftId) {
          this.dirtyState = undefined;
        } else if (latest && this.sameStateWriteBase(latest, draft)) {
          const { existingRevisionPrecondition: _old, ...payload } = latest.patch.payload;
          this.dirtyState = { ...latest, patch: { payload: { ...payload,
            expectedRevision: checked.value.revision, expectedSnapshot: structuredClone(checked.value) } } };
        }
      }
      return result;
    }).catch(cause => errorResult<BufferedReaderWriteOutcome>(context.operationId,
      createDomainError("partial", { message: "buffered state settlement failed; draft retained", cause })))
      .finally(() => {
        release();
        this.bufferedStateCompletions.delete(completion);
      });
    this.bufferedStateCompletions.add(completion);
    return { ...ticket, completion };
  }

  /** Retry frozen failed writes without authorizing a rebase onto different shared state. */
  retryReadingState(context: OperationContext): Promise<Result<ReadingStateSnapshot | undefined>> {
    const scope = this.stateScopeError(context);
    if (scope) return Promise.resolve(scope);
    if (this.retryingState) return this.retryingState;
    const retry = this.options.readerDataService.retryPendingReadingState?.bind(this.options.readerDataService);
    const captured = [...this.bufferedStateTickets].filter(([sequence, draft]) => draft.bookId === this.activeBookId
      && draft.generation === this.generation && draft.workspaceId === this.activeWorkspaceId
      && this.pendingWrites.some(write => write.sequence === sequence && write.kind === "reading-state" && write.phase === "failed"));
    if (!captured.length) return this.flushReadingState(context);
    if (!retry) return Promise.resolve(errorResult(context.operationId, createDomainError("unsupported")));
    const retryContext = { ...context, bookId: this.activeBookId!, generation: this.generation };
    let committed: ReadingStateSnapshot | undefined;
    const operation = (async (): Promise<Result<ReadingStateSnapshot | undefined>> => {
      for (const [sequence, draft] of captured) {
        const currentScopeError = this.stateScopeError(retryContext);
        if (currentScopeError) return currentScopeError;
        const linked = this.linkedStateContext(retryContext, draft.bookId);
        let completion: Promise<Result<BufferedReaderWriteOutcome>>;
        try { completion = retry(draft.bookId, sequence, linked.context); }
        catch (cause) {
          linked.release();
          return errorResult(context.operationId, createDomainError("failed", { message: "state retry could not start; draft retained", cause }));
        }
        const observed = this.observeBufferedStateTicket({ bookId: draft.bookId, sequence, completion }, draft, retryContext, () => linked.release());
        const settled = await observed.completion;
        if (!settled.ok) return settled;
        if (settled.value.kind === "committed" || settled.value.kind === "committed-cleanup-pending") committed = settled.value.state;
      }
      if (!this.dirtyState || !this.isCurrent(retryContext.generation)) return okResult(context.operationId, committed);
      const flushed = await this.flushReadingState(retryContext);
      return flushed.ok ? okResult(context.operationId, flushed.value ?? committed) : flushed;
    })().finally(() => { if (this.retryingState === operation) this.retryingState = undefined; });
    this.retryingState = operation;
    return operation;
  }

  /** Call when an explicit navigation/reflow starts, before awaiting its locator resolution. */
  recordNavigation(origin: ReaderNavigationOrigin): number {
    const priority = origin === "explicit" ? 4 : origin === "highlight-backlink" ? 3 : 2;
    this.navigationPriority = Math.max(this.navigationPriority, priority);
    return ++this.navigationToken;
  }

  isNavigationCurrent(generation: number, token: number): boolean {
    return this.isCurrent(generation) && token === this.navigationToken;
  }

  async queryReadingStateCopies(context: OperationContext): Promise<Result<ReadingStateCopiesSnapshot>> {
    const scopeError = this.stateScopeError(context);
    if (scopeError) return scopeError;
    const query = this.options.readerDataService.queryReadingStateCopies?.bind(this.options.readerDataService);
    if (!query) return errorResult(context.operationId, createDomainError("unsupported", { message: "state copies query is unavailable" }));
    const bookId = this.activeBookId!;
    const linked = this.linkedStateContext(context, bookId);
    try {
      const captured = captureReadingStateCopiesResult(await query(linked.context), context.operationId);
      // The provider result can execute reflection traps while being captured, so fence only after capture.
      if (!this.isCurrent(linked.context.generation)) return this.stale(context.operationId);
      if (linked.context.signal.aborted) return this.cancelled(context.operationId);
      if (!captured.ok) return captured;
      const snapshot = captured.value;
      if ((this.activeWorkspaceId !== undefined && snapshot.workspaceId !== this.activeWorkspaceId)
          || snapshot.copies.some(group => group.bookId !== bookId)
          || snapshot.total !== snapshot.copies.reduce((sum, group) => sum + group.total, 0)) {
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "state copies query identity mismatch" }));
      }
      return okResult(context.operationId, snapshot);
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "state copies query failed", cause }));
    } finally {
      linked.release();
    }
  }

  async queryBook(context: OperationContext): Promise<Result<ReaderBookProjection>> {
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    if (!this.options.readerDataService.queryBook) {
      return errorResult(context.operationId, createDomainError("unsupported", { message: "book projection query is unavailable" }));
    }
    const bookId = this.activeBookId!;
    const linked = this.linkedStateContext(context, bookId);
    try {
      const result = await this.options.readerDataService.queryBook(bookId, linked.context);
      if (!this.isCurrent(linked.context.generation)) return this.stale(context.operationId);
      if (linked.context.signal.aborted) return this.cancelled(context.operationId);
      if (!isResult(result)) {
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid book projection Result" }));
      }
      if (!result.ok) return result;
      const error = validateReaderBookProjection(result.value);
      if (error) return errorResult(context.operationId, error);
      const checked = validateBookDocumentV3(result.value.book);
      const source = this.loadedSource;
      if (!checked.ok || !source || checked.value.bookId !== bookId || checked.value.source.path !== source.path
          || checked.value.source.sha256 !== source.sha256 || checked.value.source.byteSize !== source.byteSize) {
        return errorResult(context.operationId, createDomainError("conflict", { message: "book projection no longer matches the open source" }));
      }
      return okResult(context.operationId, structuredClone(result.value));
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "book projection query failed", cause }));
    } finally {
      linked.release();
    }
  }

  subscribeBook(listener: (notification: DirectNotification) => void, context: OperationContext): Result<Unsubscribe> {
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    if (typeof listener !== "function") return errorResult(context.operationId, createDomainError("invalid-input", { message: "book listener is required" }));
    if (!this.options.readerDataService.subscribeBook) {
      return errorResult(context.operationId, createDomainError("unsupported", { message: "book notifications are unavailable" }));
    }
    const bookId = this.activeBookId!;
    const generation = this.generation;
    const signal = context.signal;
    let live = true;
    const callback = (notification: DirectNotification): void => {
      if (!live || this.closing || signal.aborted || !this.isCurrent(generation) || this.activeBookId !== bookId) return;
      try {
        if (!isJsonObject(notification) || notification.bookId !== bookId || !isJsonObject(notification.payload)) {
          console.error("V3 reader received an invalid book notification", { bookId });
          return;
        }
        const payload = notification.payload;
        const previous = payload.previousSource;
        const next = payload.source;
        const original = this.loadedSource;
        // Only a committed rename with the exact old pin and unchanged byte identity can move that pin.
        if (payload.kind === "external-source-renamed" && original && isJsonObject(previous) && isJsonObject(next)
            && previous.path === original.path && previous.sha256 === original.sha256 && previous.byteSize === original.byteSize
            && typeof next.path === "string" && isSafeRelativePath(next.path) && /^library\/[^/:]+\.epub$/.test(next.path)
            && next.sha256 === original.sha256 && next.byteSize === original.byteSize
            && payload.previousPath === `${this.paths.V3_ROOT}/${original.path}` && payload.path === `${this.paths.V3_ROOT}/${next.path}`) {
          const renamedSource = { ...original, path: next.path };
          this.loadedSource = renamedSource;
          const draft = this.dirtyState;
          if (draft?.bookId === bookId && draft.generation === generation) {
            const expected = draft.patch.payload.expectedSource;
            if (isJsonObject(expected) && expected.path === original.path && expected.sha256 === original.sha256 && expected.byteSize === original.byteSize) {
              this.dirtyState = { ...draft, patch: { payload: { ...draft.patch.payload, expectedSource: renamedSource } } };
            }
          }
        }
        listener(structuredClone(notification));
      } catch (cause) {
        console.error("V3 reader notification listener failed", { bookId, cause });
      }
    };
    try {
      const result = this.options.readerDataService.subscribeBook(bookId, callback, this.sessionContext(context, bookId));
      if (!isResult(result) || (result.ok && typeof result.value !== "function")) {
        live = false;
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid book subscription Result" }));
      }
      if (!result.ok) {
        live = false;
        return result;
      }
      const unsubscribe: Unsubscribe = () => {
        if (!live) return;
        live = false;
        this.bookSubscriptions.delete(unsubscribe);
        result.value();
      };
      this.bookSubscriptions.add(unsubscribe);
      return okResult(context.operationId, unsubscribe);
    } catch (cause) {
      live = false;
      return errorResult(context.operationId, createDomainError("failed", { message: "book subscription failed", cause }));
    }
  }

  /** Independent query; load() keeps its existing BookDocument-only semantics. */
  async queryReadingState(context: OperationContext): Promise<Result<ReadingStateSnapshot>> {
    const bookId = this.activeBookId;
    const scopeError = this.stateScopeError(context);
    if (scopeError) return scopeError;
    const linked = this.linkedStateContext(context, bookId!);
    try {
      const result = await this.options.readerDataService.loadReadingState(bookId!, linked.context);
      if (!this.isCurrent(linked.context.generation)) return this.stale(context.operationId);
      if (linked.context.signal.aborted) return this.cancelled(context.operationId);
      if (!isResult(result)) return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid reading-state query Result" }));
      if (!result.ok) return result;
      const checked = validateReadingStateV3(result.value);
      if (!checked.ok || checked.value.bookId !== bookId) {
        return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid reading-state schema or identity", cause: checked.issues }));
      }
      return okResult(context.operationId, structuredClone(checked.value));
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "reading-state query failed", cause }));
    } finally {
      linked.release();
    }
  }

  /** The layout owner explicitly opens this read-only resolution path. */
  async restoreReadingState(context: OperationContext, readiness: { layoutReady: true }): Promise<Result<ReadingStateRestore>> {
    const scope = this.stateScopeError(context);
    if (scope) return scope;
    if (!isJsonObject(readiness) || readiness.layoutReady !== true || Object.keys(readiness).some(key => key !== "layoutReady")) {
      return errorResult(context.operationId, createDomainError("invalid-input", { message: "resume resolution requires explicit layout readiness" }));
    }
    if (this.navigationPriority > 1) return this.stale(context.operationId);
    const token = ++this.navigationToken;
    const generation = this.generation;
    const handle = this.publication!;
    const linked = this.linkedStateContext(context, this.activeBookId!);
    try {
      const state = await this.queryReadingState(linked.context);
      if (!this.isNavigationCurrent(generation, token)) return this.stale(context.operationId);
      if (linked.context.signal.aborted) return this.cancelled(context.operationId);
      if (!state.ok) {
        if (ownErrorField(state.error, "code") === "missing") {
          return okResult(context.operationId, { kind: "no-resume", reason: "missing-state", generation, navigationToken: token });
        }
        const unavailable = readingStateUnavailable(state.error, this.activeBookId!, this.activeWorkspaceId);
        return unavailable ? okResult(context.operationId, { kind: "resume-unavailable", ...unavailable, generation, navigationToken: token }) : state;
      }
      if (!state.value.resume) {
        return okResult(context.operationId, { kind: "no-resume", reason: "empty-state", state: state.value, generation, navigationToken: token });
      }
      const decoded = decodeEpubLocatorV3(state.value.resume.locator, true);
      if (!decoded.ok) return errorResult(context.operationId, createDomainError("security-rejected", { message: "invalid stored resume locator", cause: decoded.issues }));
      const source = this.loadedSource;
      const locator = decoded.value.payload;
      const scroll = state.value.portableView?.readingMode === "scroll";
      const middle = scroll && repeatedScrollPoint(decoded.value, state.value.resume.progress);
      const hint = middle && locator.sectionFingerprint?.match(/^epub-scroll-v1:([a-f0-9]{64}):([1-9][0-9]{0,15})$/);
      // Forward only the original capture values. The adapter independently checks
      // the mounted bytes and full context. Never infer evidence for old records.
      const resolved = hint && source && hint[0] === scrollFingerprint(source)
        ? await handle.resolveLocator(decoded.value, linked.context, {
          captureSource: { sha256: hint[1], byteSize: Number(hint[2]) },
        })
        : await handle.resolveLocator(decoded.value, linked.context);
      if (!this.isNavigationCurrent(generation, token)) return this.stale(context.operationId);
      if (linked.context.signal.aborted) return this.cancelled(context.operationId);
      if (!resolved.ok) return resolved;
      let terminalResume: PersistedEpubTextLocatorV3 | undefined;
      let legacyScrollPoint;
      const terminal = state.value.resume.progress === 1;
      if (source && scroll && resolved.value.status === "ambiguous" && resolved.value.reason === "multiple-quote-context-matches"
        && (terminal || (middle && locator.sectionFingerprint === undefined))
        && locator.range.start === locator.range.end && !locator.cfi) {
        // Recheck today's canonical source without promoting it to capture proof.
        // A middle point needs explicit consent, even when its old offset still fits.
        const proof = await this.captureLocator({ format: "epub", payload: {
          ...locator, sourceId: this.activeBookId!, generation, purpose: "resume",
        } }, linked.context);
        if (!this.isNavigationCurrent(generation, token)) return this.stale(context.operationId);
        if (linked.context.signal.aborted) return this.cancelled(context.operationId);
        if (this.loadedSource === source && proof.ok && proof.captureSource?.sha256 === source.sha256.toLowerCase()
          && proof.captureSource.byteSize === source.byteSize) {
          if (terminal) terminalResume = state.value.resume.locator;
          else {
            const match = resolved.value.candidates.find(item => item.href === locator.href
              && item.start === locator.range.start && item.end === locator.range.end);
            if (match && typeof match.sectionIndex === "number" && Number.isSafeInteger(match.sectionIndex)
              && resolved.value.candidates.every(item => item.href === locator.href && item.sectionIndex === match.sectionIndex)) {
              legacyScrollPoint = { sectionIndex: match.sectionIndex, locator: decoded.value };
            }
          }
        }
      }
      return okResult(context.operationId, { kind: "resolved-resume", state: state.value, resolution: resolved.value, generation,
        navigationToken: token, ...(terminalResume ? { terminalResume } : {}), ...(legacyScrollPoint ? { legacyScrollPoint } : {}) });
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "reading-state restore failed", cause }));
    } finally {
      linked.release();
    }
  }

  get readingStateDraft(): ReadingStateDraft | undefined {
    return this.dirtyState && structuredClone(this.dirtyState);
  }

  get readingStateCommitOutcome(): ReadingStateCommitOutcome | undefined {
    return this.lastStateCommit && this.copyStateCommit(this.lastStateCommit);
  }

  /** Adopt only a captured draft with independently matched workspace and source. */
  async adoptReadingStateDraft(draft: ReadingStateDraft, context: OperationContext): Promise<Result<ReadingStateDraft>> {
    const scopeError = this.stateScopeError(context);
    if (scopeError) return scopeError;
    let captured: ReadingStateDraft;
    try { captured = structuredClone(draft); }
    catch (cause) {
      return errorResult(context.operationId, createDomainError("invalid-input", { message: "retained draft could not be captured", cause }));
    }
    const patchError = validateReadingStatePatch(captured?.patch);
    if (patchError) return errorResult(context.operationId, patchError);
    const generation = this.generation, navigationToken = this.navigationToken;
    if (this.dirtyState || !captured.workspaceId || captured.workspaceId !== this.activeWorkspaceId
        || captured.bookId !== this.activeBookId || typeof captured.draftId !== "string") return this.stale(context.operationId);

    const link = this.linkedStateContext(context, this.activeBookId);
    try {
      if (this.flushingState) await this.flushingState;
      const workspace = this.options.readerDataService.validateWorkspace
        ? await this.options.readerDataService.validateWorkspace(link.context, captured.workspaceId) : undefined;
      if (!workspace?.ok) {
        return workspace && !workspace.ok ? workspace : errorResult(context.operationId,
          createDomainError("unsupported", { message: "retained draft requires workspace validation" }));
      }
      const book = await this.options.readerDataService.loadBook(captured.bookId, link.context);
      if (!book.ok) return book;
      const checked = validateBookDocumentV3(book.value);
      const source = captured.patch.payload.expectedSource;
      if (!checked.ok || checked.value.bookId !== captured.bookId || !isJsonObject(source) || !this.sourceMatches(source)
          || checked.value.source.path !== source.path || checked.value.source.sha256 !== source.sha256
          || checked.value.source.byteSize !== source.byteSize) {
        return errorResult(context.operationId, createDomainError("conflict", { message: "retained draft no longer matches the open source" }));
      }
      const scopeAfterLoad = this.stateScopeError(context);
      if (scopeAfterLoad) return scopeAfterLoad;
      if (generation !== this.generation || navigationToken !== this.navigationToken || this.dirtyState) return this.stale(context.operationId);
      const ownership = retainedStateWrites.get(this.options.readerDataService);
      const handoff = ownership?.get(captured.draftId);
      if (handoff && (handoff.draft.bookId !== captured.bookId || handoff.draft.generation !== captured.generation
          || handoff.draft.workspaceId !== captured.workspaceId || !sameRuntimeJson(handoff.draft.patch, captured.patch))) {
        return errorResult(context.operationId, createDomainError("conflict", { message: "Retained write ownership does not match the frozen draft" }));
      }
      const pending = this.pendingWrites;
      if (handoff?.sequences.some(sequence => pending.some(write => write.sequence === sequence
          && (write.kind !== "reading-state" || write.phase !== "failed")))) {
        return errorResult(context.operationId, createDomainError("conflict", { message: "Retained reading-state writes have not settled" }));
      }
      const adopted = this.markReadingStateDirty(captured.patch, context);
      if (adopted.ok && handoff) {
        for (const sequence of handoff.sequences) {
          if (pending.some(write => write.sequence === sequence)) this.bufferedStateTickets.set(sequence, this.dirtyState!);
        }
        ownership!.delete(captured.draftId);
      }
      return adopted.ok ? okResult(context.operationId, this.readingStateDraft!) : adopted;
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { message: "retained draft validation failed", cause }));
    } finally {
      link.release();
    }
  }

  /** Explicit resolution, never an implicit rebase of an ordinary Retry. */
  async resolveReadingStateDraft(input: ReadingStateResolutionInput, context: OperationContext): Promise<Result<ReadingStateResolution>> {
    const scopeError = this.stateScopeError(context);
    if (scopeError) return scopeError;
    if (this.resolvingState) return errorResult(context.operationId, createDomainError("conflict", { message: "another state resolution is pending" }));
    if (!isJsonObject(input) || !["discard", "save-local"].includes(input.choice) || typeof input.draftId !== "string"
        || Object.keys(input).some(key => !["draftId", "choice", "expectedSnapshot", "patch"].includes(key))) {
      return errorResult(context.operationId, createDomainError("invalid-input", { message: "invalid reading-state resolution" }));
    }
    let captured: ReadingStateResolutionInput;
    try { captured = structuredClone(input); }
    catch (cause) {
      return errorResult(context.operationId, createDomainError("invalid-input", { message: "state resolution could not be captured", cause }));
    }
    const draft = this.dirtyState;
    const generation = this.generation, navigationToken = this.navigationToken;
    const valid = (): Result<never> | null => {
      const current = this.stateScopeError(context);
      if (current) return current;
      if (!draft || draft.draftId !== captured.draftId || this.dirtyState?.draftId !== captured.draftId
          || draft.bookId !== this.activeBookId || draft.generation !== this.generation || generation !== this.generation
          || navigationToken !== this.navigationToken || !isJsonObject(draft.patch.payload.expectedSource)
          || !this.sourceMatches(draft.patch.payload.expectedSource)) return this.stale(context.operationId);
      return null;
    };
    const initial = valid();
    if (initial) return initial;
    const stateTickets = [...this.bufferedStateTickets].filter(([, owned]) => owned.bookId === draft!.bookId
      && owned.generation === draft!.generation && owned.workspaceId === draft!.workspaceId
      && this.sourceMatches(owned.patch.payload.expectedSource as { [key: string]: unknown })).map(([sequence]) => sequence);
    this.resolvingState = true;
    try {
      if (this.flushingState) await this.flushingState;
      if (this.pendingWrites.some(write => stateTickets.includes(write.sequence) && write.phase !== "failed")) {
        await this.flushPendingWrites(context);
      }
      if (this.bufferedStateCompletions.size) await Promise.allSettled([...this.bufferedStateCompletions]);
      const stopped = valid();
      if (stopped) return stopped;
      if (captured.choice === "discard") {
        const retired = this.retireResolvedStateTickets(stateTickets, context);
        if (!retired.ok) return retired;
        this.dirtyState = undefined;
        return okResult(context.operationId, { kind: "discarded", draftId: captured.draftId });
      }
      const confirmed = validateReadingStateV3(captured.expectedSnapshot);
      if (!confirmed.ok || confirmed.value.bookId !== draft!.bookId) {
        return errorResult(context.operationId, createDomainError("invalid-input", { message: "save-local requires the complete confirmed shared snapshot" }));
      }
      const selected = captured.patch ?? draft!.patch;
      const error = validateReadingStatePatch(selected);
      if (error) return errorResult(context.operationId, error);
      if (!isJsonObject(selected.payload.expectedSource) || !this.sourceMatches(selected.payload.expectedSource)) {
        return errorResult(context.operationId, createDomainError("conflict", { message: "selected local position source mismatch" }));
      }
      const { existingRevisionPrecondition: _previous, expectedSnapshot: _snapshot, ...payload } = selected.payload;
      // Retire the old ticket only after the replacement was confirmed against a complete snapshot.
      const retired = this.retireResolvedStateTickets(stateTickets, context);
      if (!retired.ok) return retired;
      this.dirtyState = { ...draft!, patch: { payload: { ...payload, expectedRevision: confirmed.value.revision, expectedSnapshot: confirmed.value } } };
      const saved = await this.flushStateDraft(context);
      if (!saved.ok) return saved;
      const scopeAfterSave = this.stateScopeError(context);
      if (scopeAfterSave) return scopeAfterSave;
      if (generation !== this.generation || navigationToken !== this.navigationToken || this.dirtyState) return this.stale(context.operationId);
      if (!saved.value || !this.lastStateCommit) return this.cleanupFailure(context.operationId, "state resolution did not prove a committed snapshot");
      return okResult(context.operationId, { kind: "saved", draftId: captured.draftId, commit: this.copyStateCommit(this.lastStateCommit) });
    } finally {
      this.resolvingState = false;
    }
  }

  private sameStateWriteBase(left: ReadingStateDraft, right: ReadingStateDraft): boolean {
    if (left.bookId !== right.bookId || left.generation !== right.generation || left.workspaceId !== right.workspaceId) return false;
    const base = (draft: ReadingStateDraft) => {
      const payload = draft.patch.payload;
      return { source: payload.expectedSource, snapshot: payload.expectedSnapshot ?? null,
        precondition: payload.expectedRevision === undefined ? payload.existingRevisionPrecondition
          : { kind: "update", expectedRevision: payload.expectedRevision } };
    };
    return sameRuntimeJson(base(left), base(right));
  }

  private retireResolvedStateTickets(sequences: readonly number[], context: OperationContext): Result<void> {
    for (const sequence of sequences) {
      const pending = this.pendingWrites.find(write => write.sequence === sequence);
      if (pending && pending.phase !== "failed") {
        return errorResult(context.operationId, createDomainError("conflict", { message: "Reading-state save is still in flight; local responsibility was retained" }));
      }
    }
    for (const sequence of sequences) {
      if (this.pendingWrites.some(write => write.sequence === sequence)) {
        const discarded = this.discardPendingWrite(sequence, context);
        if (!discarded.ok) return discarded;
      }
      this.bufferedStateTickets.delete(sequence);
    }
    return okResult(context.operationId, undefined);
  }

  private copyStateCommit(commit: ReadingStateCommitOutcome): ReadingStateCommitOutcome {
    // Diagnostic causes can be opaque values; only the authoritative snapshot is deep-copied.
    return { kind: commit.kind, state: structuredClone(commit.state),
      ...(commit.cleanupWarning ? { cleanupWarning: { ...commit.cleanupWarning } } : {}) };
  }

  private sourceMatches(source: { [key: string]: unknown }): boolean {
    return !!this.loadedSource && source.path === this.loadedSource.path && source.sha256 === this.loadedSource.sha256
      && source.byteSize === this.loadedSource.byteSize;
  }

  /** Capture a completed navigation intent; closing never samples a fresh position. */
  markReadingStateDirty(patch: ReadingStatePatch, context: OperationContext): Result<void> {
    const scopeError = this.stateScopeError(context);
    if (scopeError) return scopeError;
    const error = validateReadingStatePatch(patch);
    if (error) return errorResult(context.operationId, error);
    const source = patch.payload.expectedSource as { path: string; sha256: string; byteSize: number };
    if (!this.loadedSource || source.path !== this.loadedSource.path || source.sha256 !== this.loadedSource.sha256
        || source.byteSize !== this.loadedSource.byteSize) {
      return errorResult(context.operationId, createDomainError("conflict", { message: "dirty intent loaded source mismatch" }));
    }
    if (this.dirtyState && (this.dirtyState.bookId !== this.activeBookId || this.dirtyState.generation !== this.generation)) {
      return errorResult(context.operationId, createDomainError("conflict", { message: "prior session draft is retained; resolve it before replacing" }));
    }
    try {
      this.dirtyState = { draftId: crypto.randomUUID(), bookId: this.activeBookId!, generation: this.generation,
        ...(this.activeWorkspaceId ? { workspaceId: this.activeWorkspaceId } : {}), patch: structuredClone(patch) };
      const reason = patch.payload.reason as ReadingNavigationReason;
      this.recordNavigation(reason === "highlight" || reason === "backlink" ? "highlight-backlink" : "explicit");
      return okResult(context.operationId, undefined);
    } catch (cause) {
      return errorResult(context.operationId, createDomainError("invalid-input", { message: "dirty intent could not be captured", cause }));
    }
  }

  flushReadingState(context: OperationContext): Promise<Result<ReadingStateSnapshot | undefined>> {
    const scopeError = this.stateScopeError(context);
    if (scopeError) return Promise.resolve(scopeError);
    if (this.drainingWrites) return this.drainingWrites;
    if (!this.pendingWrites.length && !this.bufferedStateCompletions.size) return this.flushStateDraft(context);
    const operation = this.flushReaderWrites(context, "reading-state").then(result => {
      if (!result.ok) return result;
      if (this.pendingWrites.some(write => write.kind === "reading-state")) {
        return errorResult<ReadingStateSnapshot | undefined>(context.operationId,
          createDomainError("conflict", { message: "new buffered writes arrived during flush; draft retained" }));
      }
      return this.flushStateDraft(context);
    }).finally(() => { if (this.drainingWrites === operation) this.drainingWrites = undefined; });
    this.drainingWrites = operation;
    return operation;
  }

  private flushStateDraft(context: OperationContext): Promise<Result<ReadingStateSnapshot | undefined>> {
    const scopeError = this.stateScopeError(context, true);
    if (scopeError) return Promise.resolve(scopeError);
    if (this.flushingState) return this.flushingState;
    const draft = this.dirtyState;
    if (!draft) return Promise.resolve(okResult(context.operationId, undefined));
    if (draft.bookId !== this.activeBookId || draft.generation !== this.generation) {
      return Promise.resolve(errorResult(context.operationId,
        createDomainError("conflict", { message: "draft belongs to a prior book/source generation; retained without writing" })));
    }
    const linked = this.linkedStateContext(context, draft.bookId);
    const operation = (async (): Promise<Result<ReadingStateSnapshot | undefined>> => {
      try {
        const saveWithOutcome = this.options.readerDataService.saveReadingStateWithOutcome?.bind(this.options.readerDataService);
        const outcome = saveWithOutcome ? await saveWithOutcome(draft.bookId, structuredClone(draft.patch), linked.context) : undefined;
        const result = saveWithOutcome ? (isResult(outcome) && outcome.ok ? okResult(context.operationId, outcome.value.state) : outcome)
          : await this.options.readerDataService.saveReadingState(draft.bookId, structuredClone(draft.patch), linked.context);
        // Once the detailed writer was selected, its invalid or missing receipt cannot authorize a second write.
        if (!isResult(result)) return this.cleanupFailure(context.operationId, "state save returned an invalid Result; draft retained");
        if (!result.ok) return result;
        const checked = validateReadingStateV3(result.value);
        const precondition = draft.patch.payload.existingRevisionPrecondition as { kind: string; expectedRevision?: number } | undefined;
        const expectedRevision = draft.patch.payload.expectedRevision ?? precondition?.expectedRevision;
        const revision = precondition?.kind === "create" ? 0 : (expectedRevision as number) + 1;
        if (!checked.ok || checked.value.bookId !== draft.bookId || checked.value.revision !== revision) {
          return this.cleanupFailure(context.operationId, "state save returned an invalid committed snapshot; draft retained");
        }
        const commit: ReadingStateCommitOutcome = outcome?.ok ? outcome.value : { kind: "committed", state: checked.value };
        if (!["committed", "committed-cleanup-pending"].includes(commit.kind)
            || (commit.kind === "committed-cleanup-pending" && (!commit.cleanupWarning || commit.cleanupWarning.code !== "partial"))) {
          return this.cleanupFailure(context.operationId, "invalid reading-state commit outcome; draft retained");
        }
        this.lastStateCommit = this.copyStateCommit(commit);
        this.lastStateCommitBinding = { bookId: draft.bookId, generation: draft.generation, workspaceId: draft.workspaceId,
          source: { ...(draft.patch.payload.expectedSource as { path: string; sha256: string; byteSize: number }) } };
        const latest = this.dirtyState;
        if (this.isCurrent(draft.generation) && this.activeBookId === draft.bookId) {
          if (latest === draft) {
            this.dirtyState = undefined;
          } else if (latest && this.sameStateWriteBase(latest, draft)) {
            // Only a successor with our exact write base can advance with this confirmed receipt.
            const { existingRevisionPrecondition: _previous, expectedSnapshot: _snapshot, ...payload } = latest.patch.payload;
            this.dirtyState = { ...latest, patch: { payload: { ...payload, expectedRevision: checked.value.revision,
              expectedSnapshot: structuredClone(checked.value) } } };
          }
        }
        return okResult(context.operationId, structuredClone(checked.value));
      } catch (cause) {
        return errorResult(context.operationId, createDomainError("partial", { message: "dirty state save threw; draft retained", cause }));
      } finally {
        linked.release();
      }
    })();
    this.flushingState = operation;
    void operation.then(() => { if (this.flushingState === operation) this.flushingState = undefined; });
    return operation;
  }

  private stateScopeError(context: OperationContext, allowClosing = false): Result<never> | null {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context.operationId, contextError);
    if (this.disposed || (this.closing && !allowClosing)) return this.failed(context.operationId, "reader session is disposed or closing");
    if (!this.publication || !this.activeBookId) return errorResult(context.operationId, this.missing("no publication is open"));
    if (context.bookId !== undefined && context.bookId !== this.activeBookId) {
      return errorResult(context.operationId, createDomainError("conflict", { message: "state session book scope mismatch" }));
    }
    if (this.publicationGeneration !== this.generation || (context.generation !== 0 && context.generation !== this.generation)) {
      return this.stale(context.operationId);
    }
    if (context.signal.aborted || this.controller?.signal.aborted) return this.cancelled(context.operationId);
    return null;
  }

  private linkedStateContext(context: OperationContext, bookId: BookId): { context: OperationContext; release(): void } {
    const linked = new AbortController();
    const signals = [context.signal, ...(this.controller ? [this.controller.signal] : [])];
    const forward = (): void => linked.abort();
    for (const signal of signals) {
      signal.addEventListener("abort", forward, { once: true });
      if (signal.aborted) linked.abort();
    }
    return {
      context: { ...context, bookId, generation: this.generation, signal: linked.signal },
      release: () => {
        for (const signal of signals) signal.removeEventListener("abort", forward);
      },
    };
  }

  private releaseBookSubscriptions(): unknown[] {
    const failures: unknown[] = [];
    for (const unsubscribe of [...this.bookSubscriptions]) {
      try { unsubscribe(); }
      catch (cause) { failures.push(cause); }
    }
    return failures;
  }

  cancel(): void {
    if (this.disposed) return;
    this.generation += 1;
    this.navigationToken += 1;
    this.controller?.abort();
    for (const cause of this.releaseBookSubscriptions()) console.error("V3 reader subscription cleanup failed", cause);
  }

  async dispose(context: OperationContext): Promise<Result<void>> {
    if (this.disposed) return okResult(context.operationId, undefined);
    if (this.closing) return this.failed(context.operationId, "reader session is already closing");
    const oldBookId = this.activeBookId;
    // Close can drain a captured draft, not derive a new position from the retiring viewport.
    const pending = this.dirtyState || this.pendingWrites.length
      ? this.flushReadingState(context) : Promise.resolve(okResult(context.operationId, undefined));
    this.closing = true;
    const released = this.releaseBookSubscriptions();
    let saved = await pending;
    // A synchronous caller may be held in host readback until disposal cancels it.
    // Only drain buffered work here; the ordinary UI close owns the larger barrier.
    if (saved.ok && this.pendingWrites.length) {
      const flushed = await this.flushPendingWrites(context);
      if (!flushed.ok) saved = flushed;
    }
    if (saved.ok && this.dirtyState) saved = await this.flushStateDraft(context);
    const responsibility = this.unsettledBookResponsibilityError(oldBookId);
    if (saved.ok && responsibility) saved = errorResult(context.operationId, responsibility);

    const draft = this.dirtyState;
    if (draft) {
      const writes = this.options.readerDataService.pendingWrites?.() ?? [];
      const sequences: number[] = [];
      for (const [sequence, owned] of this.bufferedStateTickets) {
        if (owned.bookId !== draft.bookId || owned.generation !== draft.generation || owned.workspaceId !== draft.workspaceId) continue;
        if (writes.some(write => write.sequence === sequence && write.bookId === draft.bookId
            && write.kind === "reading-state" && write.phase === "failed")) sequences.push(sequence);
      }
      if (sequences.length) {
        const service = this.options.readerDataService;
        let retained = retainedStateWrites.get(service);
        if (!retained) {
          retained = new Map();
          retainedStateWrites.set(service, retained);
        }
        // Keep only handoffs that still correspond to live failed tickets in the service.
        for (const [draftId, record] of retained) {
          if (!record.sequences.some(sequence => writes.some(write => write.sequence === sequence))) retained.delete(draftId);
        }
        retained.set(draft.draftId, { draft: structuredClone(draft), sequences });
      }
    }

    this.disposed = true;
    this.generation += 1;
    this.navigationToken += 1;
    this.controller?.abort();
    const handle = this.publication;
    this.publication = undefined;
    this.activeBookId = undefined;
    if (!handle) {
      if (released.length) return this.cleanupFailure(context.operationId, { subscriptions: released, state: saved.ok ? undefined : saved.error });
      return saved.ok ? okResult(context.operationId, undefined) : saved;
    }
    const closed = await this.closeOpened(handle, { ...context, generation: this.generation, signal: new AbortController().signal });
    const closeResponsibility = this.unsettledBookResponsibilityError(oldBookId);
    if (saved.ok && closeResponsibility) saved = errorResult(context.operationId, closeResponsibility);
    if (released.length) {
      return this.cleanupFailure(context.operationId, { subscriptions: released, state: saved.ok ? undefined : saved.error,
        close: closed.ok ? undefined : closed.error });
    }
    if (!saved.ok && !closed.ok) return this.cleanupFailure(context.operationId, { state: saved.error, close: closed.error });
    return saved.ok ? closed : saved;
  }

  private sessionContext(context: OperationContext, bookId: BookId): OperationContext {
    return { ...context, bookId, generation: this.generation, signal: this.controller?.signal ?? context.signal };
  }

  private async closeOpened(handle: PublicationHandle, context: OperationContext): Promise<Result<void>> {
    try { return await handle.close(context); }
    catch (cause) {
      return errorResult(context.operationId, createDomainError("failed", { retryable: true, message: "publication handle cleanup failed", cause }));
    }
  }

  private cleanupFailure(operationId: string, cause: unknown): Result<never> {
    return errorResult(operationId, createDomainError("partial", { retryable: true, message: "reader session cleanup was incomplete", cause }));
  }

  private failed(operationId: string, message: string): Result<never> {
    return errorResult(operationId, createDomainError("failed", { message }));
  }

  private missing(message: string) {
    return createDomainError("missing", { retryable: false, userAction: "open", message });
  }

  private stale(operationId: string): Result<never> {
    return errorResult(operationId, createDomainError("stale", { retryable: true, userAction: "retry", message: "reader session result is stale" }));
  }

  private cancelled(operationId: string): Result<never> {
    return errorResult(operationId, createDomainError("cancelled", { retryable: true, userAction: "retry", message: "reader session operation was cancelled" }));
  }
}
