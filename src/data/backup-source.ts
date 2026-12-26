import { sha256Hex } from './source-bytes';
import type { VaultAdapter } from './adapter-contracts';
import {
  createDomainError,
  errorResult,
  isDomainError,
  okResult,
  operationContextError,
  securityRejected,
  type DomainError,
  type OperationContext,
  type Result,
} from './contracts';
import {
  captureBackupDirectoryPath,
  inspectBackupPackageContents,
  validateBackupManifest,
  verifyBackupDirectorySource,
  verifyBackupPackage,
  type BackupPackageReader,
} from './backup-package';
import { backupDirectoryReader, type BackupDirectoryAdapter } from './backup-directory-import';
import { archivePackageReader, BACKUP_STREAM_LIMITS, openRangeArchive } from './backup-transfer';
import type {
  BackupArchiveSource,
  BackupManifest,
  BackupPackageReport,
  VerifiedBackup,
} from './reader-data-contracts';
import type { BackupProgressObserver } from './backup-progress';
import { backupRootName, isBackupRoot } from './v3-paths';

export type BackupSourceLocation =
  | { kind: 'vault-backup'; root: string }
  | { kind: 'vault-directory'; path: string }
  | { kind: 'archive'; name: string; byteLength: number };

export interface VerifiedBackupSource {
  readonly id: string;
  readonly location: BackupSourceLocation;
  readonly report: BackupPackageReport;
  readonly manifestBytes: Uint8Array;
  read(path: string, context: OperationContext): Promise<Result<Uint8Array>>;
  verify(context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<BackupPackageReport>>;
}

const manifestName = 'backup-manifest.json';
const verifiedSources = new WeakSet<object>();
const selectedByOwner = new WeakMap<object, string>();
const selectedById = new Map<string, VerifiedBackupSource>();

export function isBackupSourceId(value: unknown): boolean {
  return typeof value === 'string' && value.length === 50 &&
    /^backup-source-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

function ownDataFields(value: unknown): Map<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return undefined;

  const descriptors = Object.getOwnPropertyDescriptors(value);
  const fields = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string') return undefined;
    const descriptor = descriptors[key];
    if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      return undefined;
    }
    fields.set(key, descriptor.value);
  }
  return fields;
}

export function captureBackupSourceLocation(value: unknown): BackupSourceLocation | undefined {
  const fields = ownDataFields(value);
  if (!fields) return undefined;
  const kind = fields.get('kind');
  switch (kind) {
    case 'vault-backup': {
      const root = fields.get('root');
      if (fields.size === 2 && typeof root === 'string' && isBackupRoot(root)) {
        return { kind, root };
      }
      break;
    }
    case 'vault-directory': {
      const path = fields.get('path');
      if (fields.size === 2 && typeof path === 'string' && captureBackupDirectoryPath(path) === path) {
        return { kind, path };
      }
      break;
    }
    case 'archive': {
      const name = fields.get('name');
      const byteLength = fields.get('byteLength');
      if (fields.size === 3 && typeof name === 'string' && name.length >= 1 &&
          name.length <= 512 && !/[\p{Cc}\p{Cf}]/u.test(name) &&
          typeof byteLength === 'number' && Number.isSafeInteger(byteLength) &&
          byteLength >= 22 && byteLength <= BACKUP_STREAM_LIMITS.maxArchiveBytes) {
        return { kind, name, byteLength };
      }
      break;
    }
  }
  return undefined;
}

export function captureBackupSourceRequest(value: unknown): { root: string; manifestSha256: string } | undefined {
  try {
    const fields = ownDataFields(value);
    if (!fields || fields.size !== 2) return undefined;
    const root = fields.get('root');
    const manifestSha256 = fields.get('manifestSha256');
    if (typeof root !== 'string' || !isBackupSourceId(root) ||
        typeof manifestSha256 !== 'string' || manifestSha256.length !== 64 ||
        !/^[0-9a-f]{64}$/.test(manifestSha256)) return undefined;
    return { root, manifestSha256 };
  } catch {
    return undefined;
  }
}

