import type { DataAdapter } from 'obsidian';
import type { VaultAdapter, VaultEntry } from './adapter-contracts';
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
  verifyBackupDirectorySource,
  verifyBackupPackage,
  type BackupPackageReader,
} from './backup-package';
import { emitBackupProgress, type BackupProgressObserver } from './backup-progress';
import type { VerifiedBackup } from './reader-data-contracts';
import { backupRootName } from './v3-paths';

export type BackupDirectoryAdapter = Pick<DataAdapter, 'stat' | 'list' | 'readBinary'>;

const MANIFEST_NAME = 'backup-manifest.json';
const MANIFEST_LIMIT = 2 * 1024 * 1024;
const MEMBER_LIMIT = 32 * 1024 * 1024;

class ReturnedDomainError extends Error {
  constructor(readonly error: DomainError) { super(error.message ?? error.code); }
}

function failure(cause: unknown): DomainError {
  if (cause instanceof ReturnedDomainError) return cause.error;
  if (isDomainError(cause)) return cause;
  return createDomainError('failed', { message: 'Backup folder could not be imported; original files were retained', cause });
}

function stop(context: OperationContext): void {
  if (context.signal.aborted) throw new ReturnedDomainError(createDomainError('cancelled'));
}

async function checked<T>(pending: Promise<Result<T>>, context: OperationContext): Promise<T> {
  const result = await pending;
  stop(context);
  if (!result.ok) throw new ReturnedDomainError(result.error);
  return result.value;
}

function conflict(message: string): ReturnedDomainError {
  return new ReturnedDomainError(createDomainError('conflict', { message }));
}

function listedEntry(directory: string, child: unknown, kind: VaultEntry['kind']): VaultEntry {
  const leaf = typeof child === 'string' && child.startsWith(`${directory}/`) ? child.slice(directory.length + 1) : '';
  if (!leaf || leaf === '.' || leaf === '..' || /[/\\:\p{Cc}\p{Cf}]/u.test(leaf)) {
    throw new ReturnedDomainError(securityRejected('Backup folder listing escaped the selected directory'));
  }
  return { path: child as string, kind };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Package verification supplies relative paths; this reader scopes the resulting physical calls. */
export function backupDirectoryReader(adapter: BackupDirectoryAdapter, root: string): BackupPackageReader {
  const prefix = `${root}/`;
  const manifestPath = `${prefix}${MANIFEST_NAME}`;
  return {
    async list(path, context) {
      try {
        stop(context);
        if (path !== root && !path.startsWith(prefix)) {
          throw new ReturnedDomainError(securityRejected('Backup folder read escaped the selected path'));
        }
        const stat = await adapter.stat(path);
        stop(context);
        if (stat?.type !== 'folder') {
          throw new ReturnedDomainError(securityRejected('Backup folder is missing or is not a directory'));
        }
        const listing = await adapter.list(path);
        stop(context);
        if (!Array.isArray(listing?.files) || !Array.isArray(listing?.folders)) {
          throw new ReturnedDomainError(securityRejected('Backup folder listing is invalid'));
        }
        const entries: VaultEntry[] = [];
        const { files, folders } = listing;
        for (const child of files) entries.push(listedEntry(path, child, 'file'));
        for (const child of folders) entries.push(listedEntry(path, child, 'folder'));
        return okResult(context.operationId, entries);
      } catch (cause) {
        return errorResult(context.operationId, failure(cause));
      }
    },
    async read(path, context) {
      try {
        stop(context);
        if (path === root || !path.startsWith(prefix)) {
          throw new ReturnedDomainError(securityRejected('Backup member read escaped the selected path'));
        }
        const stat = await adapter.stat(path);
        stop(context);
        if (stat?.type !== 'file' || !Number.isSafeInteger(stat.size) || stat.size < 0) {
          throw new ReturnedDomainError(securityRejected('Backup member is missing or is not an ordinary file'));
        }
        if (stat.size > (path === manifestPath ? MANIFEST_LIMIT : MEMBER_LIMIT)) {
          throw new ReturnedDomainError(securityRejected('Backup folder member exceeds the size limit'));
        }
        const input = await adapter.readBinary(path);
        stop(context);
        const bytes = Uint8Array.from(new Uint8Array(input));
        if (bytes.length !== stat.size) throw conflict('Backup folder member changed while reading');
        return okResult(context.operationId, bytes);
      } catch (cause) {
        return errorResult(context.operationId, failure(cause));
      }
    },
  };
}

function requiredDirectories(files: readonly { path: string }[]): string[] {
  const depths = new Map<string, number>();
  for (const { path } of files) {
    const parts = path.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = i === 0 ? parts[i] : `${prefix}/${parts[i]}`;
      depths.set(prefix, i + 1);
    }
  }
  return [...depths].sort(([a, aDepth], [b, bDepth]) => aDepth - bDepth || a.localeCompare(b)).map(([path]) => path);
}

