import { captureRestoreMissingBookRecords, createLibrarySourceRecovery } from "./library-source-recovery-service";
import { captureDeleteRemovedBookRecords, deleteRemovedBookRecords } from "./library-record-deletion";
import { createBookRecordImport } from "./library-record-import";
import { observeBookRecordImport, pendingBookRecordImportError } from "./book-record-import-evidence";
import { matchesBookSource, sha256Hex } from "./source-bytes";
import { workspacePaths } from "./v3-paths";
import {
  createDomainError, epubImagePointFromLocator, errorResult, invalidInput, sameJsonValue, isAnnotationColor, isEmptyEpubPoint, isJsonObject, isResult, isStableId, okResult,
  operationContextError, securityRejected, type AnnotationId, type BookId,
  type DomainError, type JsonValue, type OperationContext, type Result,
} from "./contracts";
import type {
  AnnotationRemovedOutcome, AssetImportRequest, AssetImportCommitRequest, AssetImportContinuationRequest, AssetImportContinuationPreview, AssetImportContinuationCommitRequest, AssetImportOriginalOperationsRequest, AssetImportOutcome, BackupArchiveTarget, BackupInventory, BackupInventoryRequest, PreservationRequest, RestoreNewRequest, BookNoteBinding, BookNotes, ColorUpdatedOutcome, DataOutcome, MarkdownAggregate,
  MarkdownPatchCommand, MarkdownPatchReceipt, MarkdownUnit, ReaderDataCommand, ReaderDataService, ReadingStatePatch,
  ReadingStateSnapshot, ReadingStateCommitOutcome, ReconcileDiagnostic, ReconcileReport, SetColorIntent, CreateHighlightIntent,
  AnnotationCreatedOutcome, CreateMarkdownUnitCommand, ReadingStatePatchPayload, RevisionPrecondition,
  ReaderBookProjection, ReaderAnnotationProjection, DirectNotification, Unsubscribe, AddBookmarkIntent, RemoveBookmarkIntent,
  BookmarkAddedOutcome, BookmarkRemovedOutcome, BookmarkMutationObservation, NoteHeadingV3, BookNotePlacementV3, ProjectionCoverageV1,
  BufferedReaderWriteOutcome, BufferedReaderWriteTicket, ReadingStateCommittedNotification, WorkspaceStore, ColorNoteWriteReceipt,
} from "./reader-data-contracts";
import {
  verifiedReadingStateCommitDetail, validateBookNoteBinding, validateG3ReaderIntent, validateMarkdownAggregate, validateMarkdownPatchReceipt,
  validateReaderDataCommand, validateReadingStatePatch, validateReaderBookProjection, isProjectionCoverageV1, isProvenColorWriteNotActivated, DEFAULT_HIGHLIGHT_COLOR,
} from "./reader-data-contracts";
import { captureEpubImportInput, createReaderDataService, type ReaderDataDependencies } from "./reader-data-service";
import { decodeEpubLocatorV3, encodeEpubLocatorV3, validateBookDocumentV3, validateReadingStateV3, type AnnotationV3, type BookDocumentV3, type TombstoneV3 } from "./v3-models";
import { legacyBookNoteCreationHashesV3, patchSemanticBookNoteV3 } from "./book-notes-v3-semantic";
import type { OrdinaryHighlightChange } from "./highlight-transaction";
import { bookArtifactFollowThrough } from "./book-artifact-scopes";

import type { VaultAdapter } from "./adapter-contracts";
import { createExternalFileCoordinator } from "./external-file-coordinator";
import { projectionBookHash, projectionNoteHash } from "./projection-coverage-v1";
import { captureBackupInventoryRequest } from "./backup-inventory";
import { captureAssetImportRequest, captureAssetImportCommitRequest, captureAssetImportContinuationRequest, captureAssetImportContinuationCommitRequest, captureAssetImportOriginalOperationsRequest, type AssetImportCleanupOutcome } from "./asset-import";
import { captureBackupPackage, publishBackupPackage } from "./backup-generation";
import { saveBackupArchive } from "./backup-transfer";
import { capturePreservationRequest, matchesPreservationInventory, preserveBackupFindings } from "./backup-preservation";
import { verifyBackupPackage } from "./backup-package";
import { activateStagedRestoreNew, captureRestoreActivationRequest, captureRestoreActivationSettlementRequest, captureRestoreNewRequest, previewRestoreNew, previewRestoreActivationContinuation, continueRestoreActivation, settleRestoreActivation, stageRestoreNew, verifyStagedRestoreNew } from "./backup-restore";
import { emitBackupProgress, type BackupProgressObserver } from "./backup-progress";
import { ReaderWriteBuffer, type BufferedWrite } from "./reader-write-buffer";
import { libraryMarkField, validateSetLibraryMarkRequest, type SetLibraryMarkRequest, type LibraryMarkUpdatedOutcome } from "./library-reading-marks";
import { validateSetLibraryRemovalRequest, type SetLibraryRemovalRequest, type LibraryRemovalUpdatedOutcome } from "./library-removal";
import { captureBookSourceTarget, captureRestoreBookSource, restoreBookSource, type RestoreBookSourceRequest, type RestoreBookSourceOutcome } from "./library-source-recovery";

interface BufferedBookLineage { base: BookDocumentV3; current: BookDocumentV3; users: number; onlyColors: boolean }
interface BufferedStateLineage { base: ReadingStateSnapshot; current: ReadingStateSnapshot; users: number }
interface KnowledgeCleanup { owner?: object; pending: Set<BufferedWork> }
interface KnowledgeEffects {
  entered: boolean;
  bookWrite: "none" | "verified" | "uncertain";
  knownPendingCreation: boolean;
  independentState: boolean;
  ordinaryHighlightUncertainty?: true;
}
type BufferedWork = {
  kind: "knowledge"; intent: CreateHighlightIntent | SetColorIntent; lineage?: BufferedBookLineage;
  /** Original admission observation, never filled from dispatch-time latest data. */
  authority?: { bookId: BookId; createdAt: string; source: BookDocumentV3["source"] };
  effects: KnowledgeEffects;
  maintenance?: Promise<void>; cleanup?: KnowledgeCleanup;
} | { kind: "state"; bookId: BookId; payload: ReadingStatePatchPayload; lineage?: BufferedStateLineage; maintenance?: Promise<void> };

function chapterOnlyStateWork(work: BufferedWork): boolean {
  if (work.kind !== 'state') return false;
  const selector = work.payload.resume.locator.payload;
  return !epubImagePointFromLocator(selector) && isEmptyEpubPoint(selector);
}

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function withoutInvalidNotificationCoverage(notification: unknown): unknown {
  try {
    if (notification === null || typeof notification !== 'object' || Array.isArray(notification)) return notification;
    const envelope = Object.getOwnPropertyDescriptors(notification);
    const payloadField = envelope.payload;
    const payload: unknown = payloadField?.value;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return notification;
    const fields = Object.getOwnPropertyDescriptors(payload);
    const kind: unknown = fields.kind?.value;
    const coverage = fields.coverage;
    if (!coverage || (kind !== 'refreshed' && kind !== 'missing' && kind !== 'diagnostic')) return notification;
    const evidence: unknown = coverage.value;
    let valid = false;
    try {
      valid = kind === 'refreshed' && coverage.enumerable === true && 'value' in coverage &&
        isProjectionCoverageV1(evidence) && evidence.bookId === envelope.bookId?.value;
    } catch {
      // Coverage is an optimization, not authority to discard the enclosing event.
    }
    if (valid) return notification;
    delete fields.coverage;
    const payloadProto: unknown = Object.getPrototypeOf(payload);
    const envelopeProto: unknown = Object.getPrototypeOf(notification);
    if ((payloadProto !== null && typeof payloadProto !== 'object') ||
      (envelopeProto !== null && typeof envelopeProto !== 'object')) return notification;
    const cleaned: unknown = Object.create(payloadProto, fields);
    return Object.create(envelopeProto, {
      ...envelope, payload: { ...payloadField, value: cleaned },
    });
  } catch {
    return notification;
  }
}

type NoteIntent = {
  kind: "set-note" | "edit-note" | "remove-note";
  bookId: BookId;
  annotationId: AnnotationId;
  expectedEntryHash: string;
  userMarkdown?: string;
  noteHeading?: NoteHeadingV3;
};
type DeleteIntent = {
  kind: "remove-highlight" | "remove-highlight-and-note";
  bookId: BookId;
  annotationId: AnnotationId;
  expectedEntryHash: string;
  expectedBookHash?: string;
  confirmed?: boolean;
};
type G3Intent = SetColorIntent | NoteIntent | DeleteIntent | CreateHighlightIntent | AddBookmarkIntent | RemoveBookmarkIntent;
type NotePatchOperation = MarkdownPatchReceipt["operation"];
type AggregateView = { aggregate: MarkdownAggregate; duplicateIds: ReadonlySet<string>; byId: ReadonlyMap<string, UnitLookup> };
type MutationView = { book: BookDocumentV3; markdown: AggregateView };
type MutationObserver = (context: OperationContext) => Promise<Result<MutationView | null>>;
type UnitLookup = { unit?: MarkdownUnit; count: number };
type CreationHashProof = { currentEntryHash: string; acceptedEntryHashes: readonly string[] };
type KnowledgeSettlement = BufferedReaderWriteOutcome | ReconcileReport
  | { kind: "book-reference-updated"; document: BookDocumentV3 };

/** Backward-compatible public name for the original G3 color result. */
export type G3ColorUpdatedOutcome = ColorUpdatedOutcome;

export interface V3ReaderDataDependencies extends ReaderDataDependencies {
  /** Optional only to preserve existing color-only callers; note capabilities fail closed without it. */
  bookNotes?: BookNotes;
  /** Enables explicit application-level external-file coordination, not constructor I/O. */
  vaultAdapter?: VaultAdapter;
  newBackupId?: () => string;
  newRestoreId?: () => string;
  newPreservationId?: () => string;
}

