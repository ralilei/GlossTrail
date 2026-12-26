import type {
  JsonObject,
  OperationContext,
  Result,
} from "./contracts";
import type { Unsubscribe, WriteReceipt } from "./reader-data-contracts";
import type { BookDocumentV3, WorkspaceMarkerV3 } from "./v3-models";

export type VaultPath = string;
export type VaultEntryKind = "file" | "folder";
export type VaultChangeKind = "create" | "modify" | "rename" | "delete";

export interface VaultEntry {
  path: VaultPath;
  kind: VaultEntryKind;
  size?: number;
  modifiedAt?: number;
}

export interface VaultChange {
  kind: VaultChangeKind;
  path: VaultPath;
  previousPath?: VaultPath;
}

/** Single-operation identity for an SDK Note or State creation. Never serialized. */
export interface CreatedRecordWitness {
  current(): boolean;
  owns(event: VaultChange): boolean;
}

/** Instanced, runtime-only Book return evidence; never part of a persisted receipt. */
export interface LibraryReturnWitness {
  readonly markerSha256: string;
  readonly source: Readonly<BookDocumentV3["source"]>;
}

/** One captured canonical Book and marker. The SDK compares Book text and synchronous host identity
 * in the callback; separate marker bytes are checked before and after, never atomically with the Book. */
export interface LibraryRemovalActivation {
  readonly markerBytes: Uint8Array;
  readonly bookBytes: Uint8Array;
  /** Present only when the adapter bound the original EPUB to this activation. */
  readonly returning?: LibraryReturnWitness;
  activate(proposed: Uint8Array, isCurrent: () => boolean): Promise<Result<ExistingMarkdownActivationReceipt>>;
}

export interface ExistingMarkdownActivationReceipt extends WriteReceipt {
  path: VaultPath;
  activation: "applied";
}

export interface BookSourceRestorePlacement {
  /** The registered direct-child Library EPUB path; never a caller-selected staging path. */
  readonly path: VaultPath;
  /** The service has already verified the registered EPUB digest and length. */
  readonly bytes: Uint8Array;
  /** Recheck Book/source, workspace and unique ownership before and after publication. */
  readonly verifyScope: (context: OperationContext) => Promise<Result<void>>;
  /** Synchronous runtime/generation fence (including import exclusion). */
  readonly isCurrent: () => boolean;
}

/** One invocation's exact host file witnesses; never persisted or reused. */
export interface RemovedBookRecordDisposal {
  readonly paths: readonly VaultPath[];
  prompt(verifyBeforeDispatch: () => Promise<Result<void>>, isCurrent: () => boolean): Promise<Result<readonly VaultPath[]>>;
}

export interface BookRecordRestorePlacement extends Omit<BookSourceRestorePlacement, "path" | "bytes" | "verifyScope"> {
  /** Only the current Book's registered Note or canonical State may be created. */
  readonly role: "note" | "state";
  readonly path: VaultPath;
  readonly bytes: Uint8Array;
  readonly verifyScope: (context: OperationContext) => Promise<Result<void>>;
}

export interface BookSourceRestorePlacementReceipt extends WriteReceipt {
  path: VaultPath;
  /** Cleared means no staging was created or its permanent removal was confirmed, not a move to trash.
   * Retained includes unavailable, incomplete or uncertain retirement. */
  staging: "cleared" | "retained";
}

/** Runtime-only, operation-owned working copy; never grants authority over historical roots. */
export interface WorkingCopyRetirement {
  kind: "json-replacement" | "book-notes" | "epub-import" | "highlight-transaction";
  root: VaultPath;
  /** Exact directory membership, including the root, frozen by the originating operation. */
  directories: readonly VaultPath[];
  /** Exact whole-byte evidence. For imports the self-contained settlement record must be last. */
  files: readonly { path: VaultPath; expectedRaw: Uint8Array }[];
  /** Live commit/scope bytes, checked under the same host exclusion; never deletion targets. */
  guards?: readonly { path: VaultPath; expectedRaw: Uint8Array }[];
}