export async function importBackupDirectory(
  dependencies: { vault: VaultAdapter; sourceAdapter: BackupDirectoryAdapter; newImportId?: () => string; now?: () => string },
  inputPath: string,
  context: OperationContext,
  onProgress?: BackupProgressObserver,
): Promise<Result<VerifiedBackup>> {
  const invalidContext = operationContextError(context);
  if (invalidContext) return errorResult(context?.operationId, invalidContext);
  const path = captureBackupDirectoryPath(inputPath);
  if (!path) return errorResult(context.operationId, securityRejected(
    'Choose a backup folder path relative to this Vault, outside active or recovery data',
  ));
  const ctx = { ...context };
  const { vault, sourceAdapter, newImportId, now } = { ...dependencies };
  let root: string | undefined;
  let dispatched = false;
  try {
    stop(ctx);
    const reader = backupDirectoryReader(sourceAdapter, path);
    const report = await checked(verifyBackupDirectorySource(reader, path, ctx, onProgress), ctx);
    const { manifest, manifestSha256 } = report;
    const files = manifest.files;
    const rawManifest = await checked(reader.read(`${path}/${MANIFEST_NAME}`, ctx), ctx);
    if (await sha256(rawManifest) !== manifestSha256) throw conflict('Backup folder manifest changed before copying');

    root = backupRootName((newImportId ?? (() => crypto.randomUUID()))(), (now ?? (() => new Date().toISOString()))());
    if (!root) throw new ReturnedDomainError(securityRejected('Invalid backup import identity'));
    if (await checked(vault.exists(root, ctx), ctx)) throw conflict('Backup import destination already exists; it was not reused');
    stop(ctx);
    dispatched = true;
    await checked(vault.mkdir(root, ctx), ctx);
    for (const directory of requiredDirectories(files)) await checked(vault.mkdir(`${root}/${directory}`, ctx), ctx);

    const total = files.length;
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    let completed = 0, bytes = 0;
    emitBackupProgress(onProgress, { phase: 'copying', completed, total, bytes, totalBytes });
    for (const member of files) {
      const source = await checked(reader.read(`${path}/${member.path}`, ctx), ctx);
      if (source.length !== member.bytes || await sha256(source) !== member.sha256) throw conflict('Backup folder member changed before copying');
      const target = `${root}/${member.path}`;
      stop(ctx);
      await checked(vault.create(target, source, ctx), ctx);
      const readback = await checked(vault.read(target, ctx), ctx);
      if (readback.length !== member.bytes || await sha256(readback) !== member.sha256) throw conflict('Imported backup member readback changed');
      completed++;
      bytes += member.bytes;
      emitBackupProgress(onProgress, { phase: 'copying', completed, total, bytes, totalBytes });
    }

    const reverified = await checked(verifyBackupDirectorySource(reader, path, ctx, onProgress), ctx);
    if (reverified.manifestSha256 !== manifestSha256 || reverified.inventory.observationDigest !== report.inventory.observationDigest) {
      throw conflict('Backup folder changed during import');
    }
    await checked(inspectBackupPackageContents(vault, root, manifest, ctx, onProgress), ctx);
    stop(ctx);
    let written: unknown;
    try { written = await vault.create(`${root}/${MANIFEST_NAME}`, rawManifest, ctx); }
    catch (cause) { written = { cause }; }

    // A failed or cancelled write can still have committed. Confirm without replaying it.
    const settlement = { ...ctx, signal: new AbortController().signal };
    const verified = await verifyBackupPackage(vault, root, settlement, onProgress);
    if (!verified.ok || verified.value.manifestSha256 !== manifestSha256) {
      throw new ReturnedDomainError(createDomainError('partial', {
        message: 'Imported backup folder could not be independently confirmed', cause: { written, verified },
      }));
    }
    return okResult(ctx.operationId, verified.value);
  } catch (cause) {
    const error = failure(cause);
    if (dispatched && root) return errorResult(ctx.operationId, createDomainError('partial', {
      message: 'Backup folder import was not confirmed; the new copy and original folder were retained',
      cause: { kind: 'backup-directory-import-interrupted', root, error },
    }));
    return errorResult(ctx.operationId, error);
  }
}