/** V3 ReaderDataService orchestration layered over the shared reader service. */
export function createV3ReaderDataService(dependencies: V3ReaderDataDependencies): ReaderDataService {
  const locationPaths = workspacePaths(dependencies.workspaceStore);
  const shared = createReaderDataService(dependencies);
  const tails = new Map<string, Promise<void>>();
  let queueGeneration = 0;
  // Track potential writes separately so a JSON vacancy read does not fence itself.
  let jsonActivityGeneration = 0;
  const jsonActivityTails = new Set<Promise<unknown>>();
  let importGeneration = 0;
  const importTails = new Set<Promise<void>>();
  const now = dependencies.now ?? (() => new Date().toISOString());
  let disposed = false;

  // Preview tokens belong to this service instance, never to the whole workspace.
  const originalPreviews = new Map<string, { operationRoot: string; previewId: string }>();
  const originalPreviewRequests = new Map<string, number>();
  let originalPreviewSequence = 0;

  let recoveryMaintenance = false;
  let recoveryRunning = false;
  let externalStarted = false;
  let unqueuedOperations = 0;
  const unqueuedTails = new Set<Promise<unknown>>();
  let backupBarrier: Promise<void> | undefined;
  let backupBusy = false;
  let backupController: AbortController | undefined;
  const assetCleanupControllers = new Set<AbortController>();

  let deletingBookRecords: BookId | undefined;
  let importingBookRecords: BookId | undefined;

  function recordDeletionBusy(): DomainError {
    return createDomainError('conflict', {
      message: importingBookRecords
        ? 'Reading-record import is in progress'
        : 'Native deletion of reading records is in progress',
    });
  }

  const recordImportVault = dependencies.vaultAdapter;
  const bookRecordImport = recordImportVault?.activateExistingMarkdownIfUnchanged
    && recordImportVault.activateExistingHighlightBookIfUnchanged
    && recordImportVault.activateExistingReadingStateIfUnchanged
    && createBookRecordImport(
        recordImportVault,
        dependencies.workspaceStore,
        () => !disposed && !recoveryMaintenance,
        () => sourceRecovery,
      );

  async function recordImportFence(bookId: BookId, context: OperationContext): Promise<DomainError | undefined> {
    if (importingBookRecords === bookId) return recordDeletionBusy();
    if (!recordImportVault?.listJsonStagingRoots) return undefined;

    const observation = await observeBookRecordImport(recordImportVault, bookId, context);
    if (!observation.ok) return observation.error;
    if (observation.value && !observation.value.settled) {
      return pendingBookRecordImportError(bookId);
    }
    return undefined;
  }

  // The private inventory is the only evidence for the later preservation read.
  let preservationInventory: BackupInventory | undefined;
  const subscriptions = new Set<Unsubscribe>();
  const stateCommitListeners = new Set<(notification: ReadingStateCommittedNotification) => void>();
  const observedBooks = new Map<BookId, BookDocumentV3>();
  const observedStates = new Map<BookId, ReadingStateSnapshot>();
  const stateLineages = new Map<BookId, Set<BufferedStateLineage>>();
  const lineages = new Map<BookId, Set<BufferedBookLineage>>();
  const ownedCommits = new Map<BookId, { version: number; document: BookDocumentV3 }>();
  const mutationDepths = new Map<BookId, number>();
  const knowledgeCleanups = new Map<BookId, KnowledgeCleanup>();
  let commitVersion = 0;
  const knowledgeWork = new Set<Extract<BufferedWork, { kind: 'knowledge' }>>();
  const runningKnowledge = new Map<BookId, readonly Extract<BufferedWork, { kind: 'knowledge' }>[]>();
  // Healthy reads cannot erase a possibly activated Book that has no owned retry.
  const unownedBookUncertainty = new Set<BookId>();
  const unresolvedOrdinaryHighlights = new Map<BookId, { kind: OrdinaryHighlightChange['kind']; annotationId: string }>();
  const hasBookUncertainty = (bookId?: BookId): boolean => bookId === undefined
    ? unownedBookUncertainty.size > 0 || unresolvedOrdinaryHighlights.size > 0
    : unownedBookUncertainty.has(bookId) || unresolvedOrdinaryHighlights.has(bookId);
  const failureBlocksState = (work: BufferedWork, next: 'create-highlight' | 'set-color' | 'reading-state'): boolean => {
    // Independent knowledge compensation must not block durable State work.
    if (next !== 'reading-state') return work.kind !== 'state';
    return work.kind === 'state' || (work.effects.entered && !work.effects.independentState);
  };
  const writeBuffer = new ReaderWriteBuffer<BufferedWork>(executeBuffered, releaseLineage, (failed, next) => failureBlocksState(failed.payload, next));
  const highlightActions = new Set<{ bookId: BookId; completion: Promise<Result<DataOutcome>> }>();
  async function flushWrites(context: OperationContext, bookId?: BookId, scope: 'all' | 'reading-state' = 'all'): Promise<Result<import('./reader-data-contracts').ReaderWriteFlushOutcome>> {
    const actions = scope === 'all' ? [...highlightActions].filter(a => bookId === undefined || a.bookId === bookId) : [];
    const result = await writeBuffer.flush(context, bookId, scope);
    if (!result.ok) return result;
    const settled = await Promise.all(actions.map(action => action.completion));
    const failedAction = settled.find(action => !action.ok);
    if (failedAction && !failedAction.ok) return errorResult(context.operationId, failedAction.error);
    if (hasBookUncertainty(bookId)) return errorResult(context.operationId, createDomainError('partial', {
      userAction: 'resolve', message: 'An original Book activation still needs independent settlement',
    }));
    return result;
  }
  function releaseLineage(work: BufferedWork, reason: 'settled' | 'discarded' | 'superseded' = 'discarded'): void {
    if (work.kind === 'knowledge') {
      const bookId = work.intent.bookId;
      // Discard alone does not settle a possibly dispatched write.
      if (reason !== 'settled' && work.effects.bookWrite === 'uncertain' && !work.effects.ordinaryHighlightUncertainty) {
        unownedBookUncertainty.add(bookId);
      }
      knowledgeWork.delete(work);
      const cleanup = work.cleanup;
      if (cleanup?.pending.has(work) && knowledgeCleanups.get(bookId) === cleanup) knowledgeCleanups.delete(bookId);
    }
    const lineage = work.lineage;
    if (!lineage || --lineage.users > 0) return;
    if (work.kind === 'knowledge') lineages.get(work.intent.bookId)?.delete(work.lineage!);
    else stateLineages.get(work.bookId)?.delete(work.lineage!);
  }
  function trimObserved<T>(cache: Map<BookId, T>): void {
    if (cache.size > 32) { const key = (cache.keys() as Iterator<BookId, undefined>).next().value; if (key !== undefined) cache.delete(key); }
  }
  function trimOwnedCommits(): void {
    let idle = [...ownedCommits.keys()].filter(id => !mutationDepths.has(id)).length;
    // In-flight business must retain its receipt; the bound applies only to idle books.
    for (const id of ownedCommits.keys()) {
      if (idle <= 32) break;
      if (mutationDepths.has(id)) continue;
      ownedCommits.delete(id);
      idle--;
    }
  }
  function observeBook(document: BookDocumentV3): void {
    observedBooks.delete(document.bookId);
    observedBooks.set(document.bookId, structuredClone(document));
    trimObserved(observedBooks);
  }
  function advanceOwnedBook(before: BookDocumentV3, after: BookDocumentV3, onlyColor = false): void {
    for (const lineage of lineages.get(before.bookId) ?? []) if (sameJsonValue(lineage.current, before)) {
      lineage.current = structuredClone(after);
      lineage.onlyColors &&= onlyColor;
    }
    observeBook(after);
    ownedCommits.delete(after.bookId);
    ownedCommits.set(after.bookId, { version: ++commitVersion, document: structuredClone(after) });
    trimOwnedCommits();
  }
  const externalListeners = new Map<BookId, Set<(notification: DirectNotification) => void>>();
  const external = dependencies.vaultAdapter
    ? createExternalFileCoordinator({
        vault: dependencies.vaultAdapter,
        readDocument,
        enqueue,
        queuedBooks: () => [...tails.keys()],
        readNoteRenameOwner: dependencies.workspaceStore.readBookNoteRenameOwner?.bind(
          dependencies.workspaceStore,
        ),
        async rebind(document, field, path, context, noteRename) {
          const renameWriter = dependencies.workspaceStore.writeBookWithNoteRename?.bind(
            dependencies.workspaceStore,
          );
          if (field === 'note' && (!noteRename || !renameWriter)) {
            return errorResult(context.operationId, createDomainError('unsupported', {
              message: 'G4 note rename requires durable paired ownership',
            }));
          }
          const next = buildNextDocument(document, () => field === 'source'
            ? { ...document, source: { path, sha256: document.source.sha256, byteSize: document.source.byteSize } }
            : { ...document, note: { ...document.note, path } });
          if (!next.ok) return next;
          const settled = await withNoteMutation(document.bookId, context, async scoped => {
            const written = await writeAndVerifyBook(
              next.value,
              document,
              scoped,
              'external file reference rebinding',
              field === 'note' && noteRename && renameWriter
                ? { noteRenameWriter: (command, operation) => renameWriter(command, noteRename, operation) }
                : undefined,
            );
            return written.ok
              ? okResult(scoped.operationId, { kind: 'book-reference-updated' as const, document: written.value })
              : written;
          });
          // Artifact cleanup diagnostics must not become authoritative Book metadata.
          return settled.ok ? okResult(context.operationId, settled.value.document) : settled;
        },
        publish(notification) {
          if (disposed) return;
          for (const listener of [...(externalListeners.get(notification.bookId) ?? [])]) {
            listener(notification);
          }
        },
      })
    : undefined;

  function enqueue<T>(bookId: BookId, context: OperationContext, run: () => Promise<Result<T>>, admittedMaintenance?: Promise<void> | null, jsonActivity: 'read-only' | 'potential-write' = 'potential-write', inspectPendingRecordImport?: (protection: DomainError) => Promise<Result<T>>): Promise<Result<T>> {
    if (recoveryMaintenance) return Promise.resolve(errorResult(context.operationId, createDomainError('conflict', { message: 'workspace recovery requires an inactive runtime' })));
    if (deletingBookRecords === bookId && jsonActivity !== 'read-only') return Promise.resolve(errorResult(context.operationId, recordDeletionBusy()));
    queueGeneration++;
    if (jsonActivity !== 'read-only') jsonActivityGeneration++;
    const maintenance = admittedMaintenance === undefined ? backupBarrier : admittedMaintenance;
    const reserve = (): Promise<Result<T>> => {
      const previous = tails.get(bookId) ?? Promise.resolve();
      const task = previous.then(async (): Promise<Result<T>> => {
        if (context.signal.aborted) return errorResult(context.operationId, createDomainError('cancelled'));
        try {
          const protection = await recordImportFence(bookId, context);
          if (protection) {
            if (inspectPendingRecordImport && protection.code === 'partial' &&
              (protection.cause as { kind?: string } | undefined)?.kind === 'book-record-import-pending') return await inspectPendingRecordImport(protection);
            return errorResult(context.operationId, protection);
          }
          return await run();
        } catch (cause) { return errorResult(context.operationId, createDomainError('failed', { message: 'G3 data operation failed', cause })); }
      });
      const tail = task.then(() => undefined, () => undefined);
      tails.set(bookId, tail);
      void tail.then(() => { if (tails.get(bookId) === tail) tails.delete(bookId); });
      return task;
    };
    // Do not occupy the book tail during a maintenance drain: the buffer still needs it.
    const operation = maintenance ? maintenance.then(reserve) : reserve();
    if (jsonActivity !== 'read-only') {
      jsonActivityTails.add(operation);
      void operation.then(() => jsonActivityTails.delete(operation), () => jsonActivityTails.delete(operation));
    }
    return operation;
  }
  function validateScopedContext(bookId: unknown, context: OperationContext): DomainError | null {
    const contextFailure = operationContextError(context);
    if (contextFailure) return contextFailure;
    if (!isStableId(bookId) || typeof locationPaths.v3BookPath(bookId, 'books') !== 'string') return invalidInput('invalid bookId');
    if (context.bookId !== undefined && context.bookId !== bookId) return createDomainError('conflict', { message: 'operation bookId does not match operation context' });
    return null;
  }
  async function readDocument(bookId: BookId, context: OperationContext): Promise<Result<BookDocumentV3>> {
    let raw: Awaited<ReturnType<V3ReaderDataDependencies['workspaceStore']['readBook']>>;
    try { raw = await dependencies.workspaceStore.readBook(bookId, context); }
    catch (cause) { return errorResult(context.operationId, createDomainError('failed', { message: 'BookDocument read threw', cause })); }
    if (!isResult(raw)) return errorResult(context.operationId, securityRejected('invalid BookDocument read Result'));
    if (!raw.ok) return raw;
    const valid = validateBookDocumentV3(raw.value);
    if (!valid.ok || valid.value.bookId !== bookId) return errorResult(context.operationId, securityRejected('invalid G3 BookDocument identity or schema', valid.ok ? undefined : valid.issues));
    return okResult(context.operationId, structuredClone(valid.value));
  }
  function currentTimestamp(doc: BookDocumentV3, minimum?: string): Result<string> {
    let timestamp: string;
    try { timestamp = now(); }
    catch (cause) { return errorResult('g3-clock', createDomainError('failed', { message: 'G3 clock failed', cause })); }
    if (!isUtcTimestamp(timestamp) || Date.parse(timestamp) < Date.parse(doc.updatedAt) ||
      (minimum !== undefined && Date.parse(timestamp) < Date.parse(minimum))) {
      return errorResult('g3-clock', createDomainError('conflict', { message: 'G3 clock is invalid or moved backwards' }));
    }
    return okResult('g3-clock', timestamp);
  }
  function buildNextDocument(document: BookDocumentV3, transform: (timestamp: string) => Omit<BookDocumentV3, 'revision' | 'updatedAt'>, minimumTimestamp?: string): Result<BookDocumentV3> {
    if (document.revision >= Number.MAX_SAFE_INTEGER) return errorResult('g3-revision', createDomainError('conflict', { message: 'BookDocument revision cannot advance' }));
    const timestamp = currentTimestamp(document, minimumTimestamp);
    if (!timestamp.ok) return timestamp;
    const next = { ...transform(timestamp.value), revision: document.revision + 1, updatedAt: timestamp.value };
    const valid = validateBookDocumentV3(next);
    return valid.ok ? okResult('g3-revision', valid.value)
      : errorResult('g3-revision', securityRejected('G3 transition produced an invalid BookDocument', valid.issues));
  }

  async function writeAndVerifyBook(
    document: BookDocumentV3,
    expectedDocument: BookDocumentV3,
    context: OperationContext,
    message: string,
    options?: {
      scopedWriter?: WorkspaceStore['writeBook'];
      guardedWriter?: WorkspaceStore['writeBook'];
      noteRenameWriter?: WorkspaceStore['writeBook'];
      onlyColor?: boolean;
    },
  ): Promise<Result<BookDocumentV3>> {
    const guardedWriter = options?.guardedWriter;
    const noteRenameWriter = options?.noteRenameWriter;
    if (context.signal.aborted) {
      return errorResult(context.operationId, createDomainError('cancelled'));
    }

    const verificationContext = {
      ...context,
      signal: new AbortController().signal,
    };
    const active = runningKnowledge.get(document.bookId) ?? [];
    const previousBookWrites = active.map(item => item.effects.bookWrite);
    const uncertain = (result: Result<BookDocumentV3>): Result<BookDocumentV3> => {
      if (active.length === 0) unownedBookUncertainty.add(document.bookId);
      return result;
    };

    for (const item of active) item.effects.bookWrite = 'uncertain';

    let written: Result<unknown>;
    try {
      const command = {
        bookId: document.bookId,
        precondition: {
          kind: 'update' as const,
          expectedRevision: expectedDocument.revision,
        },
        payload: document,
        expectedDocument,
      };
      if (noteRenameWriter) written = await noteRenameWriter(command, context);
      else if (guardedWriter) written = await guardedWriter(command, context);
      else if (options?.scopedWriter) written = await options.scopedWriter(command, context);
      else written = await dependencies.workspaceStore.writeBook(command, context);
    } catch (cause) {
      // A rejected promise is not evidence that the SDK did not write.
      let readback: Result<BookDocumentV3>;
      try {
        readback = await readDocument(document.bookId, verificationContext);
      } catch (readCause) {
        return uncertain(errorResult(context.operationId, createDomainError('partial', {
          retryable: true,
          message: `${message} outcome is unknown after the write threw`,
          cause: { cause, readCause },
        })));
      }
      if (!readback.ok) {
        return uncertain(errorResult(context.operationId, createDomainError('partial', {
          retryable: true,
          message: `${message} outcome is unknown after the write threw`,
          cause: { cause, readback: readback.error },
        })));
      }
      const matches = sameJsonValue(readback.value, document);
      return uncertain(errorResult(context.operationId, createDomainError('partial', {
        retryable: true,
        message: matches
          ? `${message} was observed committed after the write threw`
          : `${message} activation is uncertain after the write threw`,
        cause,
      })));
    }

    if (!isResult(written)) {
      return uncertain(partial(context, `${message} returned an invalid write Result`, written));
    }
    if (!written.ok) {
      // Only ports that prove a refusal before dispatch may restore the prior effects.
      if ((noteRenameWriter && written.error.code !== 'partial') ||
          (guardedWriter && isProvenColorWriteNotActivated(written.error))) {
        active.forEach((item, index) => {
          item.effects.bookWrite = previousBookWrites[index];
        });
        return written;
      }
      if (guardedWriter && written.error.code !== 'partial') {
        return uncertain(partial(
          context,
          'Color Book activation could not be proved after the write error',
          written.error,
        ));
      }
      return uncertain(written);
    }

    let readback: Result<BookDocumentV3>;
    try {
      readback = await readDocument(document.bookId, verificationContext);
    } catch (cause) {
      return uncertain(errorResult(context.operationId, createDomainError('partial', {
        retryable: true,
        message: `${message} committed but its readback threw`,
        cause,
      })));
    }
    if (!readback.ok) {
      return uncertain(errorResult(context.operationId, createDomainError('partial', {
        retryable: true,
        message: `${message} committed but its readback failed`,
        cause: readback.error,
      })));
    }
    if (!sameJsonValue(readback.value, document)) {
      return uncertain(errorResult(context.operationId, createDomainError('partial', {
        retryable: true,
        message: `${message} committed but its readback did not match`,
      })));
    }

    advanceOwnedBook(expectedDocument, readback.value, options?.onlyColor);
    active.forEach((item, index) => {
      if (previousBookWrites[index] !== 'uncertain') {
        item.effects.bookWrite = 'verified';
      }
      if (item.intent.kind === 'create-highlight' &&
          readback.value.annotations.some(annotation =>
            annotation.annotationId === item.intent.annotationId &&
            annotation.projectionState === 'pending')) {
        item.effects.knownPendingCreation = true;
      }
    });
    return readback;
  }

  const settledOrdinaryHighlights = new WeakSet<object>();

  function ordinaryHighlightCleanupWarning(
    commit: import('./highlight-transaction').OrdinaryHighlightCommit,
    action: 'saved' | 'removed',
  ): DomainError | undefined {
    if (!commit.cleanupRetained) return undefined;
    if (!commit.maintenanceProofUnconfirmed) {
      return createDomainError('partial', { message: `Highlight ${action}; recovery evidence retained` });
    }
    return createDomainError('partial', {
      message: `Highlight ${action}; recovery cleanup remains pending and historical maintenance proof could not be confirmed`,
      userAction: 'resolve',
      cause: { kind: 'highlight-maintenance-proof-unconfirmed', verifiedCommitted: true, revision: commit.document.revision },
    });
  }

  async function commitOrdinaryHighlight(
    change: OrdinaryHighlightChange,
    command: MarkdownPatchCommand,
    context: OperationContext,
  ) {
    const store = dependencies.workspaceStore;
    const notes = dependencies.bookNotes;
    if (!store.commitOrdinaryHighlight || !notes?.planOrdinaryHighlightPatch ||
        unknownBookResponsibility(change.before)) {
      return okResult(context.operationId, null);
    }
    const active = runningKnowledge.get(change.before.bookId) ?? [];
    const markUnknown = () => {
      for (const running of active) {
        running.effects.bookWrite = 'uncertain';
        running.effects.ordinaryHighlightUncertainty = true;
      }
      unresolvedOrdinaryHighlights.set(change.before.bookId, {
        kind: change.kind,
        annotationId: change.annotationId,
      });
    };
    try {
      const result = await store.commitOrdinaryHighlight(
        change,
        (binding, raw, current) => notes.planOrdinaryHighlightPatch!(
          command, change.pending, binding, raw, current,
        ),
        context.bookId === change.before.bookId
          ? context
          : { ...context, bookId: change.before.bookId },
      );
      if (!isResult(result) || result.operationId !== context.operationId) {
        markUnknown();
        return partial(context,
          'Ordinary highlight returned an invalid activation Result; never replay');
      }
      if (!result.ok) {
        if (result.error.code === 'partial') markUnknown();
        return result;
      }
      if (result.value === null) return result;
      const receipt = result.value;
      const valid = !!receipt &&
        sameJsonValue(receipt.document, change.final) &&
        typeof receipt.cleanupRetained === 'boolean' &&
        (receipt.maintenanceProofUnconfirmed === undefined ||
          (receipt.maintenanceProofUnconfirmed === true && receipt.cleanupRetained)) &&
        validPatchReceipt(receipt.patch, {
          bookId: change.before.bookId,
          annotationId: change.annotationId,
          operation: change.kind === 'create' ? 'create-unit' : 'remove-unit',
          previousEntryHash: change.kind === 'create' ? null : change.entryHash,
        }) &&
        receipt.patch.entryHash === (change.kind === 'create' ? change.entryHash : null);
      if (!valid) {
        markUnknown();
        return partial(context,
          'Ordinary highlight activation receipt failed validation; never replay');
      }
      advanceOwnedBook(change.before, receipt.document);
      for (const running of active) {
        if (running.effects.bookWrite !== 'uncertain') {
          running.effects.bookWrite = 'verified';
        }
      }
      return result;
    } catch (cause) {
      markUnknown();
      return partial(context, 'Ordinary highlight activation threw; never replay', cause);
    }
  }

  async function noOrdinaryHighlightReplay(
    book: BookDocumentV3,
    kind: OrdinaryHighlightChange['kind'],
    annotationId: string,
    context: OperationContext,
  ): Promise<Result<true>> {
    const store = dependencies.workspaceStore;
    if (!store.inspectOrdinaryHighlight) {
      return store.commitOrdinaryHighlight || unresolvedOrdinaryHighlights.has(book.bookId)
        ? partial(context, "Transactional highlight inspection is unavailable")
        : okResult(context.operationId, true);
    }
    const result = await store.inspectOrdinaryHighlight(book, kind, annotationId, context);
    if (!isResult(result) || result.operationId !== context.operationId) {
      return partial(context, "Invalid highlight inspection result");
    }
    if (!result.ok) return result;
    if (result.value === "pending-markdown" || result.value === "finalizable") {
      unresolvedOrdinaryHighlights.set(book.bookId, { kind, annotationId });
    }
    if (result.value !== null || unresolvedOrdinaryHighlights.has(book.bookId)) {
      return partial(context, 'Original highlight transaction requires explicit reconciliation; never replay its Markdown');
    }
    return okResult(context.operationId, true);
  }

  async function creationBinding(
    document: BookDocumentV3,
    context: OperationContext,
  ): Promise<Result<BookNoteBinding>> {
    const store = dependencies.workspaceStore;
    const read = store.readBookNoteBinding?.bind(store);
    if (!read) {
      return errorResult(context.operationId, createDomainError('unsupported', {
        message: 'highlight creation requires the existing read-only BookNotes binding',
      }));
    }
    let result: Result<BookNoteBinding>;
    try {
      result = await read(document.bookId, context);
    } catch (cause) {
      return errorResult(context.operationId, createDomainError('failed', { message: 'creation binding lookup threw', cause }));
    }
    if (!isResult(result)) return errorResult(context.operationId, securityRejected('invalid creation binding Result'));
    if (!result.ok) return result;
    const validationError = validateBookNoteBinding(result.value);
    if (validationError) return errorResult(context.operationId, validationError);
    if (result.value.bookId !== document.bookId || result.value.notePath !== `${locationPaths.V3_ROOT}/${document.note.path}`) {
      return errorResult(context.operationId, createDomainError('conflict', { message: 'creation note binding changed' }));
    }
    return okResult(context.operationId, { ...result.value });
  }

  function creationCommand(
    document: BookDocumentV3,
    annotation: AnnotationV3,
    requireExistingFile = false,
  ): CreateMarkdownUnitCommand {
    // Display comes from the frozen creation fields, not live reader titles.
    const displayLine = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/\0/g, ' ').trim();
    return {
      bookId: document.bookId,
      annotationId: annotation.annotationId,
      precondition: { kind: 'create' },
      payload: {
        operation: 'create-unit',
        excerpt: annotation.excerpt,
        annotationCreatedAt: annotation.createdAt,
        bookTitle: displayLine(document.metadata.title) || 'Untitled',
        chapterTitle: annotation.sectionPath.map(displayLine).filter(Boolean).join(' › ') || '未识别章节',
        ...(requireExistingFile ? { requireExistingFile: true } : {}),
      },
    };
  }

  async function creationHash(
    document: BookDocumentV3,
    annotation: AnnotationV3,
    binding: BookNoteBinding,
    recovering: boolean,
  ): Promise<Result<CreationHashProof>> {
    try {
      const command = creationCommand(document, annotation);
      const result = await patchSemanticBookNoteV3(null, document.bookId, binding.workspaceId, command);
      if (!result.ok || !result.value.receipt.entryHash) {
        return errorResult('g3-creation-proof', securityRejected('creation cannot prove its canonical Markdown unit', result));
      }
      return okResult('g3-creation-proof', {
        currentEntryHash: result.value.receipt.entryHash,
        acceptedEntryHashes: recovering
          ? [result.value.receipt.entryHash, ...await legacyBookNoteCreationHashesV3(binding.workspaceId, command)]
          : [result.value.receipt.entryHash],
      });
    } catch (cause) {
      return errorResult('g3-creation-proof', createDomainError('failed', { message: 'creation Markdown hash proof threw', cause }));
    }
  }

  function selectorConflict(
    doc: BookDocumentV3,
    intent: CreateHighlightIntent,
  ): Result<AnnotationV3 | undefined> {
    const selected = intent.locator.payload;
    let exact: AnnotationV3 | undefined;
    for (const other of doc.annotations) {
      if (other.annotationId === intent.annotationId) continue;
      if (other.locator.kind !== 'epub-text' ||
          other.locator.href !== selected.href) continue;
      const decoded = decodeEpubLocatorV3(other.locator);
      if (!decoded.ok) {
        return errorResult('g3-selector', createDomainError('conflict', {
          message: 'same-chapter opaque locator cannot prove disjoint highlight identity',
        }));
      }
      const candidate = decoded.value.payload;
      if (sameJsonValue(candidate.range, selected.range) &&
          sameJsonValue(candidate.quote, selected.quote)) {
        if (exact || doc.tombstones?.some(t => t.annotationId === other.annotationId)) {
          return errorResult('g3-selector', createDomainError('conflict', { message: 'exact selector has conflicting or deleting identities' }));
        }
        exact = other;
      } else if (selected.range.start < candidate.range.end &&
                 candidate.range.start < selected.range.end) {
        return errorResult('g3-selector', createDomainError('conflict', { message: 'highlight selectors overlap; automatic merging is unsupported' }));
      }
    }
    return okResult('g3-selector', exact);
  }

  async function createHighlight(intent:CreateHighlightIntent, context:OperationContext, confirmedOnly=false, dispatchBook?:BookDocumentV3, allowOrdinary=true):Promise<Result<AnnotationCreatedOutcome>> {
    if (!dependencies.bookNotes) return notesUnavailable(context);
    // The just-observed buffered Book is only valid for this first gate.
    const initialDocument = dispatchBook
      ? okResult(context.operationId, dispatchBook)
      : await readDocument(intent.bookId, context);
    if (!initialDocument.ok) return initialDocument;
    let document = initialDocument.value;
    const conflict = (message: string): Result<never> =>
      errorResult(context.operationId, createDomainError('conflict', { message }));
    if (!sameJsonValue(document.source, intent.expectedSource))
      return conflict('loaded source JSON identity changed; raw bytes are not verified by creation');
    if (document.tombstones?.some(item => item.annotationId === intent.annotationId))
      return conflict('annotation identity is tombstoned and cannot be revived');
    const encoded = encodeEpubLocatorV3(intent.locator);
    if (!encoded.ok)
      return errorResult(context.operationId, invalidInput('invalid typed creation locator', encoded.issues));
    const retained = document.annotations.find(item => item.annotationId === intent.annotationId);
    if (confirmedOnly && retained?.projectionState !== 'consistent')
      return conflict('Owned creation still lacks a confirmed projection');
    const selector = selectorConflict(document, intent);
    if (!selector.ok) return errorResult(context.operationId, selector.error);
    const selectorHit = selector.value;
    const reused = Boolean(retained || selectorHit);
    let annotation: AnnotationV3;
    if (retained) {
      const decoded = decodeEpubLocatorV3(retained.locator);
      if (!decoded.ok ||
          decoded.value.payload.href !== intent.locator.payload.href ||
          !sameJsonValue(decoded.value.payload.range, intent.locator.payload.range) ||
          !sameJsonValue(decoded.value.payload.quote, intent.locator.payload.quote) ||
          retained.color !== (intent.color ?? DEFAULT_HIGHLIGHT_COLOR) ||
          !sameJsonValue(retained.sectionPath, intent.sectionPath) ||
          retained.excerpt !== intent.locator.payload.quote.exact ||
          retained.projectionState === 'detached' ||
          selectorHit)
        return conflict('creation retry does not match the retained annotation');
      annotation = retained;
    } else if (selectorHit) {
      if (selectorHit.projectionState !== 'consistent' ||
          selectorHit.excerpt !== intent.locator.payload.quote.exact)
        return conflict('exact selector belongs to an unfinished or conflicting creation');
      annotation = selectorHit;
    } else {
      if (document.revision !== intent.expectedRevision)
        return conflict('BookDocument revision changed before new creation');
      if (document.revision > Number.MAX_SAFE_INTEGER - 2)
        return conflict('BookDocument has insufficient revision capacity for creation');
      const timestamp = currentTimestamp(document);
      if (!timestamp.ok) return errorResult(context.operationId, timestamp.error);
      annotation = {
        annotationId: intent.annotationId, type: 'highlight', color: intent.color ?? DEFAULT_HIGHLIGHT_COLOR,
        locator: encoded.value, sectionPath: [...intent.sectionPath],
        excerpt: intent.locator.payload.quote.exact, projectionState: 'pending',
        createdAt: timestamp.value, updatedAt: timestamp.value
      };
    }
    const captured = document;
    // Selector reuse keeps the selected annotation’s identity, not the requested new ID.
    const id = annotation.annotationId;
    const preparationFailure = (error: DomainError): Result<never> => reused && annotation.projectionState === 'pending'
      ? partial(context, 'persisted creation could not prepare its current projection proof', error)
      : errorResult(context.operationId, error);
    const binding = await creationBinding(document, context);
    if (!binding.ok) return preparationFailure(binding.error);
    const verifyContext = bookArtifactFollowThrough(context);
    const retainedIdentity = (latest: BookDocumentV3, expectedAnnotation?: AnnotationV3): boolean => {
      const current = latest.annotations.find(item => item.annotationId === id);
      const selected = selectorConflict(latest, { ...intent, annotationId: id });
      return latest.createdAt === captured.createdAt && sameJsonValue(latest.source, intent.expectedSource) &&
        sameJsonValue(latest.note, captured.note) && !latest.tombstones?.some(item => item.annotationId === id) &&
        (expectedAnnotation ? !!current && sameJsonValue(current, expectedAnnotation) : !current) &&
        selected.ok && !selected.value;
    };
    const stableBinding = async () => {
      const current = await creationBinding(captured, verifyContext);
      return current.ok && sameJsonValue(current.value as unknown as JsonValue, binding.value as unknown as JsonValue);
    };
    let observe = annotation.projectionState === 'pending' && dependencies.bookNotes.loadMutationObservation
      ? mutationObserver(intent.bookId, binding.value)
      : undefined;
    // Prepare the hash before entering the joint pre-write gate; its Result is consumed later.
    const preparedHash = observe ? await creationHash(document, annotation, binding.value, reused) : undefined;
    const initial = await observe?.(context);
    if (initial && !initial.ok) return preparationFailure(initial.error);
    const beforePending = initial?.value;
    const newCreation = !reused;
    // Only first materialization can initialize a missing note. The pinned
    // physical path is enough for an existence probe, never for a content read
    // or a write. Keep the independent binding and Book checks on each side
    // of the pending write and let the adapter recheck before publication.
    const firstNote = newCreation && !document.annotations.length && !document.tombstones?.length;
    const notePath = binding.value.notePath;
    const loadCreationNote = async (mayBeAbsent: boolean): Promise<Result<AggregateView>> => {
      const vault = dependencies.vaultAdapter;
      if (!mayBeAbsent || !vault) return loadAggregate(intent.bookId, context);
      let exists: Result<boolean>;
      try {
        exists = await vault.exists(notePath, context);
      } catch (cause) {
        return errorResult(context.operationId, createDomainError('failed', { cause }));
      }
      if (!isResult(exists) || exists.operationId !== context.operationId ||
          (exists.ok && typeof exists.value !== 'boolean')) {
        return errorResult(context.operationId, securityRejected('Invalid creation note existence result'));
      }
      if (context.signal.aborted) return errorResult(context.operationId, createDomainError('cancelled'));
      if (!exists.ok) return errorResult(context.operationId, exists.error.code === 'missing'
        ? createDomainError('failed', { cause: exists.error }) : exists.error);
      if (!exists.value) return errorResult(context.operationId, createDomainError('missing'));
      const existing = await loadAggregate(intent.bookId, context);
      if (!existing.ok && existing.error.code === 'missing')
        return conflict('Previously observed Markdown disappeared before creation');
      return existing;
    };
    let loaded = beforePending ? okResult(context.operationId, beforePending.markdown) : await loadCreationNote(firstNote);
    const canInitialize = firstNote && !loaded.ok && loaded.error.code === 'missing';
    if (!loaded.ok && !(loaded.error.code === 'missing' && canInitialize)) return preparationFailure(loaded.error);
    if (loaded.ok && (loaded.value.duplicateIds.size || (newCreation && lookupUnit(loaded.value, id).count > 0))) {
      return conflict('creation Markdown identity changed');
    }
    if (annotation.projectionState === 'consistent') {
      if (!loaded.ok || targetMustBeUnique(loaded.value, id)) return conflict('consistent creation has no current owned Markdown proof');
      // Once consistent, existing excerpt and Note text belong to Markdown.
      const ownedUnit = lookupUnit(loaded.value, id).unit!;
      const checkedBook = await readDocument(intent.bookId, verifyContext);
      if (!checkedBook.ok) return checkedBook;
      if (!retainedIdentity(checkedBook.value, annotation) || !(await stableBinding()))
        return conflict('reused creation identity changed');
      const checkedMarkdown = await loadAggregate(intent.bookId, verifyContext);
      const checkedLookup = checkedMarkdown.ok ? lookupUnit(checkedMarkdown.value, id) : undefined;
      if (!checkedMarkdown.ok || checkedMarkdown.value.duplicateIds.size || checkedLookup?.count !== 1 ||
          !checkedLookup.unit || !sameSemanticUnit(ownedUnit, checkedLookup.unit)) {
        return conflict('reused creation Markdown proof changed');
      }
      const finalBook = await readDocument(intent.bookId, verifyContext);
      if (!finalBook.ok) return finalBook;
      if (!retainedIdentity(finalBook.value, annotation))
        return conflict('reused creation identity changed during proof');
      return okResult(context.operationId, {
        kind: 'annotation-created' as const, bookId: intent.bookId, annotationId: id,
        revision: finalBook.value.revision, entryHash: checkedLookup.unit.entryHash, reused: true
      });
    }
    const hash = preparedHash ?? await creationHash(document, annotation, binding.value, reused);
    if (!hash.ok) return preparationFailure(hash.error);
    const proof = (view: AggregateView) => {
      const found = lookupUnit(view, id);
      const unit = found.unit;
      if (view.duplicateIds.size || found.count !== 1 || !unit || !hash.value.acceptedEntryHashes.includes(unit.entryHash) ||
          unit.excerpt !== annotation.excerpt || noteValue(unit) !== null) return undefined;
      return unit;
    };
    if (loaded.ok && lookupUnit(loaded.value, id).count > 0 && !proof(loaded.value))
      return conflict('creation canonical Markdown proof changed');
    if (!beforePending && !(await stableBinding()))
      return conflict('creation binding changed before pending write');
    const fresh = beforePending
      ? okResult(context.operationId, beforePending.book)
      : await readDocument(intent.bookId, context);
    if (!fresh.ok) return fresh;
    if (!retainedIdentity(fresh.value, newCreation ? undefined : annotation))
      return conflict('creation identity changed before dispatch');
    document = fresh.value;
    if (newCreation) {
      if (document.revision !== intent.expectedRevision)
        return conflict('BookDocument revision changed before pending creation');
      const next = buildNextDocument(
        document,
        () => ({ ...document, annotations: [...document.annotations, annotation] }),
        annotation.createdAt
      );
      if (!next.ok) return errorResult(context.operationId, next.error);
      if (loaded.ok && allowOrdinary && dependencies.workspaceStore.commitOrdinaryHighlight && dependencies.bookNotes.planOrdinaryHighlightPatch) {
        const final = buildNextDocument(next.value, timestamp => ({
          ...next.value,
          annotations: next.value.annotations.map(item => item.annotationId === id
            ? { ...item, projectionState: 'consistent' as const, updatedAt: timestamp }
            : item)
        }), annotation.createdAt);
        if (!final.ok) return errorResult(context.operationId, final.error);
        const saved = await commitOrdinaryHighlight({
          kind: 'create', annotationId: id, entryHash: hash.value.currentEntryHash,
          before: document, pending: next.value, final: final.value
        }, creationCommand(next.value, annotation, true), context);
        if (!saved.ok) return saved;
        if (saved.value) {
          const { document: committed, patch } = saved.value;
          const cleanupWarning = ordinaryHighlightCleanupWarning(saved.value, 'saved');
          const outcome: AnnotationCreatedOutcome = {
            kind: 'annotation-created', bookId: intent.bookId, annotationId: id,
            revision: committed.revision, entryHash: hash.value.currentEntryHash, reused: false,
            ...(patch.placement ? { placement: patch.placement } : {}),
            ...(cleanupWarning ? { cleanupWarning } : {})
          };
          settledOrdinaryHighlights.add(outcome);
          return okResult(context.operationId, outcome);
        }
      }
      const replay = await noOrdinaryHighlightReplay(document, 'create', id, context);
      if (!replay.ok) return replay;
      const pending = await writeAndVerifyBook(next.value, document, context, 'pending highlight creation');
      if (!pending.ok) {
        const observed = await readDocument(intent.bookId, verifyContext);
        if (!observed.ok)
          return partial(context, 'pending creation write outcome could not be observed',
            { error: pending.error, readback: observed.error });
        if (!sameJsonValue(observed.value, document))
          return partial(context, 'pending creation write changed storage despite its error',
            { error: pending.error, observedRevision: observed.value.revision });
        return pending;
      }
      document = pending.value;
    } else {
      const replay = await noOrdinaryHighlightReplay(document, 'create', id, context);
      if (!replay.ok) return replay;
    }
    // Once pending is persisted, exceptions/cancellation describe partial progress, not an erased intent.
    try {
      if (context.signal.aborted) {
        return partial(context, 'highlight creation is pending after cancellation');
      }

      const phaseResult = await observe?.(context);
      if (phaseResult && !phaseResult.ok) {
        return partial(context, 'pending creation could not observe its owned Book and Markdown', phaseResult.error);
      }
      const atPatch = phaseResult?.value;
      loaded = atPatch
        ? okResult(context.operationId, atPatch.markdown)
        : await loadCreationNote(canInitialize);

      if (!loaded.ok && !(loaded.error.code === 'missing' && canInitialize)) {
        return partial(context, 'pending creation Markdown could not be loaded', loaded.error);
      }
      if (loaded.ok && (loaded.value.duplicateIds.size || (lookupUnit(loaded.value, id).count > 0 && !proof(loaded.value)))) {
        return conflict('pending creation Markdown was independently edited');
      }

      if (!atPatch && !(await stableBinding())) {
        return conflict('pending creation binding changed');
      }
      const identity = atPatch
        ? okResult(context.operationId, atPatch.book)
        : await readDocument(intent.bookId, context);
      if (!identity.ok) {
        return partial(context, 'pending creation identity read failed', identity.error);
      }
      if (!retainedIdentity(identity.value, annotation)) {
        return conflict('pending creation identity changed before Markdown patch');
      }
      document = identity.value;
      if (document.revision >= Number.MAX_SAFE_INTEGER) {
        return conflict('pending creation revision cannot advance');
      }

      // Only the original first materialization may treat a missing note as empty.
      const allowMissingFile = canInitialize && !loaded.ok && loaded.error.code === 'missing';
      if (!atPatch) {
        loaded = await loadCreationNote(allowMissingFile);
        if (!loaded.ok && !(allowMissingFile && loaded.error.code === 'missing')) {
          return partial(context, 'pending creation Markdown disappeared before patch dispatch', loaded.error);
        }
        if (loaded.ok && (loaded.value.duplicateIds.size || (lookupUnit(loaded.value, id).count > 0 && !proof(loaded.value)))) {
          return conflict('pending creation Markdown proof changed before patch dispatch');
        }
      }

      let finalPhase: MutationView | null | undefined;
      let placement: BookNotePlacementV3 | undefined;
      let unit = loaded.ok ? proof(loaded.value) : undefined;
      if (!unit) {
        if (context.signal.aborted) {
          return partial(context, 'creation remains pending before Markdown dispatch');
        }
        let patched: unknown;
        try {
          patched = await dependencies.bookNotes.patch(
            creationCommand(document, annotation, !allowMissingFile || loaded.ok),
            context,
          );
        } catch (cause) {
          patched = errorResult(
            context.operationId,
            createDomainError('failed', { cause, message: 'creation Markdown patch threw' }),
          );
        }

        const readbackPhase = await observe?.(verifyContext);
        finalPhase = readbackPhase?.ok ? readbackPhase.value : undefined;
        const observed = readbackPhase && !readbackPhase.ok ? readbackPhase
          : finalPhase ? okResult(context.operationId, finalPhase.markdown) : await loadAggregate(intent.bookId, verifyContext);

        const observedUnit = observed.ok ? proof(observed.value) : undefined;
        const nonTarget = observed.ok && (
          loaded.ok
            ? sameNonTargetUnits(loaded.value.aggregate, observed.value.aggregate, id)
            : observed.value.aggregate.units.length === 1
        );
        if (
          !isResult(patched) ||
          !patched.ok ||
          !validPatchReceipt(patched.value, {
            bookId: intent.bookId,
            annotationId: id,
            operation: 'create-unit',
            previousEntryHash: null,
          }) ||
          patched.value.entryHash !== hash.value.currentEntryHash
        ) {
          return partial(context, 'creation patch error requires inspection of actual Markdown', {
            patch: patched,
            observedCommitted: !!observedUnit && nonTarget,
            readback: observed.ok ? aggregateReadbackDetail(observed.value.aggregate) : observed.error,
          });
        }
        if (!observedUnit || !nonTarget) {
          return partial(
            context,
            'creation Markdown readback did not prove a targeted canonical unit',
            aggregateResultReadbackDetail(observed),
          );
        }
        // The independent readback above proves the patch and non-target units.
        // Only now can a newly materialized paired note be observed jointly.
        if (!atPatch && dependencies.bookNotes.loadPairedReadback) {
          observe = mutationObserver(intent.bookId, binding.value, 'loadPairedReadback');
        }
        placement = patched.value.placement;
        unit = observedUnit;
      }

      if (!finalPhase) {
        const proofPhase = await observe?.(verifyContext);
        if (proofPhase && !proofPhase.ok) {
          return partial(context, 'creation Markdown proof changed before finalization', proofPhase.error);
        }
        finalPhase = proofPhase?.value;
      }
      if (!finalPhase && !(await stableBinding())) {
        return partial(context, 'creation Markdown exists but its binding changed');
      }
      const finalProof = finalPhase
        ? okResult(context.operationId, finalPhase.markdown)
        : await loadAggregate(intent.bookId, verifyContext);
      if (!finalProof.ok || !proof(finalProof.value) || !sameSemanticUnit(unit, proof(finalProof.value)!)) {
        return partial(
          context,
          'creation Markdown proof changed before finalization',
          aggregateResultReadbackDetail(finalProof),
        );
      }

      // Finalize from the latest complete snapshot, not the pre-patch Book.
      // For paired ownership the final Markdown read follows the Book sample.
      // Preserve unrelated edits made during that read before constructing the write.
      const latest = finalPhase && atPatch
        ? okResult(context.operationId, finalPhase.book)
        : await readDocument(intent.bookId, verifyContext);
      if (!latest.ok) {
        return partial(context, 'creation finalization read failed', latest.error);
      }
      if (!retainedIdentity(latest.value, annotation)) {
        return partial(context, 'creation retained identity changed before finalization');
      }
      const next = buildNextDocument(
        latest.value,
        timestamp => ({
          ...latest.value,
          annotations: latest.value.annotations.map(item =>
            item.annotationId === id ? { ...item, projectionState: 'consistent' as const, updatedAt: timestamp } : item,
          ),
        }),
        annotation.createdAt,
      );
      if (!next.ok) return partial(context, 'creation cannot finalize', next.error);

      const finalized = await writeAndVerifyBook(
        next.value,
        latest.value,
        verifyContext,
        'highlight creation finalization',
      );
      if (!finalized.ok) {
        const observed = await readDocument(intent.bookId, verifyContext);
        return partial(context, 'creation finalization requires inspection or retry', {
          error: finalized.error,
          observedCommitted: observed.ok && sameJsonValue(observed.value, next.value),
          readback: observed.ok ? { revision: observed.value.revision } : observed.error,
        });
      }

      const committedPhase = await observe?.(verifyContext);
      if (committedPhase && !committedPhase.ok) {
        return partial(context, 'creation finalized but its joint projection proof failed', {
          committedRevision: finalized.value.revision,
          annotationId: id,
          cause: committedPhase.error,
        });
      }
      const committed = committedPhase?.value;
      const committedProof = committed
        ? okResult(context.operationId, committed.markdown)
        : await loadAggregate(intent.bookId, verifyContext);
      const finalBinding = (committed && atPatch) || await stableBinding();
      // The joint observation ends in Markdown I/O; require one trailing complete Book read.
      const finalDocument = await readDocument(intent.bookId, verifyContext);
      const consistent = finalized.value.annotations.find(item => item.annotationId === id)!;
      if (
        !committedProof.ok ||
        !proof(committedProof.value) ||
        !finalBinding ||
        !finalDocument.ok ||
        (committed && !retainedIdentity(committed.book, consistent)) ||
        !retainedIdentity(finalDocument.value, consistent)
      ) {
        return partial(context, 'creation finalized but its current projection proof changed', {
          committedRevision: finalized.value.revision,
          annotationId: id,
        });
      }

      return okResult(context.operationId, {
        kind: 'annotation-created',
        bookId: intent.bookId,
        annotationId: id,
        revision: finalDocument.value.revision,
        entryHash: unit.entryHash,
        reused,
        ...(placement ? { placement } : {}),
      });
    } catch (cause) {
      return partial(context, 'highlight creation remains pending or committed after an exception', cause);
    }
  }

  async function discoverHighlight(bookId: BookId, context: OperationContext):
    Promise<Result<{ kind: "create" | "remove"; annotationId: string } | null>> {
    const store = dependencies.workspaceStore;
    const { operationId } = context;
    const known = unresolvedOrdinaryHighlights.get(bookId);
    if (!store.outstandingBookHighlight) {
      // Adapters with no transactional writer cannot leave this form of evidence.
      return known || store.commitOrdinaryHighlight
        ? errorResult(operationId, createDomainError("unsupported", { message: "Highlight discovery is unavailable" }))
        : okResult(operationId, null);
    }
    try {
      const duty = await store.outstandingBookHighlight(bookId, context);
      if (context.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
      if (!isResult(duty) || duty.operationId !== operationId || (duty.ok && duty.value !== null &&
          (!isStableId(duty.value?.annotationId) || (duty.value.kind !== "create" && duty.value.kind !== "remove")))) {
        return errorResult(operationId, securityRejected("Invalid retained highlight discovery result"));
      }
      if (!duty.ok) return duty;
      if (duty.value) {
        if (known && (known.kind !== duty.value.kind || known.annotationId !== duty.value.annotationId)) {
          return errorResult(operationId, createDomainError("partial", {
            message: "A different highlight transaction was observed", userAction: "resolve",
          }));
        }
        // Once observed, disappearing evidence cannot authorize a legacy repair,
        // even on the next command or a second explicit reconciliation attempt.
        unresolvedOrdinaryHighlights.set(bookId, { ...duty.value });
      }
      return okResult(operationId, duty.value ?? known ?? null);
    } catch (cause) {
      return errorResult(operationId, createDomainError("partial", {
        message: "Could not inspect retained highlights", userAction: "resolve", cause,
      }));
    }
  }

  // Run inside the per-book queue, before opening a new business write scope.
  // A terminal records an already verified historical pair. A later command
  // must never advance a pending Book or replay Markdown on its own.
  async function guardBookMutation(bookId: BookId, context: OperationContext): Promise<DomainError | undefined> {
    const store = dependencies.workspaceStore;
    const duty = await discoverHighlight(bookId, context);
    if (!duty.ok) return duty.error;
    if (duty.value === null) return undefined;
    const blocked = () => createDomainError("partial", { userAction: "resolve",
      message: "An interrupted highlight requires explicit reconciliation before editing this book" });
    if (!store.inspectOrdinaryHighlight) return blocked();
    const book = await readDocument(bookId, context);
    if (!book.ok) return book.error;
    const scope = store.beginBookWorkingCopyScope?.(bookId, context);
    if (!scope?.context) { scope?.end(); return blocked(); }
    try {
      const { kind, annotationId } = duty.value;
      const result = await store.inspectOrdinaryHighlight(book.value, kind, annotationId, scope.context, "terminal-only");
      if (context.signal.aborted) return createDomainError("cancelled");
      if (!isResult(result) || result.operationId !== context.operationId) return blocked();
      if (!result.ok) return result.error;
      if (result.value !== "finalized") return blocked();
      const uncertain = unresolvedOrdinaryHighlights.get(bookId);
      if (uncertain?.kind === kind && uncertain.annotationId === annotationId) unresolvedOrdinaryHighlights.delete(bookId);
      return undefined;
    } finally {
      scope.end();
    }
  }

  async function withNoteMutation<
    T extends KnowledgeSettlement | readonly KnowledgeSettlement[],
  >(
    bookId: BookId,
    context: OperationContext,
    run: (operation: OperationContext) => Promise<Result<T>>,
    cleanup?: KnowledgeCleanup,
    completed: readonly BufferedWork[] = [],
    reconciliation = false,
  ): Promise<Result<T>> {
    const tracked = completed.filter(
      (work): work is Extract<BufferedWork, { kind: 'knowledge' }> =>
        work.kind === 'knowledge',
    );
    const stateOnly = completed.length > 0 && tracked.length === 0;
    if (!reconciliation && !stateOnly) {
      const blocked = await guardBookMutation(bookId, context);
      if (blocked) return errorResult(context.operationId, blocked);
    }
    const previousRunning = runningKnowledge.get(bookId);
    const previousOwnedVersion = ownedCommits.get(bookId)?.version;
    const scope = dependencies.workspaceStore.beginBookWorkingCopyScope?.(
      bookId,
      context,
      cleanup?.owner,
    );
    if (
      dependencies.workspaceStore.beginBookWorkingCopyScope &&
      !scope
    ) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'Knowledge working-copy ownership is unavailable',
        }),
      );
    }

    if (scope && cleanup) cleanup.owner = scope.owner;
    // Every phase, including a resumed operation, runs with the newly issued Book authority.
    const operation = scope?.context ?? context;
    for (const work of tracked) {
      work.effects.entered = true;
      work.effects.independentState = false;
    }
    if (tracked.length) runningKnowledge.set(bookId, tracked);
    mutationDepths.set(bookId, (mutationDepths.get(bookId) ?? 0) + 1);

    let end: Unsubscribe | undefined;
    let businessSettled = false;
    try {
      // Position saves share the queue and Book scope, but do not write notes.
      // An empty note mutation would defer external events and trigger a fresh
      // ownership lookup on every page turn when its subscription is released.
      if (!stateOnly) {
        end = dependencies.bookNotes?.beginMutation?.(bookId, operation, scope?.owner);
      }

      const result = await run(operation);
      if (!result.ok) return result;

      for (const work of completed) cleanup?.pending.delete(work);
      // A successful member does not settle a failed sibling’s shared preimages.
      if (cleanup?.pending.size) return result;

      const values: readonly KnowledgeSettlement[] = Array.isArray(result.value)
        ? result.value
        : [result.value as KnowledgeSettlement];
      if (
        values.every(
          (value) =>
            value.kind === 'committed' ||
            value.kind === 'committed-cleanup-pending',
        )
      ) {
        return result;
      }
      // The optimized port already proved and retired this pair; no new cleanup authority.
      if (values.length === 1 && settledOrdinaryHighlights.has(values[0])) {
        businessSettled = true;
        return result;
      }

      const settled = bookArtifactFollowThrough(operation);
      const owned = ownedCommits.get(bookId);
      const wroteBook =
        owned !== undefined && owned.version !== previousOwnedVersion;
      const wroteNote = values.some(
        (value) =>
          value.kind === 'note-updated' || value.kind === 'note-removed',
      );
      // Observation alone, including a tombstone beside a restored orphan, gives no cleanup authority.
      if (!wroteBook && !wroteNote && !cleanup?.owner) {
        return result;
      }

      let committed = wroteBook ? owned?.document : undefined;
      const hasRetirement =
        !!dependencies.workspaceStore.retireBookWorkingCopies ||
        !!dependencies.bookNotes?.finishMutation;
      if (!committed && hasRetirement) {
        const read = await readDocument(bookId, settled);
        if (!read.ok) {
          return partial(
            context,
            'Saved knowledge scope could not be rechecked before retirement',
            read.error,
          );
        }
        committed = read.value;
      }

      const colorProof = values.find(
        (value): value is ColorUpdatedOutcome =>
          value.kind === 'color-updated' && !!value.noteHash,
      );

      let warning: DomainError | undefined;
      try {
        // A Book receipt is not authority to delete recovery bytes. After Stop only observe.
        const retired = committed && !operation.signal.aborted
          ? await dependencies.workspaceStore.retireBookWorkingCopies?.(bookId, committed, operation, scope?.owner)
          : undefined;
        if (colorProof && !operation.signal.aborted && retired?.ok
          && isJsonObject(retired.value.cleanup) && retired.value.cleanup.bindingUnverified === true) {
          return partial(context, 'Color target ownership changed during working-copy settlement', retired.value.cleanup);
        }
        if (retired && (!retired.ok || isJsonObject(retired.value.cleanup) && retired.value.cleanup.status === 'retained')) {
          warning = createDomainError('partial', { message: 'Knowledge was saved; JSON working copies were retained' });
        }
        const finished = !operation.signal.aborted
          ? await dependencies.bookNotes?.finishMutation?.(bookId, operation, scope?.owner)
          : undefined;
        if (finished && !finished.ok) {
          warning = createDomainError('partial', { message: 'Knowledge was saved; note recovery artifacts were retained' });
        }
        if (operation.signal.aborted && hasRetirement) warning ??= createDomainError('partial', {
          message: 'Knowledge was saved; working-copy retirement stopped on cancellation',
        });
      } catch {
        warning = createDomainError('partial', {
          message:
            'Knowledge was saved; working-copy retirement could not be confirmed',
        });
      }

      // A changed authority is partial business settlement, not a cleanup warning.
      if (colorProof?.noteHash && committed && dependencies.vaultAdapter) {
        try {
          const path = locationPaths.v3VaultPath(committed.note.path);
          if (typeof path !== 'string') {
            return partial(
              context,
              'Color target Markdown path changed during settlement',
              path,
            );
          }
          const note = await dependencies.vaultAdapter.read(path, settled);
          if (!note.ok) {
            return partial(
              context,
              'Color target Markdown could not be read during working-copy settlement',
              note.error,
            );
          }
          const noteHash = await projectionNoteHash(note.value);
          if (noteHash !== colorProof.noteHash) {
            // Recheck the unchanged target before using new bytes as coverage.
            const fresh = await queryProjection(bookId, settled);
            const target = fresh.ok ? fresh.value.entries.find(entry => entry.annotationId === colorProof.annotationId) : undefined;
            if (!fresh.ok || !fresh.value.coverage || !sameJsonValue(fresh.value.book, committed)
              || target?.state !== 'consistent' || target.entryHash !== colorProof.entryHash) {
              return partial(context, 'Color target Markdown changed during working-copy settlement', fresh.ok ? undefined : fresh.error);
            }
            colorProof.noteHash = fresh.value.coverage.noteHash;
          }
        } catch (error) {
          return partial(
            context,
            'Color target Markdown verification failed during settlement',
            error,
          );
        }
      }

      if (committed && (hasRetirement || colorProof)) {
        const read = await readDocument(bookId, settled);
        if (!read.ok || !sameJsonValue(read.value, committed)) {
          return partial(
            context,
            'Knowledge changed during working-copy settlement',
            read,
          );
        }
        if (
          values.some(
            (value) =>
              value.kind === 'bookmark-added' ||
              value.kind === 'bookmark-removed',
          )
        ) {
          const bookmarkProof = await bookmarkSourceBytes(committed, settled);
          if (!bookmarkProof.ok) {
            return partial(
              context,
              'Bookmark source changed during working-copy settlement',
              bookmarkProof.error,
            );
          }
        }

        const targets = values.filter(value => ['annotation-created', 'note-updated', 'note-removed', 'annotation-removed'].includes(value.kind));
        if (targets.length) {
          const aggregate = await loadAggregate(bookId, settled);
          if (!aggregate.ok || aggregate.value.duplicateIds.size || targets.some(value => {
            if (!('annotationId' in value) || typeof value.annotationId !== 'string') return true;
            const unit = lookupUnit(aggregate.value, value.annotationId);
            if (value.kind === 'annotation-removed') return unit.count !== 0;
            return !('entryHash' in value) || unit.count !== 1 || unit.unit?.entryHash !== value.entryHash;
          })) return partial(context, 'Knowledge Markdown proof changed during working-copy settlement', aggregate);
        }
      }

      businessSettled = true;
      if (!warning) return result;
      const warned = Array.isArray(result.value)
        ? values.map((value) => ({ ...value, cleanupWarning: warning }))
        : { ...result.value, cleanupWarning: warning };
      return okResult(context.operationId, warned as T);
    } finally {
      const current = ownedCommits.get(bookId);
      if (
        !businessSettled &&
        current &&
        current.version !== previousOwnedVersion
      ) {
        // A Book-only receipt does not authorize rebasing a subsequent paired color operation.
        for (const lineage of lineages.get(bookId) ?? []) {
          if (
            lineage.onlyColors &&
            sameJsonValue(lineage.current, current.document)
          ) {
            lineage.onlyColors = false;
          }
        }
      }
      if (tracked.length) {
        if (previousRunning === undefined) runningKnowledge.delete(bookId);
        else runningKnowledge.set(bookId, previousRunning);
      }
      const depth = (mutationDepths.get(bookId) ?? 1) - 1;
      if (depth) mutationDepths.set(bookId, depth);
      else mutationDepths.delete(bookId);
      trimOwnedCommits();
      try {
        end?.();
      } finally {
        scope?.end();
      }
      if (
        cleanup &&
        cleanup.pending.size === 0 &&
        knowledgeCleanups.get(bookId) === cleanup
      ) {
        knowledgeCleanups.delete(bookId);
      }
    }
  }

  async function createHighlightCohort(
    intents: readonly CreateHighlightIntent[],
    context: OperationContext,
  ): Promise<Result<readonly BufferedReaderWriteOutcome[]>> {
    const conflict = (
      message: string,
    ): Result<readonly BufferedReaderWriteOutcome[]> =>
      errorResult(context.operationId, createDomainError('conflict', { message }));

    if (!dependencies.bookNotes?.patchCreateBatch) {
      return errorResult(
        context.operationId,
        createDomainError('unsupported', {
          message: 'Owned multi-unit note creation is unavailable',
        }),
      );
    }

    const originalResult = await readDocument(intents[0].bookId, context);
    if (!originalResult.ok) return originalResult;
    const original = originalResult.value;

    if (
      original.annotations.some(
        (annotation) => annotation.projectionState === 'pending',
      ) ||
      original.tombstones?.some((tombstone) => tombstone.status === 'pending')
    ) {
      return conflict('Unknown unfinished lifecycle is outside this creation cohort');
    }

    const annotations: AnnotationV3[] = [];
    const timestamp = currentTimestamp(original);
    if (!timestamp.ok) return timestamp;

    if (original.revision > Number.MAX_SAFE_INTEGER - 2) {
      return conflict('Creation cohort has insufficient revision capacity');
    }

    for (const intent of intents) {
      const replay = await noOrdinaryHighlightReplay(
        original,
        'create',
        intent.annotationId,
        context,
      );
      if (!replay.ok) return replay;

      if (
        intent.bookId !== original.bookId ||
        intent.expectedRevision !== original.revision ||
        !sameJsonValue(intent.expectedSource, original.source) ||
        original.annotations.some(
          (annotation) => annotation.annotationId === intent.annotationId,
        ) ||
        original.tombstones?.some(
          (tombstone) => tombstone.annotationId === intent.annotationId,
        ) ||
        annotations.some(
          (annotation) => annotation.annotationId === intent.annotationId,
        )
      ) {
        return conflict('Creation cohort prestate or identity changed');
      }

      const selector = selectorConflict(
        {
          ...original,
          annotations: [...original.annotations, ...annotations],
        },
        intent,
      );
      if (!selector.ok) return errorResult(context.operationId, selector.error);
      if (selector.value) {
        return conflict('An existing selector requires single-item observation');
      }

      const encoded = encodeEpubLocatorV3(intent.locator);
      if (!encoded.ok) {
        return errorResult(
          context.operationId,
          invalidInput('Invalid cohort locator', encoded.issues),
        );
      }

      annotations.push({
        annotationId: intent.annotationId,
        type: 'highlight',
        color: intent.color ?? DEFAULT_HIGHLIGHT_COLOR,
        locator: encoded.value,
        sectionPath: [...intent.sectionPath],
        excerpt: intent.locator.payload.quote.exact,
        projectionState: 'pending',
        createdAt: timestamp.value,
        updatedAt: timestamp.value,
      });
    }

    const binding = await creationBinding(original, context);
    if (!binding.ok) return binding;

    const initial = await loadAggregate(original.bookId, context);
    const virgin = original.annotations.length === 0 && !initial.ok && initial.error.code === 'missing';
    if (!initial.ok && !virgin) return initial;
    if (initial.ok && (
      initial.value.duplicateIds.size ||
      annotations.some(annotation => lookupUnit(initial.value, annotation.annotationId).count)
    )) {
      return conflict('Creation cohort Markdown identities are occupied');
    }

    const hashes = new Map<string, string>();
    for (const annotation of annotations) {
      const hash = await creationHash(original, annotation, binding.value, false);
      if (!hash.ok) return hash;
      hashes.set(annotation.annotationId, hash.value.currentEntryHash);
    }

    const constructionSnapshot = await readDocument(original.bookId, context);
    if (!constructionSnapshot.ok) return constructionSnapshot;
    if (!sameJsonValue(constructionSnapshot.value, original)) {
      return conflict('Creation cohort construction snapshot changed');
    }

    const next = buildNextDocument(original, () => ({
      ...original,
      annotations: [...original.annotations, ...annotations],
    }));
    if (!next.ok) return next;

    const pending = await writeAndVerifyBook(
      next.value,
      original,
      context,
      'pending highlight cohort',
    );
    if (!pending.ok) {
      return partial(
        context,
        'Creation cohort pending publication requires inspection',
        pending.error,
      );
    }

    const verification = bookArtifactFollowThrough(context);
    const owns = (view: AggregateView): boolean => {
      if (view.duplicateIds.size) return false;
      return annotations.every(annotation => {
        const { count, unit } = lookupUnit(view, annotation.annotationId);
        return count === 1 && !!unit &&
          unit.entryHash === hashes.get(annotation.annotationId) &&
          unit.excerpt === annotation.excerpt && noteValue(unit) === null;
      });
    };

    if (context.signal.aborted) {
      return partial(context, 'Creation cohort remains pending after cancellation');
    }

    const beforePatch = await loadAggregate(original.bookId, context);
    if (!beforePatch.ok) {
      if (!(virgin && beforePatch.error.code === 'missing')) {
        return partial(context, 'Creation cohort note changed before activation', beforePatch);
      }
    } else if (
      beforePatch.value.duplicateIds.size || annotations.some(annotation =>
        lookupUnit(beforePatch.value, annotation.annotationId).count,
      )
    ) {
      return partial(context, 'Creation cohort note changed before activation', beforePatch);
    }

    const patched = await dependencies.bookNotes.patchCreateBatch(
      annotations.map((annotation) =>
        creationCommand(pending.value, annotation, !virgin || beforePatch.ok),
      ),
      context,
    );
    if (!patched.ok) {
      return partial(
        context,
        'Creation cohort note activation requires inspection',
        patched.error,
      );
    }

    const receipts = patched.value;
    const invalidReceipts = () => partial(context, 'Creation cohort returned invalid individual receipts', receipts);
    if (receipts.length !== annotations.length) return invalidReceipts();
    for (const annotation of annotations) {
      const matches = receipts.filter(receipt => receipt.annotationId === annotation.annotationId);
      if (matches.length !== 1 || !validPatchReceipt(matches[0], {
        bookId: original.bookId,
        annotationId: annotation.annotationId,
        operation: 'create-unit',
        previousEntryHash: null,
      }) || matches[0].entryHash !== hashes.get(annotation.annotationId)) {
        return invalidReceipts();
      }
    }

    const afterPatch = await loadAggregate(original.bookId, verification);
    if (!afterPatch.ok || !owns(afterPatch.value)) {
      return partial(
        context,
        'Creation cohort Markdown readback did not prove all members',
        afterPatch,
      );
    }

    const ids = new Set(annotations.map(annotation => annotation.annotationId));
    if (initial.ok) {
      const oldUnits = initial.value.aggregate.units;
      const newUnits = afterPatch.value.aggregate.units;
      if (
        oldUnits.length !== newUnits.length - annotations.length ||
        oldUnits.some(
          (oldUnit) =>
            !newUnits.some((newUnit) => sameSemanticUnit(oldUnit, newUnit)),
        )
      ) {
        return partial(
          context,
          'Creation cohort changed non-target Markdown units',
        );
      }
    }

    const current = await readDocument(original.bookId, verification);
    if (!current.ok) {
      return partial(
        context,
        'Creation cohort finalization read failed',
        current.error,
      );
    }
    if (!sameJsonValue(current.value, pending.value)) {
      return partial(
        context,
        'Creation cohort pending ownership changed before finalization',
      );
    }

    const finished = buildNextDocument(current.value, (time) => ({
      ...current.value,
      annotations: current.value.annotations.map((annotation) =>
        ids.has(annotation.annotationId)
          ? {
              ...annotation,
              projectionState: 'consistent' as const,
              updatedAt: time,
            }
          : annotation,
      ),
    }));
    if (!finished.ok) {
      return partial(context, 'Creation cohort cannot finalize', finished.error);
    }

    const finalized = await writeAndVerifyBook(
      finished.value,
      current.value,
      verification,
      'highlight cohort finalization',
    );
    if (!finalized.ok) {
      return partial(
        context,
        'Creation cohort finalization requires inspection',
        finalized.error,
      );
    }

    const finalProof = await loadAggregate(original.bookId, verification);
    const finalBinding = await creationBinding(finalized.value, verification);
    const finalBook = await readDocument(original.bookId, verification);
    if (
      !finalProof.ok ||
      !owns(finalProof.value) ||
      !finalBinding.ok ||
      !sameJsonValue(finalBinding.value as unknown as JsonValue, binding.value as unknown as JsonValue) ||
      !finalBook.ok ||
      !sameJsonValue(finalBook.value, finalized.value)
    ) {
      return partial(context, 'Creation cohort final proof changed');
    }

    return okResult(
      context.operationId,
      annotations.map((annotation) => {
        return {
          kind: 'annotation-created' as const,
          bookId: original.bookId,
          annotationId: annotation.annotationId,
          revision: finalized.value.revision,
          entryHash: hashes.get(annotation.annotationId)!,
          reused: false,
          ...(receipts.find(receipt => receipt.annotationId === annotation.annotationId)?.placement
          ? { placement: receipts.find(receipt => receipt.annotationId === annotation.annotationId)!.placement }
          : {}),
        };
      }),
    );
  }

  async function colorCohort(
    intents: readonly SetColorIntent[],
    sequences: readonly number[],
    context: OperationContext,
  ): Promise<Result<readonly BufferedReaderWriteOutcome[]>> {
    const documentResult = await readDocument(intents[0].bookId, context);
    if (!documentResult.ok) return documentResult;
    const document = documentResult.value;

    for (const intent of intents) {
      if (
        intent.expectedRevision !== document.revision ||
        intent.bookId !== document.bookId ||
        document.tombstones?.some(
          (tombstone) => tombstone.annotationId === intent.annotationId,
        ) ||
        !document.annotations.some(
          (annotation) =>
            annotation.annotationId === intent.annotationId &&
            annotation.projectionState === 'consistent',
        )
      ) {
        return errorResult(
          context.operationId,
          createDomainError('conflict', {
            message: 'Color cohort prestate changed',
          }),
        );
      }
    }

    // Coalescing is safe only after each original intent has passed its own prestate check.
    const winnerById = new Map<string, number>();
    intents.forEach((intent, index) => {
      winnerById.set(intent.annotationId, index);
    });

    const next = buildNextDocument(document, (time) => ({
      ...document,
      annotations: document.annotations.map((annotation) => {
        const winner = winnerById.get(annotation.annotationId);
        if (winner === undefined) return annotation;
        return {
          ...annotation,
          color: intents[winner].color,
          updatedAt: time,
        };
      }),
    }));
    if (!next.ok) return next;

    const committed = await writeAndVerifyBook(
      next.value,
      document,
      context,
      'color cohort',
      { onlyColor: true },
    );
    if (!committed.ok) return committed;

    return okResult(
      context.operationId,
      intents.map((intent, index) => {
        const winner = winnerById.get(intent.annotationId)!;
        if (winner !== index) {
          return {
            kind: 'superseded' as const,
            bookId: intent.bookId,
            sequence: sequences[index],
            supersededBy: sequences[winner],
          };
        }
        return {
          kind: 'color-updated' as const,
          bookId: intent.bookId,
          annotationId: intent.annotationId,
          revision: committed.value.revision,
          color: intent.color,
        };
      }),
    );
  }

  function unknownBookResponsibility(document: BookDocumentV3): boolean {
    const bookId = document.bookId;
    if (hasBookUncertainty(bookId)) return true;
    if ([...knowledgeWork].some(work => work.intent.bookId === bookId && work.effects.bookWrite === 'uncertain')) return true;
    if (document.tombstones?.some(tombstone => tombstone.status === 'pending')) return true;

    for (const annotation of document.annotations) {
      if (annotation.projectionState !== 'pending') continue;
      const owned = [...knowledgeWork].some(work =>
        work.intent.kind === 'create-highlight' &&
        work.intent.bookId === bookId &&
        work.intent.annotationId === annotation.annotationId &&
        work.effects.knownPendingCreation &&
        work.effects.bookWrite !== 'uncertain' &&
        work.lineage?.current.annotations.some(candidate =>
          candidate.annotationId === annotation.annotationId && sameJsonValue(annotation, candidate),
        ),
      );
      if (!owned) return true;
    }
    return false;
  }

  async function inspectKnowledgeFailure(
    items: readonly BufferedWrite<BufferedWork>[],
    context: OperationContext,
  ): Promise<void> {
    const works = items.map(item => item.payload).filter(
      (work): work is Extract<BufferedWork, { kind: 'knowledge' }> => work.kind === 'knowledge',
    );
    if (!works.length) return;
    for (const work of works) work.effects.independentState = false;

    try {
      const fresh = await readDocument(items[0].bookId, {
        ...context,
        signal: new AbortController().signal,
      });
      if (!fresh.ok || unknownBookResponsibility(fresh.value)) return;
      for (const work of works) {
        const authority = work.authority;
        work.effects.independentState = !!(
          work.effects.bookWrite !== 'uncertain' && authority &&
          authority.bookId === fresh.value.bookId &&
          authority.createdAt === fresh.value.createdAt &&
          sameJsonValue(authority.source, fresh.value.source)
        );
      }
    } catch { /* Unknown inspection retains the dependency, regardless of the original error. */ }
  }

  function hasColorPrestate(work: BufferedWork): boolean {
    return (
      work.kind === 'knowledge' &&
      work.intent.kind === 'set-color' &&
      work.intent.expectedEntryHash !== undefined
    );
  }

  async function executeBuffered(
    items: readonly BufferedWrite<BufferedWork>[],
  ): Promise<readonly Result<BufferedReaderWriteOutcome>[]> {
    const outcomes: Result<BufferedReaderWriteOutcome>[] = [];
    const earlierFailures: BufferedWrite<BufferedWork>[] = [];
    let start = 0;

    while (start < items.length) {
      if (disposed) {
        for (const item of items.slice(start)) {
          outcomes.push(errorResult(item.context.operationId, createDomainError('cancelled')));
        }
        break;
      }

      const first = items[start];
      const strictColor = hasColorPrestate(first.payload);
      const firstChapterOnly = chapterOnlyStateWork(first.payload);
      let end = start + 1;

      // A captured color hash and a legacy chapter-only state command each retain their own preconditions.
      if (!strictColor) {
        while (end < items.length) {
          const candidate = items[end];
          if (
            candidate.kind !== first.kind ||
            candidate.payload.maintenance !== first.payload.maintenance ||
            hasColorPrestate(candidate.payload) ||
            chapterOnlyStateWork(candidate.payload) !== firstChapterOnly
          ) {
            break;
          }
          end += 1;
        }
      }

      const group = items.slice(start, end);
      const active = group.filter(item => !item.context.signal.aborted);
      const blocker = earlierFailures.find(failed =>
        failureBlocksState(failed.payload, first.kind),
      );

      let result: Result<readonly BufferedReaderWriteOutcome[]>;

      if (blocker !== undefined) {
        result = errorResult(
          first.context.operationId,
          createDomainError('conflict', {
            message: 'Earlier cohort still affects this work; it was not dispatched',
          }),
        );
      } else if (active.length === 0) {
        result = errorResult(
          first.context.operationId,
          createDomainError('cancelled'),
        );
      } else {
        const context: OperationContext = {
          ...active[0].context,
          signal: new AbortController().signal,
        };
        const cleanup =
          first.kind === 'reading-state'
            ? undefined
            : knowledgeCleanups.get(first.bookId) ?? {
                pending: new Set<BufferedWork>(),
              };

        if (cleanup) {
          knowledgeCleanups.set(first.bookId, cleanup);
          for (const item of active) {
            if (item.payload.kind === 'knowledge') {
              item.payload.cleanup = cleanup;
              cleanup.pending.add(item.payload);
            }
          }
        }

        result = await enqueue(
          first.bookId,
          context,
          async () => {
            const settled = await withNoteMutation<
              readonly BufferedReaderWriteOutcome[]
            >(
              first.bookId,
              context,
              async mutationContext => {
                if (first.kind === 'reading-state') {
                  const values: BufferedReaderWriteOutcome[] = [];

                  for (const item of active) {
                    const work = item.payload;
                    if (work.kind !== 'state') {
                      return errorResult(
                        mutationContext.operationId,
                        invalidInput('Mixed buffered state group'),
                      );
                    }

                    let payload = work.payload;
                    if (work.lineage) {
                      // Preserve a failed authority read instead of inventing a revision conflict.
                      const loaded = await shared.loadReadingState(
                        work.bookId,
                        mutationContext,
                      );
                      if (!loaded.ok) return loaded;
                      if (!sameJsonValue(loaded.value, work.lineage.current)) {
                        return errorResult(
                          mutationContext.operationId,
                          createDomainError('conflict', {
                            message: 'Buffered state baseline was independently changed',
                          }),
                        );
                      }
                      payload = {
                        ...payload,
                        expectedRevision: work.lineage.current.revision,
                        expectedSnapshot: work.lineage.current,
                      };
                    }

                    const saved = await saveState(
                      work.bookId,
                      payload,
                      mutationContext,
                    );
                    if (!saved.ok) return saved;
                    values.push(saved.value);
                  }

                  return okResult(mutationContext.operationId, values);
                }

                if (
                  strictColor &&
                  first.payload.kind === 'knowledge' &&
                  first.payload.intent.kind === 'set-color'
                ) {
                  const colored = await setColor(
                    first.payload.intent,
                    mutationContext,
                    undefined,
                    first.payload.lineage,
                  );
                  return colored.ok
                    ? okResult(mutationContext.operationId, [colored.value])
                    : colored;
                }

                const current = await readDocument(first.bookId, mutationContext);
                if (!current.ok) return current;

                const intents: (CreateHighlightIntent | SetColorIntent)[] = [];
                for (const item of active) {
                  const work = item.payload;
                  if (work.kind !== 'knowledge') {
                    return errorResult(
                      mutationContext.operationId,
                      invalidInput('Mixed buffered knowledge group'),
                    );
                  }

                  if (
                    !work.lineage &&
                    work.intent.expectedRevision === current.value.revision
                  ) {
                    work.lineage = acquireBookLineage(first.bookId, current.value);
                  }

                  if (
                    work.lineage &&
                    !sameJsonValue(current.value, work.lineage.current)
                  ) {
                    return errorResult(
                      mutationContext.operationId,
                      createDomainError('conflict', {
                        message: 'Buffered knowledge baseline was independently changed',
                      }),
                    );
                  }

                  intents.push(
                    work.lineage
                      ? { ...work.intent, expectedRevision: current.value.revision }
                      : work.intent,
                  );
                }

                if (first.kind === 'create-highlight') {
                  const creates = intents as CreateHighlightIntent[];
                  const single = creates.length === 1;
                  if (single || creates.some(intent =>
                    current.value.annotations.some(
                      annotation => annotation.annotationId === intent.annotationId,
                    ),
                  )) {
                    // Explicit retries must still go through the existing per-unit pending proof.
                    const values: BufferedReaderWriteOutcome[] = [];
                    for (const intent of creates) {
                      const created = await createHighlight(
                        intent,
                        mutationContext,
                        false,
                        single ? current.value : undefined,
                        single,
                      );
                      if (!created.ok) return created;
                      values.push(created.value);
                    }
                    return okResult(mutationContext.operationId, values);
                  }

                  return createHighlightCohort(creates, mutationContext);
                }

                return colorCohort(
                  intents as SetColorIntent[],
                  active.map(item => item.sequence),
                  mutationContext,
                );
              },
              cleanup,
              active.map(item => item.payload),
            );

            if (!settled.ok) await inspectKnowledgeFailure(active, context);
            return settled;
          },
          first.payload.maintenance ?? null,
        );
      }

      let valueIndex = 0;
      for (const item of group) {
        const operationId = item.context.operationId;
        if (item.context.signal.aborted && !active.includes(item)) {
          outcomes.push(errorResult(operationId, createDomainError('cancelled')));
        } else if (result.ok) {
          outcomes.push(okResult(operationId, result.value[valueIndex++]));
        } else {
          outcomes.push(errorResult(operationId, result.error));
        }
      }
      start = end;
      if (!result.ok) earlierFailures.push(...group);
    }

    return outcomes;
  }

  async function setColor(
    intent: SetColorIntent,
    context: OperationContext,
    expectedBook?: JsonValue,
    lineage?: BufferedBookLineage,
  ): Promise<Result<DataOutcome>> {
    const read = await readDocument(intent.bookId, context);
    if (!read.ok) return read;
    const document = read.value;

    const matchesPrestate = async (candidate: BookDocumentV3): Promise<boolean> => {
      if (candidate.revision !== intent.expectedRevision) return false;
      if (expectedBook && !sameJsonValue(candidate, expectedBook)) return false;
      if (
        intent.expectedBookHash &&
        (await projectionBookHash(candidate)) !== intent.expectedBookHash
      ) {
        return false;
      }
      return true;
    };

    // A foreign edit at the same revision cannot inherit this service's color-only lineage.
    if (!(await matchesPrestate(document))) {
      const lineageMatches =
        lineage?.onlyColors &&
        lineage.base.revision < document.revision &&
        sameJsonValue(lineage.current, document) &&
        (await matchesPrestate(lineage.base));
      if (!lineageMatches) {
        return errorResult(
          context.operationId,
          createDomainError('conflict', {
            message: 'BookDocument color prestate changed',
          }),
        );
      }
    }

    const annotation = document.annotations.find(
      item => item.annotationId === intent.annotationId,
    );
    if (!annotation || document.tombstones?.some(item => item.annotationId === intent.annotationId)) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'annotation is missing or being deleted',
        }),
      );
    }
    if (annotation.projectionState !== 'consistent') {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'annotation is not consistent',
        }),
      );
    }

    const hash = intent.expectedEntryHash;
    const store = dependencies.workspaceStore;
    const guarded =
      hash && dependencies.vaultAdapter
        ? store.writeBookWithColorProof?.bind(store)
        : undefined;

    // A legacy bridge checks the semantic hash without issuing local-projection evidence.
    const checkLegacyNote = async (
      ctx: OperationContext,
    ): Promise<Result<true>> => {
      const loaded = await loadAggregate(intent.bookId, ctx);
      if (!loaded.ok) return loaded;

      const uniquenessError = targetMustBeUnique(
        loaded.value,
        intent.annotationId,
      );
      if (uniquenessError) {
        return errorResult(ctx.operationId, uniquenessError);
      }

      const unit = lookupUnit(loaded.value, intent.annotationId).unit;
      if (unit?.entryHash === hash) return okResult(ctx.operationId, true);
      return errorResult(
        ctx.operationId,
        createDomainError('conflict', {
          message: 'Color target Markdown hash changed',
        }),
      );
    };

    if (hash && !guarded) {
      const legacyCheck = await checkLegacyNote(context);
      if (!legacyCheck.ok) return legacyCheck;
    }

    const next = buildNextDocument(document, timestamp => ({
      ...document,
      annotations: document.annotations.map(item =>
        item.annotationId === intent.annotationId
          ? { ...item, color: intent.color, updatedAt: timestamp }
          : item,
      ),
    }));
    if (!next.ok) return errorResult(context.operationId, next.error);

    let receipt: ColorNoteWriteReceipt | undefined;
    const confirmed = await writeAndVerifyBook(
      next.value,
      document,
      context,
      'color update',
      {
        onlyColor: true,
        guardedWriter:
          guarded && hash
            ? async (command, ctx) => {
                const written = await guarded(
                  command,
                  { annotationId: intent.annotationId, entryHash: hash },
                  ctx,
                );
                if (isResult(written) && written.ok) {
                  if (
                    !isJsonObject(written.value) ||
                    written.value.entryHash !== hash ||
                    typeof written.value.noteHash !== 'string' ||
                    !/^sha256:[a-f0-9]{64}$/.test(written.value.noteHash)
                  ) {
                    return partial(
                      ctx,
                      'Color write did not return verified Markdown evidence',
                      written,
                    );
                  }
                  receipt = written.value;
                }
                return written;
              }
            : undefined,
      },
    );

    if (!confirmed.ok) {
      return errorResult(context.operationId, confirmed.error);
    }

    if (hash && !guarded) {
      const legacyCheck = await checkLegacyNote({
        ...context,
        signal: new AbortController().signal,
      });
      if (!legacyCheck.ok) {
        return partial(
          context,
          'Color BookDocument committed but its Markdown proof changed',
          legacyCheck.error,
        );
      }
    }

    return okResult(context.operationId, {
      kind: 'color-updated',
      bookId: intent.bookId,
      annotationId: intent.annotationId,
      revision: confirmed.value.revision,
      color: intent.color,
      ...(receipt
        ? {
            book: confirmed.value,
            entryHash: receipt.entryHash,
            noteHash: receipt.noteHash,
          }
        : {}),
    });
  }

  async function bookmarkSourceBytes(
    document: BookDocumentV3,
    context: OperationContext,
  ): Promise<Result<Uint8Array>> {
    const vault = dependencies.vaultAdapter;
    if (!vault) {
      return errorResult(
        context.operationId,
        createDomainError('unsupported', {
          message: 'bookmark writes require the existing source-byte Vault port',
        }),
      );
    }

    const path = locationPaths.v3VaultPath(document.source.path);
    if (typeof path !== 'string') {
      return errorResult(context.operationId, path);
    }

    const firstRead = await vault.read(path, context);
    if (!isResult(firstRead)) {
      return errorResult(context.operationId, securityRejected('invalid bookmark source read Result'));
    }
    if (!firstRead.ok) return firstRead;

    const bytes = Uint8Array.from(firstRead.value);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');

    if (
      bytes.byteLength !== document.source.byteSize ||
      sha256 !== document.source.sha256.toLowerCase()
    ) {
      return errorResult(
        context.operationId,
        createDomainError('source-changed', {
          message: 'bookmark source bytes no longer match the observed book',
        }),
      );
    }

    // Digesting yields. Observe the exact original bytes again before accepting the proof.
    const readback = await vault.read(path, context);
    if (!isResult(readback)) {
      return errorResult(context.operationId, securityRejected('invalid bookmark source readback Result'));
    }
    if (!readback.ok) return readback;

    let bytesMatch = readback.value.byteLength === bytes.byteLength;
    for (let index = 0; bytesMatch && index < bytes.byteLength; index += 1) {
      bytesMatch = readback.value[index] === bytes[index];
    }
    if (!bytesMatch) {
      return errorResult(
        context.operationId,
        createDomainError('source-changed', {
          message: 'bookmark source bytes changed during verification',
        }),
      );
    }

    return okResult(context.operationId, bytes);
  }

  async function observeBookmarkMutation(
    intent: AddBookmarkIntent | RemoveBookmarkIntent,
    context: OperationContext,
  ): Promise<Result<BookmarkMutationObservation>> {
    const read = await readDocument(intent.bookId, context);
    if (!read.ok) return read;

    const original = intent.expectedDocument;
    const observed = read.value;
    const isAdd = intent.kind === 'add-bookmark';
    const bookmarkId = isAdd ? intent.bookmark.bookmarkId : intent.bookmarkId;
    const originalBookmark = original.bookmarks?.find(
      (bookmark) => bookmark.bookmarkId === bookmarkId,
    );
    const reused =
      isAdd &&
      originalBookmark !== undefined &&
      sameJsonValue(originalBookmark, intent.bookmark);

    const expected = reused
      ? original
      : {
          ...original,
          revision: original.revision + 1,
          updatedAt: observed.updatedAt,
          bookmarks: isAdd
            ? [...(original.bookmarks ?? []), intent.bookmark]
            : (original.bookmarks ?? []).filter((bookmark) => bookmark.bookmarkId !== bookmarkId),
        };

    if (!sameJsonValue(observed, expected) || Date.parse(observed.updatedAt) < Date.parse(original.updatedAt) ||
      (!reused && isAdd && Date.parse(observed.updatedAt) < Date.parse(intent.bookmark.createdAt))) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message:
            'the frozen bookmark mutation is not confirmed by the current full BookDocument',
        }),
      );
    }

    const sourceBytes = await bookmarkSourceBytes(observed, context);
    if (!sourceBytes.ok) return sourceBytes;

    const final = await readDocument(intent.bookId, context);
    if (!final.ok) return final;
    if (!sameJsonValue(final.value, observed)) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'BookDocument changed during bookmark observation',
        }),
      );
    }

    if (context.signal.aborted) {
      return errorResult(context.operationId, createDomainError('cancelled'));
    }

    return okResult(context.operationId, {
      kind: 'bookmark-mutation-observed',
      operation: intent.kind,
      bookId: intent.bookId,
      bookmarkId,
      book: final.value,
    });
  }

  async function updateBookmark(
    intent: AddBookmarkIntent | RemoveBookmarkIntent,
    context: OperationContext,
  ): Promise<Result<BookmarkAddedOutcome | BookmarkRemovedOutcome>> {
    const read = await readDocument(intent.bookId, context);
    if (!read.ok) return read;

    const document = read.value;
    if (!sameJsonValue(document, intent.expectedDocument)) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message:
            'bookmark BookDocument snapshot changed; query before deciding whether to retry',
        }),
      );
    }

    const isAdd = intent.kind === 'add-bookmark';
    const bookmarkId = isAdd ? intent.bookmark.bookmarkId : intent.bookmarkId;
    const existing = document.bookmarks?.find(
      (bookmark) => bookmark.bookmarkId === bookmarkId,
    );

    if (isAdd && existing && !sameJsonValue(existing, intent.bookmark)) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'bookmark ID already refers to a different frozen bookmark',
        }),
      );
    }
    if (!isAdd && !existing) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'bookmark to remove is no longer present',
        }),
      );
    }

    const sourceBytes = await bookmarkSourceBytes(document, context);
    if (!sourceBytes.ok) return sourceBytes;

    const beforeWrite = await readDocument(intent.bookId, context);
    if (!beforeWrite.ok) return beforeWrite;
    if (!sameJsonValue(beforeWrite.value, document)) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'book changed during bookmark source verification',
        }),
      );
    }

    if (context.signal.aborted) {
      return errorResult(context.operationId, createDomainError('cancelled'));
    }

    if (isAdd && existing) {
      return okResult(context.operationId, {
        kind: 'bookmark-added',
        bookId: intent.bookId,
        bookmarkId,
        revision: document.revision,
        bookmark: structuredClone(existing),
        reused: true,
        book: document,
      });
    }

    const next = buildNextDocument(
      document,
      () => ({
        ...document,
        bookmarks: isAdd
          ? [...(document.bookmarks ?? []), intent.bookmark]
          : (document.bookmarks ?? []).filter(
              (bookmark) => bookmark.bookmarkId !== bookmarkId,
            ),
      }),
      isAdd ? intent.bookmark.createdAt : undefined,
    );
    if (!next.ok) return errorResult(context.operationId, next.error);

    const write = await writeAndVerifyBook(
      next.value,
      document,
      context,
      'bookmark update',
    );
    if (!write.ok) return write;

    const confirmed = write.value;
    const postCommitContext: OperationContext = {
      ...context,
      signal: new AbortController().signal,
    };

    let postCommitSourceCheck: Result<Uint8Array>;
    try {
      postCommitSourceCheck = await bookmarkSourceBytes(confirmed, postCommitContext);
    } catch (cause) {
      return partial(
        context,
        'bookmark committed but source-byte verification threw; query before retry',
        cause,
      );
    }
    if (!postCommitSourceCheck.ok) {
      return partial(
        context,
        'bookmark committed but source-byte verification failed; query before retry',
        postCommitSourceCheck.error,
      );
    }

    const final = await readDocument(intent.bookId, postCommitContext);
    if (!final.ok || !sameJsonValue(final.value, confirmed)) {
      return partial(
        context,
        'bookmark committed but final BookDocument changed; query before retry',
        final,
      );
    }

    if (isAdd) {
      return okResult(context.operationId, {
        kind: 'bookmark-added',
        bookId: intent.bookId,
        bookmarkId,
        revision: final.value.revision,
        bookmark: structuredClone(intent.bookmark),
        reused: false,
        book: final.value,
      });
    }

    return okResult(context.operationId, {
      kind: 'bookmark-removed',
      bookId: intent.bookId,
      bookmarkId,
      revision: final.value.revision,
      book: final.value,
    });
  }

  function notesUnavailable<T>(context: OperationContext): Result<T> {
    return errorResult(
      context.operationId,
      createDomainError('unsupported', {
        message: 'BookNotes capability is not available',
      }),
    );
  }

  function validateAggregate(
    value: unknown,
    expectedBookId: BookId,
    operationId: string,
  ): Result<AggregateView> {
    const markdownError = validateMarkdownAggregate(value);
    if (markdownError) {
      return errorResult(operationId, markdownError);
    }

    const aggregate = value as MarkdownAggregate;
    if (aggregate.bookId !== expectedBookId) {
      return errorResult(
        operationId,
        securityRejected('mismatched BookNotes aggregate identity'),
      );
    }

    // Duplicate classification and optional coverage use a snapshot, not port-owned state.
    const units = aggregate.units.map(unit => ({ ...unit, noteMarkdown: unit.noteMarkdown ?? null }));
    const byId = new Map<string, UnitLookup>();
    for (const unit of units) {
      const id = unit.annotationId;
      const previous = byId.get(id);
      if (previous) previous.count++;
      else byId.set(id, { unit, count: 1 });
    }

    // Report conflicts in first-appearance order, even when duplicates are interleaved.
    const duplicateIds = new Set<string>();
    for (const [id, match] of byId) if (match.count > 1) duplicateIds.add(id);

    return okResult(operationId, {
      aggregate: {
        bookId: expectedBookId,
        units,
        ...(aggregate.coverage
          ? { coverage: structuredClone(aggregate.coverage) }
          : {}),
      },
      duplicateIds,
      byId,
    });
  }

  async function loadAggregate(
    bookId: BookId,
    context: OperationContext,
    withCoverage = false,
  ): Promise<Result<AggregateView>> {
    if (!dependencies.bookNotes) return notesUnavailable<AggregateView>(context);

    let response: Result<MarkdownAggregate>;
    try {
      response = await (withCoverage || !dependencies.bookNotes.loadForMutation
        ? dependencies.bookNotes.load(bookId, context)
        : dependencies.bookNotes.loadForMutation(bookId, context));
    } catch (cause) {
      return errorResult(
        context.operationId,
        createDomainError('failed', {
          message: 'BookNotes.load threw',
          cause,
        }),
      );
    }

    if (!isResult(response)) {
      return errorResult(
        context.operationId,
        securityRejected('invalid BookNotes.load Result'),
      );
    }
    if (!response.ok) return response;
    return validateAggregate(response.value, bookId, context.operationId);
  }

  function mutationObserver(
    bookId: BookId,
    expectedBinding?: BookNoteBinding,
    method: 'loadMutationObservation' | 'loadPairedReadback' = 'loadMutationObservation',
  ): MutationObserver {
    const loadObservation = dependencies.bookNotes?.[method]?.bind(dependencies.bookNotes);

    let mode: 'undecided' | 'joint' | 'legacy' = 'undecided';
    let pinnedBinding = expectedBinding;

    return async (context: OperationContext): Promise<Result<MutationView | null>> => {
      if (!loadObservation || mode === 'legacy') {
        return okResult(context.operationId, null);
      }

      try {
        const response = await loadObservation(bookId, context);
        if (!isResult(response)) {
          return errorResult(
            context.operationId,
            securityRejected('invalid BookNotes mutation observation Result'),
          );
        }
        if (!response.ok) return response;

        if (response.value === null) {
          if (mode === 'joint') {
            return errorResult(
              context.operationId,
              createDomainError('conflict', {
                message: 'joint BookNotes observation became unavailable during mutation',
              }),
            );
          }
          mode = 'legacy';
          return okResult(context.operationId, null);
        }

        if (!isJsonObject(response.value)) {
          return errorResult(
            context.operationId,
            securityRejected('invalid BookNotes mutation observation'),
          );
        }

        const { book, binding, aggregate } = response.value;
        const valid = validateBookDocumentV3(book);
        const bindingError = validateBookNoteBinding(binding);
        if (bindingError) {
          return errorResult(context.operationId, bindingError);
        }

        if (
          !valid.ok ||
          binding.bookId !== bookId ||
          valid.value.bookId !== bookId ||
          binding.notePath !== `${locationPaths.V3_ROOT}/${valid.value.note.path}`
        ) {
          return errorResult(
            context.operationId,
            securityRejected('joint BookNotes observation identity or schema mismatch'),
          );
        }

        const markdown = validateAggregate(
          aggregate,
          bookId,
          context.operationId,
        );
        if (!markdown.ok) return markdown;

        if (
          pinnedBinding &&
          (binding.workspaceId !== pinnedBinding.workspaceId ||
            binding.notePath !== pinnedBinding.notePath)
        ) {
          return errorResult(
            context.operationId,
            createDomainError('conflict', {
              message: 'joint BookNotes binding changed during mutation',
            }),
          );
        }

        if (context.signal.aborted) {
          return errorResult(
            context.operationId,
            createDomainError('cancelled'),
          );
        }

        // Pin the binding, not the observation; later phases must sample the live data again.
        mode = 'joint';
        pinnedBinding = { ...binding };
        return okResult(context.operationId, {
          book: structuredClone(valid.value),
          markdown: markdown.value,
        });
      } catch (cause) {
        return errorResult(
          context.operationId,
          createDomainError('failed', {
            message: 'BookNotes mutation observation threw',
            cause,
          }),
        );
      }
    };
  }

  async function queryProjection(bookId: BookId, context: OperationContext, purpose?: 'summary'): Promise<Result<ReaderBookProjection>> {
    const read = await readDocument(bookId, context);
    if (!read.ok) return read;

    const notes = await loadAggregate(bookId, context, true);
    if (!notes.ok && notes.error.code !== 'missing') return notes;

    const observed = notes.ok ? notes.value.aggregate.coverage : undefined;
    let coverage: ProjectionCoverageV1 | undefined;
    // Only consumers that can acknowledge later notifications need this extra proof.
    // Keep the semantic read and the final full-document comparison for every caller.
    if (observed && purpose !== 'summary') {
      try {
        const authority = await dependencies.workspaceStore.readBookNoteBinding?.(bookId, context);
        if (
          isResult(authority) && authority.ok &&
          !validateBookNoteBinding(authority.value) &&
          authority.value.bookId === bookId &&
          authority.value.workspaceId === observed.workspaceId &&
          authority.value.notePath === observed.notePath &&
          observed.notePath === `${locationPaths.V3_ROOT}/${read.value.note.path}` &&
          observed.bookHash === await projectionBookHash(read.value)
        ) coverage = structuredClone(observed);
      } catch {
        // Coverage is optional; failures must not affect the projection.
      }
    }

    const latest = await readDocument(bookId, context);
    if (!latest.ok) return latest;
    if (!sameJsonValue(read.value, latest.value)) {
      return errorResult(context.operationId, createDomainError('conflict', {
        message: 'book changed while reading its Markdown projection',
      }));
    }
    if (context.signal.aborted) {
      return errorResult(context.operationId, createDomainError('cancelled'));
    }

    const document = latest.value;
    const view: AggregateView = notes.ok ? notes.value : { aggregate: { bookId, units: [] }, duplicateIds: new Set(), byId: new Map() };
    const diagnostics: ReconcileDiagnostic[] = notes.ok ? [] : [{ kind: 'note-missing' }];
    const externalDiagnostic = external?.diagnostic(document);
    if (externalDiagnostic) diagnostics.push({ kind: externalDiagnostic });

    const ids = new Set(document.annotations.map(annotation => annotation.annotationId));
    const tombstones = new Set((document.tombstones ?? []).map(tombstone => tombstone.annotationId));
    const entries: ReaderAnnotationProjection[] = [];

    for (const annotation of document.annotations) {
      const id = annotation.annotationId;
      const { unit, count } = lookupUnit(view, id);
      const decoded = decodeEpubLocatorV3(annotation.locator);
      const state = tombstones.has(id) ? 'tombstoned'
        : count > 1 ? 'duplicate'
        : annotation.projectionState === 'pending' ? 'pending'
        : !unit || annotation.projectionState === 'detached' ? 'detached'
        : 'consistent';

      entries.push({
        annotationId: id,
        state,
        color: annotation.color,
        ...(decoded.ok ? { locator: decoded.value } : {}),
        sectionPath: [...annotation.sectionPath],
        ...(count === 1 && unit ? {
          ...(unit.excerpt !== undefined ? { excerpt: unit.excerpt } : {}),
          noteMarkdown: unit.noteMarkdown ?? null,
          entryHash: unit.entryHash,
        } : {}),
      });
      if (state === 'duplicate') diagnostics.push({ kind: 'duplicate-conflict', annotationId: id });
      else if (state === 'detached') diagnostics.push({ kind: 'detached', annotationId: id });
      else if (state === 'pending' && !unit) diagnostics.push({ kind: 'pending-missing-projection', annotationId: id });
    }

    for (const unit of view.aggregate.units) {
      const id = unit.annotationId;
      if (ids.has(id)) continue;
      ids.add(id);
      if (view.duplicateIds.has(id)) {
        entries.push({ annotationId: id, state: 'duplicate' });
        diagnostics.push({ kind: 'duplicate-conflict', annotationId: id });
      } else {
        entries.push({
          annotationId: id,
          state: 'orphan',
          ...(unit.excerpt !== undefined ? { excerpt: unit.excerpt } : {}),
          noteMarkdown: unit.noteMarkdown ?? null,
          entryHash: unit.entryHash,
        });
        diagnostics.push({ kind: 'orphan', annotationId: id });
      }
    }

    const projection: ReaderBookProjection = {
      book: document,
      entries,
      markdownStatus: notes.ok ? 'available' : 'missing',
      diagnostics,
      ...(coverage ? { coverage } : {}),
    };
    const validationError = validateReaderBookProjection(projection);
    if (validationError) return errorResult(context.operationId, validationError);
    observeBook(document);
    return okResult(context.operationId, structuredClone(projection));
  }

  function lookupUnit(view: AggregateView, annotationId: AnnotationId): UnitLookup {
    return view.byId.get(annotationId) ?? { count: 0 };
  }

  function targetMustBeUnique(view: AggregateView, id: AnnotationId): DomainError | null {
    if (view.duplicateIds.size > 0) {
      return createDomainError('conflict', {
        message: 'BookNotes contains duplicate managed-unit identities',
        cause: [...view.duplicateIds],
      });
    }
    const { count } = lookupUnit(view, id);
    if (count === 1) return null;
    return createDomainError('conflict', {
      message: count === 0 ? 'target managed unit is missing' : 'target managed unit is duplicated',
    });
  }

  function noteValue(unit: MarkdownUnit): string | null {
    return unit.noteMarkdown ?? null;
  }

  function sameSemanticUnit(before: MarkdownUnit, after: MarkdownUnit): boolean {
    return before.annotationId === after.annotationId &&
      before.entryHash === after.entryHash &&
      before.excerpt === after.excerpt &&
      noteValue(before) === noteValue(after);
  }

  function sameNonTargetUnits(before: MarkdownAggregate, after: MarkdownAggregate, targetId: AnnotationId): boolean {
    const left = before.units.filter(unit => unit.annotationId !== targetId);
    const right = after.units.filter(unit => unit.annotationId !== targetId);
    return left.length === right.length && left.every((unit, index) => sameSemanticUnit(unit, right[index]));
  }

  function validPatchReceipt(
    value: unknown,
    expected: { bookId: BookId; annotationId: AnnotationId; operation: NotePatchOperation; previousEntryHash: string | null },
  ): value is MarkdownPatchReceipt {
    if (validateMarkdownPatchReceipt(value)) return false;
    const receipt = value as MarkdownPatchReceipt;
    return receipt.bookId === expected.bookId &&
      receipt.annotationId === expected.annotationId &&
      receipt.operation === expected.operation &&
      receipt.previousEntryHash === expected.previousEntryHash;
  }

  function aggregateReadbackDetail(aggregate: MarkdownAggregate): MarkdownAggregate {
    // Optional runtime proof belongs to read results, never diagnostic/error payloads.
    return { bookId: aggregate.bookId, units: aggregate.units };
  }

  function aggregateResultReadbackDetail(result: Result<AggregateView>): Result<AggregateView> {
    if (!result.ok) return result;
    return {
      ...result,
      value: { ...result.value, aggregate: aggregateReadbackDetail(result.value.aggregate) },
    };
  }

  function partial(context: OperationContext, message: string, cause?: unknown): Result<never> {
    return errorResult(context.operationId, createDomainError('partial', { retryable: true, message, cause }));
  }

  async function applyNote(
    intent: NoteIntent,
    context: OperationContext,
  ): Promise<Result<DataOutcome>> {
    if (!dependencies.bookNotes) return notesUnavailable(context);

    const originalDocumentResult = await readDocument(intent.bookId, context);
    if (!originalDocumentResult.ok) return originalDocumentResult;
    const originalDocument = originalDocumentResult.value;

    const originalAnnotation = originalDocument.annotations.find(
      (annotation) => annotation.annotationId === intent.annotationId,
    );
    if (
      !originalAnnotation ||
      originalAnnotation.projectionState !== 'consistent' ||
      originalDocument.tombstones?.some(tombstone => tombstone.annotationId === intent.annotationId)
    ) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', { message: 'annotation is missing, inconsistent, or being deleted' }),
      );
    }

    const beforeAggregateResult = await loadAggregate(intent.bookId, context);
    if (!beforeAggregateResult.ok) return beforeAggregateResult;
    const beforeAggregate = beforeAggregateResult.value;

    const beforeTargetError = targetMustBeUnique(
      beforeAggregate,
      intent.annotationId,
    );
    if (beforeTargetError) {
      return errorResult(context.operationId, beforeTargetError);
    }
    const beforeTarget = lookupUnit(beforeAggregate, intent.annotationId).unit!;

    if (beforeTarget.entryHash !== intent.expectedEntryHash) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', { message: 'Markdown entry hash changed' }),
      );
    }

    const removingNote = intent.kind === 'remove-note';
    if (removingNote && noteValue(beforeTarget) === null) {
      return errorResult(context.operationId, createDomainError('conflict', { message: 'target has no attached note to remove' }));
    }
    if (!removingNote && (!intent.userMarkdown || intent.userMarkdown.trim() === '')) {
      return errorResult(context.operationId, invalidInput('noteMarkdown must be non-empty; use remove-note to clear an existing note'));
    }

    const currentDocumentResult = await readDocument(intent.bookId, context);
    if (!currentDocumentResult.ok) return currentDocumentResult;
    const currentDocument = currentDocumentResult.value;
    const currentAnnotation = currentDocument.annotations.find(
      (annotation) => annotation.annotationId === intent.annotationId,
    );
    if (
      !currentAnnotation ||
      !sameJsonValue(currentAnnotation, originalAnnotation) ||
      !sameJsonValue(currentDocument.note, originalDocument.note) ||
      !sameJsonValue(currentDocument.source, originalDocument.source) ||
      currentDocument.tombstones?.some(tombstone => tombstone.annotationId === intent.annotationId)
    ) {
      return errorResult(context.operationId, createDomainError('conflict', { message: 'annotation changed before Markdown patch' }));
    }
    if (context.signal.aborted) return errorResult(context.operationId, createDomainError('cancelled'));

    const operation: NotePatchOperation = removingNote ? 'remove-note' : 'set-note';
    let patched: Result<MarkdownPatchReceipt>;
    try {
      patched = await dependencies.bookNotes.patch(
        {
          bookId: intent.bookId,
          annotationId: intent.annotationId,
          precondition: { kind: 'update', expectedEntryHash: intent.expectedEntryHash },
          payload: removingNote ? { operation } : {
            operation, noteMarkdown: intent.userMarkdown!, noteHeading: intent.noteHeading ?? 'Note',
          },
        },
        context,
      );
    } catch (cause) {
      return partial(
        context,
        'Markdown patch outcome is unknown after BookNotes.patch threw',
        cause,
      );
    }

    if (!isResult(patched)) {
      return partial(context, 'Markdown patch returned an invalid Result', patched);
    }
    if (!patched.ok) return patched;

    const verifyContext = { ...context, signal: new AbortController().signal };
    if (
      !validPatchReceipt(patched.value, {
        bookId: intent.bookId,
        annotationId: intent.annotationId,
        operation,
        previousEntryHash: intent.expectedEntryHash,
      })
    ) {
      return partial(context, 'Markdown patch committed with an invalid receipt', patched.value);
    }

    let afterAggregateResult: Result<AggregateView>;
    try {
      afterAggregateResult = await loadAggregate(
        intent.bookId,
        verifyContext,
      );
    } catch (cause) {
      return partial(
        context,
        'Markdown patch committed but aggregate readback threw',
        cause,
      );
    }
    if (!afterAggregateResult.ok) {
      return partial(
        context,
        'Markdown patch committed but aggregate readback failed',
        afterAggregateResult.error,
      );
    }
    const afterAggregate = afterAggregateResult.value;

    if (afterAggregate.duplicateIds.size > 0) {
      return partial(
        context,
        'Markdown patch readback contains duplicate identities',
        [...afterAggregate.duplicateIds],
      );
    }

    const afterTargetLookup = lookupUnit(afterAggregate, intent.annotationId);
    const afterTarget = afterTargetLookup.unit;

    if (
      afterTargetLookup.count !== 1 ||
      !afterTarget ||
      afterTarget.entryHash !== patched.value.entryHash ||
      !sameNonTargetUnits(
        beforeAggregate.aggregate,
        afterAggregate.aggregate,
        intent.annotationId,
      ) ||
      afterTarget.excerpt !== beforeTarget.excerpt
    ) {
      return partial(
        context,
        'Markdown patch committed but semantic readback did not match',
        aggregateReadbackDetail(afterAggregate.aggregate),
      );
    }

    if (removingNote ? noteValue(afterTarget) !== null : noteValue(afterTarget) !== intent.userMarkdown) {
      return partial(
        context,
        'Markdown patch committed but note body readback did not match',
        aggregateReadbackDetail(afterAggregate.aggregate),
      );
    }

    let latestDocumentResult: Result<BookDocumentV3>;
    try {
      latestDocumentResult = await readDocument(
        intent.bookId,
        verifyContext,
      );
    } catch (cause) {
      return partial(
        context,
        'Markdown patch committed but BookDocument verification threw',
        cause,
      );
    }
    if (!latestDocumentResult.ok) {
      return partial(
        context,
        'Markdown patch committed but BookDocument verification failed',
        latestDocumentResult.error,
      );
    }

    const latestDocument = latestDocumentResult.value;
    const stillLive = latestDocument.annotations.some(
      annotation => annotation.annotationId === intent.annotationId && sameJsonValue(annotation, originalAnnotation),
    ) && !latestDocument.tombstones?.some(tombstone => tombstone.annotationId === intent.annotationId)
      && sameJsonValue(latestDocument.note, originalDocument.note)
      && sameJsonValue(latestDocument.source, originalDocument.source);
    if (!stillLive) {
      return partial(
        context,
        'Markdown patch committed but annotation is no longer live',
      );
    }

    return okResult(context.operationId, {
      kind: removingNote ? 'note-removed' : 'note-updated',
      bookId: intent.bookId,
      annotationId: intent.annotationId,
      revision: latestDocument.revision,
      entryHash: afterTarget.entryHash,
    });
  }

  function deletionMode(intent: DeleteIntent): 'without-note' | 'with-note' {
    return intent.kind === 'remove-highlight' ? 'without-note' : 'with-note';
  }

  async function deleteAnnotation(
    intent: DeleteIntent,
    context: OperationContext,
    expectedBook?: JsonValue,
  ): Promise<Result<DataOutcome>> {
    const conflict = (message: string, cause?: unknown): Result<never> =>
      errorResult(context.operationId, createDomainError('conflict', {
        message,
        ...(cause === undefined ? {} : { cause }),
      }));
    if (!dependencies.bookNotes) return notesUnavailable(context);

    const loaded = await readDocument(intent.bookId, context);
    if (!loaded.ok) return loaded;
    let document = loaded.value;
    if ((expectedBook && !sameJsonValue(document, expectedBook)) ||
        (intent.expectedBookHash && await projectionBookHash(document) !== intent.expectedBookHash)) {
      return conflict('BookDocument changed before deletion');
    }

    const existingTombstone = document.tombstones?.find(t => t.annotationId === intent.annotationId);
    if (existingTombstone?.status === 'finalized') {
      if (existingTombstone.expectedEntryHash !== intent.expectedEntryHash) {
        return conflict('finalized deletion hash does not match retry');
      }
      return okResult(context.operationId, {
        kind: 'annotation-removed', bookId: intent.bookId, annotationId: intent.annotationId,
        revision: document.revision, mode: deletionMode(intent),
      });
    }

    const initial = !existingTombstone;
    if (initial) {
      // Leave enough revision space to finish the pending tombstone.
      if (document.revision > Number.MAX_SAFE_INTEGER - 2) {
        return conflict('BookDocument has insufficient revision capacity for deletion');
      }
      const annotation = document.annotations.find(a => a.annotationId === intent.annotationId);
      if (!annotation || annotation.projectionState !== 'consistent') return conflict('annotation is missing or inconsistent');
    } else if (existingTombstone.expectedEntryHash !== intent.expectedEntryHash) {
      return conflict('pending deletion hash does not match retry');
    }

    const observe = dependencies.bookNotes.loadMutationObservation ? mutationObserver(intent.bookId) : undefined;
    const phase = await observe?.(context);
    const beforePending = phase?.ok ? phase.value : undefined;
    const aggregate = phase && !phase.ok ? phase :
      beforePending ? okResult(context.operationId, beforePending.markdown) : await loadAggregate(intent.bookId, context);
    if (!aggregate.ok) {
      if (!initial) {
        return partial(context,
          'deletion remains pending because its owned Markdown file could not be loaded', aggregate.error);
      }
      if (aggregate.error.code === 'missing') {
        return conflict('deletion cannot start without its owned Markdown file', aggregate.error);
      }
      return aggregate;
    }

    const view = aggregate.value;
    const uniquenessError = targetMustBeUnique(view, intent.annotationId);
    if (uniquenessError && !(existingTombstone && lookupUnit(view, intent.annotationId).count === 0 && view.duplicateIds.size === 0)) {
      return errorResult(context.operationId, uniquenessError);
    }
    const target = lookupUnit(view, intent.annotationId).unit;

    if (initial) {
      if (!target || target.entryHash !== intent.expectedEntryHash) {
        return conflict('target Markdown unit is missing or changed');
      }
      if (deletionMode(intent) === 'without-note' && noteValue(target) !== null) {
        return conflict('remove-note must be used before removing a highlighted entry with a note');
      }
      if (deletionMode(intent) === 'with-note' && !intent.confirmed) {
        return errorResult(context.operationId, invalidInput('combined highlight and note removal requires explicit confirmation'));
      }

      const capturedAnnotation = document.annotations.find(a => a.annotationId === intent.annotationId)!;
      const fresh = beforePending ? okResult(context.operationId, beforePending.book) : await readDocument(intent.bookId, context);
      if (!fresh.ok) return fresh;
      const freshAnnotation = fresh.value.annotations.find(a => a.annotationId === intent.annotationId);
      if ((intent.expectedBookHash && !sameJsonValue(fresh.value, document)) ||
          !freshAnnotation || !sameJsonValue(freshAnnotation, capturedAnnotation) ||
          !sameJsonValue(fresh.value.note, document.note) || !sameJsonValue(fresh.value.source, document.source) ||
          fresh.value.tombstones?.some(t => t.annotationId === intent.annotationId)) {
        return conflict('deletion identity changed before pending tombstone');
      }
      document = fresh.value;
      if (document.revision > Number.MAX_SAFE_INTEGER - 2) {
        return conflict('BookDocument has insufficient revision capacity for deletion');
      }

      const timestamp = currentTimestamp(document, freshAnnotation.createdAt);
      if (!timestamp.ok) return errorResult(context.operationId, timestamp.error);
      const tombstone: TombstoneV3 = {
        annotationId: intent.annotationId, status: 'pending',
        expectedEntryHash: intent.expectedEntryHash, createdAt: timestamp.value,
      };
      const pending = buildNextDocument(document, () => ({
        ...document, tombstones: [...(document.tombstones ?? []), tombstone],
      }), timestamp.value);
      if (!pending.ok) return errorResult(context.operationId, pending.error);

      if (dependencies.workspaceStore.commitOrdinaryHighlight && dependencies.bookNotes.planOrdinaryHighlightPatch) {
        const final = buildNextDocument(pending.value, t => ({
          ...pending.value,
          annotations: pending.value.annotations.filter(a => a.annotationId !== intent.annotationId),
          tombstones: (pending.value.tombstones ?? []).map(item => item.annotationId === intent.annotationId
            ? { ...item, status: 'finalized' as const, finalizedAt: t } : item),
        }), tombstone.createdAt);
        if (!final.ok) return errorResult(context.operationId, final.error);
        const saved = await commitOrdinaryHighlight({
          kind: 'remove', annotationId: intent.annotationId, entryHash: intent.expectedEntryHash,
          ...(intent.kind === 'remove-highlight-and-note' && intent.confirmed === true
            ? { confirmedNoteRemoval: true } : {}),
          before: document, pending: pending.value, final: final.value,
        }, {
          bookId: intent.bookId, annotationId: intent.annotationId,
          precondition: { kind: 'update', expectedEntryHash: intent.expectedEntryHash },
          payload: { operation: 'remove-unit' },
        }, context);
        if (!saved.ok) return saved;
        if (saved.value) {
          const cleanupWarning = ordinaryHighlightCleanupWarning(saved.value, 'removed');
          const outcome: AnnotationRemovedOutcome = {
            kind: 'annotation-removed', bookId: intent.bookId, annotationId: intent.annotationId,
            revision: saved.value.document.revision, mode: deletionMode(intent),
            ...(cleanupWarning ? { cleanupWarning } : {}),
          };
          settledOrdinaryHighlights.add(outcome);
          return okResult(context.operationId, outcome);
        }
      }

      const replay = await noOrdinaryHighlightReplay(document, 'remove', intent.annotationId, context);
      if (!replay.ok) return replay;
      const receipt = await writeAndVerifyBook(
        pending.value, document, context, 'pending deletion tombstone');
      if (!receipt.ok) return errorResult(context.operationId, receipt.error);
      document = receipt.value;
      if (context.signal.aborted) {
        return partial(context, 'deletion is pending after cancellation; retry or reconcile to finish');
      }
    } else if (existingTombstone?.status === 'pending') {
      const replay = await noOrdinaryHighlightReplay(document, 'remove', intent.annotationId, context);
      if (!replay.ok) return replay;
      // The persisted tombstone owns retry identity, independently of this operation ID.
      if (intent.kind === 'remove-highlight-and-note' && !intent.confirmed) {
        return errorResult(context.operationId, invalidInput('combined highlight and note removal requires explicit confirmation'));
      }
      if (target && target.entryHash !== existingTombstone.expectedEntryHash) {
        return conflict('pending deletion target changed');
      }
      if (target && deletionMode(intent) === 'without-note' && noteValue(target) !== null) {
        return conflict('pending target has a note; combined removal must be confirmed');
      }
    }

    const readback = document.tombstones?.find(t => t.annotationId === intent.annotationId);
    if (!readback || readback.status !== 'pending' ||
        readback.expectedEntryHash !== intent.expectedEntryHash) {
      return errorResult(context.operationId, securityRejected('pending deletion tombstone readback is inconsistent'));
    }
    return resumePendingDeletion(document, readback, context, deletionMode(intent), observe);
  }

  async function resumePendingDeletion(
    documentAtPending: BookDocumentV3,
    tombstone: TombstoneV3,
    context: OperationContext,
    mode: AnnotationRemovedOutcome['mode'],
    observe?: MutationObserver,
  ): Promise<Result<AnnotationRemovedOutcome>> {
    try {
      return await finishPendingDeletion(documentAtPending, tombstone, context, mode, observe);
    } catch (cause) {
      return partial(context, 'deletion remains pending after a recovery exception', cause);
    }
  }

  async function finishPendingDeletion(
    documentAtPending: BookDocumentV3,
    tombstone: TombstoneV3,
    context: OperationContext,
    mode: AnnotationRemovedOutcome['mode'],
    observe?: MutationObserver,
  ): Promise<Result<AnnotationRemovedOutcome>> {
    if (!dependencies.bookNotes) return notesUnavailable(context);
    if (context.signal.aborted) return partial(context, 'deletion remains pending after cancellation');

    const id = tombstone.annotationId;
    const phase = await observe?.(context);
    if (phase && !phase.ok) return partial(context, 'deletion remains pending because its Book and Markdown could not be observed', phase.error);
    const joint = phase?.value;

    let latestBeforePatch: Result<BookDocumentV3>;
    try {
      latestBeforePatch = joint
        ? okResult(context.operationId, joint.book)
        : await readDocument(documentAtPending.bookId, context);
    } catch (cause) {
      return partial(context, 'deletion remains pending because its latest BookDocument read threw', cause);
    }
    if (!latestBeforePatch.ok) {
      return partial(context, 'deletion remains pending because its latest BookDocument read failed', latestBeforePatch.error);
    }
    const originalAnnotation = documentAtPending.annotations.find((item) => item.annotationId === id)!;
    const capturedNote = documentAtPending.note;
    const capturedSource = documentAtPending.source;
    const latestAnnotation = latestBeforePatch.value.annotations.find((item) => item.annotationId === id);
    const latestTombstone = latestBeforePatch.value.tombstones?.find((item) => item.annotationId === id);
    if (!latestTombstone || !sameJsonValue(latestTombstone, tombstone) ||
        !latestAnnotation || !sameJsonValue(latestAnnotation, originalAnnotation) ||
        !sameJsonValue(latestBeforePatch.value.note, capturedNote) ||
        !sameJsonValue(latestBeforePatch.value.source, capturedSource)) {
      return errorResult(context.operationId, createDomainError('conflict', { message: 'pending tombstone changed before recovery' }));
    }
    documentAtPending = latestBeforePatch.value;
    if (documentAtPending.revision >= Number.MAX_SAFE_INTEGER) {
      return errorResult(context.operationId, createDomainError('conflict', { message: 'pending deletion cannot advance the maximum BookDocument revision' }));
    }

    tombstone = latestTombstone;
    const initialLoad = joint ? okResult(context.operationId, joint.markdown) : await loadAggregate(documentAtPending.bookId, context);
    if (!initialLoad.ok) {
      return errorResult(context.operationId, createDomainError('partial', {
        message: 'deletion remains pending because its Markdown file could not be loaded', cause: initialLoad.error, retryable: true,
      }));
    }
    if (initialLoad.value.duplicateIds.size) {
      return errorResult(context.operationId, createDomainError('conflict', {
        message: 'pending deletion cannot proceed through duplicate Markdown identities',
        cause: [...initialLoad.value.duplicateIds],
      }));
    }
    const located = lookupUnit(initialLoad.value, id);
    if (located.count > 1) {
      return errorResult(context.operationId, createDomainError('conflict', { message: 'pending deletion target is duplicated' }));
    }
    if (located.unit && (located.unit.entryHash !== tombstone.expectedEntryHash ||
        (mode === 'without-note' && noteValue(located.unit) !== null))) {
      return errorResult(context.operationId, createDomainError('conflict', { message: 'pending deletion target hash or semantic proof changed' }));
    }

    const removedHere = !!located.unit;
    const verifyContext = bookArtifactFollowThrough(context);
    let finalPhase: MutationView | null | undefined;
    const finalizationFailure = (error: DomainError): Result<never> =>
      removedHere || error.code !== 'conflict'
        ? partial(context, 'deletion outcome requires inspection after Markdown removal or during finalization', error)
        : errorResult(context.operationId, error);

    if (located.unit) {
      if (context.signal.aborted) return partial(context, 'deletion remains pending after cancellation before Markdown patch');
      let patched: Result<MarkdownPatchReceipt>;
      try {
        patched = await dependencies.bookNotes.patch({
          bookId: documentAtPending.bookId,
          annotationId: id,
          precondition: { kind: 'update', expectedEntryHash: tombstone.expectedEntryHash },
          payload: { operation: 'remove-unit' },
        }, context);
      } catch (cause) {
        return partial(context, 'deletion remains pending after Markdown patch threw', cause);
      }
      if (!isResult(patched)) {
        return partial(context, 'deletion remains pending after an invalid Markdown patch Result', patched);
      }
      if (!patched.ok) return errorResult(context.operationId, createDomainError(
        patched.error.code === 'conflict' ? 'conflict' : 'partial',
        { retryable: true, message: 'deletion remains pending because Markdown removal failed', cause: patched.error },
      ));
      if (!validPatchReceipt(patched.value, {
        bookId: documentAtPending.bookId, annotationId: id, operation: 'remove-unit', previousEntryHash: tombstone.expectedEntryHash,
      })) {
        return partial(context, 'deletion remains pending after an invalid Markdown patch receipt', patched.value);
      }
      const readback = await observe?.(verifyContext);
      if (readback && !readback.ok) return partial(context, 'deletion remains pending because joint readback failed', readback.error);
      finalPhase = readback?.value;
      let verified: Result<AggregateView>;
      try {
        verified = finalPhase ? okResult(context.operationId, finalPhase.markdown) : await loadAggregate(documentAtPending.bookId, verifyContext);
      } catch (cause) {
        return partial(context, 'deletion remains pending because Markdown readback threw', cause);
      }
      if (!verified.ok) return partial(context, 'deletion remains pending because Markdown readback failed', verified.error);
      if (verified.value.duplicateIds.size || lookupUnit(verified.value, id).count !== 0 ||
          !sameNonTargetUnits(initialLoad.value.aggregate, verified.value.aggregate, id)) {
        return partial(context, 'deletion remains pending because Markdown readback did not prove a targeted removal', aggregateReadbackDetail(verified.value.aggregate));
      }
    }

    // Finalize against fresh authority even when the marker already proved an absent unit.
    if (!finalPhase) {
      const observation = await observe?.(verifyContext);
      if (observation && !observation.ok) return finalizationFailure(observation.error);
      finalPhase = observation?.value;
    }
    let latest: Result<BookDocumentV3>;
    try {
      latest = finalPhase ? okResult(context.operationId, finalPhase.book) : await readDocument(documentAtPending.bookId, verifyContext);
    } catch (cause) {
      return partial(context, 'deletion remains pending because finalization read threw', cause);
    }
    if (!latest.ok) return partial(context, 'deletion remains pending because finalization read failed', latest.error);
    const finalTombstone = latest.value.tombstones?.find((item) => item.annotationId === id);
    if (!finalTombstone || !sameJsonValue(finalTombstone, tombstone)) {
      return finalizationFailure(createDomainError('conflict', { message: 'pending tombstone changed before finalization' }));
    }
    const retainedAnnotation = latest.value.annotations.find((item) => item.annotationId === id);
    if (!retainedAnnotation || !sameJsonValue(retainedAnnotation, originalAnnotation) ||
        !sameJsonValue(latest.value.note, capturedNote) || !sameJsonValue(latest.value.source, capturedSource)) {
      return finalizationFailure(createDomainError('conflict', { message: 'pending deletion retained annotation or note identity changed' }));
    }
    if (latest.value.revision >= Number.MAX_SAFE_INTEGER) {
      return finalizationFailure(createDomainError('conflict', { message: 'pending deletion cannot advance the maximum BookDocument revision' }));
    }

    // Never finalize an absent file as if it were a verified empty, owned aggregate.
    const next = buildNextDocument(latest.value, (timestamp) => ({
      ...latest.value,
      annotations: latest.value.annotations.filter(item => item.annotationId !== id),
      tombstones: (latest.value.tombstones ?? []).map(item => item.annotationId === id
        ? { ...item, status: 'finalized' as const, finalizedAt: timestamp }
        : item),
    }), finalTombstone.createdAt);
    if (!next.ok) return finalizationFailure(next.error);
    const absence = finalPhase ? okResult(context.operationId, finalPhase.markdown) : await loadAggregate(documentAtPending.bookId, verifyContext);
    if (!absence.ok) return finalizationFailure(absence.error);
    if (absence.value.duplicateIds.size || lookupUnit(absence.value, id).count !== 0) {
      return finalizationFailure(createDomainError('conflict', { message: 'owned Markdown absence proof changed before finalization' }));
    }
    const finalized = await writeAndVerifyBook(next.value, latest.value, verifyContext, 'deletion finalization');
    if (!finalized.ok) return finalizationFailure(finalized.error);

    const committedPhase = await observe?.(verifyContext);
    const committed = committedPhase?.ok ? committedPhase.value : undefined;
    const finalAbsence = committedPhase && !committedPhase.ok ? committedPhase
      : committed ? okResult(context.operationId, committed.markdown) : await loadAggregate(documentAtPending.bookId, verifyContext);
    const committedTombstone = committed?.book.tombstones?.find((item) => item.annotationId === id);
    const expectedTombstone = finalized.value.tombstones?.find((item) => item.annotationId === id);
    if (!finalAbsence.ok || finalAbsence.value.duplicateIds.size || lookupUnit(finalAbsence.value, id).count !== 0
        || (committed && (!committedTombstone || !expectedTombstone || !sameJsonValue(committedTombstone, expectedTombstone)
          || committed.book.annotations.some(item => item.annotationId === id) || committed.book.createdAt !== finalized.value.createdAt
          || !sameJsonValue(committed.book.note, capturedNote) || !sameJsonValue(committed.book.source, capturedSource)))) {
      return partial(context, 'deletion finalized but its final Markdown absence verification failed', {
        committedRevision: finalized.value.revision,
        annotationId: id,
        cause: finalAbsence.ok ? aggregateReadbackDetail(finalAbsence.value.aggregate) : finalAbsence.error,
      });
    }
    return okResult(context.operationId, {
      kind: 'annotation-removed', bookId: finalized.value.bookId, annotationId: id,
      revision: finalized.value.revision, mode,
    });
  }

  async function verifyReconcileSource(
    document: BookDocumentV3, context: OperationContext,
  ): Promise<Result<"source-missing" | "source-changed" | undefined>> {
    type Diagnosis = "source-missing" | "source-changed" | undefined;
    const failed = (message: string, cause: unknown): Result<Diagnosis> =>
      errorResult(context.operationId, createDomainError("failed", { message, cause }));
    const rejected = (message: string): Result<Diagnosis> =>
      errorResult(context.operationId, securityRejected(message));
    const conflict = (message: string): Result<Diagnosis> =>
      errorResult(context.operationId, createDomainError("conflict", { message }));
    const cancelled = (): Result<Diagnosis> =>
      errorResult(context.operationId, createDomainError("cancelled"));
    // Cleanup is independent from both the caller's Stop and parser access to the open context.
    const cleanupContext = { ...context, signal: new AbortController().signal };
    const source = { sourceId: document.bookId, format: "epub" as const, relativePath: document.source.path };
    const options = { expectedSha256: document.source.sha256 };
    const expectedSource = { ...source };
    const expectedOptions = { ...options };
    let initialBinding: BookNoteBinding | undefined;
    const readBinding = dependencies.workspaceStore.readBookNoteBinding?.bind(dependencies.workspaceStore);
    if (readBinding) {
      const first = await readBinding(document.bookId, context);
      if (!isResult(first)) return rejected("invalid reconcile BookNotes binding Result");
      if (!first.ok) return first;
      const error = validateBookNoteBinding(first.value);
      if (error || first.value.bookId !== document.bookId) {
        return errorResult(context.operationId, error ?? securityRejected("mismatched reconcile binding"));
      }
      initialBinding = { ...first.value };
    }
    if (context.signal.aborted) return cancelled();
    if (typeof dependencies.publicationService?.open !== "function") {
      return errorResult(context.operationId, createDomainError("unsupported", { message: "explicit source verification requires Publication.open" }));
    }
    let closeOnce: (() => unknown) | undefined;
    let verification: Result<Diagnosis>;
    try {
      const opened: unknown = await dependencies.publicationService.open(source, { ...context }, options);
      // An acquired handle is ours to close even when its Result envelope is rejected.
      const candidate = opened && typeof opened === "object" && "value" in opened ? opened.value : undefined;
      if (candidate && typeof candidate === "object" && "close" in candidate && typeof candidate.close === "function") {
        const close = candidate.close as (this: object, ctx: OperationContext) => unknown;
        closeOnce = async () => await close.call(candidate, cleanupContext);
      }

      if (!isResult(opened) || opened.operationId !== context.operationId) {
        verification = rejected("invalid source verification Result");
      } else if (!sameJsonValue(source, expectedSource) || !sameJsonValue(options, expectedOptions)) {
        verification = rejected("Publication changed source verification inputs");
      } else if (!opened.ok) {
        // Parser and cleanup failures are not evidence that the source is absent.
        switch (opened.error.code) {
          case "missing":
            verification = okResult(context.operationId, "source-missing");
            break;
          case "source-changed":
            verification = okResult(context.operationId, "source-changed");
            break;
          default:
            verification = errorResult(context.operationId, opened.error);
        }
      } else {
        const handle = opened.value;
        if (!handle || typeof handle !== "object" ||
            !["metadata", "navigation", "search", "captureLocator", "resolveLocator", "close"].every(key =>
              typeof (handle as Record<string, unknown>)[key] === "function")) {
          verification = rejected("invalid source verification handle");
        } else {
          const metadata: unknown = (handle as { metadata(): unknown }).metadata();
          if (!isJsonObject(metadata) || metadata.format !== expectedSource.format ||
              typeof metadata.title !== "string" || metadata.title.trim().length === 0 ||
              !Array.isArray(metadata.authors) || !metadata.authors.every(author => typeof author === "string" && author.trim().length > 0)) {
            verification = rejected("invalid source verification metadata");
          } else {
            verification = okResult(context.operationId, undefined);
          }
        }
      }
    } catch (cause) {
      verification = failed("explicit source verification threw", cause);
    }
    if (closeOnce) {
      try {
        const closed = await closeOnce();
        if (!isResult(closed) || closed.operationId !== context.operationId || !closed.ok || closed.value !== undefined) {
          return failed("source verification handle cleanup failed", { verification, close: closed });
        }
      } catch (cause) {
        return failed("source verification handle cleanup threw", { verification, cause });
      }
    }

    if (context.signal.aborted) return cancelled();
    if (!verification.ok) return verification;
    const afterVerification = await readDocument(document.bookId, context);
    if (!afterVerification.ok) return afterVerification;
    if (!sameJsonValue(afterVerification.value, document)) {
      return conflict("BookDocument changed during explicit source verification");
    }
    if (initialBinding && readBinding) {
      const fresh = await readBinding(document.bookId, context);
      if (!isResult(fresh)) return rejected("invalid source verification binding readback");
      if (!fresh.ok) return fresh;
      if (validateBookNoteBinding(fresh.value) || fresh.value.bookId !== initialBinding.bookId ||
          fresh.value.workspaceId !== initialBinding.workspaceId || fresh.value.notePath !== initialBinding.notePath) {
        return conflict("source verification workspace/note scope changed");
      }
    }
    const afterBinding = await readDocument(document.bookId, context);
    if (!afterBinding.ok) return afterBinding;
    if (!sameJsonValue(afterBinding.value, document)) {
      return conflict("BookDocument changed during source binding readback");
    }
    if (context.signal.aborted) return cancelled();
    return verification;
  }

  async function reconcileInternal(bookId: BookId, context: OperationContext): Promise<Result<ReconcileReport>> {
    if (!dependencies.bookNotes) return notesUnavailable(context);
    const diagnostics: ReconcileDiagnostic[] = [];
    let changed = false;
    const finish = (): Result<ReconcileReport> => okResult(context.operationId, makeReport(bookId, diagnostics));
    const stop = (error: DomainError): Result<ReconcileReport> => {
      if (!changed && error.code !== "partial") return errorResult(context.operationId, error);
      return partial(context, "reconciliation stopped after committed or uncertain recovery steps", {
        error, report: makeReport(bookId, diagnostics),
      });
    };
    try {
      const read = await readDocument(bookId, context);
      if (!read.ok) return read;
      let document = read.value;
      const firstState = await shared.loadReadingState(bookId, context);
      let missingStateIndex = -1;
      if (!firstState.ok) {
        if (firstState.error.code !== "missing") return firstState;
        missingStateIndex = diagnostics.length;
        diagnostics.push({ kind: "state-missing" });
      }
      const source = await verifyReconcileSource(document, context);
      if (!source.ok) return source;
      if (source.value) diagnostics.push({ kind: source.value });
      // Parser awaits can outlive a state edit. Only the latest read can diagnose missing State.
      const latestState = await shared.loadReadingState(bookId, context);
      if (!latestState.ok) {
        if (latestState.error.code !== "missing") return latestState;
        if (missingStateIndex < 0) diagnostics.push({ kind: "state-missing" });
      } else if (missingStateIndex >= 0) {
        diagnostics.splice(missingStateIndex, 1);
      }
      const notes = await loadAggregate(bookId, context);
      if (!notes.ok) {
        if (notes.error.code !== "missing") return notes;
        diagnostics.push({ kind: "note-missing" });
        return finish();
      }
      let view = notes.value;
      if (view.duplicateIds.size) {
        for (const annotationId of [...view.duplicateIds].sort()) diagnostics.push({ kind: "duplicate-conflict", annotationId });
        return finish();
      }
      // Broken source integrity is diagnostic-only; never clear annotations or repair SHA/locators automatically.
      if (source.value) return finish();
      if (!dependencies.workspaceStore.inspectOrdinaryHighlight &&
          (dependencies.workspaceStore.commitOrdinaryHighlight || unresolvedOrdinaryHighlights.has(bookId))) {
        return stop(createDomainError("partial", {
          message: "Transactional highlight inspection is unavailable", userAction: "resolve",
        }));
      }
      if (dependencies.workspaceStore.inspectOrdinaryHighlight) {
        const candidates = [
          ...(document.tombstones ?? []).filter(item => item.status === "pending").map(item => ({ kind: "remove" as const, annotationId: item.annotationId })),
          ...document.annotations.filter(item => item.projectionState === "pending").map(item => ({ kind: "create" as const, annotationId: item.annotationId })),
        ];
        const outstanding = await discoverHighlight(bookId, context);
        if (!outstanding.ok) return stop(outstanding.error);
        const duty = outstanding.value;
        if (duty && !candidates.some(item => item.kind === duty.kind && item.annotationId === duty.annotationId)) {
          // No pending row exists before the first Book write or after the last.
          // Never reinterpret a matching preimage as authority to write Markdown.
          const proof = await dependencies.workspaceStore.inspectOrdinaryHighlight(document, duty.kind, duty.annotationId, context, "terminal-only");
          if (!isResult(proof) || proof.operationId !== context.operationId)
            return stop(securityRejected("Invalid highlight settlement result"));
          if (!proof.ok) return stop(proof.error);
          if (proof.value !== "finalized") return stop(createDomainError("partial", {
            userAction: "resolve", message: "The original highlight pair could not be verified",
          }));
          const original = unresolvedOrdinaryHighlights.get(bookId);
          if (original?.annotationId === duty.annotationId && original.kind === duty.kind)
            unresolvedOrdinaryHighlights.delete(bookId);
          return finish();
        }
        // An unrelated reconcile write would change the exact pending image we need
        // for settlement. Resolve or stop on protected phases before generic repair.
        for (const { kind, annotationId } of duty ? [duty] : candidates) {
          const observation = await dependencies.workspaceStore.inspectOrdinaryHighlight(document, kind, annotationId, context, true);
          if (!isResult(observation) || observation.operationId !== context.operationId) {
            return stop(createDomainError("partial", {
              message: "Invalid highlight recovery observation", userAction: "resolve",
            }));
          }
          if (!observation.ok) return stop(observation.error);
          const status = observation.value;
          if (status === null && !duty) continue;
          if (status !== "pending-markdown" && status !== "finalizable" && status !== "finalized") {
            return stop(createDomainError("partial", {
              message: "Original highlight evidence is missing or unverified; never replay", userAction: "resolve",
            }));
          }
          if (status === "pending-markdown" || status === "finalizable") {
            // The root can arrive after the initial directory snapshot.
            unresolvedOrdinaryHighlights.set(bookId, { kind, annotationId });
            diagnostics.push({
              kind: kind === "remove" ? "delete-conflict" : status === "pending-markdown" ? "pending-missing-projection" : "projection-conflict",
              annotationId,
            });
            return finish();
          }
          if (status === "finalized") {
            const unresolved = unresolvedOrdinaryHighlights.get(bookId);
            if (unresolved?.kind === kind && unresolved.annotationId === annotationId) {
              unresolvedOrdinaryHighlights.delete(bookId);
            }
            diagnostics.push({ kind: kind === "remove" ? "recovered-delete" : "recovered-pending", annotationId });
            return finish();
          }
        }
      }
      const pendingDeletions = [...(document.tombstones ?? [])]
        .filter(item => item.status === "pending")
        .sort((a, b) => a.annotationId.localeCompare(b.annotationId));
      for (const tombstone of pendingDeletions) {
        const resumed = await resumePendingDeletion(document, tombstone, context, "recovered");
        if (!resumed.ok) {
          if (resumed.error.code !== "conflict") return stop(resumed.error);
          diagnostics.push({ kind: "delete-conflict", annotationId: tombstone.annotationId });
          if (changed) return stop(resumed.error);
          continue;
        }
        changed = true;
        diagnostics.push({ kind: "recovered-delete", annotationId: tombstone.annotationId });
        const refreshed = await readDocument(bookId, { ...context, signal: new AbortController().signal });
        if (!refreshed.ok) return stop(refreshed.error);
        document = refreshed.value;
      }
      if (changed) {
        // Deletion recovery can change both resources; its pre-recovery Markdown no longer proves ownership.
        const refreshed = await loadAggregate(bookId, context);
        if (!refreshed.ok) return stop(refreshed.error);
        view = refreshed.value;
        if (view.duplicateIds.size) return stop(createDomainError("conflict", { message: "duplicate Markdown identities appeared during recovery" }));
      }
      const units = new Map(view.aggregate.units.map(unit => [unit.annotationId, unit] as const));
      const annotationIds = new Set(document.annotations.map(item => item.annotationId));
      for (const unit of view.aggregate.units) {
        if (!annotationIds.has(unit.annotationId)) diagnostics.push({ kind: "orphan", annotationId: unit.annotationId });
      }
      const annotations = [...document.annotations].sort((a, b) => a.annotationId.localeCompare(b.annotationId));
      for (const annotation of annotations) {
        const { annotationId } = annotation;
        if (document.tombstones?.some(tombstone => tombstone.annotationId === annotationId)) continue;
        const unit = units.get(annotationId);
        let target: "consistent" | "detached";
        if (annotation.projectionState === "pending") {
          if (!unit) {
            diagnostics.push({ kind: "pending-missing-projection", annotationId });
            continue;
          }
          if (unit.excerpt !== annotation.excerpt) {
            diagnostics.push({ kind: "projection-conflict", annotationId });
            continue;
          }
          const locator = decodeEpubLocatorV3(annotation.locator);
          if (!locator.ok) {
            diagnostics.push({ kind: "projection-conflict", annotationId });
            continue;
          }
          // Recovery requires the exact unit from a supported canonical serializer.
          const binding = await creationBinding(document, context);
          if (!binding.ok) return stop(binding.error);
          const hash = await creationHash(document, annotation, binding.value, true);
          if (!hash.ok) return stop(hash.error);
          if (!hash.value.acceptedEntryHashes.includes(unit.entryHash) || noteValue(unit) !== null ||
              annotation.excerpt !== locator.value.payload.quote.exact) {
            diagnostics.push({ kind: "projection-conflict", annotationId });
            continue;
          }
          const readback = await creationBinding(document, context);
          if (!readback.ok) return stop(readback.error);
          if (!sameJsonValue(binding.value as unknown as JsonValue, readback.value as unknown as JsonValue)) {
            return stop(createDomainError("conflict", { message: "creation recovery binding changed during hash proof" }));
          }
          target = "consistent";
        } else if (annotation.projectionState === "consistent" && !unit) {
          target = "detached";
        } else {
          continue;
        }
        const updated = await updateProjection(document, annotation, unit, target, context);
        if (!updated.ok) return stop(updated.error);
        changed = true;
        document = updated.value;
        diagnostics.push({ kind: target === "consistent" ? "recovered-pending" : "detached", annotationId });
      }
      return finish();
    } catch (cause) {
      return stop(createDomainError("failed", { message: "reconciliation threw", cause }));
    }
  }

  async function updateProjection(
    captured: BookDocumentV3,
    original: AnnotationV3,
    expectedUnit: MarkdownUnit | undefined,
    projectionState: 'consistent' | 'detached',
    context: OperationContext,
  ): Promise<Result<BookDocumentV3>> {
    const annotationId = original.annotationId;

    const latest = await readDocument(captured.bookId, context);
    if (!latest.ok) return latest;

    const annotation = latest.value.annotations.find(item => item.annotationId === annotationId);
    if (
      !annotation ||
      !sameJsonValue(annotation, original) ||
      !sameJsonValue(latest.value.note, captured.note) ||
      !sameJsonValue(latest.value.source, captured.source) ||
      latest.value.tombstones?.some(tombstone => tombstone.annotationId === annotationId)
    ) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'annotation or source projection state changed during reconciliation',
        }),
      );
    }

    const aggregate = await loadAggregate(captured.bookId, context);
    if (!aggregate.ok) return aggregate;

    const located = lookupUnit(aggregate.value, annotationId);
    const projectionMatches = () => expectedUnit
      ? located.count === 1 && !!located.unit && sameSemanticUnit(expectedUnit, located.unit)
      : located.count === 0;
    if (aggregate.value.duplicateIds.size || !projectionMatches()) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'Markdown projection proof changed before reconciliation write',
        }),
      );
    }

    const next = buildNextDocument(latest.value, (timestamp) => ({
      ...latest.value,
      annotations: latest.value.annotations.map((annotation) =>
        annotation.annotationId === annotationId
          ? { ...annotation, projectionState, updatedAt: timestamp }
          : annotation,
      ),
    }));
    if (!next.ok) return errorResult(context.operationId, next.error);

    const written = await writeAndVerifyBook(
      next.value,
      latest.value,
      context,
      'projection reconciliation',
    );
    if (!written.ok) return written;

    // Book activation by itself cannot confirm that the Markdown projection is still current.
    const committedProof = await loadAggregate(captured.bookId, {
      ...context,
      signal: new AbortController().signal,
    });

    const committedLocated = committedProof.ok ? lookupUnit(committedProof.value, annotationId) : undefined;
    const committedProjectionMatches = () => expectedUnit
      ? !!committedLocated?.unit && committedLocated.count === 1 && sameSemanticUnit(expectedUnit, committedLocated.unit)
      : committedLocated?.count === 0;
    if (!committedProof.ok || committedProof.value.duplicateIds.size || !committedProjectionMatches()) {
      return partial(
        context,
        'projection reconciliation committed but its Markdown proof changed during activation',
        {
          committedRevision: written.value.revision,
          annotationId,
          projectionState,
          cause: committedProof.ok
            ? aggregateReadbackDetail(committedProof.value.aggregate)
            : committedProof.error,
        },
      );
    }

    return written;
  }

  async function saveState(bookId: BookId, intent: ReadingStatePatchPayload, context: OperationContext): Promise<Result<ReadingStateCommitOutcome>> {
    const book = await readDocument(bookId, context);
    if (!book.ok) return book;
    if (unknownBookResponsibility(book.value))
      return errorResult(context.operationId, createDomainError('partial', {
        message: 'Unsettled Book authority may still change the position\'s dependencies; inspect the original operation',
        userAction: 'resolve'
      }));

    const source = book.value.source;
    if ((source.path !== intent.expectedSource.path || source.sha256 !== intent.expectedSource.sha256 || source.byteSize !== intent.expectedSource.byteSize) &&
        !external?.matchesCommittedSourceRename(book.value, intent.expectedSource))
      return errorResult(context.operationId, createDomainError('conflict', { message: 'reading-state loaded source JSON identity changed; raw source bytes are not verified' }));

    const precondition: RevisionPrecondition = intent.expectedRevision === undefined
      ? intent.existingRevisionPrecondition!
      : { kind: 'update', expectedRevision: intent.expectedRevision };
    const latest = await shared.loadReadingState(bookId, context);
    if (!latest.ok && (latest.error.code !== 'missing' || precondition.kind !== 'create')) return latest;
    if (latest.ok && (precondition.kind !== 'update' || precondition.expectedRevision !== latest.value.revision))
      return errorResult(context.operationId, createDomainError('conflict', { message: 'reading-state revision precondition failed; keep the draft' }));
    if (intent.expectedSnapshot !== undefined && (!latest.ok || intent.expectedSnapshot.bookId !== bookId || !sameJsonValue(latest.value, intent.expectedSnapshot)))
      return errorResult(context.operationId, createDomainError('conflict', { message: 'confirmed shared reading-state snapshot changed; keep the draft' }));
    if (latest.ok && latest.value.revision >= Number.MAX_SAFE_INTEGER)
      return errorResult(context.operationId, createDomainError('conflict', { message: 'reading-state revision cannot advance' }));

    const encoded = encodeEpubLocatorV3(intent.resume.locator, true);
    if (!encoded.ok) return errorResult(context.operationId, invalidInput('invalid resume locator', encoded.issues));
    // A legacy chapter-only draft cannot overwrite a verified semantic point.
    const prior = latest.ok ? latest.value.resume?.locator : undefined;
    if (!epubImagePointFromLocator(encoded.value) && isEmptyEpubPoint(encoded.value) && prior &&
        (epubImagePointFromLocator(prior) || !isEmptyEpubPoint(prior)))
      return errorResult(context.operationId, createDomainError('conflict', { message: 'chapter-only reading position cannot replace a semantic point' }));

    const timestamp = now();
    if (!isUtcTimestamp(timestamp))
      return errorResult(context.operationId, createDomainError('failed', { message: 'invalid reading-state clock' }));
    const { locator: _locator, ...resumeFields } = intent.resume;
    const resume = { ...resumeFields, locator: encoded.value, updatedAt: timestamp };
    const next = validateReadingStateV3({
      ...(latest.ok ? latest.value : { kind: 'ob-ebook-reading-state', schemaVersion: 1, bookId }),
      revision: latest.ok ? latest.value.revision + 1 : 0,
      resume,
      ...(intent.portableView !== undefined ? { portableView: intent.portableView } : {}),
      ...(intent.lastOpenedAt !== undefined ? { lastOpenedAt: intent.lastOpenedAt } : {})
    });
    if (!next.ok) return errorResult(context.operationId, securityRejected('invalid proposed reading state', next.issues));
    if (context.signal.aborted)
      return errorResult(context.operationId, createDomainError('cancelled'));

    const verification = { ...context, signal: new AbortController().signal };
    let written: Result<unknown>;
    try {
      // Once admitted, exactly this source and prior State snapshot guard activation.
      written = await dependencies.workspaceStore.writeState({
        bookId, precondition, payload: next.value, expectedSource: source,
        ...(latest.ok ? { expectedState: latest.value } : {})
      }, context);
    } catch (cause) {
      let observed: unknown;
      try { observed = await shared.loadReadingState(bookId, verification); }
      catch (readCause) { observed = { readCause }; }
      return partial(context, 'reading-state write threw; activation is uncertain and the draft must be retained', { cause, observed });
    }
    if (!isResult(written)) return partial(context, 'reading-state write returned an invalid Result; activation uncertain', written);

    const commitDetail = !written.ok ? verifiedReadingStateCommitDetail(written.error) : undefined;
    const retainedCleanup = written.ok && isJsonObject(written.value) && isJsonObject(written.value.cleanup) && written.value.cleanup.status === 'retained'
      ? written.value.cleanup : undefined;
    const cleanupWarning = retainedCleanup
      ? createDomainError('partial', { message: 'Reading state was saved; working-copy retirement is pending', cause: { cleanup: retainedCleanup } })
      : !written.ok ? written.error : undefined;
    if (!written.ok && (!commitDetail || !sameJsonValue(commitDetail.state, next.value))) return written;

    if (commitDetail) {
      // A Store receipt cannot replace independent workspace and source authority.
      const validated = dependencies.workspaceStore.validateWorkspace
        ? await dependencies.workspaceStore.validateWorkspace(verification, commitDetail.workspaceId)
        : undefined;
      if (!validated?.ok)
        return partial(context, 'reading-state commit cleanup warning could not revalidate workspace', { written, validated });
      const currentBook = await readDocument(bookId, verification);
      if (!currentBook.ok || !sameJsonValue(currentBook.value.source, source))
        return partial(context, 'reading-state commit cleanup warning could not revalidate source', { written, currentBook });
    }

    let readback: Result<ReadingStateSnapshot>;
    try { readback = await shared.loadReadingState(bookId, verification); }
    catch (cause) { return partial(context, 'reading-state committed but independent readback threw', cause); }
    if (!readback.ok || !sameJsonValue(readback.value, next.value))
      return partial(context, 'reading-state committed but independent readback failed or changed; keep the draft', readback);

    if (latest.ok) for (const lineage of stateLineages.get(bookId) ?? [])
      if (sameJsonValue(lineage.current, latest.value)) lineage.current = structuredClone(readback.value);
    observedStates.set(bookId, structuredClone(readback.value));
    trimObserved(observedStates);
    // Notify only after independent readback, never from a retained draft.
    for (const listener of [...stateCommitListeners]) listener({ bookId, revision: readback.value.revision });
    return okResult(context.operationId, {
      kind: commitDetail || retainedCleanup ? 'committed-cleanup-pending' : 'committed',
      state: readback.value,
      ...(cleanupWarning ? { cleanupWarning } : {}),
    });
  }

  function submitStatePatch(bookId: BookId, patch: ReadingStatePatch, context: OperationContext): Promise<Result<ReadingStateCommitOutcome>> {
    const scopeError = validateScopedContext(bookId, context);
    if (scopeError) return Promise.resolve(errorResult(context?.operationId, scopeError));
    const patchError = validateReadingStatePatch(patch);
    if (patchError) return Promise.resolve(errorResult(context.operationId, patchError));
    let captured: ReadingStatePatchPayload;
    try { captured = structuredClone(patch.payload) as ReadingStatePatchPayload; }
    catch (cause) {
      return Promise.resolve(errorResult(context.operationId, invalidInput('reading-state patch could not be captured', cause)));
    }
    const operationContext = { ...context };
    const maintenance = backupBarrier;
    return writeBuffer.barrier(bookId, () => {
      const failed = writeBuffer.blockingFailure(bookId, 'reading-state');
      return failed
        ? Promise.resolve(errorResult(operationContext.operationId, failed.error ?? createDomainError('conflict', { message: 'Unsettled work still affects reading-state authority' })))
        : enqueue(bookId, operationContext, () => saveState(bookId, captured, operationContext), maintenance ?? null);
    });
  }

  async function unqueued<T>(
    context: OperationContext,
    run: (captured: OperationContext) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    if (recoveryMaintenance) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message: 'workspace recovery is in progress',
        }),
      );
    }

    const captured = { ...context };
    const maintenance = backupBarrier;
    unqueuedOperations++;
    let operation: Promise<Result<T>> | undefined;

    try {
      operation = maintenance
        ? maintenance.then(() => run(captured))
        : run(captured);
      unqueuedTails.add(operation);
      return await operation;
    } finally {
      if (operation) {
        unqueuedTails.delete(operation);
      }
      unqueuedOperations--;
    }
  }

  async function recover<T>(
    context: OperationContext,
    run: (() => Promise<Result<T>>) | undefined,
  ): Promise<Result<T>> {
    const contextError = operationContextError(context);
    if (contextError) {
      return errorResult(context?.operationId, contextError);
    }

    if (disposed || context.signal.aborted) {
      return errorResult(
        context.operationId,
        createDomainError('cancelled'),
      );
    }

    if (
      deletingBookRecords ||
      backupBusy ||
      recoveryRunning ||
      tails.size ||
      writeBuffer.pending().length ||
      hasBookUncertainty() ||
      subscriptions.size ||
      externalStarted ||
      unqueuedOperations
    ) {
      return errorResult(
        context.operationId,
        createDomainError('conflict', {
          message:
            'workspace recovery requires an inactive runtime with no accepted operations or subscriptions',
        }),
      );
    }

    if (!run) {
      return errorResult(
        context.operationId,
        createDomainError('unsupported', {
          message: 'workspace recovery is unavailable',
        }),
      );
    }

    // Only the running call is released below. The owning lifecycle keeps maintenance fenced.
    recoveryMaintenance = true;
    recoveryRunning = true;
    try {
      return await run();
    } catch (cause) {
      return errorResult(
        context.operationId,
        createDomainError('partial', {
          message:
            'workspace recovery interrupted; retained roots require inspection',
          cause,
        }),
      );
    } finally {
      recoveryRunning = false;
    }
  }

  function acquireBookLineage(bookId: BookId, base: BookDocumentV3, internalSnapshot = false): BufferedBookLineage {
    const group = lineages.get(bookId) ?? new Set<BufferedBookLineage>();
    let owner: BufferedBookLineage | undefined;
    for (const candidate of [...group]) {
      if (sameJsonValue(candidate.base, base)) {
        owner = candidate;
        break;
      }
    }
    if (!owner) {
      // Observations from the service cache are privately owned and never edited in place.
      const snapshot = internalSnapshot ? base : structuredClone(base);
      owner = { base: snapshot, current: snapshot, users: 0, onlyColors: true };
      group.add(owner);
    }
    owner.users += 1;
    lineages.set(bookId, group);
    return owner;
  }
  function ownTicket(result: Result<BufferedReaderWriteTicket>, work: BufferedWork): Result<BufferedReaderWriteTicket> {
    // Failed entries still own their original proof until explicit discard/recovery.
    // Promise settlement alone must not sever siblings' independently verified lineage.
    if (!result.ok) { releaseLineage(work); return result; }
    if (work.kind !== "knowledge") return result;
    const { intent, authority } = work;
    const { bookId } = intent;
    const original = work.lineage?.base.annotations.find(item => item.annotationId === intent.annotationId);
    const decoded = original && decodeEpubLocatorV3(original.locator);
    const selector = intent.kind === "create-highlight" ? intent.locator : decoded?.ok ? decoded.value : undefined;
    const source = intent.kind === "create-highlight" ? intent.expectedSource : authority?.source;
    let previous: Promise<Result<BufferedReaderWriteOutcome>> = result.value.completion;
    const highlightAction: NonNullable<BufferedReaderWriteTicket["highlightAction"]> = (action, entryHash, context) => {
      const error = validateScopedContext(bookId, context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      if (disposed || context.signal.aborted) return Promise.resolve(errorResult(context.operationId, createDomainError("cancelled")));
      if (!action || action.kind !== "remove-highlight" && (action.kind !== "set-color" || !isAnnotationColor(action.color))) {
        return Promise.resolve(errorResult(context.operationId, invalidInput("invalid buffered highlight action")));
      }
      const captured = { ...context }, requested = { ...action }, maintenance = backupBarrier;
      const dependency = previous;
      let settle!: (result: Result<DataOutcome>) => void;
      const completion = new Promise<Result<DataOutcome>>(resolve => { settle = resolve; });
      const tracked = { bookId, completion };
      highlightActions.add(tracked);
      previous = completion;
      const run = async (): Promise<Result<DataOutcome>> => {
        const prior = await dependency;
        if (!prior.ok) return errorResult(captured.operationId, prior.error);
        const failed = writeBuffer.pending(bookId).find(item => item.phase === "failed" && item.kind !== "reading-state");
        if (failed?.error) return errorResult(captured.operationId, failed.error);
        if (hasBookUncertainty(bookId)) {
          return errorResult(captured.operationId, createDomainError("partial", {
            message: "An original Book activation still needs independent settlement", userAction: "resolve",
          }));
        }
        const originalResult = await result.value.completion;
        if (!originalResult.ok) return errorResult(captured.operationId, originalResult.error);
        const original = originalResult.value;
        const conflict = () => errorResult<DataOutcome>(captured.operationId, createDomainError("conflict", {
          message: "The original highlight changed",
        }));
        if ((original.kind !== "annotation-created" && original.kind !== "color-updated") ||
            !source || !selector || original.bookId !== bookId || prior.value.kind === "annotation-removed") {
          return conflict();
        }
        const expectedHash = original.kind === "annotation-created" ? original.entryHash : entryHash;
        return withNoteMutation<DataOutcome>(bookId, captured, async scoped => {
          const projection = await queryProjection(bookId, scoped);
          if (!projection.ok) return projection;
          const { book, entries } = projection.value;
          const entry = entries.find(candidate => candidate.annotationId === original.annotationId);
          if (entry?.state !== "consistent" || !expectedHash || entry.entryHash !== expectedHash ||
              !entry.locator || entry.locator.payload.href !== selector.payload.href ||
              !sameJsonValue(entry.locator.payload.range, selector.payload.range) ||
              !sameJsonValue(entry.locator.payload.quote, selector.payload.quote) ||
              !sameJsonValue(book.source, source) || (authority && book.createdAt !== authority.createdAt)) {
            return conflict();
          }
          if (requested.kind === "remove-highlight") {
            return deleteAnnotation({
              kind: requested.kind, bookId, annotationId: original.annotationId, expectedEntryHash: expectedHash,
            }, scoped, book);
          }
          return setColor({
            kind: requested.kind, bookId, annotationId: original.annotationId,
            color: requested.color, expectedRevision: book.revision as number,
          }, scoped, book);
        });
      };
      // Reserve now: close, switch and backup drain this lane below their watermark.
      const operation = writeBuffer.barrier(bookId, () => enqueue<DataOutcome>(bookId, captured, run, maintenance ?? null));
      void operation.then(result => {
        highlightActions.delete(tracked);
        settle(result);
      }, cause => {
        highlightActions.delete(tracked);
        settle(errorResult(captured.operationId, createDomainError("failed", { message: "Queued highlight action failed", cause })));
      });
      return completion;
    };
    return { ...result, value: { ...result.value, highlightAction } };
  }

  function commitOriginalAssets(
    method: 'continueBookAssetImport' | 'settleBookAssetImport',
    input: AssetImportContinuationCommitRequest,
    context: OperationContext,
  ): Promise<Result<AssetImportOutcome>> {
    const contextError = operationContextError(context);
    if (contextError) {
      return Promise.resolve(
        errorResult(context?.operationId, contextError),
      );
    }

    const request = captureAssetImportContinuationCommitRequest(input);
    if (
      !request ||
      (context.bookId !== undefined && context.bookId !== request.bookId)
    ) {
      return Promise.resolve(
        errorResult(
          context.operationId,
          securityRejected('invalid original import commit scope'),
        ),
      );
    }

    const captured = { ...context, bookId: request.bookId };
    if (disposed || captured.signal.aborted) {
      return Promise.resolve(
        errorResult(
          captured.operationId,
          createDomainError('cancelled'),
        ),
      );
    }

    if (deletingBookRecords) {
      return Promise.resolve(
        errorResult(captured.operationId, recordDeletionBusy()),
      );
    }

    const issued = originalPreviews.get(request.bookId);
    if (
      !issued ||
      issued.operationRoot !== request.operationRoot ||
      issued.previewId !== request.previewId
    ) {
      return Promise.resolve(
        errorResult(
          captured.operationId,
          createDomainError('stale', {
            message: 'Obtain an original import preview from this service again',
          }),
        ),
      );
    }

    // Consume the exact issued preview before this call can wait behind another operation.
    originalPreviews.delete(request.bookId);
    importGeneration++;
    const maintenance = backupBarrier;

    const operation = writeBuffer.barrier(request.bookId, () =>
      enqueue(
        request.bookId,
        captured,
        () => shared[method]!(request, captured),
        maintenance ?? null,
      ),
    );
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    importTails.add(tail);
    void tail.then(() => {
      importTails.delete(tail);
    });

    return operation;
  }

  async function applyLibraryRemoval(
    intent: SetLibraryRemovalRequest,
    captured: OperationContext,
    isCurrent: () => boolean = () => !disposed && !recoveryMaintenance,
    guard?: (context: OperationContext) => Promise<Result<void>>,
    returning?: import('./adapter-contracts').LibraryReturnWitness,
  ): Promise<Result<LibraryRemovalUpdatedOutcome>> {
    const store = dependencies.workspaceStore;
    const blocked = await guardBookMutation(intent.bookId, captured);
    if (blocked) return errorResult(captured.operationId, blocked);
    const writeRemoval = store.writeLibraryRemoval?.bind(store);
    const failure = (code: 'unsupported' | 'source-changed' | 'conflict', message: string, operation = captured): Result<never> =>
      errorResult(operation.operationId, createDomainError(code, { message }));

    if (!store.validateWorkspace || !writeRemoval) {
      return failure('unsupported', 'Library removal requires a verified workspace and conditional Book activation');
    }

    const verifyWorkspace = async (operation: OperationContext): Promise<Result<unknown>> => {
      const verified = await store.validateWorkspace!(operation, intent.workspaceId);
      if (!isResult(verified) || verified.operationId !== operation.operationId ||
          (verified.ok && verified.value?.workspaceId !== intent.workspaceId)) {
        return errorResult(operation.operationId, securityRejected('Library removal workspace identity changed'));
      }
      return verified;
    };

    const verifyOriginalSource = async (
      document: LibraryRemovalUpdatedOutcome['book'],
      operation: OperationContext,
    ): Promise<Result<void>> => {
      const vault = dependencies.vaultAdapter;
      if (!vault || workspacePaths(vault).V3_ROOT !== locationPaths.V3_ROOT) {
        return failure('unsupported', 'Putting a book back requires the original source in the verified workspace Vault', operation);
      }
      const path = locationPaths.v3VaultPath(document.source.path);
      if (typeof path !== 'string') return errorResult(operation.operationId, path);

      const read = await vault.read(path, operation);
      if (!isResult(read) || read.operationId !== operation.operationId) {
        return errorResult(operation.operationId, securityRejected('Invalid library restoration source read Result'));
      }
      if (!read.ok) return read;
      if (!ArrayBuffer.isView(read.value) || Object.prototype.toString.call(read.value) !== '[object Uint8Array]') {
        return errorResult(operation.operationId, securityRejected('Invalid library restoration source bytes'));
      }
      if (!(await matchesBookSource(read.value, document.source))) {
        return failure('source-changed', 'The original EPUB is missing or no longer matches this book', operation);
      }
      const verified = await verifyWorkspace(operation);
      return verified.ok ? okResult(operation.operationId, undefined) : verified;
    };

    const workspace = await verifyWorkspace(captured);
    if (!workspace.ok) return workspace;
    if (hasBookUncertainty(intent.bookId)) {
      return partial(captured, 'An original Book activation still needs independent settlement');
    }

    const latest = await readDocument(intent.bookId, captured);
    if (!latest.ok) return latest;
    if (!sameJsonValue(latest.value, intent.expectedDocument)) {
      return failure('conflict', 'Reload the book: its library removal state changed');
    }
    if (!intent.removed) {
      const source = await verifyOriginalSource(latest.value, captured);
      if (!source.ok) return source;
    }

    const next = buildNextDocument(latest.value, (time) => {
      const libraryMetadata = { ...latest.value.libraryMetadata };
      if (intent.removed) {
        libraryMetadata.removedFromLibraryAt = time;
      } else {
        delete libraryMetadata.removedFromLibraryAt;
      }
      return { ...latest.value, libraryMetadata };
    });
    if (!next.ok) return errorResult(captured.operationId, next.error);
    if (guard) {
      const allowed = await guard(captured);
      if (!allowed.ok) return allowed;
    }
    if (captured.signal.aborted || !isCurrent()) {
      return errorResult(captured.operationId, createDomainError('cancelled'));
    }

    try {
      const command = {
        bookId: intent.bookId,
        payload: next.value,
        expectedDocument: latest.value,
        precondition: { kind: 'update' as const, expectedRevision: latest.value.revision },
      };
      const written = await (returning
        ? writeRemoval(command, intent.workspaceId, isCurrent, captured, returning)
        : writeRemoval(command, intent.workspaceId, isCurrent, captured));
      if (!isResult(written) || written.operationId !== captured.operationId ||
          (written.ok && written.value?.revision !== next.value.revision)) {
        return partial(captured, 'Library removal returned an invalid write result; reload the book');
      }
      if (!written.ok) return written;

      const independent: OperationContext = { ...captured, signal: new AbortController().signal };
      const readback = await readDocument(intent.bookId, independent);
      if (!readback.ok || !sameJsonValue(readback.value, next.value)) {
        return partial(captured, 'Library removal could not be verified; reload the book');
      }
      const workspaceAfter = await verifyWorkspace(independent);
      if (!workspaceAfter.ok) {
        return partial(captured, 'Library removal could not be verified; reload the book');
      }
      if (!intent.removed) {
        const source = await verifyOriginalSource(readback.value, independent);
        if (!source.ok) {
          return partial(captured, 'The book was put back, but its original EPUB could not be verified afterward; reload the book', source.error);
        }
      }
      advanceOwnedBook(latest.value, readback.value);
      return okResult(captured.operationId, { kind: 'library-removal-updated', book: readback.value });
    } catch (cause) {
      return partial(captured, 'Library removal outcome could not be verified; reload the book', cause);
    }
  }

  function placeRegisteredSource(
    intent: RestoreBookSourceRequest,
    context: OperationContext,
    importIdle: () => boolean,
    guard?: (context: OperationContext) => Promise<Result<void>>,
  ): Promise<Result<RestoreBookSourceOutcome>> {
    const vault = dependencies.vaultAdapter;
    const store = dependencies.workspaceStore;
    const validateWorkspace = store.validateWorkspace?.bind(store);
    const resolveOwner = store.resolveBookIdBySourcePath?.bind(store);
    if (!vault || !validateWorkspace || !resolveOwner || workspacePaths(vault).V3_ROOT !== locationPaths.V3_ROOT) {
      return Promise.resolve(errorResult(context.operationId, createDomainError('unsupported', {
        message: 'Original EPUB recovery requires the verified workspace Vault and source ownership lookup',
      })));
    }

    const path = locationPaths.v3VaultPath(intent.expectedSource.path);
    if (typeof path !== 'string') {
      return Promise.resolve(errorResult(context.operationId, path));
    }
    if (hasBookUncertainty(intent.bookId)) {
      return Promise.resolve(partial(context, 'An original Book activation still needs independent settlement'));
    }

    return restoreBookSource({
      vault,
      path,
      verifyWorkspace: (operation) => validateWorkspace(operation, intent.workspaceId),
      readBook: (operation) => readDocument(intent.bookId, operation),
      resolveOwner: async (operation) => {
        if (guard) {
          const allowed = await guard(operation);
          if (!allowed.ok) return allowed;
        }
        return resolveOwner(path, { ...operation, bookId: undefined }, 'portable');
      },
      runtimeCurrent: () => !disposed && !recoveryMaintenance,
      importIdle,
    }, intent, context);
  }

  function reuseBackupBook(importIdle: () => boolean): import('./asset-import').AssetImportReuse {
    return async ({ workspaceId, markerSha256, book, source, action, guard }, context) => {
      const current = () => !disposed && !recoveryMaintenance && importIdle();
      if (!current() || context.signal.aborted) {
        return errorResult(context.operationId, createDomainError('cancelled'));
      }

      const guarded = await guard(context);
      if (!guarded.ok) return guarded;

      // Placement and shelf admission have separate observations. A late Stop never licenses replay.
      const sourceRequest = {
        workspaceId,
        bookId: book.bookId,
        expectedSource: { ...book.source },
        bytes: source,
      };
      const placed = await placeRegisteredSource(
        { ...sourceRequest, ...(action === 'return-to-library' ? { verifyOnly: true as const } : {}) },
        context,
        importIdle,
        operation => guard(operation, 'placement'),
      );
      if (!placed.ok) return placed;
      if (action !== 'return-to-library' && placed.value.status !== 'restored') {
        return errorResult(context.operationId, createDomainError('stale', {
          message: 'The original EPUB appeared after confirmation. Check the book again.',
        }));
      }

      if (action !== 'restore-source') {
        const shelf = await applyLibraryRemoval(
          { workspaceId, bookId: book.bookId, expectedDocument: book, removed: false },
          context,
          current,
          operation => guard(operation, 'present'),
          { markerSha256, source: book.source },
        );
        if (!shelf.ok) {
          if (placed.value.status !== 'restored') return shelf;

          // Placement may have succeeded before the initiating operation was cancelled.
          const reverified = await placeRegisteredSource(
            { ...sourceRequest, verifyOnly: true },
            { ...context, signal: new AbortController().signal },
            () => true,
            async operation => {
              const observed = await readDocument(book.bookId, operation);
              const marker = await dependencies.vaultAdapter!.read(locationPaths.V3_MARKER, operation);
              if (observed.ok && observed.value.createdAt === book.createdAt && marker.ok &&
                await sha256Hex(marker.value) === markerSha256) {
                return okResult(operation.operationId, undefined);
              }
              return errorResult(operation.operationId, createDomainError('stale'));
            },
          );
          if (reverified.ok) {
            return partial(context, 'The original EPUB is in place, but adding the book to the library was not confirmed.', {
              kind: 'backup-book-source-restored-shelf-unconfirmed', workspaceId, bookId: book.bookId,
              sourceStagingRetained: placed.value.stagingRetained === true, error: shelf.error,
            });
          }
          return partial(context, 'Original EPUB placement or library membership could not be reverified. Check the book before retrying.', shelf.error);
        }
      }

      return okResult(context.operationId, placed.value.stagingRetained ? { sourceStagingRetained: true } : {});
    };
  }

  const sourceRecovery = dependencies.vaultAdapter && createLibrarySourceRecovery({
    vault: dependencies.vaultAdapter,
    store: dependencies.workspaceStore,
    readBook: readDocument,
    current: () => !disposed && !recoveryMaintenance,
    restore: (request, c) => service.restoreBookSource!(request, c),
  });

  const commitReadingRecords = (mode: 'import' | 'replace'): NonNullable<ReaderDataService['commitBookRecordImport']> =>
    async (input, token, context, hostStillCurrent = () => true) => {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError);
      if (!bookRecordImport) {
        return errorResult(context.operationId, createDomainError('unsupported'));
      }

      const target = captureBookSourceTarget(input);
      if (!target) return errorResult(context.operationId, invalidInput('Invalid existing Book source scope'));
      const { bookId } = target;
      const scopedError = validateScopedContext(bookId, context);
      if (scopedError) return errorResult(context.operationId, scopedError);
      const operation = { ...context, bookId };

      if (disposed || operation.signal.aborted) {
        return errorResult(operation.operationId, createDomainError('cancelled'));
      }
      if (deletingBookRecords || recoveryMaintenance || backupBusy || assetCleanupControllers.size ||
        importTails.size || tails.has(bookId) || writeBuffer.pending(bookId).length ||
        hasBookUncertainty(bookId) || [...highlightActions].some(action => action.bookId === bookId)) {
        return errorResult(operation.operationId, createDomainError('conflict', {
          message: 'Finish pending reading and library work before importing records',
        }));
      }

      importingBookRecords = deletingBookRecords = bookId;
      const generation = importGeneration;
      try {
        const current = (canonicalNotePath?: string) => {
          if (importTails.size || importGeneration !== generation || importingBookRecords !== bookId) return false;
          try {
            return hostStillCurrent(canonicalNotePath) === true;
          } catch {
            return false;
          }
        };
        const result = await bookRecordImport.commit(target, token, operation, current, mode);
        if (result.ok || result.error.code === 'partial') {
          observedBooks.delete(bookId);
          observedStates.delete(bookId);
          ownedCommits.delete(bookId);
          originalPreviews.delete(bookId);
        }
        return result;
      } finally {
        importingBookRecords = deletingBookRecords = undefined;
      }
    };

  const service: ReaderDataService = {
    workspaceRoot: locationPaths.V3_ROOT,
    ...shared,
    ...(bookRecordImport
      ? {
          listBookRecordImportBackups: (target, context) =>
            unqueued(context, op => bookRecordImport.list(target, op)),
          previewBookRecordImport: (target, selection, context) =>
            unqueued(context, op => bookRecordImport.preview(target, selection, op)),
          commitBookRecordImport: commitReadingRecords('import'),
          commitBookRecordReplacement: commitReadingRecords('replace'),
        }
      : {}),
    ...(sourceRecovery
      ? {
          resolveRemovedBookSource: (target, context) =>
            sourceRecovery.resolveRemovedBookSource(target, context),
          restoreBookSourceFromBackup: (target, context) =>
            sourceRecovery.restoreBookSourceFromBackup(target, context),
          async restoreMissingBookRecords(request, context) {
            const contextError = operationContextError(context);
            if (contextError) return errorResult(context?.operationId, contextError);
            const intent = captureRestoreMissingBookRecords(request);
            if (!intent) {
              return errorResult(
                context.operationId,
                invalidInput('Invalid reading-record recovery request'),
              );
            }
            const { bookId } = intent;
            const scopeError = validateScopedContext(bookId, context);
            if (scopeError) return errorResult(context.operationId, scopeError);
            if (disposed || recoveryMaintenance || context.signal.aborted) {
              return errorResult(
                context.operationId,
                recoveryMaintenance ? createDomainError('conflict') : createDomainError('cancelled'),
              );
            }
            const captured = { ...context, bookId };
            const maintenance = backupBarrier;
            const generation = importGeneration;
            unqueuedOperations++;
            try {
              return await writeBuffer.barrier(bookId, () =>
                enqueue(
                  bookId,
                  captured,
                  () => hasBookUncertainty(bookId)
                    ? Promise.resolve(partial(captured, 'An original Book activation still needs independent settlement'))
                    : sourceRecovery.restoreMissingBookRecords(
                        intent,
                        captured,
                        () => !importTails.size && generation === importGeneration,
                      ),
                  maintenance ?? null,
                ),
              );
            } finally {
              unqueuedOperations--;
            }
          },
        }
      : {}),
    retireForWorkspaceChange(context) {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError);
      if (disposed || context.signal.aborted) {
        return errorResult(context.operationId, createDomainError('cancelled'));
      }
      if (
        deletingBookRecords || recoveryMaintenance || backupBusy || recoveryRunning ||
        tails.size || writeBuffer.pending().length || hasBookUncertainty() ||
        unqueuedOperations || importTails.size || assetCleanupControllers.size
      ) {
        return errorResult(
          context.operationId,
          createDomainError('conflict', { message: 'Finish accepted reading, import or maintenance work before changing the library' }),
        );
      }
      // Retiring admission is one-way. The host still owns watcher disposal.
      recoveryMaintenance = true;
      return okResult(context.operationId, undefined);
    },
    setLibraryMark(
      request: SetLibraryMarkRequest,
      context: OperationContext,
    ): Promise<Result<LibraryMarkUpdatedOutcome>> {
      const scopeError = validateScopedContext(request?.bookId, context);
      if (scopeError) return Promise.resolve(errorResult(context?.operationId, scopeError));
      const requestError = validateSetLibraryMarkRequest(request);
      if (requestError) return Promise.resolve(errorResult(context.operationId, requestError));
      if (disposed || recoveryMaintenance) {
        return Promise.resolve(errorResult(
          context.operationId,
          disposed ? createDomainError('cancelled') : createDomainError('conflict'),
        ));
      }
      let intent: SetLibraryMarkRequest;
      try {
        intent = structuredClone(request);
      } catch (cause) {
        return Promise.resolve(errorResult(
          context.operationId,
          invalidInput('Library-mark request could not be captured', cause),
        ));
      }
      const { bookId } = intent;
      const captured = { ...context };
      const maintenance = backupBarrier;
      const observed = intent.expectedDocument ?? observedBooks.get(bookId);
      const lineage = observed && observed.revision === intent.expectedRevision
        ? acquireBookLineage(bookId, observed)
        : undefined;
      return writeBuffer.barrier<Result<LibraryMarkUpdatedOutcome>>(bookId, () =>
        enqueue<LibraryMarkUpdatedOutcome>(bookId, captured, async () => {
          const blocked = await guardBookMutation(bookId, captured);
          if (blocked) return errorResult(captured.operationId, blocked);
          const latest = await readDocument(bookId, captured);
          if (!latest.ok) return latest;
          const field = libraryMarkField(intent.mark);
          const value = intent.value;
          if ((latest.value.libraryMetadata?.[field] !== undefined) === value) {
            return okResult(captured.operationId, {
              kind: 'library-mark-updated', book: latest.value, reused: true,
            });
          }
          const forwarded = lineage && sameJsonValue(latest.value, lineage.current);
          if (
            !observed || observed.revision !== intent.expectedRevision ||
            (!forwarded && !sameJsonValue(latest.value, observed))
          ) {
            return errorResult(
              captured.operationId,
              createDomainError('conflict', { message: 'Reload the book: its library-mark baseline is missing or changed' }),
            );
          }
          const next = buildNextDocument(latest.value, timestamp => {
            const libraryMetadata = { ...latest.value.libraryMetadata };
            if (intent.value) libraryMetadata[field] = timestamp;
            else delete libraryMetadata[field];
            return { ...latest.value, libraryMetadata };
          });
          if (!next.ok) return errorResult(captured.operationId, next.error);
          const artifacts = dependencies.workspaceStore.artifacts;
          if (!artifacts) {
            return errorResult(
              captured.operationId,
              createDomainError('unsupported', { message: 'This Store cannot manage library-mark working copies' }),
            );
          }
          const written = await artifacts.run(
            { kind: 'library-mark', bookId, mark: intent.mark, value },
            captured,
            write => writeAndVerifyBook(next.value, latest.value, captured, 'library mark', { scopedWriter: write }),
          );
          if (!written.ok) return written;
          const { book, cleanup } = written.value;
          for (const listener of [...(externalListeners.get(bookId) ?? [])]) {
            listener({ bookId, payload: { kind: 'library-mark-updated', revision: book.revision } });
          }
          return okResult(captured.operationId, {
            kind: 'library-mark-updated', book, reused: false, cleanup,
          });
        }, maintenance ?? null),
      ).finally(() => {
        if (lineage && --lineage.users === 0) lineages.get(bookId)?.delete(lineage);
      });
    },
    async deleteRemovedBookRecords(input, context, hostStillCurrent = () => true) {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError);
      const request = captureDeleteRemovedBookRecords(input);
      if (!request) {
        return errorResult(context.operationId, invalidInput('Invalid removed Book record scope'));
      }
      const { bookId } = request;
      const scopeError = validateScopedContext(bookId, context);
      if (scopeError) return errorResult(context.operationId, scopeError);
      const operation = { ...context, bookId };
      if (disposed || operation.signal.aborted) {
        return errorResult(operation.operationId, createDomainError('cancelled'));
      }
      if (deletingBookRecords) return errorResult(operation.operationId, recordDeletionBusy());
      if (backupBusy || recoveryMaintenance || assetCleanupControllers.size || importTails.size) {
        return errorResult(
          operation.operationId,
          createDomainError('conflict', { message: 'Another library or maintenance operation is running' }),
        );
      }
      if (
        tails.has(bookId) || writeBuffer.pending(bookId).length || hasBookUncertainty(bookId) ||
        [...highlightActions].some(action => action.bookId === bookId)
      ) {
        return errorResult(
          operation.operationId,
          createDomainError('conflict', { message: 'Finish pending saves before deleting reading records' }),
        );
      }
      const vault = dependencies.vaultAdapter;
      if (!vault?.prepareRemovedBookRecordDisposal) {
        return errorResult(
          operation.operationId,
          createDomainError('unsupported', { message: 'Native record deletion is unavailable' }),
        );
      }
      deletingBookRecords = bookId;
      const isCurrent = () => {
        if (disposed || operation.signal.aborted || deletingBookRecords !== bookId || recoveryMaintenance) {
          return false;
        }
        try {
          return hostStillCurrent() === true;
        } catch {
          return false;
        }
      };
      try {
        const fenceError = await recordImportFence(bookId, operation);
        if (fenceError) return errorResult(operation.operationId, fenceError);
        const result = await deleteRemovedBookRecords(
          { vault, store: dependencies.workspaceStore, isCurrent },
          request,
          operation,
        );
        if (result.ok || result.error.code === 'partial') {
          observedBooks.delete(bookId);
          observedStates.delete(bookId);
          ownedCommits.delete(bookId);
          originalPreviews.delete(bookId);
        }
        return result;
      } finally {
        deletingBookRecords = undefined;
      }
    },
    async setLibraryRemoval(request, context) {
      const error = validateSetLibraryRemovalRequest(request) ?? validateScopedContext(request.bookId, context);
      if (error) return errorResult(context?.operationId, error);
      if (disposed || recoveryMaintenance || context.signal.aborted) {
        return errorResult(
          context.operationId,
          recoveryMaintenance ? createDomainError('conflict') : createDomainError('cancelled'),
        );
      }
      let intent: typeof request;
      try {
        intent = structuredClone(request);
      } catch (cause) {
        return errorResult(context.operationId, invalidInput('Library removal request could not be captured', cause));
      }
      const { bookId } = intent;
      const captured = { ...context, bookId };
      const maintenance = backupBarrier;
      return writeBuffer.barrier(bookId, () =>
        enqueue(bookId, captured, () => applyLibraryRemoval(intent, captured), maintenance ?? null),
      );
    },
    async restoreBookSource(request, context) {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError);
      const intent = captureRestoreBookSource(request);
      if (!intent) {
        return errorResult(context.operationId, invalidInput('Invalid original EPUB recovery request'));
      }
      const { bookId } = intent;
      const scopeError = validateScopedContext(bookId, context);
      if (scopeError) return errorResult(context.operationId, scopeError);
      if (disposed || recoveryMaintenance || context.signal.aborted) {
        return errorResult(
          context.operationId,
          recoveryMaintenance ? createDomainError('conflict') : createDomainError('cancelled'),
        );
      }
      const captured = { ...context, bookId };
      const maintenance = backupBarrier;
      const acceptedImportGeneration = importGeneration;
      // Reserve before waiting for the Book lane, so workspace changes cannot miss this admission.
      unqueuedOperations++;
      try {
        return await writeBuffer.barrier(bookId, () =>
          enqueue(
            bookId,
            captured,
            () => placeRegisteredSource(
              intent,
              captured,
              () => !importTails.size && acceptedImportGeneration === importGeneration,
            ),
            maintenance ?? null,
          ),
        );
      } finally {
        unqueuedOperations--;
      }
    },

    bufferMutation(command, context) {
      const invalid = validateReaderDataCommand(command) ?? operationContextError(context);
      if (invalid) return errorResult(context?.operationId, invalid);
      const intent = parseIntent(command);
      if (intent?.kind !== 'create-highlight' && intent?.kind !== 'set-color') {
        return errorResult(context.operationId, invalidInput('Only highlight creation and color changes support volatile admission'));
      }
      const { bookId } = intent;
      const invalidScope = validateScopedContext(bookId, context);
      if (invalidScope) return errorResult(context.operationId, invalidScope);
      if (disposed || recoveryMaintenance) {
        return errorResult(context.operationId, disposed
          ? createDomainError('cancelled')
          : createDomainError('conflict'));
      }
      if (deletingBookRecords === bookId) return errorResult(context.operationId, recordDeletionBusy());

      const captured = structuredClone(intent);
      const observed = observedBooks.get(bookId);
      const base = observed && observed.revision === intent.expectedRevision
        ? observed
        : [...(lineages.get(bookId) ?? [])].find(item => item.base.revision === intent.expectedRevision)?.base;
      const work: Extract<BufferedWork, { kind: 'knowledge' }> = {
        kind: 'knowledge',
        intent: captured,
        maintenance: backupBarrier,
        effects: { entered: false, bookWrite: 'none', knownPendingCreation: false, independentState: false },
        ...(base ? {
          lineage: acquireBookLineage(bookId, base, true),
          authority: { bookId: base.bookId, createdAt: base.createdAt, source: structuredClone(base.source) },
        } : {}),
      };
      knowledgeWork.add(work);
      const key = intent.kind === 'set-color' && !hasColorPrestate(work)
        ? JSON.stringify([intent.kind, intent.annotationId, intent.expectedRevision, work.maintenance ? 'maintenance' : 'live'])
        : undefined;
      return ownTicket(writeBuffer.admit({
        bookId,
        kind: intent.kind,
        payload: work,
        context: { ...context },
        bytes: new TextEncoder().encode(JSON.stringify(captured)).length,
        key,
      }), work);
    },

    bufferReadingState(bookId, patch, context) {
      const invalid = validateScopedContext(bookId, context) ?? validateReadingStatePatch(patch);
      if (invalid) return errorResult(context?.operationId, invalid);
      if (disposed || recoveryMaintenance) {
        return errorResult(context.operationId, disposed
          ? createDomainError('cancelled')
          : createDomainError('conflict'));
      }
      if (deletingBookRecords === bookId) return errorResult(context.operationId, recordDeletionBusy());
      if (hasBookUncertainty(bookId)) {
        return errorResult(context.operationId, createDomainError('partial', {
          message: 'An original Book activation still needs independent settlement',
          userAction: 'resolve',
        }));
      }

      const captured = structuredClone(patch.payload) as ReadingStatePatchPayload;
      const existing = captured.existingRevisionPrecondition;
      const revision = captured.expectedRevision ?? (existing?.kind === 'update' ? existing.expectedRevision : undefined);
      const observed = captured.expectedSnapshot ?? observedStates.get(bookId);
      let lineage: Extract<BufferedWork, { kind: 'state' }>['lineage'];
      if (observed && observed.revision === revision) {
        const candidates = stateLineages.get(bookId) ?? new Set<BufferedStateLineage>();
        lineage = [...candidates].find(item => sameJsonValue(item.base, observed));
        if (!lineage) {
          lineage = { base: structuredClone(observed), current: structuredClone(observed), users: 0 };
          candidates.add(lineage);
        }
        lineage.users += 1;
        stateLineages.set(bookId, candidates);
      }
      const work: BufferedWork = { kind: 'state', bookId, payload: captured, lineage, maintenance: backupBarrier };
      // The legacy chapter-only marker must not replace the protected precise ticket.
      return ownTicket(writeBuffer.admit({
        bookId,
        kind: 'reading-state',
        payload: work,
        context: { ...context },
        bytes: new TextEncoder().encode(JSON.stringify(captured)).length,
        key: JSON.stringify(['state', revision ?? 'create', captured.expectedSource, captured.expectedSnapshot ?? null, work.maintenance ? 'maintenance' : 'live']),
      }, chapterOnlyStateWork(work) ? chapterOnlyStateWork : undefined), work);
    },

    flushPendingWrites(context, bookId, scope = 'all') {
      const invalid = operationContextError(context)
        ?? (bookId === undefined ? undefined : validateScopedContext(bookId, context))
        ?? (scope === 'all' || scope === 'reading-state' ? undefined : invalidInput('invalid reader flush scope'));
      if (invalid) return Promise.resolve(errorResult(context?.operationId, invalid));
      return flushWrites({ ...context }, bookId, scope);
    },

    pendingWrites: bookId => writeBuffer.pending(bookId),
    hasPendingHighlightActions: bookId => [...highlightActions].some(action => action.bookId === bookId),
    hasUnsettledBookResponsibility: bookId => hasBookUncertainty(bookId),
    subscribePendingWrites: listener => writeBuffer.subscribe(listener),

    discardPendingWrite(bookId, sequence, context) {
      const invalid = validateScopedContext(bookId, context);
      if (invalid) return errorResult(context?.operationId, invalid);
      return writeBuffer.discard(bookId, sequence, { ...context });
    },

    retryPendingHighlight(bookId, sequence, context) {
      const invalid = validateScopedContext(bookId, context);
      if (invalid) return Promise.resolve(errorResult(context?.operationId, invalid));
      if (disposed || recoveryMaintenance) {
        return Promise.resolve(errorResult(context.operationId, disposed
          ? createDomainError('cancelled')
          : createDomainError('conflict')));
      }
      const captured = { ...context };
      const maintenance = backupBarrier;
      return writeBuffer.retryFailed<DataOutcome>(bookId, sequence, captured, item => {
        const work = item.payload;
        if (work.kind !== 'knowledge' || work.intent.kind !== 'create-highlight') {
          return Promise.resolve(errorResult(captured.operationId, invalidInput('Only an owned failed creation may use pending-highlight recovery')));
        }
        const intent = structuredClone(work.intent);
        const lineage = work.lineage;
        return enqueue(bookId, captured, async () => {
          const settled = await withNoteMutation<DataOutcome>(bookId, captured, async scoped => {
            const current = await readDocument(bookId, scoped);
            if (!current.ok) return current;
            const retained = current.value.annotations.some(annotation => annotation.annotationId === intent.annotationId);
            const forwarded = lineage && sameJsonValue(current.value, lineage.current);
            if (!retained && lineage && !forwarded) {
              return errorResult(scoped.operationId, createDomainError('conflict', {
                message: 'Failed creation base changed independently; original intent was retained without rebasing',
              }));
            }
            return createHighlight(!retained && forwarded ? { ...intent, expectedRevision: current.value.revision } : intent, scoped);
          }, work.cleanup, [work]);
          if (!settled.ok) await inspectKnowledgeFailure([item], captured);
          return settled;
        }, maintenance ?? null);
      });
    },

    retryPendingReadingState(bookId, sequence, context) {
      const invalid = validateScopedContext(bookId, context);
      if (invalid) return Promise.resolve(errorResult(context?.operationId, invalid));
      if (disposed || recoveryMaintenance) {
        return Promise.resolve(errorResult(context.operationId, disposed
          ? createDomainError('cancelled')
          : createDomainError('conflict')));
      }
      const captured = { ...context };
      const maintenance = backupBarrier;
      return writeBuffer.retryFailed<ReadingStateCommitOutcome>(bookId, sequence, captured, item => {
        const work = item.payload;
        if (work.kind !== 'state') {
          return Promise.resolve(errorResult(captured.operationId, invalidInput('Only an owned failed state may use state retry')));
        }
        return enqueue(bookId, captured, async () => {
          let payload = structuredClone(work.payload);
          if (work.lineage) {
            const current = await shared.loadReadingState(bookId, captured);
            if (!current.ok) return current;
            if (!sameJsonValue(current.value, work.lineage.current)) {
              return errorResult(captured.operationId, createDomainError('conflict', {
                message: 'Failed state baseline changed independently; its original snapshot was retained',
              }));
            }
            payload = { ...payload, expectedRevision: work.lineage.current.revision, expectedSnapshot: structuredClone(work.lineage.current) };
          }
          return saveState(bookId, payload, captured);
        }, maintenance ?? null);
      });
    },
    initialize: (context) => unqueued(context, (captured) => shared.initialize(captured)),
    initializeEmptyWorkspace: (context) =>
      unqueued(context, (captured) => shared.initializeEmptyWorkspace!(captured)),
    ...(shared.validateWorkspace
      ? {
          validateWorkspace: (context: OperationContext, expectedWorkspaceId?: string) =>
            unqueued(context, (captured) => shared.validateWorkspace!(captured, expectedWorkspaceId)),
        }
      : {}),
    ...(shared.validateExistingWorkspace
      ? {
          validateExistingWorkspace: (context: OperationContext, expectedWorkspaceId?: string) =>
            unqueued(context, (captured) => shared.validateExistingWorkspace!(captured, expectedWorkspaceId)),
        }
      : {}),
    listBooks: (context) => unqueued(context, (captured) => shared.listBooks(captured)),
    ...(shared.resolveBookIdBySourcePath
      ? {
          resolveBookIdBySourcePath: (sourcePath: string, context: OperationContext) =>
            unqueued(context, (captured) => shared.resolveBookIdBySourcePath!(sourcePath, captured)),
        }
      : {}),
    loadBook: (bookId, context) =>
      unqueued(context, async (captured) => {
        const result = await shared.loadBook(bookId, captured);
        if (result.ok) {
          const book = validateBookDocumentV3(result.value);
          if (book.ok) observeBook(book.value);
        }
        return result;
      }),
    ...(shared.queryReadingStateCopies
      ? {
          queryReadingStateCopies: (context: OperationContext) => {
            const error = operationContextError(context);
            if (error) return Promise.resolve(errorResult(context?.operationId, error));
            const captured = { ...context };
            return unqueued(captured, () => shared.queryReadingStateCopies!(captured));
          },
        }
      : {}),
    loadReadingState: (bookId, context) => {
      const error = validateScopedContext(bookId, context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      const captured = { ...context };
      // Internal observations already within the lane use the shared port instead.
      return enqueue(
        bookId,
        captured,
        async () => {
          const result = await shared.loadReadingState(bookId, captured);
          if (result.ok) {
            observedStates.set(bookId, structuredClone(result.value));
            trimObserved(observedStates);
          }
          return result;
        },
        undefined,
        'read-only',
      );
    },
    ...(shared.queryJsonReplacements
      ? {
          queryJsonReplacements: (context: OperationContext) => {
            const error = operationContextError(context);
            if (error) return Promise.resolve(errorResult(context?.operationId, error));
            const captured = { ...context };
            return unqueued(captured, async () => {
              // Drain potential writers, without invalidating unrelated pure reads.
              await Promise.all([...jsonActivityTails, ...importTails]);
              if (disposed || captured.signal.aborted) {
                return errorResult(captured.operationId, createDomainError('cancelled'));
              }
              const jsonGeneration = jsonActivityGeneration;
              const importsGeneration = importGeneration;
              const conflict = () => errorResult<never>(captured.operationId, createDomainError('conflict', {
                message: 'Book activity changed during JSON interruption inspection',
              }));
              if (jsonActivityTails.size || importTails.size) return conflict();
              const result = await shared.queryJsonReplacements!(captured);
              if (disposed || captured.signal.aborted) {
                return errorResult(captured.operationId, createDomainError('cancelled'));
              }
              if (jsonGeneration !== jsonActivityGeneration || importsGeneration !== importGeneration ||
                  jsonActivityTails.size || importTails.size) {
                return conflict();
              }
              return result;
            });
          },
        }
      : {}),
    ...(shared.inspectBackup
      ? {
          inspectBackup: (request: BackupInventoryRequest, context: OperationContext) => {
            const error = operationContextError(context);
            if (error) return Promise.resolve(errorResult(context?.operationId, error));
            const captured = captureBackupInventoryRequest(request);
            if (!captured || (context.bookId !== undefined && context.bookId !== captured.bookId)) {
              return Promise.resolve(errorResult(context.operationId, securityRejected('invalid backup inspection scope')));
            }
            const operation = { ...context };
            preservationInventory = undefined;
            const cancelled = () => errorResult<never>(operation.operationId, createDomainError('cancelled'));
            if (disposed || operation.signal.aborted) return Promise.resolve(cancelled());
            return unqueued(operation, async () => {
              await Promise.all([...tails.values(), ...importTails]);
              if (disposed || operation.signal.aborted) return cancelled();
              const queuedGeneration = queueGeneration;
              const importsGeneration = importGeneration;
              if (tails.size || importTails.size) {
                return errorResult(operation.operationId, createDomainError('conflict', {
                  message: 'Book activity changed during backup inspection admission',
                }));
              }
              const inspected = await shared.inspectBackup!(captured, operation);
              if (disposed || operation.signal.aborted) return cancelled();
              if (queuedGeneration !== queueGeneration || importsGeneration !== importGeneration ||
                  tails.size || importTails.size) {
                return errorResult(operation.operationId, createDomainError('conflict', {
                  message: 'Book or import activity changed during backup inspection',
                }));
              }
              // Stale inspections do not become preservation evidence.
              if (inspected.ok) preservationInventory = structuredClone(inspected.value);
              return inspected;
            });
          },
        }
      : {}),

    createBackup: async (request: BackupInventoryRequest, context: OperationContext, onProgress?: BackupProgressObserver) => {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError)
      const captured = captureBackupInventoryRequest(request);
      const operation = { ...context };
      if (!captured || (operation.bookId !== undefined && operation.bookId !== captured.bookId)) {
        return errorResult(operation.operationId, securityRejected('invalid backup generation scope'));
      }
      if (disposed || operation.signal.aborted) {
        return errorResult(operation.operationId, createDomainError('cancelled'));
      }
      if (deletingBookRecords || backupBusy || recoveryMaintenance) {
        return errorResult(operation.operationId, createDomainError('conflict', { message: 'another maintenance operation is running' }));
      }
      const vault = dependencies.vaultAdapter;
      const inspect = dependencies.workspaceStore.inspectBackup?.bind(dependencies.workspaceStore);
      if (!vault || !inspect) {
        return errorResult(operation.operationId, createDomainError('unsupported', { message: 'backup generation requires the V3 Vault port and inventory' }));
      }
      const bufferedDrain = flushWrites(operation);
      const accepted = [...tails.values(), ...unqueuedTails]
      let release!: () => void;
      backupBarrier = new Promise<void>(resolve => { release = resolve });
      backupBusy = true;
      const controller = new AbortController();
      backupController = controller;
      const abort = () => controller.abort();
      operation.signal.addEventListener('abort', abort, { once: true });
      const captureContext = { ...operation, signal: controller.signal };
      const reopen = () => {
        backupBarrier = undefined;
        release();
      };
      try {
        emitBackupProgress(onProgress, { phase: 'waiting' });
        await Promise.allSettled(accepted);
        const drained = await bufferedDrain
        if (!drained.ok) return drained;
        if (disposed || controller.signal.aborted) {
          return errorResult(operation.operationId, createDomainError('cancelled'));
        }
        const snapshot = await captureBackupPackage(
          { vault, inspect, now, newBackupId: dependencies.newBackupId, onProgress },
          captured,
          captureContext,
        );
        // Only the independent Vault snapshot releases the active-data fence early.
        reopen();
        if (!snapshot.ok) return snapshot;
        return await publishBackupPackage(vault, snapshot.value, captureContext, onProgress);
      } finally {
        reopen();
        backupBusy = false;
        backupController = undefined;
        operation.signal.removeEventListener('abort', abort);
      }
    },
    saveBackupArchive: async (request: BackupInventoryRequest, target: BackupArchiveTarget, context: OperationContext, onProgress?: BackupProgressObserver) => {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError)
      const captured = captureBackupInventoryRequest(request);
      const operation = { ...context };
      if (!captured || (operation.bookId !== undefined && operation.bookId !== captured.bookId)) {
        return errorResult(operation.operationId, securityRejected('invalid external backup scope'));
      }
      if (disposed || operation.signal.aborted) {
        return errorResult(operation.operationId, createDomainError('cancelled'));
      }
      if (deletingBookRecords || backupBusy || recoveryMaintenance) {
        return errorResult(operation.operationId, createDomainError('conflict', { message: 'another maintenance operation is running' }));
      }
      const vault = dependencies.vaultAdapter;
      const inspect = dependencies.workspaceStore.inspectBackup?.bind(dependencies.workspaceStore);
      if (!vault || !inspect) {
        return errorResult(operation.operationId, createDomainError('unsupported', { message: 'external backup requires the V3 Vault port and inventory' }));
      }
      const bufferedDrain = flushWrites(operation);
      const accepted = [...tails.values(), ...unqueuedTails]
      let release!: () => void;
      backupBarrier = new Promise<void>(resolve => { release = resolve });
      backupBusy = true;
      const controller = new AbortController();
      backupController = controller;
      const abort = () => controller.abort();
      operation.signal.addEventListener('abort', abort, { once: true });
      if (operation.signal.aborted) controller.abort();
      try {
        emitBackupProgress(onProgress, { phase: 'waiting' });
        await Promise.allSettled(accepted);
        const drained = await bufferedDrain
        if (!drained.ok) {
          try {
            await target.abort();
          } catch (cause) {
            return errorResult(operation.operationId, createDomainError('failed', {
              message: 'Pending save failed and backup target could not be aborted',
              cause: { pending: drained.error, cause },
            }));
          }
          return drained;
        }
        if (disposed || controller.signal.aborted) {
          try {
            await target.abort();
          } catch (cause) {
            return errorResult(operation.operationId, createDomainError('failed', {
              message: 'cancelled backup target did not settle',
              cause,
            }));
          }
          return errorResult(operation.operationId, createDomainError('cancelled'));
        }
        // External close and readback must settle before releasing the live-source fence.
        return await saveBackupArchive(
          { vault, inspect, now, newBackupId: dependencies.newBackupId },
          captured,
          target,
          { ...operation, signal: controller.signal },
          onProgress,
        );
      } finally {
        backupBarrier = undefined;
        release();
        backupBusy = false;
        backupController = undefined;
        operation.signal.removeEventListener('abort', abort);
      }
    },
    preserveBackupFindings: async (request: PreservationRequest, context: OperationContext, onProgress?: BackupProgressObserver) => {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError)
      const captured = capturePreservationRequest(request);
      const operation = { ...context };
      if (!captured || operation.bookId !== undefined) {
        return errorResult(operation.operationId, securityRejected('invalid preservation request or scope'));
      }
      if (disposed || operation.signal.aborted) {
        return errorResult(operation.operationId, createDomainError('cancelled'));
      }
      if (deletingBookRecords || backupBusy || recoveryMaintenance) {
        return errorResult(operation.operationId, createDomainError('conflict', { message: 'another maintenance operation is running' }));
      }
      const vault = dependencies.vaultAdapter;
      const inventory = preservationInventory;
      if (!vault) {
        return errorResult(operation.operationId, createDomainError('unsupported', { message: 'raw preservation requires the V3 Vault port' }));
      }
      if (!inventory || !matchesPreservationInventory(captured, inventory)) {
        return errorResult(operation.operationId, securityRejected('selection requires matching current backup inspection evidence'));
      }
      preservationInventory = undefined;
      const bufferedDrain = flushWrites(operation);
      const accepted = [...tails.values(), ...unqueuedTails]
      let release!: () => void;
      backupBarrier = new Promise<void>(resolve => { release = resolve });
      backupBusy = true;
      const controller = new AbortController();
      backupController = controller;
      const abort = () => controller.abort();
      operation.signal.addEventListener('abort', abort, { once: true });
      if (operation.signal.aborted) controller.abort();
      try {
        emitBackupProgress(onProgress, { phase: 'waiting' });
        await Promise.allSettled(accepted);
        const drained = await bufferedDrain
        if (!drained.ok) return drained;
        if (disposed || controller.signal.aborted) {
          return errorResult(operation.operationId, createDomainError('cancelled'));
        }
        return await preserveBackupFindings(
          { vault, inventory, newPreservationId: dependencies.newPreservationId, onProgress },
          captured,
          { ...operation, signal: controller.signal },
        );
      } finally {
        backupBarrier = undefined;
        release();
        backupBusy = false;
        backupController = undefined;
        operation.signal.removeEventListener('abort', abort);
      }
    },

    verifyBackup: (root: string, context: OperationContext, onProgress?: BackupProgressObserver) => {
      const error = operationContextError(context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      const operation = { ...context };
      if (disposed || operation.signal.aborted) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('cancelled')));
      }
      const vault = dependencies.vaultAdapter;
      if (!vault) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('unsupported', { message: 'backup verification requires the V3 Vault port' })));
      }
      return unqueued(operation, () => verifyBackupPackage(vault, root, operation, onProgress));
    },
    previewRestoreNew: (root: string, context: OperationContext, onProgress?: BackupProgressObserver) => {
      const error = operationContextError(context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      const operation = { ...context };
      const vault = dependencies.vaultAdapter;
      if (disposed || operation.signal.aborted) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('cancelled')));
      }
      if (!vault) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('unsupported', { message: 'restore preview requires the V3 Vault port' })));
      }
      return unqueued(operation, () => previewRestoreNew(vault, root, operation, onProgress));
    },
    stageRestoreNew: async (request: RestoreNewRequest, context: OperationContext, onProgress?: BackupProgressObserver) => {
      const error = operationContextError(context);
      if (error) return errorResult(context?.operationId, error);
      const operation = { ...context };
      const captured = captureRestoreNewRequest(request);
      const vault = dependencies.vaultAdapter;
      if (!captured || operation.bookId !== undefined) {
        return errorResult(operation.operationId, securityRejected('invalid restore-new request or scope'));
      }
      if (disposed || operation.signal.aborted) {
        return errorResult(operation.operationId, createDomainError('cancelled'));
      }
      if (deletingBookRecords || backupBusy || recoveryMaintenance) {
        return errorResult(operation.operationId, createDomainError('conflict', { message: 'another maintenance operation is running' }));
      }
      if (!vault) {
        return errorResult(operation.operationId, createDomainError('unsupported', { message: 'restore staging requires the V3 Vault port' }));
      }
      // Staging is isolated from the active root; accepted reading saves remain admissible.
      backupBusy = true;
      const controller = new AbortController();
      backupController = controller;
      const abort = () => controller.abort();
      operation.signal.addEventListener('abort', abort, { once: true });
      try {
        if (operation.signal.aborted) controller.abort();
        return await stageRestoreNew({ vault, publicationService: dependencies.publicationService, newRestoreId: dependencies.newRestoreId, onProgress }, captured, { ...operation, signal: controller.signal });
      } finally {
        backupBusy = false;
        backupController = undefined;
        operation.signal.removeEventListener('abort', abort);
      }
    },
    activateStagedRestoreNew: (
      request: { root: string; manifestSha256: string; expectedWorkspaceId?: string },
      context: OperationContext,
      onProgress?: BackupProgressObserver,
    ) => {
      const error = operationContextError(context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      const captured = captureRestoreActivationRequest(request);
      const operation = { ...context };
      const vault = dependencies.vaultAdapter;
      if (!captured || operation.bookId !== undefined) {
        return Promise.resolve(errorResult(operation.operationId, securityRejected('invalid restore activation request or scope')));
      }
      if (!vault) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('unsupported', { message: 'restore activation requires the V3 Vault port' })));
      }
      return recover(operation, async () => {
        const controller = new AbortController();
        backupController = controller;
        const abort = () => controller.abort();
        operation.signal.addEventListener('abort', abort, { once: true });
        if (operation.signal.aborted) controller.abort();
        try {
          return await activateStagedRestoreNew({ vault, publicationService: dependencies.publicationService, onProgress }, captured, { ...operation, signal: controller.signal });
        } finally {
          operation.signal.removeEventListener('abort', abort);
          if (backupController === controller) backupController = undefined;
        }
      });
    },
    previewRestoreActivationContinuation: (
      request: { root: string; manifestSha256: string; expectedWorkspaceId?: string },
      context: OperationContext,
    ) => {
      const captured = captureRestoreActivationSettlementRequest(request);
      const operation = { ...context };
      const vault = dependencies.vaultAdapter;
      if (!captured || operation.bookId !== undefined) {
        return Promise.resolve(errorResult(operation.operationId, securityRejected('invalid restore continuation scope')));
      }
      return recover(operation, vault ? () => previewRestoreActivationContinuation({ vault, publicationService: dependencies.publicationService }, captured, operation) : undefined);
    },
    continueRestoreActivation: (
      previewId: string,
      context: OperationContext,
      onProgress?: BackupProgressObserver,
      expectedWorkspaceId?: string,
    ) => {
      const operation = { ...context };
      const vault = dependencies.vaultAdapter;
      if (typeof previewId !== 'string' || operation.bookId !== undefined) {
        return Promise.resolve(errorResult(operation.operationId, securityRejected('invalid restore continuation token or scope')));
      }
      return recover(operation, vault ? async () => {
        const controller = new AbortController();
        backupController = controller;
        const abort = () => controller.abort();
        operation.signal.addEventListener('abort', abort, { once: true });
        if (operation.signal.aborted) controller.abort();
        try {
          return await continueRestoreActivation({ vault, publicationService: dependencies.publicationService, onProgress }, previewId, { ...operation, signal: controller.signal }, expectedWorkspaceId);
        } finally {
          operation.signal.removeEventListener('abort', abort);
          if (backupController === controller) backupController = undefined;
        }
      } : undefined);
    },
    settleRestoreActivation: (
      request: { root: string; manifestSha256: string; expectedWorkspaceId?: string },
      context: OperationContext,
      onProgress?: BackupProgressObserver,
    ) => {
      const error = operationContextError(context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      const captured = captureRestoreActivationSettlementRequest(request);
      const operation = { ...context };
      const vault = dependencies.vaultAdapter;
      if (!captured || operation.bookId !== undefined) {
        return Promise.resolve(errorResult(operation.operationId, securityRejected('invalid restore settlement request or scope')));
      }
      if (!vault) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('unsupported', { message: 'restore settlement requires the V3 Vault port' })));
      }
      return recover(operation, async () => {
        const controller = new AbortController();
        backupController = controller;
        const abort = () => controller.abort();
        operation.signal.addEventListener('abort', abort, { once: true });
        if (operation.signal.aborted) controller.abort();
        try {
          return await settleRestoreActivation({ vault, publicationService: dependencies.publicationService, onProgress }, captured, { ...operation, signal: controller.signal });
        } finally {
          operation.signal.removeEventListener('abort', abort);
          if (backupController === controller) backupController = undefined;
        }
      });
    },
    verifyStagedRestoreNew: (root: string, context: OperationContext, onProgress?: BackupProgressObserver) => {
      const error = operationContextError(context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      const operation = { ...context };
      const vault = dependencies.vaultAdapter;
      if (disposed || operation.signal.aborted) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('cancelled')));
      }
      if (!vault) {
        return Promise.resolve(errorResult(operation.operationId, createDomainError('unsupported', { message: 'restore verification requires the V3 Vault port' })));
      }
      return unqueued(operation, () => verifyStagedRestoreNew({ vault, publicationService: dependencies.publicationService, onProgress }, root, operation));
    },
    ...(shared.queryImports ? {
      queryImports(context: OperationContext) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const captured = { ...context };
        return unqueued(captured, () => shared.queryImports!(captured));
      },
    } : {}),
    ...(shared.listCompletedAssetImportCleanup ? {
      listCompletedAssetImportCleanup(context: OperationContext) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const captured = { ...context };
        if (disposed || captured.signal.aborted) {
          return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
        }
        return unqueued(captured, (operation) => shared.listCompletedAssetImportCleanup!(operation));
      },
    } : {}),
    ...(shared.previewCompletedAssetImportCleanup ? {
      previewCompletedAssetImportCleanup(root: string, context: OperationContext) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const captured = { ...context };
        if (disposed || captured.signal.aborted) {
          return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
        }
        return unqueued(captured, (operation) => shared.previewCompletedAssetImportCleanup!(root, operation));
      },
    } : {}),
    ...(shared.cleanupCompletedAssetImport ? {
      cleanupCompletedAssetImport(previewId: string, context: OperationContext) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const captured = { ...context };
        const originalSignal = captured.signal;
        if (disposed || originalSignal.aborted) {
          return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
        }
        if (deletingBookRecords) {
          return Promise.resolve(errorResult(captured.operationId, recordDeletionBusy()));
        }
        const controller = new AbortController();
        const abort = () => controller.abort();
        originalSignal.addEventListener('abort', abort, { once: true });
        if (originalSignal.aborted) abort();
        assetCleanupControllers.add(controller);
        return unqueued<AssetImportCleanupOutcome>({ ...captured, signal: controller.signal }, (operation) => (
          disposed || operation.signal.aborted
            ? Promise.resolve(errorResult(operation.operationId, createDomainError('cancelled')))
            : shared.cleanupCompletedAssetImport!(previewId, operation)
        )).finally(() => {
          originalSignal.removeEventListener('abort', abort);
          assetCleanupControllers.delete(controller);
        });
      },
    } : {}),
    ...(shared.listOriginalBookAssetImports ? {
      listOriginalBookAssetImports(
        input: AssetImportOriginalOperationsRequest,
        context: OperationContext,
      ) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const request = captureAssetImportOriginalOperationsRequest(input);
        if (!request || (request.bookId !== undefined && context.bookId !== undefined && request.bookId !== context.bookId)) {
          return Promise.resolve(errorResult(context.operationId, securityRejected('invalid original import discovery scope')));
        }
        const bookId = request.bookId ?? context.bookId;
        const captured = { ...context, ...(bookId ? { bookId } : {}) };
        if (disposed || captured.signal.aborted) {
          return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
        }
        return unqueued(captured, (operation) => shared.listOriginalBookAssetImports!(request, operation));
      },
    } : {}),
    ...(shared.previewBookAssetImport ? {
      previewBookAssetImport(input: AssetImportContinuationRequest, context: OperationContext) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const request = captureAssetImportContinuationRequest(input);
        if (!request || (context.bookId !== undefined && context.bookId !== request.bookId)) {
          return Promise.resolve(errorResult(context.operationId, securityRejected('invalid original import preview scope')));
        }
        const { bookId } = request;
        const captured = { ...context, bookId };
        if (disposed || captured.signal.aborted) {
          return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
        }
        // Only the latest preview of this exact Book may issue a local continuation ticket.
        const inspection = ++originalPreviewSequence;
        originalPreviews.delete(bookId);
        originalPreviewRequests.set(bookId, inspection);
        return enqueue(bookId, captured, () => shared.previewBookAssetImport!(request, captured))
          .then<Result<AssetImportContinuationPreview>>((result) => {
            if (disposed) return errorResult(captured.operationId, createDomainError('cancelled'));
            if (originalPreviewRequests.get(bookId) !== inspection) {
              return errorResult(captured.operationId, createDomainError('stale'));
            }
            if (result.ok && result.value.status !== 'source-required') {
              originalPreviews.set(bookId, { operationRoot: request.operationRoot, previewId: result.value.previewId });
            }
            return result;
          })
          .finally(() => {
            if (originalPreviewRequests.get(bookId) === inspection) originalPreviewRequests.delete(bookId);
          });
      },
    } : {}),
    ...(shared.continueBookAssetImport ? {
      continueBookAssetImport(input: AssetImportContinuationCommitRequest, context: OperationContext) {
        return commitOriginalAssets('continueBookAssetImport', input, context);
      },
    } : {}),
    ...(shared.settleBookAssetImport ? {
      settleBookAssetImport(input: AssetImportContinuationCommitRequest, context: OperationContext) {
        return commitOriginalAssets('settleBookAssetImport', input, context);
      },
    } : {}),
    ...(shared.inspectBookAssets ? {
      inspectBookAssets(input: AssetImportRequest, context: OperationContext) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const request = captureAssetImportRequest(input);
        if (!request || (context.bookId !== undefined && context.bookId !== request.bookId)) {
          return Promise.resolve(errorResult(context.operationId, securityRejected('invalid asset import inspection scope')));
        }
        const { bookId } = request;
        const captured = { ...context, bookId };
        if (disposed || captured.signal.aborted) {
          return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
        }
        const inspect = () => shared.inspectBookAssets!(request, captured);
        // The protection exception admits inspection of only the original interrupted replacement.
        return enqueue(bookId, captured, inspect, undefined, 'potential-write', async (protection) => {
          const result = await inspect();
          if (!result.ok && result.error.code === 'cancelled') return result;
          if (result.ok && result.value.status === 'candidate' && result.value.existingOriginalMissing
            && result.value.canReviewReadingRecords) return result;
          return errorResult(captured.operationId, protection);
        });
      },
    } : {}),
    ...(shared.importBookAssets ? {
      importBookAssets(input: AssetImportCommitRequest, context: OperationContext) {
        const error = operationContextError(context);
        if (error) return Promise.resolve(errorResult(context?.operationId, error));
        const request = captureAssetImportCommitRequest(input);
        if (!request || (context.bookId !== undefined && context.bookId !== request.bookId)) {
          return Promise.resolve(errorResult(context.operationId, securityRejected('invalid asset import scope')));
        }
        const { bookId } = request;
        const captured = { ...context, bookId };
        if (disposed || captured.signal.aborted) {
          return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
        }
        if (deletingBookRecords) {
          return Promise.resolve(errorResult(captured.operationId, recordDeletionBusy()));
        }
        const generation = ++importGeneration;
        const maintenance = backupBarrier;
        const reuse = reuseBackupBook(() => importTails.size === 1 && generation === importGeneration);
        const operation = writeBuffer.barrier(bookId, () => enqueue(
          bookId,
          captured,
          () => shared.importBookAssets!(request, captured, reuse),
          maintenance ?? null,
        ));
        const tail = operation.then(() => undefined, () => undefined);
        importTails.add(tail);
        void tail.then(() => { importTails.delete(tail); });
        return operation;
      },
    } : {}),
    importBook(input: Parameters<typeof shared.importBook>[0], context: OperationContext) {
      const error = operationContextError(context);
      if (error) return Promise.resolve(errorResult(context?.operationId, error));
      const captured = { ...context };
      if (disposed) return Promise.resolve(errorResult(captured.operationId, createDomainError('cancelled')));
      if (deletingBookRecords) {
        return Promise.resolve(errorResult(captured.operationId, recordDeletionBusy()));
      }
      // Freeze bytes before the accepted import waits behind maintenance.
      const capturedInput = captureEpubImportInput(input, captured);
      if (!capturedInput.ok) return Promise.resolve(capturedInput);
      const request = capturedInput.value;
      const bufferedDrain = flushWrites(captured);
      importGeneration++;
      const operation = unqueued<import('./reader-data-contracts').EpubImportOutcome>(captured, async () => {
        const drained = await bufferedDrain;
        return drained.ok ? shared.importBook(request, captured) : errorResult(captured.operationId, drained.error);
      });
      const tail = operation.then(() => undefined, () => undefined);
      importTails.add(tail);
      void tail.then(() => { importTails.delete(tail); });
      return operation;
    },
    previewWorkspaceInitializationContinuation(root: string, context: OperationContext) {
      return recover(context, dependencies.workspaceStore.previewWorkspaceInitializationContinuation
        ? () => dependencies.workspaceStore.previewWorkspaceInitializationContinuation!(root, { ...context })
        : undefined);
    },
    continueWorkspaceInitialization(previewId: string, context: OperationContext) {
      return recover(context, dependencies.workspaceStore.continueWorkspaceInitialization
        ? () => dependencies.workspaceStore.continueWorkspaceInitialization!(previewId, { ...context })
        : undefined);
    },
    prepareWorkspaceRecovery(
      request: Parameters<NonNullable<typeof dependencies.workspaceStore.prepareWorkspaceRecovery>>[0],
      context: OperationContext,
    ) {
      return recover(context, dependencies.workspaceStore.prepareWorkspaceRecovery
        ? () => dependencies.workspaceStore.prepareWorkspaceRecovery!(request, context)
        : undefined);
    },
    stageWorkspaceRecovery(previewId: string, context: OperationContext) {
      return recover(context, dependencies.workspaceStore.stageWorkspaceRecovery
        ? () => dependencies.workspaceStore.stageWorkspaceRecovery!(previewId, context)
        : undefined);
    },
    activateWorkspaceRecovery(
      checkpoint: Parameters<NonNullable<typeof dependencies.workspaceStore.activateWorkspaceRecovery>>[0],
      context: OperationContext,
    ) {
      return recover(context, dependencies.workspaceStore.activateWorkspaceRecovery
        ? () => dependencies.workspaceStore.activateWorkspaceRecovery!(checkpoint, context)
        : undefined);
    },
    finishWorkspaceRecovery(
      checkpoint: Parameters<NonNullable<typeof dependencies.workspaceStore.finishWorkspaceRecovery>>[0],
      context: OperationContext,
    ) {
      return recover(context, dependencies.workspaceStore.finishWorkspaceRecovery
        ? () => dependencies.workspaceStore.finishWorkspaceRecovery!(checkpoint, { ...context })
        : undefined);
    },

    startExternalFileEvents(context: OperationContext): Result<Unsubscribe> {
      if (disposed) {
        return errorResult(context.operationId, createDomainError('cancelled'));
      }
      if (recoveryMaintenance) {
        return errorResult(context.operationId, createDomainError('conflict', {
          message: 'workspace recovery is in progress',
        }));
      }
      try {
        const started: Result<Unsubscribe> = external
          ? external.start(context)
          : errorResult(context.operationId, createDomainError('unsupported', {
            message: 'external file coordination requires the V3 Vault port',
          }));
        if (started.ok) externalStarted = true;
        return started;
      } catch (cause) {
        return errorResult(context.operationId, createDomainError('failed', {
          message: 'external file listener activation failed',
          cause,
        }));
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      originalPreviews.clear();
      originalPreviewRequests.clear();
      shared.dispose?.();
      writeBuffer.dispose();
      backupController?.abort();
      for (const controller of assetCleanupControllers) controller.abort();
      assetCleanupControllers.clear();

      const failures: unknown[] = [];
      try {
        external?.dispose();
      } catch (cause) {
        failures.push(cause);
      }
      for (const unsubscribe of [...subscriptions]) {
        try {
          unsubscribe();
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, 'G3 application listener cleanup failed');
      }
    },

    queryBook(bookId: BookId, context: OperationContext, purpose?: 'summary'): Promise<Result<ReaderBookProjection>> {
      const inputError = validateScopedContext(bookId, context);
      if (inputError) return Promise.resolve(errorResult(context?.operationId, inputError));
      const captured = { ...context };
      return enqueue(bookId, captured, () => queryProjection(bookId, captured, purpose), undefined, 'read-only');
    },

    confirmBookmarkMutation(intent, context: OperationContext): Promise<Result<BookmarkMutationObservation>> {
      const inputError = validateG3ReaderIntent(intent);
      if (inputError) return Promise.resolve(errorResult(context?.operationId, inputError));
      if (intent.kind !== 'add-bookmark' && intent.kind !== 'remove-bookmark') {
        return Promise.resolve(errorResult(context?.operationId, invalidInput('bookmark observation requires a bookmark intent')));
      }
      const contextError = validateScopedContext(intent.bookId, context);
      if (contextError) return Promise.resolve(errorResult(context?.operationId, contextError));
      let captured: AddBookmarkIntent | RemoveBookmarkIntent;
      try {
        captured = structuredClone(intent);
      } catch (cause) {
        return Promise.resolve(errorResult(context.operationId, invalidInput('bookmark observation intent could not be captured', cause)));
      }
      const capturedContext = { ...context };
      const maintenance = backupBarrier;
      return writeBuffer.barrier(captured.bookId, () => enqueue(
        captured.bookId,
        capturedContext,
        () => observeBookmarkMutation(captured, capturedContext),
        maintenance ?? null,
      ));
    },

    subscribeReadingStateCommits(
      listener: (notification: ReadingStateCommittedNotification) => void,
      context: OperationContext,
    ): Result<Unsubscribe> {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError);
      if (disposed || context.signal.aborted) {
        return errorResult(context.operationId, createDomainError('cancelled'));
      }
      if (recoveryMaintenance) {
        return errorResult(context.operationId, createDomainError('conflict', {
          message: 'workspace recovery is in progress',
        }));
      }
      if (typeof listener !== 'function') {
        return errorResult(context.operationId, invalidInput('reading-state commit listener is required'));
      }

      const signal = context.signal;
      let live = true;
      const forward = (notification: ReadingStateCommittedNotification): void => {
        if (!live || disposed || signal.aborted) return;
        try {
          listener({ ...notification });
        } catch (cause) {
          console.error('G3 reading-state commit listener failed', { bookId: notification.bookId, cause });
        }
      };
      const unsubscribe: Unsubscribe = () => {
        if (!live) return;
        live = false;
        signal.removeEventListener('abort', unsubscribe);
        stateCommitListeners.delete(forward);
        subscriptions.delete(unsubscribe);
      };
      stateCommitListeners.add(forward);
      subscriptions.add(unsubscribe);
      signal.addEventListener('abort', unsubscribe, { once: true });
      if (signal.aborted) unsubscribe();
      return okResult(context.operationId, unsubscribe);
    },

    subscribeBook(
      bookId: BookId,
      listener: (notification: DirectNotification) => void,
      context: OperationContext,
    ): Result<Unsubscribe> {
      const contextError = validateScopedContext(bookId, context);
      if (contextError) return errorResult(context?.operationId, contextError);
      if (context.signal.aborted) {
        return errorResult(context.operationId, createDomainError('cancelled'));
      }
      if (recoveryMaintenance) {
        return errorResult(context.operationId, createDomainError('conflict', {
          message: 'workspace recovery is in progress',
        }));
      }
      if (typeof listener !== 'function') {
        return errorResult(context.operationId, invalidInput('reader notification listener is required'));
      }
      if (!dependencies.bookNotes) return notesUnavailable(context);
      if (disposed) return errorResult(context.operationId, createDomainError('cancelled'));

      const signal = context.signal;
      let live = true;
      const forward = (notification: DirectNotification): void => {
        if (!live || disposed || signal.aborted) return;
        try {
          if (!isJsonObject(notification) || notification.bookId !== bookId || !isJsonObject(notification.payload)) {
            console.error('G3 BookNotes sent an invalid notification', { bookId });
            return;
          }
          listener(structuredClone(notification));
        } catch (cause) {
          console.error('G3 book notification listener failed', { bookId, cause });
        }
      };
      try {
        const detach = dependencies.bookNotes.subscribe(bookId, notification => {
          if (!live || disposed || signal.aborted) return;
          const observed = withoutInvalidNotificationCoverage(notification);
          // The application owns identity/commit events; only BookNotes projections pass here.
          if (!isJsonObject(observed) || !isJsonObject(observed.payload) ||
              !['refreshed', 'missing', 'diagnostic'].includes(observed.payload.kind as string)) {
            console.error('G3 BookNotes sent an invalid or application-reserved notification', { bookId });
            return;
          }
          forward(observed as unknown as DirectNotification);
        });
        if (typeof detach !== 'function') {
          live = false;
          return errorResult(context.operationId, securityRejected('invalid BookNotes subscription'));
        }
        const listeners = externalListeners.get(bookId) ?? new Set();
        listeners.add(forward);
        externalListeners.set(bookId, listeners);
        const unsubscribe: Unsubscribe = () => {
          if (!live) return;
          live = false;
          signal.removeEventListener('abort', unsubscribe);
          listeners.delete(forward);
          if (listeners.size === 0) externalListeners.delete(bookId);
          subscriptions.delete(unsubscribe);
          detach();
        };
        subscriptions.add(unsubscribe);
        signal.addEventListener('abort', unsubscribe, { once: true });
        if (signal.aborted) unsubscribe();
        return okResult(context.operationId, unsubscribe);
      } catch (cause) {
        live = false;
        return errorResult(context.operationId, createDomainError('failed', {
          message: 'book subscription failed',
          cause,
        }));
      }
    },

    apply(command: ReaderDataCommand, context: OperationContext): Promise<Result<DataOutcome>> {
      // Reject getters on commands before reading even their discriminator.
      const initialError = validateReaderDataCommand(command);
      if (initialError) return Promise.resolve(errorResult(context?.operationId, initialError));

      const kind = command.kind;
      if (!isG3CommandKind(kind)) {
        const scopeError = validateScopedContext(command?.bookId, context);
        if (scopeError) return Promise.resolve(errorResult(context?.operationId, scopeError));
        const commandError = validateReaderDataCommand(command);
        if (commandError) return Promise.resolve(errorResult(context.operationId, commandError));

        const captured = structuredClone(command);
        const operationContext = { ...context };
        const maintenance = backupBarrier;
        return writeBuffer.barrier(captured.bookId, () =>
          enqueue(captured.bookId, operationContext, () => shared.apply(captured, operationContext), maintenance ?? null),
        );
      }

      const commandError = validateReaderDataCommand(command);
      if (commandError) return Promise.resolve(errorResult(context?.operationId, commandError));
      const intent = parseIntent(command);
      if (!intent) return Promise.resolve(errorResult(context.operationId, invalidInput('invalid G3 semantic intent')));
      const bookId = intent.bookId;
      const scopeError = validateScopedContext(bookId, context);
      if (scopeError) return Promise.resolve(errorResult(context?.operationId, scopeError));
      const operationContext = { ...context };
      const maintenance = backupBarrier;

      return writeBuffer.barrier(bookId, () => {
        const failed = writeBuffer.pending(bookId).find(item => item.phase === 'failed' && item.kind !== 'reading-state');
        if (failed?.error) return Promise.resolve(errorResult(operationContext.operationId, failed.error));
        return enqueue(bookId, operationContext, () => withNoteMutation(bookId, operationContext, async scoped => {
          switch (intent.kind) {
            case 'add-bookmark':
            case 'remove-bookmark':
              return updateBookmark(intent, scoped);
            case 'create-highlight':
              return createHighlight(intent, scoped);
            case 'set-color':
              return setColor(intent, scoped);
            case 'set-note':
            case 'edit-note':
            case 'remove-note':
              return applyNote(intent, scoped);
            default:
              return deleteAnnotation(intent, scoped);
          }
        }), maintenance ?? null);
      });
    },

    async saveReadingState(bookId: BookId, patch: ReadingStatePatch, context: OperationContext): Promise<Result<ReadingStateSnapshot>> {
      const op = context?.operationId;
      const result = await submitStatePatch(bookId, patch, context);
      return result.ok ? okResult(op, result.value.state) : result;
    },

    saveReadingStateWithOutcome: submitStatePatch,

    reconcile(bookId: BookId, context: OperationContext): Promise<Result<ReconcileReport>> {
      const scopeError = validateScopedContext(bookId, context);
      if (scopeError) return Promise.resolve(errorResult(context?.operationId, scopeError));
      const ctx = { ...context };
      const maintenance = backupBarrier;

      return writeBuffer.barrier(bookId, () => {
        const failed = writeBuffer.pending(bookId).filter(item => item.phase === 'failed' && item.kind !== 'reading-state');
        const owned = failed.filter(item => item.kind === 'create-highlight');
        if (owned.length === 0 && failed[0]?.error) return Promise.resolve(errorResult(ctx.operationId, failed[0].error));

        return enqueue(bookId, ctx, () => withNoteMutation(bookId, ctx, async scoped => {
          const reconciled = await reconcileInternal(bookId, scoped);
          if (!reconciled.ok || owned.length === 0) return reconciled;

          const diagnostics = [...reconciled.value.diagnostics];
          for (const ticket of owned) {
            let annotationId: DeleteIntent['annotationId'] | undefined;
            let unresolved: 'pending-missing-projection' | 'projection-conflict' = 'projection-conflict';
            // Already inside the Book barrier; a retry would wait on this very tail.
            const settled = await writeBuffer.settleFailed<DataOutcome>(bookId, ticket.sequence, scoped, async item => {
              const work = item.payload;
              if (work.kind !== 'knowledge' || work.intent.kind !== 'create-highlight') {
                return errorResult(scoped.operationId, invalidInput('Only an owned failed creation may be confirmed by reconciliation'));
              }
              annotationId = work.intent.annotationId;
              const document = await readDocument(bookId, scoped);
              if (!document.ok) return document;
              if (document.value.annotations.find(a => a.annotationId === annotationId)?.projectionState !== 'consistent') {
                unresolved = 'pending-missing-projection';
              }
              const confirmed = await createHighlight(structuredClone(work.intent), scoped, true);
              if (confirmed.ok) work.cleanup?.pending.delete(work);
              return confirmed;
            });

            if (!annotationId) continue;
            if (settled.ok) {
              if (!diagnostics.some(item => item.annotationId === annotationId && item.kind === 'recovered-pending')) {
                diagnostics.push({ kind: 'recovered-pending', annotationId });
              }
            } else {
              // A generic recovery is not proof that this original ticket succeeded.
              for (let index = diagnostics.length - 1; index >= 0; index--) {
                const item = diagnostics[index];
                if (item.annotationId === annotationId && item.kind === 'recovered-pending') diagnostics.splice(index, 1);
              }
              if (!diagnostics.some(item => item.annotationId === annotationId)) {
                diagnostics.push({ kind: unresolved, annotationId });
              }
            }
          }
          return okResult(scoped.operationId, makeReport(bookId, diagnostics));
        }, knowledgeCleanups.get(bookId), [], true), maintenance ?? null);
      });
    },
  };
  return service;
}