/** Frozen digest evidence keeps business-scoped cleanup responsibility independent of payload size. */
export type WorkingCopyEvidence = { path: VaultPath } & (
  { expectedRaw: Uint8Array } | { byteSize: number; sha256: string }
);
export interface SettledWorkingCopyRemoval extends Omit<WorkingCopyRetirement, "files" | "guards"> {
  files: readonly WorkingCopyEvidence[];
  /** Live canonical guards; inspected again before every irreversible file deletion. */
  guards?: readonly WorkingCopyEvidence[];
}

export interface RestoreArtifactRemoval {
  root: VaultPath;
  files: readonly { path: VaultPath; byteSize: number; sha256: string }[];
  terminalRaw?: Uint8Array;
  /** Explicit selection establishes a new, single-use cleanup scope, not original creation ownership. */
  authorization: "owned" | "selected";
}

export interface AssetImportArtifactRemoval {
  root: VaultPath;
  files: readonly { path: VaultPath; byteSize: number; sha256: string }[];
  terminalRaw?: Uint8Array;
  authorization: "owned" | "selected";
}
/** Single-use scope pins original SDK objects across preview/confirmation; not a path permission. */
export interface AssetImportRetirementLease {
  retire(context: OperationContext): Promise<Result<WriteReceipt>>;
  release(): void;
}

export type AssetImportPublicationRole = "source" | "note" | "state" | "book";
export interface AssetImportWitnessRequest {
  operationRoot: VaultPath;
  bookId: string;
  outputs: readonly { role: AssetImportPublicationRole; targetPath: VaultPath }[];
  /** Omitted optional source/note slots still must remain absent. */
  vacantPaths: readonly VaultPath[];
}
/** Explicit selected operation, SDK objects/absence only; no persisted identity or cross-restart inode claim.
 * A failed dispatch poisons further movement; verify may observe the original moved reference only. */
export interface AssetImportPublicationWitness {
  verify(context: OperationContext): Promise<Result<void>>;
  ensureCandidate(context: OperationContext): Promise<Result<WriteReceipt>>;
  create(path: VaultPath, bytes: Uint8Array, context: OperationContext): Promise<Result<WriteReceipt>>;
  rename(from: VaultPath, to: VaultPath, context: OperationContext): Promise<Result<WriteReceipt>>;
  release(): void;
}

export interface BootstrapWitnessRequest {
  candidateRoot: VaultPath;
  mode: "empty" | "marker-only" | "new-identity";
  retainedRoot?: VaultPath;
  /** Restore-only exact statistics role; also freezes vacancy when the package has no statistics. */
  readingStats?: true;
}
/** Runtime SDK object/absence witness, not persisted identity or cross-restart inode proof.
 * Before C exists it pins only original formal slots and existing stable parents (verify-only).
 * Failed/uncertain dispatch poisons movement authority; independent verify may still observe the
 * original moved references, never adopt a replacement. Successors require a fresh explicit preview. */
export interface BootstrapPublicationWitness {
  verify(context: OperationContext): Promise<Result<void>>;
  rename(from: VaultPath, to: VaultPath, context: OperationContext): Promise<Result<WriteReceipt>>;
  release(): void;
}

export interface CompletedWorkspaceRecoveryRetirement {
  root: VaultPath;
  intentRaw: Uint8Array;
  terminalRaw: Uint8Array;
  markerRaw: Uint8Array;
}
/** Explicit selected scope for one already-completed recovery, not original create ownership.
 * Capture before clearing the host checkpoint; consume only after independent host clear proof.
 * SDK check/delete is not CAS: an external edit after the final check remains an accepted race.
 * Fixed process records only, terminal last, no dispatched-delete retry or recursive removal. */
export interface WorkspaceRecoveryRetirementLease {
  retire(context: OperationContext): Promise<Result<WriteReceipt>>;
  release(): void;
}

