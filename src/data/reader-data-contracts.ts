import { physicalNoteRoot, internalArtifactNamespace, isInternalArtifactRoot, artifactRootForPath, isV3ManagedPath } from "./v3-paths";
import {
  epubImagePointFromLocator,
  invalidInput,
  isResult,
  errorResult,
  okResult,
  isErrorCode,
  isDomainError,
  isDomainUserAction,
  isAnnotationColor,
  isJsonObject,
  isJsonValue,
  isStableId,
  isSafeRelativePath,
  securityRejected,
  isPublicationFormat,
  validatePublicationSourceRef,
  validateEpubTextLocator,
  type TypedEpubTextLocator,
  type AnnotationColor,
  type AnnotationId,
  type BookId,
  type DomainError,
  type JsonObject,
  type OperationContext,
  type PublicationMetadata,
  type PublicationSourceRef,
  type Result,
} from "./contracts";

import { classifyReadingStateCopy, isJsonStagingRoot, V3_ROOT } from "./v3-paths";
import type { BackupProgressObserver } from "./backup-progress";
import type { SetLibraryMarkRequest, LibraryMarkUpdatedOutcome } from "./library-reading-marks";
import type { SetLibraryRemovalRequest, LibraryRemovalUpdatedOutcome } from "./library-removal";
import type { BookSourceTarget, RestoreBookSourceRequest, RestoreBookSourceOutcome } from "./library-source-recovery";
import type { RestoreMissingBookRecordsRequest, RestoreMissingBookRecordsOutcome } from "./library-source-recovery-service";
import type { DeleteRemovedBookRecordsRequest, DeletedRemovedBookRecords } from "./library-record-deletion";
import type { BookRecordImportBackup, BookRecordImportCandidate, BookRecordImportOutcome, BookRecordImportSelection } from "./library-record-import";
import { validateBookmarkV3, validateBookDocumentV3, validateReadingStateV3, type BookmarkV3, type BookDocumentV3, type ReadingStateV3 } from "./v3-models";

/**
 * G1 keeps data snapshots opaque. DATA schema fields are introduced by the
 * later WorkspaceStore/ReaderDataService implementation slices, not here.
 */
export type WorkspaceSnapshot = JsonObject;

export type WorkspaceIssueRule = "unknown-member" | "missing-member" | "duplicate-entry" | "invalid-document" | "identity-mismatch"
  | "source-mismatch" | "note-binding" | "unsafe-backlink" | "pending-proof" | "marker-present" | "unknown-schema" | "snapshot-changed";
export interface WorkspaceIssue {
  phase: "layout" | "inventory" | "recovery";
  /** Relative to the inspected root; never a host filesystem path. */
  path: string;
  kind: "file" | "folder" | "missing" | "unknown";
  rule: WorkspaceIssueRule;
  complete: boolean;
}
export type BackupProfile = "knowledge" | "workspace" | "full";
export interface BackupInventoryRequest {
  profile: BackupProfile;
  /** Omitted means the whole active workspace, not the whole Vault. */
  bookId?: BookId;
}
export interface BackupInventoryFile {
  /** Relative to the active V3 root; the future package uses this exact path. */
  path: string;
  kind: "source" | "note" | "workspace" | "state" | "marker" | "ownership" | "reading-stats";
  bytes: number;
  sha256: string;
}
export interface BackupInventoryIssue {
  path: string;
  rule: string;
  severity: "error" | "warning";
  bookId?: BookId;
}
export interface BackupInventory {
  workspaceId: string;
  profile: BackupProfile;
  bookId?: BookId;
  files: readonly BackupInventoryFile[];
  issues: readonly BackupInventoryIssue[];
  counts: {
    books: number; notes: number; states: number; sources: number;
    annotations: number; bookmarks: number; pendingAnnotations: number;
    pendingDeletions: number; finalizedDeletions: number;
  };
  /** Eligibility for this range only. No package, immutable snapshot, or restore has been created. */
  canPackage: boolean;
  /** Observation evidence, not a reservation, CAS token, or permission to use stale live bytes. */
  observationDigest: string;
}

export interface PreservationFile {
  /** Exact active-root relative path and raw-byte evidence from the user's inventory observation. */
  path: string;
  bytes: number;
  sha256: string;
  rules: readonly string[];
}
export interface PreservationRequest { files: readonly PreservationFile[] }
export interface PreservedBackupFindings {
  kind: "backup-findings-preserved";
  root: string;
  files: readonly (PreservationFile & { storedPath: string })[];
  reportSha256: string;
}

export interface BackupManifest {
  format: "ob-ebook-backup";
  formatVersion: 1;
  backupId: string;
  createdAt: string;
  workspaceId: string;
  profile: BackupProfile;
  dataModel: "ob-ebook-v3";
  sourceIncluded: boolean;
  files: BackupInventoryFile[];
}
export interface BackupPackageReport {
  root: string;
  manifest: BackupManifest;
  manifestSha256: string;
  /** Reparsed package contents, not a claim about the current live workspace or restore readiness. */
  inventory: BackupInventory;
}
export interface CreatedBackup extends BackupPackageReport {
  kind: "backup-created";
  bookId?: BookId;
}
export interface VerifiedBackup extends BackupPackageReport { kind: "backup-verified" }

/** One selected external file; read must return exactly length owned bytes, never a whole-file buffer. */
export interface BackupArchiveSource {
  readonly size: number;
  read(offset: number, length: number, context: OperationContext): Promise<Result<Uint8Array>>;
}
/** Runtime-only, single-use target. Host owns selection, overwrite consent and external-file lifecycle.
 * write resolves after consuming the chunk (no unbounded host queue). close flushes/closes and
 * returns fresh physical-file readback, not cached submitted bytes. abort settles outstanding I/O;
 * it must never delete a preexisting file. Core never chooses or interprets a native path.
 * If the host uses private temporary storage for a later system-share action, successful core
 * verification means prepared bytes only: that caller must not label them externally saved.
 */
export interface BackupArchiveTarget {
  write(chunk: Uint8Array, context: OperationContext): Promise<Result<void>>;
  close(context: OperationContext): Promise<Result<BackupArchiveSource>>;
  abort(): Promise<void>;
}
/** Integrity receipt for the supplied target, not proof of a subsequent host system-share handoff. */
export interface SavedBackupArchive {
  kind: "backup-archive-saved";
  /** Live capture request binding only; a historical manifest does not encode single-book scope. */
  bookId?: BookId;
  /** Explicit historical source only; never a live-save destination or a root inferred from backupId. */
  sourceRoot?: string;
  fileName: string;
  byteLength: number;
  manifest: BackupManifest;
  manifestSha256: string;
  inventory: BackupInventory;
}

export interface RestoreNewRequest {
  root: string;
  /** Binds explicit confirmation to the exact manifest observed in the preview. */
  manifestSha256: string;
  /** Host-owned runtime restriction only; never grants adoption, overwrite, or cleanup authority. */
  expectedWorkspaceId?: string;
}
/** Explicit confirmation of an independently verified stage, never a caller-selected active destination. */
export interface RestoreActivationRequest { root: string; manifestSha256: string; expectedWorkspaceId?: string }
export interface CompletedRestoreCleanupRequest { root: string; evidenceDigest: string }
export interface RestoreCleanupOutcome {
  status: "retired" | "retained";
  path: string;
  reason?: string;
}
export interface CompletedRestoreCleanupResult {
  kind: "restore-cleanup";
  root: string;
  cleanup: RestoreCleanupOutcome;
}
export interface ActivatedRestoreNew extends BackupPackageReport {
  kind: "restore-activated";
  root: string;
  stageRoot: string;
  /** Original operation location, not a claim that its process files still exist. */
  evidenceRoot: string;
  cleanup?: RestoreCleanupOutcome;
  /** Separate candidate retirement; its path is not the restore process-record root. */
  candidateCleanup?: RestoreCleanupOutcome;
  retainedEmptyRoot?: string;
  workspaceId: string;
  activated: true;
  identityPolicy: "preserve";
  locatorChecks: readonly RestoreLocatorCheck[];
}
export interface RestoreActivationRecord {
  root: string;
  status: "settled" | "pending" | "invalid";
  /** True only for a validated v3 intent at an incomplete reachable role prefix; never a replay lease. */
  continuable?: boolean;
  /** Read-only snapshot; only an explicit user action may submit it for cleanup. */
  cleanupRequest?: CompletedRestoreCleanupRequest;
  cleanupReason?: string;
  stageRoot?: string;
  workspaceId?: string;
}
export interface RestoreActivationInspection {
  kind: "restore-activation-inspection";
  /** Startup/initialization must refuse unresolved evidence; never silently adopt a target. */
  blocked: boolean;
  records: readonly RestoreActivationRecord[];
  /** Empty scaffolds have no recovery authority; listing grants no deletion permission. */
  emptyRoots?: readonly CompletedRestoreCleanupRequest[];
}
export interface RestoreLocatorCheck {
  bookId: BookId;
  kind: "annotation" | "bookmark" | "resume" | "source";
  id?: string;
  status: "exact" | "approximate" | "ambiguous" | "missing" | "source-missing" | "source-changed" | "unavailable";
}
export interface RestoreNewPreview extends BackupPackageReport {
  kind: "restore-preview";
  canStage: boolean;
  blockers: readonly string[];
  /** Canonical target of a future, separately authorized activation, not a write destination. */
  targetRoot: string;
}
export interface StagedRestoreNew extends BackupPackageReport {
  kind: "restore-staged";
  activated: false;
  /** Isolated report only; preserving identity in an empty target requires separate explicit activation. */
  identityPolicy: "pending";
  activationBlockers: readonly string[];
  locatorChecks: readonly RestoreLocatorCheck[];
}

export interface WorkspaceRecoveryCounts { books: number; notes: number; states: number; bookmarks: number }
export interface WorkspaceRecoveryCheckpoint {
  /** Absent means the legacy whole-root protocol; v2 binds a finite immutable five-role intent. */
  version?: 2;
  intentSha256?: string;
  operationId: string;
  mode: "original-marker" | "new-identity";
  targetWorkspaceId: string;
  stageRoot: string;
  retainedRoot: string;
  sourceDigest: string;
  targetDigest: string;
  phase: "staged" | "source-preserved" | "activated";
}
export type WorkspaceRecoveryRequest =
  | { mode: "original-marker"; markerBytes: Uint8Array; expectedWorkspaceId?: string }
  | { mode: "new-identity" }
  | { mode: "resume"; checkpoint: WorkspaceRecoveryCheckpoint };
export interface WorkspaceRecoveryPreview {
  previewId: string;
  mode: "original-marker" | "new-identity" | "resume";
  workspaceId: string;
  createdAt: string;
  counts: WorkspaceRecoveryCounts;
  blockers: WorkspaceIssue[];
  canCommit: boolean;
  /** Editable historical backlink IDs are conversion evidence, never an identity credential. */
  identityEvidence: { kind: "user-original" | "new-identity" | "checkpoint"; historicalWorkspaceIds: string[]; pinned: boolean };
  observation: "source-active" | "source-preserved" | "target-active" | "conflict";
  retainedRoot: string;
}
export interface WorkspaceRecoveryOutcome {
  /** Process retirement is separate from verified publication and the host checkpoint clear. */
  cleanup?: RestoreCleanupOutcome;
  kind: "workspace-recovered";
  mode: "original-marker" | "new-identity";
  workspaceId: string;
  retainedRoot: string;
  checkpoint: WorkspaceRecoveryCheckpoint;
}

export function workspaceIssueDetail(error: DomainError): WorkspaceIssue[] {
  const result: WorkspaceIssue[] = [];
  const cause = errorDetailField(error, 'cause');
  if (errorDetailField(cause, 'kind') !== 'workspace-issues') return result;

  const rawIssues = errorDetailField(cause, 'issues');
  if (!Array.isArray(rawIssues)) return result;

  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(rawIssues, 'length');
  } catch {
    return result;
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    return result;
  }

  const scanLength = Math.min(lengthDescriptor.value, 100);
  const validPhases = ['layout', 'inventory', 'recovery'] as const;
  const validKinds = ['file', 'folder', 'missing', 'unknown'] as const;
  const validRules = [
    'unknown-member',
    'missing-member',
    'duplicate-entry',
    'invalid-document',
    'identity-mismatch',
    'source-mismatch',
    'note-binding',
    'unsafe-backlink',
    'pending-proof',
    'marker-present',
    'unknown-schema',
    'snapshot-changed',
  ] as const;

  for (let index = 0; index < scanLength; index += 1) {
    let itemDescriptor: PropertyDescriptor | undefined;
    try {
      itemDescriptor = Object.getOwnPropertyDescriptor(rawIssues, String(index));
    } catch {
      continue;
    }
    if (
      itemDescriptor === undefined ||
      !('value' in itemDescriptor)
    ) {
      continue;
    }

    const item: unknown = itemDescriptor.value;
    const phase = errorDetailField(item, 'phase');
    const path = errorDetailField(item, 'path');
    const kind = errorDetailField(item, 'kind');
    const rule = errorDetailField(item, 'rule');
    const complete = errorDetailField(item, 'complete');

    if (
      typeof phase !== 'string' || !validPhases.includes(phase as (typeof validPhases)[number]) ||
      typeof path !== 'string' || path.length > 1024 || (path !== '.' && (!isSafeRelativePath(path) || path.includes(':'))) ||
      typeof kind !== 'string' || !validKinds.includes(kind as (typeof validKinds)[number]) ||
      typeof rule !== 'string' || !validRules.includes(rule as (typeof validRules)[number]) ||
      typeof complete !== 'boolean'
    ) {
      continue;
    }

    result.push({
      phase: phase as WorkspaceIssue['phase'],
      path,
      kind: kind as WorkspaceIssue['kind'],
      rule: rule as WorkspaceIssue['rule'],
      complete,
    });
  }

  return result;
}

