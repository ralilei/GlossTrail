export function archiveFileSource(file: File, view: Window | null): import("./data/reader-data-contracts").BackupArchiveSource;
export interface BackupRestoreTaskOperationState {
  kind: string;
  phase: string;
  status: "running" | "stopping";
  completed?: number;
  total?: number;
  bytes?: number;
  totalBytes?: number;
  startedAt: string;
  request?: Record<string, unknown>;
  /** Bounded per-book progress only; source bytes and plan tokens remain private. */
  books?: readonly { bookId: string; status: string; association: "proven" | "unproven"; sourceMissing: boolean; needsReview: boolean;
    receiptPending: boolean; readingStatePolicy?: "from-backup"; savedPosition?: "available" | "not-saved";
    cleanup?: import("./data/asset-import").AssetImportCleanupOutcome; reason: string }[];
}

export interface BackupRestoreTaskSnapshot {
  operation: BackupRestoreTaskOperationState | null;
  lastResult: {
    kind: string;
    outcome: "completed" | "partial" | "failed" | "cancelled";
    startedAt: string;
    finishedAt: string;
    request?: Record<string, unknown>;
    result?: Record<string, unknown> | readonly Record<string, unknown>[];
  } | null;
  lastBusinessResult?: BackupRestoreTaskSnapshot["lastResult"];
}

export interface BackupRestoreUiDependencies {
  /** Scope captured by a book menu; never widen this to the whole library. */
  backupBook?: { workspaceId: string; bookId: string; title: string; readingDataOnly?: boolean };
  isBookTargetCurrent?: () => boolean;
  /** Fixed target for this mounted request context, not a mutable active-root preference. */
  workspaceRoot?: string;
  createContext?: (operationId: string, signal: AbortSignal) => { operationId: string; generation: number; signal: AbortSignal };
  runAction?: (action: () => Promise<void>) => void;
  /** Metadata-only discovery seam for isolated UI lifetime tests. */
  discoverBackups?: (vault: unknown, context: { operationId: string; generation: number; signal: AbortSignal }) => Promise<unknown>;
  vaultAdapter?: () => Parameters<typeof import("./data/backup-transfer").exportBackupArchive>[0];
  restoreDependencies?: Parameters<typeof import("./data/backup-restore").stageRestoreNew>[0];
  /** Explicit legacy materializing seams; omitted by the normal direct-source workflow. */
  importArchiveSource?: typeof import("./data/backup-transfer").importBackupArchiveSource;
  openArchiveSource?: typeof import("./data/backup-source").openBackupArchiveSource;
  openDirectorySource?: typeof import("./data/backup-source").openBackupDirectorySource;
  openVaultBackupSource?: typeof import("./data/backup-source").openBackupVaultSource;
  exportArchiveToTarget?: typeof import("./data/backup-transfer").exportBackupArchiveToTarget;
  sourceDirectoryAdapter?: () => import("./data/backup-directory-import").BackupDirectoryAdapter;
  importDirectory?: typeof import("./data/backup-directory-import").importBackupDirectory;
  /** User-selected external output, or a private temporary file awaiting a system share action. */
  chooseBackupFileTarget?: (suggestedName: string, signal: AbortSignal) => Promise<import("./backup-file-target").BackupFileTarget | null>;
  /** Read-only availability projection; does not choose a destination or guarantee delivery. */
  getBackupFileTargetCapability?: () => Promise<import("./backup-file-target").BackupFileTargetCapability>;
  /** Read-only package catalog seam for isolated asset-import UI tests. */
  listAssetImportBooks?: typeof import("./data/asset-import").listAssetImportBooks;
  /** Explicit host surface; controls layout and dismissal without changing business task ownership. */
  presentation?: "modal" | "floating" | "embedded";
  /** One-shot recovery entry hint. This neither selects a purpose nor authorizes a restore. */
  takeInitialWorkflow?: () => "restore" | undefined;
  /** Host-owned dismissal for embedded Settings. Closing only disposes this view. */
  onClose?: (restoreFocus?: boolean) => void;
}

export function getBackupRestoreTaskState(plugin: object): BackupRestoreTaskSnapshot;
export function subscribeBackupRestoreTaskState(plugin: object, listener: (snapshot: BackupRestoreTaskSnapshot) => void): () => void;
export function disposeBackupRestoreTaskState(plugin: object): void;
export function mountBackupRestoreSettings(plugin: object, container: HTMLElement, dependencies?: BackupRestoreUiDependencies): {
  /** Returns true when a local layer or IME owns Escape; closing is otherwise the host's responsibility. */
  handleEscape?(event: KeyboardEvent): boolean;
  dispose(): void;
};
