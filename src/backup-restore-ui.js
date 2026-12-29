import { createEl } from "./document-elements";
import { isComposingKey } from "./keyboard-composition";
import { beginClipboardWrite } from "./clipboard-write";
import { isWorkspaceRoot } from "./data/workspace-location";
import { artifactWorkspaceRoot, isInternalArtifactRoot } from "./data/v3-paths";
import { englishCount, getUiLocale, uiText } from "./i18n";
import { ObsidianVaultAdapter } from "./data/obsidian-vault-adapter";
import { verifyBackupPackage, captureBackupDirectoryPath } from "./data/backup-package";
import { previewRestoreNew, verifyStagedRestoreNew } from "./data/backup-restore";
import { createPublicationService } from "./data/publication-service";
import { EpubPublicationAdapter } from "./publication/epub-publication-adapter";
import { artifactBasename, backupRootName, isBackupRoot, isRestoreStageRoot, isRestoreActivationRoot, isPreservationRoot } from "./data/v3-paths";
import { capturePreservationRequest } from "./data/backup-preservation";
import { discoverBackupPackages } from "./data/backup-discovery";
import { BACKUP_STREAM_LIMITS, exportBackupArchiveToTarget } from "./data/backup-transfer";
import { createDomainError, errorResult, okResult, isStableId } from "./data/contracts";
import { listAssetImportBooks, readAssetImportSourceNote } from "./data/asset-import";
import { listBackupSourceNotes, readBackupSourceNote } from "./data/backup-note-preview";
import { isInternalAssetImportRoot } from "./data/asset-import-cleanup";
import { openBackupArchiveSource, openBackupDirectorySource, openBackupVaultSource, holdBackupSource, resolveBackupSource, releaseBackupSource, retainBackupSource, isBackupSourceId } from "./data/backup-source";
import { captureCompletedRestoreCleanupRequest, previewBackupSourceNew } from "./data/backup-restore";
import { getLastBackupFileTargetCapabilityReport } from "./backup-file-target";
const isSelectedBackupRoot = root => isBackupRoot(root) || isBackupSourceId(root);

const taskStates = new WeakMap();
const METADATA_TASKS = new Set(["books", "discover", "preview", "inspect-restore", "asset-books", "asset-refresh", "asset-cleanup-list", "asset-cleanup-preview", "asset-original-list", "asset-original-preview", "restore-original-preview", "record-review-preview"]);
// Maintenance outcomes are independent of the last data operation, not a new history store.
const MAINTENANCE_TASKS = new Set(["asset-cleanup", "finish-restore"]);
const WORKSPACE_RESTORE_TASKS = new Set(["restore", "activate", "continue-restore", "settle-restore", "enable-restored"]);
const WAIT_PHASES = new Set(["waiting", "checking", "copying", "checking-source", "settling", "verifying"]);
const ASSET_STATUSES = new Set(["new", "reuse", "existing", "candidate", "published", "failed", "unprocessed"]);
const EXISTING_BOOK_ACTIONS = new Set(["restore-source", "return-to-library", "restore-source-and-return"]);
const canWriteAssetPlan = plan => plan?.status === "new" || plan?.status === "reuse";
const assetHasConfirmedEffects = item => item.status === "published" || item.sourceRestoredShelfUnconfirmed === true;

function existingBookImpact(action) {
  return uiText(action === "restore-source" ? "Restore the original EPUB; keep current reading records"
    : action === "return-to-library" ? "Return this book to the library; keep current reading records"
      : "Restore the original EPUB and return this book to the library; keep current reading records");
}
function assetOutcomeCounts(books) {
  const published = books.filter(book => book.status === "published");
  return {
    added: published.filter(book => !book.existingBookAction && !book.sourceMissing).length,
    records: published.filter(book => !book.existingBookAction && book.sourceMissing).length,
    restored: published.filter(book => !!book.existingBookAction).length,
    existing: books.filter(book => book.status === "existing").length,
    review: books.filter(book => ["candidate", "failed"].includes(book.status)).length,
    unprocessed: books.filter(book => book.status === "unprocessed").length,
  };
}
const PROFILE_OPTIONS = [
  ["full", "Books and reading data (recommended)"],
  ["workspace", "Reading data only, without original books"],
  ["knowledge", "Readable Markdown notes only"],
];

function stateFor(plugin) {
  let state = taskStates.get(plugin);
  if (!state) {
    state = {
      plugin,
      disposed: plugin?._dataDisposed === true,
      current: null,
      lastResult: null,
      lastBusinessResult: null,
      exportFile: null,
      selectionError: "",
      listeners: new Set(),
      backupChoices: [],
      selectedBackupRoot: "",
      sourceDisplay: null,
      backupOptions: null,
      restorePreview: null,
      restoreResume: null,
      stagedRoot: "",
      bookChoices: null,
      workflow: "backup",
      panelView: "form",
      lastMaintenanceResult: null,
      assetFilter: "",
      assetEligibility: null,
      sourceMode: "zip",
      choosingSource: true,
      assetSelectionVisible: true,
      assetSource: null,
      assetSelectedIds: [],
      assetPositionIds: new Set(),
      assetCatalogChanged: "",
      assetCatalogNotice: "",
      assetResultSource: null,
      assetInspectionError: "",
      assetInspectionTechnical: "",
      assetLoadRequestedRoot: "",
      assetAutoLoadRoot: "",
      pendingAssetRefresh: "",
      assetCleanupCandidates: null,
      assetCleanupScope: null,
      assetCleanupPreview: null,
      assetOriginalOperations: null,
      assetOriginalScope: null,
      assetContinuationPreview: null,
      assetContinuationChecked: false,
    };
    taskStates.set(plugin, state);
  }
  if (plugin?._dataDisposed === true) state.disposed = true;
  if (plugin && typeof plugin._disposeV3MaintenanceJob !== "function") {
    plugin._disposeV3MaintenanceJob = () => disposeBackupRestoreTaskState(plugin);
  }
  return state;
}

function safeAssetBookResult(item) {
  if (!item || typeof item !== "object") return null;
  const result = {
    bookId: typeof item.bookId === "string" ? item.bookId : "",
    status: ASSET_STATUSES.has(item.status) ? item.status : "failed",
    association: item.association === "proven" ? "proven" : "unproven",
    sourceMissing: item.sourceMissing === true,
    needsReview: item.needsReview === true,
    receiptPending: item.receiptPending === true,
    ...(EXISTING_BOOK_ACTIONS.has(item.existingBookAction) ? { existingBookAction: item.existingBookAction } : {}),
    ...(item.readingRecordsDiffer === true ? { readingRecordsDiffer: true } : {}),
    ...(item.sourceStagingRetained === true ? { sourceStagingRetained: true } : {}),
    ...(item.originalOperationRetained === true ? { originalOperationRetained: true } : {}),
    ...(item.sourceRestoredShelfUnconfirmed === true && item.status === "failed" ? { sourceRestoredShelfUnconfirmed: true } : {}),
    ...(item.readingStatePolicy === "from-backup" ? { readingStatePolicy: "from-backup",
      ...(["available", "not-saved"].includes(item.savedPosition) ? { savedPosition: item.savedPosition } : {}) } : {}),
    ...(item.cleanup && isInternalAssetImportRoot(item.cleanup.root) && ["removed", "retained"].includes(item.cleanup.status)
      ? { cleanup: { root: item.cleanup.root, status: item.cleanup.status,
        ...(typeof item.cleanup.reason === "string" ? { reason: item.cleanup.reason.slice(0, 512) } : {}) } } : {}),
    reason: typeof item.reason === "string" ? item.reason.slice(0, 512) : "",
  };
  return result.bookId ? result : null;
}

function snapshotOf(state) {
  const operation = state.current;
  return {
    operation: operation ? {
      kind: operation.kind,
      phase: operation.progress?.phase || operation.phase,
      status: operation.status,
      completed: operation.progress?.completed,
      total: operation.progress?.total,
      bytes: operation.progress?.bytes,
      totalBytes: operation.progress?.totalBytes,
      startedAt: operation.startedAt,
      request: operation.request ? structuredClone(operation.request) : undefined,
      ...(Array.isArray(operation.assetResults) ? { books: operation.assetResults.map(safeAssetBookResult).filter(Boolean) } : {}),
    } : null,
    lastResult: state.lastResult ? structuredClone(state.lastResult) : null,
    lastBusinessResult: state.lastBusinessResult ? structuredClone(state.lastBusinessResult) : null,
  };
}

function notify(state) {
  const snapshot = snapshotOf(state);
  try {
    state.plugin?._v3MaintenanceChanged?.({
      savingPaused: !state.disposed && (snapshot.operation?.kind === "preserve"
        || snapshot.operation?.kind === "create" && WAIT_PHASES.has(snapshot.operation.phase)),
      taskKind: snapshot.operation?.kind,
    });
  } catch (error) { console.error("GlossTrail: could not update backup save-wait feedback", error); }
  for (const listener of [...state.listeners]) {
    try { listener(snapshotOf(state)); } catch (error) { console.error("GlossTrail: backup task listener failed", error); }
  }
}

/** Snapshot current app-owned backup work for Reader feedback or a remounted Settings view. */
export function getBackupRestoreTaskState(plugin) {
  return snapshotOf(stateFor(plugin));
}

/** Subscribe to app-owned task changes. Unsubscribing never stops the underlying task. */
export function subscribeBackupRestoreTaskState(plugin, listener) {
  if (typeof listener !== "function") return () => {};
  const state = stateFor(plugin);
  state.listeners.add(listener);
  try { listener(snapshotOf(state)); } catch (error) { console.error("GlossTrail: backup task listener failed", error); }
  return () => state.listeners.delete(listener);
}

function releaseExportFile(state) {
  const exported = state.exportFile;
  state.exportFile = null;
  exported?.revoke?.();
  if (exported?.target) void exported.target.release().catch((error) => {
    console.error("GlossTrail: could not release the temporary backup file", error);
  });
}

/** Stop app-owned work on plugin unload; ordinary Settings hide/redraw only unsubscribes. */
export function disposeBackupRestoreTaskState(plugin) {
  const state = taskStates.get(plugin);
  if (!state) return;
  state.disposed = true;
  state.assetCleanupCandidates = null;
  state.assetCleanupScope = null;
  state.assetCleanupPreview = null;
  // A dispatched import may still need its source to independently settle after Stop/unload.
  if (!state.current) releaseBackupSource(plugin);
  releaseExportFile(state);
  if (state.current && state.current.status === "running") {
    state.current.status = "stopping";
    state.current.controller.abort();
  }
  notify(state);
  state.listeners.clear();
}

function element(parent, tag, className = "", text) {
  const node = createEl(parent.ownerDocument, tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  parent.appendChild(node);
  return node;
}

function button(parent, className, label) {
  const node = element(parent, "button", className, label);
  node.type = "button";
  return node;
}

function setText(parent, text) {
  parent.textContent = text == null ? "" : String(text);
}

function nativeErrorText(error) {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return uiText("unknown");
  if (error.code === "partial" && error.cause?.kind === "backup-archive-unconfirmed") {
    return error.cause.error?.code === "conflict"
      ? uiText("The backup source changed during the operation. This output was not confirmed.")
      : uiText("The output could not be fully verified. Keep any file that was created for review.");
  }
  if (error.code === "security-rejected" && ["backup manifest exceeds transfer limits", "export ZIP exceeds range-transfer limits"].includes(error.message)) {
    return uiText("The selected contents exceed the ZIP size or entry limits. Nothing was silently skipped.");
  }
  if (error.name === "BackupFileTargetError") {
    if (error.code === "unsupported") return uiText("This device does not provide a supported file destination or temporary file sharing capability.");
    if (error.code === "existing-file") return uiText("Choose a new file name. Existing files were not overwritten.");
  }
  return error.message || error.code || uiText("unknown");
}

function unwrapResult(result) {
  if (result && typeof result === "object" && result.ok === false) throw result.error;
  if (result && typeof result === "object" && result.ok === true) return result.value;
  throw new Error(uiText("The backup task returned an invalid result."));
}

function safeNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function validAssetBookId(value) { return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function validSha256(value) { return typeof value === "string" && /^[0-9a-f]{64}$/.test(value); }

function assetSourceSummary(value, expectedRoot) {
  if (!value || typeof value !== "object" || value.root !== expectedRoot || !isSelectedBackupRoot(value.root)
    || !validSha256(value.manifestSha256) || !["workspace", "full"].includes(value.profile)
    || !validAssetBookId(value.sourceWorkspaceId) || !Array.isArray(value.books) || value.books.length > 10000) {
    throw new Error(uiText("The selected package book list could not be confirmed."));
  }
  const seen = new Set();
  const books = value.books.map((book) => {
    if (!validAssetBookId(book?.bookId) || typeof book.title !== "string" || typeof book.hasNote !== "boolean" || seen.has(book.bookId)) {
      throw new Error(uiText("The selected package book list could not be confirmed."));
    }
    seen.add(book.bookId);
    return { bookId: book.bookId, title: book.title.slice(0, 512), hasNote: book.hasNote };
  });
  return { root: value.root, manifestSha256: value.manifestSha256, profile: value.profile,
    sourceWorkspaceId: value.sourceWorkspaceId, books };
}

function originalAssetOperations(value, bookId) {
  if (!Array.isArray(value) || value.length > 32) throw new Error(uiText("The original book operation could not be verified. Files were left unchanged."));
  const roots = new Set();
  return value.map(item => {
    if (!isInternalAssetImportRoot(item?.operationRoot) || !validAssetBookId(item.bookId) || bookId && item.bookId !== bookId
      || !["reset", "from-backup"].includes(item.readingStatePolicy) || !["pending", "published"].includes(item.responsibility)
      || roots.has(item.operationRoot)) throw new Error(uiText("The original book operation could not be verified. Files were left unchanged."));
    roots.add(item.operationRoot);
    return { operationRoot: item.operationRoot, bookId: item.bookId, readingStatePolicy: item.readingStatePolicy, responsibility: item.responsibility };
  });
}

function assetContinuationSummary(value, request) {
  const roles = ["source", "note", "state", "book"];
  if (!value || value.operationRoot !== request.operationRoot || value.bookId !== request.bookId
    || !["reset", "from-backup"].includes(value.readingStatePolicy) || !["continue", "settle", "source-required"].includes(value.status)
    || typeof value.previewId !== "string" || !/^[0-9a-f-]{36}$/.test(value.previewId) || typeof value.sourceMissing !== "boolean"
    || value.readingStatePolicy === "from-backup" && !["available", "not-saved"].includes(value.savedPosition)
    || ![value.publishedRoles, value.remainingRoles].every(items => Array.isArray(items) && items.length <= 4 && new Set(items).size === items.length
      && items.every(item => roles.includes(item)))) throw new Error(uiText("The original book operation could not be verified. Files were left unchanged."));
  return { operationRoot: value.operationRoot, bookId: value.bookId, readingStatePolicy: value.readingStatePolicy,
    status: value.status, publishedRoles: [...value.publishedRoles], remainingRoles: [...value.remainingRoles], sourceMissing: value.sourceMissing,
    ...(value.readingStatePolicy === "from-backup" ? { savedPosition: value.savedPosition } : {}) };
}

function assetPlanSummary(plan, root, bookId, manifestSha256, allowChangedManifest = false, readingStatePolicy = "reset") {
  if (!plan || typeof plan !== "object" || plan.root !== root || plan.bookId !== bookId
    || (plan.readingStatePolicy ?? "reset") !== readingStatePolicy
    || readingStatePolicy === "from-backup" && !["available", "not-saved"].includes(plan.savedPosition)
    || !["new", "reuse", "existing", "candidate"].includes(plan.status) || !validSha256(plan.token)
    || (plan.status === "reuse" ? !EXISTING_BOOK_ACTIONS.has(plan.existingBookAction) || !validSha256(plan.existingBookSha256)
      : plan.existingBookAction !== undefined || plan.existingBookSha256 !== undefined)
    || plan.readingRecordsDiffer !== undefined && plan.readingRecordsDiffer !== true
    || plan.canReviewReadingRecords !== undefined && (plan.canReviewReadingRecords !== true
      || !["candidate", "reuse"].includes(plan.status)
      || plan.status === "reuse" && (!plan.existingBookAction || plan.readingRecordsDiffer !== true))
    || plan.existingOriginalMissing !== undefined && typeof plan.existingOriginalMissing !== "boolean"
    || !validSha256(plan.manifestSha256) || !allowChangedManifest && plan.manifestSha256 !== manifestSha256
    || typeof plan.sourceMissing !== "boolean"
    || !["proven", "unproven"].includes(plan.association) || !Array.isArray(plan.reasons)
    || plan.reasons.some((reason) => typeof reason !== "string")) {
    throw new Error(uiText("A selected book could not be checked safely. No book was imported."));
  }
  return { root, bookId, status: plan.status, token: plan.token, manifestSha256: plan.manifestSha256,
    ...(plan.canReviewReadingRecords === true ? { canReviewReadingRecords: true } : {}),
    ...(plan.existingBookAction ? { existingBookAction: plan.existingBookAction, existingBookSha256: plan.existingBookSha256 } : {}),
    ...(plan.readingRecordsDiffer ? { readingRecordsDiffer: true } : {}),
    ...(plan.existingOriginalMissing === true ? { existingOriginalMissing: true } : {}),
    ...(readingStatePolicy === "from-backup" ? { readingStatePolicy, savedPosition: plan.savedPosition } : {}),
    ...(plan.originalOperations !== undefined ? { originalOperations: originalAssetOperations(plan.originalOperations, bookId) } : {}),
    sourceMissing: plan.sourceMissing, association: plan.association, reasons: plan.reasons.slice(0, 20).map(reason => reason.slice(0, 512)) };
}

function assetImpact(plan) {
  return JSON.stringify({ status: plan.status, sourceMissing: plan.sourceMissing, association: plan.association, reasons: plan.reasons,
    readingStatePolicy: plan.readingStatePolicy || "reset", savedPosition: plan.savedPosition, originalOperations: plan.originalOperations,
    existingBookAction: plan.existingBookAction, existingBookSha256: plan.existingBookSha256, readingRecordsDiffer: plan.readingRecordsDiffer,
    existingOriginalMissing: plan.existingOriginalMissing });
}

function safeProgress(progress) {
  if (!progress || typeof progress !== "object" || ![
    "waiting", "checking", "copying", "checking-source", "verifying", "locators", "settling", "packing",
  ].includes(progress.phase)) return null;
  const snapshot = { phase: progress.phase };
  for (const key of ["completed", "total", "bytes", "totalBytes"]) {
    if (Number.isFinite(progress[key]) && progress[key] >= 0) snapshot[key] = progress[key];
  }
  return snapshot;
}

function current(state, operation) {
  return state.current === operation && !operation.settled;
}

function updateProgress(state, operation, progress) {
  if (!current(state, operation)) return;
  const next = safeProgress(progress);
  if (!next) return;
  operation.progress = next;
  notify(state);
}

function isCancelled(error) {
  return error?.code === "cancelled" || error?.name === "AbortError";
}

async function archiveHostCall(context, action) {
  if (context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
  try {
    const value = await action();
    return okResult(context.operationId, value);
  } catch (cause) {
    return errorResult(context.operationId, createDomainError(isCancelled(cause) ? "cancelled" : "failed", {
      message: nativeErrorText(cause), cause,
    }));
  }
}

function archiveReadableSource(source) {
  return { size: source.size, read: (offset, length, context) => archiveHostCall(context, async () => {
    const bytes = await source.read(offset, length);
    if (!ArrayBuffer.isView(bytes) || bytes.byteLength !== length) throw new Error(uiText("The selected backup file changed while it was being read."));
    return Uint8Array.from(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }) };
}

export function archiveFileSource(file, view) {
  const size = file.size;
  if (!Number.isSafeInteger(size) || size < 1 || size > BACKUP_STREAM_LIMITS.maxArchiveBytes) {
    throw new Error(uiText("Choose a ZIP backup no larger than {0} bytes.", BACKUP_STREAM_LIMITS.maxArchiveBytes));
  }
  if (typeof file.slice !== "function") throw new Error(uiText("This device could not read the selected backup file."));
  return archiveReadableSource({ size, async read(offset, length) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
      || offset + length > size || length > BACKUP_STREAM_LIMITS.maxChunkBytes) throw new Error(uiText("The selected backup file could not be read safely."));
    const part = file.slice(offset, offset + length);
    const buffer = typeof part.arrayBuffer === "function" ? await part.arrayBuffer() : await new Promise((resolve, reject) => {
      if (typeof view?.FileReader !== "function") { reject(new Error(uiText("This device could not read the selected backup file."))); return; }
      const reader = new view.FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error(uiText("This device could not read the selected backup file.")));
      reader.onabort = () => reject({ code: "cancelled" });
      reader.readAsArrayBuffer(part);
    });
    return new Uint8Array(buffer);
  } });
}

function archiveSummary(operation, value) {
  if (value?.kind !== "backup-archive-saved" || !validPackageReport({ ...value, root: "" })
    || !/^[0-9a-f]{64}$/.test(value.manifestSha256) || !Number.isSafeInteger(value.byteLength)
    || value.byteLength < 1 || value.byteLength > BACKUP_STREAM_LIMITS.maxArchiveBytes
    || typeof value.fileName !== "string" || !value.fileName
    || !["chosen-file", "system-share"].includes(value.destination)
    || value.destination === "system-share" && typeof value.downloadToken !== "string") {
    throw new Error(uiText("The exported backup could not be confirmed."));
  }
  if (operation.kind === "create" && (value.manifest.profile !== operation.request.profile || value.bookId !== operation.request.bookId)) {
    throw new Error(uiText("The backup result did not match the selected contents."));
  }
  if (operation.kind === "export" && (value.sourceRoot !== operation.root
    || value.manifestSha256 !== operation.request?.manifestSha256)) {
    throw new Error(uiText("The exported backup could not be confirmed."));
  }
  return { ...packageSummary(value), fileName: value.fileName, archiveBytes: value.byteLength,
    delivery: value.destination === "chosen-file" ? "saved" : "prepared", downloadToken: value.downloadToken,
    releaseWarning: typeof value.releaseWarning === "string" ? value.releaseWarning : "" };
}

function validPackageReport(report) {
  return !!report && Array.isArray(report.manifest?.files) && Array.isArray(report.inventory?.issues)
    && report.inventory?.counts && typeof report.root === "string" && typeof report.manifestSha256 === "string"
    && Number.isFinite(report.inventory.counts.books) && Number.isFinite(report.inventory.counts.notes)
    && Number.isFinite(report.inventory.counts.states) && Number.isFinite(report.inventory.counts.annotations)
    && Number.isFinite(report.inventory.counts.bookmarks) && Number.isFinite(report.inventory.counts.sources);
}

function plainCounts(counts = {}) {
  return {
    books: safeNumber(counts.books),
    notes: safeNumber(counts.notes),
    states: safeNumber(counts.states),
    annotations: safeNumber(counts.annotations),
    bookmarks: safeNumber(counts.bookmarks),
    sources: safeNumber(counts.sources),
  };
}

function packageSummary(report) {
  const files = Array.isArray(report?.manifest?.files) ? report.manifest.files : [];
  const counts = plainCounts(report?.inventory?.counts);
  return {
    root: typeof report?.root === "string" ? report.root : "",
    createdAt: typeof report?.manifest?.createdAt === "string" ? report.manifest.createdAt : "",
    backupId: typeof report?.manifest?.backupId === "string" ? report.manifest.backupId : "",
    workspaceId: isStableId(report?.manifest?.workspaceId) ? report.manifest.workspaceId : "",
    profile: typeof report?.manifest?.profile === "string" ? report.manifest.profile : "",
    manifestSha256: typeof report?.manifestSha256 === "string" ? report.manifestSha256 : "",
    files: files.length,
    bytes: files.reduce((total, file) => total + safeNumber(file?.bytes), 0),
    counts,
    sourceFiles: files.filter((file) => file?.kind === "source").length,
    issues: Array.isArray(report?.inventory?.issues) ? report.inventory.issues.map((issue) => ({
      path: typeof issue?.path === "string" ? issue.path : ".",
      rule: typeof issue?.rule === "string" ? issue.rule : "unknown",
      severity: issue?.severity === "error" ? "error" : "warning",
    })) : [],
  };
}

function restoreSummary(report) {
  const summary = packageSummary(report);
  summary.canStage = report?.canStage === true;
  summary.blockers = Array.isArray(report?.blockers) ? report.blockers.map(String) : [];
  summary.targetRoot = isWorkspaceRoot(report?.targetRoot) ? report.targetRoot : "";
  return summary;
}

function stageSummary(report) {
  const summary = packageSummary(report);
  summary.stageRoot = typeof report?.root === "string" ? report.root : "";
  summary.activated = report?.activated === false ? false : null;
  summary.identityPolicy = report?.identityPolicy === "pending" ? "pending" : "unknown";
  summary.activationBlockers = Array.isArray(report?.activationBlockers) ? report.activationBlockers.map(String) : [];
  summary.locatorChecks = Array.isArray(report?.locatorChecks) ? report.locatorChecks.map((check) => ({
    bookId: typeof check?.bookId === "string" ? check.bookId : "",
    kind: typeof check?.kind === "string" ? check.kind : "unknown",
    status: typeof check?.status === "string" ? check.status : "unavailable",
  })) : [];
  return summary;
}

function pendingRestoreForStage(plugin, root) {
  const records = plugin._v3RestoreActivationInspection?.records || [];
  const matches = records.filter((item) => item.status === "pending" && item.stageRoot === root);
  if (matches.length !== 1) return null;
  const pending = matches[0];
  return records.every((item) => item === pending || item.status === "settled") ? pending : null;
}

function canActivateRestore(plugin, settlement = false, explicitOptIn = false) {
  const binding = plugin._v3WorkspaceBinding;
  const reviewablePin = !plugin._v3ExpectedWorkspaceId || binding?.kind === "bound" && binding.workspaceId === plugin._v3ExpectedWorkspaceId
    || binding?.kind === "invalid" && binding.readable === true || settlement;
  return (plugin.settings?.v3DataEnabled === true || explicitOptIn) && plugin._v3RuntimeState?.enabled !== true
    && reviewablePin && !plugin._v3WorkspaceId && !plugin._v3BindingOperation
    && !plugin._v3WorkspaceRecoveryState?.checkpoint && !plugin._v3WorkspaceRecoveryState?.invalid
    && !plugin._v3RecoveryVolatileCheckpoint && !plugin._v3WorkspaceRecoveryOperation && !plugin._v3RestoreActivation
    && !plugin._v3LibraryCreation && !plugin._v3InitializationAttempt && !plugin._v3InitializationContinuation && !plugin._v3WorkspaceRetry && !plugin._v3RestoreReloadRequired
    && (settlement || !plugin._v3RestoreActivationInspection?.blocked)
    && typeof (settlement ? plugin._settleV3RestoreActivationFromSettings : plugin._activateV3StagedRestoreFromSettings) === "function";
}

function discoverySummary(choices) {
  if (!Array.isArray(choices)) throw new Error(uiText("Backup discovery returned an invalid list."));
  return choices.map((choice) => {
    const manifest = choice?.manifest;
    const files = Array.isArray(manifest?.files) ? manifest.files : [];
    return {
      root: typeof choice?.root === "string" ? choice.root : "",
      kind: choice?.kind === "restore" ? "restore" : "backup",
      status: ["unverified", "incomplete", "invalid"].includes(choice?.status) ? choice.status : "invalid",
      message: typeof choice?.message === "string" ? choice.message : "",
      createdAt: typeof manifest?.createdAt === "string" ? manifest.createdAt : "",
      backupId: typeof manifest?.backupId === "string" ? manifest.backupId : "",
      profile: typeof manifest?.profile === "string" ? manifest.profile : "",
      files: files.length,
      sources: files.filter((file) => file?.kind === "source").length,
    };
  });
}

function assetFailureSubject(error) {
  if (["workspace-identity-changed", "workspace-marker-identity-mismatch"].includes(error?.cause?.kind)) return "target";
  if (error?.cause?.kind === "backup-package-issues") return "source-unverified";
  return "availability";
}

function archiveFailureDetails(error) {
  const messages = [], seen = new Set();
  for (let depth = 0, cause = error; depth < 4 && cause !== undefined && !seen.has(cause); depth++) {
    seen.add(cause);
    const text = (typeof cause?.message === "string" ? cause.message : typeof cause?.code === "string" ? cause.code : String(cause)).slice(0, 1024);
    if (text && !messages.includes(text)) messages.push(text);
    cause = cause?.cause?.error ?? cause?.cause;
  }
  return messages.join("\n");
}

function failureSummary(error) {
  const summary = { message: nativeErrorText(error), code: typeof error?.code === "string" ? error.code : "" };
  const cause = error?.cause;
  if (typeof cause?.root === "string") summary.root = cause.root;
  else if (typeof cause?.cause?.root === "string") summary.root = cause.cause.root;
  return summary;
}

function backupBlockerSummary(error, request) {
  const inventory = error?.cause?.inventory;
  if (error?.code !== "security-rejected" || !inventory || inventory.canPackage !== false
    || !PROFILE_OPTIONS.some(([profile]) => profile === request?.profile)
    || inventory.profile !== request.profile || inventory.bookId !== request.bookId
    || !validAssetBookId(inventory.workspaceId) || !Array.isArray(inventory.issues)
    || !inventory.issues.every(issue => issue && typeof issue.path === "string" && typeof issue.rule === "string"
      && ["error", "warning"].includes(issue.severity) && (issue.bookId === undefined || validAssetBookId(issue.bookId)))) return null;
  const blockers = inventory.issues.filter(issue => issue.severity === "error");
  if (!blockers.length) return null;
  // Only the direct, pre-copy rejection carries this inventory. Retained partial failures are not safe fallback offers.
  return { workspaceId: inventory.workspaceId,
    onlyMissingSources: request.profile === "full" && blockers.every(issue => issue.rule === "source-missing"),
    issues: inventory.issues.map(({ path, rule, severity, bookId }) => ({ path, rule, severity, ...(bookId ? { bookId } : {}) })) };
}

function preservationChoices(inventory) {
  const choices = [], issues = new Map();
  for (const issue of inventory.issues) {
    if (!issues.has(issue.path)) issues.set(issue.path, new Set());
    issues.get(issue.path).add(issue.rule);
  }
  for (const file of inventory.files) {
    const rules = [...(issues.get(file.path) || [])];
    if (!rules.length) continue;
    const request = capturePreservationRequest({ files: [{ path: file.path, bytes: file.bytes, sha256: file.sha256, rules }] });
    if (request) choices.push(request.files[0]);
  }
  return choices;
}

function restoreCleanupSummary(value, root, candidate = false) {
  if (value === undefined) return undefined;
  if (!isRestoreActivationRoot(root) || candidate && !isInternalArtifactRoot(root)) {
    throw new Error(uiText("The restore cleanup result could not be confirmed."));
  }
  const path = candidate
    ? `${artifactWorkspaceRoot(root)}/workspace/artifacts/ob-ebook-staging-${artifactBasename(root).slice("ob-ebook-restore-activation-".length)}` : root;
  if (!value || !["retired", "retained"].includes(value.status) || value.path !== path) {
    throw new Error(uiText("The restore cleanup result could not be confirmed."));
  }
  return { status: value.status, path, ...(typeof value.reason === "string" ? { reason: value.reason.slice(0, 160) } : {}) };
}

function summarizeSuccess(operation, value) {
  switch (operation.kind) {
    case "import": {
      const report = value?.report, preview = value?.preview;
      if (!validPackageReport(report) || !isSelectedBackupRoot(report.root) || preview?.kind !== "restore-preview"
        || !validPackageReport(preview) || preview.root !== report.root || preview.manifestSha256 !== report.manifestSha256
        || !["backup-verified", "backup-source-verified"].includes(report.kind) || preview.targetRoot !== (operation.targetRoot || "ob-ebook")
        || !/^[0-9a-f]{64}$/.test(report.manifestSha256)
        || !Array.isArray(preview.blockers) || typeof preview.canStage !== "boolean") throw new Error(uiText("The imported backup could not be confirmed."));
      return { ...packageSummary(report), directSource: isBackupSourceId(report.root), preview: restoreSummary(preview) };
    }
    case "export": {
      if (value?.kind === "backup-archive-saved") return archiveSummary(operation, value);
      if (value?.root !== operation.root || typeof value.fileName !== "string" || !value.fileName
        || !/^[0-9a-f]{64}$/.test(value.manifestSha256)) throw new Error(uiText("The exported backup could not be confirmed."));
      if (typeof value.downloadToken !== "string") throw new Error(uiText("The exported backup could not be confirmed."));
      return { root: value.root, fileName: value.fileName, manifestSha256: value.manifestSha256, downloadToken: value.downloadToken };
    }
    case "create": {
      if (value?.kind === "backup-archive-saved") return archiveSummary(operation, value);
      if (value?.kind !== "backup-created" || !validPackageReport(value) || !isBackupRoot(value.root)) throw new Error(uiText("The created backup result was invalid."));
      if (value.manifest.profile !== operation.request.profile || value.bookId !== operation.request.bookId) throw new Error(uiText("The backup result did not match the selected contents."));
      return { ...packageSummary(value),
        ...(value.archive ? { archive: summarizeSuccess({ kind: "export", root: value.root }, value.archive) } : {}),
        archiveError: typeof value.archiveError === "string" ? value.archiveError : "", folderOnly: value.folderOnly === true };
    }
    case "preserve": {
      const request = capturePreservationRequest({ files: value?.files?.map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256, rules: file.rules })) });
      if (value?.kind !== "backup-findings-preserved" || !isPreservationRoot(value.root) || !request
        || !/^[0-9a-f]{64}$/.test(value.reportSha256) || request.files.length !== operation.request.files.length
        || request.files.some(file => !operation.request.files.some(selected => selected.path === file.path
          && selected.bytes === file.bytes && selected.sha256 === file.sha256 && JSON.stringify(selected.rules) === JSON.stringify(file.rules)))) {
        throw new Error(uiText("The preservation result did not match the selected files."));
      }
      return { root: value.root, reportSha256: value.reportSha256, files: request.files };
    }
    case "discover": return discoverySummary(value);
    case "preview": {
      if (value?.kind !== "restore-preview" || !validPackageReport(value) || !Array.isArray(value.blockers)
        || typeof value.canStage !== "boolean" || value.targetRoot !== (operation.targetRoot || "ob-ebook") || !isSelectedBackupRoot(value.root)) throw new Error(uiText("The restore preview result was invalid."));
      const summary = restoreSummary(value);
      if (value.root !== operation.root) throw new Error(uiText("The preview did not match the selected backup."));
      return summary;
    }
    case "stage":
    case "inspect-restore":
    case "verify-stage": {
      if (value?.kind !== "restore-staged" || !validPackageReport(value) || value.activated !== false || value.identityPolicy !== "pending"
        || !Array.isArray(value.activationBlockers) || !Array.isArray(value.locatorChecks) || !isRestoreStageRoot(value.root)) throw new Error(uiText("The prepared restore result was invalid."));
      const summary = stageSummary(value);
      if (operation.kind === "stage" && summary.manifestSha256 !== operation.request.manifestSha256) throw new Error(uiText("The prepared restore did not match the verified preview."));
      if (["verify-stage", "inspect-restore"].includes(operation.kind) && summary.stageRoot !== operation.root) throw new Error(uiText("The recovery-copy check did not match the selected folder."));
      return summary;
    }
    case "restore":
    case "activate":
    case "settle-restore":
    case "continue-restore": {
      if (operation.kind === "restore" && (value?.stageRoot !== operation.stageRoot
        || operation.evidenceRoot && value?.evidenceRoot !== operation.evidenceRoot
        || value?.manifestSha256 !== operation.request.manifestSha256)) throw new Error(uiText("The activated restore result did not match the confirmed recovery copy."));
      if (value?.kind !== "restore-activated" || !validPackageReport(value) || value.root !== (operation.targetRoot || "ob-ebook")
        || value.activated !== true || value.identityPolicy !== "preserve" || typeof value.workspaceId !== "string" || !value.workspaceId
        || (operation.kind === "restore" ? value.stageRoot !== operation.stageRoot
          : ["settle-restore", "continue-restore"].includes(operation.kind) ? value.evidenceRoot !== operation.request.root || value.stageRoot !== operation.root : value.stageRoot !== operation.request.root)
        || value.manifestSha256 !== operation.request.manifestSha256
        || !Array.isArray(value.locatorChecks)) throw new Error(uiText("The activated restore result did not match the confirmed recovery copy."));
      return { ...packageSummary(value), stageRoot: value.stageRoot, workspaceId: value.workspaceId, activated: true,
        identityPolicy: "preserve", runtimeReady: value.runtimeReady === true, associationPending: value.associationPending === true,
        runtimeRequiresReload: value.runtimeRequiresReload === true,
        runtimeError: typeof value.runtimeError === "string" ? value.runtimeError : "",
        ...(value.cleanup === undefined ? {} : { cleanup: restoreCleanupSummary(value.cleanup, value.evidenceRoot) }),
        ...(value.candidateCleanup === undefined ? {} : { candidateCleanup: restoreCleanupSummary(value.candidateCleanup, value.evidenceRoot, true) }),
        ...(typeof value.retainedEmptyRoot === "string" && /^ob-ebook-empty-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(artifactBasename(value.retainedEmptyRoot))
          ? { retainedEmptyRoot: value.retainedEmptyRoot } : {}), locatorChecks: stageSummary(value).locatorChecks };
    }
    case "finish-restore": {
      if (value?.kind !== "restore-cleanup" || value.root !== operation.request.root) throw new Error(uiText("The restore cleanup result could not be confirmed."));
      const cleanup = restoreCleanupSummary(value.cleanup, value.root);
      if (!cleanup) throw new Error(uiText("The restore cleanup result could not be confirmed."));
      return { root: value.root, cleanup };
    }
    case "enable-restored": {
      if (value !== true) throw new Error(uiText("The restored reading library could not be enabled; restored files were retained."));
      return { runtimeReady: true };
    }
    case "verify": {
      if (value?.kind !== "backup-verified" || !isBackupRoot(value.root) || value.root !== operation.root) throw new Error(uiText("The verified backup result was invalid."));
      return packageSummary(value);
    }
    case "inventory": {
      if (!value || !Array.isArray(value.files) || !Array.isArray(value.issues)) throw new Error(uiText("The saved-data check returned an invalid result."));
      const preserve = preservationChoices(value);
      return {
        preservationFiles: preserve.slice(0, 100),
        preservationTotal: preserve.length,
        profile: value.profile,
        bookId: value.bookId || "",
        canPackage: value.canPackage === true,
        files: value.files.length,
        issues: value.issues.map((issue) => ({
          path: typeof issue?.path === "string" ? issue.path : ".",
          rule: typeof issue?.rule === "string" ? issue.rule : "unknown",
          severity: issue?.severity === "error" ? "error" : "warning",
        })),
        counts: plainCounts(value.counts),
        fileRows: value.files.slice(0, 100).map((file) => ({
          path: typeof file?.path === "string" ? file.path : ".",
          bytes: safeNumber(file?.bytes),
        })),
        fileTotal: value.files.length,
      };
    }
    case "asset-cleanup-list": {
      if (!Array.isArray(value) || new Set(value.map(item => item?.root)).size !== value.length
        || value.some(item => !item || !isInternalAssetImportRoot(item.root) || !["completed", "empty"].includes(item.kind)
          || item.bookId !== undefined && !validAssetBookId(item.bookId))) throw new Error(uiText("The import process check could not be confirmed."));
      return { roots: value.map(item => ({ root: item.root, kind: item.kind, ...(item.bookId ? { bookId: item.bookId } : {}) })) };
    }
    case "asset-cleanup-preview": {
      if (!value || value.root !== operation.root || !isInternalAssetImportRoot(value.root) || !["completed", "empty"].includes(value.kind)
        || typeof value.previewId !== "string" || !/^[0-9a-f-]{36}$/.test(value.previewId)) throw new Error(uiText("The import process check could not be confirmed."));
      operation.assetCleanupPreview = { root: value.root, kind: value.kind, previewId: value.previewId };
      return { root: value.root, kind: value.kind };
    }
    case "asset-cleanup": {
      if (!value || value.root !== operation.root || !isInternalAssetImportRoot(value.root) || !["removed", "retained"].includes(value.status)
        || value.reason !== undefined && typeof value.reason !== "string") throw new Error(uiText("The import cleanup result could not be confirmed."));
      return { root: value.root, status: value.status, ...(value.reason ? { reason: value.reason.slice(0, 512) } : {}) };
    }
    case "asset-original-list": return { operations: originalAssetOperations(value) };
    case "asset-original-preview": return assetContinuationSummary(value, operation.request);
    case "asset-resume": {
      const preview = operation.assetContinuationPreview;
      if (!value || value.kind !== "asset-import" || value.bookId !== operation.request.bookId || value.status !== "published"
        || (value.readingStatePolicy ?? "reset") !== preview.readingStatePolicy
        || preview.readingStatePolicy === "from-backup" && value.savedPosition !== preview.savedPosition
        || typeof value.sourceMissing !== "boolean" || !["proven", "unproven"].includes(value.association)
        || !Array.isArray(value.reasons) || value.reasons.some(item => typeof item !== "string")) {
        throw new Error(uiText("The selected-book import result could not be confirmed."));
      }
      return { operationRoot: operation.request.operationRoot, workspaceId: operation.request.workspaceId,
        readingStatePolicy: preview.readingStatePolicy, books: [safeAssetBookResult({ ...value, needsReview: value.receiptPending === true,
          reason: value.reasons.join(", ") })], refreshPending: operation.refreshPending === true };
    }
    case "asset-books": return assetSourceSummary(value, operation.root);
    case "asset-import": {
      if (!value || typeof value !== "object" || value.root !== operation.request.root
        || value.manifestSha256 !== operation.request.manifestSha256 || value.workspaceId !== operation.request.workspaceId
        || !Array.isArray(value.books) || value.books.length !== operation.request.bookIds.length) {
        throw new Error(uiText("The selected-book import result could not be confirmed."));
      }
      const books = value.books.map((item, index) => {
        const result = safeAssetBookResult(item);
        if (!result || result.bookId !== operation.request.bookIds[index]) throw new Error(uiText("The selected-book import result could not be confirmed."));
        return result;
      });
      if (typeof value.refreshPending !== "boolean" || (value.status !== "completed" && value.status !== "partial")) {
        throw new Error(uiText("The selected-book import result could not be confirmed."));
      }
      return { status: value.status, root: operation.root, manifestSha256: operation.request.manifestSha256,
        workspaceId: operation.request.workspaceId, books, refreshPending: value.refreshPending,
        ...(operation.request.readingStatePolicy === "from-backup" ? { readingStatePolicy: "from-backup" } : {}),
        stopRequested: operation.status === "stopping" };
    }
    case "record-review-replace":
    case "record-review-continue":
    case "record-review-fill": {
      if (value?.kind !== "book-reading-records-imported" || value.bookId !== operation.request.bookId
        || value.workspaceId !== operation.request.workspaceId) throw new Error(uiText("Could not verify the operation result."));
      return { bookId: value.bookId, workspaceId: value.workspaceId, stagingRetained: value.stagingRetained === true };
    }
    case "asset-refresh": {
      if (value !== true) throw new Error(uiText("The reading views could not be refreshed."));
      return { refreshed: true };
    }
    case "books": return Array.isArray(value) ? value.map((book) => ({ bookId: String(book.bookId), title: String(book.metadata?.title || book.bookId) })) : [];
    default: return {};
  }
}

