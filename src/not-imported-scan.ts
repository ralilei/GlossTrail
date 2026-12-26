import { isSafeRelativePath, isStableId } from "./data/contracts";
import type { LibraryImportDirectoryIssue } from "./data/library-import-directory";
import { sha256Hex } from "./data/source-bytes";
import { isUtcTimestamp } from "./data/v3-models";
import { artifactRootForPath, internalArtifactNamespace, isBackupRoot, isInternalArtifactRoot, isV3ManagedPath, portableSourcePathKey, V3_ROOT } from "./data/v3-paths";
import { foreignWorkspaceLibraryPath, indexedWorkspaceEvidenceRoots, workspaceEvidenceRoots } from "./initialization-workspace-discovery";

export const SUPPORTED_BOOK_EXTENSIONS = ['epub'] as const;
export const NOT_IMPORTED_SCAN_MAX_CONCURRENCY = 4;

export function isSupportedBookExtension(
  value: unknown,
): value is (typeof SUPPORTED_BOOK_EXTENSIONS)[number] {
  if (typeof value !== 'string') return false;
  const extension = value.startsWith('.') ? value.slice(1) : value;
  return SUPPORTED_BOOK_EXTENSIONS.some(
    (supported) => supported === extension.toLowerCase(),
  );
}

export function isSupportedBookFilePath(value: unknown): value is string {
  if (!isSafeRelativePath(value)) return false;
  const basename = value.slice(value.lastIndexOf('/') + 1);
  const extensionSeparator = basename.lastIndexOf('.');
  return (
    extensionSeparator > 0 &&
    isSupportedBookExtension(basename.slice(extensionSeparator + 1))
  );
}

/** Minimum current-workspace Book fields used for source matching and membership. */
export interface NotImportedScanBook {
  readonly bookId: string;
  readonly metadata: { readonly title: string };
  readonly source: { readonly path: string; readonly byteSize: number; readonly sha256: string };
  readonly libraryMetadata?: { readonly removedFromLibraryAt?: string };
}

export interface NotImportedVaultFile {
  readonly path: string;
  readonly stat?: { readonly size?: number; readonly ctime?: number; readonly mtime?: number };
  readonly extension?: string;
}

export interface NotImportedScanVault<TFile extends NotImportedVaultFile = NotImportedVaultFile> {
  /** Preferred Obsidian public index API. */
  getFiles?: () => readonly TFile[];
  /** Includes marker/role nodes that are folders or have no synced content yet. */
  getAllLoadedFiles?: () => readonly { readonly path: string }[];
  /** Older-host fallback; folders expose their public `children` array. */
  getRoot?: () => { readonly children?: readonly unknown[] };
  /** Optional direct identity lookup, used to fence every awaited file read. */
  getAbstractFileByPath?: (path: string) => unknown;
  /** Obsidian's configured settings directory, which may differ from a default name. */
  configDir?: string;
  readBinary: (file: TFile) => Promise<ArrayBuffer | ArrayBufferView>;
}

/** Scan-only digest memo. It never authorizes import, placement or any write. */
export interface NotImportedScanCacheEntry {
  readonly path: string;
  readonly byteSize: number;
  readonly mtime: number;
  readonly ctime: number;
  readonly sha256: string;
}
export type NotImportedScanCache = WeakMap<object, NotImportedScanCacheEntry>;

export type NotImportedScanRow =
  | {
    readonly kind: "file";
    readonly key: string;
    readonly title: string;
    readonly paths: readonly string[];
    /** Read-only UI hint: candidates directly under this scan's current workspace Library root. */
    readonly currentWorkspaceLibraryPaths?: readonly string[];
    readonly sha256: string;
    readonly byteSize: number;
    /** Display only: host-observed, unregistered paths eligible for an individual native prompt. */
    readonly deletablePaths?: readonly string[];
    /** The matching bytes are loose copies; the removed Book's own slot was not found. */
    readonly registeredOriginalMissing?: true;
    /** Present only when one removed Book uniquely owns these bytes. */
    readonly bookId?: string;
  }
  | {
    readonly kind: "missing";
    readonly key: string;
    readonly title: string;
    readonly paths: readonly [];
    readonly sha256: string;
    readonly byteSize: number;
    readonly bookId: string;
  }
  | {
    readonly kind: "conflict";
    readonly key: string;
    readonly title: string;
    readonly paths: readonly string[];
    readonly sha256: string;
    readonly byteSize: number;
  };