/** SDK object witness, never a persistent ownership or retirement credential. */
export interface BookRecordImportArtifactWitness {
  belongsTo(vault: VaultAdapter): boolean;
  current(): boolean;
  open(sequence: number, context: OperationContext, isCurrent: () => boolean): Result<{
    createJournal(bytes: Uint8Array, verify: () => Promise<Result<void>>): Promise<Result<WriteReceipt>>;
    createMissing(role: "note" | "state", bytes: Uint8Array): Promise<Result<WriteReceipt>>;
    createTerminal(verify: () => Promise<Result<void>>): Promise<Result<WriteReceipt>>;
  }>;
}

/**
 * Obsidian/Vault implementations stay behind this port. The port does not
 * claim that an individual write is atomic or that events are user intent.
 */
export interface VaultAdapter {
  /** Immutable physical target of this adapter; omission is the historical fixed-root fixture contract. */
  readonly workspaceRoot?: string;
  exists(path: VaultPath, context: OperationContext): Promise<Result<boolean>>;
  list(path: VaultPath, context: OperationContext): Promise<Result<readonly VaultEntry[]>>;
  /** Direct-child names/kinds in the exact generated import namespace only; never a general root listing. */
  listImportStageRoots?(context: OperationContext): Promise<Result<readonly VaultEntry[]>>;
  /** P1 intent/result root names only; discovery never confers publication or replay authority. */
  listAssetImportRoots?(context: OperationContext): Promise<Result<readonly VaultEntry[]>>;
  /** Generated UUID staging root names/kinds only, for read-only JSON vacancy protection. */
  listJsonStagingRoots?(context: OperationContext): Promise<Result<readonly VaultEntry[]>>;
  /** Exact backup/restore-stage direct-child names/kinds only; no general root or legacy listing. */
  listBackupRoots?(context: OperationContext): Promise<Result<readonly VaultEntry[]>>;
  /** Exact create-only restore commit-evidence root names/kinds; never a general Vault listing. */
  listRestoreActivationRoots?(context: OperationContext): Promise<Result<readonly VaultEntry[]>>;
  /** Synchronous single-operation marker, ancestors and adapter identity. State saves
   * can also pin the Book supplying the source against which they were prepared. */
  captureWorkspaceMarker?(bookId?: string): () => boolean;
  mkdir(path: VaultPath, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>>;
  read(path: VaultPath, context: OperationContext): Promise<Result<Uint8Array>>;
  /** A host with legacy statistics storage must prove nothing is omitted before a library-wide full backup. */
  verifyReadingStatsMigration?(workspaceId: string, context: OperationContext): Promise<Result<void>>;
  /** For guarded creates, recheck the runtime scope immediately before SDK dispatch. */
  create(path: VaultPath, bytes: Uint8Array, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>>;
  /** Retrieve the SDK object captured at createBinary return, once, using the original receipt. */
  takeCreatedRecordWitness?(receipt: WriteReceipt): CreatedRecordWitness | undefined;
  /** Pin SDK objects for a read-only preview. Only its confirmed Book/sequence can open a writer; no cleanup capability. */
  captureBookRecordImportArtifacts?(proof: { marker: Uint8Array; book: Uint8Array; sourceAbsent?: true }, context: OperationContext): Promise<Result<BookRecordImportArtifactWitness>>;
  /** Additional physical vacancy corroboration on hosts with a separate file index. No placement authority. */
  verifyBookSourceVacancy?(path: VaultPath, context: OperationContext): Promise<Result<void>>;
  write(path: VaultPath, bytes: Uint8Array, context: OperationContext): Promise<Result<WriteReceipt>>;
  /** Same canonical identity and exact whole-byte condition; non-partial refusals prove no activation.
   * When supplied, the runtime scope guard also runs inside the host callback. */
  activateExistingMarkdownIfUnchanged?(
    path: VaultPath, expectedRaw: Uint8Array, proposedRaw: Uint8Array, context: OperationContext, isCurrent?: () => boolean,
  ): Promise<Result<ExistingMarkdownActivationReceipt>>;
  /** Single canonical Book only; caller owns schema, transition and durable preimage checks.
   * Refusal before dispatch is a conflict; an ambiguous dispatch must never be retried as a replacement. */
  activateExistingHighlightBookIfUnchanged?: VaultAdapter["activateExistingMarkdownIfUnchanged"];
  /** Library-only; absence means there is no safe write capability. Captures before returning bytes. */
  captureLibraryRemovalActivation?(context: OperationContext, returning?: LibraryReturnWitness): Promise<Result<LibraryRemovalActivation>>;
  /** Library original-EPUB only. Mobile uses SDK creation after checking vacancy (not an
   * inter-device exclusive create) and verifies the written bytes. A partial result
   * requires independent verification, never a new placement dispatch on this adapter. */
  restoreBookSourceIfAbsent?(request: BookSourceRestorePlacement, context: OperationContext): Promise<Result<BookSourceRestorePlacementReceipt>>;
  /** Publish absent canonical Note/State without replacing a late occupant. */
  restoreBookRecordIfAbsent?(request: BookRecordRestorePlacement, context: OperationContext): Promise<Result<BookSourceRestorePlacementReceipt>>;
  /** Canonical records only; never accepts arbitrary deletion paths or touches a Library EPUB. */
  prepareRemovedBookRecordDisposal?(book: BookDocumentV3, marker: WorkspaceMarkerV3, context: OperationContext): Promise<Result<RemovedBookRecordDisposal>>;
  /** Read-only source isolation proof before exposing a removed book's exact Library path.
   * Desktop implementations inspect physical links; SDK-only hosts conservatively reject byte-identical EPUB siblings. */
  inspectBookSourceAliases?(path: VaultPath, context: OperationContext): Promise<Result<void>>;
  /** Ordinary SDK text update, NOT durable replacement. Callback refusal proves no proposal was saved;
   * exceptions/ambiguous returns remain partial even if readback happens to match. State paths only. */
  activateExistingReadingStateIfUnchanged?(
    path: VaultPath, expectedRaw: Uint8Array, proposedRaw: Uint8Array, context: OperationContext, isCurrent?: () => boolean,
  ): Promise<Result<WriteReceipt & { path: VaultPath; activation: "applied" }>>;
  /** Compare and update the existing workspace marker through one host callback. No create or unconditional fallback. */
  activateWorkspaceMarkerIfUnchanged?(
    path: VaultPath, expectedRaw: Uint8Array, proposedRaw: Uint8Array, context: OperationContext, isCurrent?: () => boolean,
  ): Promise<Result<ExistingMarkdownActivationReceipt>>;
  /** Same-book rename only, never transfers ownership across books or workspace identities. */
  activateBookNoteOwnershipIfUnchanged?: VaultAdapter["activateWorkspaceMarkerIfUnchanged"];
  /** Pin the old claim before Book publication; after commit only this one move is available.
   * The destination root is not created by capture. An equal-byte replacement is not the claim. */
  captureNoteClaimHandoff?(path: VaultPath, nextPath: VaultPath, expectedRaw: Uint8Array, context: OperationContext): Promise<Result<{
    current(): boolean;
    move(context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt & { path: VaultPath }>>;
  }>>;
  /** Single-book only: capture original process/candidate/canonical SDK objects before preview reads. */
  captureAssetImportPublicationWitness?(request: AssetImportWitnessRequest, context: OperationContext): Promise<Result<AssetImportPublicationWitness>>;
  /** Bootstrap only: capture fixed five-role slots and their SDK objects before preview reads. */
  captureBootstrapPublicationWitness?(request: BootstrapWitnessRequest, context: OperationContext): Promise<Result<BootstrapPublicationWitness>>;
  prepareCompletedWorkspaceRecoveryRetirement?(request: CompletedWorkspaceRecoveryRetirement, context: OperationContext): Promise<Result<WorkspaceRecoveryRetirementLease>>;
  /** Explicit ordinary EPUB continuation only: pin the selected candidate before verifying
   * its journal and bytes. This one move never grants fresh-instance cleanup authority. */
  captureEpubImportCandidate?(from: VaultPath, to: VaultPath, context: OperationContext): Promise<Result<{
    publish(context: OperationContext): Promise<Result<WriteReceipt>>;
  }>>;
  /** When requested, move the original SDK object created for this fixed publication role,
   * never a later occupant of its staging path. */
  rename(path: VaultPath, nextPath: VaultPath, context: OperationContext, onlyCreatedCandidate?: true, isCurrent?: () => boolean): Promise<Result<WriteReceipt>>;
  delete(path: VaultPath, context: OperationContext): Promise<Result<WriteReceipt>>;
  /** Nonrecursive SDK rmdir(path, false), limited to generated working-copy skeletons. */
  removeEmptyTemporaryDirectory?(path: VaultPath, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>>;
  /**
   * Optional exact retirement under host-proven exclusion from external writers. Caller must first
   * settle the WHOLE business operation, independently verify its commit and discharge recovery duties.
   * Implementations must reject extra members/changed bytes, remove files in supplied order and use
   * empty-only directory removal. SDK process/read-then-remove alone does NOT supply this capability.
   * Absence/refusal means retained working copies, never a failed/replayed business commit.
   */
  retireWorkingCopy?(request: WorkingCopyRetirement, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>>;
  /**
   * Remove this running instance's exact, whole-business-settled temporary files. NOT host exclusion
   * or compare-and-delete: policy accepts an external edit after the final check and before delete.
   * Must pin actual create/rename ownership and file identity, reject unknown/changed members, check
   * canonical guards before each single-file Vault.delete(file,false), and never retry a dispatched
   * uncertain deletion against a same-name replacement. Historical discovery grants no authority.
   */
  removeSettledWorkingCopy?(request: SettledWorkingCopyRemoval, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>>;
  /** Read-only snapshot of the selected process root and its direct SDK objects. No removal authority. */
  captureRestoreCleanupSelection?(root: VaultPath, context: OperationContext): Promise<Result<{ current(): boolean }>>;
  /** Fixed restore-process members only. Check the preview witness until first dispatch; afterward our
   * terminal/ordered deletions change membership and the pinned remaining members must be verified. */
  removeCompletedRestoreArtifacts?(request: RestoreArtifactRemoval, context: OperationContext, isCurrent?: () => boolean): Promise<Result<WriteReceipt>>;
  /** P1 fixed process records only. Captures objects before confirmation, never adopts replacements. */
  prepareCompletedAssetImportArtifacts?(request: AssetImportArtifactRemoval, context: OperationContext): Promise<Result<AssetImportRetirementLease>>;
  /** Legacy trash capability; ordinary successful saves must not use it for working-copy retirement. */
  cleanupTemporaryRoot(path: VaultPath, context: OperationContext): Promise<Result<WriteReceipt>>;
  subscribe(listener: (change: VaultChange) => void, options?: { includeWorkspaceAncestors: boolean }): Unsubscribe;
}

export type PlatformKind = "desktop" | "mobile";
export type PlatformLifecycleKind = "unload" | "return" | "visibility";

export interface PlatformLifecycleEvent {
  kind: PlatformLifecycleKind;
  payload?: JsonObject;
}

/**
 * Platform adapters expose lifecycle/capability events without leaking host
 * containers, DOM nodes, or Obsidian classes into Application or Domain.
 */
export interface PlatformAdapter {
  readonly kind: PlatformKind;
  subscribeLifecycle(listener: (event: PlatformLifecycleEvent) => void): Unsubscribe;
}

