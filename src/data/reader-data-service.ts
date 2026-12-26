import { workspacePaths } from "./v3-paths";
import {
  createDomainError, errorResult, invalidInput, isJsonObject, isResult, isStableId, okResult,
  operationContextError, securityRejected, type BookId, type DomainError, type OperationContext,
  type PublicationMetadata, type Result,
} from "./contracts";
import type { PublicationService } from "./publication-contracts";
import type {
  AssetImportRequest, AssetImportCommitRequest, AssetImportContinuationRequest, AssetImportContinuationPreview, AssetImportContinuationCommitRequest, AssetImportOriginalOperationsRequest, AssetImportOutcome, BackupInventoryRequest, BookSnapshot, BookSummary, DataOutcome, EpubImportInput, EpubImportOutcome,
  ReaderDataService, ReadingStateSnapshot, ReconcileReport, WorkspaceSnapshot, WorkspaceStore,
} from "./reader-data-contracts";
import { captureReadingStateCopiesResult } from "./reader-data-contracts";
import { captureBackupInventoryRequest } from "./backup-inventory";
import { captureAssetImportRequest, captureAssetImportCommitRequest, captureAssetImportContinuationRequest, captureAssetImportContinuationCommitRequest, captureAssetImportOriginalOperationsRequest } from "./asset-import";
import { isUtcTimestamp, validateBookDocumentV3, validateReadingStateV3 } from "./v3-models";


export interface ReaderDataDependencies {
  workspaceStore: WorkspaceStore;
  publicationService: PublicationService;
  newBookId?: () => string;
  now?: () => string;
}

/** Copy the accepted bytes and selection before either service can yield to maintenance. */
export function captureEpubImportInput(input: EpubImportInput, context: OperationContext): Result<EpubImportInput> {
  const error = operationContextError(context);
  if (error) return errorResult(context?.operationId, error);
  try {
    const inputError = validateImport(input);
    if (inputError) return errorResult(context.operationId, inputError);
    return okResult(context.operationId, {
      ...input,
      bytes: Uint8Array.from(input.bytes),
      ...(input.resumeImport ? { resumeImport: { ...input.resumeImport } } : {}),
    });
  } catch (cause) {
    return errorResult(context.operationId, invalidInput("EPUB import input could not be captured", cause));
  }
}