/** A discoverable replacement copy is not the registered original. */
export function hasMissingRegisteredOriginal(
  row: NotImportedScanRow,
): row is NotImportedScanRow & { bookId: string } {
  if (row.kind === 'missing') return true;
  return row.kind === 'file' && row.registeredOriginalMissing === true && !!row.bookId;
}

export type NotImportedScanIssueKind =
  | "invalid-request"
  | "invalid-workspace-root"
  | "records-incomplete"
  | "invalid-book"
  | "invalid-index-entry"
  | "unsafe-path"
  | "vault-unavailable"
  | "read-failed"
  | "invalid-file-bytes"
  | "file-changed"
  | "index-changed"
  | "books-changed";

export interface NotImportedScanIssue {
  readonly kind: NotImportedScanIssueKind;
  readonly path?: string;
}

export interface NotImportedScanResult {
  readonly status: "complete" | "partial" | "cancelled";
  readonly rows: readonly NotImportedScanRow[];
  readonly issues: readonly NotImportedScanIssue[];
  /** Host-observed destination blocker, independent of scan completeness and deletion authority. */
  readonly importDirectoryIssue?: LibraryImportDirectoryIssue;
}

export interface NotImportedScanRequest<TFile extends NotImportedVaultFile = NotImportedVaultFile> {
  readonly vault: NotImportedScanVault<TFile>;
  /** All Book records in the current workspace, not just the active shelf projection. */
  readonly books: readonly NotImportedScanBook[];
  readonly workspaceRoot: string;
  /** False means Book/State enumeration or validation was incomplete. */
  readonly recordsComplete: boolean;
  readonly signal: AbortSignal;
  /** View/generation fence; false means the caller no longer owns this scan result. */
  readonly isCurrent: () => boolean;
  /** Optional display-scan memo keyed by stable Vault file object. */
  readonly cache?: NotImportedScanCache;
  /** Clamped to [1, NOT_IMPORTED_SCAN_MAX_CONCURRENCY]. */
  readonly concurrency?: number;
}

interface BookSnapshot {
  bookId: string;
  title: string;
  sourcePath: string;
  sourceVaultPath: string;
  sourcePathKey: string;
  byteSize: number;
  sha256: string;
  identityKey: string;
  removed: boolean;
}

interface FileStamp {
  readonly path: string;
  readonly size?: number;
  readonly ctime?: number;
  readonly mtime?: number;
}

interface ScanTarget<TFile extends NotImportedVaultFile> {
  readonly file: TFile;
  readonly stamp: FileStamp;
}

interface VerifiedFile {
  readonly path: string;
  readonly byteSize: number;
  readonly sha256: string;
}

type VaultIndex<TFile extends NotImportedVaultFile> = Omit<
  NotImportedScanVault<TFile>,
  'readBinary'
>;

function noRows(
  status: NotImportedScanResult['status'],
  issues: NotImportedScanResult['issues'] = [],
): NotImportedScanResult {
  return { status, rows: [], issues };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFileLike<TFile extends NotImportedVaultFile>(value: unknown): value is TFile {
  return (
    isObject(value) &&
    typeof value.path === 'string' &&
    !Array.isArray(value.children) &&
    ('stat' in value || typeof value.extension === 'string')
  );
}

function isFolderLike(value: unknown): value is { readonly children: readonly unknown[] } {
  return isObject(value) && Array.isArray(value.children);
}

function captureFileStamp(file: NotImportedVaultFile): FileStamp | undefined {
  try {
    const path = file.path;
    if (typeof path !== 'string') return undefined;

    const stat = file.stat;
    if (stat === undefined) return { path };
    if (!isObject(stat)) return undefined;

    const { size, ctime, mtime } = stat;
    const sizeBad = size !== undefined && (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0);
    if (sizeBad || ctime !== undefined && (typeof ctime !== 'number' || !Number.isFinite(ctime))
      || mtime !== undefined && (typeof mtime !== 'number' || !Number.isFinite(mtime))) return undefined;
    return {
      path,
      ...(size !== undefined ? { size } : {}),
      ...(ctime !== undefined ? { ctime } : {}),
      ...(mtime !== undefined ? { mtime } : {}),
    };
  } catch {
    return undefined;
  }
}

function sameStamp(left: FileStamp, right: FileStamp | undefined): boolean {
  if (!right) return false;
  return (
    left.path === right.path &&
    left.size === right.size &&
    left.ctime === right.ctime &&
    left.mtime === right.mtime
  );
}

function hasCompleteStat(
  stamp: FileStamp,
): stamp is FileStamp & { size: number; ctime: number; mtime: number } {
  return (
    typeof stamp.size === 'number' &&
    Number.isSafeInteger(stamp.size) &&
    stamp.size >= 0 &&
    typeof stamp.ctime === 'number' &&
    Number.isFinite(stamp.ctime) &&
    typeof stamp.mtime === 'number' &&
    Number.isFinite(stamp.mtime)
  );
}

function cacheEntryMatches(value: unknown, stamp: FileStamp): value is NotImportedScanCacheEntry {
  if (!hasCompleteStat(stamp) || !isObject(value)) return false;
  return (
    value.path === stamp.path &&
    value.byteSize === stamp.size &&
    value.ctime === stamp.ctime &&
    value.mtime === stamp.mtime &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256)
  );
}

