import {
  createDomainError, isJsonObject, isResult, isSafeRelativePath, isStableId, okResult, operationContextError, securityRejected, unsupported,
  type BookId, type DomainError, type JsonObject, type JsonValue, type OperationContext, type Result,
} from "./contracts";
import type { WorkspaceRecoveryRetirementLease, VaultAdapter, SettledWorkingCopyRemoval, WorkingCopyEvidence } from "./adapter-contracts";
import { freezeWorkingCopyEvidence, matchesWorkingCopyEvidence, retireSettledWorkingCopy } from "./working-copy-retirement";
import { createWorkspaceArtifacts, openBookReplacement, openFirstPublication, type WorkspaceArtifactOperations } from "./workspace-artifacts";
import { watchWorkspaceMarker, type WorkspaceWriteScope } from "./workspace-marker-guard";
import { BookArtifactScopes } from "./book-artifact-scopes";
import { BOOTSTRAP_MARKER as recoveryMarkerPath, captureLegacyWorkspaceMarker, type LegacyWorkspaceMarkerTransfer, WorkspaceBootstrapArtifacts } from "./workspace-artifacts-bootstrap";
import {
  isColorNotePrecondition, markColorWriteNoActivation, validateBookDocumentWrite, validateReadingStateWrite, validateSourceImport, workspaceRecoveryCheckpoint,
  READING_STATE_COPY_PATH_LIMIT, READING_STATE_COPY_GROUP_LIMIT,
  type ReadingStateCopyGroup, type ReadingStateCopiesSnapshot, type JsonReplacementInventory, type JsonReplacementRecord,
  type WorkspaceIssue, type WorkspaceRecoveryRequest, type WorkspaceRecoveryPreview, type WorkspaceRecoveryCheckpoint,
  type WorkspaceRecoveryCounts, type WorkspaceRecoveryOutcome,
  type BookDocumentWrite, type BookIndex, type BookNoteBinding, type ColorNotePrecondition, type ColorNoteWriteReceipt, type ReadingStateSnapshot, type ReadingStateWrite, type SourceImport,
  type WorkspaceStore, type WriteReceipt,
} from "./reader-data-contracts";
import { validateBookDocumentTransitionV3, validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3, type BookDocumentV3, type WorkspaceMarkerV3 } from "./v3-models";
import { artifactBasename, isAssetImportRoot, isImportStageRoot, isJsonStagingRoot, portableSourcePathKey, V3_DIRECTORIES } from "./v3-paths";
import { bookNoteOwnershipFiles, bookNoteOwnershipKey, decodeBookNoteOwnershipClaim, isBookNoteOwnershipLeaf, type BookNoteOwnershipFile } from "./book-note-ownership";
import { prepareBookNoteRename, prepareMarkdownBookNoteRename, type BookNoteRenameProof, type BookNoteRenameSettlement } from "./book-note-rename";
import { parseSemanticBookNoteV3, rebindBookNoteWorkspaceV3 } from "./book-notes-v3-semantic";
import { projectionNoteHash } from "./projection-coverage-v1";
import { equalBytes, sha256Hex as sha256 } from "./source-bytes";
import type { OrdinaryHighlightChange, OrdinaryHighlightCommit, OrdinaryHighlightKind, OrdinaryHighlightPlanner } from "./highlight-transaction";
import { commitOrdinaryHighlight, inspectOrdinaryHighlight } from "./ordinary-highlight-execution";
import { captureBookNoteOwnershipInputs, readBookNoteOwnershipFiles, readMarkdownNoteIdentity } from "./book-note-authority";
import { ImportCheckpoints, inspectImportCheckpointResponsibility } from "./import-checkpoint";
import { AssetImports, inspectAssetImportResponsibility } from "./asset-import";
import { inspectBootstrapResponsibilities, outstandingBookHighlight } from "./bootstrap-responsibilities";
import { checkBookRecordImportDuties } from "./book-record-import-evidence";
import { inspectRestoreActivations } from "./backup-restore";
import { inspectBackupInventory, captureBackupInventoryRequest } from "./backup-inventory";
import { bootstrapBytes, bootstrapHash, decodeBootstrapCompletion, decodeBootstrapIntent, inspectBootstrapCandidateResponsibility } from "./bootstrap-publication";

interface RecoveryTree {
  files: Map<string, Uint8Array>;
  digest: string;
  issues: WorkspaceIssue[];
}
interface FrozenRecovery {
  preview: WorkspaceRecoveryPreview;
  checkpoint: WorkspaceRecoveryCheckpoint;
  source?: RecoveryTree;
  target?: RecoveryTree;
  artifacts?: WorkspaceBootstrapArtifacts;
  legacyMarker?: LegacyWorkspaceMarkerTransfer;
}
function workspaceIssue(
  path: string,
  kind: WorkspaceIssue['kind'],
  rule: WorkspaceIssue['rule'],
  phase: WorkspaceIssue['phase'] = 'inventory',
): WorkspaceIssue {
  return {
    phase,
    path: path === '.' || (isSafeRelativePath(path) && !path.includes(':') && path.length <= 1024)
      ? path
      : '.',
    kind,
    rule,
    complete: false,
  };
}

function issueError(message: string, issues: WorkspaceIssue[]): DomainError {
  return securityRejected(message, { kind: 'workspace-issues', issues: issues.slice(0, 100) });
}

async function recoveryDigest(files: ReadonlyMap<string, Uint8Array>): Promise<string> {
  const entries: Array<[string, 'folder'] | [string, 'file', number, string]> = [];
  for (const path of V3_DIRECTORIES) entries.push([path, 'folder']);
  const sortedFiles = [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const [path, bytes] of sortedFiles) {
    entries.push([path, 'file', bytes.length, await sha256(bytes)]);
  }
  return sha256(new TextEncoder().encode(JSON.stringify(entries)));
}

function recoveryMarker(bytes: Uint8Array | undefined): WorkspaceMarkerV3 | undefined {
  if (!bytes) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const marker = validateWorkspaceMarkerV3(value);
    return marker.ok ? marker.value : undefined;
  } catch {
    return undefined;
  }
}