export function workspaceRecoveryCheckpoint(
  value: unknown,
): WorkspaceRecoveryCheckpoint | undefined {
  const version = errorDetailField(value, 'version');
  const isV2 = version === 2;
  const commonKeys = [
    'operationId',
    'mode',
    'targetWorkspaceId',
    'stageRoot',
    'retainedRoot',
    'sourceDigest',
    'targetDigest',
    'phase',
  ];
  const expectedKeys = isV2 ? [...commonKeys, 'version', 'intentSha256'] : commonKeys;
  try {
    const prototype: unknown = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || (prototype !== Object.prototype && prototype !== null)
      || Reflect.ownKeys(value).length !== expectedKeys.length
      || Reflect.ownKeys(value).some(key => typeof key !== 'string' || !expectedKeys.includes(key))) return undefined;
    for (const key of expectedKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) return undefined;
    }
    const fields = Object.create(null) as Record<string, unknown>;
    for (const key of commonKeys) fields[key] = errorDetailField(value, key);
    const operationId = fields.operationId;
    const mode = fields.mode;
    const targetWorkspaceId = fields.targetWorkspaceId;
    const stageRoot = fields.stageRoot;
    const retainedRoot = fields.retainedRoot;
    const sourceDigest = fields.sourceDigest;
    const targetDigest = fields.targetDigest;
    const phase = fields.phase;

    if (
      typeof operationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(operationId) ||
      (mode !== 'original-marker' && mode !== 'new-identity') ||
      typeof targetWorkspaceId !== 'string' ||
      !isStableId(targetWorkspaceId) ||
      typeof stageRoot !== 'string' ||
      typeof retainedRoot !== 'string' ||
      typeof sourceDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(sourceDigest) ||
      typeof targetDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(targetDigest) ||
      sourceDigest === targetDigest ||
      (phase !== 'staged' && phase !== 'source-preserved' && phase !== 'activated')
    ) {
      return undefined;
    }

    if (!isV2) {
      if (
        stageRoot !== `ob-ebook-staging-${operationId}` ||
        retainedRoot !== `ob-ebook-staging-preserved-${operationId}`
      ) {
        return undefined;
      }

      return {
        operationId,
        mode,
        targetWorkspaceId,
        stageRoot,
        retainedRoot,
        sourceDigest,
        targetDigest,
        phase,
      };
    }

    const intentSha256 = errorDetailField(value, 'intentSha256');
    if (
      !isInternalArtifactRoot(stageRoot) ||
      stageRoot !== `${internalArtifactNamespace(stageRoot)}/ob-ebook-staging-${operationId}` ||
      retainedRoot !== `${internalArtifactNamespace(stageRoot)}/retained-${operationId}` ||
      typeof intentSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(intentSha256)
    ) return undefined;

    return {
      operationId,
      mode,
      targetWorkspaceId,
      stageRoot,
      retainedRoot,
      sourceDigest,
      targetDigest,
      phase,
      version: 2,
      intentSha256,
    };
  } catch { return undefined; }
}

export function validateWorkspaceRecoveryCheckpoint(value: unknown): DomainError | null {
  return workspaceRecoveryCheckpoint(value) === undefined
    ? securityRejected('invalid workspace recovery checkpoint')
    : null;
}

export function isWorkspaceRecoveryCheckpoint(
  value: unknown,
): value is WorkspaceRecoveryCheckpoint {
  return workspaceRecoveryCheckpoint(value) !== undefined;
}

export function workspaceRecoveryFailureDetail(
  error: DomainError,
): { kind: 'workspace-issues'; issues: WorkspaceIssue[] } | undefined {
  const issues = workspaceIssueDetail(error);
  return issues.length === 0 ? undefined : { kind: 'workspace-issues', issues };
}

export type BookSummary = JsonObject;
export type BookSnapshot = JsonObject;
export type BookIndex = readonly BookSummary[];
export type BookDocumentSnapshot = JsonObject;
export type ReadingStateSnapshot = ReadingStateV3;

export const READING_STATE_COPY_PATH_LIMIT = 32;
export const READING_STATE_COPY_GROUP_LIMIT = 32;

/** Names only: bookId is derived from the filename, not the uninspected content. */
export interface ReadingStateCopyGroup {
  bookId: BookId;
  canonicalPath: string;
  copyPaths: readonly string[];
  total: number;
  truncated: boolean;
}
export interface ReadingStateCopiesSnapshot {
  workspaceId: string;
  copies: readonly ReadingStateCopyGroup[];
  /** Total number of copy files, including omitted groups and paths. */
  total: number;
  truncated: boolean;
}
export interface ReadingStateCopyProtectionDetail extends ReadingStateCopyGroup {
  kind: "reading-state-copy-protection";
  workspaceId: string;
  reason: "canonical-missing" | "canonical-invalid";
  originalError: DomainError;
}

export function validateReadingStateCopiesSnapshot(value: unknown): DomainError | null {
  if (!isJsonObject(value) || !onlyFields(value, ['workspaceId', 'copies', 'total', 'truncated'])
    || !isStableId(value.workspaceId) || !Array.isArray(value.copies) || value.copies.length > READING_STATE_COPY_GROUP_LIMIT
    || !Number.isSafeInteger(value.total) || (value.total as number) < 0 || typeof value.truncated !== 'boolean') {
    return securityRejected('invalid reading-state copies snapshot');
  }

  let summedTotal = 0;
  let hasTruncatedGroup = false;
  let previousBookId: string | undefined;
  for (const copyValue of value.copies) {
    const group = readingStateCopyGroup(copyValue);
    if (!group || !isJsonObject(copyValue) || !onlyFields(copyValue, ['bookId', 'canonicalPath', 'copyPaths', 'total', 'truncated'])
      || (previousBookId !== undefined && previousBookId >= group.bookId)) {
      return securityRejected('invalid reading-state copy group');
    }
    previousBookId = group.bookId;

    summedTotal += group.total;
    hasTruncatedGroup ||= group.truncated;
  }

  if (
    summedTotal > (value.total as number) ||
    value.truncated !== (hasTruncatedGroup || summedTotal < (value.total as number)) ||
    ((value.total as number) > 0 && value.copies.length === 0)
  ) {
    return securityRejected("inconsistent reading-state copy counts");
  }

  return null;
}

export function captureReadingStateCopiesResult(
  value: unknown,
  operationId: string,
): Result<ReadingStateCopiesSnapshot> {
  const invalidResult = () =>
    errorResult<ReadingStateCopiesSnapshot>(operationId, securityRejected("invalid state copies query Result"));

  let sourceOperationId: unknown;
  let sourceOk: unknown;
  let sourceValue: unknown;
  let sourceError: unknown;

  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return invalidResult();
    }

    const envelopeDescriptors = Object.getOwnPropertyDescriptors(value);
    const envelopeDescriptorTable = envelopeDescriptors as unknown as Record<PropertyKey, PropertyDescriptor>;
    for (const key of Reflect.ownKeys(envelopeDescriptors)) {
      const descriptor = envelopeDescriptorTable[key];
      if (
        !descriptor ||
        Object.prototype.hasOwnProperty.call(descriptor, "get") ||
        Object.prototype.hasOwnProperty.call(descriptor, "set")
      ) {
        return invalidResult();
      }
    }

    const operationDescriptor = envelopeDescriptorTable.operationId;
    const okDescriptor = envelopeDescriptorTable.ok;
    if (
      !operationDescriptor ||
      !Object.prototype.hasOwnProperty.call(operationDescriptor, "value") ||
      !okDescriptor ||
      !Object.prototype.hasOwnProperty.call(okDescriptor, "value")
    ) {
      return invalidResult();
    }
    sourceOperationId = operationDescriptor.value;
    sourceOk = okDescriptor.value;
    if (typeof sourceOk !== "boolean") {
      return invalidResult();
    }

    if (sourceOk === false) {
      const errorDescriptor = envelopeDescriptorTable.error;
      if (!errorDescriptor || !Object.prototype.hasOwnProperty.call(errorDescriptor, "value")) {
        return invalidResult();
      }
      sourceError = errorDescriptor.value;
      if (typeof sourceError !== "object" || sourceError === null || Array.isArray(sourceError)) {
        return invalidResult();
      }

      const errorDescriptors = Object.getOwnPropertyDescriptors(sourceError);
      const errorDescriptorTable = errorDescriptors as unknown as Record<PropertyKey, PropertyDescriptor>;
      for (const key of Reflect.ownKeys(errorDescriptors)) {
        const descriptor = errorDescriptorTable[key];
        if (
          !descriptor ||
          Object.prototype.hasOwnProperty.call(descriptor, "get") ||
          Object.prototype.hasOwnProperty.call(descriptor, "set")
        ) {
          return invalidResult();
        }
      }

      const copiedError: Record<string, unknown> = {};
      for (const key of ["code", "retryable", "userAction", "message", "cause"] as const) {
        const descriptor = errorDescriptorTable[key];
        if (Object.prototype.hasOwnProperty.call(errorDescriptors, key)) {
          copiedError[key] = descriptor.value;
        }
      }

      const reconstructedEnvelope = {
        operationId: sourceOperationId,
        ok: false,
        error: copiedError,
      };
      if (!isResult(reconstructedEnvelope) || reconstructedEnvelope.ok) {
        return invalidResult();
      }
      return errorResult(operationId, reconstructedEnvelope.error);
    }

    const valueDescriptor = envelopeDescriptorTable.value;
    if (!valueDescriptor || !Object.prototype.hasOwnProperty.call(valueDescriptor, "value")) {
      return invalidResult();
    }
    sourceValue = valueDescriptor.value;

    const reconstructedEnvelope = {
      operationId: sourceOperationId,
      ok: true,
      value: undefined,
    };
    if (!isResult(reconstructedEnvelope) || !isJsonObject(sourceValue)) {
      return invalidResult();
    }
    const clonedValue = structuredClone(sourceValue);
    const validationError = validateReadingStateCopiesSnapshot(clonedValue);
    if (validationError) return errorResult(operationId, validationError);
    return okResult(operationId, clonedValue as unknown as ReadingStateCopiesSnapshot);
  } catch {
    return invalidResult();
  }
}

function readingStateCopyGroup(value: unknown): ReadingStateCopyGroup | undefined {
  const bookId = errorDetailField(value, 'bookId');
  const canonicalPath = errorDetailField(value, 'canonicalPath');
  const paths = errorDetailField(value, 'copyPaths');
  const total = errorDetailField(value, 'total');
  const truncated = errorDetailField(value, 'truncated');
  if (
    !isStableId(bookId) ||
    canonicalPath !== `workspace/states/${bookId}.json` ||
    !Array.isArray(paths) ||
    typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1 ||
    typeof truncated !== "boolean"
  ) {
    return undefined;
  }

  let length: unknown;
  try { length = Object.getOwnPropertyDescriptor(paths, 'length')?.value; } catch { return undefined; }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1
    || length > READING_STATE_COPY_PATH_LIMIT || length > total || truncated !== (total > length)) return undefined;

  const copyPaths: string[] = [];
  let previousPath: string | undefined;
  for (let index = 0; index < length; index += 1) {
    let pathDescriptor: PropertyDescriptor | undefined;
    try { pathDescriptor = Object.getOwnPropertyDescriptor(paths, String(index)); } catch { return undefined; }
    if (!pathDescriptor || !('value' in pathDescriptor)) return undefined;
    const path: unknown = pathDescriptor.value;
    if (typeof path !== 'string' || classifyReadingStateCopy(`${V3_ROOT}/${path}`, 'file')?.bookId !== bookId
      || (previousPath !== undefined && previousPath >= path)) {
      return undefined;
    }
    copyPaths[index] = path;
    previousPath = path;
  }

  return { bookId, canonicalPath, copyPaths, total, truncated };
}

export function readingStateCopyProtectionDetail(error: unknown): ReadingStateCopyProtectionDetail | undefined {
  const detail = errorDetailField(error, 'cause');
  const kind = errorDetailField(detail, 'kind');
  if (kind !== 'reading-state-copy-protection') return undefined;
  const group = readingStateCopyGroup(detail);
  const workspaceId = errorDetailField(detail, 'workspaceId');
  const reason = errorDetailField(detail, 'reason');
  const original = errorDetailField(detail, 'originalError');
  const code = errorDetailField(original, 'code');
  const retryable = errorDetailField(original, 'retryable');
  const userAction = errorDetailField(original, 'userAction');
  const message = errorDetailField(original, 'message');
  const cause = errorDetailField(original, 'cause');
  if (!group || !isStableId(workspaceId) || (reason !== 'canonical-missing' && reason !== 'canonical-invalid')
    || !isErrorCode(code) || typeof retryable !== 'boolean' || (userAction !== undefined && !isDomainUserAction(userAction))
    || (message !== undefined && typeof message !== 'string')
    || (reason === 'canonical-missing' ? code !== 'missing' || errorDetailField(error, 'code') !== 'conflict'
      : code !== 'security-rejected' || errorDetailField(error, 'code') !== code)) return undefined;

  const originalError: DomainError = { code, retryable };
  if (userAction !== undefined) originalError.userAction = userAction;
  if (message !== undefined) originalError.message = message;
  if (cause !== undefined) originalError.cause = cause;
  return { kind, workspaceId, ...group, reason, originalError };
}

/** Runtime-only commit evidence. A cleanup warning is not an uncertain save. */
export interface ReadingStateCommitOutcome {
  kind: "committed" | "committed-cleanup-pending";
  state: ReadingStateSnapshot;
  cleanupWarning?: DomainError;
}

export interface WorkspaceActivationFailureDetail {
  kind: "workspace-activation-incomplete";
  expectedWorkspaceId: string;
  stage: string;
  reservedRoot?: string;
}

