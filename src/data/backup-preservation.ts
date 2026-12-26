import { workspacePaths, isPreservationRoot, V3_ROOT, validateV3PhysicalPath } from './v3-paths';
import type { VaultAdapter } from './adapter-contracts';
import {
  createDomainError,
  errorResult,
  isStableId,
  okResult,
  operationContextError,
  securityRejected,
  type DomainError,
  type OperationContext,
  type Result,
} from './contracts';
import type {
  BackupInventory,
  PreservationFile,
  PreservationRequest,
  PreservedBackupFindings,
} from './reader-data-contracts';
import { emitBackupProgress, type BackupProgressObserver } from './backup-progress';
import { validateWorkspaceMarkerV3 } from './v3-models';

export function isPreservableActiveFile(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    validateV3PhysicalPath(`${V3_ROOT}/${path}`) === null &&
    /^(?:library\/[^/]+\.epub|notes\/[^/]+\.md|workspace\/workspace\.json|workspace\/(?:books|states)\/[A-Za-z0-9_-]{1,128}\.json)$/.test(path)
  );
}

function ownDescriptor(snapshot: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(snapshot, key)?.value;
}

function isDataDescriptor(descriptor: unknown): descriptor is PropertyDescriptor {
  return descriptor !== undefined && Object.prototype.hasOwnProperty.call(descriptor, 'value');
}

function snapshotFields(value: unknown, keys: readonly string[]): unknown[] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;

  const snapshot = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(snapshot).length !== keys.length) return undefined;

  const fields: unknown[] = [];
  for (const key of keys) {
    const descriptor = ownDescriptor(snapshot, key);
    if (!isDataDescriptor(descriptor) || !descriptor.enumerable) return undefined;
    fields.push(descriptor.value);
  }
  return fields;
}

function snapshotArray(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;

  const snapshot = Object.getOwnPropertyDescriptors(value);
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  if (!isDataDescriptor(lengthDescriptor)) return undefined;

  const length: unknown = lengthDescriptor.value;
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > 100 ||
    Reflect.ownKeys(snapshot).length !== length + 1
  ) {
    return undefined;
  }

  const items: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = ownDescriptor(snapshot, String(index));
    if (!isDataDescriptor(descriptor) || !descriptor.enumerable) return undefined;
    items.push(descriptor.value);
  }
  return items;
}

export function capturePreservationRequest(value: unknown): PreservationRequest | undefined {
  try {
    const fields = snapshotFields(value, ['files']);
    if (!fields) return undefined;
    const entries = snapshotArray(fields[0]);
    if (!entries) return undefined;

    const files: PreservationRequest['files'][number][] = [];
    const paths = new Set<string>();
    for (const entry of entries) {
      const fileFields = snapshotFields(entry, ['path', 'bytes', 'sha256', 'rules']);
      if (!fileFields) return undefined;
      const [path, bytes, sha256, rawRules] = fileFields;
      const ruleEntries = snapshotArray(rawRules);
      if (
        !ruleEntries ||
        !isPreservableActiveFile(path) ||
        paths.has(path) ||
        typeof bytes !== 'number' ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(sha256)
      ) {
        return undefined;
      }

      const rules: string[] = [];
      const seenRules = new Set<string>();
      for (const rule of ruleEntries) {
        if (typeof rule !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(rule) || seenRules.has(rule)) {
          return undefined;
        }
        seenRules.add(rule);
        rules.push(rule);
      }
      paths.add(path);
      files.push({ path, bytes, sha256, rules });
    }
    return { files };
  } catch {
    return undefined;
  }
}

export function matchesPreservationInventory(request: PreservationRequest, inventory: BackupInventory): boolean {
  return request.files.every((file) => {
    const matches = inventory.files.filter((candidate) => candidate.path === file.path);
    const currentRules = new Set(
      inventory.issues.filter((issue) => issue.path === file.path).map((issue) => issue.rule),
    );
    return matches.length === 1 && matches[0].bytes === file.bytes && matches[0].sha256 === file.sha256
      && currentRules.size === file.rules.length && file.rules.every(rule => currentRules.has(rule));
  });
}

class PreservationFailure extends Error {
  constructor(readonly error: DomainError) {
    super(error.message ?? error.code);
  }
}

function fail(error: DomainError): never {
  throw new PreservationFailure(error);
}