function unknownRecoverySchema(bytes: Uint8Array | undefined): boolean {
  if (!bytes) return false;
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isJsonObject(value)) return false;
    const { schemaVersion, bookNoteOwnership, kind, dataModel } = value;
    return (
      (schemaVersion !== undefined && schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3) ||
      (schemaVersion === 2
        ? bookNoteOwnership !== 'paired-v1'
        : schemaVersion === 3
          ? bookNoteOwnership !== 'markdown-id-v1'
          : bookNoteOwnership !== undefined) ||
      (kind !== undefined && kind !== 'ob-ebook-workspace') ||
      (dataModel !== undefined && dataModel !== 'ob-ebook-v3')
    );
  } catch {
    return false;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const sameBytes = equalBytes;

function failure(
  context: OperationContext,
  error: DomainError,
): { ok: false; error: DomainError; operationId: string } {
  return { ok: false, error, operationId: context.operationId };
}

function invalid(message: string, cause?: unknown) {
  return createDomainError('failed', { message, cause });
}

function conflict(message: string) {
  return createDomainError('conflict', { message });
}

export interface V3BookScanDiagnostic {
  path: string;
  reason: "invalid-path" | "invalid-json" | "invalid-document" | "identity-mismatch" | "duplicate-entry";
}

/** Marker-only V3 storage; no legacy paths or application import orchestration. */
import { workspacePaths } from "./v3-paths";

export class V3WorkspaceStore implements WorkspaceStore {
  readonly artifacts: WorkspaceArtifactOperations;
  private readonly paths;
  private readonly initializationOptions: Readonly<{ operationId?: string }>;
  readonly workspaceRoot: string;
  private workspaceId: string | null = null;
  // Only an authorized conversion may advance a pinned ownership version.
  private ownershipVersion: WorkspaceMarkerV3['schemaVersion'] | undefined;
  private ownershipUpgradeInProgress = false;
  private recoveryMaintenance = false;
  private recoveryBusy = false;
  private readonly recoveryPreviews = new Map<string, FrozenRecovery>();
  private readonly recoveryStaged = new Map<
    string,
    Pick<FrozenRecovery, 'checkpoint' | 'artifacts' | 'legacyMarker'>
  >();
  private initializationBusy = false;
  private readonly completedRecoveries = new Map<
    string,
    {
      outcome: WorkspaceRecoveryOutcome;
      retirement?: WorkspaceRecoveryRetirementLease;
      finished: boolean;
    }
  >();
  // Keep verified hashes, not payloads; outstanding retirement responsibilities are not evicted.
  private readonly bookWorkingCopies = new Map<
    string,
    {
      operationId: string;
      bookId: BookId;
      owner: object;
      marker: WorkingCopyEvidence;
      committed: WorkingCopyEvidence;
      request: SettledWorkingCopyRemoval;
    }
  >();
  private readonly bookArtifactScopes = new BookArtifactScopes();

  /** Runtime token continuation is reserved for a strictly verified owned retry, never discovery. */
  beginBookWorkingCopyScope(
    bookId: BookId,
    context: OperationContext,
    owner?: object,
  ): { owner: object; context: OperationContext; end: () => void } | undefined {
    return this.bookArtifactScopes.begin(bookId, context, 'knowledge', owner);
  }

  private readonly importCheckpoints: ImportCheckpoints;
  private readonly assetImports: AssetImports;

  inspectBookAssets: NonNullable<WorkspaceStore['inspectBookAssets']> =
    (request, context) => this.assetImports.inspect(request, context);
  importBookAssets: NonNullable<WorkspaceStore['importBookAssets']> =
    (request, context, reuse) => this.assetImports.import(request, context, reuse);
  listOriginalBookAssetImports: NonNullable<WorkspaceStore['listOriginalBookAssetImports']> =
    (request, context) => this.assetImports.listOriginalOperations(request, context);
  previewBookAssetImport: NonNullable<WorkspaceStore['previewBookAssetImport']> =
    (request, context) => this.assetImports.previewContinuation(request, context);
  continueBookAssetImport: NonNullable<WorkspaceStore['continueBookAssetImport']> =
    (request, context) => this.assetImports.continueOriginal(request, context);
  settleBookAssetImport: NonNullable<WorkspaceStore['settleBookAssetImport']> =
    (request, context) => this.assetImports.continueOriginal(request, context, true);
  listCompletedAssetImportCleanup: NonNullable<WorkspaceStore['listCompletedAssetImportCleanup']> =
    (context) => this.assetImports.listCompletedCleanup(context);
  previewCompletedAssetImportCleanup: NonNullable<WorkspaceStore['previewCompletedAssetImportCleanup']> =
    (root, context) => this.assetImports.previewCompletedCleanup(root, context);
  cleanupCompletedAssetImport: NonNullable<WorkspaceStore['cleanupCompletedAssetImport']> =
    (previewId, context) => this.assetImports.cleanupCompleted(previewId, context);
  prepareImport: NonNullable<WorkspaceStore['prepareImport']> =
    (request, context) => this.importCheckpoints.prepare(request, context);
  queryImports: NonNullable<WorkspaceStore['queryImports']> =
    (context) => this.importCheckpoints.query(context);
  resumeImport: NonNullable<WorkspaceStore['resumeImport']> =
    (request, context) => this.importCheckpoints.resume(request, context);

  constructor(
    private readonly vault: VaultAdapter,
    private readonly onDiagnostic: (diagnostic: V3BookScanDiagnostic) => void =
      (diagnostic) => console.warn('V3 BookDocument skipped during workspace scan', diagnostic),
    initializationOptions: { operationId?: string } = {},
  ) {
    if (
      initializationOptions.operationId !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(initializationOptions.operationId)
    ) {
      throw new Error('invalid-initialization-operation');
    }

    this.initializationOptions = Object.freeze({ ...initializationOptions });
    this.paths = workspacePaths(vault);
    this.workspaceRoot = this.paths.V3_ROOT;
    this.artifacts = createWorkspaceArtifacts({
      begin: (id, ctx) => this.bookArtifactScopes.begin(id, ctx, 'explicit'),
      read: (id, ctx) => this.readBook(id, ctx),
      write: (owner, command, ctx) =>
        this.writeValidatedBook(command, ctx, undefined, undefined, owner),
      retire: (id, doc, ctx, owner) => this.retireBookWorkingCopies(id, doc, ctx, owner),
    });
    this.importCheckpoints = new ImportCheckpoints({
      vault,
      ready: (context) => this.ready(context),
      store: this,
    });
    this.assetImports = new AssetImports({
      vault,
      ready: (context) => this.ready(context),
      store: this,
    });
  }

  inspectBackup: NonNullable<WorkspaceStore['inspectBackup']> = async (request, context) => {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const captured = captureBackupInventoryRequest(request);
    if (!captured || (context.bookId !== undefined && context.bookId !== captured.bookId)) {
      return failure(context, securityRejected('invalid backup inspection scope'));
    }
    const ctx = { ...context };

    try {
      const ready = await this.ready(ctx);
      if (!ready.ok) return failure(ctx, ready.error);

      return await inspectBackupInventory(this.vault, ready.value.workspaceId, captured, ctx, {
        queryImports: operation => this.queryImports(operation),
        queryJsonReplacements: async operation => {
          // The package scope guides the duty check, not the Store inspection context.
          const duty = await checkBookRecordImportDuties(this.vault, {
            ...operation,
            bookId: captured.bookId,
          });
          if (!duty.ok) return duty;
          return this.queryJsonReplacements(operation);
        },
      });
    } catch (cause) {
      return failure(ctx, invalid('backup inspection failed', cause));
    }
  };

  async queryJsonReplacements(context: OperationContext): Promise<Result<JsonReplacementInventory>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const ctx = { ...context };
    if (ctx.bookId !== undefined && !isStableId(ctx.bookId)) {
      return failure(ctx, securityRejected('invalid JSON inspection book identity'));
    }

    try {
      if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

      const ready = await this.ready(ctx);
      if (!ready.ok) return failure(ctx, ready.error);

      if (!this.vault.listJsonStagingRoots) {
        return failure(ctx, createDomainError('unsupported', {
          message: 'JSON interruption inspection is unavailable',
        }));
      }
      const roots = await this.vault.listJsonStagingRoots(ctx);
      if (!roots.ok) return failure(ctx, roots.error);

      if (new Set(roots.value.map(entry => entry.path)).size !== roots.value.length ||
          new Set(roots.value.map(entry => artifactBasename(entry.path).toLowerCase())).size !== roots.value.length) {
        return failure(ctx, conflict('ambiguous JSON staging identity across artifact layouts'));
      }

      const replacements: JsonReplacementRecord[] = [];
      for (const root of roots.value) {
        if (!isJsonStagingRoot(root.path)) {
          return failure(ctx, securityRejected('invalid JSON staging discovery entry'));
        }
        if (root.kind !== 'folder') continue;

        for (const kind of ['books', 'states'] as const) {
          const directory = `${root.path}/workspace/${kind}`;
          const exists = await this.vault.exists(directory, ctx);
          if (!exists.ok) return failure(ctx, exists.error);
          if (!exists.value) continue;

          const entries = await this.vault.list(directory, ctx);
          if (!entries.ok) return failure(ctx, entries.error);

          const prefix = `${directory}/`;
          for (const entry of entries.value) {
            if (entry.kind !== 'file' || !entry.path.startsWith(prefix)) continue;
            const leaf = entry.path.slice(prefix.length);
            const id = /^([A-Za-z0-9_-]{1,128})\.json\.old$/.exec(leaf)?.[1];
            if (id === undefined || (ctx.bookId !== undefined && id !== ctx.bookId)) continue;

            const canonicalPath = `${this.paths.V3_ROOT}/workspace/${kind}/${id}.json`;
            const canonical = await this.vault.exists(canonicalPath, ctx);
            if (!canonical.ok) return failure(ctx, canonical.error);
            if (canonical.value) continue;

            replacements.push({
              bookId: id,
              kind,
              canonicalPath,
              backupPath: entry.path,
              candidatePath: entry.path.slice(0, -4),
              reason: 'canonical-missing',
            });
          }
        }
      }

      const currentReady = await this.ready(ctx);
      if (!currentReady.ok) return failure(ctx, currentReady.error);
      if (!sameJsonSnapshot(ready.value, currentReady.value)) {
        return failure(ctx, conflict('workspace changed during JSON interruption inspection'));
      }
      if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

      return okResult(ctx.operationId, { workspaceId: ready.value.workspaceId, replacements });
    } catch (cause) {
      return failure(ctx, invalid('JSON interruption inspection failed', cause));
    }
  }

  private async missingJsonError(
    bookId: BookId,
    kind: 'books' | 'states',
    context: OperationContext,
    original: DomainError,
  ): Promise<DomainError> {
    // Inspection failure is not permission to create in an unproved vacancy.
    const inspection = await this.queryJsonReplacements({ ...context, bookId });
    if (!inspection.ok) {
      return inspection.error.code === 'missing'
        ? invalid('JSON interruption inspection is incomplete', inspection.error)
        : inspection.error;
    }
    if (inspection.value.replacements.length > 0) {
      return createDomainError('partial', {
        message: 'Canonical JSON is missing with retained replacement evidence; inspect before repairing',
        userAction: 'repair',
        cause: { kind: 'json-replacement-interrupted', ...inspection.value, bookId },
      });
    }

    const canonicalPath = this.paths.v3BookPath(bookId, kind);
    if (typeof canonicalPath !== 'string') return canonicalPath;

    const current = await this.vault.exists(canonicalPath, context);
    if (!current.ok) {
      return current.error.code === 'missing'
        ? invalid('JSON vacancy recheck failed', current.error)
        : current.error;
    }
    return current.value
      ? conflict('canonical JSON changed during interruption inspection')
      : original;
  }

  private reportInvalidBook(diagnostic: V3BookScanDiagnostic): DomainError | null {
    try {
      this.onDiagnostic(diagnostic);
      return null;
    } catch (cause) {
      return invalid('V3 BookDocument diagnostic sink failed', cause);
    }
  }

  private async marker(ctx: OperationContext, snapshot?: { bytes?: Uint8Array }): Promise<Result<WorkspaceMarkerV3>> {
    const read = await this.vault.read(this.paths.V3_MARKER, ctx);
    if (!read.ok) {
      if (read.error.code !== 'missing') return failure(ctx, read.error);
      return failure(ctx, {
        ...read.error,
        cause: {
          kind: 'workspace-issues',
          issues: [workspaceIssue(recoveryMarkerPath, 'missing', 'missing-member', 'layout')],
        },
      });
    }

    try {
      const validated = validateWorkspaceMarkerV3(JSON.parse(decoder.decode(read.value)));
      if (validated.ok) {
        if (snapshot) snapshot.bytes = new Uint8Array(read.value);
        return okResult(ctx.operationId, validated.value);
      }
      return failure(ctx, issueError('invalid or unknown V3 marker', [
        workspaceIssue(
          recoveryMarkerPath,
          'file',
          unknownRecoverySchema(read.value) ? 'unknown-schema' : 'invalid-document',
          'layout',
        ),
      ]));
    } catch {
      return failure(ctx, issueError('invalid V3 marker JSON', [
        workspaceIssue(recoveryMarkerPath, 'file', 'invalid-document', 'layout'),
      ]));
    }
  }

  private async ready(ctx: OperationContext, snapshot?: { bytes?: Uint8Array }): Promise<Result<WorkspaceMarkerV3>> {
    if (this.recoveryMaintenance) {
      return failure(ctx, conflict('workspace recovery requires a fresh application after activation'));
    }
    if (!this.workspaceId) {
      return failure(ctx, securityRejected('V3 workspace has not been validated'));
    }
    const marker = await this.marker(ctx, snapshot);
    if (!marker.ok) return marker;
    if (marker.value.workspaceId !== this.workspaceId || marker.value.schemaVersion !== this.ownershipVersion) {
      return failure(ctx, securityRejected('V3 workspace identity or ownership version changed'));
    }
    return marker;
  }

  // Only Book/State queries queued together may share workspace admission.
  // Drop the entry BEFORE dispatch so neither later queries nor write checks
  // can join an in-flight observation (even if a file silently changes).
  private readonly queuedAdmissions = new WeakMap<AbortSignal, {
    generation: number;
    result: Promise<Result<WorkspaceMarkerV3>>;
  }>();

  private readyForRead(ctx: OperationContext): Promise<Result<WorkspaceMarkerV3>> {
    const { signal, generation } = ctx;
    if (ctx.bookId === undefined || operationContextError(ctx) || signal.aborted ||
        this.recoveryMaintenance || !this.workspaceId) return this.ready(ctx);
    const batch = this.queuedAdmissions.get(signal);
    if (batch?.generation === generation) return batch.result;

    const request = { ...ctx };
    const result = Promise.resolve().then(() => {
      if (this.queuedAdmissions.get(signal)?.result === result) this.queuedAdmissions.delete(signal);
      return this.ready(request);
    });
    this.queuedAdmissions.set(signal, { generation, result });
    return result;
  }

  private isOwnershipPath(path: string): boolean {
    const prefix = `${this.paths.V3_ROOT}/workspace/books/`;
    return path.startsWith(prefix) && isBookNoteOwnershipLeaf(path.slice(prefix.length));
  }

  private readOwnershipFiles(files: readonly BookNoteOwnershipFile[], ctx: OperationContext) {
    return readBookNoteOwnershipFiles(this.vault, files, ctx);
  }

  private readMarkdownNoteIdentity(path: string, ctx: OperationContext, expectedBookId?: BookId) {
    return readMarkdownNoteIdentity(this.vault, path, ctx, expectedBookId);
  }

  private captureOwnershipInputs(ctx: OperationContext) {
    return captureBookNoteOwnershipInputs(this.vault, ctx);
  }

  private async claimOwnershipFile(file: BookNoteOwnershipFile, ctx: OperationContext, scope: WorkspaceWriteScope): Promise<Result<true>> {
    const path = `${this.paths.V3_ROOT}/${file.path}`;
    const existing = await this.vault.read(path, ctx);
    if (existing.ok) {
      return sameBytes(existing.value, file.bytes)
        ? okResult(ctx.operationId, true)
        : failure(ctx, conflict('BookNotes ownership slot has a different claim'));
    }
    if (existing.error.code !== 'missing') return failure(ctx, existing.error);
    if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

    const checked = await scope.check(ctx);
    if (!checked.ok) return checked;
    const created = await this.vault.create(path, file.bytes, ctx, scope.current);
    // Creation can report late failure; only a positive independent readback proves an identical retry.
    const verified = await this.readOwnershipFiles([file], ctx);
    if (!scope.current()) {
      if (!created.ok && created.error.code === 'stale') return created;
      return failure(ctx, createDomainError('partial', { message: 'Workspace changed during BookNotes registration' }));
    }
    if (verified.ok || created.ok) return verified;
    return failure(ctx, created.error);
  }

  /** Unresolved older operations still require the original marker bytes. */
  private async checkLegacyOwnershipDuties(
    context: OperationContext,
  ): Promise<Result<true>> {
    const vault = this.vault;
    const partial = (message: string): Result<true> =>
      failure(context, createDomainError("partial", { message, userAction: "resolve" }));

    for (const duty of [
      {
        discover: vault.listAssetImportRoots?.bind(vault),
        isRoot: isAssetImportRoot,
        inspect: inspectAssetImportResponsibility,
      },
      {
        discover: vault.listImportStageRoots?.bind(vault),
        isRoot: isImportStageRoot,
        inspect: inspectImportCheckpointResponsibility,
      },
    ]) {
      const discover = duty.discover;
      if (!discover) {
        return failure(context, createDomainError("unsupported", {
          message: "Ownership conversion cannot inspect old import responsibility",
        }));
      }
      const roots = await discover(context);
      if (!roots.ok) return failure(context, roots.error);

      const basenames = new Set<string>();
      for (const entry of roots.value) {
        const basename = artifactBasename(entry.path).toLowerCase();
        if (entry.kind !== "folder" || !duty.isRoot(entry.path) || basenames.has(basename)) {
          return partial("Ambiguous old import records block workspace ownership conversion");
        }
        basenames.add(basename);
        const inspected = await duty.inspect(vault, entry.path, context);
        if (!inspected.ok || inspected.value.pending) {
          return partial("Unsettled old import blocks workspace ownership conversion");
        }
      }
    }

    const restore = await inspectRestoreActivations(vault, context);
    if (!restore.ok) return failure(context, restore.error);
    if (restore.value.blocked) {
      return partial("Unsettled restore blocks workspace ownership conversion");
    }

    if (!vault.listJsonStagingRoots) {
      return failure(context, createDomainError("unsupported", {
        message: "Ownership conversion cannot inspect retained Book preimages",
      }));
    }
    const staging = await vault.listJsonStagingRoots(context);
    if (!staging.ok) return failure(context, staging.error);
    for (const stage of staging.value) {
      if (stage.kind !== "folder" || !isJsonStagingRoot(stage.path)) {
        return partial("Invalid retained Book staging discovery");
      }
      const booksPath = `${stage.path}/workspace/books`;
      const present = await vault.exists(booksPath, context);
      if (!present.ok) return failure(context, present.error);
      if (!present.value) continue;

      const members = await vault.list(booksPath, context);
      if (!members.ok) return failure(context, members.error);
      const prefix = `${booksPath}/`;
      for (const member of members.value) {
        if (!member.path.startsWith(prefix)) continue;
        const match = /^([A-Za-z0-9_-]{1,128})\.json\.old$/.exec(member.path.slice(prefix.length));
        if (!match) continue;
        const official = await vault.exists(
          `${this.paths.V3_ROOT}/workspace/books/${match[1]}.json`,
          context,
        );
        if (!official.ok) return failure(context, official.error);
        if (!official.value) {
          return partial("An interrupted Book replacement blocks workspace ownership conversion");
        }
      }
    }
    return okResult(context.operationId, true);
  }

  private async planLegacyNoteOwnership(
    marker: WorkspaceMarkerV3,
    context: OperationContext,
  ): Promise<Result<{
    books: Map<string, { document: BookDocumentV3; bytes: Uint8Array }>;
    expected: Map<string, BookNoteOwnershipFile>;
  }>> {
    const initial = await this.captureOwnershipInputs(context);
    if (!initial.ok) return initial;

    const expected = new Map<string, BookNoteOwnershipFile>();
    for (const { document } of initial.value.books.values()) {
      const files = await bookNoteOwnershipFiles(marker.workspaceId, document.bookId, document.note.path);
      for (const file of files) {
        if (expected.has(file.path)) {
          return failure(context, conflict("Legacy Books claim the same BookNotes path"));
        }
        expected.set(file.path, file);
      }
    }
    for (const [path, bytes] of initial.value.claims) {
      const file = expected.get(path);
      if (!file || !sameBytes(file.bytes, bytes)) {
        return failure(context, securityRejected("Legacy conversion has conflicting retained ownership evidence"));
      }
    }
    return okResult(context.operationId, { books: initial.value.books, expected });
  }

  private async admitNoteOwnership(
    marker: WorkspaceMarkerV3,
    context: OperationContext,
    expectedMarkerSha256?: string,
  ): Promise<Result<Exclude<WorkspaceMarkerV3, { schemaVersion: 1 }>>> {
    if (this.ownershipVersion !== undefined && this.ownershipVersion !== marker.schemaVersion) {
      return failure(context, securityRejected("Workspace ownership version changed after admission"));
    }
    if (marker.schemaVersion !== 1) return okResult(context.operationId, marker);

    const vault = this.vault;
    const activate = vault.activateWorkspaceMarkerIfUnchanged?.bind(vault);
    if (!activate || context.bookId !== undefined) {
      return failure(context, createDomainError("unsupported", {
        message: "Workspace ownership upgrade requires workspace-scoped conditional marker activation",
      }));
    }
    if (this.ownershipUpgradeInProgress) {
      return failure(context, conflict("Workspace ownership upgrade is already in progress"));
    }

    this.ownershipUpgradeInProgress = true;
    let release: (() => void) | undefined;
    try {
      const guard = watchWorkspaceMarker(vault);
      release = guard.close;
      const markerPath = this.paths.V3_MARKER;
      const raw = await vault.read(markerPath, context);
      if (!raw.ok) return failure(context, raw.error);
      const before = Uint8Array.from(raw.value);
      const observed = recoveryMarker(before);
      if (
        !observed || !sameJsonSnapshot(marker, observed) ||
        (expectedMarkerSha256 !== undefined && await sha256(before) !== expectedMarkerSha256)
      ) {
        return failure(context, conflict("Workspace marker changed before ownership conversion"));
      }

      const plan = await this.planLegacyNoteOwnership(marker, context);
      if (!plan.ok) return plan;
      const dutiesBefore = await this.checkLegacyOwnershipDuties(context);
      if (!dutiesBefore.ok) return dutiesBefore;
      const reread = await vault.read(markerPath, context);
      if (!reread.ok) return failure(context, reread.error);
      if (this.recoveryMaintenance || !sameBytes(reread.value, before)) {
        return failure(context, conflict("Workspace changed before ownership claims were prepared"));
      }

      const writeScope = guard.bind(before, () => !this.recoveryMaintenance && this.ownershipUpgradeInProgress);
      const { books, expected } = plan.value;
      for (const file of expected.values()) {
        const claimed = await this.claimOwnershipFile(file, context, writeScope);
        if (!claimed.ok) return failure(context, claimed.error);
      }

      const dutiesAfter = await this.checkLegacyOwnershipDuties(context);
      if (!dutiesAfter.ok) return dutiesAfter;
      const finalInputs = await this.captureOwnershipInputs(context);
      if (!finalInputs.ok) return failure(context, finalInputs.error);
      const { books: finalBooks, claims: finalClaims } = finalInputs.value;
      const changed = (): Result<Exclude<WorkspaceMarkerV3, { schemaVersion: 1 }>> =>
        failure(context, conflict("Books or ownership claims changed during conversion"));
      if (books.size !== finalBooks.size || expected.size !== finalClaims.size) return changed();
      for (const [key, { bytes }] of books) {
        if (!sameBytes(bytes, finalBooks.get(key)?.bytes ?? new Uint8Array())) return changed();
      }
      for (const [path, { bytes }] of expected) {
        if (!sameBytes(bytes, finalClaims.get(path) ?? new Uint8Array())) return changed();
      }

      if (context.signal.aborted) {
        return failure(context, createDomainError("cancelled"));
      }
      const promoted: Exclude<WorkspaceMarkerV3, { schemaVersion: 1 }> = {
        ...marker,
        schemaVersion: 2,
        bookNoteOwnership: "paired-v1",
      };
      const dispatch = await writeScope.check(context);
      if (!dispatch.ok) return dispatch;
      // This callback performs the one authorized change to the marker itself.
      // The caller independently verifies the promoted schema and workspace.
      const publication = await activate(markerPath, before, bootstrapBytes(promoted), context, writeScope.current);
      if (!publication.ok) return failure(context, publication.error);
      if (publication.value.path !== markerPath || publication.value.activation !== "applied") {
        return failure(context, createDomainError("partial", {
          message: "Workspace ownership marker publication was not verified",
        }));
      }
      return okResult(context.operationId, promoted);
    } catch (cause) {
      return failure(context, invalid("Workspace ownership conversion failed", cause));
    } finally {
      release?.();
      this.ownershipUpgradeInProgress = false;
    }
  }

  async promoteLegacyOwnershipForWrite(
    context: OperationContext,
    expectedMarkerSha256?: string,
  ): Promise<Result<boolean>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);
    if (context.signal.aborted) {
      return failure(context, createDomainError("cancelled"));
    }
    if (this.ownershipVersion !== 1) return okResult(context.operationId, false);

    const { bookId: _bookId, ...workspaceContext } = context;
    const existing = await this.checkExistingWorkspace(workspaceContext, this.workspaceId ?? undefined);
    if (!existing.ok) return existing;
    if (existing.value.schemaVersion !== 1) {
      return failure(context, conflict("Legacy workspace changed before ownership conversion"));
    }
    const admitted = await this.admitNoteOwnership(existing.value, workspaceContext, expectedMarkerSha256);
    if (!admitted.ok) return admitted;

    // Successful dispatch is durable. Independently read back before updating the pin.
    const observed = await this.marker({ ...workspaceContext, signal: new AbortController().signal });
    if (!observed.ok) return observed;
    if (this.recoveryMaintenance || !sameJsonSnapshot(admitted.value, observed.value)) {
      return failure(context, conflict("V3 marker changed during ownership conversion"));
    }
    this.ownershipVersion = admitted.value.schemaVersion;
    if (context.signal.aborted) {
      return failure(context, createDomainError("cancelled"));
    }
    return okResult(context.operationId, true);
  }

  /** Cold create-only reservation, never repair of a canonical Book. */
  async reserveBookNoteOwnership(book: BookDocumentV3, context: OperationContext): Promise<Result<true>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);
    const ctx = { ...context };

    let release: (() => void) | undefined;
    try {
      const valid = validateBookDocumentV3(structuredClone(book));
      if (!valid.ok || (ctx.bookId !== undefined && ctx.bookId !== valid.value.bookId)) {
        return failure(ctx, securityRejected('Invalid BookNotes registration scope'));
      }

      const bookId = valid.value.bookId;
      const notePath = valid.value.note.path;
      const bookPath = this.paths.v3BookPath(bookId, 'books');
      if (typeof bookPath !== 'string') return failure(ctx, bookPath);
      const noteKey = bookNoteOwnershipKey(notePath);
      const foldedBookId = bookId.toLowerCase();

      const guard = watchWorkspaceMarker(this.vault);
      release = guard.close;
      const initial = await this.ready(ctx);
      if (!initial.ok) return initial;
      if (initial.value.schemaVersion !== 2) {
        return failure(ctx, securityRejected('Persistent BookNotes claims require paired workspace ownership'));
      }
      const { workspaceId } = initial.value;
      const header = await this.vault.read(this.paths.V3_MARKER, ctx);
      if (!header.ok) return header;
      const marker = recoveryMarker(header.value);
      if (!marker || !sameJsonSnapshot(initial.value, marker)) {
        return failure(ctx, conflict('Workspace changed before BookNotes reservation'));
      }
      const writeScope = guard.bind(header.value, () => !this.recoveryMaintenance &&
        this.workspaceId === workspaceId && this.ownershipVersion === marker.schemaVersion);
      const claims = await bookNoteOwnershipFiles(workspaceId, bookId, notePath);

      const missing = await this.missingJsonError(bookId, 'books', ctx, createDomainError('missing'));
      if (missing.code !== 'missing') return failure(ctx, missing);

      const inputs = await this.captureOwnershipInputs(ctx);
      if (!inputs.ok) return inputs;
      for (const { document } of inputs.value.books.values()) {
        if (
          document.bookId.toLowerCase() === foldedBookId ||
          bookNoteOwnershipKey(document.note.path) === noteKey
        ) {
          return failure(ctx, conflict('A canonical Book already uses this Book identity or BookNotes path'));
        }
      }
      for (const [path, bytes] of inputs.value.claims) {
        const claim = await decodeBookNoteOwnershipClaim(path, bytes);
        if (!claim || claim.workspaceId !== workspaceId) {
          return failure(ctx, securityRejected('Invalid retained BookNotes claim'));
        }
        if (
          (claim.bookId.toLowerCase() === foldedBookId || bookNoteOwnershipKey(claim.notePath) === noteKey) &&
          (claim.bookId !== bookId || claim.notePath !== notePath)
        ) {
          return failure(ctx, conflict('BookNotes path or Book identity has a different reserved owner'));
        }
      }

      const before = await this.ready(ctx);
      if (!before.ok) return before;
      if (!sameJsonSnapshot(initial.value, before.value)) {
        return failure(ctx, conflict('Workspace changed before BookNotes registration'));
      }
      for (const file of claims) {
        const claimed = await this.claimOwnershipFile(file, ctx, writeScope);
        if (!claimed.ok) return claimed;
      }

      const verified = await this.readOwnershipFiles(claims, ctx);
      if (!verified.ok) return verified;
      const after = await this.ready(ctx);
      if (!after.ok) return after;
      if (!writeScope.current() || !sameJsonSnapshot(initial.value, after.value)) {
        return failure(ctx, conflict('Workspace changed during BookNotes registration'));
      }
      if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));
      return verified;
    } catch (cause) {
      return failure(ctx, invalid('BookNotes registration failed', cause));
    } finally {
      release?.();
    }
  }

  private async checkedLayout(
    ctx: OperationContext,
    requireUniqueEntries = false,
    scope: 'full' | 'containers' = 'full',
    ownershipVersion: WorkspaceMarkerV3['schemaVersion'] | undefined = this.ownershipVersion,
  ): Promise<Result<true>> {
    const { V3_ROOT, V3_ARTIFACTS, V3_MARKER } = this.paths;
    const prefix = `${V3_ROOT}/`;
    const relativePath = (path: string): string => path.slice(prefix.length);
    function firstDuplicate<T extends { path: string }>(entries: readonly T[]): T | undefined {
      const seen = new Set<string>();
      return entries.find(entry => {
        if (seen.has(entry.path)) return true;
        seen.add(entry.path);
        return false;
      });
    }

    const root = await this.vault.list(V3_ROOT, ctx);
    if (!root.ok) return failure(ctx, root.error);
    const rootNames = ['library', 'notes', 'workspace'];
    const rootPaths = rootNames.map(name => `${prefix}${name}`);
    const invalidRoot = root.value.find(entry => entry.kind !== 'folder' || !rootPaths.includes(entry.path));
    const duplicateRoot = invalidRoot ? undefined : firstDuplicate(root.value);
    if (root.value.length !== rootNames.length || invalidRoot || duplicateRoot) {
      const entry = invalidRoot ?? duplicateRoot;
      const missing = entry ? undefined : rootNames.find(name => !root.value.some(candidate =>
        candidate.path === `${prefix}${name}` && candidate.kind === 'folder'));
      return failure(ctx, issueError('unknown V3 root contents', [
        workspaceIssue(
          entry ? relativePath(entry.path) : missing ?? '.',
          entry?.kind ?? 'missing',
          invalidRoot ? 'unknown-member' : duplicateRoot ? 'duplicate-entry' : 'missing-member',
          'layout',
        ),
      ]));
    }

    const workspace = await this.vault.list(`${prefix}workspace`, ctx);
    if (!workspace.ok) return failure(ctx, workspace.error);
    const workspaceFolders = [V3_ARTIFACTS, `${prefix}workspace/books`, `${prefix}workspace/states`];
    const requiredWorkspacePaths = ['workspace/workspace.json', 'workspace/books', 'workspace/states'];
    const memberCount = workspace.value.filter(entry => entry.path !== V3_ARTIFACTS || entry.kind !== 'folder').length;
    const invalidWorkspace = workspace.value.find(entry => !(
      (entry.kind === 'file' && entry.path === V3_MARKER)
      || (entry.kind === 'folder' && workspaceFolders.includes(entry.path))
    ));
    const duplicateWorkspace = invalidWorkspace ? undefined : firstDuplicate(workspace.value);
    if (memberCount !== requiredWorkspacePaths.length || invalidWorkspace || duplicateWorkspace) {
      const entry = invalidWorkspace ?? duplicateWorkspace;
      const missing = entry ? undefined : requiredWorkspacePaths.find(path => !workspace.value.some(candidate =>
        candidate.path === `${prefix}${path}`));
      return failure(ctx, issueError('unknown V3 workspace contents', [
        workspaceIssue(
          entry ? relativePath(entry.path) : missing ?? 'workspace',
          entry?.kind ?? 'missing',
          invalidWorkspace ? 'unknown-member' : duplicateWorkspace ? 'duplicate-entry' : 'missing-member',
          'layout',
        ),
      ]));
    }
    if (scope === 'containers') return okResult(ctx.operationId, true);

    for (const relative of V3_DIRECTORIES) {
      const directory = `${prefix}${relative}`;
      const listing = await this.vault.list(directory, ctx);
      if (!listing.ok) return failure(ctx, listing.error);
      if (requireUniqueEntries && firstDuplicate(listing.value)) {
        return failure(ctx, issueError('ambiguous V3 layout listing', [
          workspaceIssue(relative, 'folder', 'duplicate-entry', 'layout'),
        ]));
      }
      if (relative === 'workspace/books' && ownershipVersion === 3) {
        const paired = listing.value.find(entry => this.isOwnershipPath(entry.path));
        if (paired) {
          return failure(ctx, issueError('Paired BookNotes record in Markdown workspace', [
            workspaceIssue(relativePath(paired.path), paired.kind, 'note-binding', 'layout'),
          ]));
        }
      }
      if (relative === 'workspace' || relative === 'workspace/books') continue;

      const extension = relative === 'library' ? 'epub' : relative === 'notes' ? 'md' : 'json';
      const parentPrefix = `${directory}/`;
      const extensionSuffix = `.${extension}`;
      const stemPattern = relative.startsWith('workspace/') ? /^[A-Za-z0-9_-]{1,128}$/ : /^[^/]+$/;
      for (const entry of listing.value) {
        if (relative === 'workspace/states' && this.paths.classifyReadingStateCopy(entry.path, entry.kind)) continue;
        if (entry.kind === 'file'
          && entry.path.startsWith(parentPrefix)
          && entry.path.endsWith(extensionSuffix)
          && stemPattern.test(entry.path.slice(parentPrefix.length, -extensionSuffix.length))) continue;
        return failure(ctx, issueError('unknown V3 workspace member', [
          workspaceIssue(entry.path.startsWith(prefix) ? relativePath(entry.path) : '.', entry.kind, 'unknown-member', 'layout'),
        ]));
      }
    }
    return okResult(ctx.operationId, true);
  }

  private async checkExistingWorkspace(ctx: OperationContext, expectedWorkspaceId?: string): Promise<Result<WorkspaceMarkerV3>> {
    if (this.recoveryMaintenance) {
      return failure(ctx, conflict('workspace recovery requires a fresh application after activation'));
    }
    if (expectedWorkspaceId !== undefined && !isStableId(expectedWorkspaceId)) {
      return failure(ctx, securityRejected('invalid expected workspace identity'));
    }
    const expected = expectedWorkspaceId ?? this.workspaceId;
    if (this.workspaceId && expected !== this.workspaceId) {
      return failure(ctx, securityRejected('V3 workspace identity changed', { kind: 'workspace-identity-changed' }));
    }
    const pending = await this.pendingBootstrap(ctx);
    if (!pending.ok) return pending;
    const marker = await this.marker(ctx);
    if (!marker.ok) return marker;
    if (expected && expected !== marker.value.workspaceId) {
      return failure(ctx, securityRejected('V3 workspace identity changed', { kind: 'workspace-marker-identity-mismatch' }));
    }
    if (this.ownershipVersion !== undefined && this.ownershipVersion !== marker.value.schemaVersion) {
      return failure(ctx, securityRejected('Workspace ownership version changed after admission'));
    }
    const layout = await this.checkedLayout(ctx, false, 'full', marker.value.schemaVersion);
    return layout.ok ? marker : layout;
  }

  /** Read-only host preflight pins live identity/layout but gives schema 1 no write authority.
   * The default preserves compatibility for standalone callers performing formal admission.
   */
  async validateExistingWorkspace(
    context: OperationContext,
    expectedWorkspaceId?: string,
    mode?: 'read-only',
  ): Promise<Result<JsonObject>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const ctx = { ...context };
    const before = await this.checkExistingWorkspace(ctx, expectedWorkspaceId);
    if (!before.ok) return before;

    const readOnly = mode === 'read-only' || this.ownershipVersion === 1;
    let marker = before.value;
    if (readOnly && marker.schemaVersion === 1 && this.ownershipVersion === undefined) {
      try {
        const planned = await this.planLegacyNoteOwnership(marker, ctx);
        if (!planned.ok) return planned;
        const duties = await this.checkLegacyOwnershipDuties(ctx);
        if (!duties.ok) return duties;
      } catch (cause) {
        return failure(ctx, invalid('Legacy workspace inspection failed', cause));
      }
    } else if (!readOnly) {
      const admitted = await this.admitNoteOwnership(marker, ctx);
      if (!admitted.ok) return admitted;
      marker = admitted.value;
    }

    const final = await this.marker(ctx);
    if (!final.ok) return final;
    if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));
    if (
      this.recoveryMaintenance ||
      !sameJsonSnapshot(marker, final.value) ||
      (this.workspaceId && this.workspaceId !== marker.workspaceId) ||
      (this.ownershipVersion !== undefined && this.ownershipVersion !== marker.schemaVersion)
    ) {
      return failure(ctx, conflict('V3 marker changed during validation'));
    }

    this.workspaceId = marker.workspaceId;
    this.ownershipVersion = marker.schemaVersion;
    return okResult<JsonObject>(ctx.operationId, { ...marker });
  }

  /** A pinned book-scoped session rechecks the marker without rescanning unrelated Books. */
  async validateWorkspace(
    context: OperationContext,
    expectedWorkspaceId?: string,
  ): Promise<Result<JsonObject>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);
    if (expectedWorkspaceId !== undefined && !isStableId(expectedWorkspaceId)) {
      return failure(context, securityRejected('invalid expected workspace identity'));
    }

    const expected = expectedWorkspaceId ?? this.workspaceId;
    if (this.workspaceId && this.workspaceId !== expected) {
      return failure(context, securityRejected('V3 workspace identity changed'));
    }
    if (this.workspaceId && context.bookId !== undefined) {
      const ready = await this.ready(context);
      if (!ready.ok) return ready;
      if (context.signal.aborted) return failure(context, createDomainError('cancelled'));
      return okResult(context.operationId, ready.value);
    }

    const marker = await this.checkExistingWorkspace(context, expected ?? undefined);
    if (!marker.ok) return marker;
    const admitted = this.ownershipVersion === 1
      ? marker
      : await this.admitNoteOwnership(marker.value, context);
    if (!admitted.ok) return admitted;

    const previousId = this.workspaceId;
    const previousVersion = this.ownershipVersion;
    const admitting = previousVersion === undefined;
    if (admitting) {
      this.workspaceId = admitted.value.workspaceId;
      this.ownershipVersion = admitted.value.schemaVersion;
    }

    const scanned = await this.scanBookDocuments(context);
    const interrupted = scanned.ok ? await this.queryJsonReplacements(context) : undefined;
    const final = scanned.ok ? await this.marker(context) : undefined;
    if (
      !scanned.ok ||
      !final?.ok ||
      !sameJsonSnapshot(final.value, admitted.value) ||
      context.signal.aborted
    ) {
      if (admitting) {
        this.workspaceId = previousId;
        this.ownershipVersion = previousVersion;
      }
      return failure(
        context,
        !scanned.ok
          ? scanned.error
          : context.signal.aborted
            ? createDomainError('cancelled')
            : final && !final.ok
              ? final.error
              : conflict('V3 marker changed during validation'),
      );
    }

    const snapshot: JsonObject = admitted.value;
    return okResult<JsonObject>(context.operationId, {
      ...snapshot,
      ...(interrupted?.ok && interrupted.value.replacements.length
        ? { jsonReplacements: interrupted.value.replacements }
        : {}),
      ...(interrupted && !interrupted.ok ? { jsonInspectionError: interrupted.error.code } : {}),
    });
  }

  async validateOrInitialize(
    ctx: OperationContext,
    requireEmpty = false,
  ): Promise<Result<JsonObject>> {
    const contextError = operationContextError(ctx);
    if (contextError) return failure(ctx, contextError);
    if (this.recoveryMaintenance || this.initializationBusy) {
      return failure(ctx, conflict('another workspace bootstrap is in progress'));
    }

    ctx = { ...ctx };
    this.initializationBusy = true;
    let artifacts: WorkspaceBootstrapArtifacts | undefined;
    try {
      const workspaceId = this.workspaceId;
      if (workspaceId) {
        if (requireEmpty) {
          return failure(ctx, conflict('workspace already initialized; new creation refused'));
        }
        return await this.validateWorkspace(ctx, workspaceId);
      }

      const markerExists = await this.vault.exists(this.paths.V3_MARKER, ctx);
      if (!markerExists.ok) return failure(ctx, markerExists.error);
      if (markerExists.value) {
        if (requireEmpty) {
          return failure(ctx, conflict('workspace already initialized; new creation refused'));
        }
        return await this.validateWorkspace(ctx);
      }

      const pending = await this.pendingBootstrap(ctx);
      if (!pending.ok) return pending;
      const admission = await this.bootstrapAdmission(ctx);
      if (!admission.ok) return failure(ctx, admission.error);

      const marker: WorkspaceMarkerV3 = {
        kind: 'ob-ebook-workspace',
        dataModel: 'ob-ebook-v3',
        schemaVersion: 3,
        bookNoteOwnership: 'markdown-id-v1',
        workspaceId: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      const candidate = WorkspaceBootstrapArtifacts.initialization(
        this.vault,
        this.initializationOptions.operationId ?? crypto.randomUUID(),
        marker.workspaceId,
      );
      if ('code' in candidate) return failure(ctx, candidate);
      artifacts = candidate;

      const pinned = await artifacts.pinNew(ctx);
      if (!pinned.ok) return failure(ctx, pinned.error);
      const staged = await artifacts.stage(
        new Map([[recoveryMarkerPath, bootstrapBytes(marker)]]),
        ctx,
      );
      if (!staged.ok) return failure(ctx, staged.error);
      return await this.publishWorkspaceInitialization(artifacts, marker.workspaceId, ctx);
    } catch (cause) {
      return failure(ctx, createDomainError('partial', {
        message: 'initialization interrupted; inspect original operation before continuing',
        cause: { stage: artifacts?.root, cause },
      }));
    } finally {
      artifacts?.release();
      this.initializationBusy = false;
    }
  }

  private async publishWorkspaceInitialization(
    artifacts: WorkspaceBootstrapArtifacts,
    workspaceId: string,
    ctx: OperationContext,
  ): Promise<Result<JsonObject>> {
    const admission = await this.bootstrapAdmission(ctx, artifacts.root);
    if (!admission.ok) return failure(ctx, admission.error);
    const published = await artifacts.publish(ctx);
    if (!published.ok) return failure(ctx, published.error);

    // Once published, settlement and validation must not inherit caller cancellation.
    const independent = { ...ctx, signal: new AbortController().signal };
    const settled = await artifacts.settle(independent);
    if (!settled.ok) return settled;
    this.workspaceId = workspaceId;
    const valid = await this.validateWorkspace(independent, workspaceId);
    if (!valid.ok) return valid;

    if (this.initializationOptions.operationId) {
      return okResult(ctx.operationId, {
        ...valid.value,
        cleanup: {
          status: 'retained',
          path: artifacts.root,
          reason: 'host-checkpoint-not-cleared',
        },
      });
    }
    const cleanup = await artifacts.finishInitialization(
      ctx,
      (id) => this.validateExistingWorkspace(ctx, id, 'read-only'),
    );
    return okResult(ctx.operationId, {
      ...valid.value,
      ...(cleanup.ok ? cleanup.value : {
        cleanup: { status: 'retained', path: artifacts.root, reason: cleanup.error.code },
      }),
    });
  }

  private async bootstrapAdmission(
    ctx: OperationContext,
    ownCandidateRoot?: string,
  ): Promise<Result<void>> {
    const responsibilities = await inspectBootstrapResponsibilities(this.vault, ctx, ownCandidateRoot);
    if (!responsibilities.ok) return responsibilities;
    const restores = await inspectRestoreActivations(this.vault, ctx);
    if (!restores.ok) return failure(ctx, restores.error);
    if (restores.value.blocked) {
      return failure(ctx, createDomainError('partial', { message: 'unsettled restore publication blocks bootstrap' }));
    }
    return okResult(ctx.operationId, undefined);
  }

  private initializationPreview?: {
    previewId: string;
    artifacts: WorkspaceBootstrapArtifacts;
    workspaceId: string;
  };

  /** Discovery only blocks; it never supplies ownership, a delete lease or permission to replay. */
  private async pendingBootstrap(
    ctx: OperationContext,
  ): Promise<Result<JsonObject>> {
    if (!this.vault.listJsonStagingRoots) return okResult(ctx.operationId, {});
    const roots = await this.vault.listJsonStagingRoots(ctx);
    if (!roots.ok) return failure(ctx, roots.error);

    const seen = new Set<string>();
    const prefix = `${this.paths.V3_ROOT}/workspace/artifacts/`;
    for (const entry of roots.value) {
      const name = entry.path.slice(entry.path.lastIndexOf('/') + 1).toLowerCase();
      if (!isJsonStagingRoot(entry.path) || seen.has(name)) {
        return failure(ctx, conflict('ambiguous bootstrap discovery'));
      }
      seen.add(name);
      if (entry.kind !== 'folder') {
        return failure(ctx, conflict('invalid bootstrap discovery kind'));
      }
      if (!entry.path.startsWith(prefix)) continue;

      const intentPath = `${entry.path}/bootstrap.json`;
      const settledPath = `${entry.path}/settled.json`;
      const hasIntent = await this.vault.exists(intentPath, ctx);
      if (!hasIntent.ok) return failure(ctx, hasIntent.error);
      const hasTerminal = await this.vault.exists(settledPath, ctx);
      if (!hasTerminal.ok) return failure(ctx, hasTerminal.error);
      if (hasTerminal.value) {
        const terminal = await this.vault.read(settledPath, ctx);
        if (!terminal.ok) return failure(ctx, terminal.error);
        try {
          if (decodeBootstrapCompletion(JSON.parse(decoder.decode(terminal.value)), entry.path)) {
            continue;
          }
        } catch {
          // Unrecognized terminal evidence still requires classification below.
        }
      }

      const responsibility = await inspectBootstrapCandidateResponsibility(this.vault, entry.path, ctx);
      if (responsibility.ok && !responsibility.value.pending) continue;

      if (!hasIntent.value) {
        const markerExists = await this.vault.exists(this.paths.V3_MARKER, ctx);
        if (!markerExists.ok) return failure(ctx, markerExists.error);
        if (!markerExists.value) {
          const members = await this.vault.list(entry.path, ctx);
          if (!members.ok) return failure(ctx, members.error);
          if (members.value.length > 0) {
            return failure(ctx, createDomainError(
              'partial',
              { message: 'unclassified staging evidence blocks empty-workspace bootstrap', cause: { root: entry.path } },
            ));
          }
        }
        continue;
      }

      const raw = await this.vault.read(intentPath, ctx);
      if (!raw.ok) return failure(ctx, raw.error);
      let intent: ReturnType<typeof decodeBootstrapIntent> | undefined;
      try {
        intent = decodeBootstrapIntent(JSON.parse(decoder.decode(raw.value)));
      } catch {
        intent = undefined;
      }
      const settled = await this.vault.read(settledPath, ctx);
      const expected = bootstrapBytes({
        kind: 'workspace-role-publication-settled',
        version: 1,
        intentSha256: await bootstrapHash(raw.value),
      });
      if (!intent || intent.candidateRoot !== entry.path || !settled.ok || !sameBytes(settled.value, expected)) {
        return failure(ctx, createDomainError(
          'partial',
          {
            message: 'workspace bootstrap has unresolved role publication; explicit continuation required',
            cause: intent ? {
            kind: 'workspace-activation-incomplete',
            stage: entry.path,
            expectedWorkspaceId: intent.workspaceId,
          } : { root: entry.path } },
        ));
      }
    }
    return okResult(ctx.operationId, {});
  }

  async previewWorkspaceInitializationContinuation(
    root: string,
    ctx: OperationContext,
  ): Promise<Result<JsonObject>> {
    if (operationContextError(ctx) || ctx.bookId !== undefined) {
      return failure(ctx, securityRejected('invalid initialization continuation scope'));
    }
    if (this.recoveryMaintenance || this.initializationBusy) {
      return failure(ctx, conflict('another workspace bootstrap is in progress'));
    }

    ctx = { ...ctx };
    this.initializationBusy = true;
    try {
      const artifacts = WorkspaceBootstrapArtifacts.initializationAt(
        this.vault,
        root,
        this.initializationOptions.operationId,
      );
      if ('code' in artifacts) return failure(ctx, artifacts);
      this.initializationPreview?.artifacts.release();
      this.initializationPreview = undefined;

      const captured = await artifacts.capture(ctx);
      if (!captured.ok) return failure(ctx, captured.error);
      const { workspaceId, intentSha256, observation } = captured.value;
      if (this.workspaceId && this.workspaceId !== workspaceId) {
        artifacts.release();
        return failure(ctx, conflict('initialization differs from the pinned workspace'));
      }
      const previewId = crypto.randomUUID();
      this.initializationPreview = { previewId, artifacts, workspaceId };
      return okResult(ctx.operationId, { previewId, root, intentSha256, workspaceId, ...observation });
    } finally {
      this.initializationBusy = false;
    }
  }

  /** The preview is spent before dispatch, including attempts that do not publish. */
  async continueWorkspaceInitialization(
    previewId: string,
    ctx: OperationContext,
  ): Promise<Result<JsonObject>> {
    if (operationContextError(ctx) || ctx.bookId !== undefined) {
      return failure(ctx, securityRejected('invalid initialization continuation scope'));
    }
    if (this.recoveryMaintenance || this.initializationBusy) {
      return failure(ctx, conflict('another workspace bootstrap is in progress'));
    }
    const frozen = this.initializationPreview;
    if (!frozen || frozen.previewId !== previewId) {
      return failure(ctx, conflict('fresh explicit initialization continuation preview required'));
    }

    this.initializationPreview = undefined;
    this.initializationBusy = true;
    try {
      if (this.workspaceId && this.workspaceId !== frozen.workspaceId) {
        return failure(ctx, conflict('initialization differs from the pinned workspace'));
      }
      return await this.publishWorkspaceInitialization(frozen.artifacts, frozen.workspaceId, { ...ctx });
    } finally {
      frozen.artifacts.release();
      this.initializationBusy = false;
    }
  }

  /** Host-only, after readback proves the setup locator is gone. */
  async finishWorkspaceInitialization(
    locator: { root: string; operationId: string; workspaceId: string },
    ctx: OperationContext,
  ): Promise<Result<JsonObject>> {
    if (
      operationContextError(ctx) || ctx.bookId !== undefined || !locator ||
      locator.root !== this.paths.V3_ROOT || !isStableId(locator.workspaceId) ||
      (this.workspaceId && this.workspaceId !== locator.workspaceId) ||
      this.initializationOptions.operationId !== locator.operationId
    ) {
      return failure(ctx, securityRejected('invalid initialization finish scope'));
    }
    if (this.recoveryMaintenance || this.initializationBusy) {
      return failure(ctx, conflict('another workspace bootstrap is in progress'));
    }

    this.initializationBusy = true;
    ctx = { ...ctx };
    try {
      const artifacts = WorkspaceBootstrapArtifacts.initialization(
        this.vault,
        locator.operationId,
        locator.workspaceId,
      );
      if ('code' in artifacts) return failure(ctx, artifacts);
      const finished = await artifacts.finishInitialization(
        ctx,
        (id) => this.validateExistingWorkspace(ctx, id, 'read-only'),
      );
      return finished.ok ? okResult(ctx.operationId, { ...finished.value }) : failure(ctx, finished.error);
    } finally {
      this.initializationBusy = false;
    }
  }

  private async recoveryOperation<T>(
    ctx: OperationContext,
    run: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const contextError = operationContextError(ctx);
    if (contextError) return failure(ctx, contextError);
    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }
    if (ctx.bookId !== undefined) {
      return failure(ctx, securityRejected('workspace recovery requires whole-workspace scope'));
    }
    if (this.recoveryBusy || this.initializationBusy) {
      return failure(ctx, conflict('another workspace bootstrap is in progress'));
    }

    this.initializationPreview?.artifacts.release();
    this.initializationPreview = undefined;
    this.recoveryBusy = true;
    this.recoveryMaintenance = true;
    try {
      return await run();
    } catch (cause) {
      return failure(ctx, createDomainError('partial', {
        message: 'workspace recovery interrupted; inspect retained roots before retry', cause,
      }));
    } finally {
      // Ending this attempt does not end maintenance: retained roots may still be needed.
      this.recoveryBusy = false;
    }
  }

  /** Full inventory, never the ordinary book scan’s skip-invalid policy. */
  private async recoveryTree(
    root: string,
    context: OperationContext,
  ): Promise<Result<RecoveryTree>> {
    const files = new Map<string, Uint8Array>();
    const issues: WorkspaceIssue[] = [];
    const folders = new Set<string>(['']);
    const jsonLeaf = /^[A-Za-z0-9_-]{1,128}\.json$/;

    for (const directory of ['', ...V3_DIRECTORIES]) {
      if (!folders.has(directory)) continue;

      const directoryPath = directory ? `${root}/${directory}` : root;
      const listed = await this.vault.list(directoryPath, context);
      if (!listed.ok) return failure(context, listed.error);

      const seen = new Set<string>();
      const prefix = `${directoryPath}/`;
      for (const entry of listed.value) {
        const leaf = entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : '';
        const relative = directory ? `${directory}/${leaf}` : leaf;

        if (seen.has(entry.path)) {
          issues.push(workspaceIssue(relative, entry.kind, 'duplicate-entry'));
          continue;
        }
        seen.add(entry.path);

        // This support namespace is not payload and cannot change the source digest.
        if (relative === 'workspace/artifacts' && entry.kind === 'folder') continue;

        const folder = V3_DIRECTORIES.some((known) => known === relative);
        let file = false;
        switch (directory) {
          case 'workspace':
            file = relative === recoveryMarkerPath;
            break;
          case 'library':
            file = /^[^/]+\.epub$/.test(leaf);
            break;
          case 'notes':
            file = /^[^/]+\.md$/.test(leaf);
            break;
          case 'workspace/books':
            file = jsonLeaf.test(leaf) || isBookNoteOwnershipLeaf(leaf);
            break;
          case 'workspace/states':
            file = jsonLeaf.test(leaf);
            break;
        }

        if (
          !leaf ||
          leaf.includes('/') ||
          !isSafeRelativePath(relative) ||
          relative.includes(':') ||
          (folder ? entry.kind !== 'folder' : !file || entry.kind !== 'file')
        ) {
          issues.push(workspaceIssue(relative || '.', entry.kind, 'unknown-member'));
          continue;
        }

        if (folder) {
          folders.add(relative);
        } else {
          const read = await this.vault.read(entry.path, context);
          if (!read.ok) return failure(context, read.error);
          files.set(relative, Uint8Array.from(read.value));
        }
      }
    }

    for (const directory of V3_DIRECTORIES) {
      if (!folders.has(directory)) {
        issues.push(workspaceIssue(directory, 'missing', 'missing-member'));
      }
    }

    return okResult(context.operationId, { files, issues, digest: await recoveryDigest(files) });
  }

  private async recoveryCandidate(
    source: RecoveryTree,
    markerBytes: Uint8Array,
    mode: 'original-marker' | 'new-identity',
    context: OperationContext,
  ): Promise<Result<{
    tree: RecoveryTree;
    counts: WorkspaceRecoveryCounts;
    historicalWorkspaceIds: string[];
  }>> {
    const issues = [...source.issues];
    // Unchanged bytes are private inventory snapshots, not a second copy of the library.
    const files = new Map(source.files);
    const marker = recoveryMarker(markerBytes);
    if (!marker) return failure(context, securityRejected('invalid recovery marker'));

    const counts: WorkspaceRecoveryCounts = { books: 0, notes: 0, states: 0, bookmarks: 0 };
    const books = new Map<string, BookDocumentV3>();
    const notes = new Map<string, string>();
    const states = new Set<string>();
    const retainedClaims = new Map<string, Uint8Array>();
    const claimScopes = new Set<string>();
    const noteKeys = new Set<string>();
    const bookKeys = new Set<string>();
    const booksPrefix = 'workspace/books/';
    const statesPrefix = 'workspace/states/';

    for (const [path, bytes] of files) {
      const isBook = path.startsWith(booksPrefix);
      if (!isBook && !path.startsWith(statesPrefix)) continue;

      if (isBook && isBookNoteOwnershipLeaf(path.slice(booksPrefix.length))) {
        const claim = await decodeBookNoteOwnershipClaim(path, bytes);
        if (!claim) {
          issues.push(workspaceIssue(path, 'file', 'note-binding'));
        } else {
          retainedClaims.set(path, bytes);
          claimScopes.add(claim.workspaceId);
        }
        continue;
      }

      const id = path.slice(path.lastIndexOf('/') + 1, -5);
      let parsed: unknown;
      try {
        parsed = JSON.parse(decoder.decode(bytes));
      } catch {
        issues.push(workspaceIssue(path, 'file', 'invalid-document'));
        continue;
      }

      if (isBook) {
        const document = validateBookDocumentV3(parsed);
        if (!document.ok || document.value.bookId !== id) {
          issues.push(workspaceIssue(path, 'file', 'invalid-document'));
          continue;
        }
        books.set(id, document.value);
        counts.books++;
        counts.bookmarks += document.value.bookmarks?.length ?? 0;
      } else {
        const state = validateReadingStateV3(parsed);
        if (!state.ok || state.value.bookId !== id) {
          issues.push(workspaceIssue(path, 'file', 'invalid-document'));
          continue;
        }
        states.add(id);
        counts.states++;
      }
    }

    if (mode === 'new-identity' && books.size === 0) {
      issues.push(workspaceIssue('workspace/books', 'folder', 'missing-member'));
    }

    const historical = new Set<string>();
    const originalId = mode === 'original-marker'
      ? marker.workspaceId
      : (claimScopes.values() as Iterator<string, undefined>).next().value;
    if (
      (marker.schemaVersion === 3 && retainedClaims.size > 0) ||
      claimScopes.size > 1 ||
      (mode === 'original-marker' && claimScopes.size > 0 && !claimScopes.has(marker.workspaceId))
    ) {
      issues.push(workspaceIssue('workspace/books', 'folder', 'note-binding'));
    }

    if (mode === 'new-identity') {
      for (const scope of claimScopes) historical.add(scope);
      for (const path of retainedClaims.keys()) files.delete(path);
    }

    const requireCompleteClaims = mode === 'original-marker'
      ? marker.schemaVersion === 2
      : retainedClaims.size > 0;
    const matchedClaims = new Set<string>();

    for (const [id, book] of books) {
      const notePath = book.note.path;
      const noteKey = bookNoteOwnershipKey(notePath);
      const bookKey = id.toLowerCase();
      if (noteKeys.has(noteKey) || bookKeys.has(bookKey)) {
        issues.push(workspaceIssue(notePath, 'file', 'note-binding'));
      }
      noteKeys.add(noteKey);
      bookKeys.add(bookKey);

      if (originalId) {
        const claims = await bookNoteOwnershipFiles(originalId, id, notePath);
        for (const claim of claims) {
          const observed = retainedClaims.get(claim.path);
          if (observed && sameBytes(observed, claim.bytes)) {
            matchedClaims.add(claim.path);
          } else if (observed || requireCompleteClaims) {
            issues.push(workspaceIssue(claim.path, observed ? 'file' : 'missing', 'note-binding'));
          }
        }
      }
      if (mode === 'new-identity' && marker.schemaVersion === 2) {
        const claims = await bookNoteOwnershipFiles(marker.workspaceId, id, notePath);
        for (const claim of claims) files.set(claim.path, claim.bytes);
      }

      const sourceBytes = files.get(book.source.path);
      if (!sourceBytes) {
        issues.push(workspaceIssue(book.source.path, 'missing', 'missing-member'));
      } else if (
        sourceBytes.length !== book.source.byteSize ||
        (await sha256(sourceBytes)) !== book.source.sha256.toLowerCase()
      ) {
        issues.push(workspaceIssue(book.source.path, 'file', 'source-mismatch'));
      }
      if (!states.has(id)) {
        issues.push(workspaceIssue(`${statesPrefix}${id}.json`, 'missing', 'missing-member'));
      }
      if (notes.has(notePath)) {
        issues.push(workspaceIssue(notePath, 'file', 'note-binding'));
      }
      notes.set(notePath, id);

      const noteBytes = files.get(notePath);
      if (!noteBytes) {
        if (
          marker.schemaVersion === 3 ||
          book.annotations.length > 0 ||
          book.tombstones?.some((tombstone) => tombstone.status === 'pending')
        ) {
          issues.push(workspaceIssue(notePath, 'missing', 'missing-member'));
        }
        continue;
      }

      if (mode === 'original-marker') {
        const parsed = await parseSemanticBookNoteV3(noteBytes, id, marker.workspaceId);
        if (!parsed.ok) issues.push(workspaceIssue(notePath, 'file', 'unsafe-backlink'));
      } else {
        const rebound = await rebindBookNoteWorkspaceV3(noteBytes, id, marker.workspaceId);
        if (!rebound.ok) {
          issues.push(workspaceIssue(notePath, 'file', 'unsafe-backlink'));
          continue;
        }
        for (const workspaceId of rebound.value.historicalWorkspaceIds) historical.add(workspaceId);
        // Historical deletion evidence is not proof for a changed projection unit.
        if (book.tombstones?.some((tombstone) => rebound.value.changedAnnotationIds.includes(tombstone.annotationId))) {
          issues.push(workspaceIssue(notePath, 'file', 'pending-proof'));
          continue;
        }
        files.set(notePath, rebound.value.bytes);
      }
    }

    if (mode === 'original-marker' && marker.schemaVersion === 1 && matchedClaims.size !== retainedClaims.size) {
      issues.push(workspaceIssue('workspace/books', 'folder', 'note-binding'));
    }
    for (const id of states) {
      if (!books.has(id)) {
        issues.push(workspaceIssue(`${statesPrefix}${id}.json`, 'file', 'identity-mismatch'));
      }
    }
    for (const path of files.keys()) {
      if (!path.startsWith('notes/')) continue;
      counts.notes++;
      if (!notes.has(path)) issues.push(workspaceIssue(path, 'file', 'note-binding'));
    }
    if (historical.size > 1 || (mode === 'new-identity' && historical.has(marker.workspaceId))) {
      issues.push(workspaceIssue('notes', 'folder', 'identity-mismatch'));
    }

    files.set(recoveryMarkerPath, markerBytes.slice());
    return okResult(context.operationId, {
      tree: { files, issues, digest: await recoveryDigest(files) },
      counts,
      historicalWorkspaceIds: [...historical].sort(),
    });
  }

  /** A marker-only skeleton still binds the full live trees, not just the marker. */
  private async observeMarkerOnlyRecovery(
    checkpoint: WorkspaceRecoveryCheckpoint,
    ctx: OperationContext,
  ): Promise<Result<{
    observation: WorkspaceRecoveryPreview['observation'];
    source?: RecoveryTree;
    target?: RecoveryTree;
  }> | undefined> {
    const conflictResult = () => okResult(ctx.operationId, { observation: 'conflict' as const });
    const retainedExists = await this.vault.exists(checkpoint.retainedRoot, ctx);
    if (!retainedExists.ok) return failure(ctx, retainedExists.error);
    if (retainedExists.value) return undefined;

    const stageExists = await this.vault.exists(checkpoint.stageRoot, ctx);
    if (!stageExists.ok) return failure(ctx, stageExists.error);
    let markerBytes: Uint8Array | undefined;
    if (stageExists.value) {
      const workspacePath = `${checkpoint.stageRoot}/workspace`;
      const markerPath = `${checkpoint.stageRoot}/${recoveryMarkerPath}`;
      const rootListing = await this.vault.list(checkpoint.stageRoot, ctx);
      if (!rootListing.ok) return failure(ctx, rootListing.error);
      const workspaceEntry = rootListing.value[0];
      if (rootListing.value.length !== 1 || workspaceEntry?.kind !== 'folder' ||
          workspaceEntry.path !== workspacePath) return undefined;

      const workspaceListing = await this.vault.list(workspacePath, ctx);
      if (!workspaceListing.ok) return failure(ctx, workspaceListing.error);
      if (workspaceListing.value.length > 1 ||
          workspaceListing.value.some((entry) => entry.kind !== 'file' || entry.path !== markerPath)) return undefined;
      if (workspaceListing.value.length !== 0) {
        const read = await this.vault.read(markerPath, ctx);
        if (!read.ok) return failure(ctx, read.error);
        markerBytes = Uint8Array.from(read.value);
      }
    }

    const activeResult = await this.recoveryTree(this.paths.V3_ROOT, ctx);
    if (!activeResult.ok) return failure(ctx, activeResult.error);
    const active = activeResult.value;
    if (active.issues.length !== 0) return conflictResult();

    if (markerBytes !== undefined) {
      const marker = recoveryMarker(markerBytes);
      if (!marker || marker.workspaceId !== checkpoint.targetWorkspaceId ||
          active.files.has(recoveryMarkerPath) || active.digest !== checkpoint.sourceDigest) {
        return conflictResult();
      }
      const files = new Map(active.files);
      files.set(recoveryMarkerPath, markerBytes);
      const target: RecoveryTree = { files, digest: await recoveryDigest(files), issues: [] };
      return target.digest === checkpoint.targetDigest
        ? okResult(ctx.operationId, { observation: 'source-active', source: active, target })
        : conflictResult();
    }

    const marker = recoveryMarker(active.files.get(recoveryMarkerPath));
    if (!marker || marker.workspaceId !== checkpoint.targetWorkspaceId || active.digest !== checkpoint.targetDigest) {
      return conflictResult();
    }
    const files = new Map(active.files);
    files.delete(recoveryMarkerPath);
    const source: RecoveryTree = { files, digest: await recoveryDigest(files), issues: [] };
    return source.digest === checkpoint.sourceDigest
      ? okResult(ctx.operationId, { observation: 'target-active', source, target: active })
      : conflictResult();
  }

  private async observeRecovery(
    checkpoint: WorkspaceRecoveryCheckpoint,
    context: OperationContext,
    artifacts?: WorkspaceBootstrapArtifacts,
  ): Promise<Result<{
    observation: WorkspaceRecoveryPreview['observation'];
    source?: RecoveryTree;
    target?: RecoveryTree;
  }>> {
    const ctx = context;
    const conflictResult = () => okResult(ctx.operationId, { observation: 'conflict' as const });
    if (checkpoint.version === 2) {
      if (!artifacts) {
        return failure(ctx, conflict('recovery requires a selected original operation'));
      }
      const inspected = await artifacts.inspectRecovery(checkpoint.intentSha256!, ctx);
      if (!inspected.ok) {
        return inspected.error.code === 'conflict' ? conflictResult() : failure(ctx, inspected.error);
      }
      const { source: sourceFiles, target: targetFiles, observation: slots } = inspected.value;
      const source: RecoveryTree = {
        files: sourceFiles,
        issues: [],
        digest: await recoveryDigest(sourceFiles),
      };
      const target: RecoveryTree = {
        files: targetFiles,
        issues: [],
        digest: await recoveryDigest(targetFiles),
      };
      if (source.digest !== checkpoint.sourceDigest || target.digest !== checkpoint.targetDigest) {
        return conflictResult();
      }
      const observation: WorkspaceRecoveryPreview['observation'] = slots.complete
        ? 'target-active'
        : checkpoint.mode === 'new-identity' && slots.sourcePreserved ? 'source-preserved' : 'source-active';
      return okResult(ctx.operationId, { observation, source, target });
    }

    if (checkpoint.mode === 'original-marker') {
      const markerOnly = await this.observeMarkerOnlyRecovery(checkpoint, ctx);
      if (markerOnly) return markerOnly;
    }

    const trees = new Map<string, RecoveryTree>();
    const activeRoot = this.paths.V3_ROOT;
    for (const root of [activeRoot, checkpoint.stageRoot, checkpoint.retainedRoot]) {
      const exists = await this.vault.exists(root, ctx);
      if (!exists.ok) return failure(ctx, exists.error);
      if (!exists.value) continue;
      const tree = await this.recoveryTree(root, ctx);
      if (!tree.ok) return tree;
      trees.set(root, tree.value);
    }
    const active = trees.get(activeRoot);
    const stage = trees.get(checkpoint.stageRoot);
    const retained = trees.get(checkpoint.retainedRoot);
    const matches = (tree: RecoveryTree | undefined, digest: string): boolean =>
      tree !== undefined && tree.issues.length === 0 && tree.digest === digest;
    const { sourceDigest, targetDigest } = checkpoint;

    if (checkpoint.mode === 'original-marker') {
      if (!retained && active && stage) {
        if (matches(active, sourceDigest) && matches(stage, targetDigest)) {
          return okResult(ctx.operationId, { observation: 'source-active', source: active, target: stage });
        }
        if (matches(active, targetDigest) && matches(stage, sourceDigest)) {
          return okResult(ctx.operationId, { observation: 'target-active', source: stage, target: active });
        }
      }
    } else {
      if (!retained && active && stage && matches(active, sourceDigest) && matches(stage, targetDigest)) {
        return okResult(ctx.operationId, { observation: 'source-active', source: active, target: stage });
      }
      if (!active && retained && stage && matches(retained, sourceDigest) && matches(stage, targetDigest)) {
        return okResult(ctx.operationId, { observation: 'source-preserved', source: retained, target: stage });
      }
      if (!stage && retained && active && matches(retained, sourceDigest) && matches(active, targetDigest)) {
        return okResult(ctx.operationId, { observation: 'target-active', source: retained, target: active });
      }
    }
    return conflictResult();
  }

  prepareWorkspaceRecovery(
    request: WorkspaceRecoveryRequest,
    context: OperationContext,
  ): Promise<Result<WorkspaceRecoveryPreview>> {
    const ctx = { ...context };
    const signal = ctx.signal;

    const reject = (message: string) => failure(ctx, securityRejected(message));
    const captureRequest = (input: unknown): WorkspaceRecoveryRequest | undefined => {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
      const field = (key: string): unknown => {
        const data = Object.getOwnPropertyDescriptor(input, key);
        if (!data) return undefined;
        if (!('value' in data)) throw new Error('accessor request');
        return data.value;
      };
      const mode = field('mode');
      const allowed = mode === 'original-marker' ? ['mode', 'markerBytes', 'expectedWorkspaceId']
        : mode === 'resume' ? ['mode', 'checkpoint'] : ['mode'];
      if (Reflect.ownKeys(input).some((key) => typeof key !== 'string' || !allowed.includes(key))) return undefined;
      if (mode === 'resume') {
        const checkpoint = workspaceRecoveryCheckpoint(field('checkpoint'));
        return checkpoint ? { mode, checkpoint } : undefined;
      }
      if (mode === 'new-identity') return { mode };
      if (mode !== 'original-marker') return undefined;
      const bytes = field('markerBytes');
      const expected = field('expectedWorkspaceId');
      if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]' ||
          (expected !== undefined && !isStableId(expected))) return undefined;
      return {
        mode,
        markerBytes: Uint8Array.from(bytes as Uint8Array),
        ...(expected !== undefined ? { expectedWorkspaceId: expected } : {}),
      };
    };

    let selection: WorkspaceRecoveryRequest | undefined;
    try {
      selection = captureRequest(request);
    } catch {
      return Promise.resolve(reject('invalid workspace recovery request'));
    }
    if (!selection) return Promise.resolve(reject('invalid workspace recovery request'));

    const captured = selection;

    return this.recoveryOperation(ctx, async (): Promise<Result<WorkspaceRecoveryPreview>> => {
      const matchesPin = (workspaceId: string): boolean =>
        !this.workspaceId || this.workspaceId === workspaceId;

      // Establish the identity prerequisite before any selected capability is released.
      if (captured.mode === 'original-marker') {
        const marker = recoveryMarker(captured.markerBytes);
        if (!marker) return reject('invalid original marker');
        if ((captured.expectedWorkspaceId && marker.workspaceId !== captured.expectedWorkspaceId) || !matchesPin(marker.workspaceId)) {
          return reject('original marker does not match pinned identity');
        }
      } else if (captured.mode === 'resume' && captured.checkpoint.mode === 'original-marker' &&
          !matchesPin(captured.checkpoint.targetWorkspaceId)) {
        return reject('original marker does not match pinned identity');
      }

      const previous = [...this.recoveryPreviews.values(), ...this.recoveryStaged.values()];
      for (const entry of previous) {
        entry.artifacts?.release();
        entry.legacyMarker?.release();
      }

      this.recoveryPreviews.clear();
      this.recoveryStaged.clear();

      const snapshotChanged = () => workspaceIssue('.', 'unknown', 'snapshot-changed', 'recovery');
      const markerPresent = () => workspaceIssue(recoveryMarkerPath, 'file', 'marker-present', 'recovery');
      const conflictPreview = (checkpoint: WorkspaceRecoveryCheckpoint): Result<WorkspaceRecoveryPreview> => {
        const preview: WorkspaceRecoveryPreview = {
          previewId: crypto.randomUUID(),
          mode: 'resume',
          workspaceId: checkpoint.targetWorkspaceId,
          createdAt: '',
          counts: { books: 0, notes: 0, states: 0, bookmarks: 0 },
          blockers: [snapshotChanged()],
          canCommit: false,
          identityEvidence: { kind: 'checkpoint', historicalWorkspaceIds: [], pinned: !!this.workspaceId },
          observation: 'conflict',
          retainedRoot: checkpoint.retainedRoot,
        };
        return okResult(ctx.operationId, preview);
      };

      let artifacts: WorkspaceBootstrapArtifacts | undefined;
      let legacyMarker: LegacyWorkspaceMarkerTransfer | undefined;
      let transferred = false;
      try {
        let checkpoint: WorkspaceRecoveryCheckpoint;
        let source: RecoveryTree;
        let target: RecoveryTree;
        let marker: WorkspaceMarkerV3;
        let counts: WorkspaceRecoveryPreview['counts'];
        let historicalWorkspaceIds: WorkspaceRecoveryPreview['identityEvidence']['historicalWorkspaceIds'];
        let blockers: WorkspaceIssue[];
        let observation: WorkspaceRecoveryPreview['observation'] = 'source-active';

        if (captured.mode === 'resume') {
          const validated = workspaceRecoveryCheckpoint(captured.checkpoint);
          if (!validated) return reject('invalid workspace recovery checkpoint');
          checkpoint = validated;
          if (checkpoint.version === 2) {
            const bound = WorkspaceBootstrapArtifacts.recoveryAt(this.vault, checkpoint);
            if ('code' in bound) return failure(ctx, bound);
            artifacts = bound;
            const capture = await artifacts.capture(ctx, checkpoint.intentSha256);
            if (!capture.ok) {
              return capture.error.code === 'conflict' ? conflictPreview(checkpoint) : failure(ctx, capture.error);
            }
          } else if (checkpoint.mode === 'original-marker') {
            const capture = await captureLegacyWorkspaceMarker(this.vault, checkpoint, ctx);
            if (!capture.ok) return capture;
            legacyMarker = capture.value;
          }

          const observed = await this.observeRecovery(checkpoint, ctx, artifacts);
          if (!observed.ok) return observed;
          const snapshot = observed.value;
          if (!snapshot.source || !snapshot.target || snapshot.observation === 'conflict') {
            return conflictPreview(checkpoint);
          }
          source = snapshot.source;
          target = snapshot.target;
          observation = snapshot.observation;

          const targetBytes = target.files.get(recoveryMarkerPath);
          const targetMarker = targetBytes && recoveryMarker(targetBytes);
          if (!targetBytes || !targetMarker || targetMarker.workspaceId !== checkpoint.targetWorkspaceId) {
            return reject('checkpoint target marker mismatch');
          }
          if (checkpoint.mode === 'original-marker' && !matchesPin(targetMarker.workspaceId)) {
            return reject('original marker does not match pinned identity');
          }
          marker = targetMarker;

          const candidate = await this.recoveryCandidate(source, targetBytes, checkpoint.mode, ctx);
          if (!candidate.ok) return candidate;
          counts = candidate.value.counts;
          historicalWorkspaceIds = candidate.value.historicalWorkspaceIds;
          blockers = candidate.value.tree.issues;
          if (candidate.value.tree.digest !== checkpoint.targetDigest) {
            blockers.push(snapshotChanged());
          }
          const sourceBytes = source.files.get(recoveryMarkerPath);
          if (checkpoint.mode === 'original-marker' ? source.files.has(recoveryMarkerPath)
            : !!recoveryMarker(sourceBytes) || unknownRecoverySchema(sourceBytes)) {
            blockers.push(markerPresent());
          }
        } else {
          const read = await this.recoveryTree(this.paths.V3_ROOT, ctx);
          if (!read.ok) return read;
          source = read.value;
          blockers = [];
          let markerBytes: Uint8Array;

          if (captured.mode === 'original-marker') {
            if (!ArrayBuffer.isView(captured.markerBytes) || Object.prototype.toString.call(captured.markerBytes) !== '[object Uint8Array]') {
              return reject('complete original marker bytes required');
            }
            markerBytes = Uint8Array.from(captured.markerBytes);
            const originalMarker = recoveryMarker(markerBytes);
            if (!originalMarker) return reject('invalid original marker');
            marker = originalMarker;
            // The pin may have been established while inventory was awaiting the Vault.
            if ((captured.expectedWorkspaceId !== undefined && !isStableId(captured.expectedWorkspaceId)) ||
              (captured.expectedWorkspaceId && marker.workspaceId !== captured.expectedWorkspaceId) || !matchesPin(marker.workspaceId)) {
              return reject('original marker does not match pinned identity');
            }
            if (source.files.has(recoveryMarkerPath)) blockers.push(markerPresent());
          } else {
            const supportsV3 = (): boolean => {
              const prefix = 'workspace/books/';
              for (const [path, bytes] of source.files) {
                if (!path.startsWith(prefix)) continue;
                const leaf = path.slice(path.lastIndexOf('/') + 1);
                if (isBookNoteOwnershipLeaf(leaf)) return false;
                try {
                  const book = validateBookDocumentV3(JSON.parse(decoder.decode(bytes)));
                  if (!book.ok || !source.files.has(book.value.note.path)) return false;
                } catch {
                  return false;
                }
              }
              return true;
            };
            const version = this.ownershipVersion;
            const useV3 = version === 3 || (version !== 2 && supportsV3());
            const wireMarker: WorkspaceMarkerV3 = {
              kind: 'ob-ebook-workspace',
              dataModel: 'ob-ebook-v3',
              workspaceId: crypto.randomUUID(),
              createdAt: new Date().toISOString(),
              ...(useV3
                ? { schemaVersion: 3, bookNoteOwnership: 'markdown-id-v1' }
                : { schemaVersion: 2, bookNoteOwnership: 'paired-v1' }),
            };
            marker = wireMarker;
            markerBytes = encoder.encode(JSON.stringify(wireMarker));
            const sourceBytes = source.files.get(recoveryMarkerPath);
            if (sourceBytes && recoveryMarker(sourceBytes)) {
              blockers.push(markerPresent());
            } else if (sourceBytes && unknownRecoverySchema(sourceBytes)) {
              blockers.push(workspaceIssue(recoveryMarkerPath, 'file', 'unknown-schema', 'recovery'));
            }
          }

          const candidate = await this.recoveryCandidate(source, markerBytes, captured.mode, ctx);
          if (!candidate.ok) return candidate;
          target = candidate.value.tree;
          counts = candidate.value.counts;
          historicalWorkspaceIds = candidate.value.historicalWorkspaceIds;
          blockers.push(...target.issues);

          if (blockers.length === 0) {
            const pending = await this.pendingBootstrap(ctx);
            if (!pending.ok) return failure(ctx, pending.error);
            if (captured.mode === 'new-identity') {
              const admission = await this.bootstrapAdmission(ctx);
              if (!admission.ok) return failure(ctx, admission.error);
            }
          }

          const binding = {
            operationId: crypto.randomUUID(),
            mode: captured.mode,
            targetWorkspaceId: marker.workspaceId,
          };
          const bound = WorkspaceBootstrapArtifacts.recovery(this.vault, binding);
          if ('code' in bound) return failure(ctx, bound);
          artifacts = bound;
          checkpoint = {
            ...binding,
            stageRoot: artifacts.root,
            retainedRoot: artifacts.retainedRoot,
            sourceDigest: source.digest,
            targetDigest: target.digest,
            phase: 'staged',
          };
          if (blockers.length === 0) {
            const pinned = await artifacts.pinNew(ctx);
            if (!pinned.ok) return failure(ctx, pinned.error);
          }
        }

        if (signal.aborted) return failure(ctx, createDomainError('cancelled'));
        if (legacyMarker) {
          const verified = await legacyMarker.verify(ctx);
          if (!verified.ok) return verified;
        }

        const previewId = crypto.randomUUID();
        const preview: WorkspaceRecoveryPreview = {
          previewId,
          mode: captured.mode,
          workspaceId: marker.workspaceId,
          createdAt: marker.createdAt,
          counts,
          blockers: blockers.slice(0, 100),
          canCommit: blockers.length === 0,
          identityEvidence: {
            kind: captured.mode === 'resume' ? 'checkpoint'
              : captured.mode === 'original-marker' ? 'user-original' : 'new-identity',
            historicalWorkspaceIds,
            pinned: !!this.workspaceId,
          },
          observation,
          retainedRoot: checkpoint.retainedRoot,
        };
        this.recoveryPreviews.set(previewId, {
          preview: structuredClone(preview), checkpoint, source, target, artifacts, legacyMarker,
        });
        transferred = true;
        return okResult(ctx.operationId, structuredClone(preview));
      } finally {
        if (!transferred) {
          artifacts?.release();
          legacyMarker?.release();
        }
      }
    });
  }

  stageWorkspaceRecovery(
    previewId: string,
    context: OperationContext,
  ): Promise<Result<WorkspaceRecoveryCheckpoint>> {
    const ctx = { ...context };

    return this.recoveryOperation(ctx, async () => {
      const preparation = this.recoveryPreviews.get(previewId);
      const source = preparation?.source;
      const target = preparation?.target;
      if (!preparation || !preparation.preview.canCommit || !source || !target) {
        return failure(ctx, conflict(
          "workspace recovery requires an unchanged, committable preview",
        ));
      }

      this.recoveryPreviews.delete(previewId);
      const { preview, artifacts, legacyMarker } = preparation;
      let checkpoint = preparation.checkpoint;
      let transferred = false;

      try {
        if (preview.mode !== "resume") {
          if (!artifacts) {
            return failure(ctx, conflict("recovery preparation was not pinned"));
          }

          const liveSource = await this.recoveryTree(this.paths.V3_ROOT, ctx);
          if (!liveSource.ok) return liveSource;
          if (liveSource.value.issues.length !== 0 || liveSource.value.digest !== checkpoint.sourceDigest) {
            return failure(ctx, issueError("workspace changed after preview", [
              workspaceIssue(".", "unknown", "snapshot-changed", "recovery"),
            ]));
          }

          const staged = await artifacts.stage(target.files, ctx, source.files);
          if (!staged.ok) return failure(ctx, staged.error);
          checkpoint = { ...checkpoint, version: 2, intentSha256: staged.value };
        }

        if (artifacts) {
          const verified = await artifacts.verify(ctx);
          if (!verified.ok) return verified;
        } else {
          const observed = await this.observeRecovery(checkpoint, ctx);
          if (!observed.ok) return observed;
          if (observed.value.observation !== preview.observation) {
            return failure(ctx, conflict(
              "workspace recovery observation changed after confirmation",
            ));
          }
          if (legacyMarker) {
            const verified = await legacyMarker.verify(ctx);
            if (!verified.ok) return verified;
          }
        }
        this.recoveryStaged.set(checkpoint.operationId, {
          checkpoint: structuredClone(checkpoint),
          artifacts,
          legacyMarker,
        });
        transferred = true;
        return okResult(ctx.operationId, structuredClone(checkpoint));
      } finally {
        if (!transferred) {
          try {
            artifacts?.release();
          } finally {
            legacyMarker?.release();
          }
        }
      }
    });
  }

  activateWorkspaceRecovery(
    input: WorkspaceRecoveryCheckpoint,
    context: OperationContext,
  ): Promise<Result<WorkspaceRecoveryOutcome>> {
    const ctx = { ...context };
    const checkpoint = workspaceRecoveryCheckpoint(input);

    return this.recoveryOperation(ctx, async () => {
      if (checkpoint === undefined) {
        return failure(ctx, conflict(
          "checkpoint has no frozen, freshly confirmed recovery intent",
        ));
      }
      const frozen = this.recoveryStaged.get(checkpoint.operationId);
      if (!frozen || !sameJsonSnapshot(
        frozen.checkpoint as unknown as JsonValue,
        checkpoint as unknown as JsonValue,
      )) {
        return failure(ctx, conflict(
          "checkpoint has no frozen, freshly confirmed recovery intent",
        ));
      }

      if (checkpoint.version !== 2 && checkpoint.mode === "new-identity") {
        return failure(ctx, createDomainError("unsupported", {
          message: "legacy new-identity recovery uses a whole-root protocol and cannot continue on stable R/W/A; retain all roots and request a new explicit preview",
          cause: { kind: "legacy-workspace-recovery-readonly", checkpoint },
        }));
      }

      this.recoveryStaged.delete(checkpoint.operationId);
      if (checkpoint.version === 2) {
        const { artifacts } = frozen;
        if (!artifacts) return failure(ctx, conflict("fresh recovery slot/object observation required"));
        try {
          if (checkpoint.mode === "new-identity") {
            const admitted = await this.bootstrapAdmission(ctx, artifacts.root);
            if (!admitted.ok) return failure(ctx, admitted.error);
          }

          const published = await artifacts.publish(ctx);
          if (!published.ok) return failure(ctx, published.error);

          // Verify a possibly committed publication even if its dispatch signal is now cancelled.
          const verification = { ...ctx, signal: new AbortController().signal };
          const observed = await this.observeRecovery(checkpoint, verification, artifacts);
          if (!observed.ok || observed.value.observation !== "target-active") {
            return failure(ctx, createDomainError("partial", {
              message: "recovery target not completely verified",
              cause: { checkpoint },
            }));
          }

          const settled = await artifacts.settle(verification);
          if (!settled.ok) return settled;

          const cleanup = {
            status: "retained" as const,
            path: checkpoint.stageRoot,
            reason: "host-checkpoint-not-cleared",
          };
          const outcome: WorkspaceRecoveryOutcome = {
            kind: "workspace-recovered",
            mode: checkpoint.mode,
            workspaceId: checkpoint.targetWorkspaceId,
            retainedRoot: checkpoint.retainedRoot,
            checkpoint: { ...checkpoint, phase: "activated" },
            cleanup,
          };
          const selected = await artifacts.recoveryRetirement(verification);
          if (!selected.ok) cleanup.reason = selected.error.code;

          this.completedRecoveries.get(checkpoint.operationId)?.retirement?.release();
          this.completedRecoveries.set(checkpoint.operationId, {
            outcome,
            retirement: selected.ok ? selected.value : undefined,
            finished: false,
          });
          return okResult(ctx.operationId, structuredClone(outcome));
        } finally {
          artifacts.release();
        }
      }

      const { legacyMarker } = frozen;
      if (!legacyMarker) return failure(ctx, conflict("fresh legacy marker object observation required"));
      try {
        const pinned = await legacyMarker.verify(ctx);
        if (!pinned.ok) return pinned;

        const before = await this.observeRecovery(checkpoint, ctx);
        if (!before.ok) return before;
        const markerBytes = before.value.target?.files.get(recoveryMarkerPath);
        if (markerBytes === undefined || before.value.observation === "conflict") {
          return failure(ctx, conflict("workspace recovery roots changed before activation"));
        }

        if (before.value.observation !== "target-active") {
          const published = await legacyMarker.publish(markerBytes, ctx);
          if (!published.ok) {
            return failure(ctx, createDomainError("partial", {
              message: "target activation outcome requires inspection",
              cause: { checkpoint, error: published.error },
            }));
          }
        }

        const verification = { ...ctx, signal: new AbortController().signal };
        const after = await this.observeRecovery(checkpoint, verification);
        // Check the selected object even if the independent inventory returns an error.
        const verifiedMarker = await legacyMarker.verify(verification);
        if (!after.ok || !verifiedMarker.ok || after.value.observation !== "target-active") {
          return failure(ctx, createDomainError("partial", {
            message: "target activation verification failed; all roots retained",
            cause: { checkpoint },
          }));
        }

        const outcome: WorkspaceRecoveryOutcome = {
          kind: "workspace-recovered",
          mode: checkpoint.mode,
          workspaceId: checkpoint.targetWorkspaceId,
          retainedRoot: checkpoint.retainedRoot,
          checkpoint: { ...checkpoint, phase: "activated" },
        };
        return okResult(ctx.operationId, outcome);
      } finally {
        legacyMarker.release();
      }
    });
  }

  /** Host-only: the original checkpoint must be independently confirmed absent first. */
  finishWorkspaceRecovery(
    input: WorkspaceRecoveryCheckpoint,
    context: OperationContext,
  ): Promise<Result<WorkspaceRecoveryOutcome>> {
    const ctx = { ...context };
    const checkpoint = workspaceRecoveryCheckpoint(input);
    return this.recoveryOperation(ctx, async () => {
      if (checkpoint?.version !== 2 || ctx.bookId !== undefined) {
        return failure(ctx, securityRejected("invalid recovery finish scope"));
      }
      const completed = this.completedRecoveries.get(checkpoint.operationId);
      if (!completed || !sameJsonSnapshot(
        completed.outcome.checkpoint as unknown as JsonValue,
        { ...checkpoint, phase: "activated" },
      )) {
        return failure(ctx, conflict(
          "recovery finish requires this instance's independently settled original operation",
        ));
      }
      if (completed.finished) {
        return okResult(ctx.operationId, structuredClone(completed.outcome));
      }

      completed.finished = true;
      const path = checkpoint.stageRoot;
      try {
        if (completed.retirement) {
          const retired = await completed.retirement.retire(ctx);
          completed.outcome.cleanup = retired.ok && retired.operationId === ctx.operationId
            ? { status: "retired", path }
            : {
              status: "retained",
              path,
              reason: retired.ok ? "invalid-retirement-operation" : retired.error.code,
            };
        }
      } catch {
        completed.outcome.cleanup = { status: "retained", path, reason: "recovery-retirement-failed" };
      } finally {
        completed.retirement?.release();
        completed.retirement = undefined;
      }

      return okResult(ctx.operationId, structuredClone(completed.outcome));
    });
  }

  // One bounded validation result per store. Always read and parse the active
  // document anew: a revision, file object or mtime cannot prove its contents.
  // No mutable objects, path checks or write approvals are reused.
  #validatedBookText?: string;

  private decodeBook(bytes: Uint8Array): ReturnType<typeof validateBookDocumentV3> {
    const text = decoder.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (text === this.#validatedBookText) {
      return { ok: true, value: parsed as BookDocumentV3, issues: [] };
    }
    const checked = validateBookDocumentV3(parsed);
    if (checked.ok) this.#validatedBookText = text.length >= 4096 && text.length <= 256 * 1024 ? text : undefined;
    return checked;
  }

  private async readBookJson(
    context: OperationContext,
    path: string,
  ): Promise<Result<ReturnType<typeof validateBookDocumentV3>>> {
    const exists = await this.vault.exists(path, context);
    if (!exists.ok) return failure(context, exists.error);
    if (!exists.value) {
      return failure(context, createDomainError("missing", {
        message: `V3 file missing: ${path}`,
      }));
    }

    const read = await this.vault.read(path, context);
    if (!read.ok) return failure(context, read.error);

    try {
      return okResult(context.operationId, this.decodeBook(read.value));
    } catch (cause) {
      return failure(context, securityRejected("invalid V3 JSON", cause));
    }
  }

  async scanBookDocuments(context: OperationContext): Promise<Result<BookIndex>> {
    const ready = await this.ready(context);
    if (!ready.ok) return failure(context, ready.error);

    const listing = await this.vault.list(
      `${this.paths.V3_ROOT}/workspace/books`,
      context,
    );
    if (!listing.ok) return failure(context, listing.error);

    const bookPattern = this.paths.pattern(/^workspace\/books\/([A-Za-z0-9_-]{1,128})\.json$/);
    const entries = [...listing.value].sort((left, right) => left.path.localeCompare(right.path));
    const seen = new Set<string>();
    const books: JsonObject[] = [];

    for (const entry of entries) {
      if (entry.kind === "file" && this.isOwnershipPath(entry.path)) continue;

      const match = bookPattern.exec(entry.path);
      if (entry.kind !== "file" || match === null) {
        const error = this.reportInvalidBook({ path: entry.path, reason: "invalid-path" });
        if (error !== null) return failure(context, error);
        continue;
      }
      const id = match[1];

      if (seen.has(entry.path)) {
        const index = books.findIndex((book) => book.bookId === id);
        if (index !== -1) books.splice(index, 1);
        const error = this.reportInvalidBook({ path: entry.path, reason: "duplicate-entry" });
        if (error !== null) return failure(context, error);
        continue;
      }
      seen.add(entry.path);

      const read = await this.vault.read(entry.path, context);
      if (!read.ok) return failure(context, read.error);

      let json: unknown;
      try {
        json = JSON.parse(decoder.decode(read.value));
      } catch {
        const error = this.reportInvalidBook({ path: entry.path, reason: "invalid-json" });
        if (error !== null) return failure(context, error);
        continue;
      }

      const valid = validateBookDocumentV3(json);
      if (
        !valid.ok ||
        typeof this.paths.v3VaultPath(valid.value.source.path) !== "string" ||
        typeof this.paths.v3VaultPath(valid.value.note.path) !== "string"
      ) {
        const error = this.reportInvalidBook({ path: entry.path, reason: "invalid-document" });
        if (error !== null) return failure(context, error);
        continue;
      }

      if (valid.value.bookId !== id) {
        const error = this.reportInvalidBook({ path: entry.path, reason: "identity-mismatch" });
        if (error !== null) return failure(context, error);
        continue;
      }

      const removedFromLibraryAt = valid.value.libraryMetadata?.removedFromLibraryAt;
      books.push({
        bookId: id,
        metadata: valid.value.metadata,
        ...(removedFromLibraryAt === undefined ? {} : { removedFromLibraryAt }),
      });
    }

    return okResult(context.operationId, books);
  }

  async resolveBookIdBySourcePath(
    sourcePath: string,
    context: OperationContext,
    comparison?: "portable",
    exclusiveNote?: { bookId: BookId; notePath: string },
  ): Promise<Result<BookId | null>> {
    const contextError = operationContextError(context);
    if (contextError !== null) return failure(context, contextError);
    const ctx = { ...context };

    if (
      ctx.bookId !== undefined ||
      !isSafeRelativePath(sourcePath) ||
      !this.paths.pattern(/^library\/[^/]+\.epub$/).test(sourcePath) ||
      this.paths.v3VaultPath(sourcePath.slice(this.paths.V3_ROOT.length + 1)) !== sourcePath ||
      (exclusiveNote !== undefined && (
        !isStableId(exclusiveNote.bookId) ||
        !/^notes\/[^/]+\.md$/.test(exclusiveNote.notePath) ||
        typeof this.paths.v3VaultPath(exclusiveNote.notePath) !== "string"
      ))
    ) {
      return failure(ctx, securityRejected("invalid formal source lookup scope"));
    }

    const selectedNote = exclusiveNote === undefined ? undefined : { ...exclusiveNote };
    const selectedNoteKey = selectedNote === undefined
      ? undefined
      : portableSourcePathKey(selectedNote.notePath);

    try {
      const ready = await this.ready(ctx);
      if (!ready.ok) return failure(ctx, ready.error);

      const layout = await this.checkedLayout(ctx, true);
      if (!layout.ok) return failure(ctx, layout.error);

      const booksPath = `${this.paths.V3_ROOT}/workspace/books`;
      const listing = await this.vault.list(booksPath, ctx);
      if (!listing.ok) return failure(ctx, listing.error);

      const bookPattern = this.paths.pattern(/^workspace\/books\/([A-Za-z0-9_-]{1,128})\.json$/);
      const sourceKey = comparison === "portable" ? portableSourcePathKey(sourcePath) : undefined;
      const snapshots = new Map<string, Uint8Array>();
      const owners: BookId[] = [];

      // Tolerant Book scanning cannot prove uniqueness: any unvalidated Book may be another owner.
      for (const entry of listing.value) {
        if (entry.kind === "file" && this.isOwnershipPath(entry.path)) continue;

        const match = bookPattern.exec(entry.path);
        if (entry.kind !== "file" || match === null || snapshots.has(entry.path)) {
          return failure(ctx, securityRejected("incomplete or ambiguous source ownership listing"));
        }
        const id = match[1];

        const read = await this.vault.read(entry.path, ctx);
        if (!read.ok) return failure(ctx, read.error);
        const snapshot = read.value.slice();
        const json: unknown = JSON.parse(decoder.decode(snapshot));
        const valid = validateBookDocumentV3(json);
        const physicalSource = valid.ok ? this.paths.v3VaultPath(valid.value.source.path) : undefined;
        if (!valid.ok || valid.value.bookId !== id || typeof physicalSource !== "string" ||
            typeof this.paths.v3VaultPath(valid.value.note.path) !== "string") {
          return failure(ctx, securityRejected("cannot prove formal source ownership", valid.issues));
        }
        const document = valid.value;

        if (selectedNote !== undefined && (
          document.bookId === selectedNote.bookId
            ? document.note.path !== selectedNote.notePath
            : portableSourcePathKey(document.note.path) === selectedNoteKey
        )) {
          return failure(ctx, conflict("The selected Note path is changed or claimed by another Book"));
        }

        snapshots.set(entry.path, snapshot);
        if (
          physicalSource === sourcePath ||
          (sourceKey !== undefined && portableSourcePathKey(physicalSource) === sourceKey)
        ) {
          owners.push(document.bookId);
        }
      }

      if (owners.length > 1) {
        return failure(ctx, conflict("formal source has multiple Book owners"));
      }

      // Re-read every captured authority before rechecking the listing, including non-matches.
      for (const [path, snapshot] of snapshots) {
        const read = await this.vault.read(path, ctx);
        if (!read.ok) return failure(ctx, read.error);
        if (!sameBytes(snapshot, read.value)) {
          return failure(ctx, conflict("source ownership changed during lookup"));
        }
      }

      const finalListing = await this.vault.list(booksPath, ctx);
      if (!finalListing.ok) return failure(ctx, finalListing.error);
      const finalEntries = finalListing.value.filter(
        ({ path, kind }) => !(kind === "file" && this.isOwnershipPath(path)),
      );
      if (
        finalEntries.length !== snapshots.size ||
        new Set(finalEntries.map(({ path }) => path)).size !== snapshots.size ||
        finalEntries.some(({ path, kind }) => kind !== "file" || !snapshots.has(path))
      ) {
        return failure(ctx, conflict("source ownership listing changed during lookup"));
      }

      const finalLayout = await this.checkedLayout(ctx, true);
      if (!finalLayout.ok) return failure(ctx, finalLayout.error);
      const final = await this.ready(ctx);
      if (!final.ok) return failure(ctx, final.error);
      if (final.value.workspaceId !== ready.value.workspaceId) {
        return failure(ctx, conflict("source lookup workspace changed"));
      }
      if (ctx.signal.aborted) {
        return failure(ctx, createDomainError("cancelled"));
      }

      return okResult(ctx.operationId, owners[0] ?? null);
    } catch (cause) {
      return failure(ctx, invalid("formal source ownership lookup failed", cause));
    }
  }

  async readBook(bookId: BookId, context: OperationContext): Promise<Result<JsonObject>> {
    const path = this.paths.v3BookPath(bookId, "books");
    if (typeof path !== "string") return failure(context, path);

    const ready = await this.readyForRead(context);
    if (!ready.ok) return failure(context, ready.error);

    const read = await this.readBookJson(context, path);
    if (!read.ok) {
      if (read.error.code !== "missing") return failure(context, read.error);
      return failure(context, await this.missingJsonError(bookId, "books", context, read.error));
    }

    const valid = read.value;
    if (!valid.ok || valid.value.bookId !== bookId) {
      return failure(context, securityRejected("invalid V3 BookDocument identity or schema", valid.issues));
    }
    if (
      typeof this.paths.v3VaultPath(valid.value.source.path) !== "string" ||
      typeof this.paths.v3VaultPath(valid.value.note.path) !== "string"
    ) {
      return failure(context, securityRejected("invalid V3 book reference path"));
    }

    return okResult(context.operationId, valid.value);
  }

  async readBookNoteBinding(bookId: BookId, ctx: OperationContext,
    sample?: (book: BookDocumentV3, markdown?: Uint8Array) => void): Promise<Result<BookNoteBinding>> {
    const checked = await this.readBookNoteBindingEvidence(bookId, ctx);
    if (!checked.ok) return checked;
    // The notification can consume this first sample in the same refresh.
    // Do not expose incomplete legacy evidence or keep it for a later event.
    if (this.ownershipVersion === 2 || this.ownershipVersion === 3) {
      sample?.(checked.value.book, checked.value.markdown);
    }
    return okResult(checked.operationId, checked.value.binding);
  }

  async readEmbeddedNoteSnapshot(
    bookId: BookId,
    ctx: OperationContext,
    phase: 'sample' | 'verify',
  ): Promise<Result<{ binding: BookNoteBinding; book: BookDocumentV3; markdown: Uint8Array } | null>> {
    if (this.ownershipVersion !== 3) return okResult(ctx.operationId, null);

    const checked = await this.readBookNoteBindingEvidence(bookId, ctx, phase === 'sample');
    if (!checked.ok) return checked;
    const { binding, book, markdown } = checked.value;
    if (markdown === undefined) {
      return failure(ctx, conflict('Embedded note ownership format changed during read'));
    }
    return okResult(ctx.operationId, { binding, book, markdown });
  }

  async readPairedNoteOwner(
    bookId: BookId,
    ctx: OperationContext,
  ): Promise<Result<{ binding: BookNoteBinding; book: BookDocumentV3 } | null>> {
    if (this.ownershipVersion !== 2) return okResult(ctx.operationId, null);
    return this.readBookNoteBindingEvidence(bookId, ctx);
  }

  private async readBookNoteBindingEvidence(
    bookId: BookId,
    context: OperationContext,
    sampleOnly = false,
  ): Promise<Result<{ binding: BookNoteBinding; book: BookDocumentV3; markdown?: Uint8Array | undefined }>> {
    const contextError = operationContextError(context);
    if (contextError) {
      return {
        ok: false,
        error: contextError,
        operationId: context?.operationId ?? 'v3-notes-binding-invalid-context',
      };
    }
    const ctx = { ...context };
    if (!isStableId(bookId)) {
      return failure(ctx, securityRejected('invalid BookNotes book identity'));
    }
    if (ctx.bookId !== undefined && ctx.bookId !== bookId) {
      return failure(ctx, conflict('BookNotes context scope mismatch'));
    }
    if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

    try {
      const ready = await this.ready(ctx);
      if (!ready.ok) return failure(ctx, ready.error);
      const bookPath = this.paths.v3BookPath(bookId, 'books');
      if (typeof bookPath !== 'string') return failure(ctx, bookPath);

      const first = await this.vault.read(bookPath, ctx);
      if (!first.ok) {
        const error = first.error.code === 'missing'
          ? await this.missingJsonError(bookId, 'books', ctx, first.error)
          : first.error;
        return failure(ctx, error);
      }
      const bookBytes = Uint8Array.from(first.value);
      let valid: ReturnType<typeof validateBookDocumentV3>;
      try {
        valid = this.decodeBook(bookBytes);
      } catch {
        return failure(ctx, securityRejected('Malformed canonical BookNotes owner'));
      }
      if (
        !valid.ok ||
        valid.value.bookId !== bookId ||
        typeof this.paths.v3VaultPath(valid.value.source.path) !== 'string'
      ) {
        return failure(ctx, securityRejected('Invalid canonical BookNotes owner', valid.issues));
      }

      const book = valid.value;
      const notePath = this.paths.v3VaultPath(book.note.path);
      if (typeof notePath !== 'string') return failure(ctx, notePath);
      const { workspaceId, schemaVersion } = ready.value;
      const binding: BookNoteBinding = { bookId, workspaceId, notePath };
      let claims: readonly BookNoteOwnershipFile[] | undefined;

      if (schemaVersion === 3) {
        const identity = await this.readMarkdownNoteIdentity(notePath, ctx, bookId);
        if (!identity.ok) {
          if (identity.error.code !== 'missing') return identity;
        } else if (sampleOnly) {
          // A sample is evidence for later verification, not authorization to modify the note.
          return okResult(ctx.operationId, { binding, book, markdown: identity.value.bytes });
        }
      } else if (schemaVersion === 2) {
        claims = await bookNoteOwnershipFiles(workspaceId, bookId, book.note.path);
        const owned = await this.readOwnershipFiles(claims, ctx);
        if (!owned.ok) return owned;
      } else {
        const plan = await this.planLegacyNoteOwnership(ready.value, ctx);
        if (!plan.ok) return plan;
        const plannedBytes = plan.value.books.get(bookPath)?.bytes;
        if (plannedBytes === undefined || !sameBytes(bookBytes, plannedBytes)) {
          return failure(ctx, conflict('Legacy BookNotes binding changed during lookup'));
        }
      }

      const second = await this.vault.read(bookPath, ctx);
      if (!second.ok) return failure(ctx, second.error);
      if (!sameBytes(bookBytes, second.value)) {
        return failure(ctx, conflict('BookNotes binding changed during lookup'));
      }

      let markdown: Uint8Array | undefined;
      let missingMarkdown: DomainError | undefined;
      if (claims !== undefined) {
        const owned = await this.readOwnershipFiles(claims, ctx);
        if (!owned.ok) return owned;
      } else if (schemaVersion === 3) {
        const identity = await this.readMarkdownNoteIdentity(notePath, ctx, bookId);
        if (identity.ok) {
          markdown = identity.value.bytes;
        } else if (identity.error.code === 'missing') {
          missingMarkdown = identity.error;
        } else {
          return identity;
        }
      }

      const after = await this.ready(ctx);
      if (!after.ok) return failure(ctx, after.error);
      if (!sameJsonSnapshot(ready.value, after.value)) {
        return failure(ctx, conflict('BookNotes workspace marker changed during lookup'));
      }
      if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));
      if (missingMarkdown !== undefined) {
        return failure(ctx, { ...missingMarkdown, cause: { kind: 'missing-owned-markdown', notePath } });
      }
      return okResult(ctx.operationId, { binding, book, markdown });
    } catch (cause) {
      return failure(ctx, invalid('BookNotes binding lookup threw', cause));
    }
  }

  async readBookNoteRenameOwner(
    path: string,
    context: OperationContext,
    destinationPath = path,
  ): Promise<Result<BookId | null>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const validNotePath = (physical: string): boolean =>
      this.paths.pattern(/^notes\/[^/:]+\.md$/).test(physical) &&
      !this.paths.validateV3PhysicalPath(physical);
    if (!validNotePath(path)) {
      return failure(context, securityRejected('Invalid G4 BookNotes owner lookup path'));
    }

    try {
      const ready = await this.ready(context);
      if (!ready.ok) return ready;
      const { workspaceId, schemaVersion } = ready.value;
      if (schemaVersion === 3) {
        if (!validNotePath(destinationPath)) {
          return failure(context, securityRejected('Invalid G4 BookNotes owner lookup destination'));
        }
        const identity = await this.readMarkdownNoteIdentity(destinationPath, context, context.bookId);
        if (identity.ok) return okResult(context.operationId, identity.value.bookId);
        return identity.error.code === 'missing' ? okResult(context.operationId, null) : identity;
      }
      if (schemaVersion === 1) return okResult(context.operationId, null);

      const relative = path.slice(this.paths.V3_ROOT.length + 1);
      const [slot] = await bookNoteOwnershipFiles(workspaceId, 'lookup', relative);
      const read = await this.vault.read(`${this.paths.V3_ROOT}/${slot.path}`, context);
      if (!read.ok) {
        return read.error.code === 'missing' ? okResult(context.operationId, null) : read;
      }
      const claim = await decodeBookNoteOwnershipClaim(slot.path, read.value);
      if (!claim || claim.workspaceId !== workspaceId) {
        return failure(context, securityRejected('Invalid BookNotes path claim'));
      }
      return okResult(context.operationId, claim.notePath === relative ? claim.bookId : null);
    } catch (cause) {
      return failure(context, invalid('BookNotes rename owner lookup threw', cause));
    }
  }

  /** Enumerate every entry for protection; only the returned presentation is bounded. */
  private async stateCopyGroups(
    ctx: OperationContext,
  ): Promise<Result<ReadingStateCopyGroup[]>> {
    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }

    const listed = await this.vault.list(`${this.paths.V3_ROOT}/workspace/states`, ctx);
    if (!listed.ok) return failure(ctx, listed.error);

    const canonicalPattern = this.paths.pattern(/^workspace\/states\/[A-Za-z0-9_-]{1,128}\.json$/);
    const seen = new Set<string>();
    const byBook = new Map<BookId, string[]>();

    for (const entry of listed.value) {
      if (seen.has(entry.path)) {
        return failure(ctx, issueError('ambiguous state listing', [
          workspaceIssue('workspace/states', 'folder', 'duplicate-entry', 'layout'),
        ]));
      }
      seen.add(entry.path);

      const copy = this.paths.classifyReadingStateCopy(entry.path, entry.kind);
      if (!copy) {
        if (entry.kind !== 'file' || !canonicalPattern.test(entry.path)) {
          return failure(ctx, issueError('unknown state member', [
            workspaceIssue('workspace/states', 'folder', 'unknown-member', 'layout'),
          ]));
        }
        continue;
      }

      if (ctx.bookId !== undefined && copy.bookId !== ctx.bookId) continue;
      const copyPaths = byBook.get(copy.bookId);
      if (copyPaths === undefined) {
        byBook.set(copy.bookId, [copy.copyPath]);
      } else {
        copyPaths.push(copy.copyPath);
      }
    }

    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }

    const groups: ReadingStateCopyGroup[] = Array.from(byBook.keys()).sort().map((bookId) => {
      const copyPaths = byBook.get(bookId)!.sort();
      return {
        bookId,
        canonicalPath: `workspace/states/${bookId}.json`,
        copyPaths: copyPaths.slice(0, READING_STATE_COPY_PATH_LIMIT),
        total: copyPaths.length,
        truncated: copyPaths.length > READING_STATE_COPY_PATH_LIMIT,
      };
    });
    return okResult(ctx.operationId, groups);
  }

  async queryReadingStateCopies(
    context: OperationContext,
  ): Promise<Result<ReadingStateCopiesSnapshot>> {
    const contextError = operationContextError(context);
    if (contextError !== null) return failure(context, contextError);
    const ctx = { ...context };

    try {
      if (ctx.signal.aborted) {
        return failure(ctx, createDomainError('cancelled'));
      }

      const initial = await this.ready(ctx);
      if (!initial.ok) return failure(ctx, initial.error);

      // A scoped query checks the containers plus every state entry, not unrelated Book/Note/EPUB contents.
      const layout = await this.checkedLayout(
        ctx,
        true,
        ctx.bookId === undefined ? 'full' : 'containers',
      );
      if (!layout.ok) return failure(ctx, layout.error);

      const groups = await this.stateCopyGroups(ctx);
      if (!groups.ok) return groups;

      const final = await this.ready(ctx);
      if (!final.ok) return failure(ctx, final.error);
      if (ctx.signal.aborted) {
        return failure(ctx, createDomainError('cancelled'));
      }

      const copies = groups.value.slice(0, READING_STATE_COPY_GROUP_LIMIT);
      return okResult(ctx.operationId, {
        workspaceId: initial.value.workspaceId,
        copies,
        total: groups.value.reduce((sum, group) => sum + group.total, 0),
        truncated: copies.length < groups.value.length || copies.some((group) => group.truncated),
      });
    } catch (cause) {
      return failure(ctx, invalid('state copy query threw', cause));
    }
  }

  private async stateAuthorityResult(
    bookId: BookId,
    ctx: OperationContext,
    originalError: DomainError,
    reason: 'canonical-missing' | 'canonical-invalid',
    forWrite: boolean,
  ): Promise<Result<ReadingStateSnapshot>> {
    const copies = await this.queryReadingStateCopies({ ...ctx, bookId });
    if (!copies.ok) {
      return failure(ctx, copies.error.code === 'missing'
        ? createDomainError('failed', {
          message: 'state copy inventory unavailable',
          cause: copies.error,
        })
        : copies.error);
    }

    if (reason === 'canonical-missing') {
      const path = this.paths.v3BookPath(bookId, 'states');
      if (typeof path !== 'string') return failure(ctx, path);

      const exists = await this.vault.exists(path, ctx);
      if (!exists.ok) {
        return failure(ctx, exists.error.code === 'missing'
          ? createDomainError('failed', {
            message: 'state vacancy recheck unavailable',
            cause: exists.error,
          })
          : exists.error);
      }

      if (exists.value) {
        if (forWrite) {
          return failure(ctx, conflict('state revision precondition changed during copy inventory'));
        }

        const read = await this.vault.read(path, ctx);
        if (!read.ok) {
          return failure(ctx, read.error.code === 'missing'
            ? conflict('state changed during copy inventory recheck')
            : read.error);
        }

        const ready = await this.ready(ctx);
        if (!ready.ok) return failure(ctx, ready.error);

        let raw: unknown = undefined;
        try {
          raw = JSON.parse(decoder.decode(read.value));
        } catch (cause) {
          originalError = securityRejected('invalid V3 JSON', cause);
          reason = 'canonical-invalid';
        }

        // A newly present canonical file, never a copy, may satisfy a read after one bounded recheck.
        if (reason === 'canonical-missing') {
          const valid = validateReadingStateV3(raw);
          if (valid.ok && valid.value.bookId === bookId) {
            if (ctx.signal.aborted) {
              return failure(ctx, createDomainError('cancelled'));
            }
            return okResult(ctx.operationId, valid.value);
          }
          originalError = securityRejected(
            'invalid V3 ReadingState identity or schema',
            valid.issues,
          );
          reason = 'canonical-invalid';
        }
      }
    }

    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }

    const group = copies.value.copies[0];
    if (group === undefined) {
      return failure(ctx, reason === 'canonical-missing'
        ? await this.missingJsonError(bookId, 'states', ctx, originalError)
        : originalError);
    }

    return failure(ctx, {
      ...originalError,
      ...(reason === 'canonical-missing'
        ? { code: 'conflict' as const, userAction: 'repair' as const }
        : {}),
      cause: {
        kind: 'reading-state-copy-protection',
        workspaceId: copies.value.workspaceId,
        ...group,
        reason,
        originalError,
      },
    });
  }

  private async stateAuthorityError(
    bookId: BookId,
    ctx: OperationContext,
    originalError: DomainError,
    reason: 'canonical-missing' | 'canonical-invalid',
  ): Promise<DomainError> {
    const result = await this.stateAuthorityResult(bookId, ctx, originalError, reason, true);
    return result.ok
      ? conflict('state revision precondition changed during copy inventory')
      : result.error;
  }

  async readState(
    bookId: BookId,
    context: OperationContext,
  ): Promise<Result<ReadingStateSnapshot>> {
    const contextError = operationContextError(context);
    if (contextError !== null) return failure(context, contextError);
    const ctx = { ...context };

    const path = this.paths.v3BookPath(bookId, 'states');
    if (typeof path !== 'string') return failure(ctx, path);
    if (ctx.bookId !== undefined && ctx.bookId !== bookId) {
      return failure(ctx, conflict('state context scope mismatch'));
    }
    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }

    const ready = await this.readyForRead(ctx);
    if (!ready.ok) return failure(ctx, ready.error);

    // Tag failures of the canonical State port only; marker/admission errors still block the workspace.
    const canonicalReadFailure = (originalError: DomainError): Result<ReadingStateSnapshot> =>
      failure(ctx, createDomainError(originalError.code, {
        retryable: originalError.retryable,
        ...(originalError.userAction !== undefined ? { userAction: originalError.userAction } : {}),
        ...(originalError.message !== undefined ? { message: originalError.message } : {}),
        cause: {
          kind: 'reading-state-read-unavailable',
          workspaceId: ready.value.workspaceId,
          bookId,
          canonicalPath: `workspace/states/${bookId}.json`,
          originalError,
        },
      }));

    let exists: Awaited<ReturnType<VaultAdapter['exists']>>;
    try {
      exists = await this.vault.exists(path, ctx);
    } catch (cause) {
      return canonicalReadFailure(createDomainError('failed', {
        message: 'canonical reading-state lookup unavailable',
        cause,
      }));
    }
    if (!exists.ok) {
      return exists.error.code === 'missing'
        ? this.stateAuthorityResult(bookId, ctx, exists.error, 'canonical-missing', false)
        : canonicalReadFailure(exists.error);
    }
    if (!exists.value) {
      return this.stateAuthorityResult(
        bookId,
        ctx,
        createDomainError('missing', { message: `V3 file missing: ${path}` }),
        'canonical-missing',
        false,
      );
    }

    let read: Awaited<ReturnType<VaultAdapter['read']>>;
    try {
      read = await this.vault.read(path, ctx);
    } catch (cause) {
      return canonicalReadFailure(createDomainError('failed', {
        message: 'canonical reading-state read unavailable',
        cause,
      }));
    }
    if (!read.ok) {
      return read.error.code === 'missing'
        ? this.stateAuthorityResult(bookId, ctx, read.error, 'canonical-missing', false)
        : canonicalReadFailure(read.error);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(decoder.decode(read.value));
    } catch (cause) {
      return failure(ctx, await this.stateAuthorityError(
        bookId,
        ctx,
        securityRejected('invalid V3 JSON', cause),
        'canonical-invalid',
      ));
    }

    const valid = validateReadingStateV3(raw);
    if (!valid.ok || valid.value.bookId !== bookId) {
      return failure(ctx, await this.stateAuthorityError(
        bookId,
        ctx,
        securityRejected(
          'invalid V3 ReadingState identity or schema',
          valid.issues,
        ),
        'canonical-invalid',
      ));
    }

    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }
    return okResult(ctx.operationId, valid.value);
  }

  async writeState(
    command: ReadingStateWrite,
    context: OperationContext,
  ): Promise<Result<WriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);
    const ctx = { ...context };

    const commandError = validateReadingStateWrite(command);
    if (commandError) return failure(ctx, commandError);

    let cmd: ReadingStateWrite;
    try {
      cmd = structuredClone(command);
    } catch (cause) {
      return failure(ctx, createDomainError('invalid-input', { message: 'state command could not be captured', cause }));
    }

    if (ctx.bookId !== undefined && ctx.bookId !== cmd.bookId) {
      return failure(ctx, conflict('state context scope mismatch'));
    }
    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }

    const path = this.paths.v3BookPath(cmd.bookId, 'states');
    if (typeof path !== 'string') return failure(ctx, path);

    const payload = cmd.payload;
    const checked = validateReadingStateV3(payload);
    if (!checked.ok || checked.value.bookId !== cmd.bookId) {
      return failure(ctx, securityRejected(
        'invalid V3 state payload',
        checked.issues,
      ));
    }

    return this.putStateJson(ctx, path, checked.value, cmd);
  }

  private async putStateJson(
    context: OperationContext,
    path: string,
    payload: ReadingStateSnapshot,
    command: ReadingStateWrite,
  ): Promise<Result<WriteReceipt>> {
    const ctx = context;
    const recovery = { ...ctx, signal: new AbortController().signal };
    const vault = this.vault;
    const cmd = command;

    let artifactPaths: { stage: string; backup: string } | undefined;
    const bytes = encoder.encode(JSON.stringify(payload));
    let mutationDispatched = false;
    let verifiedCommitted = false;

    const uncertain = (message: string, cause?: unknown): Result<never> =>
      failure(ctx, createDomainError('partial', {
        message,
        retryable: true,
        cause: {
          cause,
          ...artifactPaths,
          verifiedCommitted,
          ...(verifiedCommitted && artifactPaths ? {
            committedRevision: payload.revision,
            commit: {
              kind: 'verified-reading-state-commit',
              state: structuredClone(payload),
              workspaceId: this.workspaceId!,
              ...artifactPaths,
            },
          } : {}),
        },
      }));

    let release: (() => void) | undefined;
    try {
      const checkBook = !!(cmd.expectedSource || cmd.precondition.kind === 'update' ||
        payload.resume || payload.portableView || payload.lastOpenedAt);
      const guard = watchWorkspaceMarker(vault, checkBook ? cmd.bookId : undefined);
      release = guard.close;
      // Pin the exact bytes we validated, never a later unvalidated second read.
      const snapshot: { bytes?: Uint8Array } = {};
      const initialReady = await this.ready(ctx, snapshot);
      if (!initialReady.ok) return failure(ctx, initialReady.error);
      const markerBytes = snapshot.bytes;
      if (!markerBytes) return failure(ctx, conflict('Missing validated workspace marker'));
      const writeScope = guard.bind(markerBytes, () => !this.recoveryMaintenance &&
        this.workspaceId === initialReady.value.workspaceId && this.ownershipVersion === initialReady.value.schemaVersion);

      const scope = async (checkCtx: OperationContext): Promise<Result<true>> => {
        // The guard reads the current marker, compares all bytes and checks
        // ownership. Preserve the full diagnostic on a workspace change.
        const markerCheck = await writeScope.check(checkCtx);
        if (!markerCheck.ok) {
          if (markerCheck.error.code === 'missing' || markerCheck.error.code === 'conflict' || markerCheck.error.code === 'stale') {
            const ready = await this.ready(checkCtx);
            if (!ready.ok) return failure(ctx, ready.error);
          }
          return markerCheck;
        }

        const layout = await this.checkedLayout(checkCtx, true);
        if (!layout.ok) return layout;

        const expectedSource = cmd.expectedSource;
        if (checkBook) {
          const book = await this.readBook(cmd.bookId, checkCtx);
          if (!book.ok) return failure(ctx, book.error);
          const source = book.value.source as BookDocumentV3['source'];
          if (expectedSource && (
            source.path !== expectedSource.path ||
            source.sha256 !== expectedSource.sha256 ||
            source.byteSize !== expectedSource.byteSize
          )) {
            return failure(ctx, conflict('state loaded source JSON identity changed'));
          }
        }

        return okResult(ctx.operationId, true);
      };

      const initialScope = await scope(ctx);
      if (!initialScope.ok) return failure(ctx, initialScope.error);

      const exists = await vault.exists(path, ctx);
      if (!exists.ok) return failure(ctx, exists.error);
      if (!exists.value) {
        const authority = await this.stateAuthorityError(
          cmd.bookId,
          ctx,
          createDomainError('missing', { message: `V3 file missing: ${path}` }),
          'canonical-missing',
        );
        if (authority.code !== 'missing') return failure(ctx, authority);
      }
      if (exists.value !== (cmd.precondition.kind === 'update')) {
        return failure(ctx, conflict('state revision precondition failed'));
      }

      let previous: Uint8Array | undefined;
      if (exists.value) {
        const current = await vault.read(path, ctx);
        if (!current.ok) {
          const error = current.error.code === 'missing'
            ? await this.stateAuthorityError(cmd.bookId, ctx, current.error, 'canonical-missing')
            : current.error;
          return failure(ctx, error);
        }
        previous = Uint8Array.from(current.value);

        let parsed: unknown;
        try {
          parsed = JSON.parse(decoder.decode(previous));
        } catch (cause) {
          const error = await this.stateAuthorityError(
            cmd.bookId,
            ctx,
            securityRejected('invalid active state JSON', cause),
            'canonical-invalid',
          );
          return failure(ctx, error);
        }

        const checked = validateReadingStateV3(parsed);
        if (!checked.ok || checked.value.bookId !== cmd.bookId) {
          const error = await this.stateAuthorityError(
            cmd.bookId,
            ctx,
            securityRejected(
              'invalid active state schema or identity',
              checked.issues,
            ),
            'canonical-invalid',
          );
          return failure(ctx, error);
        }

        const precondition = cmd.precondition;
        const priorRevision = checked.value.revision;
        if (precondition.kind !== 'update' ||
            priorRevision !== precondition.expectedRevision ||
            payload.revision !== priorRevision + 1) {
          return failure(ctx, conflict('state revision mismatch'));
        }
        if (cmd.expectedState && !sameJsonSnapshot(checked.value, cmd.expectedState)) {
          return failure(ctx, conflict('state snapshot changed before staging; preserve the external state and the draft'));
        }
      } else if (payload.revision !== 0) {
        return failure(ctx, conflict('initial state revision must be zero'));
      }

      if (previous !== undefined) {
        const activate = vault.activateExistingReadingStateIfUnchanged?.bind(vault);
        if (!activate) {
          return failure(ctx, createDomainError('unsupported', { message: 'ordinary SDK state saving is unavailable' }));
        }

        const updateScope = await scope(ctx);
        if (!updateScope.ok) return failure(ctx, updateScope.error);
        if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

        // Scope reads the Book after checking the marker. Pin it again at the
        // last await and keep the same observation through Vault.process.
        const dispatch = await writeScope.check(ctx);
        if (!dispatch.ok) return dispatch;
        mutationDispatched = true;
        const activated = await activate(path, previous, bytes, ctx, writeScope.current);
        if (!activated.ok) {
          return activated.error.code === 'partial'
            ? uncertain('SDK state update outcome is uncertain', activated.error)
            : failure(ctx, activated.error);
        }
        if (activated.operationId !== ctx.operationId ||
            activated.value.path !== path ||
            activated.value.activation !== 'applied') {
          return uncertain('invalid SDK state update receipt', activated);
        }

        const finalResult = await vault.read(path, recovery);
        if (!finalResult.ok || !equalBytes(finalResult.value, bytes)) {
          return uncertain('SDK state update readback failed', finalResult);
        }
        const verifiedScope = await scope(recovery);
        if (!verifiedScope.ok) {
          return uncertain('SDK state update scope changed', verifiedScope.error);
        }
        const committedResult = await vault.read(path, recovery);
        if (!committedResult.ok || !equalBytes(committedResult.value, bytes)) {
          return uncertain('SDK state changed during verification', committedResult);
        }
        const committedScope = await writeScope.check(recovery);
        if (!committedScope.ok) return uncertain('State workspace changed after update', committedScope.error);
        return okResult(ctx.operationId, { path, revision: payload.revision });
      }

      // First creation preserves vacancy/copy protection; it cannot borrow the SDK update path.
      const area = openFirstPublication(this.vault, { kind: 'initial-state', bookId: cmd.bookId }, ctx, bytes);
      if ('code' in area) return failure(ctx, area);
      artifactPaths = { stage: area.root, backup: area.previousSlot };

      const created = await area.create(markerBytes, writeScope);
      if (!created.ok) return failure(ctx, created.error);
      const staged = await area.readCandidate(ctx);
      if (!staged.ok) return failure(ctx, staged.error);
      if (!equalBytes(staged.value, bytes)) {
        return failure(ctx, invalid('state staged readback mismatch'));
      }

      const stagingAuthority = await this.stateAuthorityError(
        cmd.bookId, ctx, createDomainError('missing'), 'canonical-missing',
      );
      if (stagingAuthority.code !== 'missing') return failure(ctx, stagingAuthority);

      const stagingScope = await scope(ctx);
      if (!stagingScope.ok) return failure(ctx, stagingScope.error);
      const stagedDestination = await vault.exists(path, ctx);
      if (!stagedDestination.ok) return failure(ctx, stagedDestination.error);
      if (stagedDestination.value) return failure(ctx, conflict('state appeared during staging'));
      if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

      const candidateResult = await area.readCandidate(recovery);
      if (!candidateResult.ok || !equalBytes(candidateResult.value, bytes)) {
        return uncertain('state candidate changed before activation', candidateResult);
      }
      const activationScope = await scope(recovery);
      if (!activationScope.ok) return failure(ctx, activationScope.error);
      if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

      const destination = await vault.exists(path, recovery);
      if (!destination.ok || destination.value) {
        return uncertain('state activation destination is occupied or unknown; retained', destination);
      }
      const activationAuthority = await this.stateAuthorityError(
        cmd.bookId, recovery, createDomainError('missing'), 'canonical-missing',
      );
      if (activationAuthority.code !== 'missing') return failure(ctx, activationAuthority);
      if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

      const dispatch = await writeScope.check(ctx);
      if (!dispatch.ok) return dispatch;
      mutationDispatched = true;
      let activatedResult: Result<JsonObject>;
      try {
        activatedResult = await area.publish();
      } catch (cause) {
        activatedResult = failure(ctx, invalid('state activation rename threw', cause));
      }
      if (!activatedResult.ok) {
        return uncertain('state creation failed or committed before returning error; active bytes retained', activatedResult);
      }

      const finalResult = await vault.read(path, recovery);
      if (!finalResult.ok || !equalBytes(finalResult.value, bytes)) {
        return uncertain('state active readback failed; current and backup retained', finalResult);
      }
      const verifiedScope = await scope(recovery);
      if (!verifiedScope.ok) {
        return uncertain('state committed but scope verification failed', verifiedScope.error);
      }
      const committedResult = await vault.read(path, recovery);
      if (!committedResult.ok || !equalBytes(committedResult.value, bytes)) {
        return uncertain('state changed during verification', committedResult);
      }

      const committedScope = await writeScope.check(recovery);
      if (!committedScope.ok) return uncertain('State workspace changed after creation', committedScope.error);
      // After independent verification, cleanup is only an optional follow-up.
      verifiedCommitted = true;
      const cleanup = await area.settleVerified();
      if (!writeScope.current()) return uncertain('State workspace changed during cleanup');
      return okResult(ctx.operationId, { path, revision: payload.revision, ...cleanup });
    } catch (cause) {
      return mutationDispatched
        ? uncertain('state mutation threw; active and artifacts require inspection', cause)
        : failure(ctx, invalid('state staging threw; active mutation not dispatched', cause));
    } finally {
      release?.();
    }
  }

  /** BookDocument-only protection; state has independent authority and source import keeps its G2 protocol. */
  private async putBookJson(
    context: OperationContext,
    path: string,
    payload: BookDocumentV3,
    precondition: BookDocumentWrite['precondition'],
    expectedDocument: BookDocumentWrite['expectedDocument'],
    workingCopyOwner: object,
    colorTarget?: ColorNotePrecondition,
    noteRename?: BookNoteRenameProof,
  ): Promise<Result<WriteReceipt>> {
    const recovery: OperationContext = {
      ...context,
      signal: new AbortController().signal,
    };
    const opened = openBookReplacement(this.vault, payload.bookId, context);
    if ('code' in opened) return failure(context, opened);

    const area = opened;
    const stage = area.root;
    const backup = area.previous;
    const bytes = encoder.encode(JSON.stringify(payload));
    let backupDispatched = false;
    let activationDispatched = false;
    let verifiedCommitted = false;

    const rejected = (
      error: DomainError,
      proof: 'before-dispatch' | 'verified-restored' = 'before-dispatch',
    ): Result<never> => failure(
      context,
      colorTarget ? markColorWriteNoActivation(error, proof) : error,
    );

    const uncertain = (message: string, cause?: unknown): Result<never> => failure(
      context,
      createDomainError('partial', {
        message,
        retryable: true,
        cause: {
          cause,
          stage,
          backup,
          verifiedCommitted,
          ...(verifiedCommitted ? { committedRevision: payload.revision } : {}),
        },
      }),
    );

    let release: (() => void) | undefined;
    try {
      const guard = watchWorkspaceMarker(this.vault);
      release = guard.close;
      const markerRead = await this.vault.read(this.paths.V3_MARKER, context);
      if (!markerRead.ok) return failure(context, markerRead.error);
      const markerBytes = Uint8Array.from(markerRead.value);
      const marker = recoveryMarker(markerBytes);
      if (
        !marker ||
        marker.schemaVersion === 1 ||
        marker.schemaVersion !== this.ownershipVersion ||
        marker.workspaceId !== this.workspaceId
      ) {
        return rejected(securityRejected('Invalid BookDocument workspace marker'));
      }

      const { bookId } = payload;
      const { workspaceId } = marker;
      const notePath = this.paths.v3VaultPath(payload.note.path);
      if (typeof notePath !== 'string') return rejected(notePath);
      const binding: BookNoteBinding = { bookId, workspaceId, notePath };
      const markdownOwned = marker.schemaVersion === 3;
      const claims = markdownOwned
        ? []
        : await bookNoteOwnershipFiles(workspaceId, bookId, payload.note.path);
      const checkAuthority = (ctx: OperationContext) => markdownOwned
        ? this.readMarkdownNoteIdentity(notePath, ctx, bookId)
        : this.readOwnershipFiles(claims, ctx);

      const writeScope = guard.bind(markerBytes, () => !this.recoveryMaintenance &&
        this.workspaceId === workspaceId && this.ownershipVersion === marker.schemaVersion);
      const scope = writeScope.check;

      const initialScope = await scope(context);
      if (!initialScope.ok) return rejected(initialScope.error);
      const exists = await this.vault.exists(path, context);
      if (!exists.ok) return rejected(exists.error);
      if (exists.value !== (precondition.kind === 'update')) {
        return rejected(conflict('V3 revision precondition failed'));
      }
      if (!exists.value) {
        const missing = await this.missingJsonError(
          bookId, 'books', context, createDomainError('missing'),
        );
        if (missing.code !== 'missing') return failure(context, missing);
      }

      let previous: Uint8Array | undefined;
      let rename: BookNoteRenameSettlement | undefined;
      if (exists.value) {
        const activeRead = await this.vault.read(path, context);
        if (!activeRead.ok) return rejected(activeRead.error);
        previous = Uint8Array.from(activeRead.value);

        let parsed: unknown;
        try {
          parsed = JSON.parse(decoder.decode(previous));
        } catch (cause) {
          return rejected(securityRejected('invalid active BookDocument JSON', cause));
        }
        const active = validateBookDocumentV3(parsed);
        if (
          !active.ok ||
          active.value.bookId !== bookId ||
          typeof this.paths.v3VaultPath(active.value.source.path) !== 'string' ||
          typeof this.paths.v3VaultPath(active.value.note.path) !== 'string'
        ) {
          return rejected(securityRejected(
            'invalid active BookDocument schema or identity',
            active.issues,
          ));
        }
        const current = active.value;
        if (
          precondition.kind !== 'update' ||
          precondition.expectedRevision !== current.revision ||
          payload.revision !== current.revision + 1
        ) {
          return rejected(conflict('V3 revision mismatch'));
        }
        if (!expectedDocument || !sameJsonSnapshot(current, expectedDocument)) {
          return rejected(conflict('BookDocument construction snapshot changed before staging'));
        }

        if (noteRename) {
          if (!sameJsonSnapshot(payload, {
            ...current,
            revision: current.revision + 1,
            updatedAt: payload.updatedAt,
            note: { ...current.note, path: payload.note.path },
          })) {
            return rejected(conflict('G4 note rename cannot change other BookDocument fields'));
          }
          const request = {
            bookId,
            workspaceId,
            oldNotePath: current.note.path,
            nextNotePath: payload.note.path,
            proof: noteRename,
          };
          const prepared = markdownOwned
            ? await prepareMarkdownBookNoteRename(this.vault, request, context)
            : await prepareBookNoteRename(this.vault, request, context, writeScope);
          if (!prepared.ok) return rejected(prepared.error);
          const renameAuthority = await prepared.value.checkBeforeActivation(context);
          if (!renameAuthority.ok) return rejected(renameAuthority.error);
          rename = prepared.value;
        } else if (current.note.path !== payload.note.path) {
          return rejected(conflict('BookNotes ownership is immutable through BookDocument updates'));
        }

        const transition = validateBookDocumentTransitionV3(parsed, payload);
        if (!transition.ok) {
          return rejected(createDomainError('conflict', {
            message: 'V3 BookDocument tombstone transition rejected',
            cause: transition.issues,
          }));
        }
      } else if (payload.revision !== 0) {
        return failure(context, conflict('initial V3 revision must be zero'));
      }

      if (markdownOwned && !rename) {
        const authorityBeforeStaging = await checkAuthority(context);
        if (!authorityBeforeStaging.ok) return rejected(authorityBeforeStaging.error);
      }
      const stagedRead = await area.createCandidate(bytes, writeScope);
      if (!stagedRead.ok) return rejected(stagedRead.error);
      if (!equalBytes(stagedRead.value, bytes)) {
        return rejected(invalid('V3 staged write readback mismatch'));
      }

      const colorState: {
        note?: {
          path: BookNoteBinding['notePath'];
          bytes: Uint8Array;
          hash: string;
          workspaceId: BookNoteBinding['workspaceId'];
        };
      } = {};

      const captureColorNote = async (
        authority: BookNoteBinding,
        bytes: Uint8Array,
        ctx: OperationContext,
      ): Promise<Result<true>> => {
        if (!colorTarget) return okResult(ctx.operationId, true);
        const snapshot = Uint8Array.from(bytes);
        const parsed = await parseSemanticBookNoteV3(snapshot, payload.bookId, authority.workspaceId);
        if (!parsed.ok) {
          return failure(ctx, parsed.code === 'conflict'
            ? conflict(parsed.reason)
            : securityRejected(parsed.reason));
        }
        const unit = parsed.value.units.find((unit) => unit.annotationId === colorTarget.annotationId);
        if (!unit || unit.entryHash !== colorTarget.entryHash) {
          return failure(ctx, conflict('Color target Markdown hash changed or target is missing'));
        }
        const hash = await projectionNoteHash(snapshot);
        const observed = await this.vault.read(authority.notePath, ctx);
        if (!observed.ok) return failure(ctx, observed.error);
        if (!equalBytes(observed.value, snapshot)) {
          return failure(ctx, conflict('Color target Markdown kept changing during verification'));
        }
        colorState.note = {
          path: authority.notePath,
          bytes: snapshot,
          hash,
          workspaceId: authority.workspaceId,
        };
        return okResult(ctx.operationId, true);
      };

      const checkColorNote = async (
        ctx: OperationContext,
        observed?: Uint8Array,
      ): Promise<Result<true>> => {
        if (!colorState.note) return okResult(ctx.operationId, true);
        const { path, workspaceId, bytes } = colorState.note;
        if (!observed) {
          const read = await this.vault.read(path, ctx);
          if (!read.ok) return failure(ctx, read.error);
          observed = read.value;
        }
        // A free-text or other unit edit need not invalidate the selected color target.
        if (equalBytes(observed, bytes)) return okResult(ctx.operationId, true);
        return captureColorNote({ bookId: payload.bookId, notePath: path, workspaceId }, observed, ctx);
      };

      // Bind active bytes again: matching revisions alone does not prove the construction snapshot.
      const finalScope = await scope(context);
      if (!finalScope.ok) return rejected(finalScope.error);
      const authorityBeforeDispatch = rename
        ? await rename.checkBeforeActivation(context)
        : markdownOwned && colorTarget && previous
          ? okResult(context.operationId, true as const)
          : await checkAuthority(context);
      if (!authorityBeforeDispatch.ok) return rejected(authorityBeforeDispatch.error);

      if (previous) {
        if (colorTarget) {
          const note = await this.vault.read(binding.notePath, context);
          if (!note.ok) return rejected(note.error);
          const captured = await captureColorNote(binding, note.value, context);
          if (!captured.ok) return rejected(captured.error);
        }
        const active = await this.vault.read(path, context);
        if (!active.ok) return rejected(active.error);
        if (!equalBytes(active.value, previous)) {
          return rejected(conflict('BookDocument bytes changed during staging'));
        }
      } else {
        const occupied = await this.vault.exists(path, context);
        if (!occupied.ok) return failure(context, occupied.error);
        if (occupied.value) return failure(context, conflict('BookDocument appeared during staging'));
      }

      if (context.signal.aborted) return rejected(createDomainError('cancelled'));

      const restoreBackup = async (expected: Uint8Array): Promise<Result<true>> => {
        const scoped = await scope(recovery);
        if (!scoped.ok) return failure(context, scoped.error);

        // The Vault must refuse an occupied destination; restoration never displaces an active Book.
        const occupied = await this.vault.exists(path, recovery);
        if (!occupied.ok) return failure(context, occupied.error);
        if (occupied.value) {
          return failure(context, conflict('cannot restore backup over an occupied active BookDocument'));
        }

        const retained = await area.readPrevious(recovery);
        if (!retained.ok) return failure(context, retained.error);
        if (!equalBytes(retained.value, expected)) {
          return failure(context, conflict('BookDocument backup changed before restoration'));
        }

        const restoring = await scope(recovery);
        if (!restoring.ok) return restoring;
        const restored = await area.restorePrevious(recovery, writeScope.current);
        if (!restored.ok) return failure(context, restored.error);

        const final = await this.vault.read(path, recovery);
        if (!final.ok || !equalBytes(final.value, expected)) {
          return uncertain('BookDocument backup restoration readback failed', final.ok ? 'byte mismatch' : final.error);
        }
        return okResult(context.operationId, true);
      };

      if (previous) {
        const moving = await scope(context);
        if (!moving.ok) return rejected(moving.error);
        let moved: Result<JsonObject>;
        backupDispatched = true;
        try {
          moved = await area.preservePrevious(context, writeScope.current);
        } catch (cause) {
          moved = failure(context, invalid('BookDocument backup rename threw', cause));
        }

        if (!moved.ok) {
          const retained = await area.readPrevious(recovery);
          if (!retained.ok) {
            return uncertain('BookDocument backup rename outcome is uncertain', {
              move: moved.error,
              read: retained.error,
            });
          }
          if (!equalBytes(retained.value, previous)) {
            return uncertain('Failed BookDocument backup rename left unproved bytes; retained without promotion', moved.error);
          }
          const restored = await restoreBackup(previous);
          return uncertain('BookDocument backup rename failed; artifacts retained', { move: moved.error, restored });
        }

        const retained = await area.readPrevious(recovery);
        if (!retained.ok) {
          const restored = await restoreBackup(previous);
          return uncertain('BookDocument moved backup read failed; guarded restoration inspected', {
            read: retained.error,
            restored,
          });
        }

        const movedBytes = Uint8Array.from(retained.value);
        if (!equalBytes(movedBytes, previous)) {
          // Restore the external bytes actually moved, not our older preimage.
          const restored = await restoreBackup(movedBytes);
          if (restored.ok) {
            return rejected(conflict('BookDocument changed between guard and backup rename'), 'verified-restored');
          }
          return uncertain('Externally changed BookDocument retained in backup; restoration could not be proved', restored.error);
        }

        const scoped = await scope(recovery);
        if (!scoped.ok) return uncertain('BookDocument scope changed after backup rename', scoped.error);

        if (context.signal.aborted) {
          const restored = await restoreBackup(previous);
          if (restored.ok) return rejected(createDomainError('cancelled'), 'verified-restored');
          return uncertain('Cancelled BookDocument backup restoration failed', restored.error);
        }
      }

      const candidate = await area.readCandidate(recovery);
      if (!candidate.ok || !equalBytes(candidate.value, bytes)) {
        const restored = previous ? await restoreBackup(previous) : undefined;
        return uncertain('BookDocument staged candidate changed before activation; artifacts retained', {
          candidate: candidate.ok ? 'byte mismatch' : candidate.error,
          restored,
        });
      }

      if (previous) {
        const retained = await area.readPrevious(recovery);
        if (!retained.ok || !equalBytes(retained.value, previous)) {
          return uncertain(
            'BookDocument backup proof changed before activation; artifacts retained',
            retained.ok ? 'byte mismatch' : retained.error,
          );
        }
      } else {
        const missing = await this.missingJsonError(payload.bookId, 'books', context, createDomainError('missing'));
        if (missing.code !== 'missing') return failure(context, missing);
      }

      const activationScope = await scope(recovery);
      if (!activationScope.ok) {
        return uncertain('BookDocument workspace changed before activation; artifacts retained', activationScope.error);
      }

      const authority = rename
        ? await rename.checkBeforeActivation(recovery)
        : markdownOwned && colorState.note
          ? okResult(recovery.operationId, true)
          : await checkAuthority(recovery);
      if (!authority.ok) {
        if (!previous) return rejected(authority.error);
        const restored = await restoreBackup(previous);
        if (restored.ok) return rejected(authority.error, 'verified-restored');
        return uncertain('BookNotes ownership changed; BookDocument backup restoration could not be proved', { error: authority.error, restored });
      }

      if (colorState.note && previous) {
        const checked = await checkColorNote(recovery);
        if (!checked.ok) {
          const restored = await restoreBackup(previous);
          if (restored.ok) return rejected(checked.error, 'verified-restored');
          return uncertain('Color target Markdown changed; BookDocument backup restoration could not be proved', { error: checked.error, restored });
        }
      }

      if (context.signal.aborted) {
        const restored = previous ? await restoreBackup(previous) : undefined;
        if (!previous || restored?.ok) return rejected(createDomainError('cancelled'), previous ? 'verified-restored' : 'before-dispatch');
        return uncertain('Cancelled BookDocument could not restore verified previous bytes', restored);
      }

      const publishing = await scope(context);
      if (!publishing.ok) {
        if (!previous) return rejected(publishing.error);
        const restored = await restoreBackup(previous);
        if (restored.ok) return rejected(publishing.error, 'verified-restored');
        return uncertain('BookDocument publication lost its workspace; preimage retained', { error: publishing.error, restored });
      }
      let activated: Result<JsonObject>;
      activationDispatched = true;
      try {
        activated = await area.publishCandidate(context, writeScope.current);
      } catch (cause) {
        activated = failure(context, invalid('BookDocument activation rename threw', cause));
      }

      if (!activated.ok) {
        const current = await this.vault.exists(path, recovery);
        if (previous && current.ok && !current.value) {
          const restored = await restoreBackup(previous);
          return uncertain('BookDocument activation failed; previous bytes restoration inspected', {
            activation: activated.error,
            restored,
          });
        }
        return uncertain('BookDocument activation failed or activated before returning an error; current bytes retained', activated.error);
      }

      const active = await this.vault.read(path, recovery);
      if (!active.ok || !equalBytes(active.value, bytes)) {
        return uncertain('BookDocument active readback failed; current and backup retained', active.ok ? 'byte mismatch' : active.error);
      }

      const activeScope = await scope(recovery);
      if (!activeScope.ok) {
        return uncertain('BookDocument activated but workspace scope verification failed', activeScope.error);
      }

      if (rename) {
        const finished = await rename.finishActivatedRename(recovery, async (): Promise<Result<true>> => {
          const active = await this.vault.read(path, recovery);
          if (!active.ok) return active;
          if (!equalBytes(active.value, bytes)) {
            return failure(recovery, conflict('Activated BookDocument changed during BookNotes rename'));
          }
          return scope(recovery);
        });
        if (!finished.ok) {
          return uncertain('BookDocument activated but BookNotes rename ownership remains unsettled', finished.error);
        }
      }

      let settledMarkdown: Uint8Array | undefined;
      if (!(markdownOwned && rename)) {
        const settled = await this.readBookNoteBindingEvidence(payload.bookId, recovery);
        if (!settled.ok) {
          return uncertain('BookDocument activated but note authority verification failed', settled.error);
        }
        if (
          settled.value.binding.notePath !== binding.notePath ||
          settled.value.binding.workspaceId !== binding.workspaceId
        ) {
          return uncertain('BookDocument note binding changed during activation verification');
        }
        settledMarkdown = settled.value.markdown;
        if (colorState.note) {
          const checked = await checkColorNote(recovery, settledMarkdown);
          if (!checked.ok) {
            return uncertain('BookDocument activated but color target Markdown changed', checked.error);
          }
        }
      }

      const colorNote = colorState.note;
      const committed = await this.vault.read(path, recovery);
      if (!committed.ok || !equalBytes(committed.value, bytes)) {
        return uncertain(
          'BookDocument bytes changed during authority verification; artifacts retained',
          committed.ok ? 'byte mismatch' : committed.error,
        );
      }
      const committedScope = await scope(recovery);
      if (!committedScope.ok) return uncertain('BookDocument workspace changed after activation', committedScope.error);
      verifiedCommitted = true;

      const request: SettledWorkingCopyRemoval = {
        kind: 'json-replacement',
        root: stage,
        directories: area.directories,
        files: previous ? [await freezeWorkingCopyEvidence(backup, previous)] : [],
        guards: [
          ...claims.map((file) => ({
            path: `${this.paths.V3_ROOT}/${file.path}`,
            expectedRaw: Uint8Array.from(file.bytes),
          })),
          ...(colorNote
            ? [await freezeWorkingCopyEvidence(colorNote.path, colorNote.bytes)]
            : !previous && settledMarkdown
              ? [{ path: notePath, expectedRaw: settledMarkdown }]
              : []),
        ],
      };

      if (!previous) {
        const cleanup = await retireSettledWorkingCopy(
          this.vault,
          {
            ...request,
            guards: [
              { path: this.paths.V3_MARKER, expectedRaw: markerBytes },
              { path, expectedRaw: bytes },
              ...(request.guards ?? []),
            ],
          },
          recovery,
          writeScope.current,
        );
        if (!writeScope.current()) return uncertain('BookDocument workspace changed during cleanup');
        return okResult(context.operationId, { path, revision: payload.revision, ...cleanup });
      }

      if (!writeScope.current()) return uncertain('BookDocument workspace changed during evidence capture');
      // A successful JSON phase does not settle the G3 operation that still owns this preimage.
      if (this.vault.removeSettledWorkingCopy || this.vault.retireWorkingCopy) {
        this.bookWorkingCopies.set(stage, {
          operationId: context.operationId,
          bookId: payload.bookId,
          owner: workingCopyOwner,
          marker: await freezeWorkingCopyEvidence(this.paths.V3_MARKER, markerBytes),
          committed: await freezeWorkingCopyEvidence(path, bytes),
          request,
        });
      }

      return okResult(context.operationId, {
        path,
        revision: payload.revision,
        ...(colorTarget && colorNote ? { entryHash: colorTarget.entryHash, noteHash: colorNote.hash } : {}),
        cleanup: {
          status: 'retained',
          path: stage,
          reason: !this.vault.removeSettledWorkingCopy && !this.vault.retireWorkingCopy
            ? 'safe-cleanup-unavailable' : 'business-settlement-pending',
        } as const,
      });
    } catch (cause) {
      if (backupDispatched || activationDispatched) {
        return uncertain('BookDocument mutation threw; active and retained artifacts require inspection', cause);
      }
      return rejected(invalid('BookDocument staging threw; active bytes were not dispatched', cause));
    } finally {
      release?.();
    }
  }

  private ordinaryHighlightRuntime(
    scope: (bookId: BookId) => { operationId: string } | undefined = () => undefined,
  ) {
    return {
      vault: this.vault,
      workspaceIsCurrent: (marker: WorkspaceMarkerV3) =>
        !this.recoveryMaintenance &&
        marker.workspaceId === this.workspaceId &&
        marker.schemaVersion === this.ownershipVersion,
      scope,
    };
  }

  async commitOrdinaryHighlight(
    change: OrdinaryHighlightChange,
    planner: OrdinaryHighlightPlanner,
    context: OperationContext,
  ): Promise<Result<OrdinaryHighlightCommit | null>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const lease = this.bookArtifactScopes.ordinary(change?.before?.bookId, context);
    if (!lease) {
      return failure(context, securityRejected(
        'Ordinary highlight requires its active book mutation scope',
      ));
    }

    try {
      return await commitOrdinaryHighlight(
        this.ordinaryHighlightRuntime(lease.current), change, planner, context,
      );
    } finally {
      lease.end();
    }
  }

  async outstandingBookHighlight(bookId: BookId, context: OperationContext) {
    const error = operationContextError(context);
    if (error) return failure(context, error);
    if (!isStableId(bookId) || typeof this.paths.v3BookPath(bookId, "books") !== "string"
      || (context.bookId !== undefined && context.bookId !== bookId)) {
      return failure(context, securityRejected("Invalid book identity for highlight discovery"));
    }
    return outstandingBookHighlight(this.vault, bookId, context);
  }

  async inspectOrdinaryHighlight(
    book: BookDocumentV3,
    kind: OrdinaryHighlightKind,
    annotationId: string,
    context: OperationContext,
    settleFinalBook?: true | "terminal-only",
  ): Promise<Result<'pending-markdown' | 'finalizable' | 'finalized' | null>> {
    if (!settleFinalBook) {
      return inspectOrdinaryHighlight(
        this.ordinaryHighlightRuntime(), book, kind, annotationId, context,
      );
    }

    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const lease = this.bookArtifactScopes.ordinary(book?.bookId, context);
    if (!lease) {
      return failure(context, securityRejected(
        'Highlight settlement requires its active book mutation scope',
      ));
    }

    try {
      return await inspectOrdinaryHighlight(
        this.ordinaryHighlightRuntime(lease.current),
        book, kind, annotationId, context, settleFinalBook,
      );
    } finally {
      lease.end();
    }
  }

  /** Optional WorkspaceStore capability: caller asserts whole G3 settlement, not a JSON phase. */
  async retireBookWorkingCopies(
    bookId: BookId,
    expectedDocument: JsonObject,
    context: OperationContext,
    owner?: object,
  ): Promise<Result<WriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const ctx = { ...context };
    const retained = (reason: string, bindingUnverified = false): Result<WriteReceipt> =>
      okResult(ctx.operationId, {
        cleanup: {
          status: 'retained',
          reason,
          ...(bindingUnverified ? { bindingUnverified: true } : {}),
        },
      });

    let snapshot: JsonObject;
    try {
      snapshot = structuredClone(expectedDocument);
    } catch {
      return retained('invalid-snapshot');
    }

    const expected = validateBookDocumentV3(snapshot);
    if (
      !expected.ok ||
      expected.value.bookId !== bookId ||
      (ctx.bookId !== undefined && ctx.bookId !== bookId) ||
      expected.value.annotations.some(item => item.projectionState === 'pending') ||
      expected.value.tombstones?.some(item => item.status === 'pending')
    ) {
      return retained('business-unsettled');
    }

    if (!this.vault.removeSettledWorkingCopy && !this.vault.retireWorkingCopy) {
      return retained('safe-cleanup-unavailable');
    }
    if (ctx.signal.aborted) return retained('cancelled');

    const lease = this.bookArtifactScopes.retire(bookId, context, owner);
    if (!lease) {
      return retained(owner === undefined
        ? 'no-operation-owned-evidence'
        : 'unknown-runtime-owner');
    }

    let release: (() => void) | undefined;
    try {
      const owned = [...this.bookWorkingCopies].filter(([, item]) =>
        item.bookId === bookId && item.owner === lease.owner,
      );
      if (owned.length === 0) {
        return owner === undefined
          ? retained('no-operation-owned-evidence')
          : okResult(ctx.operationId, { cleanup: { status: 'retired' } });
      }

      const guard = watchWorkspaceMarker(this.vault);
      release = guard.close;
      const evidence = await this.readBookNoteBindingEvidence(bookId, ctx);
      if (!evidence.ok) {
        return retained(
          evidence.error.code,
          this.ownershipVersion === 3 ||
            owned.some(([, item]) => item.request.guards?.length),
        );
      }
      const { binding, markdown } = evidence.value;

      const path = this.paths.v3BookPath(bookId, 'books');
      if (typeof path !== 'string') return retained('invalid-path');
      const active = await this.vault.read(path, ctx);
      if (!active.ok) return retained(active.error.code);

      // A semantic match alone does not prove these bytes came from the retiring operation.
      const latest = owned[owned.length - 1][1];
      if (!(await matchesWorkingCopyEvidence(active.value, latest.committed))) {
        return retained('active-changed');
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(decoder.decode(active.value));
      } catch {
        return retained('active-changed');
      }
      if (!sameJsonSnapshot(parsed as JsonValue, expected.value)) {
        return retained('active-changed');
      }

      for (const [root, item] of owned) {
        const guards = item.request.guards ?? [];
        // Use the current verified Note: the whole G3 mutation may legitimately change it.
        const markdownGuard = markdown && !guards.some(guard => guard.path === binding.notePath)
          ? [{ path: binding.notePath, expectedRaw: markdown }]
          : [];
        const cleanup = await retireSettledWorkingCopy(
          this.vault,
          {
            ...item.request,
            guards: [item.marker, { path, expectedRaw: active.value }, ...guards, ...markdownGuard],
          },
          { ...ctx, operationId: item.operationId, bookId: item.bookId },
          () => !this.recoveryMaintenance && guard.current(),
        );
        const detail = cleanup.cleanup as JsonObject | undefined;
        if (detail?.status !== 'retired') {
          const bindingCheck = await this.readBookNoteBinding(bookId, ctx);
          return okResult(ctx.operationId, bindingCheck.ok
            ? cleanup
            : { ...cleanup, cleanup: { ...detail, bindingUnverified: true } });
        }
        this.bookWorkingCopies.delete(root);
      }

      return okResult(ctx.operationId, { cleanup: { status: 'retired' } });
    } catch {
      return retained('cleanup-failed');
    } finally {
      release?.();
      lease.end();
    }
  }

  async writeBook(
    command: BookDocumentWrite,
    context: OperationContext,
  ): Promise<Result<WriteReceipt>> {
    return this.writeValidatedBook(command, context);
  }

  async writeLibraryRemoval(
    command: BookDocumentWrite,
    workspaceId: string,
    isCurrent: () => boolean,
    context: OperationContext,
    returning?: import('./adapter-contracts').LibraryReturnWitness,
  ): Promise<Result<WriteReceipt>> {
    const opError = operationContextError(context) ?? validateBookDocumentWrite(command);
    if (opError) return failure(context, opError);

    let captured: BookDocumentWrite;
    try {
      captured = structuredClone(command);
    } catch (cause) {
      return failure(context, createDomainError('invalid-input', {
        message: 'Library removal command could not be captured',
        cause,
      }));
    }
    const { bookId, precondition, payload, expectedDocument } = captured;
    const ctx = { ...context };
    if (
      !isStableId(workspaceId) ||
      workspaceId !== this.workspaceId ||
      ctx.bookId !== bookId ||
      precondition.kind !== 'update' ||
      !expectedDocument ||
      typeof isCurrent !== 'function'
    ) {
      return failure(ctx, securityRejected(
        'Library removal requires an exact workspace and canonical Book prestate',
      ));
    }

    const witness = returning && { markerSha256: returning.markerSha256, source: { ...returning.source } };
    if (witness && !/^[0-9a-f]{64}$/.test(witness.markerSha256)) {
      return failure(ctx, securityRejected('Invalid Library return marker witness'));
    }

    const capture = this.vault.captureLibraryRemovalActivation?.bind(this.vault);
    if (!capture) {
      return failure(ctx, unsupported('This host cannot conditionally update the Library marker'));
    }

    const version = this.ownershipVersion;
    const stillCurrent = () =>
      !this.recoveryMaintenance &&
      isCurrent() &&
      this.workspaceId === workspaceId &&
      this.ownershipVersion === version;
    if (!stillCurrent() || ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }

    const sampled = await (witness ? capture(ctx, witness) : capture(ctx));
    if (!isResult(sampled) || sampled.operationId !== ctx.operationId) {
      return failure(ctx, securityRejected('Invalid Library removal capture'));
    }
    if (!sampled.ok) return sampled;

    const bound = sampled.value.returning;
    if (witness && (
      !bound ||
      witness.markerSha256 !== bound.markerSha256 ||
      witness.source.path !== bound.source.path ||
      witness.source.byteSize !== bound.source.byteSize ||
      witness.source.sha256 !== bound.source.sha256
    )) {
      return failure(ctx, unsupported('The host did not bind the original EPUB to Library activation'));
    }

    const marker = recoveryMarker(sampled.value.markerBytes);
    if (
      !marker ||
      marker.workspaceId !== workspaceId ||
      marker.schemaVersion !== version ||
      (witness && (await sha256(sampled.value.markerBytes)) !== witness.markerSha256)
    ) {
      return failure(ctx, conflict('Library removal workspace marker changed'));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(sampled.value.bookBytes));
    } catch (cause) {
      return failure(ctx, securityRejected('Invalid canonical Book JSON', cause));
    }
    const before = validateBookDocumentV3(parsed);
    const next = validateBookDocumentV3(payload);
    if (
      !before.ok ||
      before.value.bookId !== bookId ||
      !next.ok ||
      next.value.bookId !== bookId ||
      typeof this.paths.v3VaultPath(before.value.source.path) !== 'string' ||
      typeof this.paths.v3VaultPath(before.value.note.path) !== 'string'
    ) {
      return failure(ctx, securityRejected('Invalid Library removal Book identity or schema'));
    }
    if (
      before.value.revision !== precondition.expectedRevision ||
      !sameJsonSnapshot(before.value, expectedDocument)
    ) {
      return failure(ctx, conflict('Library removal prestate changed before activation'));
    }

    const removedAt = next.value.libraryMetadata?.removedFromLibraryAt;
    const libraryMetadata = { ...before.value.libraryMetadata };
    if (witness && (
      removedAt !== undefined ||
      before.value.source.path !== witness.source.path ||
      before.value.source.byteSize !== witness.source.byteSize ||
      before.value.source.sha256 !== witness.source.sha256
    )) {
      return failure(ctx, securityRejected('Invalid Library return source witness'));
    }
    if (
      (libraryMetadata.removedFromLibraryAt === undefined) === (removedAt === undefined) ||
      (removedAt !== undefined && removedAt !== next.value.updatedAt)
    ) {
      return failure(ctx, conflict('Library removal marker was not transitioned'));
    }
    if (removedAt === undefined) {
      delete libraryMetadata.removedFromLibraryAt;
    } else {
      libraryMetadata.removedFromLibraryAt = removedAt;
    }

    if (
      Date.parse(next.value.updatedAt) < Date.parse(before.value.updatedAt) ||
      !sameJsonSnapshot(next.value, {
        ...before.value,
        revision: before.value.revision + 1,
        updatedAt: next.value.updatedAt,
        libraryMetadata,
      }) ||
      !validateBookDocumentTransitionV3(before.value, next.value).ok
    ) {
      return failure(ctx, conflict('Library removal cannot change other Book fields'));
    }

    const activated = await sampled.value.activate(
      encoder.encode(JSON.stringify(next.value)),
      stillCurrent,
    );
    if (
      !isResult(activated) ||
      activated.operationId !== ctx.operationId ||
      (activated.ok && (
        activated.value?.activation !== 'applied' ||
        activated.value.path !== this.paths.v3BookPath(bookId, 'books')
      ))
    ) {
      return failure(ctx, createDomainError('partial', {
        message: 'Library removal activation could not be verified',
      }));
    }
    if (!activated.ok) return activated;
    return okResult(ctx.operationId, { revision: next.value.revision });
  }


  async writeBookWithColorProof(
    command: BookDocumentWrite,
    target: ColorNotePrecondition,
    context: OperationContext,
  ): Promise<Result<ColorNoteWriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);
    if (!isColorNotePrecondition(target)) {
      return failure(context, securityRejected('Invalid color target proof'));
    }

    const captured = {
      annotationId: target.annotationId,
      entryHash: target.entryHash,
    };
    const written = await this.writeValidatedBook(command, context, captured);
    if (!written.ok) return written;

    if (written.value.entryHash !== captured.entryHash || typeof written.value.noteHash !== 'string') {
      return failure(context, createDomainError('partial', {
        message: 'BookDocument written without the requested color proof',
      }));
    }
    return okResult(context.operationId, {
      ...written.value,
      entryHash: captured.entryHash,
      noteHash: written.value.noteHash,
    });
  }

  async writeBookWithNoteRename(
    command: BookDocumentWrite,
    proof: BookNoteRenameProof,
    context: OperationContext,
  ): Promise<Result<WriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    try {
      if (!proof || !Array.isArray(proof.paths) || !(proof.markerBytes instanceof Uint8Array) ||
        !(proof.targetBytes instanceof Uint8Array) || typeof proof.continued !== 'function') {
        return failure(context, securityRejected('Invalid G4 note rename evidence'));
      }

      const frozen: BookNoteRenameProof = {
        paths: [...proof.paths as BookNoteRenameProof['paths']],
        markerBytes: Uint8Array.from(proof.markerBytes),
        targetBytes: Uint8Array.from(proof.targetBytes),
        continued: proof.continued,
      };
      return await this.writeValidatedBook(command, context, undefined, frozen);
    } catch (cause) {
      return failure(context, invalid('G4 note rename evidence could not be captured', cause));
    }
  }

  private async writeValidatedBook(
    command: BookDocumentWrite,
    context: OperationContext,
    colorTarget?: ColorNotePrecondition,
    noteRename?: BookNoteRenameProof,
    explicitOwner?: object,
  ): Promise<Result<WriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const scopeContext = context;
    const ctx = { ...context };
    const commandError = validateBookDocumentWrite(command);
    if (commandError) return failure(ctx, commandError);

    let captured: BookDocumentWrite;
    try {
      captured = structuredClone(command);
    } catch (cause) {
      return failure(ctx, createDomainError('invalid-input', {
        message: 'BookDocument command could not be captured',
        cause,
      }));
    }

    const { bookId, precondition, payload, expectedDocument } = captured;
    if (ctx.bookId !== undefined && ctx.bookId !== bookId) {
      return failure(ctx, conflict('BookDocument context scope mismatch'));
    }
    if (noteRename && (precondition.kind !== 'update' || ctx.bookId !== bookId)) {
      return failure(ctx, securityRejected(
        'G4 note rename requires an already-canonical Book and exact book scope',
      ));
    }
    if (ctx.signal.aborted) return failure(ctx, createDomainError('cancelled'));

    const path = this.paths.v3BookPath(bookId, 'books');
    if (typeof path !== 'string') return failure(ctx, path);

    const valid = validateBookDocumentV3(payload);
    if (!valid.ok || valid.value.bookId !== bookId) {
      return failure(ctx, securityRejected(
        'invalid V3 book payload',
        valid.issues,
      ));
    }
    if (
      typeof this.paths.v3VaultPath(valid.value.source.path) !== 'string' ||
      typeof this.paths.v3VaultPath(valid.value.note.path) !== 'string'
    ) {
      return failure(ctx, securityRejected('invalid V3 book reference path'));
    }

    if (colorTarget) {
      const before = validateBookDocumentV3(expectedDocument);
      const { annotationId } = colorTarget;
      const selected = valid.value.annotations.find(item => item.annotationId === annotationId);
      const message = "Color proof only authorizes one consistent Book annotation's color";

      if (precondition.kind !== 'update' || !before.ok || selected?.projectionState !== 'consistent') {
        return failure(ctx, conflict(message));
      }
      if (
        !before.value.annotations.some(item => item.annotationId === annotationId && item.projectionState === 'consistent') ||
        before.value.tombstones?.some(item => item.annotationId === annotationId) ||
        !sameJsonSnapshot(valid.value, {
          ...before.value,
          revision: before.value.revision + 1,
          updatedAt: valid.value.updatedAt,
          annotations: before.value.annotations.map(item => item.annotationId === annotationId
            ? { ...item, color: selected.color, updatedAt: valid.value.updatedAt }
            : item),
        })
      ) {
        return failure(ctx, conflict(message));
      }
    }

    const lease = this.bookArtifactScopes.write(bookId, scopeContext, explicitOwner);
    if (!lease) {
      const error = conflict('Book artifact scope is unavailable');
      return failure(ctx, colorTarget ? markColorWriteNoActivation(error, 'before-dispatch') : error);
    }

    try {
      let ready = await this.ready(ctx);
      if (!ready.ok) return failure(ctx, ready.error);

      if (precondition.kind === 'create') {
        const state = await this.readState(bookId, ctx);
        if (!state.ok) return failure(ctx, state.error);

        const sourcePath = this.paths.v3VaultPath(valid.value.source.path);
        if (typeof sourcePath !== 'string') return failure(ctx, sourcePath);
        const source = await this.vault.read(sourcePath, ctx);
        if (!source.ok) return failure(ctx, source.error);

        let sourceHash: string;
        try {
          sourceHash = await sha256(source.value);
        } catch (cause) {
          return failure(ctx, invalid('source SHA-256 failed', cause));
        }
        if (
          source.value.byteLength !== valid.value.source.byteSize ||
          sourceHash !== valid.value.source.sha256.toLowerCase()
        ) {
          return failure(ctx, securityRejected('source bytes do not match V3 BookDocument'));
        }
        if (valid.value.revision !== 0) {
          return failure(ctx, conflict('initial V3 revision must be zero'));
        }
      }

      if (ready.value.schemaVersion === 1) {
        if (noteRename) {
          return failure(ctx, securityRejected('BookNotes rename requires formal workspace ownership'));
        }
        const current = await this.readBook(bookId, ctx);
        if (precondition.kind === 'create') {
          if (current.ok) return failure(ctx, conflict('Canonical Book is occupied'));
          if (current.error.code !== 'missing') return current;
        } else {
          if (!current.ok) return current;
          const previous = validateBookDocumentV3(current.value);
          if (
            !previous.ok ||
            expectedDocument == null ||
            !sameJsonSnapshot(previous.value, expectedDocument) ||
            previous.value.revision !== precondition.expectedRevision ||
            valid.value.revision !== previous.value.revision + 1 ||
            valid.value.note.path !== previous.value.note.path ||
            !validateBookDocumentTransitionV3(previous.value, valid.value).ok
          ) {
            return failure(ctx, conflict('Legacy Book changed or the proposed transition is invalid'));
          }
        }

        const promoted = await this.promoteLegacyOwnershipForWrite(ctx);
        if (!promoted.ok) return promoted;
        ready = await this.ready(ctx);
        if (!ready.ok) return ready;
      }

      if (precondition.kind === 'create' && ready.value.schemaVersion === 2) {
        const reserved = await this.reserveBookNoteOwnership(valid.value, ctx);
        if (!reserved.ok) return reserved;
      }
      // The owner stays active through publication and independent confirmation.
      return await this.putBookJson(ctx, path, valid.value, precondition, expectedDocument, lease.owner, colorTarget, noteRename);
    } finally {
      lease.end();
    }
  }

  async stageSource(
    input: SourceImport,
    context: OperationContext,
  ): Promise<Result<WriteReceipt>> {
    const contextError = operationContextError(context);
    if (contextError) return failure(context, contextError);

    const ctx: OperationContext = { ...context };
    const inputError = validateSourceImport(input);
    if (inputError) return failure(ctx, inputError);

    if (input.source.format !== 'epub') {
      return failure(ctx, createDomainError('unsupported', {
        message: 'G2 supports EPUB only',
      }));
    }

    const relativePath = input.source.relativePath;
    const path = this.paths.v3VaultPath(relativePath);
    if (
      !isStableId(input.source.sourceId) ||
      typeof path !== 'string' ||
      !/^library\/[^/]+\.epub$/.test(relativePath)
    ) {
      return failure(ctx, securityRejected('unsafe V3 EPUB source path'));
    }

    if (!input.bytes) {
      return failure(ctx, createDomainError('invalid-input', {
        message: 'EPUB source bytes are required',
      }));
    }
    if (ctx.signal.aborted) {
      return failure(ctx, createDomainError('cancelled'));
    }

    const decision = input.duplicateDecision;
    const recovery: OperationContext = {
      ...ctx,
      signal: new AbortController().signal,
    };
    const area = openFirstPublication(
      this.vault,
      { kind: 'epub-source', sourcePath: relativePath },
      ctx,
      input.bytes,
    );
    if ('code' in area) return failure(ctx, area);

    const stage = area.root;
    const staged = area.candidate;
    let activationDispatched = false;
    const uncertain = (message: string, cause?: unknown): Result<never> =>
      failure(ctx, createDomainError('partial', {
        message,
        userAction: 'resolve',
        cause: { cause, path, stage, staged, verifiedCommitted: false },
      }));

    let release: (() => void) | undefined;
    try {
      const guard = watchWorkspaceMarker(this.vault);
      release = guard.close;
      const ready = await this.ready(ctx);
      if (!ready.ok) return failure(ctx, ready.error);
      const marker = await this.vault.read(this.paths.V3_MARKER, ctx);
      if (!marker.ok) return failure(ctx, marker.error);
      const markerBytes = Uint8Array.from(marker.value);
      const observed = recoveryMarker(markerBytes);
      if (!observed || !sameJsonSnapshot(ready.value, observed)) {
        return failure(ctx, conflict('EPUB staging workspace changed'));
      }
      const writeScope = guard.bind(markerBytes, () => !this.recoveryMaintenance &&
        this.workspaceId === observed.workspaceId && this.ownershipVersion === observed.schemaVersion);

      const listing = await this.vault.list(`${this.paths.V3_ROOT}/library`, ctx);
      if (!listing.ok) return failure(ctx, listing.error);

      const invalidMember = listing.value.some((entry) =>
        entry.kind !== 'file' || !this.paths.pattern(/^library\/[^/]+\.epub$/).test(entry.path));
      if (invalidMember) return failure(ctx, securityRejected('unknown V3 library entry'));

      const exists = await this.vault.exists(path, ctx);
      if (!exists.ok) return failure(ctx, exists.error);
      if (exists.value) {
        return failure(ctx, conflict('canonical source already exists'));
      }

      const sha = await area.sha256();
      for (const entry of listing.value) {
        const existing = await this.vault.read(entry.path, ctx);
        if (!existing.ok) return failure(ctx, existing.error);
        const existingSha = await sha256(existing.value);
        if (existingSha === sha && decision !== 'separate-copy') {
          return failure(ctx, conflict(
            'duplicate source SHA requires an explicit import decision',
          ));
        }
      }

      const created = await area.create(markerBytes, writeScope);
      if (!created.ok) return failure(ctx, created.error);

      const stagingReady = await this.ready(ctx);
      if (!stagingReady.ok) return failure(ctx, stagingReady.error);

      const candidate = await area.readCandidate(ctx);
      if (!candidate.ok) return failure(ctx, candidate.error);
      if (!area.matches(candidate.value)) {
        return failure(ctx, invalid('EPUB staging readback mismatch'));
      }

      if (ctx.signal.aborted) {
        return failure(ctx, createDomainError('cancelled'));
      }
      const dispatch = await writeScope.check(ctx);
      if (!dispatch.ok) return dispatch;
      activationDispatched = true;
      const published = await area.publish();
      if (!published.ok) {
        return uncertain(
          'EPUB activation outcome is uncertain; active and staging retained',
          published.error,
        );
      }

      // After dispatch, verification does not use the view’s possibly cancelled signal.
      const recoveryReady = await this.ready(recovery);
      if (!recoveryReady.ok) {
        return uncertain(
          'EPUB activation workspace verification failed; active and staging retained',
          recoveryReady.error,
        );
      }

      const final = await this.vault.read(path, recovery);
      if (!final.ok || !area.matches(final.value)) {
        return uncertain(
          'EPUB activation readback failed; active and staging retained',
          final.ok ? 'byte mismatch' : final.error,
        );
      }

      const committedScope = await writeScope.check(recovery);
      if (!committedScope.ok) return uncertain('EPUB workspace changed after publication', committedScope.error);
      const cleanup = await area.settleVerified();
      if (!writeScope.current()) return uncertain('EPUB workspace changed during cleanup');
      return okResult(ctx.operationId, {
        path: relativePath,
        sha256: sha,
        byteSize: area.byteSize,
        ...cleanup,
      });
    } catch (cause) {
      if (activationDispatched) {
        return uncertain(
          'EPUB activation or verification threw; active and staging retained',
          cause,
        );
      }
      return failure(ctx, invalid(
        'EPUB source staging threw; activation was not dispatched',
        cause,
      ));
    } finally {
      release?.();
    }
  }
}

/** Snapshot identity is semantic JSON; formatting/key order must not invalidate an unchanged state. */
function sameJsonSnapshot(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (
    left === null || right === null ||
    typeof left !== 'object' || typeof right !== 'object'
  ) {
    return false;
  }

  if (Array.isArray(left)) {
    return Array.isArray(right) &&
      left.length === right.length &&
      (left as readonly JsonValue[]).every((part, index) => sameJsonSnapshot(part, (right as readonly JsonValue[])[index]));
  }
  if (Array.isArray(right)) return false;

  const leftObject = left as Readonly<Record<string, JsonValue>>;
  const rightObject = right as Readonly<Record<string, JsonValue>>;
  const leftKeys = Object.keys(leftObject);
  const rightKeys = Object.keys(rightObject);
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key) =>
      Object.prototype.hasOwnProperty.call(rightObject, key) &&
      sameJsonSnapshot(leftObject[key], rightObject[key]),
    );
}
