import type { VaultAdapter } from './adapter-contracts';
import { captureBackupInventoryRequest } from './backup-inventory';
import { inspectBackupPackageContents, validateBackupManifest, verifyBackupPackage } from './backup-package';
import { emitBackupProgress, type BackupProgressObserver } from './backup-progress';
import {
  createDomainError, errorResult, okResult, operationContextError, securityRejected,
  type DomainError, type OperationContext, type Result,
} from './contracts';
import type { BackupInventory, BackupInventoryRequest, BackupManifest, CreatedBackup } from './reader-data-contracts';
import { backupRootName, workspacePaths } from './v3-paths';

export interface CapturedBackup {
  root: string;
  request: BackupInventoryRequest;
  manifest: BackupManifest;
}

interface BackupGenerationDependencies {
  vault: VaultAdapter;
  inspect(request: BackupInventoryRequest, context: OperationContext): Promise<Result<BackupInventory>>;
  newBackupId?: () => string;
  now?: () => string;
  onProgress?: BackupProgressObserver;
}

class BackupOperationError extends Error {
  constructor(readonly error: DomainError) { super(error.message ?? error.code); }
}

function raise(error: DomainError): never { throw new BackupOperationError(error); }

function stop(context: OperationContext): void {
  if (context.signal.aborted) raise(createDomainError('cancelled'));
}

async function checked<T>(pending: Promise<Result<T>>, context: OperationContext): Promise<T> {
  const result = await pending;
  stop(context);
  if (!result.ok) raise(result.error);
  return result.value;
}

function conflict(message: string): never { return raise(createDomainError('conflict', { message })); }

function operationFailure(cause: unknown): DomainError {
  return cause instanceof BackupOperationError
    ? cause.error
    : createDomainError('failed', { message: 'backup package operation failed', cause });
}

function retainedFailure(root: string, phase: 'capture' | 'verification' | 'manifest', cause: unknown): DomainError {
  return createDomainError('partial', {
    message: 'Backup was not confirmed; inspect the retained new folder before discarding it',
    userAction: 'repair',
    cause: { kind: 'backup-generation-interrupted', root, phase, error: operationFailure(cause) },
  });
}

function inventoryMatchesRequest(inventory: BackupInventory, request: BackupInventoryRequest): boolean {
  return inventory.profile === request.profile && inventory.bookId === request.bookId
    && inventory.canPackage === !inventory.issues.some(issue => issue.severity === 'error');
}

export function planBackupOutput(inventory: BackupInventory, request: BackupInventoryRequest,
  identity: Pick<BackupGenerationDependencies, 'newBackupId' | 'now'>, context: OperationContext): Result<CapturedBackup> {
  if (!inventoryMatchesRequest(inventory, request)) {
    return errorResult(context.operationId, securityRejected('backup inventory does not match the requested scope or eligibility'));
  }
  if (!inventory.canPackage) {
    return errorResult(context.operationId, securityRejected('backup range is not eligible for packaging', { inventory }));
  }
  const backupId = (identity.newBackupId ?? (() => crypto.randomUUID()))();
  const createdAt = (identity.now ?? (() => new Date().toISOString()))();
  const root = backupRootName(backupId, createdAt);
  const manifest = validateBackupManifest({
    format: 'ob-ebook-backup', formatVersion: 1, backupId, createdAt, workspaceId: inventory.workspaceId,
    profile: request.profile, dataModel: 'ob-ebook-v3', sourceIncluded: request.profile === 'full', files: structuredClone(inventory.files),
  });
  if (!root || !manifest) return errorResult(context.operationId, securityRejected('invalid backup package identity or inventory'));
  return okResult(context.operationId, { root, request, manifest });
}

export function backupOutputStillMatches(before: BackupInventory, after: BackupInventory, request: BackupInventoryRequest): boolean {
  return inventoryMatchesRequest(after, request) && after.canPackage && after.workspaceId === before.workspaceId
    && after.observationDigest === before.observationDigest;
}

