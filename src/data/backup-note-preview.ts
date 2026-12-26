import type { VaultAdapter } from './adapter-contracts';
import {
  createDomainError,
  errorResult,
  isDomainError,
  isSafeRelativePath,
  okResult,
  operationContextError,
  securityRejected,
  type DomainError,
  type OperationContext,
  type Result,
} from './contracts';
import { validateBackupManifest, verifyBackupPackage, type BackupPackageReader } from './backup-package';
import { BACKUP_STREAM_LIMITS } from './backup-transfer';
import { isBackupSourceId, readSelectedBackup, resolveBackupSource, verifySelectedBackup } from './backup-source';
import type { BackupPackageReport, BackupProfile } from './reader-data-contracts';
import { isBackupRoot } from './v3-paths';

export interface BackupSourceNote {
  path: string;
  kind: 'note';
  bytes: number;
  sha256: string;
}

export interface BackupSourceNoteCatalog {
  root: string;
  profile: BackupProfile;
  manifestSha256: string;
  notes: BackupSourceNote[];
}

export interface ReadBackupSourceNoteRequest {
  root: string;
  manifestSha256: string;
  path: string;
}

export interface BackupSourceNotePreview {
  path: string;
  markdown: string;
  sha256: string;
}

const MANIFEST_PATH = 'backup-manifest.json';
const decoder = new TextDecoder('utf-8', { fatal: true });

interface BackupNoteObservation {
  report: BackupPackageReport;
  current(): void;
  finish(): Promise<void>;
  checked<T>(pending: Promise<Result<T>>): Promise<T>;
}

function raise(error: DomainError): never {
  throw Object.assign(new Error(error.message ?? error.code), error);
}

function failure(context: OperationContext, cause: unknown): DomainError {
  return context.signal.aborted
    ? createDomainError('cancelled')
    : isDomainError(cause)
      ? cause
      : createDomainError('failed', { message: 'Could not read backup notes', cause });
}

function isNoteSourceRoot(root: unknown): root is string {
  return typeof root === 'string' && (isBackupRoot(root) || isBackupSourceId(root));
}

function isNotePath(path: unknown): path is string {
  const prefix = 'notes/';
  const suffix = '.md';
  return typeof path === 'string'
    && path.startsWith(prefix)
    && path.endsWith(suffix)
    && path.length > prefix.length + suffix.length
    && !path.includes('/', prefix.length)
    && !path.includes('\\')
    && !path.includes(':')
    && isSafeRelativePath(path);
}

function ownEnumerableValue(descriptor: PropertyDescriptor | undefined): unknown {
  return descriptor?.enumerable && Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ? descriptor.value
    : undefined;
}