/** Shared EPUB/data service. A BookDocument is the final discoverability boundary. */
export function createReaderDataService(dependencies: ReaderDataDependencies): Omit<ReaderDataService, "importBookAssets"> & Pick<WorkspaceStore, "importBookAssets"> {
  const locationPaths = workspacePaths(dependencies.workspaceStore);
  const { workspaceStore, publicationService } = dependencies;
  const newBookId = dependencies.newBookId ?? (() => crypto.randomUUID());
  const now = dependencies.now ?? (() => new Date().toISOString());
  let importTail: Promise<void> = Promise.resolve();
  // Preview authority is per service, even when two services share a Store.
  const originalPreviews = new Map<BookId, { operationRoot: string; previewId: string }>();
  const originalPreviewRequests = new Map<BookId, number>();
  let originalPreviewSequence = 0;
  let originalPreviewsDisposed = false;

  function serializeImport<T>(ctx: OperationContext, run: () => Promise<Result<T>>): Promise<Result<T>> {
    const queued = importTail.then(() => {
      if (ctx.signal.aborted) return errorResult<T>(ctx.operationId, createDomainError("cancelled"));
      return guarded(ctx, run);
    });
    importTail = queued.then(() => undefined, () => undefined);
    return queued;
  }

  function admitImport(input: EpubImportInput, ctx: OperationContext,
    run: (input: EpubImportInput, context: OperationContext) => Promise<Result<EpubImportOutcome>>): Promise<Result<EpubImportOutcome>> {
    const invalid = operationContextError(ctx);
    if (invalid) return Promise.resolve(errorResult(ctx?.operationId, invalid));
    const captured = { ...ctx };
    const prepared = captureEpubImportInput(input, captured);
    if (!prepared.ok) return Promise.resolve(prepared);
    const request = prepared.value;
    return serializeImport(captured, () => run(request, captured));
  }

  async function guarded<T>(ctx: OperationContext, run: () => Promise<Result<T>>): Promise<Result<T>> {
    const error = operationContextError(ctx);
    if (error) return errorResult(ctx?.operationId, error);
    try { return await run(); }
    catch (cause) {
      return errorResult(ctx.operationId, createDomainError("failed", { message: "G2 data operation failed", cause }));
    }
  }

  const cancelled = (ctx: OperationContext): DomainError | null => ctx.signal.aborted
    ? createDomainError("cancelled", { message: "G2 operation was cancelled" }) : null;
  const unavailable = <T>(ctx: OperationContext): Promise<Result<T>> => Promise.resolve(errorResult(
    ctx.operationId, createDomainError("unsupported", { message: "operation is not available in G2" }),
  ));

  function commitOriginalAssets(method: "continueBookAssetImport" | "settleBookAssetImport", input: AssetImportContinuationCommitRequest,
    ctx: OperationContext): Promise<Result<AssetImportOutcome>> {
    const error = operationContextError(ctx);
    if (error) return Promise.resolve(errorResult(ctx?.operationId, error));
    const request = captureAssetImportContinuationCommitRequest(input);
    if (!request || (ctx.bookId !== undefined && ctx.bookId !== request.bookId)) {
      return Promise.resolve(errorResult(ctx.operationId, securityRejected("invalid original import commit scope")));
    }
    const captured = { ...ctx, bookId: request.bookId };
    if (originalPreviewsDisposed) return Promise.resolve(errorResult(captured.operationId, createDomainError("cancelled")));
    const issued = originalPreviews.get(request.bookId);
    if (!issued || issued.operationRoot !== request.operationRoot || issued.previewId !== request.previewId) {
      return Promise.resolve(errorResult(captured.operationId, createDomainError("stale", { message: "Obtain an original import preview from this service again" })));
    }
    originalPreviews.delete(request.bookId);
    return serializeImport(captured, () => originalPreviewsDisposed ? Promise.resolve(errorResult(captured.operationId, createDomainError("cancelled")))
      : workspaceStore[method]!(request, captured));
  }

  return {
    workspaceRoot: locationPaths.V3_ROOT,
    dispose() {
      originalPreviewsDisposed = true;
      originalPreviews.clear();
      originalPreviewRequests.clear();
    },
    initialize: (ctx): Promise<Result<WorkspaceSnapshot>> => guarded(ctx, () => workspaceStore.validateOrInitialize(ctx)),
    initializeEmptyWorkspace: (ctx): Promise<Result<WorkspaceSnapshot>> => guarded(ctx, () => workspaceStore.validateOrInitialize(ctx, true)),
    ...(workspaceStore.validateWorkspace ? { validateWorkspace: (ctx: OperationContext, expectedWorkspaceId?: string) =>
      guarded(ctx, () => workspaceStore.validateWorkspace!(ctx, expectedWorkspaceId)) } : {}),
    ...(workspaceStore.validateExistingWorkspace ? { validateExistingWorkspace: (ctx: OperationContext, expectedWorkspaceId?: string) =>
      guarded(ctx, () => workspaceStore.validateExistingWorkspace!(ctx, expectedWorkspaceId, "read-only")) } : {}),
    ...(workspaceStore.queryReadingStateCopies ? { queryReadingStateCopies: (ctx: OperationContext) => guarded(ctx, async () => {
      const captured = { ...ctx };
      const stopped = cancelled(captured);
      if (stopped) return errorResult(captured.operationId, stopped);
      const result = captureReadingStateCopiesResult(await workspaceStore.queryReadingStateCopies!(captured), captured.operationId);
      const stoppedAfterRead = cancelled(captured);
      if (stoppedAfterRead) return errorResult(captured.operationId, stoppedAfterRead);
      if (!result.ok) return result;
      const snapshot = result.value;
      if (captured.bookId !== undefined && (snapshot.copies.some(group => group.bookId !== captured.bookId)
        || snapshot.total !== snapshot.copies.reduce((sum, group) => sum + group.total, 0))) {
        return errorResult(captured.operationId, securityRejected("state copies query scope mismatch"));
      }
      return okResult(captured.operationId, snapshot);
    }) } : {}),
    ...(workspaceStore.queryJsonReplacements ? { queryJsonReplacements: (ctx: OperationContext) => {
      const captured = { ...ctx };
      return guarded(captured, () => workspaceStore.queryJsonReplacements!(captured));
    } } : {}),
    ...(workspaceStore.inspectBackup ? { inspectBackup: (input: BackupInventoryRequest, ctx: OperationContext) => {
      const error = operationContextError(ctx);
      if (error) return Promise.resolve(errorResult(ctx?.operationId, error));
      const request = captureBackupInventoryRequest(input);
      if (!request || (ctx.bookId !== undefined && ctx.bookId !== request.bookId)) {
        return Promise.resolve(errorResult(ctx.operationId, securityRejected("invalid backup inspection scope")));
      }
      const operation = { ...ctx };
      const pending = importTail;
      return guarded(operation, async () => {
        await pending;
        if (operation.signal.aborted) return errorResult(operation.operationId, createDomainError("cancelled"));
        if (pending !== importTail) {
          return errorResult(operation.operationId, createDomainError("conflict", { message: "Import activity changed during backup inspection admission" }));
        }
        const result = await workspaceStore.inspectBackup!(request, operation);
        if (pending !== importTail) {
          return errorResult(operation.operationId, createDomainError("conflict", { message: "Import activity changed during backup inspection" }));
        }
        return result;
      });
    } } : {}),
    ...(workspaceStore.queryImports ? { queryImports: (ctx: OperationContext) => {
      const captured = { ...ctx };
      return guarded(captured, () => workspaceStore.queryImports!(captured));
    } } : {}),
    ...(workspaceStore.resolveBookIdBySourcePath ? { resolveBookIdBySourcePath: (sourcePath: string, ctx: OperationContext) => {
      const captured = { ...ctx };
      return guarded(captured, async () => {
        const resolved = await workspaceStore.resolveBookIdBySourcePath!(sourcePath, captured);
        if (!resolved.ok) return resolved;
        if (resolved.value === null || isStableId(resolved.value)) return okResult(captured.operationId, resolved.value);
        return errorResult(captured.operationId, securityRejected("invalid source ownership identity"));
      });
    } } : {}),
    listBooks: (ctx): Promise<Result<ReadonlyArray<BookSummary>>> => guarded(ctx, async () => {
      const scan = await workspaceStore.scanBookDocuments(ctx);
      if (!scan.ok) return scan;
      const seen = new Set<string>();
      const summaries: BookSummary[] = [];
      for (const book of scan.value) {
        if (!isJsonObject(book) || !isStableId(book.bookId) || seen.has(book.bookId) || !validMetadata(book.metadata)
          || (book.removedFromLibraryAt !== undefined && !isUtcTimestamp(book.removedFromLibraryAt))) {
          return errorResult(ctx.operationId, securityRejected("invalid G2 book summary"));
        }
        seen.add(book.bookId);
        summaries.push({ bookId: book.bookId, metadata: book.metadata,
          ...(book.removedFromLibraryAt === undefined ? {} : { removedFromLibraryAt: book.removedFromLibraryAt }) });
      }
      return okResult(ctx.operationId, summaries);
    }),
    ...(workspaceStore.listCompletedAssetImportCleanup ? { listCompletedAssetImportCleanup: (ctx: OperationContext) => {
      const captured = { ...ctx };
      return guarded(captured, () => workspaceStore.listCompletedAssetImportCleanup!(captured));
    } } : {}),
    ...(workspaceStore.previewCompletedAssetImportCleanup ? { previewCompletedAssetImportCleanup: (root: string, ctx: OperationContext) => {
      const captured = { ...ctx };
      return guarded(captured, () => workspaceStore.previewCompletedAssetImportCleanup!(root, captured));
    } } : {}),
    ...(workspaceStore.cleanupCompletedAssetImport ? { cleanupCompletedAssetImport: (previewId: string, ctx: OperationContext) => {
      const captured = { ...ctx };
      return serializeImport(captured, () => workspaceStore.cleanupCompletedAssetImport!(previewId, captured));
    } } : {}),
    ...(workspaceStore.listOriginalBookAssetImports ? { listOriginalBookAssetImports: (input: AssetImportOriginalOperationsRequest, ctx: OperationContext) => {
      const error = operationContextError(ctx);
      if (error) return Promise.resolve(errorResult(ctx?.operationId, error));
      const request = captureAssetImportOriginalOperationsRequest(input);
      if (!request || (request.bookId !== undefined && ctx.bookId !== undefined && request.bookId !== ctx.bookId)) {
        return Promise.resolve(errorResult(ctx.operationId, securityRejected("invalid original import discovery scope")));
      }
      const bookId = request.bookId ?? ctx.bookId;
      const captured = { ...ctx, ...(bookId ? { bookId } : {}) };
      return guarded(captured, () => workspaceStore.listOriginalBookAssetImports!(request, captured));
    } } : {}),
    ...(workspaceStore.previewBookAssetImport ? { previewBookAssetImport: (input: AssetImportContinuationRequest, ctx: OperationContext) => {
      const error = operationContextError(ctx);
      if (error) return Promise.resolve(errorResult(ctx?.operationId, error));
      const request = captureAssetImportContinuationRequest(input);
      if (!request || (ctx.bookId !== undefined && ctx.bookId !== request.bookId)) {
        return Promise.resolve(errorResult(ctx.operationId, securityRejected("invalid original import preview scope")));
      }
      const captured = { ...ctx, bookId: request.bookId };
      if (originalPreviewsDisposed) return Promise.resolve(errorResult(captured.operationId, createDomainError("cancelled")));
      const generation = ++originalPreviewSequence;
      originalPreviews.delete(request.bookId);
      originalPreviewRequests.set(request.bookId, generation);
      return guarded(captured, () => workspaceStore.previewBookAssetImport!(request, captured)).then<Result<AssetImportContinuationPreview>>(result => {
        if (originalPreviewsDisposed) return errorResult(captured.operationId, createDomainError("cancelled"));
        if (originalPreviewRequests.get(request.bookId) !== generation) return errorResult(captured.operationId, createDomainError("stale"));
        if (result.ok && result.value.status !== "source-required") {
          originalPreviews.set(request.bookId, { operationRoot: request.operationRoot, previewId: result.value.previewId });
        }
        return result;
      }).finally(() => {
        if (originalPreviewRequests.get(request.bookId) === generation) originalPreviewRequests.delete(request.bookId);
      });
    } } : {}),
    ...(workspaceStore.continueBookAssetImport ? { continueBookAssetImport: (input: AssetImportContinuationCommitRequest, ctx: OperationContext) =>
      commitOriginalAssets("continueBookAssetImport", input, ctx) } : {}),
    ...(workspaceStore.settleBookAssetImport ? { settleBookAssetImport: (input: AssetImportContinuationCommitRequest, ctx: OperationContext) =>
      commitOriginalAssets("settleBookAssetImport", input, ctx) } : {}),
    ...(workspaceStore.inspectBookAssets ? { inspectBookAssets: (input: AssetImportRequest, ctx: OperationContext) => {
      const error = operationContextError(ctx);
      if (error) return Promise.resolve(errorResult(ctx?.operationId, error));
      const request = captureAssetImportRequest(input);
      if (!request || (ctx.bookId !== undefined && ctx.bookId !== request.bookId)) {
        return Promise.resolve(errorResult(ctx.operationId, securityRejected("invalid asset import inspection scope")));
      }
      const captured = { ...ctx, bookId: request.bookId };
      return guarded(captured, () => workspaceStore.inspectBookAssets!(request, captured));
    } } : {}),
    ...(workspaceStore.importBookAssets ? { importBookAssets: (input: AssetImportCommitRequest, ctx: OperationContext, reuse?: import("./asset-import").AssetImportReuse) => {
      const error = operationContextError(ctx);
      if (error) return Promise.resolve(errorResult(ctx?.operationId, error));
      const request = captureAssetImportCommitRequest(input);
      if (!request || (ctx.bookId !== undefined && ctx.bookId !== request.bookId)) {
        return Promise.resolve(errorResult(ctx.operationId, securityRejected("invalid asset import scope")));
      }
      const captured = { ...ctx, bookId: request.bookId };
      return serializeImport(captured, () => reuse ? workspaceStore.importBookAssets!(request, captured, reuse)
        : workspaceStore.importBookAssets!(request, captured));
    } } : {}),
    importBook: (input: EpubImportInput, context: OperationContext): Promise<Result<EpubImportOutcome>> => admitImport(input, context, async (input, context) => {
      const inputError = validateImport(input);
      if (inputError) return errorResult(context.operationId, inputError);
      const stopped = cancelled(context);
      if (stopped) return errorResult(context.operationId, stopped);
      const bytes = input.bytes.slice();
      if (!publicationService.inspectBytes) {
        return errorResult(context.operationId, createDomainError("unsupported", { message: "EPUB byte inspection is not available" }));
      }
      // Inspection may mutate its input; the saved bytes are a different copy.
      const inspected = await publicationService.inspectBytes(bytes.slice(), "epub", context);
      if (!inspected.ok) return inspected;
      if (!validMetadata(inspected.value)) return errorResult(context.operationId, securityRejected("EPUB inspector returned invalid metadata"));
      const metadata: PublicationMetadata = { title: inspected.value.title, authors: [...inspected.value.authors], format: "epub" };
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const sha = Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, "0")).join("");
      const durable = !!workspaceStore.prepareImport && !!workspaceStore.queryImports && !!workspaceStore.resumeImport;
      if (!durable && (workspaceStore.prepareImport || workspaceStore.queryImports || workspaceStore.resumeImport)) {
        return errorResult(context.operationId, createDomainError("unsupported", { message: "incomplete import settlement capability" }));
      }

      if (durable) {
        const queried = await workspaceStore.queryImports!(context);
        if (!queried.ok) return queried;
        const matching = queried.value.imports.filter(attempt => attempt.sha256 === sha && attempt.byteSize === bytes.length);
        if (input.resumeImport) {
          const selected = matching.find(attempt => attempt.attemptId === input.resumeImport!.attemptId);
          if (!selected || selected.status === "blocked" || selected.token !== input.resumeImport.token) {
            return errorResult(context.operationId, createDomainError("conflict", { message: "The interrupted import changed; inspect it again before continuing" }));
          }
          return workspaceStore.resumeImport!({ ...input.resumeImport, bytes,
            ...(input.allowLooseSourceMatch ? { allowLooseSourceMatch: true } : {}) }, context);
        }
        if (matching.length && input.duplicateDecision !== "separate-copy") {
          return okResult(context.operationId, { kind: "interrupted-import", imports: matching });
        }
      } else if (input.resumeImport) {
        return errorResult(context.operationId, createDomainError("unsupported", { message: "import settlement is unavailable" }));
      }

      const summaries = await workspaceStore.scanBookDocuments(context);
      if (!summaries.ok) return summaries;
      const existingBookIds: BookId[] = [];
      const seen = new Set<BookId>();
      for (const summary of summaries.value) {
        if (!isJsonObject(summary) || !isStableId(summary.bookId) || seen.has(summary.bookId) || !validMetadata(summary.metadata)) {
          return errorResult(context.operationId, securityRejected("invalid G2 book summary"));
        }
        seen.add(summary.bookId);
        const read = await workspaceStore.readBook(summary.bookId, context);
        if (!read.ok) return read;
        const checked = validateBookDocumentV3(read.value);
        if (!checked.ok || checked.value.bookId !== summary.bookId) return errorResult(context.operationId, securityRejected("invalid G2 book document"));
        if (checked.value.source.sha256.toLowerCase() === sha) existingBookIds.push(summary.bookId);
      }
      if (existingBookIds.length && input.duplicateDecision !== "separate-copy") {
        return okResult(context.operationId, { kind: "duplicate-source", existingBookIds });
      }

      const bookId = newBookId();
      if (!isStableId(bookId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bookId)) {
        return errorResult(context.operationId, invalidInput("generated bookId must be an opaque UUID"));
      }
      if (summaries.value.some(entry => entry.bookId === bookId)) {
        return errorResult(context.operationId, createDomainError("conflict", { message: "bookId already exists" }));
      }
      const timestamp = now();
      const base = `${sourceSlug(metadata.title)}--${bookId.slice(0, 8)}`;
      const sourcePath = `library/${base}.epub`;
      const notePath = `notes/${base}.md`;
      const checkedSource = locationPaths.v3VaultPath(sourcePath);
      const checkedNote = locationPaths.v3VaultPath(notePath);
      if (typeof checkedSource !== "string") return errorResult(context.operationId, checkedSource);
      if (typeof checkedNote !== "string") return errorResult(context.operationId, checkedNote);
      const state = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 } as const;
      const stateValidation = validateReadingStateV3(state);
      if (!stateValidation.ok) return errorResult(context.operationId, securityRejected("invalid initial reading state", stateValidation.issues));
      const stopBeforeWrite = cancelled(context);
      if (stopBeforeWrite) return errorResult(context.operationId, stopBeforeWrite);
      const document = {
        kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
        metadata: { title: metadata.title, authors: [...metadata.authors], format: "epub" },
        source: { path: sourcePath, sha256: sha, byteSize: bytes.byteLength },
        note: { path: notePath, format: "reading-notes-v3" },
        annotations: [], createdAt: timestamp, updatedAt: timestamp,
      };
      const bookValidation = validateBookDocumentV3(document);
      if (!bookValidation.ok) return errorResult(context.operationId, securityRejected("invalid initial book document", bookValidation.issues));
      if (durable) {
        const prepared = await workspaceStore.prepareImport!({ book: document, allocateReadablePaths: true,
          ...(input.duplicateDecision ? { duplicateDecision: input.duplicateDecision } : {}) }, context);
        if (!prepared.ok) return prepared;
        return workspaceStore.resumeImport!({ attemptId: prepared.value.attemptId, token: prepared.value.token, bytes,
          ...(input.allowLooseSourceMatch ? { allowLooseSourceMatch: true } : {}) }, context);
      }

      // Older Store ports can still create in order, but cannot offer a durable resume.
      const incomplete = (cause: unknown): Result<never> => errorResult(context.operationId, createDomainError("partial", {
        message: "Import interrupted; retained source/state require inspection before retry",
        userAction: "resolve",
        cause: { kind: "incomplete-import", bookId, sourcePath, statePath: locationPaths.v3BookPath(bookId, "states"),
          bookPath: locationPaths.v3BookPath(bookId, "books"), cause },
      }));
      try {
        const staged = await workspaceStore.stageSource({ source: { sourceId: bookId, format: "epub", relativePath: sourcePath },
          metadata, bytes, ...(input.duplicateDecision ? { duplicateDecision: input.duplicateDecision } : {}) }, context);
        if (!staged.ok) return staged.error.code === "partial" ? incomplete(staged.error) : staged;
        if (!isJsonObject(staged.value) || staged.value.path !== sourcePath || staged.value.sha256 !== sha || staged.value.byteSize !== bytes.byteLength) {
          return incomplete(securityRejected("invalid source staging readback receipt"));
        }
        const stateWrite = await workspaceStore.writeState({ bookId, precondition: { kind: "create" }, payload: state }, context);
        if (!stateWrite.ok) return incomplete(stateWrite.error);
        const stopBeforePublish = cancelled(context);
        if (stopBeforePublish) return incomplete(stopBeforePublish);
        const bookWrite = await workspaceStore.writeBook({ bookId, precondition: { kind: "create" }, payload: document }, context);
        if (!bookWrite.ok) return incomplete(bookWrite.error);
        return okResult(context.operationId, { kind: "imported", bookId, book: document });
      } catch (cause) {
        return incomplete(cause);
      }
    }),
    loadBook: (bookId, ctx): Promise<Result<BookSnapshot>> => guarded(ctx, async () => {
      if (!isStableId(bookId) || typeof locationPaths.v3BookPath(bookId, "books") !== "string") {
        return errorResult(ctx.operationId, invalidInput("invalid bookId"));
      }
      return workspaceStore.readBook(bookId, ctx);
    }),
    loadReadingState: (bookId, ctx): Promise<Result<ReadingStateSnapshot>> => guarded(ctx, async () => {
      if (!isStableId(bookId) || typeof locationPaths.v3BookPath(bookId, "states") !== "string") {
        return errorResult(ctx.operationId, invalidInput("invalid bookId"));
      }
      if (ctx.bookId !== undefined && ctx.bookId !== bookId) {
        return errorResult(ctx.operationId, createDomainError("conflict", { message: "state query bookId does not match operation context" }));
      }
      const stopped = cancelled(ctx);
      if (stopped) return errorResult(ctx.operationId, stopped);
      const result = await workspaceStore.readState(bookId, ctx);
      if (!isResult(result)) return errorResult(ctx.operationId, securityRejected("invalid ReadingState query Result"));
      if (!result.ok) return result;
      const state = validateReadingStateV3(result.value);
      if (!state.ok || state.value.bookId !== bookId) {
        return errorResult(ctx.operationId, securityRejected("invalid G2 ReadingState identity or schema", state.ok ? undefined : state.issues));
      }
      const stoppedAfterRead = cancelled(ctx);
      if (stoppedAfterRead) return errorResult(ctx.operationId, stoppedAfterRead);
      return okResult(ctx.operationId, state.value);
    }),
    apply: (_command, ctx): Promise<Result<DataOutcome>> => unavailable(ctx),
    saveReadingState: (_bookId, _patch, ctx): Promise<Result<ReadingStateSnapshot>> => unavailable(ctx),
    reconcile: (_bookId, ctx): Promise<Result<ReconcileReport>> => unavailable(ctx),
  };
}