function isG3CommandKind(kind: unknown): kind is G3Intent['kind'] {
  return typeof kind === 'string' && [
    'add-bookmark', 'remove-bookmark', 'create-highlight', 'set-color',
    'set-note', 'edit-note', 'remove-note', 'remove-highlight',
    'remove-highlight-and-note',
  ].includes(kind);
}

function parseIntent(command: ReaderDataCommand): G3Intent | null {
  const { bookId, annotationId, payload, kind } = command;
  const bookmark = kind === 'add-bookmark' || kind === 'remove-bookmark';
  if (bookmark && annotationId !== undefined) return null;
  const allowed = bookmark ? ['kind', 'bookId', 'payload']
    : kind === 'create-highlight' ? ['kind', 'bookId', 'payload', 'annotationId'] : null;
  if (allowed && Object.keys(command).some(key => !allowed.includes(key))) return null;
  // A payload cannot supply even a non-enumerable competing envelope field.
  if (['kind', 'bookId', 'annotationId'].some(key => Object.prototype.hasOwnProperty.call(payload, key))) return null;
  try {
    const captured = {
      ...structuredClone(payload), kind, bookId,
      ...(!bookmark ? { annotationId } : {}),
    };
    if (validateG3ReaderIntent(captured)) return null;
    return captured as G3Intent;
  } catch {
    return null;
  }
}

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const canonical = new Date(parsed).toISOString();
  return value === canonical || value === canonical.replace(/\.000Z$/, 'Z');
}

function makeReport(bookId: BookId, diagnostics: readonly ReconcileDiagnostic[]): ReconcileReport {
  const sorted = [...diagnostics].sort((a, b) =>
    (a.annotationId ?? '').localeCompare(b.annotationId ?? '') || a.kind.localeCompare(b.kind));
  return { kind: 'reconciled', bookId, diagnostics: sorted };
}