export function isVerifiedBackupSource(value: unknown): value is VerifiedBackupSource {
  return typeof value === 'object' && value !== null && verifiedSources.has(value);
}

class BackupSourceError extends Error {
  constructor(readonly domainError: DomainError) {
    super(domainError.message ?? domainError.code);
  }
}

function reject(error: DomainError): never {
  throw new BackupSourceError(error);
}

function mapError(cause: unknown): DomainError {
  if (cause instanceof BackupSourceError) return cause.domainError;
  if (isDomainError(cause)) return cause;
  return createDomainError('failed', { message: 'Could not verify selected backup source', cause });
}

function unwrap<T>(result: Result<T>): T {
  if (result.ok === false) reject(result.error);
  return result.value;
}

function conflict(message: string): never {
  return reject(createDomainError('conflict', { message }));
}

function checkCancelled(context: OperationContext): void {
  if (context.signal.aborted) reject(createDomainError('cancelled'));
}

function checkLimits(manifest: BackupManifest, manifestSize: number): void {
  const { maxManifestBytes, maxEntries, maxMemberBytes, maxExpandedBytes } = BACKUP_STREAM_LIMITS;
  const rejectLimit = () => reject(securityRejected('Selected source exceeds backup limits'));
  if (manifestSize > maxManifestBytes || manifest.files.length + 1 > maxEntries ||
      manifestSize > maxExpandedBytes) rejectLimit();

  let expanded = manifestSize;
  for (const member of manifest.files) {
    expanded += member.bytes;
    if (member.bytes > maxMemberBytes || expanded > maxExpandedBytes) rejectLimit();
  }
}

