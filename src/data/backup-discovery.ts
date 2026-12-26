import type { VaultAdapter, VaultEntry } from './adapter-contracts';
import { createDomainError, errorResult, isResult, okResult, operationContextError, securityRejected, unsupported } from './contracts';
import type { DomainError, OperationContext, Result } from './contracts';
import { validateBackupManifest } from './backup-package';
import type { BackupManifest } from './reader-data-contracts';
import { isBackupRoot, isRestoreStageRoot } from './v3-paths';

export type BackupChoice = {
  root: string;
  kind: 'backup' | 'restore';
  status: 'unverified' | 'incomplete' | 'invalid';
  manifest?: BackupManifest;
  message?: string;
};

export const BACKUP_DISCOVERY_LIMIT = 200;

type CapturedRoot = Pick<VaultEntry, 'path' | 'kind'>;
const descriptorError = 'invalid backup root descriptor';

function isEnumerableData(descriptor: PropertyDescriptor | undefined): descriptor is PropertyDescriptor {
  return descriptor?.enumerable === true && Object.prototype.hasOwnProperty.call(descriptor, 'value');
}

function isNonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function captureRootListing(listing: unknown, operationId: string): Result<readonly CapturedRoot[]> {
  const reject = (message: string): Result<readonly CapturedRoot[]> => errorResult(operationId, securityRejected(message));
  if (!Array.isArray(listing) || Object.getPrototypeOf(listing) !== Array.prototype) {
    return reject('invalid backup root listing');
  }
  const length: unknown = Object.getOwnPropertyDescriptor(listing, 'length')?.value;
  if (!isNonnegativeSafeInteger(length)) return reject('invalid backup root listing length');
  if (length > BACKUP_DISCOVERY_LIMIT) {
    return errorResult(operationId, createDomainError('partial', {
      message: 'Backup discovery exceeded 200 roots; use an exact folder path instead. No package metadata was inspected.',
      cause: { kind: 'backup-discovery-truncated', limit: BACKUP_DISCOVERY_LIMIT, total: length, inspected: 0 },
    }));
  }

  const slots = Object.getOwnPropertyDescriptors(listing);
  if (Reflect.ownKeys(slots).length !== length + 1) return reject('invalid backup root listing descriptors');
  const roots: CapturedRoot[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < length; index++) {
    const slot = slots[String(index)];
    const entry: unknown = isEnumerableData(slot) ? slot.value : undefined;
    if (typeof entry !== 'object' || entry === null) return reject(descriptorError);
    const prototype: unknown = Object.getPrototypeOf(entry);
    if (prototype !== null && prototype !== Object.prototype) return reject(descriptorError);
    const properties = Object.getOwnPropertyDescriptors(entry);
    let path: unknown;
    let kind: unknown;
    let invalidMetadata = false;
    for (const field of Reflect.ownKeys(properties)) {
      if (field !== 'path' && field !== 'kind' && field !== 'size' && field !== 'modifiedAt') return reject(descriptorError);
      const property = properties[field];
      if (!isEnumerableData(property)) return reject(descriptorError);
      const value: unknown = property.value;
      if (field === 'path') path = value;
      else if (field === 'kind') kind = value;
      else if (!isNonnegativeSafeInteger(value)) invalidMetadata = true;
    }
    if (!properties.path || !properties.kind) return reject(descriptorError);
    if ((!isBackupRoot(path) && !isRestoreStageRoot(path)) || (kind !== 'folder' && kind !== 'file')) {
      return reject('backup discovery returned an unauthorized path or kind');
    }
    if (invalidMetadata) return reject('invalid backup root metadata');
    const portablePath = path.toLowerCase();
    if (seen.has(portablePath)) return reject('duplicate or portable-colliding backup root');
    seen.add(portablePath);
    roots.push({ path, kind });
  }
  return okResult(operationId, roots);
}

class RejectedDiscovery extends Error {
  constructor(readonly error: DomainError) { super(error.message ?? error.code); }
}

/** All candidate paths are captured before opening even the first metadata file. */
export async function discoverBackupPackages(
  vault: VaultAdapter,
  context: OperationContext,
): Promise<Result<readonly BackupChoice[]>> {
  const invalidContext = operationContextError(context);
  if (invalidContext) return errorResult(context?.operationId, invalidContext);
  const captured = { ...context };
  const { operationId, generation, bookId, signal } = captured;
  const stop = (): void => {
    if (signal.aborted) throw new RejectedDiscovery(createDomainError('cancelled'));
  };
  const callProvider = async (invoke: (request: OperationContext) => Promise<unknown>): Promise<Result<unknown>> => {
    stop();
    const request = { ...captured };
    const result: unknown = await invoke(request);
    stop();
    if (request.operationId !== operationId || request.generation !== generation ||
        request.bookId !== bookId || request.signal !== signal ||
        !isResult(result) || result.operationId !== operationId) {
      throw new RejectedDiscovery(securityRejected('invalid backup discovery provider context or result'));
    }
    return result;
  };

  try {
    stop();
    const listBackupRoots = vault.listBackupRoots?.bind(vault);
    if (typeof listBackupRoots !== 'function') {
      throw new RejectedDiscovery(unsupported('Backup folder discovery is unavailable; use an exact folder path instead'));
    }
    const listing = await callProvider(request => listBackupRoots(request));
    if (!listing.ok) throw new RejectedDiscovery(listing.error);
    const roots = captureRootListing(listing.value, operationId);
    if (!roots.ok) throw new RejectedDiscovery(roots.error);

    const choices: BackupChoice[] = [];
    for (const { path, kind } of roots.value) {
      stop();
      const choice: BackupChoice = { root: path, kind: isBackupRoot(path) ? 'backup' : 'restore', status: 'invalid' };
      choices.push(choice);
      if (kind !== 'folder') {
        choice.message = 'Package root is not a folder';
        continue;
      }

      const result = await callProvider(request => vault.read(`${path}/backup-manifest.json`, request));
      if (!result.ok) {
        if (result.error.code !== 'missing') throw new RejectedDiscovery(result.error);
        choice.status = 'incomplete';
        choice.message = 'Package manifest is missing; folder was not adopted';
        continue;
      }
      const bytes = result.value;
      if (!(bytes instanceof Uint8Array)) {
        throw new RejectedDiscovery(securityRejected('invalid backup discovery byte provider'));
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        choice.message = 'Package manifest is not valid UTF-8 JSON';
        continue;
      }
      const manifest = validateBackupManifest(parsed);
      if (manifest === undefined) {
        choice.message = 'Package manifest does not match the backup schema';
      } else if (choice.kind === 'restore' && manifest.profile === 'knowledge') {
        choice.message = 'Knowledge profile is not a staged workspace';
      } else {
        choice.status = 'unverified';
        choice.manifest = manifest;
      }
    }
    stop();
    return okResult(operationId, choices);
  } catch (cause) {
    if (signal.aborted) return errorResult(operationId, createDomainError('cancelled'));
    if (cause instanceof RejectedDiscovery) return errorResult(operationId, cause.error);
    return errorResult(operationId, createDomainError('failed', { message: 'Backup folder discovery failed', cause }));
  }
}