function errorDetailField(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      return undefined;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

export function workspaceActivationFailureDetail(
  error: DomainError,
): WorkspaceActivationFailureDetail | undefined {
  const cause = error.cause;
  const kind = errorDetailField(cause, "kind");
  const expectedWorkspaceId = errorDetailField(cause, "expectedWorkspaceId");
  const stage = errorDetailField(cause, "stage");
  const reservedRoot = errorDetailField(cause, "reservedRoot");
  if (
    error.code !== "partial" || kind !== "workspace-activation-incomplete" ||
    !isStableId(expectedWorkspaceId) ||
    typeof stage !== "string" || !isJsonStagingRoot(stage) ||
    (reservedRoot !== undefined &&
      (typeof reservedRoot !== "string" ||
        (reservedRoot !== `${stage}/reserved-empty` &&
          !/^ob-ebook-empty-[0-9a-f-]{36}$/.test(reservedRoot))))
  ) {
    return undefined;
  }

  return {
    kind: "workspace-activation-incomplete",
    expectedWorkspaceId,
    stage,
    ...(typeof reservedRoot === "string" ? { reservedRoot } : {}),
  };
}

/** Store evidence only; the service must independently verify the complete proposed state and scope. */
export interface VerifiedReadingStateCommitDetail {
  kind: "verified-reading-state-commit";
  state: ReadingStateSnapshot;
  workspaceId: string;
  stage: string;
  backup: string;
}

export function verifiedReadingStateCommitDetail(
  error: DomainError,
): VerifiedReadingStateCommitDetail | undefined {
  if (error.code !== "partial") return undefined;
  const commit = errorDetailField(error.cause, "commit");
  if (
    !isJsonObject(commit) ||
    commit.kind !== "verified-reading-state-commit" ||
    !isStableId(commit.workspaceId) ||
    typeof commit.stage !== "string" ||
    typeof commit.backup !== "string" ||
    !validateReadingStateV3(commit.state).ok
  ) {
    return undefined;
  }

  // This detail records a verified state transition; it does not grant write authorization.
  return structuredClone(commit) as unknown as VerifiedReadingStateCommitDetail;
}

export interface ColorUpdatedOutcome {
  kind: "color-updated";
  bookId: BookId;
  annotationId: AnnotationId;
  revision: number;
  color: import("./contracts").AnnotationColor;
  /** Present as a group only for a verified single-target color commit. */
  book?: BookDocumentV3;
  entryHash?: string;
  noteHash?: string;
}

export interface NoteUpdatedOutcome {
  kind: "note-updated";
  bookId: BookId;
  annotationId: AnnotationId;
  revision: number;
  entryHash: string;
}

export interface NoteRemovedOutcome {
  kind: "note-removed";
  bookId: BookId;
  annotationId: AnnotationId;
  revision: number;
  entryHash: string;
}

export interface AnnotationRemovedOutcome {
  kind: "annotation-removed";
  bookId: BookId;
  annotationId: AnnotationId;
  revision: number;
  mode: "without-note" | "with-note" | "recovered";
}

export interface AnnotationCreatedOutcome {
  kind: "annotation-created";
  bookId: BookId;
  annotationId: AnnotationId;
  revision: number;
  entryHash: string;
  reused: boolean;
  placement?: BookNotePlacementV3;
}

export interface BookmarkAddedOutcome {
  /** No annotation identity; optional-never preserves generic outcome readers without inventing one. */
  annotationId?: never;
  kind: "bookmark-added";
  bookId: BookId;
  bookmarkId: string;
  revision: number;
  bookmark: BookmarkV3;
  reused: boolean;
  book: BookDocumentV3;
}

export interface BookmarkRemovedOutcome {
  annotationId?: never;
  kind: "bookmark-removed";
  bookId: BookId;
  bookmarkId: string;
  revision: number;
  book: BookDocumentV3;
}

/** Read-only confirmation of the exact frozen mutation's resulting full snapshot, not a generic partial-to-success conversion. */
export interface BookmarkMutationObservation {
  kind: "bookmark-mutation-observed";
  operation: "add-bookmark" | "remove-bookmark";
  bookId: BookId;
  bookmarkId: string;
  book: BookDocumentV3;
}

export type DataOutcome = (ColorUpdatedOutcome | NoteUpdatedOutcome | NoteRemovedOutcome | AnnotationRemovedOutcome | AnnotationCreatedOutcome | BookmarkAddedOutcome | BookmarkRemovedOutcome) & {
  /** The knowledge commit is verified; this warning never authorizes replaying it. */
  cleanupWarning?: DomainError;
};

export type ReconcileDiagnosticKind =
  | "recovered-pending" | "pending-missing-projection" | "detached" | "orphan"
  | "duplicate-conflict" | "projection-conflict" | "recovered-delete" | "delete-conflict"
  | "state-missing" | "note-missing" | "source-missing" | "source-changed";

export interface ReconcileDiagnostic {
  kind: ReconcileDiagnosticKind;
  annotationId?: AnnotationId;
}

export interface ReconcileReport {
  kind: "reconciled";
  bookId: BookId;
  diagnostics: readonly ReconcileDiagnostic[];
  cleanupWarning?: DomainError;
}

export type WriteReceipt = JsonObject;

/** Runtime-only semantic projection; it contains no Markdown grammar or offsets. */
export interface MarkdownUnit {
  annotationId: AnnotationId;
  entryHash: string;
  excerpt?: string;
  /** null/omitted means there is no attached user note. */
  noteMarkdown?: string | null;
}

/** Exact observed inputs; never a write precondition, mutation clock, or recovery authority. */
export interface ProjectionCoverageV1 extends JsonObject {
  kind: "book-notes-v1";
  bookId: BookId;
  workspaceId: string;
  notePath: string;
  bookHash: string;
  noteHash: string;
}

export function isProjectionCoverageV1(value: unknown): value is ProjectionCoverageV1 {
  if (
    !isJsonObject(value) || Object.keys(value).length !== 6 ||
    !onlyFields(value, ['kind', 'bookId', 'workspaceId', 'notePath', 'bookHash', 'noteHash'])
  ) {
    return false;
  }

  if (
    value.kind !== "book-notes-v1" ||
    !isNoteUuid(value.bookId) ||
    !isStableId(value.workspaceId) ||
    typeof value.notePath !== "string" ||
    physicalNoteRoot(value.notePath) === undefined ||
    !isSafeRelativePath(value.notePath) || value.notePath.includes(":") ||
    !isEntryHash(value.bookHash) || !isEntryHash(value.noteHash)
  ) {
    return false;
  }

  return true;
}

export function sameProjectionCoverage(left: unknown, right: unknown): boolean {
  if (!isProjectionCoverageV1(left) || !isProjectionCoverageV1(right)) return false;
  return (
    left.bookId === right.bookId &&
    left.workspaceId === right.workspaceId &&
    left.notePath === right.notePath &&
    left.bookHash === right.bookHash &&
    left.noteHash === right.noteHash
  );
}

/** Runtime-only normalized view of an existing owned Markdown file. */
export interface MarkdownAggregate {
  bookId: BookId;
  units: readonly MarkdownUnit[];
  coverage?: ProjectionCoverageV1;
}

/** Observed read projection, never a persisted annotation or a repair instruction. */
export interface ReaderAnnotationProjection {
  annotationId: AnnotationId;
  state: "consistent" | "pending" | "detached" | "orphan" | "duplicate" | "tombstoned";
  color?: AnnotationColor;
  locator?: TypedEpubTextLocator;
  sectionPath?: readonly string[];
  /** Readable fields and entryHash come only from a unique current Markdown unit. */
  excerpt?: string;
  noteMarkdown?: string | null;
  entryHash?: string;
}

export interface ReaderBookProjection {
  book: BookSnapshot;
  entries: readonly ReaderAnnotationProjection[];
  markdownStatus: "available" | "missing";
  diagnostics: readonly ReconcileDiagnostic[];
  coverage?: ProjectionCoverageV1;
}

export function validateReaderBookProjection(value: unknown): DomainError | null {
  const invalid = (): DomainError => securityRejected("invalid reader book projection");
  const invalidEntry = (): DomainError => securityRejected("invalid annotation read projection");
  const invalidDiagnostic = (): DomainError => securityRejected("invalid projection diagnostic");

  if (
    !isJsonObject(value) ||
    !onlyFields(value, ['book', 'entries', 'markdownStatus', 'diagnostics', 'coverage']) ||
    !validateBookDocumentV3(value.book).ok || !Array.isArray(value.entries)
  ) return invalid();

  if (value.coverage !== undefined) {
    const coverage = value.coverage;
    const book = value.book as JsonObject;
    if (!isProjectionCoverageV1(coverage) || value.markdownStatus !== 'available'
      || coverage.bookId !== book.bookId
      || coverage.notePath !== `${physicalNoteRoot(coverage.notePath)}/${(book.note as JsonObject).path as string}`) {
      return invalid();
    }
  }
  if ((value.markdownStatus !== 'available' && value.markdownStatus !== 'missing') || !Array.isArray(value.diagnostics)) {
    return invalid();
  }

  const seenAnnotationIds = new Set<string>();
  for (const entry of value.entries) {
    if (
      !isJsonObject(entry) ||
      !onlyFields(entry, [
        "annotationId",
        "state",
        "color",
        "locator",
        "sectionPath",
        "excerpt",
        "noteMarkdown",
        "entryHash",
      ]) ||
      !isStableId(entry.annotationId) || seenAnnotationIds.has(entry.annotationId) ||
      !['consistent', 'pending', 'detached', 'orphan', 'duplicate', 'tombstoned'].includes(entry.state as string) ||
      (entry.color !== undefined && !isAnnotationColor(entry.color)) ||
      (entry.locator !== undefined && !validateEpubTextLocator(entry.locator).ok) ||
      (entry.sectionPath !== undefined && (!Array.isArray(entry.sectionPath) || entry.sectionPath.some(part => typeof part !== 'string'))) ||
      (entry.excerpt !== undefined && typeof entry.excerpt !== 'string') ||
      (entry.noteMarkdown !== undefined && entry.noteMarkdown !== null && typeof entry.noteMarkdown !== 'string') ||
      (entry.entryHash !== undefined && !isEntryHash(entry.entryHash))
    ) return invalidEntry();
    seenAnnotationIds.add(entry.annotationId);
  }

  const diagnosticKinds = [
    "recovered-pending",
    "pending-missing-projection",
    "detached",
    "orphan",
    "duplicate-conflict",
    "projection-conflict",
    "recovered-delete",
    "delete-conflict",
    "state-missing",
    "note-missing",
    "source-missing",
    "source-changed",
  ];
  for (const diagnostic of value.diagnostics) {
    if (
      !isJsonObject(diagnostic) ||
      !onlyFields(diagnostic, ["kind", "annotationId"]) ||
      !diagnosticKinds.includes(diagnostic.kind as string) ||
      (diagnostic.annotationId !== undefined && !isStableId(diagnostic.annotationId))
    ) {
      return invalidDiagnostic();
    }
  }

  return null;
}

export interface BookNotePlacementV3 {
  kind: "source-order" | "safe-append";
  reason?: "source-unavailable" | "unproved-position" | "unsettled-projection" | "custom-order" | "free-content";
}
export function validateBookNotePlacementV3(value: unknown): boolean {
  if (
    !isJsonObject(value) ||
    !onlyFields(value, ["kind", "reason"])
  ) {
    return false;
  }

  if (value.kind === "source-order") {
    return value.reason === undefined;
  }
  if (value.kind !== "safe-append") {
    return false;
  }
  return [
    "source-unavailable",
    "unproved-position",
    "unsettled-projection",
    "custom-order",
    "free-content",
  ].includes(value.reason as string);
}

/** Runtime-only result of a targeted semantic patch. */
export interface MarkdownPatchReceipt {
  bookId: BookId;
  annotationId: AnnotationId;
  operation: "create-unit" | "set-note" | "remove-note" | "remove-unit";
  /** null is valid only for create-unit; update/removal receipts require the old hash. */
  previousEntryHash: string | null;
  entryHash: string | null;
  removed: boolean;
  placement?: BookNotePlacementV3;
}

export interface SetColorIntent {
  kind: "set-color";
  bookId: BookId;
  annotationId: AnnotationId;
  color: import("./contracts").AnnotationColor;
  expectedRevision: number;
  /** A digest of the complete observed Book, paired with the target Markdown entry hash. */
  expectedBookHash?: string;
  expectedEntryHash?: string;
}

export interface SetNoteIntent {
  kind: "set-note" | "edit-note";
  bookId: BookId;
  annotationId: AnnotationId;
  expectedEntryHash: string;
  userMarkdown: string;
  noteHeading?: NoteHeadingV3;
}

export interface RemoveNoteIntent {
  kind: "remove-note";
  bookId: BookId;
  annotationId: AnnotationId;
  expectedEntryHash: string;
}

export interface RemoveHighlightIntent {
  kind: "remove-highlight";
  bookId: BookId;
  annotationId: AnnotationId;
  expectedEntryHash: string;
  /** Pins the painted selector when the Reader skips its pre-delete query. */
  expectedBookHash?: string;
}

export interface RemoveHighlightAndNoteIntent {
  kind: "remove-highlight-and-note";
  bookId: BookId;
  annotationId: AnnotationId;
  expectedEntryHash: string;
  /** Pins the full click-time Book observation when available. */
  expectedBookHash?: string;
  confirmed: true;
}

export const DEFAULT_HIGHLIGHT_COLOR: AnnotationColor = 'yellow';

/** Runtime JSON identity from the loaded book, not proof that raw source bytes are unchanged. */
export interface CreateHighlightIntent {
  kind: "create-highlight";
  bookId: BookId;
  annotationId: AnnotationId;
  expectedRevision: number;
  expectedSource: { path: string; sha256: string; byteSize: number };
  locator: TypedEpubTextLocator;
  sectionPath: readonly string[];
  color?: AnnotationColor;
}

/** Freeze the complete bookmark once (including createdAt) and retain it across uncertain outcomes. */
export interface AddBookmarkIntent {
  kind: "add-bookmark";
  bookId: BookId;
  bookmark: BookmarkV3;
  expectedDocument: BookDocumentV3;
}

export interface RemoveBookmarkIntent {
  kind: "remove-bookmark";
  bookId: BookId;
  bookmarkId: string;
  expectedDocument: BookDocumentV3;
}

export type G3ReaderIntent = SetColorIntent | SetNoteIntent | RemoveNoteIntent
  | RemoveHighlightIntent | RemoveHighlightAndNoteIntent | CreateHighlightIntent | AddBookmarkIntent | RemoveBookmarkIntent;

export interface NewBookInput {
  source: PublicationSourceRef;
  metadata: PublicationMetadata;
}

/** P1 accepts only an explicitly selected, already published canonical backup package. */
export type AssetImportReadingStatePolicy = "reset" | "from-backup";
export type AssetImportSavedPosition = "available" | "not-saved";
export interface AssetImportRequest {
  root: string;
  bookId: BookId;
  /** Omitted means legacy P1 reset. Whole missing-book recovery explicitly requests from-backup. */
  readingStatePolicy?: AssetImportReadingStatePolicy;
}
/** Empty selects current-workspace records; optional bookId narrows discovery, never grants authority. */
export interface AssetImportOriginalOperationsRequest { bookId?: BookId }
export interface AssetImportOriginalOperation {
  operationRoot: string;
  bookId: BookId;
  readingStatePolicy: AssetImportReadingStatePolicy;
  responsibility: "pending" | "published";
}
export type ExistingAssetImportAction = "restore-source" | "return-to-library" | "restore-source-and-return";
export interface AssetImportPlan extends AssetImportRequest {
  /** Existing-book import only places the original and/or returns it to the shelf. */
  existingBookAction?: ExistingAssetImportAction;
  /** Exact existing-book prestate, independent of other selected books in this batch. */
  existingBookSha256?: string;
  readingRecordsDiffer?: true;
  /** Same registered Book; opens a separate read-only preview, never authorizes a write. */
  canReviewReadingRecords?: true;
  /** The registered local EPUB slot was verified vacant. Independent of the package's sourceMissing. */
  existingOriginalMissing?: true;
  /** At most 32 matching current-workspace records. Discovery grants no continuation authority. */
  originalOperations?: readonly AssetImportOriginalOperation[];
  /** Only from-backup reports whether the selected backup saved a legal resume. */
  savedPosition?: AssetImportSavedPosition;
  /** Source binding stays fixed when prior books in the batch change the target observation. */
  manifestSha256: string;
  status: "new" | "reuse" | "existing" | "candidate";
  /** Latest instance-local one-shot confirmation, bound to exact source/target observation. */
  token: string;
  sourceMissing: boolean;
  association: "proven" | "unproven";
  reasons: readonly string[];
}
export interface AssetImportCatalog {
  root: string;
  manifestSha256: string;
  profile: "workspace" | "full";
  sourceWorkspaceId: string;
  books: readonly { bookId: BookId; title: string; hasNote: boolean }[];
}
export interface AssetImportCommitRequest extends AssetImportRequest { token: string }
export interface AssetImportOutcome {
  kind: "asset-import";
  existingBookAction?: ExistingAssetImportAction;
  readingRecordsDiffer?: true;
  sourceStagingRetained?: true;
  readingStatePolicy?: AssetImportReadingStatePolicy;
  savedPosition?: AssetImportSavedPosition;
  originalOperations?: readonly AssetImportOriginalOperation[];
  bookId: BookId;
  status: "published" | "existing" | "candidate";
  sourceMissing: boolean;
  association: "proven" | "unproven";
  reasons: readonly string[];
  operationRoot?: string;
  /** Data is independently confirmed; this never authorizes replay of its initial state. */
  receiptPending?: true;
  cleanup?: import("./asset-import").AssetImportCleanupOutcome;
}

export interface AssetImportContinuationRequest {
  operationRoot: string;
  bookId: BookId;
  /** Fresh live source or canonical backup, checked against the original manifest; never returned publicly. */
  sourceRoot?: string;
}
export interface AssetImportContinuationCommitRequest {
  operationRoot: string;
  bookId: BookId;
  previewId: string;
}
export interface AssetImportContinuationPreview {
  operationRoot: string;
  bookId: BookId;
  previewId: string;
  readingStatePolicy: AssetImportReadingStatePolicy;
  status: "continue" | "settle" | "source-required";
  publishedRoles: readonly import("./adapter-contracts").AssetImportPublicationRole[];
  remainingRoles: readonly import("./adapter-contracts").AssetImportPublicationRole[];
  sourceMissing: boolean;
  savedPosition?: AssetImportSavedPosition;
}

/** G2 import accepts raw bytes and a display name, never a host file object. */
export interface EpubImportInput {
  bytes: Uint8Array;
  fileName: string;
  duplicateDecision?: "separate-copy";
  /** A user selected verified bytes in Not imported. Loose matches may remain in place; this never bypasses a Book or attempt claim. */
  allowLooseSourceMatch?: true;
  /** A fresh, explicitly selected preview; never inferred from source SHA. */
  resumeImport?: { attemptId: string; token: string };
}

export interface ImportPreview {
  attemptId: string;
  bookId: BookId;
  title: string;
  sha256: string;
  byteSize: number;
  token: string;
  status: "pending" | "published" | "blocked";
  needsSource: boolean;
  issue?: string;
}

/** Names are interruption evidence, never authority to read, promote, or discard retained JSON bytes. */
export interface JsonReplacementRecord extends JsonObject {
  bookId: BookId;
  kind: "books" | "states";
  canonicalPath: string;
  backupPath: string;
  candidatePath: string;
  reason: "canonical-missing";
}

export interface JsonReplacementInventory extends JsonObject {
  workspaceId: string;
  replacements: readonly JsonReplacementRecord[];
}

export interface ImportInventory {
  imports: readonly ImportPreview[];
  /** Unknown/foreign records stay untouched and are not resume authority. */
  issues: readonly { path: string; reason: string }[];
}

export interface PrepareImportRequest {
  book: BookDocumentSnapshot;
  duplicateDecision?: "separate-copy";
  /** Normal uploads allocate readable, vacant names while sealing a new-format intent. */
  allocateReadablePaths?: true;
}

export interface ResumeImportRequest {
  attemptId: string;
  token: string;
  /** The caller reselects the original source; no orphan/stage adoption by hash. */
  bytes: Uint8Array;
  /** Per-dispatch choice, deliberately not persisted in the original checkpoint. */
  allowLooseSourceMatch?: true;
}

export type EpubImportOutcome =
  | { kind: "imported"; bookId: BookId; book: BookDocumentSnapshot; settlementPending?: true }
  | { kind: "duplicate-source"; existingBookIds: readonly BookId[] }
  | { kind: "interrupted-import"; imports: readonly ImportPreview[] };

/** Commands are intentionally opaque until the DATA write contracts are frozen. */
export interface ReaderDataCommand {
  kind: string;
  bookId: BookId;
  annotationId?: AnnotationId;
  payload: JsonObject;
}

export type ReadingNavigationReason = "page" | "scroll-stable" | "toc" | "search" | "highlight" | "backlink" | "return" | "bookmark";

/** Runtime intent only: qualified semantic navigation, never a layout/close-derived position. */
export type ReadingStatePatchPayload = JsonObject & {
  expectedRevision?: number;
  expectedSnapshot?: ReadingStateSnapshot;
  existingRevisionPrecondition?: RevisionPrecondition;
  expectedSource: JsonObject & { path: string; sha256: string; byteSize: number };
  reason: ReadingNavigationReason;
  resume: JsonObject & { locator: TypedEpubTextLocator; progress?: number; deviceId?: string };
  portableView?: JsonObject & { readingMode?: "paged" | "scroll" };
  lastOpenedAt?: string;
};

/** Keep the existing opaque envelope so older callers fail closed at runtime. */
export interface ReadingStatePatch {
  payload: JsonObject;
}

function validateReadingStateSource(
  value: unknown,
): DomainError | null {
  return (
    isJsonObject(value) &&
    onlyFields(value, ['path', 'sha256', 'byteSize']) &&
    isSafeRelativePath(value.path) &&
    /^library\/[^/:]+\.epub$/.test(value.path) &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-fA-F]{64}$/.test(value.sha256) &&
    Number.isSafeInteger(value.byteSize) &&
    (value.byteSize as number) >= 0
  ) ? null : invalidInput('invalid loaded source JSON identity');
}

