import type { WorkspaceWriteScope } from "./workspace-marker-guard";
import { createDomainError, errorResult, isJsonObject, isResult, isStableId, okResult, operationContextError, sameJsonValue,
  type BookId, type OperationContext, type Result } from "./contracts";
import type { VaultAdapter } from "./adapter-contracts";
import type { WorkspaceStore, WriteReceipt } from "./reader-data-contracts";
import { libraryMarkField, type LibraryReadingMark } from "./library-reading-marks";
import { validateBookDocumentV3, type BookDocumentV3 } from "./v3-models";
import { describeArtifacts } from "./internal-artifact-tools";
import { workspacePaths } from "./v3-paths";

// Role-specific entrypoints share a boundary, not a generic move/delete-by-path API.
export { WorkspaceBootstrapArtifacts } from "./workspace-artifacts-bootstrap";
export { openRestoreStageArtifacts, openRestoreActivationArtifacts, captureRestoreContinuationArtifacts } from "./workspace-artifacts-restore";
export { readBookRecordImportArtifacts, openBookRecordImportArtifacts, captureBookRecordImportArtifacts } from "./workspace-artifacts-record-import";
export { bindSourceRestoreCopy } from "./workspace-artifacts-source-restore";
export { openNoteClaimHandoff } from "./workspace-artifacts-note-rename";
export { openFirstPublication } from "./workspace-artifacts-first-publication";
export { createBookNotesArtifacts, openOrdinaryHighlightArtifacts } from "./workspace-artifacts-knowledge";
export { EpubImportArtifacts } from "./workspace-artifacts-epub-import";
export { createAssetImportArtifacts } from "./workspace-artifacts-asset-import";
export { readingStatsVaultFiles as openReadingStatsArtifacts, migrateLegacyReadingStats, LEGACY_STATS_EXCHANGE } from "./reading-stats-vault-files";
export { readingStatsArtifactPaths, readingStatsArtifactRoot, classifyReadingStatsArtifactMember,
  validateReadingStatsArtifactMember, READING_STATS_ARTIFACT_MAX_BYTES } from "./reading-stats-artifact";

export type BookArtifactCleanup = { status: "retired" } | { status: "retained"; reason: string };
type WriteBook = WorkspaceStore["writeBook"];
type VerifiedBook = { book: BookDocumentV3; cleanup: BookArtifactCleanup };
export interface WorkspaceArtifactOperations {
  /** The callback returns the domain's independent readback, not the candidate or a low-level write receipt. */
  run(operation: { kind: "library-mark"; bookId: BookId; mark: LibraryReadingMark; value: boolean }, context: OperationContext,
    verify: (write: WriteBook) => Promise<Result<BookDocumentV3>>): Promise<Result<VerifiedBook>>;
}
interface BookLifecyclePorts {
  begin(bookId: BookId, context: OperationContext): { owner: object; end(): void } | undefined;
  write(owner: object, ...args: Parameters<WriteBook>): ReturnType<WriteBook>;
  read: WorkspaceStore["readBook"];
  retire(bookId: BookId, book: BookDocumentV3, context: OperationContext, owner: object): Promise<Result<WriteReceipt>>;
}