function memberDirectories(files: BackupManifest['files']): string[] {
  const directories = new Set<string>();
  for (const { path } of files) {
    let end = path.lastIndexOf('/');
    while (end > 0) {
      directories.add(path.slice(0, end));
      end = path.lastIndexOf('/', end - 1);
    }
  }
  return [...directories].sort((left, right) =>
    left.split('/').length - right.split('/').length || (left < right ? -1 : left > right ? 1 : 0));
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The caller owns maintenance admission while we observe and copy the live scope. */
export async function captureBackupPackage(dependencies: BackupGenerationDependencies, request: BackupInventoryRequest,
  context: OperationContext): Promise<Result<CapturedBackup>> {
  const paths = workspacePaths(dependencies.vault);
  const invalidContext = operationContextError(context);
  if (invalidContext) return errorResult(context?.operationId, invalidContext);
  const scope = captureBackupInventoryRequest(request);
  const ctx = { ...context };
  if (!scope || (ctx.bookId !== undefined && ctx.bookId !== scope.bookId)) {
    return errorResult(ctx.operationId, securityRejected('invalid backup generation scope'));
  }
  const observer = dependencies.onProgress;
  let dispatchedRoot: string | undefined;
  try {
    stop(ctx);
    emitBackupProgress(observer, { phase: 'checking' });
    const before = await checked(dependencies.inspect(scope, ctx), ctx);
    const planned = planBackupOutput(before, scope, dependencies, ctx);
    if (!planned.ok) return planned;
    const { root, manifest } = planned.value;
    if (await checked(dependencies.vault.exists(root, ctx), ctx)) conflict('backup destination already exists; it was not reused');
    dispatchedRoot = root;
    await checked(dependencies.vault.mkdir(root, ctx), ctx);
    for (const directory of memberDirectories(manifest.files)) await checked(dependencies.vault.mkdir(`${root}/${directory}`, ctx), ctx);

    const total = manifest.files.length;
    const totalBytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    let completed = 0, bytes = 0;
    emitBackupProgress(observer, { phase: 'copying', completed, total, bytes, totalBytes });
    for (const file of manifest.files) {
      const source = `${paths.V3_ROOT}/${file.path}`;
      const target = `${root}/${file.path}`;
      const invalid = paths.validateV3PhysicalPath(source) ?? paths.validateV3PhysicalPath(target);
      if (invalid) raise(invalid);
      const member = Uint8Array.from(await checked(dependencies.vault.read(source, ctx), ctx));
      if (member.length !== file.bytes || await sha256(member) !== file.sha256) conflict('live backup member changed before copying');
      stop(ctx);
      await checked(dependencies.vault.create(target, member, ctx), ctx);
      const readback = await checked(dependencies.vault.read(target, ctx), ctx);
      if (readback.length !== file.bytes || await sha256(readback) !== file.sha256) conflict('backup member readback changed');
      completed++;
      bytes += file.bytes;
      emitBackupProgress(observer, { phase: 'copying', completed, total, bytes, totalBytes });
    }

    emitBackupProgress(observer, { phase: 'checking-source' });
    const after = await checked(dependencies.inspect(scope, ctx), ctx);
    if (!backupOutputStillMatches(before, after, scope)) conflict('workspace or retained evidence changed during backup capture');
    return okResult(ctx.operationId, { root, request: scope, manifest });
  } catch (cause) {
    return errorResult(ctx.operationId, dispatchedRoot === undefined ? operationFailure(cause) : retainedFailure(dispatchedRoot, 'capture', cause));
  }
}

/** No live-root reads in publication; the manifest is created last. */
export async function publishBackupPackage(vault: VaultAdapter, captured: CapturedBackup, context: OperationContext,
  onProgress?: BackupProgressObserver): Promise<Result<CreatedBackup>> {
  const ctx = { ...context };
  let dispatched = false;
  try {
    const checkedContents = await checked(inspectBackupPackageContents(vault, captured.root, captured.manifest, ctx, onProgress), ctx);
    if (!checkedContents.canPackage) raise(securityRejected('captured backup contents are not eligible', { inventory: checkedContents }));
    const bytes = new TextEncoder().encode(JSON.stringify(captured.manifest, null, 2));
    stop(ctx);
    dispatched = true;
    emitBackupProgress(onProgress, { phase: 'settling' });
    let written: unknown;
    try { written = await vault.create(`${captured.root}/backup-manifest.json`, bytes, ctx); }
    catch (cause) { written = { cause }; }

    // The write may have persisted despite cancellation or an adapter error.
    const verified = await verifyBackupPackage(vault, captured.root, { ...ctx, bookId: undefined, signal: new AbortController().signal }, onProgress);
    if (!verified.ok) raise(createDomainError('partial', {
      message: 'backup publication could not be independently verified', cause: { written, verified },
    }));
    if (verified.value.manifestSha256 !== await sha256(bytes)) conflict('backup manifest readback does not match the generated package');
    return okResult<CreatedBackup>(ctx.operationId, {
      ...verified.value, kind: 'backup-created', ...(captured.request.bookId ? { bookId: captured.request.bookId } : {}),
    });
  } catch (cause) {
    return errorResult(ctx.operationId, retainedFailure(captured.root, dispatched ? 'manifest' : 'verification', cause));
  }
}