export function validateReadingStatePatch(value: unknown): DomainError | null {
  if (!isJsonObject(value) || !onlyFields(value, ['payload']) || !isJsonObject(value.payload)) {
    return invalidInput('invalid reading-state patch envelope');
  }

  const payload = value.payload;
  if (
    !onlyFields(payload, [
      'expectedRevision',
      'expectedSnapshot',
      'existingRevisionPrecondition',
      'expectedSource',
      'reason',
      'resume',
      'portableView',
      'lastOpenedAt',
    ]) ||
    typeof payload.reason !== 'string' ||
    ![
      'page',
      'scroll-stable',
      'toc',
      'search',
      'highlight',
      'backlink',
      'return',
      'bookmark',
    ].includes(payload.reason) ||
    !isJsonObject(payload.resume) ||
    !onlyFields(payload.resume, ['locator', 'progress', 'deviceId'])
  ) {
    return invalidInput('reading state requires a qualified navigation and typed semantic locator');
  }

  const resume = payload.resume;
  if (!validateEpubTextLocator(resume.locator, true).ok) {
    return invalidInput('reading state requires a qualified navigation and typed semantic locator');
  }

  const hasExpectedRevision = Object.prototype.hasOwnProperty.call(payload, 'expectedRevision');
  const hasExistingRevisionPrecondition = Object.prototype.hasOwnProperty.call(
    payload,
    'existingRevisionPrecondition',
  );
  if (hasExpectedRevision === hasExistingRevisionPrecondition) {
    return invalidInput('reading state requires one explicit revision precondition');
  }

  if (
    hasExpectedRevision &&
    (typeof payload.expectedRevision !== 'number' ||
      !Number.isSafeInteger(payload.expectedRevision) ||
      payload.expectedRevision < 0)
  ) {
    return invalidInput('reading state requires one explicit revision precondition');
  }

  const existingRevisionPrecondition = payload.existingRevisionPrecondition;
  if (hasExistingRevisionPrecondition) {
    if (
      !isJsonObject(existingRevisionPrecondition) ||
      validateRevisionPrecondition(existingRevisionPrecondition) !== null ||
      !onlyFields(existingRevisionPrecondition, existingRevisionPrecondition.kind === 'create' ? ['kind'] : ['kind', 'expectedRevision'])
    ) {
      return invalidInput('reading state requires one explicit revision precondition');
    }
  }

  if (payload.expectedSnapshot !== undefined) {
    const snapshot = validateReadingStateV3(payload.expectedSnapshot);
    const confirmedRevision = payload.expectedRevision ?? (isJsonObject(existingRevisionPrecondition) ? existingRevisionPrecondition.expectedRevision : undefined);
    if (!snapshot.ok || snapshot.value.revision !== confirmedRevision) {
      return invalidInput('invalid confirmed reading-state snapshot');
    }
  }

  const sourceError = validateReadingStateSource(payload.expectedSource);
  if (sourceError) return sourceError;

  const typed = resume.locator as unknown as TypedEpubTextLocator;
  const image = epubImagePointFromLocator(typed.payload);
  if (image && image.sourceSha256 !== (payload.expectedSource as { sha256: string }).sha256.toLowerCase()) {
    return invalidInput('image position does not match the captured reading-state source');
  }
  const { locator: _locator, ...resumeFields } = resume;
  const state = {
    kind: 'ob-ebook-reading-state',
    schemaVersion: 1,
    bookId: 'patch-validation',
    revision: 0,
    resume: {
      ...resumeFields,
      locator: { kind: 'epub-text', ...typed.payload },
      updatedAt: '2000-01-01T00:00:00.000Z',
    },
    ...(payload.portableView !== undefined ? { portableView: payload.portableView } : {}),
    ...(payload.lastOpenedAt !== undefined ? { lastOpenedAt: payload.lastOpenedAt } : {}),
  };
  const validatedState = validateReadingStateV3(state);
  if (validatedState.ok) return null;
  return invalidInput('invalid reading-state navigation fields', validatedState.issues);
}

export type RevisionPrecondition =
  | { kind: "create" }
  | { kind: "update"; expectedRevision: number };

export type EntryHashPrecondition =
  | { kind: "create" }
  | { kind: "update"; expectedEntryHash: string };

export interface BookDocumentWrite {
  bookId: BookId;
  precondition: RevisionPrecondition;
  payload: JsonObject;
  /** Runtime-only construction snapshot: required for updates, absent for creates. */
  expectedDocument?: BookDocumentSnapshot;
}

export interface ColorNotePrecondition {
  annotationId: AnnotationId;
  entryHash: string;
}

export type ColorNoteWriteReceipt = WriteReceipt & { entryHash: string; noteHash: string };

// A provider error code alone never proves a Book was not activated. Runtime
// evidence is attached only by the store that owns dispatch and restoration.
const colorWriteNoActivationProofs = new WeakMap<
  DomainError,
  'before-dispatch' | 'verified-restored'
>();

export function markColorWriteNoActivation(
  error: DomainError,
  proof: 'before-dispatch' | 'verified-restored',
): DomainError {
  const markedError = { ...error };
  colorWriteNoActivationProofs.set(markedError, proof);
  return markedError;
}

export function isProvenColorWriteNotActivated(error: DomainError): boolean {
  return colorWriteNoActivationProofs.has(error);
}

export function isColorNotePrecondition(value: unknown): value is ColorNotePrecondition {
  return (
    isJsonObject(value) &&
    onlyFields(value, ['annotationId', 'entryHash']) &&
    isNoteUuid(value.annotationId) &&
    isEntryHash(value.entryHash)
  );
}

export interface ReadingStateWrite {
  bookId: BookId;
  precondition: RevisionPrecondition;
  payload: JsonObject;
  /** Optional only for G2's initial empty state before BookDocument creation. */
  expectedSource?: { path: string; sha256: string; byteSize: number };
  /** Runtime-only update evidence: the exact semantic state used to construct the next payload. */
  expectedState?: ReadingStateSnapshot;
}

export interface SourceImport {
  source: PublicationSourceRef;
  metadata: PublicationMetadata;
  /** G2 accepts supplied EPUB bytes; legacy callers without bytes cannot stage a source. */
  bytes?: Uint8Array;
  /** Only the user's explicit separate-copy choice bypasses duplicate-SHA rejection. */
  duplicateDecision?: "separate-copy";
}

export interface MarkdownPatchCommand {
  bookId: BookId;
  annotationId?: AnnotationId;
  precondition: EntryHashPrecondition;
  payload: JsonObject;
}

export type NoteHeadingV3 = "Note" | "Заметка" | "笔记";
export type NoteEolV3 = "\n" | "\r\n" | "\r";

/** Retained Annotation.createdAt only; a valid UTC shape must also round-trip exactly. */
export function isAnnotationCreatedAtV3(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  ) {
    return false;
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return false;

  const canonical = new Date(timestamp).toISOString();
  return value === canonical || value === canonical.replace(/\.000Z$/, 'Z');
}

/** Application-only creation payload; no Markdown body fields are persisted in JSON roots. */
export type CreateMarkdownUnitPayload = JsonObject & {
  operation: "create-unit";
  excerpt: string;
  /** Frozen annotation creation time, never writer time or a device-local timestamp. */
  annotationCreatedAt: string;
  noteMarkdown?: string;
  noteHeading?: NoteHeadingV3;
  /** Single-line display snapshots, escaped by the writer; never identity or order keys. */
  bookTitle?: string;
  chapterTitle?: string;
  eol?: NoteEolV3;
  /** Runtime-only precondition: observed file absence must not become first-file initialization. */
  requireExistingFile?: boolean;
};