/** Per-Store operation boundary. No global inventory, historical adoption or delete-by-path capability. */
export function createWorkspaceArtifacts(
  ports: BookLifecyclePorts,
): WorkspaceArtifactOperations {
  return {
    async run({ kind, bookId, mark, value }, context, verify) {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError);
      const { operationId } = context;
      if (
        kind !== 'library-mark' ||
        !isStableId(bookId) ||
        (mark !== 'want-to-read' && mark !== 'completed') ||
        typeof value !== 'boolean' ||
        (context.bookId !== undefined && context.bookId !== bookId)
      ) {
        return errorResult(operationId, createDomainError('invalid-input'));
      }

      const ctx = { ...context, bookId };
      if (ctx.signal.aborted) return errorResult(operationId, createDomainError('cancelled'));
      const scope = ports.begin(bookId, ctx);
      if (!scope) return errorResult(operationId, createDomainError('conflict', { message: 'Book working-copy ownership is unavailable' }));

      let writerOpen = true;
      let candidate: BookDocumentV3 | undefined;
      let drained: Promise<void> | undefined;
      let finished = false;
      let wrote = false;

      const partial = (message: string, cause?: unknown) =>
        errorResult<VerifiedBook>(operationId, createDomainError('partial', { message, cause }));

      try {
        // Only this mark can be written before the callback returns its independent Book readback.
        const writer: WriteBook = (command, writeContext) => {
          const conflict = () => Promise.resolve(
            errorResult<WriteReceipt>(operationId, createDomainError('conflict')),
          );
          if (
            !writerOpen || candidate !== undefined ||
            command.bookId !== bookId || command.precondition.kind !== 'update' ||
            writeContext.operationId !== operationId ||
            writeContext.signal !== ctx.signal || writeContext.generation !== ctx.generation ||
            (writeContext.bookId !== undefined && writeContext.bookId !== bookId)
          ) {
            return conflict();
          }

          const before = validateBookDocumentV3(command.expectedDocument);
          const next = validateBookDocumentV3(command.payload);
          if (!before.ok || !next.ok || before.value.bookId !== bookId ||
            before.value.revision !== command.precondition.expectedRevision) {
            return conflict();
          }

          const field = libraryMarkField(mark);
          const libraryMetadata = { ...before.value.libraryMetadata };
          if ((libraryMetadata[field] !== undefined) === value) return conflict();
          if (value) libraryMetadata[field] = next.value.updatedAt;
          else delete libraryMetadata[field];
          if (!sameJsonValue(next.value, {
            ...before.value,
            libraryMetadata,
            revision: before.value.revision + 1,
            updatedAt: next.value.updatedAt,
          })) return conflict();

          const capturedCommand = structuredClone(command);
          candidate = structuredClone(next.value);
          const dispatched = Promise.resolve().then(() =>
            ports.write(scope.owner, capturedCommand, ctx),
          );
          drained = dispatched.then(
            (receipt) => {
              finished = true;
              wrote = isResult(receipt) && receipt.ok && receipt.operationId === operationId;
            },
            () => { finished = true; },
          );
          return dispatched;
        };

        let verified: Awaited<ReturnType<typeof verify>>;
        try {
          verified = await verify(writer);
        } catch (cause) {
          return partial('Book operation did not complete verification', cause);
        }
        writerOpen = false;

        if (drained && !finished) {
          return partial('Book operation returned before its write settled');
        }
        if (!isResult(verified) || verified.operationId !== operationId) {
          return partial('Invalid Book operation receipt');
        }
        if (!verified.ok) {
          return wrote && verified.error.code !== 'partial'
            ? partial('Book was written but not verified', verified.error)
            : verified;
        }
        if (!candidate || !wrote || !sameJsonValue(candidate, verified.value)) {
          return partial('Verified Book differs from the dispatched mark update');
        }

        let cleanup: BookArtifactCleanup;
        try {
          if (ctx.signal.aborted) {
            cleanup = { status: 'retained', reason: 'cancelled' };
          } else {
            const receipt = await ports.retire(bookId, candidate, ctx, scope.owner);
            const detail = isResult(receipt) && receipt.operationId === operationId && receipt.ok && isJsonObject(receipt.value)
              ? receipt.value.cleanup : undefined;
            if (isJsonObject(detail) && detail.status === 'retired') cleanup = { status: 'retired' };
            else cleanup = { status: 'retained', reason: isJsonObject(detail) && typeof detail.reason === 'string'
              ? detail.reason : 'cleanup-unconfirmed' };
          }
        } catch {
          cleanup = { status: 'retained', reason: 'cleanup-unconfirmed' };
        }

        // A fresh signal only observes: never continue physical retirement on behalf of an aborted view.
        const changed = () => partial('Library mark committed, but the current Book could not be confirmed after cleanup', {
          verifiedCommitted: true, committedRevision: candidate?.revision, cleanup,
        });
        try {
          const receipt = await ports.read(bookId, { ...ctx, signal: new AbortController().signal });
          if (!isResult(receipt) || !receipt.ok || receipt.operationId !== operationId ||
            !sameJsonValue(receipt.value, candidate)) return changed();
        } catch {
          return changed();
        }
        return okResult(operationId, { book: candidate, cleanup });
      } finally {
        writerOpen = false;
        // The writer cannot outlive its owner scope, even if verification returns early.
        if (drained && !finished) await drained;
        scope.end();
      }
    },
  };
}

/** The Store owns transition/rollback decisions. Slot paths and physical staging operations live here. */
export function openBookReplacement(
  vault: VaultAdapter,
  bookId: BookId,
  context: OperationContext,
) {
  const paths = workspacePaths(vault);
  const layouts = describeArtifacts(
    { kind: 'json-replacement', area: 'books', bookId, id: crypto.randomUUID() },
    paths.V3_ROOT,
  );
  if ('code' in layouts) return layouts;

  const canonical = paths.v3BookPath(bookId, 'books');
  if (typeof canonical !== 'string') return canonical;

  const { root, slots, directories } = layouts[0];
  const candidate = slots[0].path;
  const previous = slots[1].path;

  return {
    root,
    previous,
    directories,
    async createCandidate(bytes: Uint8Array, scope: WorkspaceWriteScope): Promise<Result<Uint8Array>> {
      for (const directory of directories) {
        const checked = await scope.check(context);
        if (!checked.ok) return checked;
        const created = await vault.mkdir(directory, context, scope.current);
        if (!created.ok) return created;
      }
      const checked = await scope.check(context);
      if (!checked.ok) return checked;
      const created = await vault.create(candidate, bytes, context, scope.current);
      if (!created.ok) return created;
      return vault.read(candidate, context);
    },
    readCandidate: (ctx: OperationContext) => vault.read(candidate, ctx),
    readPrevious: (ctx: OperationContext) => vault.read(previous, ctx),
    preservePrevious: (ctx: OperationContext, current: () => boolean) => vault.rename(canonical, previous, ctx, undefined, current),
    restorePrevious: (ctx: OperationContext, current: () => boolean) => vault.rename(previous, canonical, ctx, undefined, current),
    publishCandidate: (ctx: OperationContext, current: () => boolean) => vault.rename(candidate, canonical, ctx, undefined, current),
  };
}