async function openBackupSource(
  reader: BackupPackageReader,
  namespace: string,
  location: BackupSourceLocation,
  unchanged: (context: OperationContext) => Promise<void>,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<VerifiedBackupSource> {
  const id = `backup-source-${crypto.randomUUID().toLowerCase()}`;
  const prefix = `${namespace}/`;
  const manifestPath = `${prefix}${manifestName}`;
  const original = Uint8Array.from(unwrap(await reader.read(manifestPath, context)));
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const manifest = validateBackupManifest(JSON.parse(decoder.decode(original)));
  if (!manifest) reject(securityRejected('Invalid selected backup manifest'));
  checkLimits(manifest, original.byteLength);

  const manifestSha256 = await sha256Hex(original);
  const evidence = new Map<string, { bytes: number; sha256: string }>();
  for (const { path, bytes, sha256 } of manifest.files) evidence.set(path, { bytes, sha256 });
  evidence.set(manifestName, { bytes: original.byteLength, sha256: manifestSha256 });

  // Let the verifier observe the full listing, but never read an undeclared entry.
  const boundedReader: BackupPackageReader = {
    list: (...args) => reader.list(...args),
    async read(fullPath, operation) {
      try {
        const expected = fullPath.startsWith(prefix) ? evidence.get(fullPath.slice(prefix.length)) : undefined;
        if (!expected) reject(securityRejected('Source read is not manifest-authorized'));
        const bytes = Uint8Array.from(unwrap(await reader.read(fullPath, operation)));
        if (bytes.byteLength !== expected.bytes ||
            (fullPath === manifestPath && !bytes.every((byte, index) => byte === original[index]))) {
          conflict('Selected source member or manifest changed');
        }
        return okResult(operation.operationId, bytes);
      } catch (cause) {
        return errorResult(operation.operationId, mapError(cause));
      }
    },
  };

  async function verify(operation: OperationContext, progress?: BackupProgressObserver): Promise<Result<BackupPackageReport>> {
    const invalid = operationContextError(operation);
    if (invalid) return errorResult(operation?.operationId, invalid);
    try {
      await unchanged(operation);
      const bytes = Uint8Array.from(unwrap(await boundedReader.read(manifestPath, operation)));
      if ((await sha256Hex(bytes)) !== manifestSha256) conflict('Selected backup manifest changed');
      const report = unwrap(await verifyBackupDirectorySource(boundedReader, namespace, operation, progress));
      if (report.manifestSha256 !== manifestSha256) conflict('Selected backup source changed; select it again');
      await unchanged(operation);
      return okResult(operation.operationId, { ...report, root: id });
    } catch (cause) {
      return errorResult(operation.operationId, mapError(cause));
    }
  }

  async function read(path: string, operation: OperationContext): Promise<Result<Uint8Array>> {
    const invalid = operationContextError(operation);
    if (invalid) return errorResult(operation?.operationId, invalid);
    try {
      const expected = evidence.get(path);
      if (!expected) reject(securityRejected('Source read is not manifest-authorized'));
      await unchanged(operation);
      const bytes = Uint8Array.from(unwrap(await boundedReader.read(`${prefix}${path}`, operation)));
      if (bytes.byteLength !== expected.bytes || (await sha256Hex(bytes)) !== expected.sha256) {
        conflict('Selected backup source member changed');
      }
      checkCancelled(operation);
      return okResult(operation.operationId, bytes);
    } catch (cause) {
      return errorResult(operation.operationId, mapError(cause));
    }
  }

  const report = unwrap(await verify(context, onProgress));
  const source: VerifiedBackupSource = Object.freeze({
    id,
    location: Object.freeze({ ...location }),
    get report() { return structuredClone(report); },
    get manifestBytes() { return original.slice(); },
    verify,
    read,
  });
  verifiedSources.add(source);
  return source;
}

const noChangeCheck = async (): Promise<void> => undefined;

export async function openBackupArchiveSource(
  source: BackupArchiveSource,
  name: string,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<VerifiedBackupSource>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  try {
    const location = captureBackupSourceLocation({ kind: 'archive', name, byteLength: source?.size });
    if (!location) reject(securityRejected('Invalid archive source location'));

    const namespace = 'selected-archive';
    const archive = await openRangeArchive(source, context);
    return okResult(context.operationId, await openBackupSource(
      archivePackageReader(archive, namespace), namespace, location,
      operation => archive.unchanged(operation), context, onProgress,
    ));
  } catch (cause) {
    return errorResult(context.operationId, mapError(cause));
  }
}

export async function openBackupDirectorySource(
  adapter: BackupDirectoryAdapter,
  path: string,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<VerifiedBackupSource>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  try {
    if (captureBackupDirectoryPath(path) !== path) {
      reject(securityRejected('Invalid selected backup directory'));
    }
    return okResult(context.operationId, await openBackupSource(
      backupDirectoryReader(adapter, path), path, { kind: 'vault-directory', path },
      noChangeCheck, context, onProgress,
    ));
  } catch (cause) {
    return errorResult(context.operationId, mapError(cause));
  }
}

export async function openBackupVaultSource(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<VerifiedBackupSource>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  try {
    if (typeof root !== 'string' || !isBackupRoot(root)) reject(securityRejected('Invalid selected Vault backup root'));
    return okResult(context.operationId, await openBackupSource(
      vault, root, { kind: 'vault-backup', root }, noChangeCheck, context, onProgress,
    ));
  } catch (cause) {
    return errorResult(context.operationId, mapError(cause));
  }
}

export function holdBackupSource(owner: object, source: VerifiedBackupSource): void {
  if (!isVerifiedBackupSource(source)) reject(securityRejected('Only a verified live backup source may be selected'));
  const previous = selectedByOwner.get(owner);
  if (previous === undefined && selectedById.size >= 16) {
    reject(securityRejected('Too many selected backup sources'));
  }
  if (previous !== undefined) selectedById.delete(previous);
  selectedByOwner.set(owner, source.id);
  selectedById.set(source.id, source);
}

export function resolveBackupSource(id: string, owner?: object): VerifiedBackupSource | undefined {
  if (owner && selectedByOwner.get(owner) !== id) return undefined;
  return selectedById.get(id);
}

export function releaseBackupSource(owner: object): void {
  const id = selectedByOwner.get(owner);
  // Releasing an owner removes the shared ID, even if another owner still names it.
  if (id !== undefined) selectedById.delete(id);
  selectedByOwner.delete(owner);
}

function staleSourceError(): DomainError {
  return createDomainError('stale', { message: 'Select the original backup source again after restart' });
}

export async function verifySelectedBackup(
  vault: VaultAdapter,
  root: string,
  context: OperationContext,
): Promise<Result<BackupPackageReport>> {
  const source = resolveBackupSource(root);
  if (source) return source.verify(context);
  if (isBackupSourceId(root)) return errorResult(context.operationId, staleSourceError());
  return verifyBackupPackage(vault, root, context);
}

export async function readSelectedBackup(
  vault: VaultAdapter,
  root: string,
  path: string,
  context: OperationContext,
): Promise<Result<Uint8Array>> {
  const source = resolveBackupSource(root);
  if (source) return source.read(path, context);
  if (isBackupSourceId(root)) return errorResult(context.operationId, staleSourceError());
  return vault.read(`${root}/${path}`, context);
}

function ancestorPaths(manifest: BackupManifest): string[] {
  const depths = new Map<string, number>();
  for (const { path } of manifest.files) {
    let depth = 1;
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      depths.set(path.slice(0, slash), depth++);
    }
  }
  return [...depths.entries()]
    .sort(([left, leftDepth], [right, rightDepth]) => leftDepth - rightDepth || left.localeCompare(right))
    .map(([path]) => path);
}