function captureRequest(input: unknown): ReadBackupSourceNoteRequest | undefined {
  if (typeof input !== 'object' || input === null) return undefined;

  try {
    if (Array.isArray(input)) return undefined;
    const prototype: unknown = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return undefined;

    const fields = Object.getOwnPropertyDescriptors(input);
    const keys = Reflect.ownKeys(fields);
    if (keys.length !== 3 || keys.some((key) => key !== 'root' && key !== 'path' && key !== 'manifestSha256')) {
      return undefined;
    }

    const root = ownEnumerableValue(fields.root);
    const path = ownEnumerableValue(fields.path);
    const manifestSha256 = ownEnumerableValue(fields.manifestSha256);
    if (!isNoteSourceRoot(root) || !isNotePath(path)
      || typeof manifestSha256 !== 'string' || manifestSha256.length !== 64
      || !/^[0-9a-f]{64}$/.test(manifestSha256)) {
      return undefined;
    }

    return { root, path, manifestSha256 };
  } catch {
    return undefined;
  }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function manifestChanged(): DomainError {
  return createDomainError('stale', { message: 'Backup manifest changed' });
}

async function observeBackupNotes(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
): Promise<BackupNoteObservation> {
  if (!isNoteSourceRoot(root)) raise(securityRejected('Invalid backup note source'));

  const external = isBackupSourceId(root);
  const source = external ? resolveBackupSource(root) : undefined;

  function current(): void {
    if (context.signal.aborted) raise(createDomainError('cancelled'));
    if (external && (!source || resolveBackupSource(root) !== source)) {
      raise(createDomainError('stale', { message: 'Select the original backup source again' }));
    }
  }

  async function checked<T>(pending: Promise<Result<T>>): Promise<T> {
    const result = await pending;
    current();
    if (!result.ok) raise(result.error);
    return result.value;
  }

  current();
  const raw = Uint8Array.from(await checked(readSelectedBackup(vault, root, MANIFEST_PATH, context)));
  const { maxManifestBytes, maxEntries, maxMemberBytes, maxExpandedBytes } = BACKUP_STREAM_LIMITS;
  if (raw.length > maxManifestBytes) {
    raise(securityRejected('Backup manifest exceeds note-preview limits'));
  }

  let manifest: ReturnType<typeof validateBackupManifest>;
  try {
    manifest = validateBackupManifest(JSON.parse(decoder.decode(raw)));
  } catch {
    raise(securityRejected('Invalid backup note manifest'));
  }

  let expandedBytes = raw.length;
  if (!manifest || manifest.files.length + 1 > maxEntries || expandedBytes > maxExpandedBytes) {
    raise(securityRejected('Backup source exceeds note-preview limits'));
  }
  for (const file of manifest.files) {
    expandedBytes += file.bytes;
    if (file.bytes > maxMemberBytes || expandedBytes > maxExpandedBytes) {
      raise(securityRejected('Backup source exceeds note-preview limits'));
    }
  }

  const manifestSha256 = await sha256(raw);
  current();

  const canonicalReader: BackupPackageReader = {
    list: (path, operation) => vault.list(path, operation),
    async read(path, operation) {
      const bytes = Uint8Array.from(await checked(vault.read(path, operation)));
      // Verify the same manifest bytes that were used to enforce the preview limits.
      if (path === `${root}/${MANIFEST_PATH}`
        && (bytes.length !== raw.length || !bytes.every((byte, index) => byte === raw[index]))) {
        return errorResult(operation.operationId, manifestChanged());
      }
      return okResult(operation.operationId, bytes);
    },
  };

  const report = await checked(external
    ? verifySelectedBackup(vault, root, context)
    : verifyBackupPackage(canonicalReader, root, context));
  if (report.manifestSha256 !== manifestSha256) raise(manifestChanged());

  async function finish(): Promise<void> {
    const bytes = Uint8Array.from(await checked(readSelectedBackup(vault, root, MANIFEST_PATH, context)));
    if (bytes.length !== raw.length || await sha256(bytes) !== manifestSha256) raise(manifestChanged());
    current();
  }

  return { report, current, finish, checked };
}

export async function listBackupSourceNotes(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
): Promise<Result<BackupSourceNoteCatalog>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  const operation = { ...context };

  try {
    const observation = await observeBackupNotes(vault, root, operation);
    const { manifest, manifestSha256 } = observation.report;
    const notes = manifest.files
      .filter((file) => file.kind === 'note')
      .map((file) => ({ ...file, kind: 'note' as const }));
    await observation.finish();
    return okResult(operation.operationId, { root, profile: manifest.profile, manifestSha256, notes });
  } catch (cause) {
    return errorResult(operation.operationId, failure(operation, cause));
  }
}

export async function readBackupSourceNote(
  vault: VaultAdapter,
  input: ReadBackupSourceNoteRequest,
  context: OperationContext,
): Promise<Result<BackupSourceNotePreview>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  const operation = { ...context };

  try {
    const request = captureRequest(input);
    if (!request) raise(securityRejected('Invalid backup note request'));

    const observation = await observeBackupNotes(vault, request.root, operation);
    if (request.manifestSha256 !== observation.report.manifestSha256) {
      raise(createDomainError('stale', { message: 'Selected backup manifest changed' }));
    }

    const note = observation.report.manifest.files.find((file) => file.kind === 'note' && file.path === request.path);
    if (!note) raise(securityRejected('Requested note is not a manifest member'));

    const bytes = Uint8Array.from(await observation.checked(readSelectedBackup(vault, request.root, note.path, operation)));
    if (bytes.length !== note.bytes || await sha256(bytes) !== note.sha256) {
      raise(createDomainError('stale', { message: 'Selected backup note changed' }));
    }
    observation.current();

    let markdown: string;
    try {
      markdown = decoder.decode(bytes);
    } catch {
      raise(securityRejected('Backup note is not valid UTF-8'));
    }

    await observation.finish();
    return okResult(operation.operationId, { path: note.path, markdown, sha256: note.sha256 });
  } catch (cause) {
    return errorResult(operation.operationId, failure(operation, cause));
  }
}