export interface CreateMarkdownUnitCommand extends MarkdownPatchCommand {
  annotationId: AnnotationId;
  precondition: { kind: "create" };
  payload: CreateMarkdownUnitPayload;
}

export interface DirectNotification {
  bookId: BookId;
  payload: JsonObject;
}

/** Same-service verified commit invalidation only; consumers must reload the canonical state. */
export interface ReadingStateCommittedNotification {
  bookId: BookId;
  revision: number;
}

export type Unsubscribe = () => void;

/** Application-owned volatile work. A ticket is admission, never a persisted-success receipt. */
export interface BufferedReaderWriteSuperseded {
  kind: "superseded";
  bookId: BookId;
  sequence: number;
  supersededBy: number;
}
export type BufferedReaderWriteOutcome = DataOutcome | ReadingStateCommitOutcome | BufferedReaderWriteSuperseded;
export type BufferedHighlightAction = { kind: "set-color"; color: AnnotationColor } | { kind: "remove-highlight" };
export interface BufferedReaderWriteTicket {
  bookId: BookId;
  sequence: number;
  completion: Promise<Result<BufferedReaderWriteOutcome>>;
  /** Reserve an action on this exact highlight ticket, before any later flush watermark. */
  highlightAction?: (action: BufferedHighlightAction, entryHash: string | undefined,
    context: OperationContext) => Promise<Result<DataOutcome>>;
}
export interface PendingReaderWrite {
  bookId: BookId;
  sequence: number;
  kind: "create-highlight" | "set-color" | "reading-state";
  phase: "pending" | "saving" | "failed";
  error?: DomainError;
}
export interface ReaderWriteFlushOutcome {
  kind: "reader-writes-flushed";
  /** The accepted watermark frozen at invocation, not work admitted while awaiting it. */
  throughSequence: number;
  /** A scoped flush never claims that failed knowledge or its input was saved. */
  scope?: "reading-state";
  remainingWrites?: readonly PendingReaderWrite[];
}

export interface RestoreContinuationPreview extends RestoreActivationRequest {
  kind: "restore-continuation-preview";
  previewId: string;
  operationId: string;
  workspaceId: string;
  intentSha256: string;
  prefix: number;
  total: number;
  complete: boolean;
  observationDigest: string;
}