function makeCacheEntry(stamp: FileStamp, sha256: string): NotImportedScanCacheEntry | undefined {
  if (!hasCompleteStat(stamp)) return undefined;
  return {
    path: stamp.path,
    byteSize: stamp.size,
    ctime: stamp.ctime,
    mtime: stamp.mtime,
    sha256,
  };
}

function snapshotBook(value: unknown, workspaceRoot: string): BookSnapshot | undefined {
  try {
    if (!isObject(value) || !isStableId(value.bookId)) return undefined;
    if (!isObject(value.metadata) || typeof value.metadata.title !== 'string') return undefined;
    if (!isObject(value.source) || typeof value.source.path !== 'string'
      || !isSafeRelativePath(value.source.path) || !/^library\/[^/:]+\.epub$/i.test(value.source.path)) return undefined;
    if (typeof value.source.byteSize !== 'number' || !Number.isSafeInteger(value.source.byteSize)
      || value.source.byteSize < 0 || typeof value.source.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/i.test(value.source.sha256)) return undefined;

    const libraryMetadata = value.libraryMetadata;
    if (libraryMetadata !== undefined && !isObject(libraryMetadata)) return undefined;
    const removedFromLibraryAt = libraryMetadata?.removedFromLibraryAt;
    if (removedFromLibraryAt !== undefined
      && (typeof removedFromLibraryAt !== 'string' || !isUtcTimestamp(removedFromLibraryAt))) return undefined;

    // Keep the validation reads and the observation reads separately guarded: an unreadable input is not a valid Book.
    const sha256 = value.source.sha256.toLowerCase();
    const byteSize = value.source.byteSize;
    const sourcePath = value.source.path;
    const sourceVaultPath = workspaceRoot + '/' + sourcePath;
    if (!isSafeRelativePath(sourceVaultPath)) return undefined;
    return {
      bookId: value.bookId,
      title: value.metadata.title,
      sourcePath,
      sourceVaultPath,
      sourcePathKey: portableSourcePathKey(sourceVaultPath),
      byteSize,
      sha256,
      identityKey: byteSize + ':' + sha256,
      removed: removedFromLibraryAt !== undefined,
    };
  } catch {
    return undefined;
  }
}