export async function retainBackupSource(
  vault: VaultAdapter,
  source: VerifiedBackupSource,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<VerifiedBackup>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);

  async function checked<T>(pending: Promise<Result<T>>): Promise<T> {
    // Preserve provider errors even if cancellation is observed when the call settles.
    const value = unwrap(await pending);
    checkCancelled(context);
    return value;
  }

  let root: string | undefined;
  let dispatched = false;
  try {
    if (!isVerifiedBackupSource(source)) reject(securityRejected('Invalid selected backup source capability'));
    const selected = await checked(source.verify(context, onProgress));
    const destination = backupRootName(crypto.randomUUID(), new Date().toISOString());
    if (!destination || await checked(vault.exists(destination, context))) {
      conflict('Backup retention root is occupied');
    }

    root = destination;
    dispatched = true;
    await checked(vault.mkdir(destination, context));
    for (const directory of ancestorPaths(selected.manifest)) {
      await checked(vault.mkdir(`${destination}/${directory}`, context));
    }
    for (const { path } of selected.manifest.files) {
      await checked(vault.create(`${destination}/${path}`, await checked(source.read(path, context)), context));
    }

    await checked(inspectBackupPackageContents(vault, destination, selected.manifest, context, onProgress));
    const rechecked = await checked(source.verify(context, onProgress));
    if (rechecked.manifestSha256 !== selected.manifestSha256 ||
        rechecked.inventory.observationDigest !== selected.inventory.observationDigest) {
      conflict('Selected source changed during retention');
    }

    let written: Awaited<ReturnType<VaultAdapter['create']>> | { cause: unknown };
    try {
      written = await vault.create(`${destination}/${manifestName}`, await checked(source.read(manifestName, context)), context);
    } catch (cause) {
      written = { cause };
    }

    // A write can take effect despite a failure result or cancellation. Verify without replaying it.
    const settlement = { ...context, signal: new AbortController().signal };
    const settled = await verifyBackupPackage(vault, destination, settlement, onProgress);
    if (settled.ok === false || settled.value.manifestSha256 !== selected.manifestSha256) {
      reject(createDomainError('partial', {
        message: 'Backup retention could not be confirmed',
        cause: { written, settled },
      }));
    }
    return okResult(context.operationId, settled.value);
  } catch (cause) {
    const error = mapError(cause);
    if (!dispatched) return errorResult(context.operationId, error);
    return errorResult(context.operationId, createDomainError('partial', {
      message: 'Backup retention was not confirmed; new artifacts were retained',
      cause: { root, error },
    }));
  }
}