function conflict(message: string): never {
  return fail(createDomainError('conflict', { message }));
}

function stop(context: OperationContext): void {
  if (context.signal.aborted) fail(createDomainError('cancelled'));
}

async function checked<T>(pending: Promise<Result<T>>, context: OperationContext): Promise<T> {
  const result = await pending;
  stop(context);
  if (!result.ok) fail(result.error);
  return result.value;
}

async function rawSha256(bytes: ReturnType<typeof Uint8Array.from>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type ByteEvidence = Pick<PreservationFile, 'bytes' | 'sha256'>;

async function matchingBytes(
  vault: VaultAdapter,
  path: string,
  evidence: ByteEvidence,
  context: OperationContext,
): Promise<ReturnType<typeof Uint8Array.from>> {
  const bytes = Uint8Array.from(await checked(vault.read(path, context), context));
  if (bytes.byteLength !== evidence.bytes || (await rawSha256(bytes)) !== evidence.sha256) {
    conflict('selected raw bytes changed or failed readback');
  }
  stop(context);
  return bytes;
}

type ExpectedMember = { path: string; kind: 'file' | 'folder' };

async function checkActiveLayout(
  vault: VaultAdapter,
  parents: ReadonlySet<string>,
  paths: readonly string[],
  context: OperationContext,
): Promise<void> {
  for (const parent of parents) {
    const entries = await checked(vault.list(parent, context), context);
    const prefix = `${parent}/`;
    for (const path of paths) {
      if (!path.startsWith(prefix)) continue;
      const suffix = path.slice(prefix.length);
      const slash = suffix.indexOf('/');
      const childPath = slash === -1 ? path : prefix + suffix.slice(0, slash);
      const kind = slash === -1 ? 'file' : 'folder';
      const matches = entries.filter((entry) => entry.path === childPath);
      if (matches.length !== 1 || matches[0]?.kind !== kind) {
        conflict('selected active file layout changed');
      }
    }
  }
}

async function checkExactMembers(
  vault: VaultAdapter,
  parent: string,
  expected: readonly ExpectedMember[],
  context: OperationContext,
): Promise<void> {
  const actual = await checked(vault.list(parent, context), context);
  if (
    actual.length !== expected.length ||
    !expected.every(({ path, kind }) => actual.filter((entry) => entry.path === path && entry.kind === kind).length === 1)
  ) {
    conflict('preservation folder contains unexpected or missing members');
  }
}

export async function preserveBackupFindings(
  dependencies: {
    vault: VaultAdapter;
    inventory: BackupInventory;
    newPreservationId?: () => string;
    onProgress?: BackupProgressObserver;
  },
  request: PreservationRequest,
  context: OperationContext,
): Promise<Result<PreservedBackupFindings>> {
  const { V3_ROOT: activeRoot, V3_MARKER: markerPath } = workspacePaths(dependencies.vault);
  const invalidContext = operationContextError(context);
  if (invalidContext) return errorResult(context?.operationId, invalidContext);

  const captured = capturePreservationRequest(request);
  const ctx = { ...context };
  const { inventory } = dependencies;
  if (
    !captured ||
    ctx.bookId !== undefined ||
    !isStableId(inventory.workspaceId) ||
    !matchesPreservationInventory(captured, inventory)
  ) {
    return errorResult(ctx.operationId, securityRejected('selection does not match the current backup findings'));
  }

  const { vault, onProgress } = dependencies;
  let root: string | undefined;
  let dispatched = false;
  let phase: 'root' | 'copying' | 'checking-source' | 'report' = 'root';

  try {
    stop(ctx);
    emitBackupProgress(onProgress, { phase: 'checking' });

    const markerBytes = Uint8Array.from(await checked(vault.read(markerPath, ctx), ctx));
    const markerValue: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(markerBytes));
    const marker = validateWorkspaceMarkerV3(markerValue);
    if (!marker.ok || marker.value.workspaceId !== inventory.workspaceId) {
      conflict('active workspace marker identity changed');
    }
    const markerEvidence = { bytes: markerBytes.byteLength, sha256: await rawSha256(markerBytes) };

    const parents = new Set<string>();
    const activePaths: string[] = [];
    for (const file of captured.files) {
      activePaths.push(`${activeRoot}/${file.path}`);
      let parent = activeRoot;
      parents.add(parent);
      for (const segment of file.path.split('/').slice(0, -1)) {
        parent = `${parent}/${segment}`;
        parents.add(parent);
      }
    }

    await checkActiveLayout(vault, parents, activePaths, ctx);
    for (const file of captured.files) {
      await matchingBytes(vault, `${activeRoot}/${file.path}`, file, ctx);
    }

    const providedId = dependencies.newPreservationId;
    root = `ob-ebook-preservation-${(providedId ?? (() => crypto.randomUUID()))()}`;
    if (!isPreservationRoot(root)) fail(securityRejected('invalid preservation identity'));
    if (await checked(vault.exists(root, ctx), ctx)) {
      conflict('preservation destination already exists; it was not reused');
    }

    stop(ctx);
    dispatched = true;
    phase = 'root';
    await checked(vault.mkdir(root, ctx), ctx);
    const filesPath = `${root}/files`;
    await checked(vault.mkdir(filesPath, ctx), ctx);

    const files = captured.files.map((file, index) => ({ ...file, storedPath: `files/${index + 1}.bin` }));
    phase = 'copying';
    let completed = 0;
    const total = files.length;
    emitBackupProgress(onProgress, { phase: 'copying', completed, total });
    for (const file of files) {
      const bytes = await matchingBytes(vault, `${activeRoot}/${file.path}`, file, ctx);
      const storedPath = `${root}/${file.storedPath}`;
      await checked(vault.create(storedPath, bytes, ctx), ctx);
      await matchingBytes(vault, storedPath, file, ctx);
      completed += 1;
      emitBackupProgress(onProgress, { phase: 'copying', completed, total });
    }

    phase = 'checking-source';
    emitBackupProgress(onProgress, { phase: 'checking-source' });
    await checkActiveLayout(vault, parents, activePaths, ctx);
    await matchingBytes(vault, markerPath, markerEvidence, ctx);
    for (const file of files) {
      await matchingBytes(vault, `${activeRoot}/${file.path}`, file, ctx);
    }

    const reportPath = `${root}/preservation-report.json`;
    const reportBytes = new TextEncoder().encode(JSON.stringify({
      kind: 'ob-ebook-preservation',
      version: 1,
      restorable: false,
      workspaceId: inventory.workspaceId,
      files,
    }, null, 2));
    const reportEvidence = { bytes: reportBytes.byteLength, sha256: await rawSha256(reportBytes) };
    stop(ctx);
    phase = 'report';
    emitBackupProgress(onProgress, { phase: 'settling' });

    let written: Awaited<ReturnType<VaultAdapter['create']>> | { cause: unknown };
    try {
      written = await vault.create(reportPath, reportBytes, ctx);
    } catch (cause) {
      written = { cause };
    }

    try {
      // The write result and caller cancellation cannot establish what was published.
      const verificationContext = { ...ctx, signal: new AbortController().signal };
      await checkExactMembers(
        vault,
        root,
        [{ path: filesPath, kind: 'folder' }, { path: reportPath, kind: 'file' }],
        verificationContext,
      );
      await checkExactMembers(
        vault,
        filesPath,
        files.map((file) => ({ path: `${root}/${file.storedPath}`, kind: 'file' })),
        verificationContext,
      );
      await matchingBytes(vault, reportPath, reportEvidence, verificationContext);
      for (const file of files) {
        await matchingBytes(vault, `${root}/${file.storedPath}`, file, verificationContext);
      }
      await matchingBytes(vault, reportPath, reportEvidence, verificationContext);
    } catch (cause) {
      fail(createDomainError('partial', {
        message: 'preservation publication could not be independently verified',
        cause: { written, verification: cause },
      }));
    }

    return okResult<PreservedBackupFindings>(ctx.operationId, {
      kind: 'backup-findings-preserved',
      root,
      files,
      reportSha256: reportEvidence.sha256,
    });
  } catch (cause) {
    const error = cause instanceof PreservationFailure
      ? cause.error
      : createDomainError('failed', { message: 'raw preservation failed', cause });

    if (dispatched && root) {
      return errorResult(ctx.operationId, createDomainError('partial', {
        message: 'Preservation was not confirmed; inspect the destination if present; no cleanup was attempted',
        userAction: 'repair',
        cause: { kind: 'backup-preservation-interrupted', root, phase, error },
      }));
    }
    return errorResult(ctx.operationId, error);
  }
}