function projectAssetOutcomeEligibility(state, result) {
  const eligibility = state.assetEligibility;
  if (!eligibility || eligibility.root !== result?.root || eligibility.manifestSha256 !== result.manifestSha256 || !Array.isArray(result.books)) return;
  eligibility.plans = eligibility.plans.map(previous => {
    const item = result.books.find(book => book.bookId === previous.bookId);
    if (!item || item.status === "unprocessed") return previous;
    // Published/existing facts must not reappear as selectable new books when returning to the form.
    // Uncertain results stay blocked for an explicit original-operation check, never a bulk retry.
    const status = ["published", "existing"].includes(item.status) && !item.receiptPending && !item.needsReview ? "existing" : "candidate";
    return { ...previous, status, sourceMissing: item.sourceMissing, association: item.association,
      reasons: item.reason ? [item.reason] : [],
      ...(item.readingStatePolicy === "from-backup" ? { readingStatePolicy: item.readingStatePolicy, savedPosition: item.savedPosition } : {}) };
  });
}

function settle(state, operation, outcome, result, completedNormally) {
  if (!current(state, operation)) return;
  operation.settled = true;
  const finishedAt = new Date().toISOString();
  const taskResult = {
    kind: operation.kind,
    outcome,
    startedAt: operation.startedAt,
    finishedAt,
    request: operation.request ? structuredClone(operation.request) : undefined,
    result,
  };
  // A later read-only check may replace the latest result without retiring this verified ZIP.
  if (result?.downloadToken && state.exportFile?.token === result.downloadToken) state.exportFile.receipt = taskResult;
  // Inspecting the catalog is a continuation of verifying the source, not a new user action.
  // Keep the exact source result available after the background list becomes ready.
  const sourceResult = operation.kind === "asset-books" && completedNormally ? operation.sourceResult : null;
  state.lastResult = sourceResult || taskResult;
  if (MAINTENANCE_TASKS.has(operation.kind)) state.lastMaintenanceResult = taskResult;
  else if (!METADATA_TASKS.has(operation.kind) && operation.kind !== "import") state.lastBusinessResult = taskResult;
  // A partial book batch can settle normally. Keep its actual publication and refresh outcomes.
  if (completedNormally) {
    if (operation.kind === "discover") state.backupChoices = result;
    else if (operation.kind === "create" && isBackupRoot(result.root)) state.backupChoices = [{ ...result, kind: "backup", status: "verified" }, ...state.backupChoices.filter(item => item.root !== result.root)];
    else if (operation.kind === "preview") {
      state.choosingSource = false;
      state.restorePreview = result;
      state.sourceDisplay = { root: result.root, name: state.sourceDisplay?.root === result.root ? state.sourceDisplay.name : result.root };
      state.selectionError = "";
      const choice = state.backupChoices.find(item => item.root === result.root);
      if (choice) choice.status = "verified";
      else state.backupChoices.push({ ...result, kind: "backup", status: "verified" });
    } else if (operation.kind === "import") {
      state.choosingSource = false;
      state.assetSelectionVisible = true;
      state.selectedBackupRoot = result.root;
      state.sourceDisplay = { root: result.root, name: operation.request?.fileName || operation.request?.folderPath || result.root };
      if (!result.directSource) releaseBackupSource(state.plugin);
      state.assetAutoLoadRoot = "";
      state.restorePreview = result.preview;
      state.restoreResume = null;
      state.selectionError = "";
      state.backupChoices = [{ ...result, kind: "backup", status: "verified" }, ...state.backupChoices.filter(item => item.root !== result.root)];
    } else if (operation.kind === "inspect-restore") {
      state.choosingSource = false;
      state.restoreResume = result;
      state.stagedRoot = result.stageRoot;
      state.selectionError = "";
    } else if (operation.kind === "stage" || operation.kind === "verify-stage") state.stagedRoot = result.stageRoot;
    else if (operation.kind === "books") state.bookChoices = result;
    else if (operation.kind === "asset-books") {
      state.choosingSource = false;
      if (!operation.keepAssetResult) state.assetSelectionVisible = true;
      const prior = state.assetSource;
      if (state.restorePreview?.root === result.root && state.restorePreview.manifestSha256 !== result.manifestSha256) state.restorePreview = null;
      state.assetSource = result;
      const before = state.assetEligibility, after = operation.assetEligibility;
      // An explicit/background recheck may change either the selected action or its policy.
      // Preserve a checkmark only when the very same effect remains available.
      state.assetSelectedIds = state.assetSelectedIds.filter(bookId => {
        const position = state.assetPositionIds.has(bookId);
        const prior = (position ? before?.positions?.get(bookId) : before?.plans.find(plan => plan.bookId === bookId));
        const fresh = (position ? after?.positions?.get(bookId) : after?.plans.find(plan => plan.bookId === bookId));
        return canWriteAssetPlan(prior) && canWriteAssetPlan(fresh) && assetImpact(prior) === assetImpact(fresh);
      });
      state.assetPositionIds = new Set([...state.assetPositionIds].filter(bookId => after?.positions.has(bookId)));
      state.assetEligibility = after || null;
      state.assetLoadRequestedRoot = "";
      if (prior?.root !== result.root || prior?.manifestSha256 !== result.manifestSha256) {
        state.assetSelectedIds = [];
        state.assetPositionIds = new Set();
      }
      state.assetInspectionError = "";
      state.assetInspectionTechnical = "";
    } else if (operation.kind === "asset-original-list") {
      state.assetOriginalOperations = result.operations;
      state.assetOriginalScope = operation.assetRuntimeScope;
      state.assetContinuationPreview = null;
      state.assetContinuationChecked = false;
    } else if (operation.kind === "asset-original-preview") {
      state.assetContinuationPreview = operation.assetContinuationPreview;
      state.assetContinuationChecked = false;
    } else if (operation.kind === "asset-resume") {
      state.assetContinuationPreview = null;
      state.assetContinuationChecked = false;
      state.assetOriginalOperations = null;
      state.pendingAssetRefresh = result.refreshPending ? result.workspaceId : "";
    } else if (operation.kind === "asset-cleanup-list") {
      state.assetCleanupCandidates = result.roots;
      state.assetCleanupScope = operation.assetCleanupRuntimeScope;
      state.assetCleanupPreview = null;
    } else if (operation.kind === "asset-cleanup-preview") {
      state.assetCleanupPreview = { ...operation.assetCleanupPreview, runtimeScope: operation.assetCleanupRuntimeScope };
    } else if (operation.kind === "asset-cleanup") {
      state.assetCleanupPreview = null;
      if (result.status === "removed") state.assetCleanupCandidates = state.assetCleanupCandidates?.filter(item => item.root !== result.root) ?? null;
    } else if (operation.kind === "asset-import") {
      state.assetInspectionError = "";
      state.pendingAssetRefresh = result.refreshPending && result.books.some(assetHasConfirmedEffects) ? result.workspaceId : "";
      if (operation.assetCatalogChanged) {
        // Keep receipts visible while retiring stale catalog capabilities, including whole-library preview.
        state.assetCatalogChanged = result.root;
        state.assetCatalogNotice = uiText(operation.assetCatalogChanged === "target" ? "The reading library changed. Select the backup and books again."
          : operation.assetCatalogChanged === "source" ? "The selected backup changed. Select it again before restoring."
            : operation.assetCatalogChanged === "source-unverified" ? "The selected backup could no longer be verified. Select it again before restoring."
              : "Book availability could not be confirmed. Review the refreshed availability before restoring again.");
        state.assetEligibility = null;
        state.restorePreview = null;
        state.assetSelectedIds = [];
        state.assetPositionIds = new Set();
      }
    } else if (operation.kind === "asset-refresh") {
      state.pendingAssetRefresh = "";
      if (["asset-import", "asset-resume"].includes(state.lastBusinessResult?.kind) && state.lastBusinessResult.result) {
        state.lastBusinessResult.result.refreshPending = false;
      }
    } else if (operation.kind === "restore") state.restoreResume = null;
  } else if (["import", "preview", "inspect-restore"].includes(operation.kind)) {
    state.selectionError = result.message;
    state.restorePreview = null;
    state.restoreResume = null;
  } else if (["asset-original-list", "asset-original-preview", "asset-resume"].includes(operation.kind)) {
    state.assetContinuationPreview = null;
    state.assetContinuationChecked = false;
    if (operation.kind === "asset-original-list") state.assetOriginalOperations = null;
    if (operation.kind === "asset-resume") {
      result.operationRoot = operation.request.operationRoot;
      result.workspaceId = operation.request.workspaceId;
    }
  } else if (["asset-cleanup-list", "asset-cleanup-preview", "asset-cleanup"].includes(operation.kind)) {
    state.assetCleanupPreview = null;
    if (operation.kind === "asset-cleanup-list") state.assetCleanupCandidates = null;
  } else if (operation.kind === "asset-books") {
    state.assetLoadRequestedRoot = "";
    state.assetEligibility = null;
    state.assetSource = null;
    state.assetSelectedIds = [];
    state.assetInspectionTechnical = result.message || result.code || "";
    state.assetInspectionError = result.code === "unsupported" && /knowledge/i.test(result.message || "")
      ? uiText("Knowledge-only Markdown packages cannot be migrated as complete book assets. Read the Markdown files directly, or select a backup that includes book records.")
      : uiText("Could not verify this package's book list. No book was imported.");
  } else if (operation.kind === "asset-import") {
    const prior = Array.isArray(operation.assetResults) ? operation.assetResults.map(safeAssetBookResult).filter(Boolean) : [];
    const selectedIds = operation.request.bookIds || [];
    const seen = new Set(prior.map(item => item.bookId));
    for (const bookId of selectedIds) if (!seen.has(bookId)) prior.push({ bookId, status: "unprocessed", association: "unproven", sourceMissing: false, needsReview: false, reason: "" });
    result.books = prior;
    result.root = operation.request.root;
    result.manifestSha256 = operation.request.manifestSha256;
    result.workspaceId = operation.request.workspaceId;
    result.refreshPending = prior.some(assetHasConfirmedEffects);
    result.status = "partial";
    state.pendingAssetRefresh = result.refreshPending ? operation.request.workspaceId : "";
  }
  if (operation.kind === "asset-import") projectAssetOutcomeEligibility(state, result);
  state.current = null;
  if (state.disposed) releaseBackupSource(state.plugin);
  notify(state);
}

function runTask(plugin, state, dependencies, { kind, phase, request, root, execute, onSettled }) {
  if (plugin?._dataDisposed === true || state.disposed || state.current) return false;
  const operation = {
    kind,
    phase,
    targetRoot: ["settle-restore", "continue-restore"].includes(kind) && isInternalArtifactRoot(request?.root)
      ? artifactWorkspaceRoot(request.root) : request?.stageRoot && isInternalArtifactRoot(request.stageRoot)
        ? artifactWorkspaceRoot(request.stageRoot) : dependencies.workspaceRoot || plugin._v3WorkspaceBinding?.root || "ob-ebook",
    status: "running",
    controller: new AbortController(),
    request: request ? structuredClone(request) : undefined,
    root,
    startedAt: new Date().toISOString(),
    settled: false,
    progress: null,
  };
  state.current = operation;
  state.workflow = ["create", "export", "inventory", "preserve", "books"].includes(kind) ? "backup" : "restore";
  state.lastResult = null;
  if (!METADATA_TASKS.has(kind) && !MAINTENANCE_TASKS.has(kind) && kind !== "import") {
    state.lastBusinessResult = null;
    state.lastMaintenanceResult = null;
  }
  notify(state);
  const createContext = dependencies.createContext || ((operationId, signal) => ({
    operationId: `${operationId}-${crypto.randomUUID()}`, generation: 0, signal,
  }));
  const dispatch = dependencies.runAction || ((action) => { void Promise.resolve().then(action).catch((error) => console.error("GlossTrail: backup action failed", error)); });
  dispatch(async () => {
    try {
      const value = await execute(createContext(`backup-restore-${kind}`, operation.controller.signal), (progress) => updateProgress(state, operation, progress), operation);
      if (!current(state, operation)) return;
      const summary = summarizeSuccess(operation, value);
      if (current(state, operation)) settle(state, operation,
        operation.kind === "asset-import" && summary.status === "partial" ? "partial" : "completed", summary, true);
      onSettled?.(undefined, operation, summary);
    } catch (error) {
      if (!current(state, operation)) return;
      let outcome = isCancelled(error) ? "cancelled" : operation.externalOutput && error?.code === "partial" ? "partial" : "failed";
      const failure = failureSummary(error);
      if (operation.externalOutput) {
        failure.externalOutput = true;
        failure.targetChosen = operation.targetChosen === true || error?.externalFileSelected === true;
        if (operation.targetDismissed) failure.targetDismissed = true;
        failure.targetKind = operation.targetKind || (error?.externalFileSelected === true ? "chosen-file" : undefined);
        failure.fileName = operation.targetName || "";
        failure.details = archiveFailureDetails(error);
      }
      if (operation.kind === "create") {
        const blockers = backupBlockerSummary(error, operation.request);
        if (blockers) failure.blockedBackup = blockers;
      }
      if (operation.kind === "asset-import") {
        const prior = Array.isArray(operation.assetResults) ? operation.assetResults.map(safeAssetBookResult).filter(Boolean) : [];
        const seen = new Set(prior.map(item => item.bookId));
        for (const bookId of operation.request.bookIds || []) if (!seen.has(bookId)) prior.push({ bookId, status: "unprocessed", association: "unproven", sourceMissing: false, needsReview: false, reason: "" });
        const hasPublished = prior.some(assetHasConfirmedEffects);
        if (hasPublished || operation.status === "stopping") outcome = "partial";
        failure.books = prior;
        failure.root = operation.request.root;
        failure.manifestSha256 = operation.request.manifestSha256;
        failure.workspaceId = operation.request.workspaceId;
        failure.refreshPending = hasPublished;
        failure.status = "partial";
        failure.stopRequested = operation.status === "stopping";
        state.pendingAssetRefresh = hasPublished ? operation.request.workspaceId : "";
      }
      if (["verify-stage", "inspect-restore"].includes(operation.kind)) failure.root = operation.root;
      if (operation.kind === "activate") failure.root = operation.request.root;
      if (["settle-restore", "continue-restore"].includes(operation.kind)) failure.root = operation.root;
      if (operation.kind === "restore" && operation.stageRoot) {
        if (isBackupSourceId(operation.stageRoot)) {
          failure.sourceId = operation.stageRoot;
          failure.manifestSha256 = operation.request.manifestSha256;
          if (isRestoreActivationRoot(error?.cause?.evidenceRoot)) failure.evidenceRoot = error.cause.evidenceRoot;
          failure.root = failure.evidenceRoot || error?.cause?.candidateRoot || operation.stageRoot;
        } else failure.root = operation.stageRoot;
      }
      if (operation.kind === "import" && operation.importedRoot) failure.root = operation.importedRoot;
      if (operation.kind === "restore" && !operation.stageRoot && !isRestoreStageRoot(failure.root)) {
        state.restorePreview = null;
        state.selectionError = failure.message;
      }
      if (operation.kind === "export") { failure.root = operation.root; releaseExportFile(state); }
      settle(state, operation, outcome, failure, false);
      onSettled?.(error);
    }
  });
  return true;
}

function requestStop(plugin, state) {
  const operation = state.current;
  if (!operation || operation.status !== "running" || plugin?._dataDisposed === true || state.disposed) return;
  operation.status = "stopping";
  operation.controller.abort();
  notify(state);
}

function localeFor(plugin) {
  const language = plugin?.settings?.language;
  return language === "ru" || language === "zh-cn" ? language : "en";
}

function profileName(profile) {
  const option = PROFILE_OPTIONS.find(([value]) => value === profile);
  return option ? uiText(option[1]) : uiText("Profile unavailable");
}

function backupContentsText(counts, savedData = false) {
  const { books, notes, states, annotations, bookmarks } = counts;
  if (getUiLocale() === "en") {
    const label = savedData ? "Saved data" : "Package contents";
    const contents = [
      englishCount(books, "book"), englishCount(notes, "note"), englishCount(states, "reading state"),
      englishCount(annotations, "highlight"), englishCount(bookmarks, "bookmark"),
    ];
    return `${label}: ${contents.join(", ")}.`;
  }
  return uiText(savedData ? "Saved data: {0} books, {1} notes, {2} reading states, {3} highlights, {4} bookmarks."
    : "Package contents: {0} books, {1} notes, {2} reading states, {3} highlights, {4} bookmarks.", books, notes, states, annotations, bookmarks);
}

function backupFileContentsText({ books, notes, annotations, bookmarks }, files, size) {
  if (getUiLocale() === "en") {
    const contents = [
      englishCount(books, "book"), englishCount(notes, "note"),
      englishCount(annotations, "highlight"), englishCount(bookmarks, "bookmark"),
    ];
    return `${contents.join(", ")} · ${englishCount(files, "file")} · ${size}`;
  }
  return uiText("{0} books, {1} notes, {2} highlights, {3} bookmarks · {4} files · {5}",
    books, notes, annotations, bookmarks, files, size);
}

function bookDisplayName(state, bookId) {
  const book = state.bookChoices?.find((choice) => choice.bookId === bookId);
  if (!book) return bookId;
  const matches = state.bookChoices.filter((choice) => choice.title === book.title);
  return matches.length > 1 ? `${book.title} (${bookId})` : book.title;
}

function renderBackupRequest(parent, state, request) {
  if (!request || typeof request !== "object") return;
  if (request.profile) element(parent, "div", "", uiText("Profile: {0}", profileName(request.profile)));
  const bookId = typeof request.bookId === "string" ? request.bookId : "";
  const range = bookId ? `${uiText("One book")}: ${bookDisplayName(state, bookId)}`
    : request.scope === "book" ? uiText("One book") : uiText("Entire library");
  if (request.profile || request.scope || bookId) element(parent, "div", "", `${uiText("Backup range")}: ${range}`);
  if (bookId) {
    const details = appendDetails(parent, uiText("Technical details"));
    const row = element(details, "div", "obe-v3-backup-detail-row", `${uiText("Book to include")}: `);
    element(row, "code", "obe-v3-backup-code", bookId);
  }
}

function formatDate(plugin, value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value || uiText("Date unavailable");
  try { return new Intl.DateTimeFormat(localeFor(plugin), { dateStyle: "medium", timeStyle: "short" }).format(date); }
  catch { return date.toISOString(); }
}

function formatNumber(plugin, value) {
  const number = safeNumber(value);
  try { return new Intl.NumberFormat(localeFor(plugin)).format(number); }
  catch { return String(number); }
}

function formatBytes(plugin, value) {
  return `${formatNumber(plugin, value)} ${uiText(value === 1 ? "byte" : "bytes")}`;
}

function progressText(operation) {
  if (operation.status === "stopping") return uiText("Stop requested. Waiting for the current operation to settle…");
  if (operation.kind === "asset-import") return uiText(operation.request?.readingStatePolicy === "from-backup"
    ? "Recovering selected missing books…" : "Importing selected books…");
  if (["asset-original-list", "asset-original-preview"].includes(operation.kind)) return uiText("Checking the original book operation…");
  if (operation.kind === "asset-resume") return uiText("Completing the original book operation…");
  if (operation.kind === "preserve" && operation.phase === "verifying") return uiText("Verifying the preservation copy…");
  const phaseKey = {
    "choosing-target": "Choosing where to save the backup…",
    waiting: "Waiting for saved changes to finish…",
    checking: "Checking data…",
    copying: "Copying files…",
    "checking-source": "Checking captured source data…",
    verifying: "Verifying the backup copy…",
    locators: "Checking saved reading positions…",
    settling: "Confirming the result…",
    packing: "Creating ZIP backup…",
  }[operation.phase] || "Working…";
  return uiText(phaseKey);
}

function appendDetails(parent, summaryText) {
  const details = element(parent, "details", "obe-v3-backup-technical-details");
  element(details, "summary", "", summaryText);
  return details;
}

// Presentation only: keep the original rule and severity available without changing eligibility.
function backupIssueText(rule) {
  switch (rule) {
    case "source-missing": return uiText("Original book file is missing");
    case "source-changed": return uiText("Original book file has changed");
    case "state-missing": return uiText("Saved reading state is missing");
    case "note-missing": return uiText("Required Markdown note is missing");
    case "retained-artifacts-excluded": return uiText("Retained files and folders are not included in this backup");
    case "note-not-materialized": return uiText("No Markdown note has been generated for this book yet");
    default: return uiText("This item needs review");
  }
}

function renderIssues(parent, issues, label) {
  if (!Array.isArray(issues) || !issues.length) return;
  const details = appendDetails(parent, uiText(label));
  for (const issue of issues.slice(0, 100)) {
    const row = element(details, "div", "obe-v3-backup-detail-row");
    element(row, "span", "", `${issue.severity === "error" ? uiText("Blocked") : uiText("Warning")}: `);
    element(row, "span", "obe-v3-backup-issue-summary", backupIssueText(issue.rule));
    element(row, "code", "obe-v3-backup-code", issue.path);
    const technical = appendDetails(row, uiText("Technical details"));
    element(technical, "code", "obe-v3-backup-code obe-v3-backup-issue-rule", issue.rule);
  }
  if (issues.length > 100) element(details, "div", "obe-v3-backup-detail-row", uiText("Showing the first {0} findings of {1}.", 100, issues.length));
}

function renderBackupBlockers(parent, state, blocked) {
  const list = element(parent, "section", "obe-v3-backup-blockers");
  element(list, "div", "obe-v3-backup-warning", uiText("This backup cannot be created with the selected contents. No usable backup was confirmed."));
  const errors = blocked.issues.filter(issue => issue.severity === "error");
  for (const issue of errors.slice(0, 100)) {
    const row = element(list, "div", "obe-v3-backup-detail-row");
    if (issue.bookId) element(row, "strong", "", bookDisplayName(state, issue.bookId));
    element(row, "div", "obe-v3-backup-issue-summary", backupIssueText(issue.rule));
    element(row, "code", "obe-v3-backup-code", issue.path);
  }
  if (errors.length > 100) element(list, "div", "obe-v3-backup-note", uiText("Showing the first {0} findings of {1}.", 100, errors.length));
  renderIssues(parent, blocked.issues, "Check findings");
}

function renderTechnicalPackage(plugin, parent, result, withIdentity = true) {
  const technical = appendDetails(parent, uiText("Technical details"));
  if (result.root) element(technical, "code", "obe-v3-backup-code", result.root);
  if (withIdentity && result.backupId) element(technical, "div", "obe-v3-backup-detail-row", uiText("Backup ID: {0}", result.backupId));
  if (result.manifestSha256) element(technical, "div", "obe-v3-backup-detail-row", uiText("Manifest SHA-256: {0}", result.manifestSha256));
  if (result.profile) element(technical, "div", "obe-v3-backup-detail-row", uiText("Profile: {0}", result.profile));
  if (result.createdAt) element(technical, "div", "obe-v3-backup-detail-row", uiText("Created: {0}", formatDate(plugin, result.createdAt)));
  element(technical, "div", "obe-v3-backup-detail-row", uiText("Package files: {0}; size: {1}", result.files, formatBytes(plugin, result.bytes)));
  return technical;
}

function renderLocatorSummary(parent, checks) {
  const sourceMissing = checks.filter((check) => check.kind === "source" && check.status === "source-missing").length;
  const sourceChanged = checks.filter((check) => check.kind === "source" && check.status === "source-changed").length;
  const nonExact = checks.filter((check) => check.kind !== "source" && ["approximate", "ambiguous", "missing"].includes(check.status)).length;
  const unavailable = checks.filter((check) => check.status === "unavailable").length;
  const sourceCount = checks.filter((check) => check.kind === "source").length;
  element(parent, "div", "", uiText("Locator and source checks: {0}; exact: {1}; needs review: {2}; unavailable: {3}.",
    checks.length, checks.filter((check) => check.status === "exact").length, nonExact, unavailable));
  if (sourceMissing) element(parent, "div", "obe-v3-backup-warning", uiText("Original book sources not included: {0}. The reading data is retained, but these books cannot be opened until their source files are supplied.", sourceMissing));
  if (sourceChanged) element(parent, "div", "obe-v3-backup-warning", uiText("Original source files differ from the saved book records: {0}. Review these source checks separately from package integrity.", sourceChanged));
  if (sourceCount === 0 && !sourceMissing) element(parent, "div", "obe-v3-backup-warning", uiText("No original book source checks were available; this is not a passing source check."));
  if (unavailable) element(parent, "div", "obe-v3-backup-warning", uiText("Some locator or source checks were unavailable: {0}. They are not counted as passed.", unavailable));
  if (nonExact) element(parent, "div", "obe-v3-backup-warning", uiText("Some saved reading positions need review: {0}. No position was guessed or changed.", nonExact));
  const details = appendDetails(parent, uiText("Locator check details"));
  for (const check of checks.slice(0, 150)) {
    element(details, "div", "obe-v3-backup-detail-row", `${check.bookId} — ${check.kind}: ${check.status}`);
  }
  if (checks.length > 150) element(details, "div", "obe-v3-backup-detail-row", uiText("Showing the first {0} checks of {1}.", 150, checks.length));
}

function exportHandoffMessage(feedback) {
  if (feedback?.status === "failed") return uiText("Could not save the backup file: {0}", feedback.message);
  if (feedback?.status === "cancelled") return uiText("System saving was cancelled. The verified backup is still ready to save or share.");
  return "";
}