function sourceSlug(title: string): string {
  const normalized = title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  const short = Array.from(normalized).slice(0, 60).join("").replace(/-+$/g, "");
  return short || "book";
}

function validMetadata(value: unknown): value is PublicationMetadata & { format: "epub" } {
  if (!isJsonObject(value) || value.format !== "epub" || typeof value.title !== "string" || !value.title.trim().length) return false;
  return Array.isArray(value.authors) && value.authors.every(author => typeof author === "string" && author.trim().length > 0);
}

function validateImport(input: EpubImportInput): DomainError | null {
  if (!input || typeof input !== "object" || !ArrayBuffer.isView(input.bytes)
    || Object.prototype.toString.call(input.bytes) !== "[object Uint8Array]" || !input.bytes.byteLength) {
    return invalidInput("non-empty EPUB bytes are required");
  }
  if (typeof input.fileName !== "string" || !input.fileName.trim() || input.fileName.length > 255 || !/\.epub$/i.test(input.fileName.trim())) {
    return invalidInput("an EPUB file name is required");
  }
  if (input.duplicateDecision !== undefined && input.duplicateDecision !== "separate-copy") {
    return invalidInput("duplicate decision must be separate-copy");
  }
  if (input.allowLooseSourceMatch !== undefined && input.allowLooseSourceMatch !== true) {
    return invalidInput("a verified Not imported candidate is required to allow loose source matches");
  }
  if (input.resumeImport !== undefined && (!isJsonObject(input.resumeImport)
    || Object.keys(input.resumeImport).length !== 2
    || typeof input.resumeImport.attemptId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.resumeImport.attemptId)
    || typeof input.resumeImport.token !== "string" || !/^[0-9a-f]{64}$/.test(input.resumeImport.token)
    || input.duplicateDecision !== undefined)) {
    return invalidInput("a fresh import preview is required to resume; separate-copy is a different action");
  }
  return null;
}