export interface ReaderDataService {
  readonly workspaceRoot?: string;
  /** Synchronous claim after host draft/session guards. Refuses accepted work and fences new admissions; host must dispose this runtime immediately. */
  retireForWorkspaceChange?(context: OperationContext): Result<void>;
  /** Explicit independent book intentions; does not manufacture a reading-state navigation. */
  setLibraryMark?(request: SetLibraryMarkRequest, context: OperationContext): Promise<Result<LibraryMarkUpdatedOutcome>>;
  /** Reversible Library presentation change. Never unregisters a Book or mutates its assets. */
  setLibraryRemoval?(request: SetLibraryRemovalRequest, context: OperationContext): Promise<Result<LibraryRemovalUpdatedOutcome>>;
  /** Hand off only the removed Book's verified records to Obsidian's native deletion dialog; no EPUB or backup I/O. */
  deleteRemovedBookRecords?(request: DeleteRemovedBookRecordsRequest, context: OperationContext, hostStillCurrent?: () => boolean): Promise<Result<DeletedRemovedBookRecords>>;
  /** Restore only the registered EPUB on a host with proven no-replace copy semantics; never restore Book, State or notes. */
  restoreBookSource?(request: RestoreBookSourceRequest, context: OperationContext): Promise<Result<RestoreBookSourceOutcome>>;
  /** Read-only exact Vault path for a removed book's verified original EPUB. */
  resolveRemovedBookSource?(target: BookSourceTarget, context: OperationContext): Promise<Result<string>>;
  /** Explicitly restore only the registered EPUB from an existing verified backup. */
  restoreBookSourceFromBackup?(target: BookSourceTarget, context: OperationContext): Promise<Result<RestoreBookSourceOutcome>>;
  /** Fill only provably vacant Note/State slots. Never writes Book, EPUB, or membership. */
  restoreMissingBookRecords?(request: RestoreMissingBookRecordsRequest, context: OperationContext): Promise<Result<RestoreMissingBookRecordsOutcome>>;
  /** Read-only folder choices and matching record preview, with a per-candidate single-use authorization. */
  listBookRecordImportBackups?(target: BookSourceTarget, context: OperationContext): Promise<Result<readonly BookRecordImportBackup[]>>;
  previewBookRecordImport?(target: BookSourceTarget, selection: BookRecordImportSelection, context: OperationContext): Promise<Result<readonly BookRecordImportCandidate[]>>;
  /** Import into a pristine existing Book without replacing the EPUB or creating another Book. */
  commitBookRecordImport?(target: BookSourceTarget, token: string, context: OperationContext, hostStillCurrent?: (canonicalNotePath?: string) => boolean): Promise<Result<BookRecordImportOutcome>>;
  /** Replace the complete reading record after confirmation with a distinct, single-use replacement authorization. */
  commitBookRecordReplacement?(target: BookSourceTarget, token: string, context: OperationContext, hostStillCurrent?: (canonicalNotePath?: string) => boolean): Promise<Result<BookRecordImportOutcome>>;
  bufferMutation?(command: ReaderDataCommand, context: OperationContext): Result<BufferedReaderWriteTicket>;
  bufferReadingState?(bookId: BookId, patch: ReadingStatePatch, context: OperationContext): Result<BufferedReaderWriteTicket>;
  flushPendingWrites?(context: OperationContext, bookId?: BookId, scope?: "all" | "reading-state"): Promise<Result<ReaderWriteFlushOutcome>>;
  pendingWrites?(bookId?: BookId): readonly PendingReaderWrite[];
  /** An admitted same-book action can outlive its original buffered ticket. Use flush for its result. */
  hasPendingHighlightActions?(bookId: BookId): boolean;
  /** Read-only, synchronous observation of recorded unowned Book uncertainty, not in-flight work or settlement authority. */
  hasUnsettledBookResponsibility?(bookId: BookId): boolean;
  subscribePendingWrites?(listener: (writes: readonly PendingReaderWrite[]) => void): Unsubscribe;
  /** Explicit discard of undispatched/failed volatile work only; never undoes a dispatched write. */
  discardPendingWrite?(bookId: BookId, sequence: number, context: OperationContext): Result<void>;
  /** Explicitly resume this application's retained failed creation, never an unknown pending asset. */
  retryPendingHighlight?(bookId: BookId, sequence: number, context: OperationContext): Promise<Result<DataOutcome>>;
  /** Resume only this application's retained frozen failed state ticket, never a freshly rebased external draft. */
  retryPendingReadingState?(bookId: BookId, sequence: number, context: OperationContext): Promise<Result<ReadingStateCommitOutcome>>;
  /** Explicit application lifetime activation after successful initialization; never reader/view scoped. */
  startExternalFileEvents?(context: OperationContext): Result<Unsubscribe>;
  /** Synchronous, idempotent cancellation of application listeners and pending event work. */
  dispose?(): void;
  initialize(context: OperationContext): Promise<Result<WorkspaceSnapshot>>;
  /** Explicit user creation only; a nonempty or already-pinned workspace is never adopted. */
  initializeEmptyWorkspace?(context: OperationContext): Promise<Result<WorkspaceSnapshot>>;
  /** Fresh read-only preview of the original interrupted initialization; never mints an identity. */
  previewWorkspaceInitializationContinuation?(root: string, context: OperationContext): Promise<Result<JsonObject>>;
  /** Explicit continuation of the matching preview on the same inactive application. */
  continueWorkspaceInitialization?(previewId: string, context: OperationContext): Promise<Result<JsonObject>>;
  /** Read-only validation; a pinned book-scoped call checks fresh identity, not whole-library health. */
  validateWorkspace?(context: OperationContext, expectedWorkspaceId?: string): Promise<Result<WorkspaceSnapshot>>;
  /** Read-only startup/inspection: no workspace creation or ownership promotion. */
  validateExistingWorkspace?(context: OperationContext, expectedWorkspaceId?: string): Promise<Result<WorkspaceSnapshot>>;
  prepareWorkspaceRecovery?(request: WorkspaceRecoveryRequest, context: OperationContext): Promise<Result<WorkspaceRecoveryPreview>>;
  stageWorkspaceRecovery?(previewId: string, context: OperationContext): Promise<Result<WorkspaceRecoveryCheckpoint>>;
  /** Caller must durably persist/read back this checkpoint before dispatch; no automatic activation. */
  activateWorkspaceRecovery?(checkpoint: WorkspaceRecoveryCheckpoint, context: OperationContext): Promise<Result<WorkspaceRecoveryOutcome>>;
  /** Caller has independently confirmed the persisted recovery checkpoint is absent. Never publishes. */
  finishWorkspaceRecovery?(checkpoint: WorkspaceRecoveryCheckpoint, context: OperationContext): Promise<Result<WorkspaceRecoveryOutcome>>;
  saveReadingStateWithOutcome?(bookId: BookId, patch: ReadingStatePatch, context: OperationContext): Promise<Result<ReadingStateCommitOutcome>>;
  queryReadingStateCopies?(context: OperationContext): Promise<Result<ReadingStateCopiesSnapshot>>;
  listBooks(context: OperationContext): Promise<Result<ReadonlyArray<BookSummary>>>;
  /** Exact formal Vault source path; null means unmanaged. Incomplete/ambiguous scans fail closed. */
  resolveBookIdBySourcePath?(sourcePath: string, context: OperationContext): Promise<Result<BookId | null>>;
  inspectBookAssets?(request: AssetImportRequest, context: OperationContext): Promise<Result<AssetImportPlan>>;
  importBookAssets?(request: AssetImportCommitRequest, context: OperationContext): Promise<Result<AssetImportOutcome>>;
  /** Bounded source-independent namespace discovery only; fresh explicit preview is still required. */
  listOriginalBookAssetImports?(request: AssetImportOriginalOperationsRequest, context: OperationContext): Promise<Result<readonly AssetImportOriginalOperation[]>>;
  previewBookAssetImport?(request: AssetImportContinuationRequest, context: OperationContext): Promise<Result<AssetImportContinuationPreview>>;
  continueBookAssetImport?(request: AssetImportContinuationCommitRequest, context: OperationContext): Promise<Result<AssetImportOutcome>>;
  settleBookAssetImport?(request: AssetImportContinuationCommitRequest, context: OperationContext): Promise<Result<AssetImportOutcome>>;
  /** Explicit internal completed-process inspection; discovery grants no deletion authority. */
  listCompletedAssetImportCleanup?(context: OperationContext): Promise<Result<readonly import("./asset-import").AssetImportCleanupCandidate[]>>;
  previewCompletedAssetImportCleanup?(root: string, context: OperationContext): Promise<Result<import("./asset-import").AssetImportCleanupPreview>>;
  /** Single-use preview pins original objects across confirmation. Never publishes book assets. */
  cleanupCompletedAssetImport?(previewId: string, context: OperationContext): Promise<Result<import("./asset-import").AssetImportCleanupOutcome>>;
  queryImports?(context: OperationContext): Promise<Result<ImportInventory>>;
  queryJsonReplacements?(context: OperationContext): Promise<Result<JsonReplacementInventory>>;
  /** Complete read-only inspection, not a captured backup or permission to use live bytes later. */
  inspectBackup?(request: BackupInventoryRequest, context: OperationContext): Promise<Result<BackupInventory>>;
  /** Each invocation creates a new package; never overwrites or prunes an older backup. */
  createBackup?(request: BackupInventoryRequest, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<CreatedBackup>>;
  /** Direct external ZIP; no intermediate Vault package. Holds maintenance through source/readback checks. */
  saveBackupArchive?(request: BackupInventoryRequest, target: BackupArchiveTarget, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<SavedBackupArchive>>;
  /** Explicit selected raw evidence, not a restorable backup; requires a current inspection on this service. */
  preserveBackupFindings?(request: PreservationRequest, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<PreservedBackupFindings>>;
  /** Package-only read authority: does not require an initialized, healthy, or even existing active workspace. */
  verifyBackup?(root: string, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<VerifiedBackup>>;
  previewRestoreNew?(root: string, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<RestoreNewPreview>>;
  /** Confirmation is bound to the preview manifest; never activates or replaces a workspace. */
  stageRestoreNew?(request: RestoreNewRequest, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<StagedRestoreNew>>;
  /** Stage-only independent readback, including source/locator diagnostics when supported. */
  verifyStagedRestoreNew?(root: string, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<StagedRestoreNew>>;
  /** Explicit empty-target commit only; maintenance admission must exclude a pinned/running workspace. */
  activateStagedRestoreNew?(request: RestoreActivationRequest, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<ActivatedRestoreNew>>;
  /** Explicit post-interruption readback and receipt settlement only; never copies or repairs active members. */
  settleRestoreActivation?(request: RestoreActivationRequest, context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<ActivatedRestoreNew>>;
  previewRestoreActivationContinuation?(request: RestoreActivationRequest, context: OperationContext): Promise<Result<RestoreContinuationPreview>>;
  /** Publishes only after a fresh preview and explicit confirmation; settlement never calls this. */
  continueRestoreActivation?(previewId: string, context: OperationContext, onProgress?: BackupProgressObserver, expectedWorkspaceId?: string): Promise<Result<ActivatedRestoreNew>>;
  importBook(input: EpubImportInput, context: OperationContext): Promise<Result<EpubImportOutcome>>;
  loadBook(bookId: BookId, context: OperationContext): Promise<Result<BookSnapshot>>;
  /** Summary consumers read current Markdown without requesting a notification coverage proof. */
  queryBook?(bookId: BookId, context: OperationContext, purpose?: 'summary'): Promise<Result<ReaderBookProjection>>;
  /** No writes or rebase. An intervening full-document/source change remains unconfirmed. */
  confirmBookmarkMutation?(intent: AddBookmarkIntent | RemoveBookmarkIntent, context: OperationContext): Promise<Result<BookmarkMutationObservation>>;
  subscribeBook?(bookId: BookId, listener: (notification: DirectNotification) => void, context: OperationContext): Result<Unsubscribe>;
  /** Lightweight application events: no Markdown/Vault watch, no initial I/O, no external-sync guarantee. */
  subscribeReadingStateCommits?(listener: (notification: ReadingStateCommittedNotification) => void, context: OperationContext): Result<Unsubscribe>;
  loadReadingState(bookId: BookId, context: OperationContext): Promise<Result<ReadingStateSnapshot>>;
  apply(command: ReaderDataCommand, context: OperationContext): Promise<Result<DataOutcome>>;
  saveReadingState(
    bookId: BookId,
    patch: ReadingStatePatch,
    context: OperationContext,
  ): Promise<Result<ReadingStateSnapshot>>;
  reconcile(bookId: BookId, context: OperationContext): Promise<Result<ReconcileReport>>;
}

/** Runtime-only read authority; notePath is the physical, validated active Vault path. */
export interface BookNoteBinding {
  bookId: BookId;
  workspaceId: string;
  notePath: string;
}

export function validateBookNoteBinding(value: unknown): DomainError | null {
  if (
    !isJsonObject(value) ||
    !onlyFields(value, ['bookId', 'workspaceId', 'notePath']) ||
    !isStableId(value.bookId) ||
    !isStableId(value.workspaceId) ||
    !isSafeRelativePath(value.notePath) ||
    value.notePath.includes(':')
  ) {
    return securityRejected('invalid read-only BookNotes binding');
  }

  const root = physicalNoteRoot(value.notePath);
  if (
    root === undefined ||
    artifactRootForPath(root) ||
    (isV3ManagedPath(root) && root.split('/', 1)[0] !== V3_ROOT)
  ) {
    return securityRejected('invalid read-only BookNotes binding');
  }

  // This validates only the DTO path binding. Callers must separately verify the live library, markers, and ownership.
  return null;
}

export interface WorkspaceStore {
  /** Required for a mark update that writes a Book working copy; read-only/no-op needs no scope. */
  readonly artifacts?: import("./workspace-artifacts").WorkspaceArtifactOperations;
  readonly workspaceRoot?: string;
  /** Only after independent readback of the cleared setup locator and its confirmed binding. */
  finishWorkspaceInitialization?(locator: { root: string; operationId: string; workspaceId: string }, context: OperationContext): Promise<Result<JsonObject>>;
  /** Optional for older/G2 implementations. Never initializes or repairs storage.
   * The read-only sample is scoped to one refresh and never authorizes a write. */
  readBookNoteBinding?(bookId: BookId, context: OperationContext,
    sample?: (book: BookDocumentV3, markdown?: Uint8Array) => void): Promise<Result<BookNoteBinding>>;
  /** Foreground Book/Note publication only. True means a schema-1 marker was promoted. */
  promoteLegacyOwnershipForWrite?(context: OperationContext, expectedMarkerSha256?: string): Promise<Result<boolean>>;
  /** Owned bytes for one read-only semantic observation. Null selects the legacy read protocol, never a write grant. */
  readEmbeddedNoteSnapshot?(bookId: BookId, context: OperationContext, phase: "sample" | "verify"): Promise<Result<{
    binding: BookNoteBinding; book: BookDocumentV3; markdown: Uint8Array;
  } | null>>;
  /** The complete Book sampled during both schema-2 ownership checks. No write authority. */
  readPairedNoteOwner?(bookId: BookId, context: OperationContext): Promise<Result<{
    binding: BookNoteBinding; book: BookDocumentV3;
  } | null>>;
  /** Candidate from a paired claim or the moved note header; Book and event evidence still gate publication. */
  readBookNoteRenameOwner?(path: string, context: OperationContext, destinationPath?: string): Promise<Result<BookId | null>>;
  /** G4 alone can advance a Book note reference and both exact ownership slots. */
  writeBookWithNoteRename?(command: BookDocumentWrite, proof: import("./book-note-rename").BookNoteRenameProof, context: OperationContext): Promise<Result<WriteReceipt>>;
  /** One color-only Book replacement with target Markdown proof, never a Markdown write. */
  writeBookWithColorProof?(command: BookDocumentWrite, target: ColorNotePrecondition, context: OperationContext): Promise<Result<ColorNoteWriteReceipt>>;
  /** null means the host/schema cannot enter the optimized protocol; no active write was attempted. */
  commitOrdinaryHighlight?(change: import("./highlight-transaction").OrdinaryHighlightChange,
    plan: import("./highlight-transaction").OrdinaryHighlightPlanner, context: OperationContext): Promise<Result<import("./highlight-transaction").OrdinaryHighlightCommit | null>>;
  /** Discover a same-book transaction, including phases not represented by pending rows. */
  outstandingBookHighlight?(bookId: BookId, context: OperationContext): Promise<Result<{
    kind: "create" | "remove"; annotationId: string;
  } | null>>;
  /** Inspect a same-target durable checkpoint. Explicit reconcile may settle a proved completed
   * Markdown phase with a conditional Book-only write. Never replays Markdown or adopts cleanup authority. */
  inspectOrdinaryHighlight?(book: BookDocumentV3, kind: import("./highlight-transaction").OrdinaryHighlightKind,
    annotationId: string, context: OperationContext, settleFinalBook?: true | "terminal-only"): Promise<Result<"pending-markdown" | "finalizable" | "finalized" | null>>;
  /** Runtime-only ownership across one business and its explicitly verified continuation.
   * Use the issued context, when provided, for that business's writes. */
  beginBookWorkingCopyScope?(bookId: BookId, context: OperationContext, owner?: object): { owner: object; context?: OperationContext; end(): void } | undefined;
  retireBookWorkingCopies?(bookId: BookId, expectedDocument: JsonObject, context: OperationContext, owner?: object): Promise<Result<WriteReceipt>>;
  validateOrInitialize(context: OperationContext, requireEmpty?: boolean): Promise<Result<WorkspaceSnapshot>>;
  /** Read-only fresh snapshot of one persisted init; never creates a replacement identity. */
  previewWorkspaceInitializationContinuation?(root: string, context: OperationContext): Promise<Result<JsonObject>>;
  /** One explicit use of the instance-bound previewId. Not an automatic startup retry or settlement. */
  continueWorkspaceInitialization?(previewId: string, context: OperationContext): Promise<Result<JsonObject>>;
  /** Pinned book-scoped calls validate fresh identity; unscoped calls inspect the full workspace. */
  validateWorkspace?(context: OperationContext, expectedWorkspaceId?: string): Promise<Result<WorkspaceSnapshot>>;
  /** Host startup/inspection uses read-only admission. Omitted mode is legacy formal admission. */
  validateExistingWorkspace?(context: OperationContext, expectedWorkspaceId?: string, mode?: "read-only"): Promise<Result<WorkspaceSnapshot>>;
  prepareWorkspaceRecovery?(request: WorkspaceRecoveryRequest, context: OperationContext): Promise<Result<WorkspaceRecoveryPreview>>;
  stageWorkspaceRecovery?(previewId: string, context: OperationContext): Promise<Result<WorkspaceRecoveryCheckpoint>>;
  /** Caller must durably persist/read back this checkpoint before dispatch; no automatic activation. */
  activateWorkspaceRecovery?(checkpoint: WorkspaceRecoveryCheckpoint, context: OperationContext): Promise<Result<WorkspaceRecoveryOutcome>>;
  /** Caller has independently confirmed the persisted recovery checkpoint is absent. Never publishes. */
  finishWorkspaceRecovery?(checkpoint: WorkspaceRecoveryCheckpoint, context: OperationContext): Promise<Result<WorkspaceRecoveryOutcome>>;
  queryReadingStateCopies?(context: OperationContext): Promise<Result<ReadingStateCopiesSnapshot>>;
  scanBookDocuments(context: OperationContext): Promise<Result<BookIndex>>;
  /** Unlike the presentation scan, never skips invalid documents when proving source ownership.
   * `portable` also rejects case- or normalization-equivalent claims, even on a case-sensitive host. */
  resolveBookIdBySourcePath?(sourcePath: string, context: OperationContext, comparison?: "portable", exclusiveNote?: { bookId: BookId; notePath: string }): Promise<Result<BookId | null>>;
  readBook(bookId: BookId, context: OperationContext): Promise<Result<BookDocumentSnapshot>>;
  writeBook(command: BookDocumentWrite, context: OperationContext): Promise<Result<WriteReceipt>>;
  /** Only the Library marker, on one captured canonical Book; no replacement or fallback. */
  writeLibraryRemoval?(command: BookDocumentWrite, workspaceId: string, isCurrent: () => boolean, context: OperationContext,
    returning?: import("./adapter-contracts").LibraryReturnWitness): Promise<Result<WriteReceipt>>;
  readState(bookId: BookId, context: OperationContext): Promise<Result<ReadingStateSnapshot>>;
  writeState(command: ReadingStateWrite, context: OperationContext): Promise<Result<WriteReceipt>>;
  stageSource(input: SourceImport, context: OperationContext): Promise<Result<WriteReceipt>>;
  /** Import-only durable intent; optional for older test/contract implementations. */
  prepareImport?(request: PrepareImportRequest, context: OperationContext): Promise<Result<ImportPreview>>;
  inspectBookAssets?(request: AssetImportRequest, context: OperationContext): Promise<Result<AssetImportPlan>>;
  importBookAssets?(request: AssetImportCommitRequest, context: OperationContext, reuse?: import("./asset-import").AssetImportReuse): Promise<Result<AssetImportOutcome>>;
  /** Bounded source-independent namespace discovery only; fresh explicit preview is still required. */
  listOriginalBookAssetImports?(request: AssetImportOriginalOperationsRequest, context: OperationContext): Promise<Result<readonly AssetImportOriginalOperation[]>>;
  previewBookAssetImport?(request: AssetImportContinuationRequest, context: OperationContext): Promise<Result<AssetImportContinuationPreview>>;
  continueBookAssetImport?(request: AssetImportContinuationCommitRequest, context: OperationContext): Promise<Result<AssetImportOutcome>>;
  settleBookAssetImport?(request: AssetImportContinuationCommitRequest, context: OperationContext): Promise<Result<AssetImportOutcome>>;
  /** Explicit internal completed-process inspection; discovery grants no deletion authority. */
  listCompletedAssetImportCleanup?(context: OperationContext): Promise<Result<readonly import("./asset-import").AssetImportCleanupCandidate[]>>;
  previewCompletedAssetImportCleanup?(root: string, context: OperationContext): Promise<Result<import("./asset-import").AssetImportCleanupPreview>>;
  /** Single-use preview pins original objects across confirmation. Never publishes book assets. */
  cleanupCompletedAssetImport?(previewId: string, context: OperationContext): Promise<Result<import("./asset-import").AssetImportCleanupOutcome>>;
  queryImports?(context: OperationContext): Promise<Result<ImportInventory>>;
  queryJsonReplacements?(context: OperationContext): Promise<Result<JsonReplacementInventory>>;
  /** Complete read-only inspection, not a captured backup or permission to use live bytes later. */
  inspectBackup?(request: BackupInventoryRequest, context: OperationContext): Promise<Result<BackupInventory>>;
  resumeImport?(request: ResumeImportRequest, context: OperationContext): Promise<Result<EpubImportOutcome>>;
}

export interface BookNoteMutationObservation {
  readonly binding: BookNoteBinding;
  readonly book: BookDocumentV3;
  readonly aggregate: MarkdownAggregate;
}

export interface BookNotes {
  load(bookId: BookId, context: OperationContext): Promise<Result<MarkdownAggregate>>;
  /** Internal mutation reads do not generate optional display/notification coverage. */
  loadForMutation?(bookId: BookId, context: OperationContext): Promise<Result<MarkdownAggregate>>;
  /** One fresh, read-only observation of the same owning Book and Markdown. Null means legacy/inapplicable, not missing. */
  loadMutationObservation?(bookId: BookId, context: OperationContext): Promise<Result<BookNoteMutationObservation | null>>;
  /** A previously missing paired note can only be observed jointly after the patch has been dispatched. */
  loadPairedReadback?(bookId: BookId, context: OperationContext): Promise<Result<BookNoteMutationObservation | null>>;
  /** Pure byte planning for one ordinary existing-file highlight change; never dispatches a write. */
  planOrdinaryHighlightPatch?(command: MarkdownPatchCommand, pending: BookDocumentV3, binding: BookNoteBinding,
    beforeNote: Uint8Array, context: OperationContext): Promise<Result<import("./highlight-transaction").PlannedOrdinaryHighlightPatch>>;
  /** One owned create cohort, one conditional note activation, individual exact receipts. */
  patchCreateBatch?(commands: readonly CreateMarkdownUnitCommand[], context: OperationContext): Promise<Result<readonly MarkdownPatchReceipt[]>>;
  /** Coalesce refresh work across the complete G3 transaction, never revoke external invalidation. */
  beginMutation?(bookId: BookId, context?: OperationContext, owner?: object): Unsubscribe;
  /** Retire note recovery artifacts only after the surrounding G3 business commit is verified. */
  finishMutation?(bookId: BookId, context: OperationContext, owner?: object): Promise<Result<void>>;
  patch(command: MarkdownPatchCommand, context: OperationContext): Promise<Result<MarkdownPatchReceipt>>;
  subscribe(bookId: BookId, listener: (notification: DirectNotification) => void): Unsubscribe;
}

const RECONCILE_DIAGNOSTICS: readonly ReconcileDiagnosticKind[] = [
  'recovered-pending',
  'pending-missing-projection',
  'detached',
  'orphan',
  'duplicate-conflict',
  'projection-conflict',
  'recovered-delete',
  'delete-conflict',
  'state-missing',
  'note-missing',
  'source-missing',
  'source-changed',
];

/** Duplicates are structurally legal here so reconciliation can report them without guessing. */
export function validateMarkdownAggregate(value: unknown): DomainError | null {
  if (
    !isJsonObject(value) ||
    !onlyFields(value, ['bookId', 'units', 'coverage']) ||
    !isNoteUuid(value.bookId) ||
    (value.coverage !== undefined && (!isProjectionCoverageV1(value.coverage) || value.coverage.bookId !== value.bookId)) ||
    !Array.isArray(value.units)
  ) {
    return securityRejected('invalid semantic Markdown aggregate');
  }

  for (const unit of value.units) {
    if (
      !isJsonObject(unit) ||
      !onlyFields(unit, ['annotationId', 'entryHash', 'excerpt', 'noteMarkdown']) ||
      !isNoteUuid(unit.annotationId) ||
      !isEntryHash(unit.entryHash) ||
      (unit.excerpt !== undefined && typeof unit.excerpt !== 'string') ||
      (unit.noteMarkdown !== undefined &&
        unit.noteMarkdown !== null &&
        typeof unit.noteMarkdown !== 'string')
    ) {
      return securityRejected('invalid semantic Markdown unit');
    }
  }

  return null;
}

export function validateMarkdownPatchReceipt(value: unknown): DomainError | null {
  if (
    !isJsonObject(value) ||
    !onlyFields(value, [
      'bookId',
      'annotationId',
      'operation',
      'previousEntryHash',
      'entryHash',
      'removed',
      'placement',
    ]) ||
    !isNoteUuid(value.bookId) ||
    !isNoteUuid(value.annotationId)
  ) {
    return securityRejected('invalid semantic Markdown patch receipt');
  }

  if (value.operation === 'create-unit') {
    if (
      value.previousEntryHash !== null ||
      value.removed !== false ||
      !isEntryHash(value.entryHash) ||
      (value.placement !== undefined && !validateBookNotePlacementV3(value.placement))
    ) {
      return securityRejected('invalid unit creation receipt');
    }
    return null;
  }

  if (value.placement !== undefined || !isEntryHash(value.previousEntryHash)) {
    return securityRejected('update receipt requires previous entry hash and no creation placement');
  }

  if (value.operation === 'remove-unit') {
    if (value.removed !== true || value.entryHash !== null) {
      return securityRejected('invalid unit removal receipt');
    }
    return null;
  }

  if (
    (value.operation === 'set-note' || value.operation === 'remove-note') &&
    value.removed === false &&
    isEntryHash(value.entryHash)
  ) {
    return null;
  }

  return securityRejected('invalid note patch receipt');
}

export function validateG3ReaderIntent(value: unknown): DomainError | null {
  if (!isJsonObject(value) || !isStableId(value.bookId)) {
    return invalidInput("invalid G3 intent identity");
  }

  if (value.kind === "add-bookmark" || value.kind === "remove-bookmark") {
    const expectedDocument = validateBookDocumentV3(value.expectedDocument);
    const fields = value.kind === 'add-bookmark'
      ? ['kind', 'bookId', 'expectedDocument', 'bookmark']
      : ['kind', 'bookId', 'expectedDocument', 'bookmarkId'];
    if (!expectedDocument.ok || expectedDocument.value.bookId !== value.bookId || !onlyFields(value, fields)) {
      return invalidInput('bookmark command requires the complete observed BookDocument snapshot');
    }
    if (value.kind === 'add-bookmark') {
      return validateBookmarkV3(value.bookmark).ok ? null : invalidInput('invalid frozen bookmark');
    }
    if (
      !isStableId(value.bookmarkId) ||
      !expectedDocument.value.bookmarks?.some((bookmark) => bookmark.bookmarkId === value.bookmarkId)
    ) {
      return invalidInput("remove-bookmark requires a known ID in the observed snapshot");
    }
    return null;
  }

  if (!isStableId(value.annotationId)) {
    return invalidInput("invalid G3 annotation identity");
  }

  if (value.kind === "create-highlight") {
    if (
      !onlyFields(value, [
        "kind",
        "bookId",
        "annotationId",
        "expectedRevision",
        "expectedSource",
        "locator",
        "sectionPath",
        "color",
      ]) ||
      !isNoteUuid(value.bookId) ||
      !isNoteUuid(value.annotationId) ||
      !Number.isSafeInteger(value.expectedRevision) ||
      (value.expectedRevision as number) < 0 ||
      (value.color !== undefined && !isAnnotationColor(value.color)) ||
      !Array.isArray(value.sectionPath) ||
      !value.sectionPath.every((part) => typeof part === "string")
    ) {
      return invalidInput("invalid highlight creation identity, source, or fields");
    }

    if (
      !isJsonObject(value.expectedSource) ||
      !onlyFields(value.expectedSource, ["path", "sha256", "byteSize"]) ||
      !isSafeRelativePath(value.expectedSource.path) ||
      !/^library\/[^/:]+\.epub$/.test(value.expectedSource.path) ||
      typeof value.expectedSource.sha256 !== "string" ||
      !/^[0-9a-fA-F]{64}$/.test(value.expectedSource.sha256) ||
      !Number.isSafeInteger(value.expectedSource.byteSize) ||
      (value.expectedSource.byteSize as number) < 0
    ) {
      return invalidInput("invalid highlight creation identity, source, or fields");
    }

    const locator = validateEpubTextLocator(value.locator);
    if (!locator.ok || locator.value.payload.range.end <= locator.value.payload.range.start
      || locator.value.payload.quote.exact.trim().length === 0) {
      return invalidInput('highlight creation requires a non-empty typed EPUB range and quote');
    }
    return null;
  }

  if (value.kind === "set-color") {
    if (
      !onlyFields(value, [
        "kind",
        "bookId",
        "annotationId",
        "color",
        "expectedRevision",
        "expectedBookHash",
        "expectedEntryHash",
      ]) ||
      !isAnnotationColor(value.color) ||
      !Number.isSafeInteger(value.expectedRevision) ||
      (value.expectedRevision as number) < 0
    ) {
      return invalidInput("invalid color intent");
    }

    const hasBookHash = value.expectedBookHash !== undefined;
    const hasEntryHash = value.expectedEntryHash !== undefined;
    if (hasBookHash !== hasEntryHash) {
      return invalidInput("color proof requires the complete Book hash paired with the target Markdown hash");
    }
    if (
      hasBookHash &&
      (!isEntryHash(value.expectedBookHash) ||
        !isEntryHash(value.expectedEntryHash) ||
        !isNoteUuid(value.bookId) ||
        !isNoteUuid(value.annotationId))
    ) {
      return invalidInput("color proof requires the complete Book hash paired with the target Markdown hash");
    }
    return null;
  }

  const hasExpectedEntryHash = isEntryHash(value.expectedEntryHash);
  const hasAnnotationUuids = isNoteUuid(value.bookId) && isNoteUuid(value.annotationId);
  if (!hasExpectedEntryHash || !hasAnnotationUuids) {
    return invalidInput("invalid note intent identity or hash");
  }

  const commonFields = ["kind", "bookId", "annotationId", "expectedEntryHash"];
  if (value.kind === "set-note" || value.kind === "edit-note") {
    if (
      !onlyFields(value, [...commonFields, "userMarkdown", "noteHeading"]) ||
      typeof value.userMarkdown !== "string" ||
      value.userMarkdown.trim().length === 0 ||
      (value.noteHeading !== undefined &&
        value.noteHeading !== "Note" &&
        value.noteHeading !== "Заметка" &&
        value.noteHeading !== "笔记")
    ) {
      return invalidInput("userMarkdown must be non-empty; clearing a note requires remove-note");
    }
    return null;
  }

  const removalProof = value.expectedBookHash;
  if (value.kind === 'remove-highlight' && removalProof !== undefined) {
    return onlyFields(value, [...commonFields, 'expectedBookHash']) && isEntryHash(removalProof)
      ? null : invalidInput('invalid stored removal proof');
  }
  if (value.kind === 'remove-note' || value.kind === 'remove-highlight') {
    return onlyFields(value, commonFields) ? null : invalidInput('invalid removal intent');
  }
  if (value.kind === 'remove-highlight-and-note' && value.confirmed === true) {
    return onlyFields(value, [...commonFields, 'confirmed', 'expectedBookHash'])
      && (removalProof === undefined || isEntryHash(removalProof))
      ? null : invalidInput('invalid confirmed removal fields');
  }
  return invalidInput('combined removal requires explicit confirmation');
}

/** Typed application callers can use the existing generic service entry without opaque payload construction. */
export function readerDataCommandForIntent(intent: G3ReaderIntent): ReaderDataCommand {
  if (intent.kind === 'add-bookmark' || intent.kind === 'remove-bookmark') {
    const { kind, bookId, ...bookmarkPayload } = intent;
    return { kind, bookId, payload: bookmarkPayload };
  }
  const { kind, bookId, annotationId, ...annotationPayload } = intent;
  return { kind, bookId, annotationId, payload: annotationPayload };
}

export function validateDataOutcome(value: unknown): DomainError | null {
  if (
    !isJsonObject(value) ||
    !isStableId(value.bookId) ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0
  ) {
    return invalidInput("invalid data outcome identity or revision");
  }

  if (value.cleanupWarning !== undefined) {
    const { cleanupWarning, ...withoutCleanupWarning } = value;
    return isDomainError(cleanupWarning) ? validateDataOutcome(withoutCleanupWarning) : invalidInput('invalid cleanup warning');
  }

  if (value.kind === "bookmark-added" || value.kind === "bookmark-removed") {
    const isAdded = value.kind === "bookmark-added";
    const allowedFields = isAdded
      ? ["kind", "bookId", "bookmarkId", "revision", "book", "bookmark", "reused"]
      : ["kind", "bookId", "bookmarkId", "revision", "book"];
    const book = validateBookDocumentV3(value.book);
    if (!book.ok || book.value.bookId !== value.bookId || book.value.revision !== value.revision
      || !isStableId(value.bookmarkId) || !onlyFields(value, allowedFields)) {
      return invalidInput('invalid bookmark receipt');
    }
    const stored = book.value.bookmarks?.find(bookmark => bookmark.bookmarkId === value.bookmarkId);
    if (!isAdded) return stored === undefined ? null : invalidInput('removed bookmark is still present');

    const receipt = validateBookmarkV3(value.bookmark);
    if (!stored || !receipt.ok || receipt.value.bookmarkId !== value.bookmarkId
      || receipt.value.createdAt !== stored.createdAt
      || JSON.stringify(bookmarkLocatorIdentity(receipt.value)) !== JSON.stringify(bookmarkLocatorIdentity(stored))
      || typeof value.reused !== 'boolean') {
      return invalidInput('added bookmark receipt disagrees with its committed book');
    }
    return null;
  }

  if (!isStableId(value.annotationId)) {
    return invalidInput("invalid data outcome annotation identity");
  }

  const commonOutcomeFields = ["kind", "bookId", "annotationId", "revision"];
  if (value.kind === "annotation-created") {
    if (
      !onlyFields(value, [...commonOutcomeFields, "entryHash", "reused", "placement"]) ||
      !isNoteUuid(value.bookId) ||
      !isNoteUuid(value.annotationId) ||
      !isEntryHash(value.entryHash) ||
      typeof value.reused !== "boolean" ||
      (value.placement !== undefined && !validateBookNotePlacementV3(value.placement))
    ) {
      return invalidInput("invalid creation outcome");
    }
    return null;
  }

  if (value.kind === "color-updated") {
    if (
      !onlyFields(value, [
        ...commonOutcomeFields,
        "color",
        "book",
        "entryHash",
        "noteHash",
      ]) ||
      !isAnnotationColor(value.color)
    ) {
      return invalidInput("invalid color outcome");
    }

    const hasBook = value.book !== undefined;
    const hasEntryHash = value.entryHash !== undefined;
    const hasNoteHash = value.noteHash !== undefined;
    if (!hasBook && !hasEntryHash && !hasNoteHash) return null;
    const book = validateBookDocumentV3(value.book);
    if (!(isNoteUuid(value.bookId) && isNoteUuid(value.annotationId) && isEntryHash(value.entryHash) && isEntryHash(value.noteHash)
      && book.ok && book.value.bookId === value.bookId && book.value.revision === value.revision
      && book.value.annotations.some(item => item.annotationId === value.annotationId && item.color === value.color && item.projectionState === 'consistent')
      && !book.value.tombstones?.some(item => item.annotationId === value.annotationId))) {
      return invalidInput('invalid verified color outcome');
    }
    return null;
  }

  if (value.kind === "note-updated" || value.kind === "note-removed") {
    if (
      !onlyFields(value, [...commonOutcomeFields, "entryHash"]) ||
      !isEntryHash(value.entryHash)
    ) {
      return invalidInput("invalid note outcome");
    }
    return null;
  }

  if (value.kind === "annotation-removed") {
    if (
      !onlyFields(value, [...commonOutcomeFields, "mode"]) ||
      (value.mode !== "without-note" &&
        value.mode !== "with-note" &&
        value.mode !== "recovered")
    ) {
      return invalidInput("invalid removal outcome");
    }
    return null;
  }

  return invalidInput("invalid removal outcome");
}

function bookmarkLocatorIdentity(bookmark: BookmarkV3): readonly unknown[] {
  const { kind, href, range, quote, cfi, sectionFingerprint } = bookmark.locator;
  return [kind, href, range.unit, range.start, range.end, quote.normalization, quote.exact, quote.prefix, quote.suffix, cfi, sectionFingerprint];
}

export function validateReconcileReport(value: unknown): DomainError | null {
  if (isJsonObject(value) && value.cleanupWarning !== undefined) {
    const { cleanupWarning, ...withoutCleanupWarning } = value;
    return isDomainError(cleanupWarning) ? validateReconcileReport(withoutCleanupWarning) : invalidInput('invalid cleanup warning');
  }

  if (
    !isJsonObject(value) ||
    !onlyFields(value, ["kind", "bookId", "diagnostics"]) ||
    value.kind !== "reconciled" ||
    !isStableId(value.bookId) ||
    !Array.isArray(value.diagnostics)
  ) {
    return invalidInput("invalid runtime reconcile report");
  }

  for (const diagnostic of value.diagnostics) {
    if (
      !isJsonObject(diagnostic) ||
      !onlyFields(diagnostic, ["kind", "annotationId"]) ||
      !RECONCILE_DIAGNOSTICS.includes(diagnostic.kind as ReconcileDiagnosticKind)
    ) {
      return invalidInput("invalid reconcile diagnostic");
    }

    if (
      diagnostic.kind === "state-missing" ||
      diagnostic.kind === "note-missing" ||
      diagnostic.kind === "source-missing" ||
      diagnostic.kind === "source-changed"
    ) {
      if (diagnostic.annotationId !== undefined) {
        return invalidInput("invalid reconcile diagnostic identity");
      }
    } else if (!isStableId(diagnostic.annotationId)) {
      return invalidInput("invalid reconcile diagnostic identity");
    }
  }

  return null;
}

function onlyFields(value: JsonObject, fields: readonly string[]): boolean {
  return Object.keys(value).every((key) => fields.includes(key));
}
function isEntryHash(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(value)
  );
}
function isNoteUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  );
}

export function validateNewBookInput(input: unknown): DomainError | null {
  if (!isRecord(input)) {
    return invalidInput("new book input must be an object");
  }

  const sourceError = validateSourceImport(input);
  if (sourceError !== null) {
    return sourceError;
  }

  const metadata = input.metadata;
  if (!isRecord(metadata)) {
    return invalidInput("book metadata must be an object");
  }
  if (!isNonEmptyText(metadata.title)) {
    return invalidInput("book metadata title is required");
  }
  if (
    !Array.isArray(metadata.authors) ||
    !metadata.authors.every(
      (author: unknown) => isNonEmptyText(author),
    )
  ) {
    return invalidInput("book metadata authors must be strings");
  }

  return null;
}

export function validateRevisionPrecondition(value: unknown): DomainError | null {
  if (!isRecord(value)) {
    return invalidInput("revision precondition must be an object");
  }
  if (value.kind === "create") {
    return null;
  }
  if (value.kind !== "update") {
    return invalidInput("revision precondition kind must be create or update");
  }
  if (
    typeof value.expectedRevision !== "number" ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 0
  ) {
    return invalidInput("expectedRevision must be a non-negative safe integer");
  }

  return null;
}

export function validateEntryHashPrecondition(value: unknown): DomainError | null {
  if (!isRecord(value)) {
    return invalidInput("entry hash precondition must be an object");
  }
  if (value.kind === "create") {
    return null;
  }
  if (value.kind !== "update") {
    return invalidInput("entry hash precondition kind must be create or update");
  }
  if (
    typeof value.expectedEntryHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(value.expectedEntryHash)
  ) {
    return invalidInput("expectedEntryHash must be sha256:<64 lowercase hex>");
  }

  return null;
}

function hasStandardBookWriteArrays(value: unknown): boolean {
  function visit(current: unknown): boolean {
    if (current === null || typeof current !== 'object') return true;
    if (Array.isArray(current) && Reflect.getPrototypeOf(current) !== Array.prototype) return false;
    for (const key of Reflect.ownKeys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !('value' in descriptor) || !visit(descriptor.value)) return false;
    }
    return true;
  }
  return visit(value);
}

export function validateBookDocumentWrite(command: unknown): DomainError | null {
  // Gate each field as an independent JSON root before inspecting its array prototypes.
  const malformed = () => invalidInput('book document write must be a JSON-safe object');
  let captureInput: Record<string, unknown>;
  try {
    if (!isRecord(command)) return malformed();
    captureInput = command;
    const prototype = Reflect.getPrototypeOf(captureInput);
    if (prototype !== Object.prototype && prototype !== null) return malformed();
    const keys = Reflect.ownKeys(captureInput);
    const required = ['bookId', 'precondition', 'payload'];
    if (!required.every(key => keys.includes(key))) return malformed();
    const allowed = [...required, 'expectedDocument'];
    for (const key of keys) {
      if (typeof key !== 'string' || !allowed.includes(key)) return malformed();
      const descriptor = Object.getOwnPropertyDescriptor(captureInput, key);
      if (!descriptor?.enumerable || !('value' in descriptor)
        || !isJsonValue(descriptor.value) || !hasStandardBookWriteArrays(descriptor.value)) return malformed();
    }
  } catch (cause) {
    return invalidInput('book document write reflection failed', cause);
  }

  // Keep the caller shell through cloning, so its proxy cannot be promoted to an owned snapshot.
  let cloned: Record<string, unknown>;
  try { cloned = structuredClone(captureInput); }
  catch (cause) { return invalidInput('BookDocument command could not be captured', cause); }

  if (!isNonEmptyStableId(cloned.bookId)) {
    return invalidInput("book document write bookId is required");
  }

  const revisionError = validateRevisionPrecondition(cloned.precondition);
  if (revisionError !== null) {
    return revisionError;
  }

  const precondition = cloned.precondition;
  if (
    !isJsonObject(precondition) ||
    !onlyFields(
      precondition,
      precondition.kind === "create" ? ["kind"] : ["kind", "expectedRevision"],
    )
  ) {
    return invalidInput("invalid book revision fields");
  }

  if (!isJsonObject(cloned.payload)) {
    return invalidInput("book document write payload must be JSON-safe");
  }

  if (precondition.kind === "update") {
    const expected = validateBookDocumentV3(cloned.expectedDocument);
    if (!expected.ok || expected.value.bookId !== cloned.bookId || expected.value.revision !== precondition.expectedRevision) {
      return invalidInput('invalid expected BookDocument construction snapshot');
    }
  } else if (cloned.expectedDocument !== undefined) {
    return invalidInput("BookDocument create must not include a construction snapshot");
  }

  return null;
}

export function validateReadingStateWrite(command: unknown): DomainError | null {
  if (!isJsonObject(command) || !onlyFields(command, ['bookId', 'precondition', 'payload', 'expectedSource', 'expectedState'])) {
    return invalidInput('reading state write must be a JSON-safe object');
  }

  if (!isNonEmptyStableId(command.bookId)) {
    return invalidInput("reading state write bookId is required");
  }

  const revisionError = validateRevisionPrecondition(command.precondition);
  if (revisionError !== null) {
    return revisionError;
  }

  const precondition = command.precondition;
  if (
    !isJsonObject(precondition) ||
    !onlyFields(
      precondition,
      precondition.kind === "create" ? ["kind"] : ["kind", "expectedRevision"],
    )
  ) {
    return invalidInput("invalid state revision fields");
  }

  if (!isJsonObject(command.payload)) {
    return invalidInput("reading state write payload must be JSON-safe");
  }

  const payload = command.payload;
  if (command.expectedState !== undefined) {
    const expected = validateReadingStateV3(command.expectedState);
    if (!expected.ok || precondition.kind !== 'update' || expected.value.bookId !== command.bookId
      || expected.value.revision !== precondition.expectedRevision) {
      return invalidInput('invalid expected reading-state snapshot');
    }
  } else if (precondition.kind === 'update' && payload.resume !== undefined) {
    return invalidInput('resume update requires the reading-state snapshot used to construct its payload');
  }

  if (command.expectedSource !== undefined) return validateReadingStateSource(command.expectedSource);
  return payload.resume === undefined ? null : invalidInput('resume write requires loaded source JSON identity');
}

export function validateMarkdownPatchCommand(command: unknown): DomainError | null {
  if (!isRecord(command)) {
    return invalidInput("markdown patch command must be an object");
  }
  if (!isNonEmptyStableId(command.bookId)) {
    return invalidInput("markdown patch bookId is required");
  }
  if (
    command.annotationId !== undefined &&
    !isNonEmptyStableId(command.annotationId)
  ) {
    return invalidInput("markdown patch annotationId must be a stable ID when provided");
  }

  const preconditionError = validateEntryHashPrecondition(command.precondition);
  if (preconditionError !== null) {
    return preconditionError;
  }
  if (!isJsonObject(command.payload)) {
    return invalidInput("markdown patch payload must be JSON-safe");
  }

  return null;
}

/** Capture a dense owned cohort without invoking caller array accessors or iterators. */
export function captureSemanticMarkdownCreateCohort(
  value: unknown,
): readonly CreateMarkdownUnitCommand[] | null {
  try {
    if (!Array.isArray(value) || Reflect.getPrototypeOf(value) !== Array.prototype) {
      return null;
    }

    const lengthDescriptor = Reflect.getOwnPropertyDescriptor(value, "length");
    if (
      !lengthDescriptor ||
      !("value" in lengthDescriptor) ||
      typeof lengthDescriptor.value !== "number" ||
      !Number.isInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 1 ||
      lengthDescriptor.value > 32
    ) {
      return null;
    }

    const length = lengthDescriptor.value;
    if (Reflect.ownKeys(value).length !== length + 1) return null;

    const snapshots: CreateMarkdownUnitCommand[] = [];
    const annotationIds: unknown[] = [];
    let firstBookId: unknown;

    for (let index = 0; index < length; index += 1) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, String(index));
      if (
        !descriptor ||
        descriptor.enumerable !== true ||
        !("value" in descriptor)
      ) {
        return null;
      }

      const original: unknown = descriptor.value;
      if (validateSemanticMarkdownPatchCommand(original) !== null) return null;

      const snapshot = structuredClone(original);
      if (validateSemanticMarkdownPatchCommand(snapshot) !== null) return null;
      // Validation above proves the owned DTO; return only the captured same-book create items.
      const created = snapshot as CreateMarkdownUnitCommand;
      if (created.payload.operation !== 'create-unit') return null;
      if (index === 0) firstBookId = created.bookId;
      else if (created.bookId !== firstBookId) return null;
      snapshots.push(created);
      annotationIds.push(created.annotationId);
    }

    const seenAnnotationIds = new Set<unknown>();
    for (const annotationId of annotationIds) {
      if (seenAnnotationIds.has(annotationId)) return null;
      seenAnnotationIds.add(annotationId);
    }

    return snapshots;
  } catch {
    return null;
  }
}

/** Narrow semantic BookNotes grammar; generic legacy patch validation stays unchanged. */
export function validateSemanticMarkdownPatchCommand(
  command: unknown,
): DomainError | null {
  const genericError = validateMarkdownPatchCommand(command);
  if (genericError) return genericError;

  if (!isJsonObject(command) || !onlyFields(command, ['bookId', 'annotationId', 'precondition', 'payload'])
    || !isNoteUuid(command.bookId) || !isNoteUuid(command.annotationId)
    || !isJsonObject(command.precondition) || !isJsonObject(command.payload)) {
    return invalidInput('invalid semantic patch identity');
  }

  const { precondition, payload } = command;
  const isNoteHeading = (value: unknown): boolean =>
    value === "Note" || value === "Заметка" || value === "笔记";
  const isNonEmptyTrimmedText = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0;
  const isOptionalNoteHeadingValid = (): boolean =>
    payload.noteHeading === undefined || isNoteHeading(payload.noteHeading);

  if (payload.operation === 'create-unit') {
    const valid = precondition.kind === 'create' && onlyFields(precondition, ['kind'])
      && onlyFields(payload, ['operation', 'excerpt', 'annotationCreatedAt', 'noteMarkdown', 'noteHeading', 'bookTitle', 'chapterTitle', 'eol', 'requireExistingFile'])
      && isAnnotationCreatedAtV3(payload.annotationCreatedAt)
      && (payload.requireExistingFile === undefined || typeof payload.requireExistingFile === 'boolean')
      && isNonEmptyTrimmedText(payload.excerpt)
      && (payload.noteMarkdown === undefined || typeof payload.noteMarkdown === 'string')
      && isOptionalNoteHeadingValid()
      && [payload.bookTitle, payload.chapterTitle].every(title => title === undefined || (isNonEmptyTrimmedText(title) && !/[\r\n]/.test(title) && !title.includes('\0')))
      && (payload.eol === undefined || ['\n', '\r\n', '\r'].includes(payload.eol as string));
    return valid ? null : invalidInput('invalid semantic unit creation payload');
  }

  if (precondition.kind !== 'update' || !onlyFields(precondition, ['kind', 'expectedEntryHash'])) {
    return invalidInput('semantic update requires entry hash');
  }
  if (payload.operation === 'set-note') {
    if (!onlyFields(payload, ['operation', 'noteMarkdown', 'noteHeading'])
      || !isNonEmptyTrimmedText(payload.noteMarkdown) || !isOptionalNoteHeadingValid()) {
      return invalidInput('blank notes require explicit remove-note');
    }
    return null;
  }
  if ((payload.operation === 'remove-note' || payload.operation === 'remove-unit') && onlyFields(payload, ['operation'])) return null;
  return invalidInput('unknown semantic patch operation');
}

export function validateReaderDataCommand(command: unknown): DomainError | null {
  if (!isJsonObject(command)) {
    return invalidInput("reader data command must be a JSON-safe object");
  }
  if (!isNonEmptyStableId(command.kind)) {
    return invalidInput("reader data command kind is required");
  }
  if (!isNonEmptyStableId(command.bookId)) {
    return invalidInput("reader data command bookId is required");
  }
  if (
    command.annotationId !== undefined &&
    !isNonEmptyStableId(command.annotationId)
  ) {
    return invalidInput("reader data command annotationId must be a stable ID when provided");
  }
  if (!isJsonObject(command.payload)) {
    return invalidInput("reader data command payload must be JSON-safe");
  }

  return null;
}

export function validateSourceImport(input: unknown): DomainError | null {
  if (!isRecord(input)) {
    return invalidInput("source import must be an object");
  }

  const sourceValue = input.source;
  if (!isRecord(sourceValue)) {
    return invalidInput("source import source must be an object");
  }

  const source = sourceValue;
  const sourceError = validatePublicationSourceRef(source);
  if (sourceError) return sourceError;
  if (!isPublicationFormat(source.format)) {
    return invalidInput("source format is invalid");
  }

  if (!isPublicationMetadata(input.metadata)) {
    return invalidInput("source import metadata is invalid");
  }
  if (source.format !== input.metadata.format) {
    return invalidInput("source format must match metadata format");
  }

  if (input.bytes !== undefined) {
    const bytes = input.bytes;
    if (
      !ArrayBuffer.isView(bytes) ||
      Object.prototype.toString.call(bytes) !== "[object Uint8Array]"
    ) {
      return invalidInput("source bytes must be a Uint8Array");
    }
  }

  if (
    input.duplicateDecision !== undefined &&
    input.duplicateDecision !== "separate-copy"
  ) {
    return invalidInput("duplicate decision must be separate-copy");
  }

  return null;
}

function isPublicationMetadata(value: unknown): value is PublicationMetadata {
  if (!isRecord(value)) return false;

  const metadata = value;
  if (!isNonEmptyText(metadata.title) || !Array.isArray(metadata.authors)) {
    return false;
  }
  return metadata.authors.every(author => isNonEmptyText(author)) && isPublicationFormat(metadata.format);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyStableId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) {
    return false;
  }
  return /^[A-Za-z0-9_-]+$/.test(value);
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