function bytesFromHost(value: ArrayBuffer | ArrayBufferView): Uint8Array | undefined {
  try {
    if (ArrayBuffer.isView(value)) {
      const view = value;
      return Uint8Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    }
    if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
      return Uint8Array.from(new Uint8Array(value));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isBuiltInTechnicalPath(path: string, configDir?: string): boolean {
  const pathSegments = path.split('/').map(segment => segment.toLowerCase());
  const configSegments = configDir && isSafeRelativePath(configDir) ? configDir.split('/').map(segment => segment.toLowerCase()) : [];
  for (let start = 0; configSegments.length && start <= pathSegments.length - configSegments.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < configSegments.length; offset += 1) {
      if (pathSegments[start + offset] !== configSegments[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return pathSegments.includes('.trash') || pathSegments.includes('.git');
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root + '/');
}

function isWorkspaceTechnicalPath(path: string, workspaceRoot: string = V3_ROOT): boolean {
  const roots = workspaceRoot === V3_ROOT ? [V3_ROOT] : [workspaceRoot, V3_ROOT];
  for (const root of roots) {
    const prefix = root + '/workspace/';
    if (!path.startsWith(prefix)) continue;
    const firstRole = path.slice(prefix.length).split('/')[0];
    if (firstRole === 'artifacts' || firstRole === 'books' || firstRole === 'states') {
      return true;
    }
  }
  return false;
}

function isTechnicalScanPath(
  path: string,
  workspaceRoot: string = V3_ROOT,
  configDir?: string,
): boolean {
  if (
    isBuiltInTechnicalPath(path, configDir) ||
    isWorkspaceTechnicalPath(path, workspaceRoot)
  ) {
    return true;
  }

  const namespace = internalArtifactNamespace(path);
  if (namespace && isBackupRoot(path.slice(namespace.length + 1).split('/', 1)[0])) return true;

  const artifactRoot = artifactRootForPath(path);
  if (artifactRoot && isInternalArtifactRoot(artifactRoot)) return true;

  if (isWithin(path, workspaceRoot) || isWithin(path, V3_ROOT)) return false;
  return isV3ManagedPath(path);
}

function validWorkspaceRoot(root: string): boolean {
  return isSafeRelativePath(root) && !root.includes(':');
}

function sameBookSnapshots(
  books: readonly unknown[],
  snapshots: readonly (BookSnapshot | undefined)[],
  root: string,
): boolean {
  try {
    if (books.length !== snapshots.length) return false;
    return books.every((book, index) => {
      const current = snapshotBook(book, root);
      const previous = snapshots[index];
      return (
        current !== undefined &&
        previous !== undefined &&
        current.bookId === previous.bookId &&
        current.title === previous.title &&
        current.sourcePath === previous.sourcePath &&
        current.byteSize === previous.byteSize &&
        current.sha256 === previous.sha256 &&
        current.removed === previous.removed
      );
    });
  } catch {
    return false;
  }
}

function indexVaultFiles<TFile extends NotImportedVaultFile>(
  vault: VaultIndex<TFile>,
): TFile[] {
  if (typeof vault.getFiles === 'function') {
    const indexedFiles = vault.getFiles();
    if (!Array.isArray(indexedFiles)) throw new Error('invalid-vault-index');
    return Array.from(indexedFiles) as TFile[];
  }

  if (typeof vault.getRoot !== 'function') throw new Error('vault-index-unavailable');
  const root = vault.getRoot();
  if (!isFolderLike(root)) throw new Error('invalid-vault-root');

  const files: TFile[] = [];
  const visitedFolders = new Set<object>();
  const visit = (entries: readonly unknown[]): void => {
    for (const entry of entries) {
      if (isFolderLike(entry)) {
        if (visitedFolders.has(entry)) throw new Error('cyclic-vault-index');
        visitedFolders.add(entry);
        visit(entry.children);
      } else if (isFileLike<TFile>(entry)) {
        files.push(entry);
      } else {
        throw new Error('invalid-vault-index-entry');
      }
    }
  };
  visit(root.children);
  return files;
}

function makeTargets<TFile extends NotImportedVaultFile>(
  vault: VaultIndex<TFile>,
  files: readonly TFile[],
  workspaceRoot: string,
  issues: NotImportedScanIssue[],
): ScanTarget<TFile>[] {
  // Workspace evidence comes from the full index, not only files with usable stat.
  const workspaceRoots = vault.getAllLoadedFiles
    ? indexedWorkspaceEvidenceRoots(vault)
    : workspaceEvidenceRoots(files.map(file => file?.path).filter(path => typeof path === 'string'), vault.configDir);
  const targets: ScanTarget<TFile>[] = [];
  const seenPortableKeys = new Set<string>();

  for (const file of files) {
    const stamp = captureFileStamp(file);
    if (!stamp) {
      issues.push({ kind: 'invalid-index-entry' });
      continue;
    }

    const path = stamp.path;
    if (!isSafeRelativePath(path)) {
      issues.push({ kind: 'unsafe-path', path });
      continue;
    }
    if (
      !isSupportedBookFilePath(path) ||
      foreignWorkspaceLibraryPath(path, workspaceRoot, workspaceRoots)
    ) {
      continue;
    }

    const portableKey = portableSourcePathKey(path);
    if (seenPortableKeys.has(portableKey)) {
      issues.push({ kind: 'index-changed', path });
      continue;
    }
    seenPortableKeys.add(portableKey);

    if (isTechnicalScanPath(path, workspaceRoot, vault.configDir)) continue;

    if (typeof vault.getAbstractFileByPath === 'function') {
      try {
        if (vault.getAbstractFileByPath(path) !== file) {
          issues.push({ kind: 'file-changed', path });
          continue;
        }
      } catch {
        issues.push({ kind: 'file-changed', path });
        continue;
      }
    }

    targets.push({ file, stamp });
  }
  return targets;
}

function sameTargetIndex<TFile extends NotImportedVaultFile>(
  left: readonly ScanTarget<TFile>[],
  right: readonly ScanTarget<TFile>[],
): boolean {
  if (left.length !== right.length) return false;

  const finalByPath = new Map(right.map(target => [target.stamp.path, target]));
  return left.every(target => {
    const finalTarget = finalByPath.get(target.stamp.path);
    return finalTarget !== undefined && finalTarget.file === target.file && sameStamp(target.stamp, finalTarget.stamp);
  });
}
function makeKey(
  kind: 'file' | 'missing' | 'conflict',
  byteSize: number,
  sha256: string,
  suffix = '',
): string {
  return [kind, String(byteSize), sha256, ...(suffix === '' ? [] : [suffix])].join(':');
}

function displayFileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function bytesIdentityKey(file: Pick<VerifiedFile, 'byteSize' | 'sha256'>): string {
  return `${file.byteSize}:${file.sha256}`;
}

function sortedUniquePaths(files: readonly Pick<VerifiedFile, 'path'>[]): string[] {
  return [...new Set(files.map((file) => file.path))].sort((left, right) => left.localeCompare(right));
}

function currentWorkspaceLibraryPaths(paths: readonly string[], workspaceRoot: string): string[] {
  const libraryPath = `${workspaceRoot}/library`;
  return paths.filter(path => isSupportedBookFilePath(path) && path.slice(0, path.lastIndexOf('/')) === libraryPath);
}

function registeredPathFirst(path: string, copies: readonly VerifiedFile[]): string[] {
  const otherPaths = sortedUniquePaths(copies).filter(copy => copy !== path);
  return [path, ...otherPaths];
}

function titleForBooks(books: readonly BookSnapshot[]): string {
  return [...books]
    .sort((left, right) => left.bookId.localeCompare(right.bookId))
    .map((book) => book.title)
    .join(' / ');
}

/**
 * Read-only content scan. Only complete Book registries and stable, fully readable
 * Vault indexes may produce file/missing/conflict rows. Active Books are always
 * suppressed; formal workspace Library EPUBs remain ordinary candidate inputs.
 */
export async function scanNotImportedBooks<TFile extends NotImportedVaultFile>(request: NotImportedScanRequest<TFile>): Promise<NotImportedScanResult> {
  if (
    !request ||
    !request.vault ||
    !Array.isArray(request.books) ||
    typeof request.vault.readBinary !== "function" ||
    typeof request.recordsComplete !== "boolean" ||
    !request.signal ||
    typeof request.isCurrent !== "function"
  ) {
    return noRows("partial", [{ kind: "invalid-request" }]);
  }

  if (!validWorkspaceRoot(request.workspaceRoot)) return noRows("partial", [{ kind: "invalid-workspace-root" }]);
  if (request.signal.aborted) return noRows("cancelled");
  try { if (!request.isCurrent()) return noRows("cancelled"); }
  catch { return noRows("cancelled"); }
  if (!request.recordsComplete) return noRows("partial", [{ kind: "records-incomplete" }]);

  const workspaceRoot = request.workspaceRoot;
  const isLive = (): boolean => {
    if (request.signal.aborted) return false;
    try { return request.isCurrent(); }
    catch { return false; }
  };
  const books = request.books;
  const issues: NotImportedScanIssue[] = [];
  const bookInputs = books.map((book) => snapshotBook(book, workspaceRoot));
  const validBooks: BookSnapshot[] = [];
  const seenBookIds = new Map<BookSnapshot["bookId"], BookSnapshot>();
  for (const snapshot of bookInputs) {
    if (!snapshot) {
      issues.push({ kind: "invalid-book" });
      continue;
    }

    const previous = seenBookIds.get(snapshot.bookId);
    if (previous) {
      if (
        previous.identityKey === snapshot.identityKey &&
        previous.sourcePath === snapshot.sourcePath &&
        previous.removed === snapshot.removed &&
        previous.title === snapshot.title
      ) {
        continue;
      }
      issues.push({ kind: "invalid-book" });
      continue;
    }

    seenBookIds.set(snapshot.bookId, snapshot);
    validBooks.push(snapshot);
  }
  if (issues.length > 0) return noRows("partial", issues);

  let targets: ScanTarget<TFile>[];
  try {
    const firstIndex = indexVaultFiles(request.vault);
    targets = makeTargets(request.vault, firstIndex, workspaceRoot, issues);
  } catch {
    return noRows("partial", [...issues, { kind: "vault-unavailable" }]);
  }
  if (issues.length > 0) return noRows("partial", issues);
  if (!isLive()) return noRows("cancelled");

  const stillIndexed = (target: ScanTarget<TFile>): boolean => {
    try {
      return typeof request.vault.getAbstractFileByPath !== "function"
        || request.vault.getAbstractFileByPath(target.stamp.path) === target.file;
    } catch {
      return false;
    }
  };

  const verified: VerifiedFile[] = [];
  const readTarget = async (target: ScanTarget<TFile>): Promise<void> => {
    if (!isLive()) return;
    try {
      const stamp = captureFileStamp(target.file);
      if (
        target.file.path !== target.stamp.path ||
        !sameStamp(target.stamp, stamp) ||
        !stillIndexed(target)
      ) {
        issues.push({ kind: "file-changed", path: target.stamp.path });
        return;
      }

      const cached = request.cache?.get(target.file);
      if (cacheEntryMatches(cached, stamp!)) {
        if (!sameStamp(stamp!, captureFileStamp(target.file)) || !stillIndexed(target)) {
          issues.push({ kind: "file-changed", path: target.stamp.path });
          return;
        }
        verified.push({ path: cached.path, byteSize: cached.byteSize, sha256: cached.sha256 });
        return;
      }

      try {
        request.cache?.delete(target.file);
      } catch {
        // Cache eviction is best-effort; it does not authorize or replace a vault read.
      }

      const raw = await request.vault.readBinary(target.file);
      if (!isLive()) return;
      const bytes = bytesFromHost(raw);
      if (!bytes) {
        issues.push({ kind: "invalid-file-bytes", path: target.stamp.path });
        return;
      }

      const afterRead = captureFileStamp(target.file);
      if (
        !sameStamp(target.stamp, afterRead) ||
        target.file.path !== target.stamp.path ||
        (target.stamp.size !== undefined && bytes.byteLength !== target.stamp.size) ||
        !stillIndexed(target)
      ) {
        issues.push({ kind: "file-changed", path: target.stamp.path });
        return;
      }

      const digest = await sha256Hex(bytes);
      if (!isLive()) return;
      const afterHash = captureFileStamp(target.file);
      if (
        !sameStamp(target.stamp, afterHash) ||
        target.file.path !== target.stamp.path ||
        !stillIndexed(target)
      ) {
        issues.push({ kind: "file-changed", path: target.stamp.path });
        return;
      }

      const observed: VerifiedFile = {
        path: target.stamp.path,
        byteSize: bytes.byteLength,
        sha256: digest,
      };
      const cacheEntry = makeCacheEntry(afterHash!, digest);
      if (cacheEntry) {
        try {
          request.cache?.set(target.file, cacheEntry);
        } catch {
          // The verified vault read remains authoritative if caching fails.
        }
      }
      verified.push(observed);
    } catch {
      issues.push({ kind: "read-failed", path: target.stamp.path });
    }
  };

  const concurrency = Number.isSafeInteger(request.concurrency)
    ? Math.min(Math.max(request.concurrency!, 1), NOT_IMPORTED_SCAN_MAX_CONCURRENCY)
    : NOT_IMPORTED_SCAN_MAX_CONCURRENCY;
  const workerCount = Math.min(concurrency, Math.max(targets.length, 1));
  let nextTarget = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (isLive()) {
      const targetIndex = nextTarget++;
      if (targetIndex >= targets.length) return;
      await readTarget(targets[targetIndex]);
    }
  });
  await Promise.all(workers);

  if (!isLive()) return noRows("cancelled");
  if (issues.length > 0) return noRows("partial", issues);
  if (!sameBookSnapshots(books, bookInputs, workspaceRoot)) {
    return noRows("partial", [{ kind: "books-changed" }]);
  }

  let currentTargets: ScanTarget<TFile>[];
  try {
    const secondIndex = indexVaultFiles(request.vault);
    currentTargets = makeTargets(request.vault, secondIndex, workspaceRoot, issues);
  } catch {
    return noRows("partial", [...issues, { kind: "vault-unavailable" }]);
  }
  if (issues.length || !sameTargetIndex(targets, currentTargets)) {
    return noRows("partial", issues.length ? issues : [{ kind: "index-changed" }]);
  }
  // A host without direct object lookup needs another full observation after the read.
  if (typeof request.vault.getAbstractFileByPath !== "function") {
    try {
      const finalIndex = indexVaultFiles(request.vault);
      const finalTargets = makeTargets(request.vault, finalIndex, workspaceRoot, issues);
      if (issues.length || !sameTargetIndex(targets, finalTargets)) {
        return noRows("partial", issues.length ? issues : [{ kind: "index-changed" }]);
      }
    } catch {
      return noRows("partial", [{ kind: "vault-unavailable" }]);
    }
  }

  if (!isLive()) return noRows("cancelled");
  const rows: NotImportedScanRow[] = [];
  const booksByIdentity = new Map<string, BookSnapshot[]>();
  const booksByPortablePath = new Map<string, BookSnapshot[]>();

  for (const book of validBooks) {
    const identityBooks = booksByIdentity.get(book.identityKey);
    if (identityBooks) {
      identityBooks.push(book);
    } else {
      booksByIdentity.set(book.identityKey, [book]);
    }

    const pathBooks = booksByPortablePath.get(book.sourcePathKey);
    if (pathBooks) {
      pathBooks.push(book);
    } else {
      booksByPortablePath.set(book.sourcePathKey, [book]);
    }
  }

  const looseFilesByIdentity = new Map<string, VerifiedFile[]>();
  const ownedRemovedFile = new Map<string, VerifiedFile>();
  const conflicts = new Map<string, {
    books: Map<string, BookSnapshot>;
    files: Map<string, VerifiedFile>;
    matchingBookIds: Set<string>;
  }>();
  const blockedBookIds = new Set<string>();

  const recordConflict = (
    identity: string,
    affectedBooks: readonly BookSnapshot[],
    affectedFiles: readonly VerifiedFile[],
  ): void => {
    let conflict = conflicts.get(identity);
    if (!conflict) {
      conflict = {
        books: new Map<string, BookSnapshot>(),
        files: new Map<string, VerifiedFile>(),
        matchingBookIds: new Set<string>(),
      };
      conflicts.set(identity, conflict);
    }

    for (const book of affectedBooks) {
      conflict.books.set(book.bookId, book);
      if (book.identityKey === identity) {
        conflict.matchingBookIds.add(book.bookId);
      }
    }
    for (const file of affectedFiles) {
      conflict.files.set(file.path, file);
    }
  };

  for (const file of verified) {
    const identity = bytesIdentityKey(file);
    const portablePath = portableSourcePathKey(file.path);
    const owners = booksByPortablePath.get(portablePath) ?? [];

    if (owners.length === 0) {
      const looseFiles = looseFilesByIdentity.get(identity);
      if (looseFiles) {
        looseFiles.push(file);
      } else {
        looseFilesByIdentity.set(identity, [file]);
      }
      continue;
    }

    if (owners.length === 1) {
      const owner = owners[0];
      if (owner && owner.sourceVaultPath === file.path && owner.identityKey === identity) {
        if (owner.removed) ownedRemovedFile.set(owner.bookId, file);
        continue;
      }
    }

    const removedPathClaimants = owners.filter((book) => book.removed);
    if (removedPathClaimants.length === 0) {
      continue;
    }

    const removedBooksMatchingContent = (booksByIdentity.get(identity) ?? [])
      .filter((book) => book.removed);
    recordConflict(identity, [...removedPathClaimants, ...removedBooksMatchingContent], [file]);
    for (const book of removedPathClaimants) {
      blockedBookIds.add(book.bookId);
    }
  }

  const identities = new Set<string>();
  for (const identity of booksByIdentity.keys()) {
    identities.add(identity);
  }
  for (const identity of looseFilesByIdentity.keys()) {
    identities.add(identity);
  }

  for (const identity of identities) {
    const books = booksByIdentity.get(identity) ?? [];
    const looseFiles = looseFilesByIdentity.get(identity) ?? [];
    const removedBooks = books.filter((book) => book.removed);
    const activeBooks = books.filter((book) => !book.removed);
    const exactOriginals = removedBooks.filter(book => ownedRemovedFile.has(book.bookId));
    const sample = removedBooks[0] ?? looseFiles[0];

    if (
      sample === undefined
      || sample.byteSize === undefined
      || sample.sha256 === undefined
    ) {
      continue;
    }

    const groupLooseCopies = books.length === 1 && removedBooks.length === 1 && activeBooks.length === 0;
    for (const book of exactOriginals) {
      const original = ownedRemovedFile.get(book.bookId)!;
      const paths = registeredPathFirst(book.sourceVaultPath, groupLooseCopies ? looseFiles : []);
      rows.push({
        kind: 'file',
        key: makeKey('file', original.byteSize, original.sha256, book.bookId),
        title: book.title,
        paths,
        currentWorkspaceLibraryPaths: currentWorkspaceLibraryPaths(paths, workspaceRoot),
        sha256: original.sha256,
        byteSize: original.byteSize,
        bookId: book.bookId,
      });
    }

    if (looseFiles.length > 0) {
      if (books.length === 0) {
        const paths = sortedUniquePaths(looseFiles);
        const firstPath = paths[0];
        if (firstPath !== undefined) {
          rows.push({
            kind: 'file',
            key: makeKey('file', sample.byteSize, sample.sha256),
            title: displayFileName(firstPath),
            paths,
            currentWorkspaceLibraryPaths: currentWorkspaceLibraryPaths(paths, workspaceRoot),
            sha256: sample.sha256,
            byteSize: sample.byteSize,
          });
        }
      } else if (removedBooks.length > 0) {
        const onlyRemovedBookHasExactOriginal =
          removedBooks.length === 1 && exactOriginals.length === 1;

        if (!onlyRemovedBookHasExactOriginal) {
          const book = removedBooks[0];
          if (
            books.length === 1
            && removedBooks.length === 1
            && activeBooks.length === 0
            && exactOriginals.length === 0
            && book
            && !blockedBookIds.has(book.bookId)
          ) {
            const paths = sortedUniquePaths(looseFiles);
            rows.push({
              kind: 'file',
              key: makeKey('file', sample.byteSize, sample.sha256, book.bookId),
              title: book.title,
              paths,
              currentWorkspaceLibraryPaths: currentWorkspaceLibraryPaths(paths, workspaceRoot),
              sha256: sample.sha256,
              byteSize: sample.byteSize,
              bookId: book.bookId,
              registeredOriginalMissing: true,
            });
          } else {
            recordConflict(identity, removedBooks, looseFiles);
          }
        }
      }
      continue;
    }

    const identityConflict = conflicts.get(identity);
    const hasMatchingConflictMember = !!identityConflict?.matchingBookIds.size;
    if (
      removedBooks.length > 1
      && exactOriginals.length === 0
      && !hasMatchingConflictMember
    ) {
      recordConflict(identity, removedBooks, []);
      continue;
    }

    for (const book of removedBooks) {
      if (
        ownedRemovedFile.has(book.bookId)
        || blockedBookIds.has(book.bookId)
        || (identityConflict?.matchingBookIds.has(book.bookId) ?? false)
      ) {
        continue;
      }

      rows.push({
        kind: 'missing',
        key: makeKey('missing', book.byteSize, book.sha256, book.bookId),
        title: book.title,
        paths: [],
        sha256: book.sha256,
        byteSize: book.byteSize,
        bookId: book.bookId,
      });
    }
  }

  for (const conflict of conflicts.values()) {
    const firstFile = (conflict.files.values() as Iterator<VerifiedFile, undefined>).next().value;
    const firstBook = (conflict.books.values() as Iterator<BookSnapshot, undefined>).next().value;
    const sample = firstFile ?? firstBook;
    if (
      sample === undefined
      || sample.byteSize === undefined
      || sample.sha256 === undefined
    ) {
      continue;
    }

    const paths = sortedUniquePaths([...conflict.files.values()]);
    rows.push({
      kind: 'conflict',
      key: makeKey('conflict', sample.byteSize, sample.sha256),
      title: titleForBooks([...conflict.books.values()]),
      paths,
      sha256: sample.sha256,
      byteSize: sample.byteSize,
    });
  }

  const rowOrder = { file: 0, missing: 1, conflict: 2 } as const;
  rows.sort((left, right) =>
    rowOrder[left.kind] - rowOrder[right.kind]
    || left.title.localeCompare(right.title)
    || left.key.localeCompare(right.key),
  );
  return { status: 'complete', rows, issues: [] };
}

export function countMaintenanceVaultEpubFiles<TFile extends NotImportedVaultFile>(
  vault: VaultIndex<TFile>,
  workspaceRoot: string,
): number {
  if (!validWorkspaceRoot(workspaceRoot)) {
    throw new Error('invalid-workspace-root');
  }

  const issues: NotImportedScanIssue[] = [];
  const targets = makeTargets(vault, indexVaultFiles(vault), workspaceRoot, issues);
  if (issues.length > 0) {
    throw new Error('vault-index-incomplete');
  }
  return targets.length;
}

export async function countInitialVaultImportCandidates<TFile extends NotImportedVaultFile>(
  request: Omit<NotImportedScanRequest<TFile>, 'books' | 'recordsComplete'>,
): Promise<number> {
  const result = await scanNotImportedBooks({
    ...request,
    books: [],
    recordsComplete: true,
  });

  if (result.status === 'cancelled') {
    throw new Error('initial-discovery-stale');
  }
  if (result.status !== 'complete') {
    throw new Error('vault-scan-incomplete');
  }
  if (request.signal.aborted || !request.isCurrent()) {
    throw new Error('initial-discovery-stale');
  }

  return result.rows.filter((row) => row.kind === 'file' && row.paths.length > 0).length;
}