function renderLastResult(plugin, state, parent, task, onCopy, onPreview, onVerifyStage, onActivate, onOpenLibrary, onEnableRestored, onPreserve, onExport, onSaveExport, onContinueRestore, onInspectBackup, onSettleDirect, inlineHandoffToken) {
  if (!task || task.result?.targetDismissed) return;
  const result = task.result || {};
  const card = element(parent, "div", `obe-v3-backup-result obe-v3-backup-result-${task.outcome}`, "");
  const created = task.outcome === "completed";
  const title = {
    import: created ? (result.directSource ? "Backup source verified and selected" : "Backup imported and selected") : "Backup import did not complete",
    export: created ? (result.delivery === "saved" ? "Backup saved and verified" : result.delivery === "shared" ? "Handed to system share; final saving is not confirmed" : "Backup file ready to save") : "Backup export did not complete",
    restore: created ? (result.runtimeRequiresReload && !result.associationPending ? "Restored data and library association saved" : result.runtimeReady ? "Restore completed; reading library ready" : "Data restored; reading library is not ready") : "Restore did not complete",
    "inspect-restore": created ? "Prepared recovery copy checked" : "Restore did not complete",
    create: created ? (result.delivery === "saved" ? "Backup saved and verified"
      : result.delivery === "shared" ? "Handed to system share; final saving is not confirmed"
        : result.delivery === "prepared" ? "Backup file ready to save" : "Backup created and verified") : "Backup creation did not complete",
    preserve: created ? "Selected files preserved; this is not a restorable backup" : "File preservation did not complete",
    discover: created ? "Backup list updated" : "Could not find backups",
    preview: created ? "Restore preview verified" : "Restore preview could not be verified",
    stage: created ? "Verified recovery copy prepared; it is not restored or ready to read" : "Recovery copy was not prepared",
    "verify-stage": created ? "Prepared recovery copy checked" : "Prepared recovery copy check failed",
    activate: created ? (result.runtimeReady ? "Restore completed; reading library ready" : "Data restored; reading library is not ready") : "Restore activation did not complete",
    "settle-restore": created ? (result.runtimeReady ? "Restore completed; reading library ready" : "Data restored; reading library is not ready") : "Restore activation did not complete",
    "continue-restore": created ? (result.runtimeReady ? "Restore completed; reading library ready" : "Data restored; reading library is not ready") : "Restore activation did not complete",
    "enable-restored": created ? "Restore completed; reading library ready" : "Reading library could not be enabled",
    "finish-restore": created ? (result.cleanup?.status === "retired" ? "Restore process files removed" : "Restore complete; process cleanup remains") : "Restore process cleanup did not complete",
    "asset-original-list": created ? "Original book operations checked" : "Original book operation did not complete",
    "asset-original-preview": created ? "Original book operations checked" : "Original book operation did not complete",
    "asset-resume": created ? "Original book operation completed" : "Original book operation did not complete",
    "record-review-replace": created ? "Reading records replaced." : "The reading-record import result could not be verified. Recheck the book before trying again.",
    "record-review-fill": created ? "Missing reading records restored." : "The reading-record import result could not be verified. Recheck the book before trying again.",
    "record-review-continue": created ? "Reading records imported." : "The reading-record import result could not be verified. Recheck the book before trying again.",
    "asset-cleanup-list": created ? "Completed import process folders checked" : "Import process check did not complete",
    "asset-cleanup-preview": created ? "Selected import process folder checked" : "Import process check did not complete",
    "asset-cleanup": created ? (result.status === "removed" ? "Import process files removed" : "Import process files retained") : "Import process cleanup did not complete",
    verify: created ? "Backup package verified" : "Backup package could not be verified",
    inventory: created ? (result.canPackage ? "Saved data meets current package checks" : "Saved data check found issues") : "Saved data check failed",
    books: created ? "Book list loaded" : "Could not list books",
  }[task.kind] || "Backup task result";
  element(card, "strong", "obe-v3-backup-result-title", uiText(title));
  if (!created) {
    renderBackupRequest(card, state, task.request);
    if (task.kind === "create" && result.blockedBackup) {
      renderBackupBlockers(card, state, result.blockedBackup);
      if (result.blockedBackup.onlyMissingSources) {
        element(card, "div", "obe-v3-backup-note", uiText("This backup requires all selected original book files."));
        element(card, "div", "obe-v3-backup-note", uiText("Reading-data backups keep notes, highlights, bookmarks and saved positions, but contain no original book files."));
        const observed = state.lastBusinessResult;
        const canSwitch = () => !state.current && !state.disposed && plugin._dataDisposed !== true
          && state.lastBusinessResult === observed && state.workflow === "backup"
          && plugin._v3WorkspaceId === result.blockedBackup.workspaceId
          && plugin.settings?.v3DataEnabled === true && plugin._v3RuntimeState?.enabled === true
          && typeof plugin._v3RuntimeState.application?.readerDataService?.inspectBackup === "function";
        const switchProfile = button(card, "obe-setup-btn obe-v3-backup-use-workspace", uiText("Switch to reading-data backup and check"));
        switchProfile.disabled = !canSwitch();
        switchProfile.addEventListener("click", () => {
          if (canSwitch() && parent.contains(switchProfile)) onInspectBackup({ ...task.request, profile: "workspace" }, true);
        });
      } else element(card, "div", "obe-v3-backup-note", uiText("Check these issues before creating another backup. No books were silently skipped."));
      const details = appendDetails(card, uiText("Technical details"));
      element(details, "div", "obe-v3-backup-detail-row", result.message);
    } else if (result.externalOutput) {
      element(card, "div", "obe-v3-backup-warning", task.outcome === "cancelled" && !result.targetChosen
        ? uiText("Backup saving was cancelled before a destination was selected.")
        : uiText("The backup file was not confirmed: {0}", result.message || uiText("unknown")));
    } else if (["restore", "preview", "inspect-restore", "import"].includes(task.kind) && result.message && state.selectionError === result.message) {
      element(appendDetails(card, uiText("Technical details")), "div", "obe-v3-backup-detail-row", result.message);
    } else element(card, "div", "obe-v3-backup-warning", task.outcome === "cancelled"
      ? uiText("The operation stopped after settling. Any incomplete new folder is retained; existing data was not replaced.")
      : uiText("The operation did not complete: {0}", result.message || uiText("unknown")));
    if (result.externalOutput) {
      element(card, "div", "obe-v3-backup-note", uiText("No permanent backup folder was created in this Vault."));
      if (result.targetChosen) element(card, "div", "obe-v3-backup-warning", uiText(result.targetKind === "system-share"
        ? "Temporary backup preparation did not complete. No system destination was confirmed."
        : "The selected destination may contain an incomplete file. It was not confirmed as a backup."));
      if (result.details && result.details !== result.message) {
        const detail = appendDetails(card, uiText("Technical details"));
        element(detail, "code", "obe-v3-backup-code", result.details);
      }
      if (task.kind === "export" && result.code !== "stale" && isBackupRoot(result.root) && onExport) {
        const retry = button(card, "obe-setup-btn obe-v3-backup-export", uiText("Save this backup as ZIP"));
        retry.disabled = !!state.current || state.disposed || plugin._dataDisposed === true;
        retry.addEventListener("click", () => { if (parent.contains(retry)) onExport(result.root); });
      }
    }
    if (task.kind === "create" && typeof plugin._v3RuntimeState?.application?.readerDataService?.inspectBackup === "function") {
      const check = button(card, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-review-findings", uiText("Check saved data"));
      check.disabled = !!state.current || state.disposed || plugin._dataDisposed === true;
      check.addEventListener("click", () => onInspectBackup(task.request));
    }
    if (task.kind === "preserve") element(card, "div", "obe-v3-backup-warning",
      uiText("Run the saved-data check again before selecting files for another attempt."));
    if (task.kind === "verify-stage" && isRestoreStageRoot(result.root)) {
      element(card, "div", "obe-v3-backup-warning", uiText("This recovery copy has not passed independent verification. Keep it and the original backup; no activation or cleanup was performed."));
      const retry = button(card, "obe-setup-btn obe-v3-restore-retry-verify", uiText("Retry recovery-copy verification"));
      retry.disabled = !!state.current || plugin._dataDisposed === true || state.disposed;
      retry.addEventListener("click", () => onVerifyStage(result.root));
    }
    if (["restore", "inspect-restore"].includes(task.kind) && isRestoreStageRoot(result.root)) {
      element(card, "div", "obe-v3-backup-warning", uiText("Restore files were retained. Continue to check the previous result before doing any more copying."));
      const resume = button(card, "obe-setup-btn obe-v3-restore-continue", uiText("Continue restore"));
      resume.disabled = !!state.current || state.disposed || plugin._dataDisposed === true;
      resume.addEventListener("click", () => onContinueRestore(result.root));
    }
    if (["activate", "settle-restore", "continue-restore"].includes(task.kind) && isRestoreStageRoot(result.root)) {
      element(card, "div", "obe-v3-backup-warning", uiText("Any new restore files were retained. Do not delete or rename them; verify this recovery copy again before retrying."));
      const inspect = button(card, "obe-setup-btn obe-v3-restore-retry-verify", uiText("Verify prepared recovery copy"));
      inspect.disabled = !!state.current || plugin._dataDisposed === true || state.disposed;
      inspect.addEventListener("click", () => onVerifyStage(result.root));
    }
    if (task.kind === "restore" && isRestoreActivationRoot(result.evidenceRoot) && isBackupSourceId(result.sourceId)) {
      const confirm = button(card, "obe-setup-btn obe-v3-direct-restore-settle", uiText("Confirm interrupted restore"));
      confirm.disabled = !!state.current || state.disposed || !canActivateRestore(plugin, true, true);
      confirm.addEventListener("click", () => {
        if (!confirm.disabled) onSettleDirect({ root: result.evidenceRoot, stageRoot: result.sourceId, manifestSha256: result.manifestSha256 });
      });
    }
    if (task.kind === "enable-restored") {
      const repair = task.request?.repairAssociation === true;
      const retry = button(card, repair ? "obe-setup-btn obe-v3-restore-reassociate" : "obe-setup-btn obe-v3-restore-retry-enable",
        uiText(repair ? "Inspect and reassociate workspace" : "Retry enabling reading library"));
      retry.addEventListener("click", () => onEnableRestored(repair));
    }
    if (result.root) {
      const detail = appendDetails(card, uiText("Technical details"));
      element(detail, "code", "obe-v3-backup-code", result.root);
      const copy = button(detail, "obe-setup-btn obe-setup-btn-quiet", uiText("Copy location"));
      copy.addEventListener("click", () => onCopy(result.root, card));
    }
    return;
  }
  if (task.kind === "asset-cleanup") {
    element(card, "div", result.status === "retained" ? "obe-v3-backup-warning" : "obe-v3-backup-note", uiText(result.status === "retained"
      ? "Import process files were retained. Books and notes were not changed; inspect the folder again before cleanup."
      : "Only the selected import's process files were removed. Books and notes were not changed."));
    if (result.status === "retained") element(card, "code", "obe-v3-backup-code", result.root);
    if (result.reason) element(appendDetails(card, uiText("Technical details")), "div", "obe-v3-backup-detail-row", result.reason);
  } else if (task.kind === "finish-restore") {
    element(card, "div", "obe-v3-backup-note", uiText("The reading library does not depend on completed restore process files."));
    if (result.cleanup.status === "retained") {
      element(card, "div", "obe-v3-backup-warning", uiText("Restoration is complete. Some process files remain; do not restore the data again."));
      element(card, "code", "obe-v3-backup-code", result.cleanup.path);
      if (result.cleanup.reason) element(card, "code", "obe-v3-backup-code", result.cleanup.reason);
    }
    return;
  }
  if (["create", "export"].includes(task.kind) && result.delivery) {
    element(card, "div", "", result.fileName);
    element(card, "div", "", backupFileContentsText(result.counts, result.files, formatBytes(plugin, result.archiveBytes)));
    if (task.kind === "export" && !task.request?.profile) {
      // A historical manifest identifies a profile but cannot prove a single-book scope.
      element(card, "div", "", uiText("Profile: {0}", profileName(result.profile)));
    } else renderBackupRequest(card, state, task.request);
    element(card, "div", "obe-v3-backup-note", uiText("No permanent backup folder was created in this Vault."));
    element(card, "div", "obe-v3-backup-note", uiText("ZIP backups are not encrypted."));
    if (result.delivery === "saved") element(card, "div", "", uiText("The ZIP backup was saved and verified at the selected location."));
    else {
      element(card, "div", "obe-v3-backup-note", uiText(result.delivery === "shared"
        ? "The backup file was handed to the system for saving or sharing. This does not confirm off-device protection."
        : "The verified ZIP is prepared temporarily. Choose a system destination to save or share it."));
      if (result.delivery === "prepared" && result.downloadToken !== inlineHandoffToken) {
        const retained = state.exportFile?.token === result.downloadToken ? state.exportFile : null;
        if (onSaveExport && retained && !retained.saving) {
          const save = button(card, "obe-setup-btn obe-v3-backup-save-file", uiText("Choose where to save or share"));
          save.disabled = !!state.current;
          save.addEventListener("click", () => { if (parent.contains(save)) onSaveExport(result.downloadToken); });
          const feedback = exportHandoffMessage(retained.feedback);
          if (feedback) element(card, "div", "obe-v3-backup-copy-feedback", feedback);
        }
      }
    }
    if (result.releaseWarning) element(card, "div", "obe-v3-backup-warning", uiText("The backup was verified, but releasing its temporary resources failed: {0}", result.releaseWarning));
    element(card, "div", "obe-v3-backup-note", uiText("Only saved data is included. Unsaved editor and external drafts are not included."));
    const detail = appendDetails(card, uiText("Technical details"));
    element(detail, "code", "obe-v3-backup-code", result.manifestSha256);
    renderIssues(card, result.issues, "Package findings");
  } else if (task.kind === "import") {
    element(card, "div", "", uiText(result.directSource ? "The backup source was verified without creating a Vault copy. Select books or restore below." : "The backup was imported. Check the current selection below before restoring; the current reading library has not been changed."));
    renderTechnicalPackage(plugin, card, result);
  } else if (task.kind === "export") {
    element(card, "div", "", result.fileName);
    element(card, "div", "obe-v3-backup-note", uiText("The file is ready. Choose where to save or share it; no off-device copy has been confirmed yet."));
    const save = button(card, "obe-setup-btn obe-v3-backup-save-file", uiText("Save or share backup file"));
    save.disabled = !onSaveExport || state.exportFile?.token !== result.downloadToken;
    save.addEventListener("click", () => { if (parent.contains(save)) onSaveExport?.(result.downloadToken, card); });
  } else if (task.kind === "create") {
    element(card, "div", "", uiText("Created: {0}", formatDate(plugin, result.createdAt)));
    element(card, "div", "", backupFileContentsText(result.counts, result.files, formatBytes(plugin, result.bytes)));
    renderBackupRequest(card, state, task.request);
    const copy = button(card, "obe-setup-btn obe-setup-btn-quiet", uiText("Copy backup location"));
    copy.addEventListener("click", () => onCopy(result.root, card));
    if (result.archive) {
      element(card, "div", "", uiText("ZIP backup is ready. Save or share the file; you do not need to compress the backup folder yourself."));
      const save = button(card, "obe-setup-btn obe-v3-backup-save-file", uiText("Save ZIP backup"));
      save.disabled = !onSaveExport || state.exportFile?.token !== result.archive.downloadToken;
      save.addEventListener("click", () => { if (parent.contains(save)) onSaveExport?.(result.archive.downloadToken, card); });
    } else {
      if (!result.folderOnly) element(card, "div", "obe-v3-backup-warning", uiText("The verified backup folder was kept, but its ZIP file was not created: {0}", result.archiveError || uiText("unknown")));
      if (onExport) {
        const download = button(card, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-export", uiText("Save this backup as ZIP"));
        download.addEventListener("click", () => { if (parent.contains(download)) onExport(result.root); });
      }
    }
    const preview = button(card, "obe-setup-btn obe-setup-btn-quiet", uiText("Select this backup for restore"));
    preview.addEventListener("click", () => onPreview(result.root));
    element(card, "div", "obe-v3-backup-transfer-note", uiText("This verified folder is still in the current Vault. Copy it outside this Vault or device with your platform's file manager for off-device protection. It is not encrypted."));
    element(card, "div", "obe-v3-backup-note", uiText("Only saved data is included. Unsaved editor and external drafts are not included."));
    renderTechnicalPackage(plugin, card, result);
    renderIssues(card, result.issues, "Package findings");
  } else if (task.kind === "preserve") {
    element(card, "div", "", uiText(result.files.length === 1 ? "Preserved {0} selected file without changing the originals." : "Preserved {0} selected files without changing the originals.", result.files.length));
    element(card, "div", "obe-v3-backup-warning", uiText("This copy contains original bytes and a problem report, not a repaired or restorable reading library. Do not activate it or delete the originals."));
    element(card, "div", "obe-v3-backup-note", uiText("The preservation copy is unencrypted and remains in this Vault. It does not protect against loss of the device."));
    const copy = button(card, "obe-setup-btn obe-setup-btn-quiet", uiText("Copy preservation location"));
    copy.addEventListener("click", () => onCopy(result.root, card));
    const detail = appendDetails(card, uiText("Technical details"));
    element(detail, "code", "obe-v3-backup-code", result.root);
    element(detail, "div", "", uiText("Preservation report SHA-256: {0}", result.reportSha256));
    for (const file of result.files) element(detail, "div", "obe-v3-backup-detail-row", `${file.path} — ${file.sha256}`);
  } else if (task.kind === "discover") {
    element(card, "div", "", uiText("Found backup folders: {0}. Names and manifests are not proof of ownership or health; choose one and verify it before staging.", result.filter((choice) => choice.kind === "backup").length));
  } else if (task.kind === "preview") {
    element(card, "div", "", uiText("Created: {0}", formatDate(plugin, result.createdAt)));
    element(card, "div", "", uiText("Profile: {0}", profileName(result.profile)));
    element(card, "div", "", backupContentsText(result.counts));
    element(card, "div", "", uiText(result.counts.books === 1 ? "Original book files included: {0} for {1} book record. A package does not imply that other Vault books are present." : "Original book files included: {0} for {1} book records. A package does not imply that other Vault books are present.", result.sourceFiles, result.counts.books));
    if (result.profile === "workspace" && result.counts.books > 0) element(card, "div", "obe-v3-backup-warning", uiText("This reading-data-only backup does not include original books. Supply those source files separately before reading."));
    if (result.profile === "knowledge") element(card, "div", "obe-v3-backup-warning", uiText("This package contains readable Markdown notes only and cannot create a reading library."));
    if (result.blockers.length) for (const blocker of result.blockers) element(card, "div", "obe-v3-backup-warning", uiText("Cannot prepare this package: {0}", blocker));
    else element(card, "div", "", uiText("The selected package passed integrity and structure verification. No files were created; prepare a recovery copy to continue."));
    renderTechnicalPackage(plugin, card, result);
    renderIssues(card, result.issues, "Package findings");
  } else if (task.kind === "stage" || task.kind === "verify-stage") {
    element(card, "div", "", uiText("Created: {0}", formatDate(plugin, result.createdAt)));
    element(card, "div", "", uiText("Profile: {0}", profileName(result.profile)));
    element(card, "div", "", uiText("This verified recovery copy is isolated. It has not replaced, merged with, or activated the current reading library and is not ready to read."));
    element(card, "div", "", backupContentsText(result.counts));
    if (task.kind === "stage") {
      element(card, "div", "obe-v3-restore-next-step", uiText("Next, independently verify this recovery copy. This check reads the copy itself and does not activate it."));
      const verify = button(card, "obe-setup-btn obe-v3-restore-continue-verify", uiText("Continue: verify recovery copy"));
      verify.disabled = !!state.current || plugin._dataDisposed === true || state.disposed;
      verify.addEventListener("click", () => onVerifyStage(result.stageRoot));
    } else {
      const pending = pendingRestoreForStage(plugin, result.stageRoot);
      element(card, "div", "obe-v3-restore-next-step", pending
        ? uiText("A prior restore may already have committed. Settlement checks the complete restored library and records the outcome; it does not copy data again.")
        : uiText("Independent verification is complete. Confirm below to restore this copy into an empty reading library. Keep the recovery copy and original backup."));
      element(card, "div", "obe-v3-backup-warning", uiText("Original workspace and book identities are preserved. This is a recovery, not an independent clone or a sync merge. Do not sync two writable copies of this workspace together."));
      const confirmation = element(card, "label", "obe-v3-backup-field");
      const confirm = element(confirmation, "input", "obe-v3-restore-activate-confirm");
      confirm.type = "checkbox";
      element(confirmation, "span", "", pending
        ? uiText("I confirm checking the interrupted restore and settling it without recopying or replacing files.")
        : uiText("I confirm restoring to an empty reading library without replacing or merging existing data."));
      const activate = button(card, pending ? "obe-setup-btn obe-v3-restore-settle" : "obe-setup-btn obe-v3-restore-activate",
        pending ? uiText("Confirm interrupted restore") : uiText("Complete restore"));
      confirm.disabled = state.lastResult?.kind !== "verify-stage" || !canActivateRestore(plugin, !!pending)
        || !!state.current || plugin._dataDisposed === true || state.disposed;
      activate.disabled = true;
      confirm.addEventListener("change", () => { activate.disabled = !confirm.checked || confirm.disabled || !canActivateRestore(plugin, !!pending); });
      activate.addEventListener("click", () => {
        if (!confirm.checked || confirm.disabled || activate.disabled) return;
        onActivate({ root: result.stageRoot, manifestSha256: result.manifestSha256 }, pending?.root || "");
      });
      if (!canActivateRestore(plugin, !!pending)) element(card, "div", "obe-v3-backup-warning", uiText(plugin.settings?.v3DataEnabled !== true
        ? "Enable the reading library before completing the restore, then verify this recovery copy again."
        : "This Vault already has a reading library or protected recovery state. Restore into another empty Vault instead."));
    }
    const copy = button(card, "obe-setup-btn obe-setup-btn-quiet", uiText("Copy recovery-copy location"));
    copy.addEventListener("click", () => onCopy(result.stageRoot, card));
    if (result.activated !== false || result.identityPolicy !== "pending") element(card, "div", "obe-v3-backup-warning", uiText("The restore identity or activation state was not confirmed; do not use this copy as an active library."));
    renderLocatorSummary(card, result.locatorChecks);
    renderTechnicalPackage(plugin, card, result);
    const details = appendDetails(card, uiText("Raw activation diagnostics"));
    if (result.activationBlockers.length) for (const blocker of result.activationBlockers) element(details, "div", "obe-v3-backup-detail-row", blocker);
    else element(details, "div", "obe-v3-backup-detail-row", uiText("No raw activation blockers were reported. This does not make the copy active or ready to read."));
    renderIssues(card, result.issues, "Package findings");
  } else if (["restore", "activate", "settle-restore", "continue-restore", "enable-restored"].includes(task.kind)) {
    if (result.runtimeRequiresReload && !result.associationPending) {
      element(card, "div", "obe-v3-restore-next-step", uiText("Fully quit and reopen Obsidian to read the restored library"));
      element(card, "div", "obe-v3-backup-note", uiText("Do not restore the backup again."));
    } else if (result.runtimeReady) {
      element(card, "div", "obe-v3-restore-next-step", uiText("The restored reading library is ready. Open the library to read; if Settings is still open, close it to return to the book."));
      const open = button(card, "obe-setup-btn obe-v3-restore-open-library", uiText("Open reading library"));
      open.addEventListener("click", onOpenLibrary);
    } else {
      element(card, "div", "obe-v3-backup-warning", uiText("Restored files are in place, but the reading library is not ready. Retry enabling it without copying the data again."));
      if (result.runtimeError) element(card, "div", "obe-v3-backup-warning", result.runtimeError);
      const repair = result.associationPending === true;
      const retry = button(card, repair ? "obe-setup-btn obe-v3-restore-reassociate" : "obe-setup-btn obe-v3-restore-retry-enable",
        uiText(repair ? "Inspect and reassociate workspace" : "Retry enabling reading library"));
      retry.disabled = repair && typeof plugin._inspectAndReassociateV3Workspace !== "function";
      retry.addEventListener("click", () => onEnableRestored(repair));
    }
    if (task.kind !== "enable-restored") {
      element(card, "div", "", isBackupSourceId(result.stageRoot)
        ? uiText("The original backup was retained. Restored data is now in the reading workspace.")
        : uiText("The backup and recovery copy were retained. Restored files keep their original identities and bytes."));
      const retainedCleanup = [result.cleanup, result.candidateCleanup].filter(cleanup => cleanup?.status === "retained");
      if (retainedCleanup.length) {
        element(card, "div", "obe-v3-backup-warning", uiText("Restoration is complete. Some process files remain; do not restore the data again."));
        for (const cleanup of retainedCleanup) {
          element(card, "code", "obe-v3-backup-code", cleanup.path);
          if (cleanup.reason) element(card, "code", "obe-v3-backup-code", cleanup.reason);
        }
      } else if (result.cleanup?.status === "retired") {
        element(card, "div", "obe-v3-backup-note", uiText("Restore process files were removed. The reading library does not depend on them."));
      }
      if (result.retainedEmptyRoot) {
        element(card, "div", "obe-v3-backup-warning", uiText("The previously empty target folder could not be removed with empty-only cleanup and was retained. Inspect it before deleting."));
        element(card, "code", "obe-v3-backup-code", result.retainedEmptyRoot);
      }
      renderLocatorSummary(card, result.locatorChecks);
      renderTechnicalPackage(plugin, card, result);
    }
  } else if (task.kind === "verify") {
    element(card, "div", "", uiText("The selected backup passed integrity and library structure checks. Verification leaves the library unchanged and does not check individual reading positions."));
    renderTechnicalPackage(plugin, card, result);
    renderIssues(card, result.issues, "Package findings");
  } else if (task.kind === "books") {
    if (!result.length) element(card, "div", "obe-v3-backup-note", uiText("No selectable books. Check the entire workspace to include invalid or missing records."));
  } else if (task.kind === "inventory") {
    renderBackupRequest(card, state, task.request);
    element(card, "div", "", uiText(result.files === 1 ? "Checked {0} file. {1}" : "Checked {0} files. {1}", result.files, result.canPackage ? uiText("No package blockers were reported.") : uiText("Findings may prevent packaging this selected range.")));
    element(card, "div", "", backupContentsText(result.counts, true));
    const files = appendDetails(card, uiText("Selected file names"));
    for (const file of result.fileRows) element(files, "div", "obe-v3-backup-detail-row", uiText(file.bytes === 1 ? "{0} ({1} byte)" : "{0} ({1} bytes)", file.path, file.bytes));
    if (result.fileTotal > result.fileRows.length) element(files, "div", "obe-v3-backup-detail-row", uiText(result.fileRows.length === 1 ? "Showing the first {0} file of {1}." : "Showing the first {0} files of {1}.", result.fileRows.length, result.fileTotal));
    renderIssues(card, result.issues, "Check findings");
    if (result.profile === "workspace" && result.canPackage) {
      element(card, "div", "obe-v3-backup-note", uiText("Reading-data backups keep notes, highlights, bookmarks and saved positions, but contain no original book files."));
      element(card, "div", "obe-v3-backup-note", uiText("The reading-data check passed. Choose a location to save and verify the backup."));
    }
    if (result.issues.length) element(card, "div", "obe-v3-backup-note", uiText("Only listed supported files can be copied. Missing files, numeric state copies, retained stages and unknown entries remain untouched."));
    if (result.preservationFiles?.length) {
      const preservation = element(card, "section", "obe-v3-preservation-options");
      element(preservation, "strong", "", uiText("Preserve problem files"));
      element(preservation, "div", "obe-v3-backup-note", uiText("Select the checked files to save their original bytes and problem descriptions in a new folder. Nothing is repaired, adopted or deleted."));
      const selected = new Set();
      const canPreserve = () => !state.current && !state.disposed && plugin._dataDisposed !== true
        && plugin._v3RuntimeState?.enabled === true && plugin.settings?.v3DataEnabled === true
        && typeof plugin._v3RuntimeState.application?.readerDataService?.preserveBackupFindings === "function";
      const submit = button(preservation, "obe-setup-btn obe-v3-preserve-create", uiText("Save selected preservation copy"));
      submit.disabled = true;
      for (const file of result.preservationFiles) {
        const label = element(preservation, "label", "obe-v3-preserve-choice");
        const input = element(label, "input", "obe-v3-preserve-file");
        input.type = "checkbox"; input.dataset.obePreservePath = file.path; input.disabled = !canPreserve();
        element(label, "span", "obe-v3-backup-code", `${file.path} · ${formatBytes(plugin, file.bytes)} · ${file.rules.join(", ")}`);
        input.addEventListener("change", () => {
          if (input.checked) selected.add(file.path); else selected.delete(file.path);
          submit.disabled = !selected.size || !canPreserve();
        });
      }
      preservation.appendChild(submit);
      if (result.preservationTotal > result.preservationFiles.length) element(preservation, "div", "obe-v3-backup-note",
        uiText(result.preservationFiles.length === 1 ? "Showing the first {0} file of {1}." : "Showing the first {0} files of {1}.", result.preservationFiles.length, result.preservationTotal));
      submit.addEventListener("click", () => {
        if (submit.disabled || !canPreserve()) return;
        onPreserve(result.preservationFiles.filter(file => selected.has(file.path)));
      });
    }
  }
}

function renderOperation(plugin, parent, operation) {
  if (!operation) return;
  const progress = element(parent, "div", "obe-v3-backup-progress", "");
  progress.setAttribute("role", "status");
  progress.setAttribute("aria-live", "polite");
  element(progress, "div", "", progressText(operation));
  const details = operation;
  if (details && Number.isFinite(details.completed) && Number.isFinite(details.total)) {
    const single = details.total === 1;
    const countKey = operation.kind === "asset-import"
      ? single ? "Processed {0} of {1} book" : "Processed {0} of {1} books"
      : details.phase === "locators"
        ? single ? "Checked {0} of {1} book" : "Checked {0} of {1} books"
        : single ? "{0} of {1} file" : "{0} of {1} files";
    element(progress, "div", "obe-v3-backup-progress-count", uiText(countKey, details.completed, details.total));
  }
  if (details && Number.isFinite(details.bytes) && Number.isFinite(details.totalBytes)) {
    element(progress, "div", "obe-v3-backup-progress-count", uiText(details.totalBytes === 1 ? "{0} of {1} byte" : "{0} of {1} bytes", formatNumber(plugin, details.bytes), formatNumber(plugin, details.totalBytes)));
  }
}

function createFallbackDependencies(plugin, workspaceRoot = plugin._v3WorkspaceBinding?.root || "ob-ebook") {
  const vault = new ObsidianVaultAdapter(plugin.app.vault, undefined, workspaceRoot);
  const publication = createPublicationService("backup-restore-settings", { adapters: [new EpubPublicationAdapter(vault)] });
  if (!publication.ok) throw publication.error;
  return { vault, publicationService: publication.value };
}

function draftState(plugin) {
  try { return typeof plugin._v3BackupDraftsPresent === "function" && plugin._v3BackupDraftsPresent() === true; }
  catch { return false; }
}

/** Mount the two Data-tab workflows. Disposal cancels view reads, never shared business tasks. */
export function mountBackupRestoreSettings(plugin, container, dependencies = {}) {
  const workspaceRoot = dependencies.workspaceRoot || plugin._v3WorkspaceBinding?.root || "ob-ebook";
  dependencies = { ...dependencies, workspaceRoot };
  if (!plugin || !container || plugin._dataDisposed === true) return { dispose() {} };
  const state = stateFor(plugin);
  const bookTarget = dependencies.backupBook ? { ...dependencies.backupBook } : null;
  const readingDataOnly = bookTarget?.readingDataOnly === true;
  const allowsProfile = (profile) => !readingDataOnly || profile === "workspace";
  const acceptsRequest = request => !bookTarget || targetCurrent() && request.bookId === bookTarget.bookId && allowsProfile(request.profile);
  const priorBookViewResults = bookTarget ? new Set([state.lastResult, state.lastBusinessResult, state.exportFile?.receipt]) : null;
  const originalService = plugin._v3RuntimeState?.application?.readerDataService;
  const targetCurrent = () => !bookTarget || (validAssetBookId(bookTarget.bookId) && !!bookTarget.workspaceId
    && plugin._v3WorkspaceId === bookTarget.workspaceId && plugin._v3RuntimeState?.enabled === true
    && !!originalService && plugin._v3RuntimeState.application?.readerDataService === originalService
    && dependencies.isBookTargetCurrent?.() !== false);
  if (state.disposed) return { dispose() {} };
  const initialWorkflow = dependencies.takeInitialWorkflow?.();
  if (initialWorkflow === "restore" && !bookTarget && !state.current) {
    // A recovery entry opens the form, not a previously authorized action.
    state.workflow = "restore"; state.panelView = "form";
    clearOriginalAssetPreview();
  }
  if (bookTarget && !state.current) {
    // Keep the general panel’s default even if the first backup ever started from a book menu.
    state.backupOptions ??= { profile: "full", scope: "workspace" };
    state.workflow = "backup"; state.panelView = "form";
  }
  // Only a restore observed in this first-setup panel may return Settings to Home.
  // A later explicit enable receipt carries no identity: retain its restore target here.
  const initialReceipt = state.lastResult;
  let restoredTarget = null;
  function restoredHomeTarget() {
    const receipt = state.lastResult;
    if (!dependencies.firstReadSettings || disposed || state.current || currentRestoreSelection() || !restoredTarget
      || !WORKSPACE_RESTORE_TASKS.has(receipt?.kind) || receipt === initialReceipt
      || receipt.outcome !== "completed" || receipt.result?.runtimeReady !== true) return null;
    return restoredTarget;
  }
  let disposed = false;
  let knowledgeView = null;
  let assetRecordReview = null;
  const presentation = ["modal", "floating", "embedded"].includes(dependencies.presentation) ? dependencies.presentation : "standalone";
  // Display-only member copies belong to this view, never to a cleanup request or public task snapshot.
  const cleanupMemberPreviews = new Map();
  const root = element(container, "section", "obe-set-note obe-v3-backup-inventory obe-v3-backup-restore");
  if (presentation !== "standalone") root.dataset.obeBackupPresentation = presentation;
  if (dependencies.firstReadSettings && presentation === "embedded") root.classList.add("obe-first-read-restore");
  const desktopDialog = presentation === "modal" ? root.closest(".obe-v3-backup-modal:not(.obe-v3-backup-modal-mobile)") : null;
  const dialogWindow = container.ownerDocument.defaultView ?? window;
  let batchLaunchDeadline = 0, batchSizeTimer = null;
  function holdBatchDialogSize() {
    clearBatchDialogSize();
    const height = desktopDialog?.getBoundingClientRect().height;
    if (!(height > 0)) return;
    // Keep the original footer hit area inside the centered dialog during the task and a quick repeat click.
    batchLaunchDeadline = performance.now() + 750;
    desktopDialog.style.setProperty("--obe-v3-backup-launch-height", `${height}px`);
  }
  function clearBatchDialogSize() {
    if (batchSizeTimer !== null) dialogWindow.clearTimeout(batchSizeTimer);
    batchSizeTimer = null;
    batchLaunchDeadline = 0;
    desktopDialog?.style.removeProperty("--obe-v3-backup-launch-height");
  }
  function releaseSettledBatchDialogSize() {
    if (!batchLaunchDeadline || batchSizeTimer !== null) return;
    const remaining = batchLaunchDeadline - performance.now();
    if (remaining > 0) batchSizeTimer = dialogWindow.setTimeout(clearBatchDialogSize, Math.ceil(remaining));
    else clearBatchDialogSize();
  }
  const viewId = `obe-backup-${crypto.randomUUID()}`;
  let composing = false;
  const workArea = root;
  const header = element(workArea, "header", "obe-v3-backup-header");
  const backButton = button(header, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-back", uiText("Back"));
  const embeddedClose = presentation === "embedded"
    ? button(header, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-embedded-close", uiText("Close backup and restore")) : null;
  embeddedClose?.setAttribute("aria-label", uiText("Close backup and restore"));
  const heading = element(header, "h2", "obe-v3-backup-heading", uiText("Backup and restore"));
  const contextCaption = element(header, "div", "obe-v3-backup-context");
  const statebar = element(workArea, "div", "obe-v3-backup-statebar");
  const statebarText = element(statebar, "div", "obe-v3-backup-statebar-text");
  statebarText.setAttribute("role", "status");
  statebarText.setAttribute("aria-live", "polite");
  const showTask = button(statebar, "obe-setup-btn obe-setup-btn-quiet", uiText("View details"));
  const workflow = element(workArea, "div", "obe-v3-backup-workflows");
  workflow.setAttribute("role", "tablist");
  workflow.setAttribute("aria-label", uiText("Backup and restore"));
  const backupWorkflow = button(workflow, "obe-setup-btn obe-v3-workflow-backup", uiText("Backup"));
  const restoreWorkflow = button(workflow, "obe-setup-btn obe-v3-workflow-restore", uiText("Restore"));
  const body = element(workArea, "div", "obe-v3-backup-body");
  const taskCard = element(body, "details", "obe-v3-backup-task");
  element(taskCard, "summary", "", uiText("Task and result details"));
  showTask.addEventListener("click", () => { taskCard.open = true; taskCard.scrollIntoView?.({ block: "nearest" }); });
  const taskTitle = element(taskCard, "h3");
  const status = element(taskCard, "div", "obe-v3-backup-task-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const taskHint = element(taskCard, "div", "obe-v3-backup-note", uiText("You can close this view and return through Backup and restore. Work continues while the plugin remains loaded; use Stop to request cancellation."));
  const stopButton = button(statebar, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-stop", uiText("Stop backup task"));
  stopButton.hidden = true;
  const backupCard = element(body, "section", "obe-v3-backup-card");
  const restorePanelId = `${viewId}-restore`;
  backupCard.id = `${viewId}-backup`;
  backupCard.setAttribute("role", "tabpanel");
  backupCard.setAttribute("aria-labelledby", `${viewId}-backup-tab`);
  for (const [tab, suffix] of [[backupWorkflow, "backup"], [restoreWorkflow, "restore"]]) {
    tab.id = `${viewId}-${suffix}-tab`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", suffix === "backup" ? backupCard.id : restorePanelId);
  }
  const backupStart = element(backupCard, "div", "obe-v3-backup-start");
  const backupSummary = element(backupStart, "div", "obe-v3-backup-summary");
  const createButton = button(backupStart, "obe-setup-btn obe-v3-backup-create", uiText("Save backup"));
  const backupDelivery = element(backupCard, "div", "obe-v3-backup-delivery");
  backupDelivery.hidden = true;
  const deliveryHint = element(backupDelivery, "div", "obe-v3-backup-note");
  deliveryHint.setAttribute("role", "status");
  const deliveryFeedback = element(backupDelivery, "div", "obe-v3-backup-delivery-feedback");
  deliveryFeedback.setAttribute("role", "status");
  const deliveryActions = element(backupDelivery, "div", "obe-v3-backup-actions");
  const vaultDeliveryNote = element(backupDelivery, "div", "obe-v3-backup-note", uiText("A Vault backup folder is not a ZIP and stays inside this Vault."));
  let handoffButton = null, handoffToken = null;
  const drafts = element(backupCard, "div", "obe-v3-backup-draft-warning", "");
  const contents = appendDetails(backupCard, uiText("Backup options"));
  contents.classList.add("obe-v3-backup-options");
  backupSummary.setAttribute("aria-label", uiText("This backup"));
  element(contents, "div", "obe-v3-backup-note", uiText(readingDataOnly ? "Original book file is missing"
    : "By default, the backup includes all saved reading data and original books. GlossTrail checks the data and verifies the new copy."));
  element(contents, "div", "obe-v3-backup-note", uiText("Unsaved Reader/editor drafts and external unsaved changes are not included. This does not check all Vault-wide dirty state."));
  element(contents, "div", "obe-v3-backup-note", uiText("ZIP limits: {0} MiB per archive, {1} MiB per file, {2} MiB expanded.",
    BACKUP_STREAM_LIMITS.maxArchiveBytes / 1048576, BACKUP_STREAM_LIMITS.maxMemberBytes / 1048576, BACKUP_STREAM_LIMITS.maxExpandedBytes / 1048576));
  const profileLabel = element(contents, "div", "obe-v3-backup-field", uiText("Backup contents"));
  const profile = element(profileLabel, "select", "obe-v3-backup-profile");
  profile.setAttribute("aria-label", uiText("Backup contents"));
  for (const [value, label] of PROFILE_OPTIONS) {
    if (allowsProfile(value)) element(profile, "option", "", uiText(label)).value = value;
  }
  const scopeLabel = element(contents, "div", "obe-v3-backup-field", uiText("Backup range"));
  const scope = element(scopeLabel, "select", "obe-v3-backup-scope");
  scope.setAttribute("aria-label", uiText("Backup range"));
  const allBooks = element(scope, "option", "", uiText("Entire library")); allBooks.value = "workspace";
  const oneBook = element(scope, "option", "", uiText("One book")); oneBook.value = "book";
  const bookLabel = element(contents, "label", "obe-v3-backup-field", uiText("Book to include"));
  const bookSelect = element(bookLabel, "select", "obe-v3-backup-book");
  bookSelect.setAttribute("aria-label", uiText("Book to include"));
  bookSelect.hidden = true;
  const vaultBackupButton = button(contents, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-create-folder", uiText("Create backup folder in this Vault (advanced)"));
  const backupUnavailable = element(backupCard, "div", "obe-v3-backup-warning obe-v3-backup-unavailable",
    uiText("To create a backup, enable a working reading library. You can select a backup to restore or prepare an isolated recovery copy before setting up a library."));

  const firstUse = element(contents, "section", "obe-v3-library-first-use");
  const emptyLibraryNote = element(firstUse, "div", "obe-v3-backup-note obe-v3-empty-library-note",
    uiText("Create a new reading library, or import a backup below. Do not create a library first when you want to restore."));
  const createEmpty = button(firstUse, "obe-setup-btn obe-setup-btn-quiet obe-v3-create-empty-workspace", uiText("Create new reading library"));
  createEmpty.addEventListener("click", () => {
    if (disposed || plugin._dataDisposed === true || state.disposed || createEmpty.disabled || createEmpty.hidden) return;
    createEmpty.disabled = true;
    const run = dependencies.runAction || ((action) => { void Promise.resolve().then(action).catch((error) => console.error("GlossTrail: workspace creation failed", error)); });
    run(async () => {
      try { await plugin._createV3EmptyWorkspaceFromSettings(); }
      finally { if (!state.disposed && plugin._dataDisposed !== true) notify(state); }
    });
  });
  const restoreCard = element(body, "section", "obe-v3-restore-card");
  restoreCard.id = restorePanelId;
  restoreCard.setAttribute("role", "tabpanel");
  restoreCard.setAttribute("aria-labelledby", restoreWorkflow.id);
  const targetWarning = element(restoreCard, "div", "obe-v3-backup-warning obe-v3-restore-target-warning");
  const sourcePicker = element(restoreCard, "details", "obe-v3-backup-source-picker");
  const sourcePickerTitle = element(sourcePicker, "summary", "", uiText("Choose a backup"));
  const sourceActions = element(sourcePicker, "div", "obe-v3-backup-source-actions");
  const existingSourceChoice = button(sourceActions, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-source-existing-choice", uiText("Choose a backup folder in this Vault"));
  const sourceLabel = element(sourcePicker, "label", "obe-v3-backup-field", uiText("Backup source"));
  sourceLabel.hidden = true;
  const sourceMode = element(sourceLabel, "select", "obe-v3-backup-source-mode");
  for (const [value, label] of [["zip", "ZIP file"], ["directory", "Folder in this Vault"], ["existing", "Existing backup in this Vault"]]) {
    element(sourceMode, "option", "", uiText(label)).value = value;
  }
  const zipSource = element(sourcePicker, "div", "obe-v3-backup-source-zip");
  const importButton = button(zipSource, "obe-setup-btn obe-v3-backup-import", uiText("Choose backup ZIP"));
  sourceActions.prepend(importButton);
  const importInput = element(zipSource, "input", "obe-v3-backup-import-file");
  importInput.type = "file"; importInput.accept = ".zip,application/zip,application/x-zip-compressed"; importInput.hidden = true;
  const zipLimits = appendDetails(zipSource, uiText("Technical details"));
  element(zipLimits, "div", "obe-v3-backup-note", uiText("ZIP limits: {0} MiB per archive, {1} MiB per file, {2} MiB expanded.",
    BACKUP_STREAM_LIMITS.maxArchiveBytes / 1048576, BACKUP_STREAM_LIMITS.maxMemberBytes / 1048576, BACKUP_STREAM_LIMITS.maxExpandedBytes / 1048576));
  const directorySource = element(sourcePicker, "div", "obe-v3-backup-source-directory");
  const directoryLabel = element(directorySource, "label", "obe-v3-backup-field", uiText("Backup folder path in this Vault"));
  const directoryPath = element(directoryLabel, "input", "obe-v3-backup-directory-path");
  directoryPath.type = "text";
  directoryPath.placeholder = uiText("For example: Backups/My reading backup");
  const directoryHint = element(directorySource, "div", "obe-v3-backup-note", uiText("Enter a folder path relative to this Vault. ZIP compression and generated folder names are not required. System absolute paths are not read."));
  const directoryButton = button(directorySource, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-import-directory", uiText("Import backup folder"));
  const retainSourceButton = button(sourcePicker, "obe-setup-btn obe-setup-btn-quiet obe-v3-source-retain", uiText("Keep a backup copy in this Vault (advanced)"));
  const existingSource = element(sourcePicker, "div", "obe-v3-backup-source-existing");
  element(existingSource, "div", "obe-v3-backup-note obe-v3-backup-source-existing-hint",
    uiText("Searches this Vault's plugin backup folders only. ZIP files are not listed; select a ZIP file manually."));
  const chooseButton = button(existingSource, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-discover", uiText("Refresh backup list"));
  const choiceLabel = element(existingSource, "label", "obe-v3-backup-field", uiText("Backups found in this Vault"));
  const choices = element(choiceLabel, "select", "obe-v3-backup-choices");
  choices.setAttribute("aria-label", uiText("Backups found in this Vault"));
  const sourceMore = appendDetails(sourcePicker, uiText("More source options"));
  const directorySourceChoice = button(sourceMore, "obe-setup-btn obe-setup-btn-quiet", uiText("Use a Vault-relative backup directory"));
  sourceMore.append(directorySource, retainSourceButton);
  for (const [control, value] of [[existingSourceChoice, "existing"], [directorySourceChoice, "directory"]]) {
    control.addEventListener("click", () => {
      if (disposed || state.current || control.disabled) return;
      sourceMode.value = value;
      sourceMode.dispatchEvent(new container.ownerDocument.defaultView.Event("change", { bubbles: true }));
      if (value === "existing") chooseButton.click();
    });
  }
  const choiceDetail = element(restoreCard, "div", "obe-v3-backup-choice-detail");
  const catalogSummary = element(restoreCard, "div", "obe-v3-backup-catalog-summary");
  const selectionSummary = element(catalogSummary, "div", "obe-v3-restore-selection");
  const knowledgePanel = element(restoreCard, "section", "obe-v3-knowledge-notes");
  knowledgePanel.hidden = true;
  const assetImportPanel = element(restoreCard, "section", "obe-v3-asset-import-panel");
  assetImportPanel.hidden = true;
  const restoreButton = button(catalogSummary, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-run", uiText("Restore entire reading library"));
  targetWarning.setAttribute("role", "status");
  catalogSummary.after(targetWarning);
  restoreButton.disabled = true;
  const confirmationPanel = element(body, "section", "obe-v3-restore-confirmation");
  confirmationPanel.hidden = true;
  const confirmationFields = element(confirmationPanel, "dl", "obe-v3-restore-confirm-fields");
  const confirmField = label => {
    const row = element(confirmationFields, "div", "obe-v3-restore-confirm-row");
    element(row, "dt", "", uiText(label));
    return element(row, "dd");
  };
  const confirmSource = confirmField("Source");
  const confirmContents = confirmField("Backup contents");
  const confirmTarget = confirmField("Target folder");
  const restoreLinkLabel = element(confirmField("Workspace association"), "label", "obe-v3-preserve-choice");
  const restoreLink = element(restoreLinkLabel, "input"); restoreLink.type = "checkbox";
  element(restoreLinkLabel, "span", "", uiText("Associate this reading library after restore"));
  const confirmWarning = element(confirmationPanel, "div", "obe-v3-backup-warning");
  const confirmDetails = appendDetails(confirmationPanel, uiText("Technical details"));
  const confirmationText = element(confirmDetails, "div", "obe-v3-backup-note");
  const recordReviewPanel = element(body, "section", "obe-v3-backup-record-review");
  const confirmRestoreButton = button(confirmationPanel, "obe-setup-btn obe-v3-restore-confirm", uiText("Restore and associate reading library"));
  let confirmation = null;
  let targetPreflight = null;
  let originalRestorePreview = null;
  const activationWarning = element(restoreCard, "div", "obe-v3-backup-warning");
  const recoveryChoices = element(restoreCard, "div", "obe-v3-recovery-choices");
  const restoreAdvanced = element(restoreCard, "details", "obe-v3-backup-advanced");
  element(restoreAdvanced, "summary", "", uiText("Advanced: enter a path or run diagnostics"));
  const previewButton = button(restoreAdvanced, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-preview", uiText("Preview selected backup"));
  const prepareButton = button(restoreAdvanced, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-stage", uiText("Prepare restore"));
  prepareButton.disabled = true;
  const manualLabel = element(restoreAdvanced, "label", "obe-v3-backup-field", uiText("Backup folder path in this Vault"));
  const manualPath = element(manualLabel, "input", "obe-v3-restore-backup-path");
  manualPath.type = "text";
  manualPath.placeholder = uiText("Paste backup folder path");
  const manualPreview = button(restoreAdvanced, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-manual-preview", uiText("Preview this path"));
  const verifyLabel = element(restoreAdvanced, "label", "obe-v3-backup-field", uiText("Verify a saved backup independently"));
  const verifyPath = element(verifyLabel, "input", "obe-v3-backup-verify-path");
  verifyPath.type = "text";
  verifyPath.placeholder = uiText("Paste backup folder path");
  const verifyButton = button(restoreAdvanced, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-verify", uiText("Verify backup"));
  const stagedLabel = element(restoreAdvanced, "label", "obe-v3-backup-field", uiText("Staged recovery-copy path"));
  const stagedPath = element(stagedLabel, "input", "obe-v3-restore-staged-path");
  stagedPath.type = "text";
  stagedPath.placeholder = uiText("Paste staged restore folder path");
  const verifyStageButton = button(restoreAdvanced, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-verify", uiText("Verify prepared recovery copy"));
  const inventoryDetails = element(backupCard, "details", "obe-v3-backup-advanced");
  element(inventoryDetails, "summary", "", uiText("Advanced: check saved data before backup"));
  const inventoryButton = button(inventoryDetails, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-inspect", uiText("Check saved data"));
  contents.querySelector("summary").after(scopeLabel);
  scopeLabel.appendChild(bookLabel);
  const scopeChoices = choiceRows(scopeLabel, scope, [
    ["workspace", "Entire reading library", "Includes this reading library only. Other files in the Vault are excluded."],
    ["book", "One book", "Select the book to include."],
  ], "Backup range");
  const profileChoices = choiceRows(profileLabel, profile, [
    ["full", "Full backup", "Original books, reading assets and Markdown notes. Recommended."],
    ["workspace", "Reading data and notes", "Highlights, notes, bookmarks and saved state, without original books."],
    ["knowledge", "Knowledge notes only", "Readable Markdown notes; cannot independently restore a reading library."],
  ].filter(([value]) => allowsProfile(value)), "Backup contents");
  const output = element(contents, "section", "obe-v3-backup-output");
  element(output, "h3", "", uiText("Save as ZIP"));
  element(output, "div", "obe-v3-backup-note", uiText("Only saved content is included. ZIP files are not encrypted."));
  const outputHint = element(output, "div", "obe-v3-backup-note obe-v3-backup-output-capability");
  let fileTargetCapability = "unknown";
  let fileTargetProbeError = "";
  let capabilityGeneration = 0;
  const backupMore = appendDetails(contents, uiText("More options"));
  backupMore.append(vaultBackupButton, inventoryDetails);
  const maintenancePanel = element(body, "section", "obe-v3-backup-maintenance");
  maintenancePanel.hidden = true;
  element(maintenancePanel, "h3", "", uiText("Check unfinished operations"));
  maintenancePanel.append(activationWarning, recoveryChoices);
  const maintenanceCheck = button(maintenancePanel, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-maintenance-check", uiText("Check unfinished operations"));
  const originalPanel = element(maintenancePanel, "div", "obe-v3-backup-original-operations");
  const cleanupPanel = element(maintenancePanel, "div", "obe-v3-backup-cleanup-operations");
  const maintenanceMore = appendDetails(maintenancePanel, uiText("More maintenance operations"));
  element(contents, "div", "obe-v3-backup-note", uiText("Skipping saved reading positions is unavailable for this backup format."));
  element(contents, "div", "obe-v3-backup-note", uiText("The Markdown-only ZIP is not a restorable backup. Standalone Markdown export is not available in this panel."));
  maintenanceMore.append(restoreAdvanced);
  const diagnostics = appendDetails(restoreCard, uiText("Advanced restore tools"));
  const openMaintenance = button(diagnostics, "obe-setup-btn obe-setup-btn-quiet", uiText("Inspect recovery and process files"));
  // History must not sit between a verified source and its first selectable book.
  body.append(taskCard);
  const maintenanceBar = element(workArea, "div", "obe-v3-backup-maintenance-bar");
  const maintenanceEntry = button(maintenanceBar, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-maintenance-entry", uiText("Check unfinished operations"));

  const footer = element(root, "footer", "obe-v3-backup-footer");
  const footerSummary = element(footer, "div", "obe-v3-backup-footer-summary");
  const footerBack = button(footer, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-footer-back", uiText("Back"));
  const cancelRestoreButton = button(footer, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-cancel", uiText("Cancel"));
  const primary = button(footer, "obe-setup-btn obe-v3-backup-primary", uiText("Prepare backup file"));
  let primaryAction = null;
  primary.addEventListener("click", () => {
    if (disposed || state.disposed || plugin._dataDisposed === true || primary.disabled || primary.hidden) return;
    if (root.dataset.obeBackupScreen === "catalog") {
      const captured = captureSelectedAssets();
      if (captured) {
        holdBatchDialogSize();
        runAssetImport(captured);
      } else if (!state.current && isSelectedBackupRoot(state.selectedBackupRoot)) {
        state.assetSelectedIds = [];
        state.assetPositionIds = new Set();
        state.assetCatalogNotice = uiText("The backup or current library changed. Review the refreshed availability before restoring again.");
        loadAssetBooks(state.selectedBackupRoot, true);
      }
      return;
    }
    if (!primaryAction?.isConnected || primaryAction.disabled) return;
    // Dispatch synchronously through the existing gate, preserving file-picker user activation.
    primaryAction.click();
  });
  function openMaintenancePanel() {
    if (disposed || state.current || state.disposed) return;
    state.panelView = "maintenance";
    confirmation = null;
    clearOriginalAssetPreview();
    notify(state);
  }
  maintenanceEntry.addEventListener("click", openMaintenancePanel);
  openMaintenance.addEventListener("click", openMaintenancePanel);
  maintenanceCheck.addEventListener("click", () => { if (!maintenanceCheck.disabled) startDiscovery(); });
  backButton.addEventListener("click", goBack);
  embeddedClose?.addEventListener("click", () => {
    if (!disposed && typeof dependencies.onClose === "function") dependencies.onClose(true);
  });
  footerBack.addEventListener("click", goBack);
  root.addEventListener("compositionstart", () => { composing = true; });
  root.addEventListener("compositionend", () => { composing = false; });
  root.addEventListener("keydown", handleEscape);
  workflow.addEventListener("keydown", (event) => {
    if (composing || event.isComposing || state.current || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? "backup" : event.key === "End" ? "restore" : state.workflow === "backup" ? "restore" : "backup";
    switchWorkflow(next);
    (next === "backup" ? backupWorkflow : restoreWorkflow).focus();
  });

  function choiceRows(parent, select, options, label) {
    select.hidden = true;
    const group = element(parent, "div", "obe-v3-backup-choice-group");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", uiText(label));
    const name = `${viewId}-${select.className}`;
    return options.map(([value, title, description]) => {
      const row = element(group, "label", "obe-v3-backup-choice");
      const input = element(row, "input");
      input.type = "radio"; input.name = name; input.value = value;
      const text = element(row, "span", "obe-v3-backup-choice-text");
      const titleText = uiText(title), descriptionText = uiText(description);
      element(text, "strong", "", titleText);
      const descriptionNode = element(text, "span", "obe-v3-backup-note", descriptionText);
      input.addEventListener("change", () => {
        if (!input.checked || input.disabled || disposed || state.current) return;
        select.value = value;
        select.dispatchEvent(new container.ownerDocument.defaultView.Event("change", { bubbles: true }));
      });
      return { input, row, value, title: titleText, description: descriptionText, descriptionNode };
    });
  }

  function goBack() {
    if (disposed || state.disposed || plugin._dataDisposed === true) return false;
    if (assetRecordReview && state.current?.kind === "record-review-preview") { closeRecordReview(); return true; }
    if (state.current) return false;
    if (confirmation) { closeWholeConfirmation(); return true; }
    if (assetRecordReview) { closeRecordReview(); return true; }
    if (originalRestorePreview) { originalRestorePreview = null; notify(state); return true; }
    if (state.assetContinuationPreview) { state.assetContinuationPreview = null; state.assetContinuationChecked = false; notify(state); return true; }
    if (state.panelView !== "form") {
      const doc = container.ownerDocument, previous = doc.activeElement;
      const ownedFocus = root.contains(previous) || !previous || previous === doc.body;
      state.panelView = "form"; notify(state);
      // Footer/header Back is now hidden. All three return routes share the same local entry.
      const active = doc.activeElement, owner = plugin.app?.plugins?.plugins?.["glosstrail"];
      const entry = maintenanceBar.hidden ? openMaintenance : maintenanceEntry;
      if (ownedFocus && (!owner || owner === plugin) && !disposed && !state.disposed && !plugin._dataDisposed && root.isConnected
        && !entry.disabled && !entry.closest("[hidden], [inert]") && (active === previous || !active || active === doc.body)) {
        if (entry === openMaintenance) diagnostics.open = true;
        entry.focus({ preventScroll: true });
      }
      return true;
    }
    return false;
  }

  function handleEscape(event) {
    if (event.key !== "Escape" || disposed) return false;
    // IME owns Escape until composition ends; never convert candidate selection to closing/Stop.
    if (isComposingKey(event, composing)) {
      event.stopPropagation(); return true;
    }
    if (goBack()) {
      event.preventDefault(); event.stopPropagation(); return true;
    }
    if (presentation === "embedded" && typeof dependencies.onClose === "function") {
      event.preventDefault(); event.stopPropagation(); dependencies.onClose(true); return true;
    }
    return false;
  }

  let service = plugin._v3RuntimeState?.enabled === true ? plugin._v3RuntimeState.application?.readerDataService : null;
  const vaultForDiscovery = () => dependencies.vaultAdapter?.() || new ObsidianVaultAdapter(plugin.app.vault, undefined, workspaceRoot);
  const restoreDependencies = () => dependencies.restoreDependencies || createFallbackDependencies(plugin, workspaceRoot);
  let healthyBackup = false;
  let unsubscribe = null;

  function selectedRoot() {
    const selected = choices.value;
    return selected || state.selectedBackupRoot || "";
  }

  function rememberBackupOptions(request = {}) {
    if (bookTarget) return; // A book menu must not change the normal panel’s saved scope.
    state.backupOptions = {
      profile: PROFILE_OPTIONS.some(([value]) => value === request.profile) ? request.profile : profile.value,
      scope: request.scope === "book" || request.bookId ? "book" : "workspace",
      ...(typeof request.bookId === "string" && request.bookId ? { bookId: request.bookId } : {}),
    };
  }

  function currentBackupRequest() {
    if (bookTarget) return { profile: profile.value, bookId: bookTarget.bookId };
    return { profile: profile.value, ...(scope.value === "book" ? { bookId: bookSelect.value } : {}) };
  }

  function updateControls(snapshot = snapshotOf(state)) {
    if (readingDataOnly) profile.value = "workspace";
    service = plugin._v3RuntimeState?.enabled === true ? plugin._v3RuntimeState.application?.readerDataService : null;
    healthyBackup = targetCurrent() && plugin.settings?.v3DataEnabled === true
      && (typeof service?.saveBackupArchive === "function" || typeof service?.createBackup === "function");
    const busy = !!snapshot.operation;
    const canStart = !busy && plugin._dataDisposed !== true && !state.disposed;
    const backingUp = state.workflow === "backup";
    if (assetRecordReview && !assetRecordReviewCurrent(assetRecordReview)) {
      clearAssetRecordReview();
      state.assetCatalogNotice = uiText("The backup or current library changed. Review the refreshed availability before restoring again.");
    }
    for (const [tab, selectedTab] of [[backupWorkflow, backingUp], [restoreWorkflow, !backingUp]]) {
      tab.setAttribute("aria-selected", String(selectedTab));
      tab.setAttribute("aria-pressed", String(selectedTab));
      tab.tabIndex = selectedTab ? 0 : -1;
      tab.disabled = !canStart;
    }
    const maintaining = state.panelView === "maintenance";
    backupCard.hidden = !backingUp || maintaining;
    restoreCard.hidden = backingUp || maintaining;
    maintenancePanel.hidden = !maintaining;
    maintenanceEntry.disabled = !canStart;
    maintenanceCheck.disabled = !canStart;
    workflow.hidden = maintaining;
    const noWorkspace = plugin._v3RuntimeState?.reason === "workspace-uninitialized";

    contextCaption.textContent = uiText(noWorkspace ? "No reading library is initialized" : plugin._v3RuntimeState?.enabled ? "Current reading library" : "Reading library is unavailable");
    sourceMode.value = state.sourceMode;
    sourceMode.disabled = existingSourceChoice.disabled = directorySourceChoice.disabled = !canStart;
    zipSource.hidden = state.sourceMode !== "zip";
    directorySource.hidden = state.sourceMode !== "directory";
    existingSource.hidden = state.sourceMode !== "existing";
    const showingAssetResult = !state.assetSelectionVisible && !!currentAssetResult();
    sourcePicker.hidden = snapshot.operation?.kind === "asset-import" || showingAssetResult;
    sourcePicker.classList.toggle("obe-v3-backup-source-initial", !state.selectedBackupRoot);
    sourcePicker.open = state.choosingSource || !state.selectedBackupRoot && !state.restoreResume;
    sourcePickerTitle.tabIndex = !state.selectedBackupRoot && !state.restoreResume ? -1 : 0;
    sourcePickerTitle.textContent = uiText(state.selectedBackupRoot || state.restoreResume ? "Change backup" : "Choose a backup");
    choiceDetail.hidden = !state.choosingSource || state.sourceMode !== "existing";
    openMaintenance.disabled = !canStart;
    backupUnavailable.hidden = healthyBackup;
    firstUse.hidden = !noWorkspace || maintaining;
    emptyLibraryNote.hidden = !noWorkspace;
    createEmpty.hidden = !noWorkspace;
    createEmpty.disabled = !canStart || !noWorkspace || plugin.settings?.v3DataEnabled !== true || !!plugin._v3LibraryCreation
      || typeof plugin._createV3EmptyWorkspaceFromSettings !== "function";
    const taskKind = snapshot.operation?.kind || [snapshot.lastBusinessResult, snapshot.lastResult, state.exportFile?.receipt].find(result => result && !result.result?.targetDismissed
      && !(showingAssetResult && result.kind === "asset-import"))?.kind;
    taskCard.hidden = !taskKind && !state.lastMaintenanceResult;
    taskTitle.textContent = uiText(snapshot.operation ? "Current task" : "Latest result");
    taskHint.hidden = !snapshot.operation;
    const isDraft = draftState(plugin);
    setText(drafts, isDraft
      ? uiText("Unsaved Reader drafts are present. Return and save them first, or choose the explicit saved-data-only backup action.")
      : uiText("This check covers the Reader dirty-state signal only; external editor and other Vault drafts may still be unsaved."));
    drafts.hidden = !isDraft;
    const sharing = !!state.exportFile?.saving;
    createButton.textContent = uiText(isDraft ? fileTargetCapability === "chosen-file" ? "Choose location and back up saved data only"
      : "Prepare backup of saved content only" : "Save backup");
    createButton.disabled = !canStart || sharing || !healthyBackup || fileTargetCapability === "unsupported" || typeof service?.saveBackupArchive !== "function" || scope.value === "book" && !bookSelect.value;
    outputHint.textContent = uiText(fileTargetCapability === "unsupported" ? "System ZIP saving or sharing is not available on this device."
      : fileTargetCapability === "system-share" ? "The panel prepares and verifies a ZIP, then opens the system save or share interface if the device allows it. System sharing does not confirm final saving."
        : fileTargetCapability === "chosen-file" ? "Choose the real file destination before backup capture begins." : "The host will check available save or share capabilities; no destination is assumed.");
    vaultBackupButton.disabled = !canStart || sharing || !healthyBackup || typeof service?.createBackup !== "function" || scope.value === "book" && !bookSelect.value;
    renderBackupDelivery(snapshot);
    profile.disabled = readingDataOnly || !canStart || !healthyBackup;
    scope.disabled = !!bookTarget || !canStart || !healthyBackup;
    bookSelect.disabled = !!bookTarget || busy || !healthyBackup || state.bookChoices === null;
    stopButton.hidden = !snapshot.operation;
    stopButton.textContent = uiText(snapshot.operation?.status === "stopping" ? "Stopping; waiting for the current operation" : "Stop further processing");
    stopButton.disabled = !snapshot.operation || snapshot.operation.status === "stopping" || plugin._dataDisposed === true;
    importButton.disabled = !canStart;
    retainSourceButton.hidden = !isBackupSourceId(state.selectedBackupRoot);
    retainSourceButton.disabled = !canStart || !resolveBackupSource(state.selectedBackupRoot, plugin);
    importInput.disabled = !canStart;
    directoryPath.disabled = !canStart;
    directoryButton.disabled = !canStart || !captureBackupDirectoryPath(directoryPath.value);
    chooseButton.disabled = !canStart;
    choices.disabled = busy || !state.backupChoices.some((choice) => choice.kind === "backup");
    previewButton.disabled = !canStart || !isSelectedBackupRoot(selectedRoot());
    manualPath.disabled = busy;
    manualPreview.disabled = !canStart || !isBackupRoot(manualPath.value.trim());
    prepareButton.disabled = !canStart || !state.restorePreview?.canStage || !isBackupRoot(state.restorePreview.root)
      || !canActivateRestore(plugin, false, true) || typeof plugin._prepareV3BackupRestoreFromSettings !== "function";
    verifyPath.disabled = busy;
    verifyButton.disabled = !canStart || !isBackupRoot(verifyPath.value.trim());
    stagedPath.disabled = busy;
    verifyStageButton.disabled = !canStart || !isRestoreStageRoot(stagedPath.value.trim());
    inventoryButton.disabled = !canStart || !healthyBackup || typeof service?.inspectBackup !== "function";
    const selected = currentRestoreSelection();
    const pending = selected?.stageRoot ? pendingRestoreForStage(plugin, selected.stageRoot) : null;
    const targetReady = canActivateRestore(plugin, !!pending, true) && (!isBackupSourceId(selected?.root) || typeof plugin._restoreV3BackupSourceFromSettings === "function");
    if (targetPreflight && (!selectionMatches(targetPreflight) || !targetReady || busy || backingUp || maintaining || state.choosingSource)) clearTargetPreflight();
    restoreButton.hidden = (!selected?.canStage && !selected?.stageRoot) || !targetReady || showingAssetResult;
    restoreButton.disabled = !canStart || restoreButton.hidden || !!targetPreflight?.checking;
    targetWarning.hidden = restoreButton.hidden || !targetPreflight;
    targetWarning.classList.toggle("obe-v3-backup-warning", !targetPreflight?.checking);
    setText(targetWarning, targetWarning.hidden ? "" : targetPreflight.message);
    if (confirmation && !selectionMatches(confirmation)) {
      confirmation = null;
      state.selectionError = uiText("The selection or current library changed. Check it again before restoring.");
    }
    confirmationPanel.hidden = !confirmation;
    restoreLink.disabled = busy;
    confirmRestoreButton.disabled = !canStart || !targetReady || !confirmation || !selectionMatches(confirmation)
      || !restoreLink.checked || !isWorkspaceRoot(confirmation.targetRoot);
    cancelRestoreButton.disabled = busy;
    catalogSummary.hidden = showingAssetResult || !selected && state.assetSource?.root !== state.selectedBackupRoot
      && !["preview", "inspect-restore"].includes(snapshot.operation?.kind);
    assetImportPanel.hidden = !state.selectedBackupRoot || !!state.restoreResume || selected?.profile === "knowledge";
    const confirming = !!confirmation || !!assetRecordReview;
    if (confirming) restoreCard.hidden = true;
    workflow.hidden = maintaining || confirming;
    contextCaption.hidden = confirming || maintaining || backingUp;
    recordReviewPanel.hidden = !assetRecordReview;
    for (const [rows, selectedValue, disabled] of [[scopeChoices, scope.value, scope.disabled], [profileChoices, profile.value, profile.disabled]]) {
      for (const { input, row, value } of rows) {
        input.checked = value === selectedValue; input.disabled = disabled;
        row.classList.toggle("is-selected", input.checked);
      }
    }
    const scopeName = scope.value === "book" ? bookSelect.selectedOptions[0]?.textContent || uiText("Choose a book") : uiText("Entire reading library");
    backupSummary.textContent = uiText("{0} · {1}", scopeName, uiText(profile.value === "full" ? "Original books and saved reading records"
      : profile.value === "workspace" ? "Saved reading records only" : "Markdown notes only (not restorable)"));
    maintenanceBar.hidden = maintaining || confirming || !hasUnfinishedWork();
    taskCard.hidden = taskCard.hidden || confirming || taskKind === "asset-books" && !snapshot.operation && !snapshot.lastBusinessResult && !state.exportFile?.receipt;
    renderSelection(snapshot);
    renderAssetImportPanel(snapshot);
    renderKnowledgeNotes();
    originalPanel.replaceChildren(); cleanupPanel.replaceChildren();
    renderOriginalAssetOperations(snapshot);
    renderAssetCleanup(snapshot);
    if (maintaining && state.assetContinuationPreview?.status === "source-required") {
      maintenancePanel.insertBefore(sourcePicker, originalPanel);
      sourcePicker.hidden = false; sourcePicker.open = true;
    } else if (sourcePicker.parentElement !== restoreCard) restoreCard.insertBefore(sourcePicker, choiceDetail);
    renderTaskHeadline(snapshot);
    syncFooter(snapshot);
    restoreCatalogFocus(snapshot);
  }

  function hasUnfinishedWork() {
    const inspection = plugin._v3RestoreActivationInspection;
    return inspection?.blocked === true || inspection?.records?.some(record => record.status === "pending")
      || plugin._v3WorkspaceRecoveryState?.checkpoint || plugin._v3WorkspaceRecoveryState?.invalid
      || state.backupChoices.some(choice => choice.kind === "restore")
      || state.assetOriginalOperations?.length > 0 || state.assetEligibility?.plans.some(plan => plan.originalOperations?.length
        || plan.reasons?.includes("association-receipt-unconfirmed"))
      || state.lastBusinessResult?.result?.books?.some(book => book.receiptPending
        || state.assetOriginalOperations === null && book.originalOperationRetained);
  }

  function captureOutputOwner() {
    return {
      app: plugin.app, vault: plugin.app?.vault, adapter: plugin.app?.vault?.adapter,
      runtime: plugin._v3RuntimeState, enabled: plugin._v3RuntimeState?.enabled, dataEnabled: plugin.settings?.v3DataEnabled,
      service: plugin._v3RuntimeState?.application?.readerDataService, workspaceId: plugin._v3WorkspaceId,
      binding: plugin._v3WorkspaceBinding, expectedWorkspaceId: plugin._v3ExpectedWorkspaceId,
    };
  }

  function sameOutputOwner(owner) {
    return !!owner && !state.disposed && plugin._dataDisposed !== true && restoreScopeMatches(owner)
      && plugin.app === owner.app && plugin.app?.vault === owner.vault && plugin.app?.vault?.adapter === owner.adapter
      && plugin._v3RuntimeState?.enabled === owner.enabled && plugin.settings?.v3DataEnabled === owner.dataEnabled
      && plugin._v3RuntimeState?.application?.readerDataService === owner.service
      && plugin._v3WorkspaceId === owner.workspaceId;
  }

  // The private file survives panel changes. A previous receipt proves which
  // bytes are available, but cannot authorize a new Book card to share them.
  function canHandoff(exported) {
    const task = exported?.receipt;
    if (!task || task.outcome !== "completed" || task.result?.downloadToken !== exported.token
      || !sameOutputOwner(exported.owner) || !targetCurrent()) return false;
    if (!bookTarget) return true;
    return ["create", "export"].includes(task.kind) && task.request?.bookId === bookTarget.bookId
      && acceptsRequest(task.request) && task.request.profile === task.result.profile
      && task.result.workspaceId === bookTarget.workspaceId;
  }

  function backupResultBelongsToView(result) {
    if (!result || result.kind === "export") return false; // A historical folder export is not a receipt for the current form.
    if (!["create", "inventory"].includes(result.kind)) return !bookTarget;
    if (result.kind === "create" && (result.request?.profile !== profile.value
      || result.result?.delivery === "prepared" && !canHandoff(state.exportFile))) return false;
    if (scope.value === "book") {
      const bookId = currentBackupRequest().bookId;
      return !!bookId && result.request?.bookId === bookId && !priorBookViewResults?.has(result);
    }
    return !!result.request && !result.request.bookId;
  }

  function backupDeliveryTask() {
    if (state.workflow !== "backup" || state.panelView !== "form") return null;
    const receipt = state.exportFile?.receipt;
    const pendingForThisBook = bookTarget && receipt?.result?.delivery === "prepared"
      && receipt.request?.profile === profile.value && canHandoff(state.exportFile);
    if (receipt?.kind === "create" && (backupResultBelongsToView(receipt) || pendingForThisBook)) return receipt;
    const latest = state.lastBusinessResult;
    return latest?.kind === "create" && backupResultBelongsToView(latest) ? latest : null;
  }

  function inlineHandoffToken() {
    const task = backupDeliveryTask(), result = task?.result;
    return ["prepared", "shared"].includes(result?.delivery) && result.downloadToken === state.exportFile?.token
      && task.request?.profile === profile.value && canHandoff(state.exportFile)
      ? result.downloadToken : null;
  }

  function renderBackupDelivery(snapshot) {
    const task = backupDeliveryTask(), result = task?.result;
    const failed = !snapshot.operation && result?.externalOutput && !result.targetDismissed && task.outcome !== "completed";
    const token = inlineHandoffToken();
    const exported = token ? state.exportFile : null;
    const retryToken = result?.delivery === "prepared" ? token : null;
    if (handoffToken !== retryToken) {
      handoffButton?.remove(); handoffButton = null; handoffToken = retryToken;
      if (retryToken) {
        handoffButton = button(deliveryActions, "obe-setup-btn obe-v3-backup-save-file", uiText("Choose where to save or share"));
        handoffButton.addEventListener("click", event => {
          if (event.currentTarget === handoffButton && handoffToken === retryToken && inlineHandoffToken() === retryToken) {
            void saveExport(retryToken);
          }
        });
      }
    }
    if (handoffButton) {
      // Keep the same action for a cancelled handoff, but offer no second
      // gesture while the system chooser owns the current file.
      handoffButton.disabled = !!snapshot.operation || !!exported?.saving;
      if (exported?.saving) handoffButton.remove();
      else if (handoffButton.parentElement !== deliveryActions) deliveryActions.append(handoffButton);
    }
    const feedback = exportHandoffMessage(exported?.feedback);
    deliveryFeedback.textContent = feedback;
    deliveryFeedback.hidden = !feedback;
    deliveryFeedback.classList.toggle("obe-v3-backup-warning", exported?.feedback?.status === "failed");
    const unavailable = fileTargetCapability === "unsupported";
    const folderAvailable = !vaultBackupButton.disabled && (unavailable || !!fileTargetProbeError || failed && task.kind === "create"
      || exported?.feedback?.status === "failed");
    if (folderAvailable && vaultBackupButton.parentElement !== deliveryActions) deliveryActions.prepend(vaultBackupButton);
    else if (!folderAvailable && vaultBackupButton.parentElement !== backupMore) inventoryDetails.before(vaultBackupButton);
    vaultBackupButton.textContent = uiText(folderAvailable ? "Keep a backup folder in this Vault" : "Create backup folder in this Vault (advanced)");
    vaultDeliveryNote.hidden = !folderAvailable;
    deliveryActions.hidden = (!handoffButton || !!exported?.saving) && !folderAvailable;
    const hint = exported ? exported.saving ? uiText("Waiting for the system save or share interface…") : result.delivery === "shared"
      ? uiText("The backup file was handed to the system for saving or sharing. This does not confirm off-device protection.")
      : uiText("Verified ZIP ready: {0}. Choose where to save or share it.", result.fileName)
      : failed ? uiText("The backup file was not confirmed: {0}", result.message || uiText("unknown"))
        : unavailable ? uiText("System ZIP saving or sharing is not available on this device.")
          : fileTargetProbeError ? uiText("Could not check output capability: {0}", fileTargetProbeError)
            : !snapshot.operation && !result?.delivery && fileTargetCapability === "system-share" ? outputHint.textContent : "";
    deliveryHint.textContent = hint;
    deliveryHint.hidden = !hint;
    deliveryHint.classList.toggle("obe-v3-backup-warning", !!failed);
    backupDelivery.hidden = !hint && !token && !folderAvailable;
  }

  function renderTaskHeadline(snapshot) {
    const latest = snapshot.lastResult, business = snapshot.lastBusinessResult;
    const result = state.panelView === "maintenance" ? state.lastMaintenanceResult
      : state.workflow === "backup" ? backupResultBelongsToView(state.lastResult) ? latest : null
        : state.choosingSource ? latest?.kind === "discover" ? latest : null
          : latest?.kind === "asset-books" && latest.outcome === "completed"
            ? business?.kind.startsWith("record-review-") ? business : null : latest;
    const message = snapshot.operation ? progressText(snapshot.operation) : state.workflow === "restore" && state.assetCatalogNotice
      ? state.assetCatalogNotice : state.workflow === "restore" && state.selectionError ? state.selectionError : businessHeadline(result);
    const detailedHistory = !taskCard.hidden;
    statebarText.hidden = !message;
    statebar.hidden = !!confirmation || !!assetRecordReview && !snapshot.operation || !message && !detailedHistory;
    statebarText.textContent = message;
    showTask.hidden = taskCard.hidden;
  }

  function businessHeadline(result) {
    if (!result || result.kind === "record-review-preview" || result.result?.targetDismissed) return "";
    if (result.kind === "asset-import") return "";
    if (result.result?.delivery === "shared") return uiText("Handed to system share; final saving is not confirmed");
    if (result.result?.delivery === "saved") return uiText("Backup saved and independently verified");
    if (result.result?.delivery === "prepared") return uiText("Backup file prepared; waiting to save or share");
    if (result.outcome !== "completed") return uiText("Operation needs attention; view details");
    if (result.kind === "import") {
      if (result.request?.fileName) return uiText("Selected ZIP verified; no restore has been performed.");
      if (result.request?.folderPath) return uiText("Selected Vault folder verified; no restore has been performed.");
      return uiText(result.result?.directSource ? "Backup verified; no restore has been performed." : "Backup imported and selected");
    }
    if (result.kind === "discover") {
      const count = result.result.filter(choice => choice.kind === "backup").length;
      return count
        ? uiText("Plugin backup folders found: {0}. ZIP files are not listed; no restore has been performed.", count)
        : uiText("No plugin backup folders found. ZIP files are not listed; select a ZIP file manually. No restore has been performed.");
    }
    if (result.kind === "asset-books") return "";
    if (result.kind === "record-review-replace") return uiText("Reading records replaced.");
    if (result.kind === "record-review-fill") return uiText("Missing reading records restored.");
    if (result.kind === "record-review-continue") return uiText("Reading records imported.");
    if (result.kind === "preview") return uiText("Backup verified; no restore has been performed.");
    if (["restore", "activate", "settle-restore", "continue-restore", "enable-restored"].includes(result.kind)) {
      return uiText(result.result?.runtimeRequiresReload && !result.result.associationPending ? "Fully quit and reopen Obsidian to read the restored library"
        : result.result?.associationPending ? "Files were restored, but the workspace association is pending. Inspect and reassociate this library; do not restore the backup again."
          : result.result?.runtimeReady ? "Restore completed; reading library ready" : "Data restored; reading library is not ready");
    }
    return uiText("Operation completed; view its result and remaining steps");
  }

  function syncFooter(snapshot) {
    const busy = !!snapshot.operation, maintaining = state.panelView === "maintenance";
    const restoring = state.workflow === "restore";
    const plans = !busy && restoring ? captureSelectedAssets()?.plans || [] : [];
    const showingBooks = restoring && !!state.assetSource && state.assetSelectionVisible;
    const showingResult = restoring && !state.assetSelectionVisible && !!currentAssetResult();
    const screen = assetRecordReview ? "record-review" : confirmation ? "workspace-confirm" : maintaining ? "maintenance"
      : !restoring ? "backup" : showingResult || WORKSPACE_RESTORE_TASKS.has(snapshot.lastResult?.kind) && !currentRestoreSelection()
        ? "result" : state.selectedBackupRoot || state.restoreResume ? "catalog" : "source";
    primaryAction = null;
    if (!busy && maintaining) primaryAction = maintenancePanel.querySelector(".obe-v3-restore-original-confirm:not(:disabled), .obe-v3-asset-original-commit:not(:disabled)");
    else if (confirmation && !busy) primaryAction = confirmRestoreButton;
    const direct = screen === "catalog" && showingBooks;
    const canGoBack = !!confirmation || !!assetRecordReview || maintaining || !!state.assetContinuationPreview || !!originalRestorePreview;
    const label = uiText(screen === "record-review" ? "Review reading records" : screen === "workspace-confirm" ? "Restore entire reading library" : "Backup and restore");
    heading.textContent = label;
    confirmRestoreButton.hidden = true;
    // Keep the launch hit area inert throughout the task; Stop lives in the state bar.
    const batchPending = snapshot.operation?.kind === "asset-import";
    if (!batchPending) {
      if (showingResult) releaseSettledBatchDialogSize();
      else clearBatchDialogSize();
    }
    primary.hidden = !batchPending && (busy || !direct && !primaryAction);
    primary.disabled = busy || (direct ? !plans.length : !primaryAction || primaryAction.disabled);
    primary.toggleAttribute("aria-busy", batchPending);
    if (batchPending) primary.setAttribute("aria-busy", "true");
    primary.textContent = batchPending ? uiText("Restoring selected books…") : direct ? uiText("Restore selected") : primaryAction?.textContent || "";
    const originals = plans.filter(plan => plan.existingBookAction?.startsWith("restore-source")).length;
    const returned = plans.filter(plan => plan.existingBookAction === "return-to-library").length;
    const records = plans.filter(plan => plan.status === "new" && plan.sourceMissing).length;
    const added = plans.filter(plan => plan.status === "new" && !plan.sourceMissing).length;
    const effects = [added && uiText("Add {0}", added), originals && uiText(originals === 1 ? "Restore {0} original" : "Restore {0} originals", originals),
      records && uiText("Restore records for {0}", records), returned && uiText("Return {0} to shelf", returned)].filter(Boolean);
    footerSummary.textContent = busy ? uiText("Completed items are kept. Closing only hides this view.") : direct
      ? effects.length ? uiText("{0} · No overwrites", effects.join(" · ")) : uiText("No books selected") : "";
    const dedicated = !!confirmation || !!assetRecordReview;
    backButton.hidden = busy || !canGoBack || dedicated;
    footerBack.hidden = busy || !maintaining;
    cancelRestoreButton.hidden = !confirmation || busy;
    const writingRecords = screen === "record-review" && busy && snapshot.operation.kind !== "record-review-preview";
    const footerHidden = screen === "record-review" && !writingRecords || !busy && primary.hidden && cancelRestoreButton.hidden && footerBack.hidden;
    footer.hidden = footerHidden;
    root.toggleAttribute("data-backup-footer-hidden", footerHidden);
    root.dataset.obeBackupBusy = String(busy);
    root.dataset.obeBackupRecordWriting = String(writingRecords);
    root.dataset.obeBackupScreen = screen;
    root.dataset.obeBackupLayer = canGoBack ? "detail" : "form";
    root.dispatchEvent(new container.ownerDocument.defaultView.CustomEvent("obe-backup-panel-state", { bubbles: true,
      detail: { busy, canGoBack, workflow: state.workflow, title: label } }));
  }

  function switchWorkflow(next) {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true || state.workflow === next || confirmation || assetRecordReview) return;
    state.workflow = next;
    confirmation = null;
    clearOriginalAssetPreview();
    notify(state);
  }
  backupWorkflow.addEventListener("click", () => switchWorkflow("backup"));
  restoreWorkflow.addEventListener("click", () => switchWorkflow("restore"));
  sourcePicker.addEventListener("toggle", () => {
    if (!disposed && !state.current && !state.disposed && state.choosingSource !== sourcePicker.open) {
      state.choosingSource = sourcePicker.open;
      choiceDetail.hidden = !state.choosingSource || state.sourceMode !== "existing";
      // This disclosure retires local read owners without replacing the selected source.
      if (state.choosingSource && targetPreflight) { clearTargetPreflight(); updateControls(); }
      else { renderKnowledgeNotes(); renderTaskHeadline(snapshotOf(state)); }
    }
  });
  sourceMode.addEventListener("change", () => {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true) return;
    state.sourceMode = ["zip", "directory", "existing"].includes(sourceMode.value) ? sourceMode.value : "zip";
    state.choosingSource = true;
    notify(state);
  });

  function currentRestoreSelection() {
    if (state.restoreResume) return state.restoreResume;
    return state.restorePreview?.root === state.selectedBackupRoot ? state.restorePreview : null;
  }

  function restoreScopeMatches(captured) {
    const owner = plugin.app?.plugins?.plugins?.["glosstrail"];
    return (!owner || owner === plugin) && plugin._v3RuntimeState === captured.runtime
      && plugin._v3ExpectedWorkspaceId === captured.expectedWorkspaceId && plugin._v3WorkspaceBinding === captured.binding;
  }

  function selectionMatches(captured) {
    const selected = currentRestoreSelection();
    return !!selected && selected === captured.selection && selected.root === captured.root && selected.stageRoot === captured.stageRoot
      && selected.manifestSha256 === captured.manifestSha256 && restoreScopeMatches(captured);
  }

  function assetWorkspaceId() {
    return validAssetBookId(plugin?._v3WorkspaceId) ? plugin._v3WorkspaceId : "";
  }

  function captureAssetRuntimeScope() {
    const runtime = plugin?._v3RuntimeState;
    const service = runtime?.application?.readerDataService;
    const workspaceId = assetWorkspaceId();
    if (runtime?.enabled !== true || !service || typeof service !== "object" || !workspaceId
      || plugin._v3ExpectedWorkspaceId !== workspaceId) return null;
    return { runtime, service, workspaceId, binding: plugin._v3WorkspaceBinding };
  }

  function assetRuntimeScopeMatches(scope) {
    const owner = plugin.app?.plugins?.plugins?.["glosstrail"];
    return !!scope && (!owner || owner === plugin) && plugin?._dataDisposed !== true && !state.disposed && plugin.settings?.v3DataEnabled === true
      && plugin._v3WorkspaceBinding === scope.binding && plugin._v3RuntimeState === scope.runtime && scope.runtime?.enabled === true
      && scope.runtime?.application?.readerDataService === scope.service
      && assetWorkspaceId() === scope.workspaceId && plugin._v3ExpectedWorkspaceId === scope.workspaceId;
  }

  function canImportAssets() {
    if (disposed || state.disposed || plugin._dataDisposed === true || state.current || plugin.settings?.v3DataEnabled !== true
      || plugin._v3RuntimeState?.enabled !== true || !assetWorkspaceId()
      || !plugin._v3RuntimeState?.application?.readerDataService
      || typeof plugin._v3RuntimeState.application.readerDataService !== "object"
      || plugin._v3ExpectedWorkspaceId !== assetWorkspaceId()
      || typeof plugin._inspectV3BookAssetsFromSettings !== "function"
      || typeof plugin._importV3BookAssetsFromSettings !== "function"
      || typeof plugin._canImportV3BookAssetsFromSettings !== "function") return false;
    try { return plugin._canImportV3BookAssetsFromSettings() === true; }
    catch { return false; }
  }

  function selectedAssetBooks() {
    if (!state.assetSource) return [];
    const selected = new Set(state.assetSelectedIds);
    return state.assetSource.books.filter(book => selected.has(book.bookId));
  }


  function clearOriginalAssetPreview() {
    state.assetContinuationPreview = null;
    state.assetContinuationChecked = false;
  }

  function captureSelectedAssets() {
    const source = state.assetSource, eligibility = state.assetEligibility;
    if (!source || source.root !== state.selectedBackupRoot || !state.assetSelectionVisible
      || state.workflow !== "restore" || state.panelView !== "form" || confirmation || assetRecordReview
      || !canImportAssets() || !assetRuntimeScopeMatches(eligibility?.runtimeScope)
      || isBackupSourceId(source.root) && !resolveBackupSource(source.root, plugin)) return null;
    const plans = selectedAssetBooks().map(book => displayedAssetPlan(source, book.bookId));
    if (!plans.length || !plans.every(canWriteAssetPlan)) return null;
    return { source, root: source.root, manifestSha256: source.manifestSha256, workspaceId: eligibility.runtimeScope.workspaceId,
      runtimeScope: eligibility.runtimeScope, bookIds: plans.map(plan => plan.bookId), plans };
  }

  async function readAssetBooks(root, context) {
    return unwrapResult(await (dependencies.listAssetImportBooks || listAssetImportBooks)(vaultForDiscovery(), root, context));
  }

  function loadAssetBooks(root, force = false, keepAssetResult = false, sourceOutcome = null) {
    const path = String(root || "").trim();
    if (!isSelectedBackupRoot(path) || disposed || state.current || state.disposed || plugin._dataDisposed === true) return;
    if (state.assetLoadRequestedRoot === path) return;
    if (!force && state.assetSource?.root === path) return;
    const knownProfile = state.backupChoices.find(choice => choice.root === path)?.profile
      || (state.restorePreview?.root === path ? state.restorePreview.profile : "");
    if (state.selectedBackupRoot !== path) return;
    state.assetLoadRequestedRoot = path;
    state.assetInspectionError = "";
    state.assetInspectionTechnical = "";
    if (state.assetSource?.root !== path) {
      state.assetSource = null;
      state.assetSelectedIds = [];
    }
    clearOriginalAssetPreview();
    if (knownProfile === "knowledge") {
      state.assetLoadRequestedRoot = "";
      state.assetSource = null;
      state.assetSelectedIds = [];
      clearOriginalAssetPreview();
      state.assetInspectionError = uiText("Knowledge-only Markdown packages cannot be migrated as complete book assets. Read the Markdown files directly, or select a backup that includes book records.");
      notify(state);
      return;
    }
    const scope = captureAssetRuntimeScope();
    const canInspectCatalog = canImportAssets();
    runTask(plugin, state, dependencies, {
      kind: "asset-books", phase: "checking", root: path, request: { root: path },
      execute: async (context, onProgress, operation) => {
        const source = assetSourceSummary(await readAssetBooks(path, context), path);
        const verified = state.restorePreview;
        if (verified?.root === path && verified.manifestSha256 !== source.manifestSha256) {
          state.restorePreview = null;
          throw createDomainError("stale", { message: uiText("The selected backup changed. Select it again before restoring.") });
        }
        operation.sourceResult = sourceOutcome;
        // Catalog eligibility is read-only display evidence, never a retained publication token.
        // Selected books still receive their own check and a fresh inspection before every write.
        operation.keepAssetResult = keepAssetResult;
        if (scope && canInspectCatalog) {
          const plans = [], positions = new Map();
          let observedTarget = false;
          for (const book of source.books) {
            if (context.signal.aborted) throw createDomainError("cancelled");
            if (!assetRuntimeScopeMatches(scope)) throw createDomainError("stale");
            try {
              const raw = unwrapResult(await plugin._inspectV3BookAssetsFromSettings({ root: path, bookId: book.bookId,
                workspaceId: scope.workspaceId }, { ...context, bookId: book.bookId }));
              const display = assetPlanSummary(raw, path, book.bookId, source.manifestSha256);
              delete display.token;
              plans.push(display);
              observedTarget = true;
              // A saved-position plan is specific to this book. Never apply it to a whole selection.
              if (display.status === "new") {
                try {
                  const positioned = assetPlanSummary(unwrapResult(await plugin._inspectV3BookAssetsFromSettings({
                    root: path, bookId: book.bookId, workspaceId: scope.workspaceId, readingStatePolicy: "from-backup",
                  }, { ...context, bookId: book.bookId })), path, book.bookId, source.manifestSha256, false, "from-backup");
                  if (positioned.status === "new" && positioned.savedPosition === "available" && positioned.sourceMissing === display.sourceMissing) {
                    delete positioned.token;
                    positions.set(book.bookId, positioned);
                  }
                } catch (error) {
                  if (context.signal.aborted || !assetRuntimeScopeMatches(scope)) throw error;
                  // No verified position option. The already verified reset action is unchanged.
                }
              }
            } catch (error) {
              if (context.signal.aborted || !assetRuntimeScopeMatches(scope)) throw error;
              plans.push({ bookId: book.bookId, status: "candidate", reasons: [nativeErrorText(error)], sourceMissing: source.profile === "workspace" });
            }
            onProgress({ phase: "checking", completed: plans.length, total: source.books.length });
          }
          if (!assetRuntimeScopeMatches(scope)) throw createDomainError("stale");
          operation.assetEligibility = { root: path, manifestSha256: source.manifestSha256, runtimeScope: scope, plans, positions, observedTarget };
        }
        return source;
      },
    });
  }

  function resultForPlan(plan, status = plan.status, reason = "") {
    return { bookId: plan.bookId, status, association: plan.association, sourceMissing: plan.sourceMissing,
      ...(plan.readingStatePolicy === "from-backup" ? { readingStatePolicy: "from-backup", savedPosition: plan.savedPosition } : {}),
      needsReview: false, receiptPending: plan.reasons.includes("association-receipt-unconfirmed"), reason: reason || plan.reasons.join(", ") };
  }

  function unprocessedAssetResults(bookIds, already, reason = "") {
    const seen = new Set(already.map(item => item.bookId));
    return [...already, ...bookIds.filter(bookId => !seen.has(bookId)).map(bookId => ({
      bookId, status: "unprocessed", association: "unproven", sourceMissing: false, needsReview: false, reason,
    }))];
  }

  function runAssetImport(captured) {
    if (!captured) return;
    const initial = captured.plans;
    const bookIds = [...captured.bookIds];
    state.assetResultSource = captured.source;
    state.assetSelectionVisible = false;
    runTask(plugin, state, dependencies, {
      kind: "asset-import", phase: "checking", root: captured.root,
      request: { root: captured.root, manifestSha256: captured.manifestSha256, workspaceId: captured.workspaceId, bookIds },
      execute: async (context, onProgress, operation) => {
        operation.assetRuntimeScope = captured.runtimeScope;
        const results = operation.assetResults = [];
        let stopped = false;
        for (let index = 0; index < bookIds.length; index++) {
          const bookId = bookIds[index], original = initial.find(plan => plan.bookId === bookId);
          const record = (item) => { results.push(safeAssetBookResult(item)); onProgress({ phase: "checking", completed: results.length, total: bookIds.length }); };
          if (!original || context.signal.aborted || state.disposed || plugin._dataDisposed === true) { stopped = true; break; }
          if (!assetRuntimeScopeMatches(captured.runtimeScope)) {
            operation.assetCatalogChanged = "target";
            record({ bookId, status: "failed", association: "unproven", reason: uiText("The target reading library changed; no more books were processed.") });
            stopped = true; break;
          }
          const readingStatePolicy = original.readingStatePolicy || "reset";
          const policyRequest = readingStatePolicy === "from-backup" ? { readingStatePolicy } : {};
          let fresh;
          try {
            const rawPlan = unwrapResult(await plugin._inspectV3BookAssetsFromSettings(
              { root: captured.root, bookId, workspaceId: captured.workspaceId, ...policyRequest }, { ...context, bookId }));
            if (!assetRuntimeScopeMatches(captured.runtimeScope)) {
              operation.assetCatalogChanged = "target";
              record({ bookId, status: "failed", association: "unproven", reason: uiText("The target reading library changed; no more books were processed.") });
              stopped = true; break;
            }
            fresh = assetPlanSummary(rawPlan, captured.root, bookId, captured.manifestSha256, true, readingStatePolicy);
          } catch (error) {
            if (context.signal.aborted || state.disposed || plugin._dataDisposed === true) { stopped = true; break; }
            const reason = assetRuntimeScopeMatches(captured.runtimeScope)
              ? nativeErrorText(error) : uiText("The target reading library changed; no more books were processed.");
            operation.assetCatalogChanged = assetRuntimeScopeMatches(captured.runtimeScope) ? assetFailureSubject(error) : "target";
            record({ bookId, status: "failed", association: "unproven", reason });
            stopped = true; break;
          }
          if (context.signal.aborted || state.disposed || plugin._dataDisposed === true) { stopped = true; break; }
          if (!assetRuntimeScopeMatches(captured.runtimeScope)) {
            operation.assetCatalogChanged = "target";
            record({ bookId, status: "failed", association: "unproven", sourceMissing: fresh.sourceMissing,
              reason: uiText("The target reading library changed; no more books were processed.") });
            stopped = true; break;
          }
          if (fresh.manifestSha256 !== captured.manifestSha256) {
            operation.assetCatalogChanged = "source";
            record({ bookId, status: "failed", association: fresh.association, sourceMissing: fresh.sourceMissing,
              reason: uiText("The selected package changed after confirmation. No more books were processed.") });
            stopped = true; break;
          }
          if (!canWriteAssetPlan(fresh) || assetImpact(original) !== assetImpact(fresh)) {
            operation.assetCatalogChanged = "availability";
            record({ ...resultForPlan(fresh, "candidate"), reason: uiText("The book's impact changed after confirmation. No write was made.") });
            stopped = true; break;
          }
          if (!assetRuntimeScopeMatches(captured.runtimeScope)) {
            operation.assetCatalogChanged = "target";
            record({ bookId, status: "failed", association: "unproven", sourceMissing: fresh.sourceMissing,
              reason: uiText("The target reading library changed; no more books were processed.") });
            stopped = true; break;
          }
          let imported;
          try {
            imported = unwrapResult(await plugin._importV3BookAssetsFromSettings(
              { root: captured.root, bookId, token: fresh.token, workspaceId: captured.workspaceId, ...policyRequest }, { ...context, bookId }));
          } catch (error) {
            const subject = assetFailureSubject(error);
            if (subject !== "availability" || ["stale", "conflict"].includes(error?.code)) operation.assetCatalogChanged = subject;
            const detail = error?.cause;
            const sourceRestoredShelfUnconfirmed = error?.code === "partial" && fresh.existingBookAction === "restore-source-and-return"
              && detail?.kind === "backup-book-source-restored-shelf-unconfirmed" && detail.workspaceId === captured.workspaceId && detail.bookId === bookId;
            const originalOperationRetained = error?.code === "partial" && detail?.kind === "asset-import-interrupted" && detail.pendingIntent === true
              && detail.bookId === bookId && isInternalAssetImportRoot(detail.operationRoot);
            record({ bookId, status: "failed", association: "unproven", sourceMissing: !fresh.existingBookAction && fresh.sourceMissing,
              sourceRestoredShelfUnconfirmed, sourceStagingRetained: sourceRestoredShelfUnconfirmed && detail.sourceStagingRetained === true,
              originalOperationRetained, needsReview: true, reason: nativeErrorText(error) });
            stopped = true; break;
          }
          if (!imported || imported.kind !== "asset-import" || imported.bookId !== bookId
            || (imported.readingStatePolicy ?? "reset") !== readingStatePolicy
            || readingStatePolicy === "from-backup" && imported.savedPosition !== fresh.savedPosition
            || !["published", "existing", "candidate"].includes(imported.status)
            || imported.status === "published" && (imported.existingBookAction !== fresh.existingBookAction
              || imported.readingRecordsDiffer !== fresh.readingRecordsDiffer)
            || typeof imported.sourceMissing !== "boolean" || !["proven", "unproven"].includes(imported.association)
            || !Array.isArray(imported.reasons) || imported.reasons.some(reason => typeof reason !== "string")) {
            record({ bookId, status: "failed", association: "unproven", sourceMissing: fresh.sourceMissing,
              needsReview: true, reason: "The book import result could not be confirmed." });
            stopped = true; break;
          }
          record({ bookId, status: imported.status, association: imported.association, sourceMissing: imported.sourceMissing,
            existingBookAction: imported.existingBookAction, readingRecordsDiffer: imported.readingRecordsDiffer, sourceStagingRetained: imported.sourceStagingRetained,
            ...(readingStatePolicy === "from-backup" ? { readingStatePolicy, savedPosition: imported.savedPosition } : {}),
            receiptPending: imported.receiptPending === true || imported.reasons.includes("association-receipt-unconfirmed"),
            needsReview: imported.status === "published" && (imported.receiptPending === true || imported.reasons.includes("association-receipt-unconfirmed")),
            ...(imported.cleanup ? { cleanup: imported.cleanup } : {}),
            reason: imported.reasons.join(", ") || (imported.receiptPending ? "The publication receipt is not confirmed." : "") });
          if (context.signal.aborted || state.disposed || plugin._dataDisposed === true) { stopped = index < bookIds.length - 1; break; }
          if (!assetRuntimeScopeMatches(captured.runtimeScope) && index < bookIds.length - 1) { stopped = true; break; }
        }
        if (results.length < bookIds.length) {
          const filled = unprocessedAssetResults(bookIds, results, context.signal.aborted
            ? uiText("Stopped before this book was processed.") : uiText("Not processed after an earlier check or write did not complete."));
          results.splice(0, results.length, ...filled.map(safeAssetBookResult).filter(Boolean));
        }
        let refreshPending = false;
        if (results.some(assetHasConfirmedEffects) && !state.disposed && plugin._dataDisposed !== true) {
          try {
            refreshPending = assetWorkspaceId() !== captured.workspaceId
              || typeof plugin._refreshV3AssetImportViews !== "function"
              || await plugin._refreshV3AssetImportViews(captured.workspaceId) !== true;
          } catch { refreshPending = true; }
        }
        return { status: stopped ? "partial" : "completed", root: captured.root, manifestSha256: captured.manifestSha256,
          workspaceId: captured.workspaceId, books: results.map(safeAssetBookResult).filter(Boolean), refreshPending };
      },
    });
  }

  function retryAssetRefresh() {
    const workspaceId = state.pendingAssetRefresh;
    if (!workspaceId || state.current || disposed || state.disposed || plugin._dataDisposed === true
      || assetWorkspaceId() !== workspaceId || typeof plugin._refreshV3AssetImportViews !== "function") return;
    runTask(plugin, state, dependencies, {
      kind: "asset-refresh", phase: "checking", request: { workspaceId },
      execute: async () => await plugin._refreshV3AssetImportViews(workspaceId) === true,
    });
  }

  function openAssetNote(bookId, origin = "backup", expectedWorkspaceId) {
    const source = state.assetSource, workspaceId = assetWorkspaceId();
    const direct = origin === "backup" && isBackupSourceId(source?.root);
    if (!source || !validAssetBookId(bookId) || !["current", "backup"].includes(origin)
      || disposed || state.current || state.disposed || plugin._dataDisposed === true
      || !direct && (!workspaceId || typeof plugin._openV3AssetImportNote !== "function")) return;
    if (origin === "current" && workspaceId !== expectedWorkspaceId) {
      element(assetImportPanel, "div", "obe-v3-backup-warning", uiText("These results belong to a different reading library. Only backup notes can be opened here."));
      return;
    }
    const run = dependencies.runAction || ((action) => { void Promise.resolve().then(action).catch(error => console.error("GlossTrail: could not open asset-import note", error)); });
    run(async () => {
      try {
        const createContext = dependencies.createContext || ((operationId, signal) => ({ operationId, generation: 0, signal }));
        const context = createContext(`asset-import-note-${crypto.randomUUID()}`, new AbortController().signal);
        if (direct) {
          const note = unwrapResult(await readAssetImportSourceNote(vaultForDiscovery(),
            { root: source.root, bookId, manifestSha256: source.manifestSha256 }, { ...context, bookId }));
          // textContent, not HTML/Markdown execution: external links/scripts never acquire app authority.
          if (!disposed && !state.disposed && state.assetSource === source) {
            assetImportPanel.querySelector(".obe-v3-source-note-preview")?.remove();
            const preview = element(assetImportPanel, "section", "obe-v3-source-note-preview");
            element(preview, "strong", "", uiText("Read-only backup note preview"));
            element(preview, "pre", "obe-v3-source-note-text", note.markdown);
            const close = button(preview, "obe-setup-btn obe-setup-btn-quiet", uiText("Close preview"));
            close.addEventListener("click", () => preview.remove());
          }
        } else unwrapResult(await plugin._openV3AssetImportNote({ workspaceId, bookId, root: source.root, manifestSha256: source.manifestSha256,
          ...(origin === "backup" ? { origin: "backup" } : {}) }, context));
      } catch (error) {
        if (!disposed && !state.disposed && plugin._dataDisposed !== true) {
          element(assetImportPanel, "div", "obe-v3-asset-import-warning", uiText("Could not open the book note: {0}", nativeErrorText(error)));
        }
      }
    });
  }

  function currentAssetResult() {
    const business = state.lastBusinessResult, source = state.assetResultSource;
    return source?.root === state.selectedBackupRoot && business?.kind === "asset-import" && Array.isArray(business.result?.books)
      && business.result.root === source.root && business.result.manifestSha256 === source.manifestSha256 ? business : null;
  }

  function chooseAssetBooks(bookIds = []) {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true || !canImportAssets()) return;
    state.assetSelectionVisible = true;
    const source = state.assetSource;
    state.assetSelectedIds = source && !state.assetCatalogNotice ? bookIds.filter(bookId => canWriteAssetPlan(displayedAssetPlan(source, bookId))) : [];
    clearOriginalAssetPreview();
    state.assetInspectionError = "";
    state.assetInspectionTechnical = "";
    notify(state);
  }

  function renderAssetCounts(parent, counts, running = false) {
    if (counts.records) element(parent, "div", "", uiText("Books with restored reading records: {0} · no originals included", counts.records));
    if (counts.records && !(counts.added || counts.restored || counts.existing || counts.review || counts.unprocessed)) return;
    element(parent, "div", "", running
      ? uiText("New books added: {0} · Existing books restored: {1} · Already present: {2} · Needs review: {3}",
        counts.added, counts.restored, counts.existing, counts.review)
      : uiText("New books added: {0} · Existing books restored: {1} · Already present: {2} · Needs review: {3} · Not processed: {4}",
        counts.added, counts.restored, counts.existing, counts.review, counts.unprocessed));
  }

  function renderAssetOutcome(source, results, operation, business, parentOverride) {
    const count = status => results.filter(book => book.status === status).length;
    const reviewCount = count("candidate") + count("failed");
    const associationNeedsReview = results.some(book => book.receiptPending);
    const resultWorkspaceId = operation ? operation.request?.workspaceId : business.result.workspaceId;
    const outcomeParent = parentOverride || assetView?.outcome || assetImportPanel;
    const counts = assetOutcomeCounts(results);
    const summary = element(outcomeParent, "div", "obe-v3-asset-import-summary");
    summary.setAttribute("role", "status");
    element(summary, "strong", "", uiText(operation ? operation.request?.readingStatePolicy === "from-backup"
      ? "Recovering selected missing books…" : "Importing selected books…"
      : business.result.stopRequested && business.outcome !== "completed" ? "Selected-book import stopped"
        : business.outcome === "completed" ? "Selected-book task finished" : "Selected-book task ended early"));
    renderAssetCounts(summary, counts, !!operation);
    if (assetWorkspaceId() !== resultWorkspaceId) element(summary, "div", "obe-v3-backup-warning", uiText("These results belong to a different reading library. Only backup notes can be opened here."));
    if (!operation) {
      if (reviewCount) element(summary, "div", "obe-v3-backup-warning", uiText("Books needing review were not automatically retried. Earlier successful books were kept."));
      else if (count("unprocessed")) element(summary, "div", "obe-v3-backup-note", uiText("Earlier successful books were kept. Remaining books were not processed."));
      if (associationNeedsReview) element(summary, "div", "obe-v3-backup-warning", uiText("Book assets were kept, but a publication receipt is not confirmed. Check the current library; do not import these books again."));
      if (business.result.message) element(appendDetails(summary, uiText("Technical details")), "div", "obe-v3-backup-detail-row", business.result.message);
      const actions = element(summary, "div", "obe-v3-backup-actions");
      if (count("published") + count("existing") > 0 && typeof plugin.openLibrary === "function") {
        const open = button(actions, "obe-setup-btn obe-v3-asset-import-open-library", uiText("Open Library"));
        open.disabled = !!state.current || !canImportAssets() || assetWorkspaceId() !== business.result.workspaceId;
        open.addEventListener("click", () => { if (!open.disabled && canImportAssets() && assetWorkspaceId() === business.result.workspaceId) openRestoredLibrary(); });
      }
      const changeSource = business.kind === "asset-import" && !!state.assetCatalogNotice;
      if (count("unprocessed") && !changeSource) {
        const remaining = button(actions, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-import-check-remaining", uiText("Check unprocessed books"));
        remaining.disabled = !!state.current || !canImportAssets();
        remaining.addEventListener("click", () => chooseAssetBooks(results.filter(book => book.status === "unprocessed").map(book => book.bookId)));
      }
      const choose = button(actions, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-import-choose-again", uiText(changeSource ? "Change backup" : "Choose books again"));
      choose.disabled = !!state.current || !changeSource && !canImportAssets();
      choose.addEventListener("click", () => {
        if (disposed || state.disposed || plugin._dataDisposed || state.current || !root.contains(choose)) return;
        if (!changeSource) { chooseAssetBooks(); return; }
        state.assetSelectionVisible = true;
        state.choosingSource = true;
        notify(state);
      });
      if (results.some(book => book.status === "published" && book.existingBookAction && book.readingRecordsDiffer)) {
        const check = button(actions, "obe-setup-btn obe-setup-btn-quiet", uiText("Check reading record differences"));
        check.disabled = !canImportAssets() || assetWorkspaceId() !== resultWorkspaceId;
        check.addEventListener("click", () => {
          if (check.disabled || !root.contains(check) || !canImportAssets() || assetWorkspaceId() !== resultWorkspaceId) return;
          chooseAssetBooks();
          loadAssetBooks(source.root, true);
        });
      }
      if (business.result.refreshPending && state.pendingAssetRefresh) {
        element(summary, "div", "obe-v3-backup-warning", uiText("Book assets were retained, but the open reading views were not refreshed. Retry refresh only; this will not import books again."));
        const retry = button(summary, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-import-refresh", uiText("Retry refreshing reading views"));
        retry.disabled = !!state.current || assetWorkspaceId() !== state.pendingAssetRefresh;
        retry.addEventListener("click", retryAssetRefresh);
      }
    }
    if (results.length) {
      const details = element(outcomeParent, "details", "obe-v3-asset-import-result-details");
      element(details, "summary", "", uiText("Book-by-book results"));
      details.open = reviewCount > 0 || associationNeedsReview;
      renderAssetBookResults(details, source, results, resultWorkspaceId);
    }
  }

  function assetContinuationMatches(preview) {
    return !!preview && state.assetContinuationPreview === preview && !disposed && !state.disposed && plugin._dataDisposed !== true
      && assetRuntimeScopeMatches(preview.runtimeScope)
      && (preview.status === "source-required" || preview.source === state.assetSource && preview.selectedRoot === state.selectedBackupRoot);
  }

  function previewOriginalAssetOperation(record, useSelectedSource = false) {
    const scope = captureAssetRuntimeScope(), source = state.assetSource;
    if (!scope || !canImportAssets() || state.current || !isInternalAssetImportRoot(record.operationRoot)
      || !validAssetBookId(record.bookId) || typeof plugin._previewV3BookAssetImportFromSettings !== "function"
      || useSelectedSource && !isSelectedBackupRoot(state.selectedBackupRoot)) return;
    const selectedRoot = state.selectedBackupRoot;
    state.assetContinuationPreview = null;
    state.assetContinuationChecked = false;
    runTask(plugin, state, dependencies, { kind: "asset-original-preview", phase: "checking", root: record.operationRoot,
      request: { operationRoot: record.operationRoot, bookId: record.bookId, workspaceId: scope.workspaceId },
      execute: async (context, _progress, operation) => {
        const value = unwrapResult(await plugin._previewV3BookAssetImportFromSettings({ ...operation.request,
          ...(useSelectedSource ? { sourceRoot: selectedRoot } : {}) }, { ...context, bookId: record.bookId }));
        if (context.signal.aborted || !assetRuntimeScopeMatches(scope) || state.assetSource !== source
          || state.selectedBackupRoot !== selectedRoot) throw createDomainError("stale");
        const summary = assetContinuationSummary(value, operation.request);
        operation.assetContinuationPreview = { ...summary, previewId: value.previewId, runtimeScope: scope, source, selectedRoot };
        return value;
      } });
  }

  function continueOriginalAssetOperation(preview) {
    if (!assetContinuationMatches(preview) || !state.assetContinuationChecked || state.current || !canImportAssets()
      || !["continue", "settle"].includes(preview.status)) return;
    const method = preview.status === "settle" ? "_settleV3BookAssetImportFromSettings" : "_continueV3BookAssetImportFromSettings";
    if (typeof plugin[method] !== "function") return;
    state.assetContinuationPreview = null;
    state.assetContinuationChecked = false;
    runTask(plugin, state, dependencies, { kind: "asset-resume", phase: "checking", root: preview.operationRoot,
      request: { operationRoot: preview.operationRoot, bookId: preview.bookId, workspaceId: preview.runtimeScope.workspaceId },
      execute: async (context, _progress, operation) => {
        if (context.signal.aborted || state.disposed || plugin._dataDisposed === true) throw createDomainError("cancelled");
        // Dispatch may be deferred beyond the click; remounting alone does not revoke the app-owned task.
        if (!assetRuntimeScopeMatches(preview.runtimeScope)
          || state.assetSource !== preview.source || state.selectedBackupRoot !== preview.selectedRoot) throw createDomainError("stale");
        operation.assetContinuationPreview = preview;
        const value = unwrapResult(await plugin[method]({ ...operation.request, previewId: preview.previewId }, { ...context, bookId: preview.bookId }));
        // The core owns dispatched settlement; a later unload cannot turn a confirmed book into a fresh import.
        operation.refreshPending = true;
        if (!state.disposed && plugin._dataDisposed !== true) {
          try { operation.refreshPending = await plugin._refreshV3AssetImportViews?.(preview.runtimeScope.workspaceId) !== true; }
          catch { operation.refreshPending = true; }
        }
        return value;
      } });
  }

  function renderOriginalAssetOperations(snapshot) {
    if (state.assetOriginalScope && !assetRuntimeScopeMatches(state.assetOriginalScope)) {
      state.assetOriginalScope = null;
      state.assetOriginalOperations = null;
      state.assetContinuationPreview = null;
    }
    if (state.assetContinuationPreview && !assetContinuationMatches(state.assetContinuationPreview)) {
      state.assetContinuationPreview = null;
      state.assetContinuationChecked = false;
    }
    const section = element(originalPanel, "details", "obe-v3-asset-original-operations");
    element(section, "summary", "", uiText("Continue an interrupted book operation"));
    section.open = !!state.assetContinuationPreview || Array.isArray(state.assetOriginalOperations);
    element(section, "div", "obe-v3-backup-note", uiText("Inspect and explicitly select an original operation. Confirmed files are not imported again; unknown or conflicting files are kept."));
    const scope = captureAssetRuntimeScope();
    const scan = button(section, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-original-check", uiText("Check original book operations"));
    scan.disabled = !!snapshot.operation || !scope || !canImportAssets() || typeof plugin._listOriginalV3BookAssetImportsFromSettings !== "function";
    scan.addEventListener("click", () => {
      if (scan.disabled || !root.contains(scan) || !assetRuntimeScopeMatches(scope)) return;
      state.assetContinuationPreview = null;
      state.assetContinuationChecked = false;
      runTask(plugin, state, dependencies, { kind: "asset-original-list", phase: "checking", request: { workspaceId: scope.workspaceId },
        execute: async (context, _progress, operation) => {
          operation.assetRuntimeScope = scope;
          const records = unwrapResult(await plugin._listOriginalV3BookAssetImportsFromSettings(operation.request, context));
          if (context.signal.aborted || !assetRuntimeScopeMatches(scope)) throw createDomainError("stale");
          return records;
        } });
    });
    if (Array.isArray(state.assetOriginalOperations) && !state.assetOriginalOperations.length) {
      element(section, "div", "obe-v3-backup-note", uiText("No original book operations need attention."));
    }
    for (const record of state.assetOriginalOperations || []) {
      const row = element(section, "div", "obe-v3-asset-original-choice");
      row.dataset.obeAssetOperationRoot = record.operationRoot;
      element(row, "code", "obe-v3-backup-code", record.operationRoot);
      element(row, "div", "", bookDisplayName({ bookChoices: state.assetSource?.books || [] }, record.bookId));
      const inspect = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-original-inspect", uiText("Inspect this original book operation"));
      inspect.disabled = !!snapshot.operation || !canImportAssets();
      inspect.addEventListener("click", () => { if (!inspect.disabled && root.contains(inspect)) previewOriginalAssetOperation(record); });
    }
    const preview = state.assetContinuationPreview;
    if (preview) {
      const row = element(section, "div", "obe-v3-asset-original-preview");
      element(row, "code", "obe-v3-backup-code", preview.operationRoot);
      element(row, "div", "", uiText("Confirmed roles: {0} · Remaining roles: {1}", preview.publishedRoles.join(", ") || "—", preview.remainingRoles.join(", ") || "—"));
      element(row, "div", "obe-v3-backup-note", uiText(preview.readingStatePolicy === "from-backup"
        ? "This original operation restores the backup's saved reading position."
        : "This original import keeps its original reset-position policy."));
      if (preview.status === "source-required") {
        element(row, "div", "obe-v3-backup-warning", uiText("The original candidate is incomplete. Select the matching backup above and check it before continuing. No second import folder will be created."));
        const check = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-original-source", uiText("Check selected backup for this original operation"));
        check.disabled = !!snapshot.operation || !canImportAssets() || !isSelectedBackupRoot(state.selectedBackupRoot)
          || state.restorePreview?.root !== state.selectedBackupRoot && state.assetSource?.root !== state.selectedBackupRoot;
        check.addEventListener("click", () => { if (!check.disabled && root.contains(check) && assetContinuationMatches(preview)) previewOriginalAssetOperation(preview, true); });
      } else {
        element(row, "div", "obe-v3-backup-note", uiText(preview.status === "settle"
          ? "All book files are already present. Only the original receipt and process cleanup remain; book files will not be copied or moved."
          : "Only the original operation's remaining files will be published. Already confirmed files and current reading progress are kept."));
        const label = element(row, "label", "obe-v3-preserve-choice");
        const consent = element(label, "input", "obe-v3-asset-original-consent");
        consent.type = "checkbox"; consent.checked = state.assetContinuationChecked; consent.disabled = !!snapshot.operation || !canImportAssets();
        element(label, "span", "", uiText("I confirm continuing only this verified original book operation."));
        const commit = button(row, "obe-setup-btn obe-v3-asset-original-commit", uiText(preview.status === "settle" ? "Settle original book operation" : "Continue original book operation"));
        commit.disabled = !state.assetContinuationChecked || !!snapshot.operation || !canImportAssets();
        consent.addEventListener("change", () => {
          if (!root.contains(consent) || !assetContinuationMatches(preview)) return;
          state.assetContinuationChecked = consent.checked;
          commit.disabled = !consent.checked || !!state.current || !canImportAssets();
          syncFooter(snapshotOf(state));
        });
        commit.addEventListener("click", () => { if (!commit.disabled && root.contains(commit)) continueOriginalAssetOperation(preview); });
      }
    }
    if (["asset-original-list", "asset-original-preview"].includes(snapshot.lastResult?.kind) && snapshot.lastResult.outcome !== "completed") {
      element(section, "div", "obe-v3-backup-warning", uiText("The original book operation could not be verified. Files were left unchanged."));
      element(appendDetails(section, uiText("Technical details")), "div", "obe-v3-backup-detail-row", snapshot.lastResult.result?.message || snapshot.lastResult.outcome);
      section.open = true;
    }
    const business = snapshot.lastBusinessResult;
    if (business?.kind === "asset-resume") {
      if (Array.isArray(business.result?.books)) renderAssetOutcome(state.assetSource || { books: [], profile: "workspace" }, business.result.books, null, business, originalPanel);
      else {
        element(section, "div", "obe-v3-backup-warning", uiText("The original operation did not complete. Keep its files, inspect it again, and do not start another import of this book."));
        element(appendDetails(section, uiText("Technical details")), "div", "obe-v3-backup-detail-row", business.result?.message || business.outcome);
        section.open = true;
      }
    }
  }

  function cleanupMemberDisplay(members, root) {
    if (members === undefined) return { members: null, invalid: false };
    if (!Array.isArray(members) || members.some(member => !member || typeof member.path !== "string"
      || member.path !== root && !member.path.startsWith(`${root}/`) || member.path.includes("\\")
      || member.path.split("/").some(segment => !segment || segment === "." || segment === "..")
      || !["file", "folder"].includes(member.kind) || !["remove", "remove-if-empty"].includes(member.action)
      || member.kind === "folder" && member.action !== "remove-if-empty" || !["existing", "cleanup-record"].includes(member.phase))) {
      return { members: null, invalid: true };
    }
    return { members: members.map(({ path, kind, action, phase }) => ({ path, kind, action, phase })), invalid: false };
  }

  function startAssetCleanupTask(kind, root, scope, invoke) {
    if (!canImportAssets() || !assetRuntimeScopeMatches(scope)) return;
    runTask(plugin, state, dependencies, { kind, phase: "checking", root,
      request: { ...(root ? { root } : {}), workspaceId: scope.workspaceId },
      execute: async (context, _progress, operation) => {
        operation.assetCleanupRuntimeScope = scope;
        if (!assetRuntimeScopeMatches(scope) || context.signal.aborted) throw createDomainError("stale", { message: "Import cleanup selection changed" });
        const result = unwrapResult(await invoke(scope.service, context));
        if (!assetRuntimeScopeMatches(scope) || kind !== "asset-cleanup" && context.signal.aborted) throw createDomainError("stale", { message: "Import cleanup selection changed" });
        if (kind === "asset-cleanup-preview" && !disposed && result?.root === root && typeof result.previewId === "string") {
          cleanupMemberPreviews.set(root, { previewId: result.previewId, ...cleanupMemberDisplay(result.members, root) });
        }
        return result;
      } });
  }

  function renderAssetCleanup(snapshot) {
    if (state.assetCleanupScope && !assetRuntimeScopeMatches(state.assetCleanupScope)) {
      state.assetCleanupCandidates = null;
      state.assetCleanupPreview = null;
      state.assetCleanupScope = null;
      cleanupMemberPreviews.clear();
    }
    const scope = captureAssetRuntimeScope();
    if (!scope || typeof scope.service.listCompletedAssetImportCleanup !== "function"
      || typeof scope.service.previewCompletedAssetImportCleanup !== "function" || typeof scope.service.cleanupCompletedAssetImport !== "function") return;
    const section = element(cleanupPanel, "details", "obe-v3-asset-cleanup");
    element(section, "summary", "", uiText("Completed import process files"));
    section.open = Array.isArray(state.assetCleanupCandidates);
    element(section, "div", "obe-v3-backup-note", uiText("Check completed internal import folders, then select one to remove only its process files. Books, notes and unfinished imports are not removed."));
    const scan = button(section, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-cleanup-check", uiText("Check import process folders"));
    scan.disabled = !!snapshot.operation || !canImportAssets();
    scan.addEventListener("click", () => {
      if (!scan.disabled && root.contains(scan)) startAssetCleanupTask("asset-cleanup-list", undefined, scope,
        (service, context) => service.listCompletedAssetImportCleanup(context));
    });
    if (snapshot.lastResult?.kind === "asset-cleanup-preview" && snapshot.lastResult.outcome !== "completed") {
      element(section, "div", "obe-v3-backup-warning obe-v3-cleanup-members-unavailable", uiText("Process files were kept because the selected cleanup preview could not be verified."));
      element(appendDetails(section, uiText("Technical details")), "div", "obe-v3-backup-detail-row", snapshot.lastResult.result?.message || snapshot.lastResult.outcome);
    }
    const choices = state.assetCleanupCandidates;
    if (!Array.isArray(choices)) return;
    if (!choices.length) element(section, "div", "obe-v3-backup-note", uiText("No completed import process folders need cleanup."));
    for (const choice of choices) {
      const row = element(section, "div", "obe-v3-asset-cleanup-choice");
      row.dataset.obeAssetCleanupRoot = choice.root;
      element(row, "code", "obe-v3-backup-code", choice.root);
      const preview = state.assetCleanupPreview?.root === choice.root ? state.assetCleanupPreview : null;
      const allowed = () => !disposed && !state.current && !state.disposed && root.contains(row)
        && state.assetCleanupCandidates === choices && assetRuntimeScopeMatches(scope);
      if (!preview) {
        const inspect = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-cleanup-inspect", uiText("Inspect this process folder"));
        inspect.disabled = !allowed();
        inspect.addEventListener("click", () => {
          if (inspect.disabled || !allowed()) return;
          startAssetCleanupTask("asset-cleanup-preview", choice.root, scope,
            (service, context) => service.previewCompletedAssetImportCleanup(choice.root, context));
        });
        continue;
      }
      const observed = cleanupMemberPreviews.get(choice.root);
      const display = observed?.previewId === preview.previewId ? observed : { members: null, invalid: false };
      const members = element(row, "section", "obe-v3-cleanup-members");
      element(members, "strong", "", uiText("Exact members in this preview"));
      if (display.members) {
        const list = element(members, "ul", "obe-v3-cleanup-member-list");
        for (const member of display.members) {
          const item = element(list, "li", "obe-v3-cleanup-member");
          element(item, "code", "obe-v3-cleanup-member-path", member.path);
          element(item, "span", "obe-v3-cleanup-member-condition", uiText(member.action === "remove-if-empty"
            ? "Folder: remove only if empty; unknown or replaced members are kept."
            : "File: remove only while the original verified preview remains valid."));
          element(item, "span", "obe-v3-backup-note", uiText(member.phase === "cleanup-record"
            ? "Controlled cleanup record: created during this cleanup, then retired."
            : "Present in the checked process at preview time."));
        }
        if (!display.members.length) element(members, "div", "obe-v3-backup-note", uiText("This preview did not report any members."));
      } else {
        element(members, "div", "obe-v3-backup-warning obe-v3-cleanup-members-unavailable", uiText(display.invalid
          ? "Files kept: member information could not be verified for this process. Check it again before confirming."
          : "Precise member information is unavailable. Check this process again to see the exact members."));
      }
      element(members, "div", "obe-v3-backup-note obe-v3-cleanup-preserved", uiText("Books, notes, original assets, backups and unknown or replaced members are kept. This display never grants deletion permission."));
      const recheck = button(members, "obe-setup-btn obe-setup-btn-quiet obe-v3-cleanup-members-recheck", uiText("Check exact members again"));
      recheck.disabled = !allowed();
      recheck.addEventListener("click", () => {
        if (!recheck.disabled && allowed()) startAssetCleanupTask("asset-cleanup-preview", choice.root, scope,
          (service, context) => service.previewCompletedAssetImportCleanup(choice.root, context));
      });
      const label = element(row, "label", "obe-v3-backup-field");
      const consent = element(label, "input", "obe-v3-asset-cleanup-consent"); consent.type = "checkbox";
      element(label, "span", "", uiText(preview.kind === "empty" ? "I confirm removing this empty process folder, not books or notes."
        : "I confirm removing only this completed import's process files, not books or notes."));
      const finish = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-cleanup-finish", uiText("Remove selected process files"));
      const confirmedScope = () => !display.invalid && allowed() && state.assetCleanupPreview === preview && assetRuntimeScopeMatches(preview.runtimeScope);
      finish.disabled = true; consent.disabled = !confirmedScope();
      consent.addEventListener("change", () => { finish.disabled = !consent.checked || !confirmedScope(); });
      finish.addEventListener("click", () => {
        if (finish.disabled || !consent.checked || !confirmedScope()) return;
        state.assetCleanupPreview = null;
        startAssetCleanupTask("asset-cleanup", choice.root, preview.runtimeScope,
          (service, context) => service.cleanupCompletedAssetImport(preview.previewId, context));
      });
    }
  }

  let assetView = null, catalogFocusLease = null;
  const onCatalogFocus = (event) => {
    // A disabled control may fall back to BODY; an actual new focus owner retires the lease.
    if (event.type === "blur" || catalogFocusLease && event.target !== container.ownerDocument.body && event.target !== catalogFocusLease.control) catalogFocusLease = null;
  };
  container.ownerDocument.addEventListener("focusin", onCatalogFocus);
  container.ownerDocument.defaultView?.addEventListener("blur", onCatalogFocus);

  function restoreCatalogFocus(snapshot) {
    if (!catalogFocusLease || snapshot.operation) return;
    const lease = catalogFocusLease; catalogFocusLease = null;
    const source = state.assetSource, active = container.ownerDocument.activeElement, owner = plugin.app?.plugins?.plugins?.["glosstrail"];
    if (disposed || state.disposed || plugin._dataDisposed === true || owner && owner !== plugin || !root.isConnected || composing
      || state.panelView !== "form" || state.workflow !== "restore"
      || source?.root !== lease.source.root || source?.manifestSha256 !== lease.source.manifestSha256
      || !assetRuntimeScopeMatches(lease.runtimeScope)
      || !root.contains(lease.control) || lease.control.disabled || lease.control.closest("[hidden], [inert]")
      || active && active !== container.ownerDocument.body) return;
    lease.control.focus({ preventScroll: true });
  }

  function eligibilityPlans(source) {
    const eligibility = state.assetEligibility;
    return eligibility?.root === source.root && eligibility.manifestSha256 === source.manifestSha256
      && assetRuntimeScopeMatches(eligibility.runtimeScope)
      ? eligibility.plans : [];
  }

  function displayedAssetPlan(source, bookId) {
    const plan = eligibilityPlans(source).find(item => item.bookId === bookId);
    return plan?.status === "new" && state.assetPositionIds.has(bookId) ? state.assetEligibility.positions.get(bookId) || plan : plan;
  }

  function ensureAssetView(source) {
    if (!assetView) {
      const feedback = element(assetImportPanel, "div", "obe-v3-asset-import-feedback");
      const controls = element(assetImportPanel, "div", "obe-v3-asset-import-controls");
      const searchLabel = element(controls, "label", "obe-v3-backup-field", uiText("Filter books by title"));
      const search = element(searchLabel, "input", "obe-v3-asset-import-search");
      search.type = "search"; search.value = state.assetFilter;
      const counts = element(controls, "div", "obe-v3-asset-import-selection-summary");
      counts.setAttribute("role", "status");
      const tools = element(controls, "div", "obe-v3-asset-import-tools");
      const selectAll = button(tools, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-import-select-all", uiText("Select all eligible books"));
      const recheck = button(tools, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-import-recheck-catalog", uiText("Recheck book availability"));
      const selection = element(assetImportPanel, "div", "obe-v3-asset-import-selection");
      const identical = element(assetImportPanel, "details", "obe-v3-asset-identical");
      const identicalTitle = element(identical, "summary");
      const identicalRows = element(identical, "div", "obe-v3-asset-import-selection");
      const outcome = element(assetImportPanel, "div", "obe-v3-asset-import-outcome");
      assetView = { source: undefined, feedback, controls, search, counts, selectAll, recheck, selection, identical, identicalTitle, identicalRows, outcome, rows: new Map() };
      recheck.addEventListener("click", () => {
        const currentSource = assetView.source;
        if (disposed || state.current || !currentSource || controls.hidden || !root.contains(recheck)) return;
        const active = container.ownerDocument.activeElement;
        catalogFocusLease = [search, recheck, selectAll].includes(active)
          ? { control: active, source: currentSource, runtimeScope: captureAssetRuntimeScope() } : null;
        loadAssetBooks(currentSource.root, true);
      });
      const filter = () => {
        if (disposed || composing || state.current || !root.contains(search)) return;
        state.assetFilter = search.value;
        renderAssetImportPanel(snapshotOf(state));
        syncFooter(snapshotOf(state));
      };
      search.addEventListener("input", filter);
      search.addEventListener("compositionend", () => { composing = false; filter(); });
      selectAll.addEventListener("click", () => {
        const currentSource = assetView.source;
        if (disposed || state.current || !currentSource || !canImportAssets() || controls.hidden || !root.contains(selectAll)) return;
        const visible = currentSource.books.filter(book => matchesBookFilter(book) && eligibilityPlans(currentSource).some(plan => plan.bookId === book.bookId && canWriteAssetPlan(plan)));
        const ids = new Set(state.assetSelectedIds), clear = visible.every(book => ids.has(book.bookId));
        for (const book of visible) { if (clear) ids.delete(book.bookId); else ids.add(book.bookId); }
        state.assetSelectedIds = currentSource.books.filter(book => ids.has(book.bookId)).map(book => book.bookId);
        clearOriginalAssetPreview();
        notify(state);
      });
    }
    if (assetView.source === source) return;
    // Filter text/selection and its IME editor are view state, not catalog or write authorization.
    // Keep those controls mounted while fresh catalog rows keep their exact source-identity guards.
    const { selection, rows } = assetView;
    // The old catalog's appended note preview/warnings still retire; only stable form controls survive.
    for (const child of Array.from(assetImportPanel.children)) {
      if (![assetView.feedback, assetView.controls, selection, assetView.identical, assetView.outcome].includes(child)) child.remove();
    }
    selection.replaceChildren(); assetView.identicalRows.replaceChildren(); assetView.identical.open = false;
    rows.clear(); assetView.source = source;
    for (const book of source?.books || []) {
      const row = element(selection, "div", "obe-v3-asset-import-book");
      row.dataset.obeAssetBookId = book.bookId;
      const label = element(row, "label", "obe-v3-preserve-choice obe-v3-asset-import-book-label");
      const input = element(label, "input", "obe-v3-asset-import-checkbox");
      input.type = "checkbox"; input.value = book.bookId; input.dataset.obeAssetBookId = book.bookId;
      element(label, "span", "", bookDisplayName({ bookChoices: source.books }, book.bookId));
      const statusText = element(row, "div", "obe-v3-asset-import-book-status");
      const position = element(row, "div", "obe-v3-asset-import-note");
      const extra = element(row, "div", "obe-v3-asset-import-book-details");
      const positionChoice = appendDetails(row, uiText("Reading position options"));
      const positionLabel = element(positionChoice, "label", "obe-v3-preserve-choice");
      const positionInput = element(positionLabel, "input"); positionInput.type = "checkbox";
      element(positionLabel, "span", "", uiText("Use the saved position from this backup"));
      positionInput.addEventListener("change", () => {
        if (disposed || state.current || assetView.source !== source || !root.contains(positionInput)
          || !canImportAssets() || !eligibilityPlans(source).some(plan => plan.bookId === book.bookId)
          || !state.assetEligibility.positions.has(book.bookId)) return;
        if (positionInput.checked) state.assetPositionIds.add(book.bookId); else state.assetPositionIds.delete(book.bookId);
        notify(state);
      });
      let note = null;
      if (book.hasNote) {
        note = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-import-open-note obe-v3-asset-import-note-action", uiText("Open note from backup"));
        note.addEventListener("click", () => {
          if (!root.contains(note) || assetView?.source !== source || note.disabled) return;
          const plan = displayedAssetPlan(source, book.bookId);
          openAssetNote(book.bookId, plan?.status === "existing" ? "current" : "backup", state.assetEligibility?.runtimeScope?.workspaceId);
        });
      } else row.classList.add("obe-v3-asset-import-book-without-note");
      input.addEventListener("change", () => {
        if (disposed || state.current || input.disabled || row.hidden || selection.hidden || !root.contains(input) || assetView?.source !== source || !canImportAssets()) return;
        if (!eligibilityPlans(source).some(plan => plan.bookId === book.bookId && canWriteAssetPlan(plan))) return;
        const ids = new Set(state.assetSelectedIds);
        if (input.checked) ids.add(book.bookId); else ids.delete(book.bookId);
        state.assetSelectedIds = source.books.filter(item => ids.has(item.bookId)).map(item => item.bookId);
        clearOriginalAssetPreview();
        notify(state);
      });
      rows.set(book.bookId, { row, input, statusText, position, positionChoice, positionInput, extra, note, detailsKey: "" });
    }
  }

  function matchesBookFilter(book) {
    return book.title.toLocaleLowerCase().includes(state.assetFilter.trim().toLocaleLowerCase());
  }

  function clearAssetRecordReview() {
    const prior = assetRecordReview;
    assetRecordReview = null;
    prior?.controller.abort();
    prior?.dispose?.();
    recordReviewPanel.replaceChildren();
  }

  function closeRecordReview() {
    const prior = assetRecordReview;
    if (!prior || state.current && state.current.kind !== "record-review-preview") return;
    clearAssetRecordReview();
    updateControls();
    body.scrollTop = prior.scrollTop;
    const trigger = prior.trigger.isConnected ? prior.trigger
      : assetView?.source === prior.source && assetView.rows.get(prior.bookId)?.extra.querySelector(".obe-v3-asset-record-review");
    if (trigger && !trigger.disabled) trigger.focus({ preventScroll: true });
  }

  function assetRecordReviewCurrent(lease) {
    return assetRecordReview === lease && !lease.controller.signal.aborted && !disposed && root.isConnected
      && state.assetSource === lease.source && state.selectedBackupRoot === lease.source.root
      && state.workflow === "restore" && state.assetSelectionVisible && assetRuntimeScopeMatches(lease.scope)
      && (!isBackupSourceId(lease.source.root) || !!resolveBackupSource(lease.source.root, plugin));
  }

  async function reviewAssetReadingRecords(book, source, trigger) {
    if (trigger.disabled || !root.contains(trigger) || !canImportAssets() || state.assetSource !== source || assetRecordReview || confirmation) return;
    const scope = captureAssetRuntimeScope();
    if (!assetRuntimeScopeMatches(scope) || typeof plugin._openV3BookRecordImportFromBackup !== "function") return;
    const lease = { source, scope, trigger, bookId: book.bookId, scrollTop: body.scrollTop, controller: new AbortController() };
    assetRecordReview = lease;
    const current = () => assetRecordReviewCurrent(lease);
    const mount = element(recordReviewPanel, "div");
    const loading = element(recordReviewPanel, "div", "obe-v3-backup-note", uiText("Checking the selected backup…"));
    const cancel = button(recordReviewPanel, "obe-setup-btn obe-setup-btn-quiet", uiText("Cancel"));
    cancel.addEventListener("click", closeRecordReview);
    updateControls();
    body.scrollTop = 0;
    cancel.focus({ preventScroll: true });
    try {
      const mounted = await plugin._openV3BookRecordImportFromBackup({ workspaceId: scope.workspaceId, bookId: book.bookId, title: book.title,
        selection: { kind: "selected-backup", root: source.root, manifestSha256: source.manifestSha256, bookId: book.bookId },
        sourceLabel: state.sourceDisplay?.root === source.root && state.sourceDisplay.name || (isBackupRoot(source.root) ? source.root : uiText("Verified backup source")),
      }, { container: mount, signal: lease.controller.signal, current, close: closeRecordReview,
        run: (kind, execute) => new Promise((resolve, reject) => {
          if (!current() || !canImportAssets() || !["record-review-preview", "record-review-replace", "record-review-fill", "record-review-continue"].includes(kind)) {
            reject(createDomainError("stale")); return;
          }
          let result;
          const started = runTask(plugin, state, dependencies, { kind, phase: "checking", root: source.root,
            request: { bookId: book.bookId, workspaceId: scope.workspaceId, manifestSha256: source.manifestSha256 },
            execute: async (context) => {
              result = await execute(context);
              return unwrapResult(result);
            },
            onSettled: error => {
              if (error && result?.ok !== false) reject(error); else resolve(result);
            },
          });
          if (!started) reject(createDomainError("conflict"));
        }),
        refresh: () => {
          if (!disposed && !state.current && state.selectedBackupRoot === source.root && assetRuntimeScopeMatches(scope)) {
            closeRecordReview(); loadAssetBooks(source.root, true);
          }
        },
      });
      if (!current()) { if (typeof mounted === "function") mounted(); else mounted?.dispose?.(); return; }
      lease.dispose = typeof mounted === "function" ? mounted : typeof mounted?.dispose === "function" ? () => mounted.dispose() : undefined;
      if (mount.childElementCount) { loading.remove(); cancel.remove(); }
      else loading.textContent = uiText("Could not verify the reading records. Select the backup again.");
    } catch {
      if (!current()) return;
      loading.textContent = uiText("Could not verify the reading records. Select the backup again.");
    }
  }

  function renderAssetImportPanel(snapshot) {
    const source = state.assetSource?.root === state.selectedBackupRoot ? state.assetSource : null;
    ensureAssetView(source);
    const view = assetView;
    view.feedback.replaceChildren(); view.outcome.replaceChildren();
    const operation = snapshot.operation?.kind === "asset-import" ? snapshot.operation : null;
    const business = currentAssetResult();
    const showingResult = !!operation || !!business && !state.assetSelectionVisible;
    view.controls.hidden = view.selection.hidden = !source || showingResult;
    view.identical.hidden = true;
    view.outcome.hidden = !showingResult;
    if (showingResult && state.assetResultSource?.profile === "workspace") {
      element(view.feedback, "div", "obe-v3-asset-import-warning", uiText("This package has no original book files. Reading data can be added, but original text remains unavailable until supplied."));
    }
    if (showingResult && state.assetResultSource) {
      assetImportPanel.querySelector(".obe-v3-source-note-preview")?.remove();
      renderAssetOutcome(state.assetResultSource, operation ? operation.books || [] : business.result.books, operation, business);
      return;
    }
    if (!state.assetCatalogNotice && state.assetInspectionError) element(view.feedback, "div", "obe-v3-asset-import-warning", state.assetInspectionError);
    if (state.assetInspectionTechnical) element(appendDetails(view.feedback, uiText("Technical details")), "div", "obe-v3-backup-detail-row", state.assetInspectionTechnical);
    if (!source) {
      if (!state.assetInspectionError) element(view.feedback, "div", "obe-v3-backup-note", uiText("Choose or import a backup package above to list its books."));
      return;
    }
    if (!snapshot.operation && !state.assetCatalogNotice && !canImportAssets()) element(view.feedback, "div", "obe-v3-asset-import-warning", uiText("To import reading assets, open an enabled reading library whose identity has been verified."));
    else if (!snapshot.operation && !state.assetCatalogNotice && source.books.length && state.assetEligibility && !state.assetEligibility.observedTarget) {
      element(view.feedback, "div", "obe-v3-asset-import-warning", uiText("Could not verify the current reading library. No books were written."));
    }
    const eligibility = eligibilityPlans(source), selected = new Set(state.assetSelectedIds);
    const hidden = source.books.filter(book => selected.has(book.bookId) && !matchesBookFilter(book)).length;
    view.search.disabled = !!snapshot.operation;
    view.recheck.disabled = !!snapshot.operation;
    view.counts.textContent = uiText("Selected: {0} · Hidden by filter: {1}", selected.size, hidden);
    const visibleEligible = source.books.filter(book => matchesBookFilter(book) && eligibility.some(plan => plan.bookId === book.bookId && canWriteAssetPlan(plan)));
    const allVisibleSelected = visibleEligible.length > 0 && visibleEligible.every(book => selected.has(book.bookId));
    view.selectAll.textContent = uiText(allVisibleSelected ? "Clear visible eligible selections" : state.assetFilter.trim() ? "Select eligible books in filtered results" : "Select all eligible books");
    view.selectAll.disabled = !!snapshot.operation || !canImportAssets() || !visibleEligible.length;
    let identicalCount = 0;
    for (const book of source.books) {
      const item = view.rows.get(book.bookId), plan = displayedAssetPlan(source, book.bookId);
      const identical = plan?.status === "existing" && !plan.existingOriginalMissing && !plan.readingRecordsDiffer
        && !plan.originalOperations?.length && !plan.reasons?.length;
      const group = identical ? view.identicalRows : view.selection;
      if (item.row.parentElement !== group) group.append(item.row);
      if (identical && matchesBookFilter(book)) identicalCount++;
      item.row.hidden = !matchesBookFilter(book);
      item.row.classList.toggle("obe-v3-asset-import-plan", !!plan);
      item.row.dataset.obeAssetStatus = plan?.status || "unchecked";
      item.input.checked = selected.has(book.bookId);
      item.input.disabled = !!snapshot.operation || !canImportAssets() || !canWriteAssetPlan(plan);
      item.statusText.textContent = plan?.status === "existing" && plan.existingOriginalMissing
        ? uiText("Reading records already exist; the original book is still missing")
        : plan?.existingBookAction ? existingBookImpact(plan.existingBookAction)
          : uiText(plan?.status === "new" ? plan.sourceMissing ? "Restore reading records only" : "Add to library" : plan?.status === "existing"
            ? "Book assets already exist; no files were written and current progress is kept"
            : plan?.readingRecordsDiffer && plan.canReviewReadingRecords ? "The backup reading records differ; review them separately"
              : plan ? "Book needs review; no files will be written" : "Availability has not been checked");
      const deferredReview = plan?.existingBookAction && plan.readingRecordsDiffer;
      const hasPosition = eligibility.length > 0 && state.assetEligibility.positions.has(book.bookId);
      item.positionChoice.hidden = !hasPosition;
      item.positionInput.disabled = !!snapshot.operation || !canImportAssets();
      item.positionInput.checked = hasPosition && state.assetPositionIds.has(book.bookId);
      item.position.hidden = !deferredReview && plan?.status !== "new";
      item.position.textContent = uiText(deferredReview ? "The backup reading records differ. You can review them separately after this action."
        : item.positionInput.checked ? "The backup contains a saved reading position." : hasPosition
          ? "Starts reading from the beginning unless you choose the saved position." : "No verified backup position is available; reading starts from the beginning.");
      if (item.note) {
        item.note.textContent = uiText(plan?.status === "existing" ? "Open Markdown note" : "Open note from backup");
        const direct = plan?.status !== "existing" && isBackupSourceId(source.root);
        item.note.disabled = !!snapshot.operation || !direct && (!assetWorkspaceId() || typeof plugin._openV3AssetImportNote !== "function");
      }
      const review = plan?.canReviewReadingRecords === true && typeof plugin._openV3BookRecordImportFromBackup === "function";
      const detailsKey = JSON.stringify([source.root, source.manifestSha256, plan?.reasons, plan?.originalOperations, review, !!snapshot.operation, canImportAssets()]);
      if (item.detailsKey !== detailsKey || item.detailsSource !== source) {
        item.detailsKey = detailsKey; item.detailsSource = source; item.extra.replaceChildren();
        if (review) {
          const open = button(item.extra, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-record-review", uiText("Review existing reading records"));
          open.disabled = !!snapshot.operation || !canImportAssets();
          open.addEventListener("click", () => { void reviewAssetReadingRecords(book, source, open); });
        }
        for (const record of plan?.originalOperations || []) {
          const inspect = button(item.extra, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-original-inspect", uiText("Inspect this original book operation"));
          inspect.disabled = !!snapshot.operation || !canImportAssets();
          inspect.addEventListener("click", () => { if (!inspect.disabled && root.contains(inspect)) { state.panelView = "maintenance"; previewOriginalAssetOperation(record); } });
        }
        if (plan?.reasons?.length) for (const reason of plan.reasons) element(appendDetails(item.extra, uiText("Technical details")), "div", "obe-v3-backup-detail-row", reason);
      }
    }
    view.identical.hidden = !identicalCount;
    view.identicalTitle.textContent = uiText("No restore needed ({0})", identicalCount);
  }

  function renderAssetBookResults(parent, source, results, workspaceId) {
    const section = element(parent, "div", "obe-v3-asset-import-results");
    element(section, "strong", "", uiText("Selected-book results"));
    for (const item of results) {
      const title = item.status === "published" ? uiText(item.existingBookAction ? "Existing book updated without replacing its reading records" : "New book assets imported")
        : item.status === "existing" ? uiText("Book assets already exist")
          : item.status === "candidate" ? uiText("Book needs review; no files were written")
            : item.sourceRestoredShelfUnconfirmed ? uiText("Original EPUB verified in place; return to the library was not confirmed.")
              : item.status === "failed" ? uiText("Book import failed; verify before any further action")
              : item.status === "unprocessed" ? uiText("Book not processed")
                : uiText("New book assets can be added");
      const row = element(section, "div", `obe-v3-asset-import-result obe-v3-asset-import-result-${item.status}`,
        `${bookDisplayName({ bookChoices: source.books }, item.bookId)} — ${title}`);
      row.dataset.obeAssetBookId = item.bookId;
      row.dataset.obeAssetStatus = item.status;
      if (item.status === "published" && item.existingBookAction) {
        element(row, "div", "obe-v3-asset-import-note", uiText(item.existingBookAction === "restore-source" ? "Original EPUB restored to its registered path."
          : item.existingBookAction === "return-to-library" ? "Book returned to the library." : "Original EPUB restored and book returned to the library."));
        if (item.readingRecordsDiffer) element(row, "div", "obe-v3-asset-import-note", uiText("The backup reading records differ; review them separately"));
      } else if (item.status === "published" && item.readingStatePolicy === "from-backup") element(row, "div", "obe-v3-asset-import-note",
        uiText(item.savedPosition === "available" ? item.sourceMissing
          ? "The saved reading position was restored with the records. The original text is unavailable."
          : "The book and its saved reading position were recovered."
          : "The book was recovered, but the backup contained no saved reading position."));
      if (item.sourceStagingRetained) element(row, "div", "obe-v3-asset-import-warning", uiText("The restored original is usable; its staging files were kept."));
      if (item.status === "existing") element(row, "div", "obe-v3-asset-import-note", uiText("Book assets already exist; no files were written and current progress is kept"));
      if (item.receiptPending) element(row, "div", "obe-v3-asset-import-warning",
        uiText("Book assets were kept, but a publication receipt is not confirmed. Check the current library; do not import these books again."));
      if (item.cleanup?.status === "retained") {
        element(row, "div", "obe-v3-asset-import-warning", uiText("Book imported; process files could not be fully removed. Do not import the book again."));
        element(row, "code", "obe-v3-backup-code", item.cleanup.root);
      }
      // A read-only source rejection has nothing to reconcile in the target library.
      if (item.needsReview) element(row, "div", "obe-v3-asset-import-warning", uiText("Do not retry this book automatically. Check the current library before taking further action."));
      if (item.sourceMissing && source.profile !== "workspace") element(row, "div", "obe-v3-asset-import-warning", uiText("Original book file is not included. Reading data is available, but the original text is unavailable."));
      if (item.reason || item.status === "unprocessed") {
        const details = appendDetails(row, uiText("Technical details"));
        if (item.status === "unprocessed") element(details, "div", "obe-v3-backup-detail-row", uiText("No import was attempted for this book."));
        if (item.reason) element(details, "div", "obe-v3-backup-detail-row", item.reason);
      }
      const book = source.books.find(candidate => candidate.bookId === item.bookId);
      if (book?.hasNote && state.assetSource?.manifestSha256 === source.manifestSha256 && state.selectedBackupRoot === source.root) {
        const origin = ["candidate", "failed", "unprocessed"].includes(item.status) || assetWorkspaceId() !== workspaceId ? "backup" : "current";
        const label = origin === "backup" ? uiText("Open note from backup") : uiText("Open Markdown note");
        const note = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-asset-import-open-note obe-v3-asset-import-note-action", label);
        note.disabled = !(origin === "backup" && isBackupSourceId(source.root)) && typeof plugin._openV3AssetImportNote !== "function" || !assetWorkspaceId();
        note.addEventListener("click", () => { if (root.contains(note)) openAssetNote(item.bookId, origin, workspaceId); });
      }
    }
  }

  function knowledgeScope() {
    const path = state.selectedBackupRoot;
    const selected = currentRestoreSelection();
    const description = selected?.root === path ? selected : state.backupChoices.find(choice => choice.root === path);
    if (disposed || state.disposed || plugin._dataDisposed === true || !root.isConnected
      || state.workflow !== "restore" || state.panelView !== "form" || state.choosingSource || sourcePicker.open
      || !isSelectedBackupRoot(path) || description?.profile !== "knowledge") return null;
    const source = isBackupSourceId(path) ? resolveBackupSource(path, plugin) : null;
    if (isBackupSourceId(path) && !source) return null;
    return { root: path, source, manifestSha256: description.manifestSha256 || "", sourceMode: state.sourceMode,
      workflow: state.workflow };
  }

  function sameKnowledgeScope(left, right) {
    return !!left && !!right && left.root === right.root && left.source === right.source
      && left.manifestSha256 === right.manifestSha256 && left.sourceMode === right.sourceMode && left.workflow === right.workflow;
  }

  function currentKnowledgeView(view) {
    return knowledgeView === view && !view.controller.signal.aborted && sameKnowledgeScope(view.scope, knowledgeScope());
  }

  function clearKnowledgeNotes() {
    knowledgeView?.controller.abort();
    knowledgeView?.readController?.abort();
    knowledgeView = null;
    knowledgePanel.hidden = true;
    knowledgePanel.replaceChildren();
  }

  function noteContext(signal) {
    const create = dependencies.createContext || ((operationId, cancellation) => ({ operationId, generation: 0, signal: cancellation }));
    return create(`backup-note-preview-${crypto.randomUUID()}`, signal);
  }

  function paintKnowledgeNotes(view) {
    if (!currentKnowledgeView(view)) return;
    const focused = knowledgePanel.contains(root.ownerDocument.activeElement)
      ? root.ownerDocument.activeElement?.dataset.knowledgeNoteKey : null;
    knowledgePanel.hidden = false;
    knowledgePanel.replaceChildren();
    knowledgePanel.setAttribute("aria-busy", String(view.loading || view.reading));
    element(knowledgePanel, "h3", "", view.catalog ? `${uiText("Notes")} (${view.catalog.notes.length})` : uiText("Notes"));
    if (view.loading || view.reading) element(knowledgePanel, "div", "obe-v3-backup-note", uiText("Checking the selected backup…"));
    if (view.error || view.noteError) {
      const warning = element(knowledgePanel, "div", "obe-v3-backup-warning", uiText("Could not open the book note: {0}", view.error || view.noteError));
      warning.setAttribute("role", "alert");
    }
    if (view.error) {
      const retry = button(knowledgePanel, "obe-setup-btn obe-setup-btn-quiet obe-v3-knowledge-note-retry", uiText("Retry"));
      retry.disabled = !!state.current;
      retry.dataset.knowledgeNoteKey = "retry";
      retry.addEventListener("click", () => {
        if (!knowledgePanel.contains(retry) || !currentKnowledgeView(view) || state.current) return;
        clearKnowledgeNotes(); renderKnowledgeNotes();
      });
    }
    for (const note of view.catalog?.notes || []) {
      const row = element(knowledgePanel, "div", "obe-v3-knowledge-note-row");
      element(row, "div", "obe-v3-backup-note", note.path);
      const open = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-knowledge-note-open", uiText("Open note from backup"));
      open.disabled = !!state.current;
      open.dataset.knowledgeNoteKey = note.path;
      open.setAttribute("aria-label", uiText("{0} · {1}", uiText("Open note from backup"), note.path));
      open.addEventListener("click", () => {
        if (knowledgePanel.contains(open) && currentKnowledgeView(view) && !state.current) void openKnowledgeNote(view, note);
      });
    }
    if (view.preview) {
      const preview = element(knowledgePanel, "section", "obe-v3-source-note-preview");
      preview.setAttribute("role", "region");
      preview.setAttribute("aria-label", uiText("Read-only backup note preview"));
      element(preview, "strong", "", uiText("Read-only backup note preview"));
      // Backup Markdown is untrusted display data, never a renderer or a target copy.
      element(preview, "pre", "obe-v3-source-note-text", view.preview.markdown);
      const close = button(preview, "obe-setup-btn obe-setup-btn-quiet", uiText("Close preview"));
      close.dataset.knowledgeNoteKey = view.preview.path;
      close.addEventListener("click", () => {
        if (!knowledgePanel.contains(close) || !currentKnowledgeView(view)) return;
        view.preview = null; paintKnowledgeNotes(view);
      });
      preview.scrollIntoView?.({ block: "nearest" });
    }
    // Keep keyboard ownership only when this redraw removed the focused control.
    if (focused) [...knowledgePanel.querySelectorAll("[data-knowledge-note-key]")]
      .find(control => control.dataset.knowledgeNoteKey === focused)?.focus({ preventScroll: true });
  }

  async function openKnowledgeNote(view, note) {
    if (!currentKnowledgeView(view) || !view.catalog?.notes.includes(note)) return;
    view.readController?.abort();
    const controller = new AbortController();
    view.readController = controller;
    view.reading = true; view.noteError = ""; view.preview = null;
    paintKnowledgeNotes(view);
    try {
      const result = unwrapResult(await (dependencies.readBackupSourceNote || readBackupSourceNote)(vaultForDiscovery(),
        { root: view.scope.root, manifestSha256: view.catalog.manifestSha256, path: note.path }, noteContext(controller.signal)));
      if (!currentKnowledgeView(view) || view.readController !== controller || controller.signal.aborted) return;
      view.preview = result;
    } catch (error) {
      if (!currentKnowledgeView(view) || view.readController !== controller || controller.signal.aborted) return;
      view.noteError = nativeErrorText(error);
    } finally {
      if (currentKnowledgeView(view) && view.readController === controller && !controller.signal.aborted) {
        view.reading = false; paintKnowledgeNotes(view);
      }
    }
  }

  function renderKnowledgeNotes() {
    const scope = knowledgeScope();
    if (!scope) { clearKnowledgeNotes(); return; }
    if (knowledgeView && sameKnowledgeScope(knowledgeView.scope, scope)) {
      knowledgePanel.querySelectorAll(".obe-v3-knowledge-note-open,.obe-v3-knowledge-note-retry").forEach(control => { control.disabled = !!state.current; });
      return;
    }
    clearKnowledgeNotes();
    const view = { scope, controller: new AbortController(), readController: null, loading: true, reading: false,
      catalog: null, preview: null, error: "", noteError: "" };
    knowledgeView = view;
    paintKnowledgeNotes(view);
    void (async () => {
      try {
        const catalog = unwrapResult(await (dependencies.listBackupSourceNotes || listBackupSourceNotes)(vaultForDiscovery(), scope.root, noteContext(view.controller.signal)));
        if (!currentKnowledgeView(view)) return;
        if (catalog.root !== scope.root || catalog.profile !== "knowledge" || !Array.isArray(catalog.notes)
          || scope.manifestSha256 && catalog.manifestSha256 !== scope.manifestSha256) {
          throw new Error(uiText("The selected backup changed. Select it again before restoring."));
        }
        view.catalog = catalog;
      } catch (error) {
        if (!currentKnowledgeView(view)) return;
        view.error = nativeErrorText(error);
      } finally {
        if (currentKnowledgeView(view)) { view.loading = false; paintKnowledgeNotes(view); }
      }
    })();
  }

  function renderSelection(snapshot) {
    selectionSummary.replaceChildren();
    if (["preview", "inspect-restore"].includes(snapshot.operation?.kind)) {
      element(selectionSummary, "div", "", uiText("Checking the selected backup…"));
      return;
    }
    const selected = currentRestoreSelection();
    const source = state.assetSource?.root === state.selectedBackupRoot ? state.assetSource : null;
    const current = selected || source;
    if (!current) return;
    const line = element(selectionSummary, "div", "obe-v3-backup-catalog-line");
    element(line, "strong", "obe-v3-backup-source-name", state.sourceDisplay?.root === current.root && state.sourceDisplay.name
      || (current.createdAt ? uiText("Selected backup: {0}", formatDate(plugin, current.createdAt)) : uiText("Verified backup source")));
    const bookCount = selected?.counts.books ?? source.books.length;
    element(line, "span", "obe-v3-backup-note",
      uiText(bookCount === 1 ? "Package: {0} · {1} book" : "Package: {0} · {1} books", profileName(current.profile), bookCount));
    if (current.profile === "knowledge") element(selectionSummary, "div", "obe-v3-backup-warning", uiText("This package contains readable Markdown notes only and cannot create a reading library."));
    if (current.profile === "workspace" && (selected?.counts.books ?? source.books.length) > 0) {
      element(selectionSummary, "div", "obe-v3-backup-warning", uiText("This reading-data-only backup does not include original books. Supply those source files separately before reading."));
    }
    if (!selected) return;
    const details = renderTechnicalPackage(plugin, selectionSummary, selected);
    element(details, "div", "", backupContentsText(selected.counts));
    if (state.assetEligibility?.observedTarget && assetRuntimeScopeMatches(state.assetEligibility.runtimeScope))
      element(details, "div", "", uiText("Target library: {0}", state.assetEligibility.runtimeScope.workspaceId));
    for (const blocker of selected.blockers || []) element(details, "div", "obe-v3-backup-detail-row", blocker);
    if (!bookTarget && isBackupRoot(selected.root) && validSha256(selected.manifestSha256)) {
      const save = button(details, "obe-setup-btn obe-setup-btn-quiet obe-v3-backup-export", uiText("Save this backup as ZIP"));
      save.disabled = !!state.current || state.disposed || plugin._dataDisposed === true;
      save.addEventListener("click", () => {
        if (selectionSummary.contains(save) && currentRestoreSelection() === selected) {
          exportBackup(selected.root, { manifestSha256: selected.manifestSha256,
            backupId: selected.backupId, createdAt: selected.createdAt });
        }
      });
    }
  }

  function settleRestoreEvidence(record) {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true || !canActivateRestore(plugin, true, true)
      || !isRestoreActivationRoot(record?.root)
      || !isBackupSourceId(record.stageRoot) && !isRestoreStageRoot(record.stageRoot)) return;
    runTask(plugin, state, dependencies, {
      kind: "settle-restore", phase: "checking", root: record.stageRoot, request: { root: record.root },
      execute: async (context, onProgress, operation) => {
        const bytes = unwrapResult(await vaultForDiscovery().read(`${record.root}/activation.json`, context));
        const intent = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (![1, 2, 3].includes(intent.version) || intent.stageRoot !== record.stageRoot || !validSha256(intent.manifestSha256)
          || record.manifestSha256 && intent.manifestSha256 !== record.manifestSha256) throw new Error(uiText("The selected backup changed. Select it again before restoring."));
        const request = { root: record.root, manifestSha256: intent.manifestSha256 };
        operation.request = request;
        return unwrapResult(await plugin._settleV3RestoreActivationFromSettings(request, context, onProgress, true));
      },
    });
  }

  function continueEvidence(record) {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true || !canActivateRestore(plugin, true, true)
      || record?.continuable !== true || !isRestoreActivationRoot(record.root)
      || typeof plugin._continueV3RestoreActivationFromSettings !== "function") return;
    const selected = { root: record.root, stageRoot: record.stageRoot, manifestSha256: record.manifestSha256 };
    runTask(plugin, state, dependencies, {
      kind: "continue-restore", phase: "checking", root: selected.stageRoot, request: { root: selected.root },
      execute: async (context, onProgress, operation) => {
        const bytes = unwrapResult(await vaultForDiscovery().read(`${selected.root}/activation.json`, context));
        const intent = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (intent.version !== 3 || intent.stageRoot !== selected.stageRoot || !validSha256(intent.manifestSha256)
          || selected.manifestSha256 && intent.manifestSha256 !== selected.manifestSha256) throw new Error(uiText("The selected backup changed. Select it again before restoring."));
        operation.request = { root: selected.root, manifestSha256: intent.manifestSha256 };
        return unwrapResult(await plugin._continueV3RestoreActivationFromSettings(operation.request, context, onProgress, true));
      },
    });
  }

  function originalRestoreMatches(preview) {
    return !!preview && !disposed && !state.disposed && plugin._dataDisposed !== true
      && plugin._v3RestoreActivationInspection === preview.inspection
      && plugin._v3RuntimeState === preview.runtime && plugin._v3WorkspaceBinding === preview.binding
      && plugin._v3ExpectedWorkspaceId === preview.expectedWorkspaceId;
  }

  function inspectOriginalRestore(record) {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true || !isRestoreActivationRoot(record?.root)
      || typeof plugin._inspectV3RestoreActivations !== "function") return;
    const runtime = plugin._v3RuntimeState, binding = plugin._v3WorkspaceBinding, expectedWorkspaceId = plugin._v3ExpectedWorkspaceId;
    originalRestorePreview = null;
    confirmation = null;
    clearOriginalAssetPreview();
    state.panelView = "maintenance";
    runTask(plugin, state, dependencies, { kind: "restore-original-preview", phase: "checking", root: record.root, request: { root: record.root },
      execute: async context => {
        unwrapResult(await plugin._inspectV3RestoreActivations(context));
        const inspection = plugin._v3RestoreActivationInspection;
        const fresh = inspection?.records?.find(item => item.root === record.root && item.status === "pending");
        if (!fresh || fresh.stageRoot !== record.stageRoot || typeof record.continuable === "boolean" && fresh.continuable !== record.continuable
          || record.manifestSha256 && fresh.manifestSha256 !== record.manifestSha256) throw createDomainError("stale");
        const bytes = unwrapResult(await vaultForDiscovery().read(`${fresh.root}/activation.json`, context));
        const intent = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (![1, 2, 3].includes(intent.version) || intent.stageRoot !== fresh.stageRoot || !validSha256(intent.manifestSha256)
          || fresh.manifestSha256 && intent.manifestSha256 !== fresh.manifestSha256
          || plugin._v3RuntimeState !== runtime || plugin._v3WorkspaceBinding !== binding || plugin._v3ExpectedWorkspaceId !== expectedWorkspaceId
          || context.signal.aborted) throw createDomainError("stale");
        // Mount-local display evidence only. The original ports still re-read intent and admit the commit.
        if (!disposed) originalRestorePreview = { record: { ...fresh, manifestSha256: intent.manifestSha256 }, inspection, runtime, binding, expectedWorkspaceId };
        return {};
      } });
  }

  function renderChoices() {
    if (originalRestorePreview && !originalRestoreMatches(originalRestorePreview)) originalRestorePreview = null;
    activationWarning.hidden = plugin._v3RestoreActivationInspection?.blocked !== true;
    const canContinue = (plugin._v3RestoreActivationInspection?.records || []).some(record => record.continuable === true);
    setText(activationWarning, activationWarning.hidden ? "" : uiText(canContinue
      ? "An unfinished restore was found. Inspect it, then explicitly continue the original operation."
      : "An unfinished restore was found. Verify its recovery copy, then explicitly confirm settlement. No files will be recopied."));
    choices.replaceChildren();
    const placeholder = element(choices, "option", "", uiText("Choose a backup…"));
    placeholder.value = "";
    recoveryChoices.replaceChildren();
    const recoveries = state.backupChoices.filter((choice) => choice.kind === "restore");
    const directPending = (plugin._v3RestoreActivationInspection?.records || []).filter(record => record.status === "pending"
      && isRestoreActivationRoot(record.root) && (isBackupSourceId(record.stageRoot) || isRestoreStageRoot(record.stageRoot)));
    const inspection = plugin._v3RestoreActivationInspection;
    const completed = [...(inspection?.records || []).filter(record => record.status === "settled" && record.cleanupRequest).map(record => record.cleanupRequest), ...(inspection?.emptyRoots || [])];
    const retainedCompleted = (inspection?.records || []).filter(record => record.status === "settled" && !record.cleanupRequest && record.cleanupReason);
    recoveryChoices.hidden = recoveries.length === 0 && directPending.length === 0 && completed.length === 0 && retainedCompleted.length === 0;
    for (const record of retainedCompleted) {
      const row = element(recoveryChoices, "div", "obe-v3-restore-cleanup-choice", "");
      element(row, "code", "obe-v3-backup-code", record.root);
      element(row, "div", "obe-v3-backup-warning", uiText("Completed restore process files were retained because they changed or could not be verified."));
      element(row, "code", "obe-v3-backup-code", String(record.cleanupReason).slice(0, 160));
    }
    for (const raw of completed) {
      const request = captureCompletedRestoreCleanupRequest(raw);
      if (!request) continue;
      const row = element(recoveryChoices, "div", "obe-v3-restore-cleanup-choice", "");
      element(row, "code", "obe-v3-backup-code", request.root);
      const label = element(row, "label", "obe-v3-backup-field");
      const consent = element(label, "input", "obe-v3-restore-cleanup-consent"); consent.type = "checkbox";
      element(label, "span", "", uiText("I confirm removing only the completed restore's process files, not books or notes."));
      const finish = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-cleanup", uiText("Finish restore cleanup"));
      const allowed = () => !disposed && !state.current && !state.disposed && plugin._dataDisposed !== true
        && plugin._v3RestoreActivationInspection === inspection && recoveryChoices.contains(finish)
        && typeof plugin._finishV3CompletedRestoreFromSettings === "function";
      finish.disabled = true; consent.disabled = !allowed();
      consent.addEventListener("change", () => { finish.disabled = !consent.checked || !allowed(); });
      finish.addEventListener("click", () => {
        if (!consent.checked || finish.disabled || !allowed()) return;
        runTask(plugin, state, dependencies, { kind: "finish-restore", phase: "checking", root: request.root, request,
          execute: async context => unwrapResult(await plugin._finishV3CompletedRestoreFromSettings(request, context)) });
      });
    }
    for (const record of directPending) {
      const row = element(recoveryChoices, "section", "obe-v3-restore-original-choice");
      element(row, "code", "obe-v3-backup-code", record.root);
      const inspect = button(row, "obe-setup-btn obe-setup-btn-quiet obe-v3-restore-original-inspect", uiText("Review this unfinished restore"));
      inspect.disabled = !!state.current || typeof plugin._inspectV3RestoreActivations !== "function";
      inspect.addEventListener("click", () => {
        if (!inspect.disabled && recoveryChoices.contains(inspect) && plugin._v3RestoreActivationInspection === inspection) inspectOriginalRestore(record);
      });
      const preview = originalRestorePreview;
      if (preview?.record.root !== record.root || !originalRestoreMatches(preview)) continue;
      const continuation = preview.record.continuable === true;
      element(row, "strong", "", uiText(continuation ? "Continue only this original restore" : "Confirm the already completed data result"));
      element(row, "div", "obe-v3-backup-note", uiText(continuation
        ? "Only remaining original roles are processed. Already published data is kept."
        : "Data roles are already complete. Only the original receipt and controlled cleanup remain; data will not be published again."));
      const confirm = button(row, continuation ? "obe-setup-btn obe-v3-restore-continue obe-v3-restore-original-confirm" : "obe-setup-btn obe-v3-direct-restore-settle obe-v3-restore-original-confirm",
        uiText(continuation ? "Continue this unfinished operation" : "Confirm the completed result"));
      confirm.disabled = !!state.current || !canActivateRestore(plugin, true, true);
      confirm.addEventListener("click", () => {
        if (confirm.disabled || !recoveryChoices.contains(confirm) || !originalRestoreMatches(preview)) return;
        originalRestorePreview = null;
        if (continuation) continueEvidence(preview.record); else settleRestoreEvidence(preview.record);
      });
    }
    if (recoveries.length) element(recoveryChoices, "div", "obe-v3-backup-note", uiText("Recovery copies found: {0}. These are not active reading libraries.", recoveries.length));
    for (const choice of state.backupChoices) {
      const date = choice.createdAt ? formatDate(plugin, choice.createdAt) : uiText("Date unavailable");
      const profileName = choice.profile ? uiText(choice.profile === "full" ? PROFILE_OPTIONS[0][1] : choice.profile === "workspace" ? PROFILE_OPTIONS[1][1] : PROFILE_OPTIONS[2][1]) : uiText("Profile unavailable");
      const statusLabel = uiText(choice.status === "verified" ? "Checked when selected" : choice.status === "unverified" ? "Not yet verified" : choice.status === "incomplete" ? "Incomplete" : "Invalid");
      if (choice.kind === "restore") {
        const verify = button(recoveryChoices, "obe-setup-btn obe-setup-btn-quiet obe-v3-recovery-choice", `${uiText("Continue restore")} · ${date} · ${statusLabel}`);
        verify.dataset.obeRecoveryRoot = choice.root;
        verify.disabled = !!state.current || plugin._dataDisposed === true || state.disposed;
        verify.addEventListener("click", () => {
          if (disposed || state.current || plugin._dataDisposed === true || state.disposed) return;
          inspectRecoveryCopy(choice.root);
        });
        continue;
      }
      const option = element(choices, "option", "", `${date} · ${profileName} · ${uiText(choice.files === 1 ? "{0} file" : "{0} files", choice.files)} · ${statusLabel}`);
      option.value = choice.root;
    }
    const selected = state.selectedBackupRoot;
    choices.value = state.backupChoices.some((choice) => choice.root === selected) ? selected : "";
    choiceDetail.replaceChildren();
    const currentChoice = state.backupChoices.find((choice) => choice.root === choices.value);
    if (currentChoice) {
      element(choiceDetail, "strong", "", uiText("Selected backup: {0}", formatDate(plugin, currentChoice.createdAt)));
      element(choiceDetail, "div", "", profileName(currentChoice.profile));
      const statusLabel = currentChoice.status === "verified" ? "Checked when selected" : currentChoice.status === "unverified" ? "Not yet verified" : currentChoice.status === "incomplete" ? "Incomplete package" : "Invalid package";
      element(choiceDetail, "div", ["verified", "unverified"].includes(currentChoice.status) ? "obe-v3-backup-note" : "obe-v3-backup-warning", uiText(statusLabel));
      const details = appendDetails(choiceDetail, uiText("Backup location details"));
      element(details, "code", "obe-v3-backup-code", currentChoice.root);
      if (currentChoice.message) element(details, "div", "obe-v3-backup-detail-row", currentChoice.message);
    }
  }

  function renderStatus(snapshot) {
    status.replaceChildren();
    if (snapshot.operation) renderOperation(plugin, status, snapshot.operation);
    const result = snapshot.lastBusinessResult || snapshot.lastResult;
    const results = [result];
    const receipt = state.exportFile?.receipt;
    if (receipt && receipt !== (state.lastBusinessResult || state.lastResult)) results.push(receipt);
    if (result?.kind === "asset-import" && (state.assetSelectionVisible || !currentAssetResult())) {
      const history = element(status, "div", "obe-v3-backup-result");
      element(history, "strong", "obe-v3-backup-result-title", uiText("Previous selected-book result"));
      renderAssetCounts(history, assetOutcomeCounts(result.result?.books || []));
    }
    // Keep the business outcome visible without hiding a later metadata failure.
    if (state.lastMaintenanceResult && !(result?.kind === state.lastMaintenanceResult.kind && result?.startedAt === state.lastMaintenanceResult.startedAt)) results.push(state.lastMaintenanceResult);
    if (snapshot.lastBusinessResult && snapshot.lastResult && !results.some(item => item?.startedAt === snapshot.lastResult.startedAt && item.kind === snapshot.lastResult.kind)
      && (snapshot.lastResult.kind === "import" || METADATA_TASKS.has(snapshot.lastResult.kind) && snapshot.lastResult.outcome !== "completed")) results.push(snapshot.lastResult);
    for (const result of results) {
      if (!result || ["asset-import", "asset-books", "asset-refresh", "record-review-preview"].includes(result.kind)
        || result.outcome === "completed" && ["preview", "inspect-restore"].includes(result.kind)) continue;
      const history = result.kind === "create" ? {
        manifestSha256: result.result?.manifestSha256, profile: result.request?.profile,
        bookId: result.request?.bookId, workspaceId: result.result?.workspaceId,
        backupId: result.result?.backupId, createdAt: result.result?.createdAt,
      } : result.request;
      const exportFolder = canExportHistory(history) ? path => exportBackup(path, history) : null;
      renderLastResult(plugin, state, status, result, async (path, destination) => {
        if (!destination.isConnected || plugin._dataDisposed) return;
        const latest = beginClipboardWrite(), owner = destination.ownerDocument;
        const canReport = () => latest() && !plugin._dataDisposed && destination.isConnected && destination.ownerDocument === owner;
        try {
          const clipboard = owner.defaultView?.navigator?.clipboard;
          if (!clipboard?.writeText) throw new Error(uiText("Clipboard access is unavailable."));
          await clipboard.writeText(path);
          if (canReport()) element(destination, "div", "obe-v3-backup-copy-feedback", uiText("Location copied."));
        } catch (error) {
          if (canReport()) element(destination, "div", "obe-v3-backup-warning", uiText("Could not copy location: {0}", nativeErrorText(error)));
        }
      }, (path) => previewBackup(path), (path) => verifyPreparedCopy(path), activatePreparedCopy, openRestoredLibrary, enableRestoredLibrary, preserveInventoryFiles, exportFolder, canHandoff(state.exportFile) ? saveExport : null, inspectRecoveryCopy, inspectSavedData, inspectOriginalRestore, inlineHandoffToken());
    }
    updateControls(snapshot);
    if (snapshot.operation || state.workflow !== "restore" || state.panelView !== "form") return;
    if (state.assetCatalogChanged && state.selectedBackupRoot === state.assetCatalogChanged) {
      const path = state.assetCatalogChanged;
      state.assetCatalogChanged = "";
      loadAssetBooks(path, true, true);
      return;
    }
    const checkedRoot = ["import", "preview"].includes(snapshot.lastResult?.kind) && snapshot.lastResult.outcome === "completed"
      ? state.restorePreview?.root : "";
    if (isSelectedBackupRoot(checkedRoot) && state.assetAutoLoadRoot !== checkedRoot
      && state.restorePreview?.profile !== "knowledge") {
      state.assetAutoLoadRoot = checkedRoot;
      loadAssetBooks(checkedRoot, true, false, state.lastResult);
    }
  }

  function preserveInventoryFiles(files) {
    if (disposed || state.current || plugin._dataDisposed === true || state.disposed || plugin.settings?.v3DataEnabled !== true) return;
    const checked = state.lastBusinessResult;
    const request = capturePreservationRequest({ files });
    const readerDataService = plugin._v3RuntimeState?.enabled === true ? plugin._v3RuntimeState.application?.readerDataService : null;
    if (!request || checked?.kind !== "inventory" || checked.outcome !== "completed"
      || typeof readerDataService?.preserveBackupFindings !== "function"
      || request.files.some(file => !checked.result.preservationFiles.some(eligible => eligible.path === file.path
        && eligible.bytes === file.bytes && eligible.sha256 === file.sha256 && JSON.stringify(eligible.rules) === JSON.stringify(file.rules)))) return;
    // runTask consumes this result before dispatch. A failure needs a fresh check,
    // not reuse of an old checkbox or an automatic retry over changed originals.
    runTask(plugin, state, dependencies, {
      kind: "preserve", phase: "checking", request,
      execute: async (context, onProgress) => unwrapResult(await readerDataService.preserveBackupFindings(request, context, onProgress)),
    });
  }

  async function saveArchiveToSelectedTarget(context, onProgress, operation, owner, produce) {
    operation.externalOutput = true;
    if (typeof dependencies.chooseBackupFileTarget !== "function") throw new Error(uiText("Choosing a backup file destination is unavailable on this device."));
    const name = backupRootName(operation.request?.backupId, operation.request?.createdAt)
      ?? backupRootName(crypto.randomUUID(), operation.startedAt);
    const suggestedName = `${name}.zip`;
    // Select the destination directly from the initiating action.
    const requireOwner = () => {
      if (!sameOutputOwner(owner) || !targetCurrent()) throw new Error(uiText("The reading library changed while the backup destination was being selected."));
    };
    requireOwner();
    const target = await dependencies.chooseBackupFileTarget(suggestedName, context.signal);
    if (target === null) {
      operation.targetDismissed = !context.signal.aborted;
      throw { code: "cancelled" };
    }
    if (!target || typeof target !== "object") throw new Error(uiText("The selected backup destination could not be used safely."));
    operation.targetChosen = true;
    operation.targetKind = target.kind;
    operation.targetName = typeof target.fileName === "string" ? target.fileName : suggestedName;
    let retained = false, failed = false, failure, result;
    try {
      if (!["chosen-file", "system-share"].includes(target.kind) || typeof target.fileName !== "string" || !target.fileName
        || [target.write, target.finish, target.abort, target.release].some(method => typeof method !== "function")
        || target.kind === "system-share" && typeof target.share !== "function") {
        throw new Error(uiText("The selected backup destination could not be used safely."));
      }
      if (context.signal.aborted || state.disposed || plugin._dataDisposed === true) throw { code: "cancelled" };
      requireOwner();
      onProgress({ phase: "checking" });
      const port = {
        write: (chunk, writeContext) => archiveHostCall(writeContext, () => { requireOwner(); return target.write(chunk); }),
        close: (closeContext) => archiveHostCall(closeContext, async () => {
          requireOwner();
          return archiveReadableSource(await target.finish());
        }),
        abort: () => target.abort(),
      };
      const archive = unwrapResult(await produce(port));
      if (typeof target.confirm === "function") {
        try {
          requireOwner();
          await target.confirm();
          if (context.signal.aborted || state.disposed || plugin._dataDisposed === true) throw { code: "cancelled" };
        } catch (error) {
          throw createDomainError("partial", { cause: { kind: "backup-archive-unconfirmed", error } });
        }
      }
      if (!sameOutputOwner(owner) || !targetCurrent()) {
        throw createDomainError("partial", { cause: { kind: "backup-archive-unconfirmed" } });
      }
      const token = target.kind === "system-share" ? crypto.randomUUID() : undefined;
      result = { ...archive, fileName: target.fileName, destination: target.kind, downloadToken: token };
      archiveSummary(operation, result);
      if (target.kind === "system-share") {
        if (context.signal.aborted || state.disposed || plugin._dataDisposed === true) throw { code: "cancelled" };
        state.exportFile = { target, owner, root: operation.root || "", token, saving: false };
        retained = true;
      }
    } catch (cause) { failed = true; failure = cause; }
    if (!retained && typeof target.release === "function") {
      try { await target.release(); }
      catch (releaseError) {
        if (failed) failure = { code: "partial", message: uiText("The backup failed and its destination could not be released: {0}", nativeErrorText(releaseError)),
          cause: { error: failure, releaseError } };
        else result.releaseWarning = nativeErrorText(releaseError);
      }
    }
    if (failed) throw failure;
    return result;
  }

  function canExportHistory(request) {
    return validSha256(request?.manifestSha256) && (!bookTarget || (targetCurrent()
      && bookTarget.workspaceId === request.workspaceId && acceptsRequest(request)));
  }

  function exportBackup(root, request) {
    if (!isBackupRoot(root) || disposed || state.current || state.exportFile?.saving || state.disposed
      || plugin._dataDisposed === true || !canExportHistory(request)) return;
    const owner = captureOutputOwner();
    releaseExportFile(state);
    taskCard.open = true; // Keep this explicit historical export in details rather than the current form's status.
    runTask(plugin, state, dependencies, {
      kind: "export", phase: "choosing-target", root, request,
      execute: (context, onProgress, operation) => saveArchiveToSelectedTarget(context, onProgress, operation, owner, async target => {
        if (!canExportHistory(operation.request)) throw new Error(uiText("The selected backup changed. Select it again before exporting."));
        const receipt = await (dependencies.exportArchiveToTarget || exportBackupArchiveToTarget)(
          vaultForDiscovery(), root, target, context, onProgress, operation.request.manifestSha256);
        if (receipt?.ok === false && receipt.error?.cause?.kind === "backup-preview-changed") {
          throw createDomainError("stale", { message: uiText("The selected backup changed. Select it again before exporting.") });
        }
        return receipt;
      }),
    });
  }

  let retireShareGesture = null;
  function captureShareGesture(click) {
    retireShareGesture?.();
    const view = root.ownerDocument.defaultView;
    const activation = view?.navigator.userActivation;
    if (!view || (activation ? !activation.isActive : !click.isTrusted)) return null;
    // isActive alone can describe a later, unrelated click. A new input retires this handoff.
    const inputs = ["keydown", "mousedown", "pointerdown", "pointerup", "touchend", "click", "blur"];
    let currentGesture = true;
    const retire = (event) => {
      if (event === click || event?.type === "blur" && event.target !== view) return;
      currentGesture = false;
      for (const input of inputs) view.removeEventListener(input, retire, true);
      if (retireShareGesture === retire) retireShareGesture = null;
    };
    retireShareGesture = retire;
    for (const input of inputs) view.addEventListener(input, retire, true);
    return () => {
      // On older hosts without UserActivation, the system share API enforces its own gesture gate.
      const canAttempt = currentGesture && (!activation || activation.isActive);
      retire();
      return canAttempt;
    };
  }

  async function saveExport(token) {
    const exported = state.exportFile;
    if (disposed || !root.isConnected || state.current || !exported || exported.token !== token
      || exported.saving || !canHandoff(exported)) return;
    exported.saving = true;
    exported.feedback = null;
    try {
      // Invoke before yielding: the original gesture or an explicit retry authorizes the system UI.
      const handoff = exported.target.share();
      notify(state);
      const outcome = await handoff;
      if (!["shared", "cancelled"].includes(outcome)) throw new Error(uiText("The system did not confirm the backup handoff."));
      if (outcome === "shared" && !state.disposed && state.exportFile === exported) {
        // Some share implementations resolve when the chooser opens. Retain the File until
        // the next export or plugin cleanup, and never turn a handoff into a saved receipt.
        if (exported.receipt?.result.downloadToken === token) exported.receipt.result.delivery = "shared";
      } else if (outcome === "cancelled") exported.feedback = { status: "cancelled" };
    } catch (error) {
      exported.feedback = { status: "failed", message: nativeErrorText(error) };
    } finally {
      exported.saving = false;
      if (!state.disposed && state.exportFile === exported) notify(state);
    }
  }

  importButton.addEventListener("click", () => {
    if (!disposed && !state.current && !state.disposed && !plugin._dataDisposed) importInput.click();
  });
  importInput.addEventListener("change", () => {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true) return;
    const file = importInput.files?.[0];
    importInput.value = "";
    if (!file) return;
    state.sourceMode = "zip";
    retireSelectedSource();
    const name = typeof file.name === "string" ? file.name : "backup.zip";
    runTask(plugin, state, dependencies, {
      kind: "import", phase: "checking", request: { fileName: name },
      execute: async (context, onProgress, operation) => {
        const source = archiveFileSource(file, container.ownerDocument.defaultView);
        if (dependencies.importArchiveSource) {
          const report = unwrapResult(await dependencies.importArchiveSource({ vault: vaultForDiscovery() }, source, context, onProgress));
          return importedSelection(report, context, onProgress, operation);
        }
        const selected = unwrapResult(await (dependencies.openArchiveSource || openBackupArchiveSource)(source, name, context, onProgress));
        if (state.disposed || plugin._dataDisposed === true || context.signal.aborted) throw { code: "cancelled" };
        holdBackupSource(plugin, selected);
        return importedSelection({ ...selected.report, kind: "backup-source-verified" }, context, onProgress, operation);
      },
    });
  });

  retainSourceButton.addEventListener("click", () => {
    const source = resolveBackupSource(state.selectedBackupRoot, plugin);
    if (!source || disposed || state.current || state.disposed || plugin._dataDisposed === true) return;
    runTask(plugin, state, dependencies, {
      kind: "import", phase: "copying", request: { sourceId: source.id, retainInVault: true },
      execute: async (context, onProgress, operation) => importedSelection(
        unwrapResult(await retainBackupSource(vaultForDiscovery(), source, context, onProgress)), context, onProgress, operation),
    });
  });

  async function importedSelection(report, context, onProgress, operation) {
    if (isBackupRoot(report?.root)) operation.importedRoot = report.root;
    // A verified create may finish after Stop. Observe it read-only; never repeat the import.
    const observed = context.signal.aborted ? { ...context, signal: new AbortController().signal } : context;
    return { report, preview: await readPreview(report.root, observed, onProgress) };
  }

  function retireSelectedSource(nextRoot = "") {
    confirmation = null;
    clearAssetRecordReview();
    if (state.selectedBackupRoot !== nextRoot) releaseBackupSource(plugin);
    state.selectedBackupRoot = nextRoot;
    state.choosingSource = true;
    state.restorePreview = state.restoreResume = state.assetSource = state.assetEligibility = null;
    state.sourceDisplay = null;
    state.assetAutoLoadRoot = state.assetCatalogChanged = state.assetCatalogNotice = "";
    state.selectionError = state.assetInspectionError = state.assetInspectionTechnical = "";
    state.assetSelectionVisible = true;
    state.assetSelectedIds = [];
    state.assetPositionIds = new Set();
    // A source-required preview carries no write authority. Keep its original operation ID
    // so the user can explicitly verify the newly selected backup for that exact operation.
    if (state.panelView !== "maintenance" || state.assetContinuationPreview?.status !== "source-required") clearOriginalAssetPreview();
  }

  directoryPath.addEventListener("input", () => {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true) return;
    directoryHint.classList.toggle("obe-v3-backup-warning", !!directoryPath.value && !captureBackupDirectoryPath(directoryPath.value));
    updateControls();
  });
  directoryButton.addEventListener("click", () => {
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true) return;
    const path = captureBackupDirectoryPath(directoryPath.value);
    if (!path) return;
    retireSelectedSource();
    runTask(plugin, state, dependencies, {
      kind: "import", phase: "checking", request: { folderPath: path },
      execute: async (context, onProgress, operation) => {
        const adapter = dependencies.sourceDirectoryAdapter?.() || plugin.app.vault.adapter;
        if (dependencies.importDirectory) {
          const report = unwrapResult(await dependencies.importDirectory({ vault: vaultForDiscovery(), sourceAdapter: adapter }, path, context, onProgress));
          return importedSelection(report, context, onProgress, operation);
        }
        const selected = unwrapResult(await (dependencies.openDirectorySource || openBackupDirectorySource)(adapter, path, context, onProgress));
        if (state.disposed || plugin._dataDisposed === true || context.signal.aborted) throw { code: "cancelled" };
        holdBackupSource(plugin, selected);
        return importedSelection({ ...selected.report, kind: "backup-source-verified" }, context, onProgress, operation);
      },
    });
  });

  function startDiscovery() {
    if (disposed || state.current || plugin._dataDisposed === true || state.disposed) return;
    if (state.panelView !== "maintenance") {
      state.sourceMode = "existing";
      state.choosingSource = true;
    }
    runTask(plugin, state, dependencies, {
      kind: "discover", phase: "checking",
      execute: async (context) => {
        if (typeof plugin._inspectV3RestoreActivations === "function") unwrapResult(await plugin._inspectV3RestoreActivations(context, undefined, true));
        return unwrapResult(await (dependencies.discoverBackups || discoverBackupPackages)(vaultForDiscovery(), context));
      },
    });
  }

  function previewBackup(root) {
    const path = String(root || "").trim();
    if (!isSelectedBackupRoot(path) || disposed || plugin._dataDisposed === true || state.disposed) return;
    if (state.current) return;
    const sourceName = state.sourceDisplay?.root === path ? state.sourceDisplay.name : path;
    retireSelectedSource(path);
    state.sourceDisplay = { root: path, name: sourceName };
    runTask(plugin, state, dependencies, {
      kind: "preview", phase: "checking", root: path,
      execute: (context, onProgress) => readPreview(path, context, onProgress),
    });
  }

  async function readPreview(path, context, onProgress) {
    if (isBackupSourceId(path)) {
      const source = resolveBackupSource(path, plugin);
      if (!source) throw new Error(uiText("Select the original backup source again after restarting the plugin."));
      return unwrapResult(await previewBackupSourceNew(source, context, onProgress, workspaceRoot));
    }
    const readerDataService = plugin._v3RuntimeState?.enabled === true ? plugin._v3RuntimeState.application?.readerDataService : null;
    return unwrapResult(readerDataService && typeof readerDataService.previewRestoreNew === "function"
      ? await readerDataService.previewRestoreNew(path, context, onProgress)
      : await previewRestoreNew(vaultForDiscovery(), path, context, onProgress));
  }

  async function readRecoveryCopy(path, context, onProgress) {
    const readerDataService = plugin._v3RuntimeState?.enabled === true ? plugin._v3RuntimeState.application?.readerDataService : null;
    return unwrapResult(readerDataService && typeof readerDataService.verifyStagedRestoreNew === "function"
      ? await readerDataService.verifyStagedRestoreNew(path, context, onProgress)
      : await verifyStagedRestoreNew({ ...restoreDependencies(), onProgress }, path, context));
  }

  function inspectRecoveryCopy(path) {
    if (!isRestoreStageRoot(path) || disposed || state.current || state.disposed || plugin._dataDisposed === true) return;
    // This explicit original-restore action supplies its intent, not an inferred target-state choice.
    state.panelView = "form";
    state.workflow = "restore";
    clearOriginalAssetPreview();
    originalRestorePreview = null;
    confirmation = null;
    releaseBackupSource(plugin);
    state.selectedBackupRoot = "";
    state.restorePreview = null;
    state.restoreResume = null;
    state.selectionError = "";
    runTask(plugin, state, dependencies, {
      kind: "inspect-restore", phase: "checking", root: path,
      execute: async (context, onProgress) => {
        if (typeof plugin._inspectV3RestoreActivations === "function") unwrapResult(await plugin._inspectV3RestoreActivations(context));
        return readRecoveryCopy(path, context, onProgress);
      },
    });
  }

  function clearTargetPreflight() {
    targetPreflight?.controller.abort();
    targetPreflight = null;
  }

  async function showRestoreConfirmation() {
    const selected = currentRestoreSelection();
    const pending = selected?.stageRoot ? pendingRestoreForStage(plugin, selected.stageRoot) : null;
    if (disposed || state.current || state.disposed || plugin._dataDisposed === true || state.workflow !== "restore" || state.panelView !== "form" || !selected
      || !canActivateRestore(plugin, !!pending, true) || !selected.stageRoot && !selected.canStage || targetPreflight?.checking) return;
    // Recovery discovery is scoped to this configured root. Never advertise an
    // arbitrary destination that the existing continuation workflow cannot find.
    const targetRoot = selected.stageRoot ? artifactWorkspaceRoot(selected.stageRoot) : workspaceRoot;
    const captured = { root: selected.root, stageRoot: selected.stageRoot, targetRoot, manifestSha256: selected.manifestSha256, selection: selected,
      trigger: restoreButton, scrollTop: body.scrollTop, runtime: plugin._v3RuntimeState, expectedWorkspaceId: plugin._v3ExpectedWorkspaceId, binding: plugin._v3WorkspaceBinding };
    // An explicit settlement has its own evidence-based gate; it is not a new copy into an empty folder.
    if (!pending) {
      clearTargetPreflight();
      const controller = new AbortController();
      const preflight = targetPreflight = { ...captured, controller, checking: true, message: uiText("Checking the restore target…") };
      const stillCurrent = () => targetPreflight === preflight && !controller.signal.aborted && !disposed && !state.current && !state.disposed
        && !plugin._dataDisposed && state.workflow === "restore" && state.panelView === "form" && !state.choosingSource
        && selectionMatches(captured) && canActivateRestore(plugin, false, true);
      updateControls();
      try {
        const context = dependencies.createContext?.("backup-restore-target-preview", controller.signal)
          || { operationId: `backup-restore-target-preview-${crypto.randomUUID()}`, generation: 0, signal: controller.signal };
        await checkEmptyTarget(context, targetRoot);
      } catch (error) {
        if (stillCurrent()) {
          preflight.checking = false;
          preflight.message = uiText(error?.cause?.kind === "restore-target-occupied"
            ? "The target folder ({0}) is occupied. Use an empty Vault or free the target safely, then check again. No files were changed."
            : "The target folder ({0}) could not be confirmed empty. Check the current library or recovery state, then try again. No files were changed.", targetRoot);
          updateControls();
        } else if (targetPreflight === preflight) { clearTargetPreflight(); updateControls(); }
        return;
      }
      const valid = stillCurrent();
      if (targetPreflight === preflight) clearTargetPreflight();
      if (!valid) { if (!disposed) updateControls(); return; }
    }
    confirmation = captured;
    confirmSource.textContent = state.sourceDisplay?.root === selected.root && state.sourceDisplay.name || selected.stageRoot || selected.root;
    confirmContents.textContent = uiText(selected.counts.books === 1 ? "{0} · {1} book" : "{0} · {1} books",
      profileName(selected.profile), selected.counts.books);
    confirmTarget.replaceChildren();
    element(confirmTarget, "code", "obe-v3-backup-code", targetRoot);
    element(confirmTarget, "div", "obe-v3-backup-note", uiText(pending ? "Original recovery target" : "Verified empty target"));
    if (!pending) element(confirmTarget, "div", "obe-v3-backup-note",
      uiText("Confirm restoring this selected backup to a new reading library. Existing libraries are never replaced or merged."));
    restoreLink.checked = false;
    confirmWarning.hidden = !plugin._v3WorkspaceBinding || plugin._v3WorkspaceBinding.kind === "unbound";
    confirmWarning.textContent = uiText("The host will verify this backup's identity. A different or unsupported association requires an additional confirmation; the previous association is kept until restore completes.");
    confirmDetails.open = false;
    confirmationText.replaceChildren();
    element(confirmationText, "div", "", backupContentsText(selected.counts));
    if (isStableId(selected.workspaceId)) element(confirmationText, "div", "obe-v3-restore-workspace-id", uiText("Workspace identity: {0}", selected.workspaceId));
    element(confirmationText, "div", "", uiText("Original workspace and book identities are preserved. This is a recovery, not an independent clone or a sync merge. Do not sync two writable copies of this workspace together."));
    if (plugin.settings?.v3DataEnabled !== true) element(confirmationText, "div", "", uiText("Confirming enables the reading library in this Vault. Other Vaults keep their current settings."));
    updateControls();
    body.scrollTop = 0;
    cancelRestoreButton.focus({ preventScroll: true });
  }

  function closeWholeConfirmation() {
    if (state.current || !confirmation) return;
    const prior = confirmation;
    confirmation = null;
    confirmTarget.replaceChildren();
    restoreLink.checked = false;
    updateControls();
    body.scrollTop = prior.scrollTop;
    if (!prior.trigger.disabled) prior.trigger.focus({ preventScroll: true });
  }

  async function checkEmptyTarget(context, targetRoot = workspaceRoot) {
    if (typeof plugin._checkV3BackupRestoreTarget !== "function") throw new Error(uiText("The restore target could not be checked. No recovery copy was created."));
    const result = await plugin._checkV3BackupRestoreTarget(context, null, targetRoot);
    if (result?.ok === false && result.error?.cause?.kind === "restore-target-occupied") {
      throw createDomainError("conflict", { cause: result.error.cause, message: uiText("The target folder ({0}) is occupied. Use an empty Vault or free the target safely, then check again. No files were changed.", targetRoot) });
    }
    if (unwrapResult(result) !== true) throw new Error(uiText("The restore target could not be checked. No recovery copy was created."));
  }

  function confirmSelectedRestore() {
    const captured = confirmation;
    const selected = currentRestoreSelection();
    const pending = selected?.stageRoot ? pendingRestoreForStage(plugin, selected.stageRoot) : null;
    const targetRoot = captured?.targetRoot;
    if (captured && !selectionMatches(captured)) { updateControls(); return; }
    if (!captured || !isWorkspaceRoot(targetRoot) || !restoreLink.checked || disposed || state.current || state.disposed
      || state.workflow !== "restore" || state.panelView !== "form"
      || plugin._dataDisposed === true || !canActivateRestore(plugin, !!pending, true)
      || captured.stageRoot && targetRoot !== artifactWorkspaceRoot(captured.stageRoot)) return;
    confirmation = null;
    // One confirmation authorizes one attempt. A partial copy must be inspected, not recopied from a stale preview.
    state.restorePreview = null;
    state.restoreResume = null;
    runTask(plugin, state, { ...dependencies, workspaceRoot: targetRoot }, {
      kind: "restore", phase: "checking", root: captured.root,
      request: { root: captured.root, stageRoot: captured.stageRoot, manifestSha256: captured.manifestSha256 },
      execute: async (context, onProgress, operation) => {
        const requireSameTarget = () => {
          if (state.disposed || plugin._dataDisposed === true || context.signal.aborted) throw { code: "cancelled" };
          if (!restoreScopeMatches(captured)) throw createDomainError("stale", { message: uiText("The reading library changed. Select the backup and books again.") });
        };
        requireSameTarget();
        if (isBackupSourceId(captured.root)) {
          await checkEmptyTarget(context, targetRoot);
          requireSameTarget();
          const source = resolveBackupSource(captured.root, plugin);
          if (!source || typeof plugin._restoreV3BackupSourceFromSettings !== "function") throw new Error(uiText("Select the original backup source again after restarting the plugin."));
          if (source.report.manifestSha256 !== captured.manifestSha256) throw createDomainError("stale", { message: uiText("The selected backup changed. Select it again before restoring.") });
          operation.stageRoot = source.id;
          return unwrapResult(await plugin._restoreV3BackupSourceFromSettings(
            { root: source.id, manifestSha256: captured.manifestSha256 }, context, onProgress, true, targetRoot));
        }
        if (isBackupRoot(captured.root) && !captured.stageRoot) {
          await checkEmptyTarget(context, targetRoot);
          if (typeof plugin._restoreV3BackupSourceFromSettings !== "function") throw new Error(uiText("Restore requires the host's empty-target admission and activation service."));
          const source = unwrapResult(await (dependencies.openVaultBackupSource || openBackupVaultSource)(
            vaultForDiscovery(), captured.root, context, onProgress));
          if (source.location.kind !== "vault-backup" || source.location.root !== captured.root
            || source.report.manifestSha256 !== captured.manifestSha256) {
            throw createDomainError("stale", { message: uiText("The selected backup changed. Select it again before restoring.") });
          }
          requireSameTarget();
          holdBackupSource(plugin, source);
          operation.stageRoot = source.id;
          return unwrapResult(await plugin._restoreV3BackupSourceFromSettings(
            { root: source.id, manifestSha256: captured.manifestSha256 }, context, onProgress, true, targetRoot));
        }
        let staged;
        if (captured.stageRoot) {
          staged = await readRecoveryCopy(captured.stageRoot, context, onProgress);
          if (staged.manifestSha256 !== captured.manifestSha256) throw new Error(uiText("The selected backup changed. Select it again before restoring."));
        } else {
          await checkEmptyTarget(context, targetRoot);
          const fresh = summarizeSuccess({ kind: "preview", root: captured.root, targetRoot: workspaceRoot }, await readPreview(captured.root, context, onProgress));
          if (!fresh.canStage || fresh.manifestSha256 !== captured.manifestSha256) throw new Error(uiText("The selected backup changed. Select it again before restoring."));
          requireSameTarget();
          const request = { root: captured.root, manifestSha256: captured.manifestSha256 };
          if (typeof plugin._prepareV3BackupRestoreFromSettings !== "function") throw new Error(uiText("Restore requires the host's empty-target admission and activation service."));
          staged = unwrapResult(await plugin._prepareV3BackupRestoreFromSettings(request, context, onProgress, targetRoot));
        }
        const verified = summarizeSuccess({ kind: captured.stageRoot ? "verify-stage" : "stage", root: captured.stageRoot,
          request: { manifestSha256: captured.manifestSha256 } }, staged);
        operation.stageRoot = verified.stageRoot;
        state.stagedRoot = verified.stageRoot;
        state.restoreResume = verified;
        if (context.signal.aborted) throw { code: "cancelled" };
        if (typeof plugin._inspectV3RestoreActivations === "function") unwrapResult(await plugin._inspectV3RestoreActivations(context));
        const interrupted = pendingRestoreForStage(plugin, verified.stageRoot);
        if (!canActivateRestore(plugin, !!interrupted, true)) throw new Error(uiText("This Vault already has a reading library or protected recovery state. Restore into another empty Vault instead."));
        if (!interrupted) await checkEmptyTarget(context, targetRoot);
        requireSameTarget();
        operation.evidenceRoot = interrupted?.root;
        const request = { root: interrupted?.root || verified.stageRoot, manifestSha256: captured.manifestSha256 };
        onProgress({ phase: "settling" });
        return unwrapResult(await (interrupted
          ? plugin._settleV3RestoreActivationFromSettings(request, context, onProgress, true)
          : plugin._activateV3StagedRestoreFromSettings(request, context, onProgress, false, true, false, false, false, targetRoot)));
      },
    });
  }

  restoreButton.addEventListener("click", showRestoreConfirmation);
  confirmRestoreButton.addEventListener("click", confirmSelectedRestore);
  cancelRestoreButton.addEventListener("click", closeWholeConfirmation);
  restoreLink.addEventListener("change", () => updateControls());

  function activatePreparedCopy(request, evidenceRoot = "") {
    const pending = evidenceRoot ? pendingRestoreForStage(plugin, request.root) : null;
    if (disposed || state.current || plugin._dataDisposed === true || state.disposed || !canActivateRestore(plugin, !!pending)
      || evidenceRoot && pending?.root !== evidenceRoot) return;
    if (pending?.continuable === true) { continueEvidence(pending); return; }
    const verified = state.lastResult;
    if (verified?.kind !== "verify-stage" || verified.outcome !== "completed"
      || verified.result.stageRoot !== request.root || verified.result.manifestSha256 !== request.manifestSha256) return;
    const captured = { root: pending ? pending.root : request.root, manifestSha256: request.manifestSha256 };
    // Continue in the verified stage's namespace, including historical unscoped copies.
    const targetRoot = artifactWorkspaceRoot(verified.result.stageRoot);
    runTask(plugin, state, { ...dependencies, workspaceRoot: targetRoot }, {
      kind: pending ? "settle-restore" : "activate", phase: "checking", root: request.root, request: captured,
      execute: async (context, onProgress) => unwrapResult(await (pending
        ? plugin._settleV3RestoreActivationFromSettings(captured, context, onProgress)
        : plugin._activateV3StagedRestoreFromSettings(captured, context, onProgress, false, false, false, false, false, targetRoot))),
    });
  }

  function openRestoredLibrary() {
    if (disposed || state.current || plugin._dataDisposed === true || state.disposed || plugin._v3RuntimeState?.enabled !== true) return;
    if (dependencies.firstReadSettings && WORKSPACE_RESTORE_TASKS.has(state.lastResult?.kind)) {
      if (restoredHomeTarget()) dependencies.onClose(true);
      return;
    }
    const run = dependencies.runAction || ((action) => { void Promise.resolve().then(action).catch((error) => console.error("GlossTrail: could not open restored Library", error)); });
    run(async () => {
      await plugin.openLibrary();
      if (!plugin._dataDisposed) plugin._v3BackupRestoreDialog?.close();
    });
  }

  function enableRestoredLibrary(reassociate = false) {
    const repair = reassociate === true;
    if (disposed || state.current || plugin._dataDisposed === true || state.disposed
      || typeof (repair ? plugin._inspectAndReassociateV3Workspace : plugin._retryV3WorkspaceInitialization) !== "function") return;
    // Keep the verified identity even after cancellation replaces the last task.
    const last = state.lastResult;
    const restored = last?.kind === "enable-restored" ? last.request : last?.result;
    const { root, workspaceId } = restored || {};
    if (repair && (!isWorkspaceRoot(root) || !isStableId(workspaceId))) return;
    runTask(plugin, state, dependencies, {
      kind: "enable-restored", phase: "checking", request: { repairAssociation: repair, root, workspaceId },
      execute: async () => {
        const ready = repair ? await plugin._inspectAndReassociateV3Workspace(() => !disposed && !state.disposed && container.isConnected, root, workspaceId)
          : await plugin._retryV3WorkspaceInitialization();
        if (repair && ready === null) throw createDomainError("cancelled");
        if (!ready || plugin._v3RuntimeState?.enabled !== true) return false;
        return (await plugin._refreshV3WorkspaceBoundaryViews?.()) !== false;
      },
    });
  }

  chooseButton.addEventListener("click", startDiscovery);
  choices.addEventListener("change", () => {
    if (disposed || state.current || plugin._dataDisposed === true || state.disposed) return;
    const selected = choices.value;
    if (!isSelectedBackupRoot(selected)) return;
    manualPath.value = selected;
    verifyPath.value = selected;
    previewBackup(selected);
  });
  previewButton.addEventListener("click", () => previewBackup(selectedRoot()));
  manualPreview.addEventListener("click", () => previewBackup(manualPath.value));
  manualPath.addEventListener("input", () => { if (!disposed) updateControls(); });
  const updatePathButtons = () => {
    if (!disposed && plugin._dataDisposed !== true && !state.disposed) updateControls();
  };
  for (const eventName of ["input", "change"]) {
    verifyPath.addEventListener(eventName, updatePathButtons);
    stagedPath.addEventListener(eventName, updatePathButtons);
  }
  prepareButton.addEventListener("click", () => {
    if (state.current || disposed || plugin._dataDisposed === true || state.disposed || prepareButton.disabled
      || !canActivateRestore(plugin, false, true)) return;
    const preview = state.restorePreview;
    if (!preview?.canStage || !isBackupRoot(preview.root) || !/^[0-9a-f]{64}$/.test(preview.manifestSha256)) return;
    const request = { root: preview.root, manifestSha256: preview.manifestSha256 };
    // A preview authorizes one stage attempt only; any failure requires a fresh observation.
    state.restorePreview = null;
    runTask(plugin, state, dependencies, {
      kind: "stage", phase: "copying", request,
      execute: async (context, onProgress) => {
        if (typeof plugin._prepareV3BackupRestoreFromSettings !== "function") throw new Error(uiText("Restore requires the host's empty-target admission and activation service."));
        return unwrapResult(await plugin._prepareV3BackupRestoreFromSettings(request, context, onProgress, workspaceRoot));
      },
    });
  });
  verifyButton.addEventListener("click", () => {
    const path = verifyPath.value.trim();
    if (!isBackupRoot(path) || disposed || plugin._dataDisposed === true || state.disposed) return;
    runTask(plugin, state, dependencies, {
      kind: "verify", phase: "checking", root: path,
      execute: async (context, onProgress) => {
        const runtime = plugin._v3RuntimeState;
        const readerDataService = runtime?.enabled === true ? runtime.application?.readerDataService : null;
        return unwrapResult(readerDataService && typeof readerDataService.verifyBackup === "function"
          ? await readerDataService.verifyBackup(path, context, onProgress)
          : await verifyBackupPackage(vaultForDiscovery(), path, context, onProgress));
      },
    });
  });
  function verifyPreparedCopy(root) {
    const path = String(root || "").trim();
    if (!isRestoreStageRoot(path) || disposed || state.current || plugin._dataDisposed === true || state.disposed) return;
    stagedPath.value = path;
    runTask(plugin, state, dependencies, {
      kind: "verify-stage", phase: "checking", root: path,
      execute: async (context, onProgress) => {
        const runtime = plugin._v3RuntimeState;
        const readerDataService = runtime?.enabled === true ? runtime.application?.readerDataService : null;
        if (readerDataService && typeof readerDataService.verifyStagedRestoreNew === "function") {
          return unwrapResult(await readerDataService.verifyStagedRestoreNew(path, context, onProgress));
        }
        const fallback = restoreDependencies();
        return unwrapResult(await verifyStagedRestoreNew({ ...fallback, onProgress }, path, context));
      },
    });
  }
  verifyStageButton.addEventListener("click", () => verifyPreparedCopy(stagedPath.value));
  function inspectSavedData(request = currentBackupRequest(), showOptions = false) {
    if (disposed || state.current || plugin._dataDisposed === true || state.disposed) return;
    updateControls();
    if (!acceptsRequest(request)) return;
    if (!healthyBackup || typeof service?.inspectBackup !== "function") return;
    const readerDataService = service;
    profile.value = request.profile;
    scope.value = request.bookId ? "book" : "workspace";
    bookSelect.hidden = !request.bookId;
    if (request.bookId) renderBooks(state.bookChoices || [], request.bookId);
    if (showOptions) contents.open = true;
    rememberBackupOptions({ ...request, scope: request.bookId ? "book" : "workspace" });
    runTask(plugin, state, dependencies, {
      kind: "inventory", phase: "checking", request,
      execute: async (context) => unwrapResult(await readerDataService.inspectBackup(request, context)),
    });
  }
  inventoryButton.addEventListener("click", () => inspectSavedData());
  createButton.addEventListener("click", (event) => {
    if (!targetCurrent() || !healthyBackup || disposed || plugin._dataDisposed === true || state.disposed || createButton.disabled) return;
    const request = currentBackupRequest(), readerDataService = service, workspaceId = plugin._v3WorkspaceId;
    const sameLibrary = () => targetCurrent() && plugin._v3RuntimeState?.application?.readerDataService === readerDataService
      && plugin._v3WorkspaceId === workspaceId;
    if (!acceptsRequest(request)) { updateControls(); return; }
    const owner = captureOutputOwner();
    rememberBackupOptions({ ...request, scope: scope.value });
    releaseExportFile(state);
    const takeGesture = captureShareGesture(event);
    const started = runTask(plugin, state, dependencies, {
      kind: "create", phase: "choosing-target", request,
      execute: (context, onProgress, operation) => {
        if (!sameLibrary() || !acceptsRequest(request)) throw new Error(uiText("The reading library changed while the backup destination was being selected."));
        return saveArchiveToSelectedTarget(context, onProgress, operation, owner, target => {
          if (!sameLibrary() || !acceptsRequest(request)) throw new Error(uiText("The reading library changed while the backup destination was being selected."));
          return readerDataService.saveBackupArchive(request, target, context, onProgress);
        });
      },
      onSettled: (_error, operation, result) => {
        if (!takeGesture?.() || result?.delivery !== "prepared" || operation.controller.signal.aborted || !root.isConnected
          || !sameLibrary() || backupDeliveryTask()?.result?.downloadToken !== result.downloadToken) return;
        void saveExport(result.downloadToken);
      },
    });
    if (!started) retireShareGesture?.();
  });
  vaultBackupButton.addEventListener("click", () => {
    if (!targetCurrent() || !healthyBackup || disposed || plugin._dataDisposed === true || state.disposed || vaultBackupButton.disabled) return;
    const request = currentBackupRequest(), readerDataService = service;
    if (!acceptsRequest(request)) { updateControls(); return; }
    rememberBackupOptions({ ...request, scope: scope.value });
    releaseExportFile(state);
    runTask(plugin, state, dependencies, {
      kind: "create", phase: "waiting", request,
      execute: async (context, onProgress) => {
        if (!acceptsRequest(request)) throw new Error(uiText("The reading library changed while the backup destination was being selected."));
        return { ...unwrapResult(await readerDataService.createBackup(request, context, onProgress)), folderOnly: true };
      },
    });
  });
  stopButton.addEventListener("click", () => {
    if (!disposed) requestStop(plugin, state);
  });
  profile.addEventListener("change", () => {
    if (disposed || plugin._dataDisposed === true || state.disposed) return;
    rememberBackupOptions({ ...currentBackupRequest(), scope: scope.value });
    renderStatus(snapshotOf(state));
  });
  scope.addEventListener("change", () => {
    if (disposed || plugin._dataDisposed === true || state.disposed) return;
    if (scope.value === "book") {
      bookSelect.hidden = false;
      const books = state.bookChoices;
      if (books) renderBooks(books, state.backupOptions?.bookId || "");
      else loadBooks();
    } else {
      bookSelect.hidden = true;
      bookSelect.value = "";
    }
    rememberBackupOptions({ ...currentBackupRequest(), scope: scope.value });
    renderStatus(snapshotOf(state));
  });

  function renderBooks(books, selectedBookId = "") {
    bookSelect.replaceChildren();
    const placeholder = element(bookSelect, "option", "", uiText("Choose a book"));
    placeholder.value = "";
    if (bookTarget) { books = [bookTarget]; selectedBookId = bookTarget.bookId; }
    const titleCounts = new Map();
    for (const book of books) titleCounts.set(book.title, (titleCounts.get(book.title) || 0) + 1);
    for (const book of books) {
      const label = titleCounts.get(book.title) > 1 ? `${book.title} (${book.bookId})` : book.title;
      const option = element(bookSelect, "option", "", label);
      option.value = book.bookId;
    }
    if (selectedBookId && !books.some((book) => book.bookId === selectedBookId)) {
      const option = element(bookSelect, "option", "", selectedBookId);
      option.value = selectedBookId;
    }
    bookSelect.value = selectedBookId;
  }

  function loadBooks() {
    if (!healthyBackup || state.current || plugin._dataDisposed === true || state.disposed) return;
    const request = { profile: profile.value, scope: "book" };
    rememberBackupOptions(request);
    runTask(plugin, state, dependencies, {
      kind: "books", phase: "checking", request,
      execute: async (context) => unwrapResult(await service.listBooks(context)),
    });
  }

  bookSelect.addEventListener("change", () => {
    if (disposed || plugin._dataDisposed === true || state.disposed) return;
    rememberBackupOptions({ ...currentBackupRequest(), scope: scope.value });
    renderStatus(snapshotOf(state));
  });

  renderChoices();
  if (state.selectedBackupRoot && isSelectedBackupRoot(state.selectedBackupRoot)) {
    choices.value = state.selectedBackupRoot;
    manualPath.value = state.selectedBackupRoot;
    verifyPath.value = state.selectedBackupRoot;
  }
  if (state.stagedRoot) stagedPath.value = state.stagedRoot;
  const retainedRequest = bookTarget ? { profile: readingDataOnly ? "workspace" : "full", bookId: bookTarget.bookId }
    : state.backupOptions || state.current?.request || state.lastResult?.request || {};
  if (PROFILE_OPTIONS.some(([value]) => value === retainedRequest.profile)) profile.value = retainedRequest.profile;
  scope.value = retainedRequest.scope === "book" || retainedRequest.bookId ? "book" : "workspace";
  if (scope.value === "book") {
    bookSelect.hidden = false;
    renderBooks(state.bookChoices || [], typeof retainedRequest.bookId === "string" ? retainedRequest.bookId : "");
  }
  rememberBackupOptions({ ...retainedRequest, profile: profile.value, scope: scope.value });
  unsubscribe = subscribeBackupRestoreTaskState(plugin, (snapshot) => {
    if (disposed) return;
    if (dependencies.firstReadSettings && state.lastResult !== initialReceipt) {
      const receipt = state.lastResult;
      if (WORKSPACE_RESTORE_TASKS.has(receipt?.kind) && receipt.kind !== "enable-restored") {
        restoredTarget = receipt.outcome === "completed" && receipt.result?.activated ? receipt.result : null;
      }
    }
    renderChoices();
    if (scope.value === "book" && state.bookChoices !== null) {
      const request = state.backupOptions || snapshot.operation?.request || snapshot.lastResult?.request;
      renderBooks(state.bookChoices, typeof request?.bookId === "string" ? request.bookId : "");
    }
    const completedStage = snapshot.lastResult?.outcome === "completed"
      && ["stage", "verify-stage"].includes(snapshot.lastResult.kind) ? snapshot.lastResult.result?.stageRoot : "";
    if (completedStage && stagedPath !== container.ownerDocument.activeElement) stagedPath.value = completedStage;
    renderStatus(snapshot);
  });
  renderStatus(snapshotOf(state));
  if (typeof dependencies.getBackupFileTargetCapability === "function") {
    const generation = ++capabilityGeneration;
    void Promise.resolve().then(() => dependencies.getBackupFileTargetCapability()).then(capability => {
      if (generation !== capabilityGeneration || disposed || state.disposed || plugin._dataDisposed === true || !root.isConnected) return;
      if (["chosen-file", "system-share", "unsupported"].includes(capability)) fileTargetCapability = capability;
      const diag = getLastBackupFileTargetCapabilityReport(container.ownerDocument.defaultView);
      if (diag) root.dataset.backupCapabilityDiag = JSON.stringify(diag);
      updateControls();
    }).catch(error => {
      if (generation === capabilityGeneration && !disposed && !state.disposed && plugin._dataDisposed !== true && root.isConnected) {
        fileTargetProbeError = nativeErrorText(error);
        updateControls();
      }
    });
  }

  return {
    handleEscape, restoredHomeTarget,
    dispose() {
      if (disposed) return;
      clearTargetPreflight();
      clearBatchDialogSize();
      retireShareGesture?.();
      root.removeEventListener("keydown", handleEscape);
      container.ownerDocument.removeEventListener("focusin", onCatalogFocus);
      container.ownerDocument.defaultView?.removeEventListener("blur", onCatalogFocus);
      catalogFocusLease = null;
      capabilityGeneration++;
      cleanupMemberPreviews.clear();
      clearKnowledgeNotes();
      disposed = true;
      clearAssetRecordReview();
      state.assetContinuationChecked = false;
      unsubscribe?.();
      unsubscribe = null;
      // Only read-only note requests are view-owned. Redraw/hide never Stop a shared business operation.
    },
  };
}
