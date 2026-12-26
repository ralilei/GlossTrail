import { captureManifest } from './backup-manifest-wire.mjs';
import { backupProfileAllows } from './backup-member-policy';
import { workspacePaths, isBackupRoot, isRestoreStageRoot, isJsonStagingRoot, V3_DIRECTORIES } from './v3-paths';
import type { VaultAdapter } from './adapter-contracts';
import { createDomainError, errorResult, isDomainError, isSafeRelativePath, isStableId, okResult, securityRejected, type DomainError, type OperationContext, type Result } from './contracts';
import { assessBackupMembers, inspectBackupMember, type BackupAssessmentMember } from './backup-inventory';
import { isAnnotationCreatedAtV3, type BackupInventory, type BackupInventoryFile, type BackupInventoryIssue, type BackupManifest, type BackupPackageReport, type VerifiedBackup } from './reader-data-contracts';
import { emitBackupProgress, type BackupProgress, type BackupProgressObserver } from './backup-progress';
import { isBookNoteOwnershipLeaf } from './book-note-ownership';
import { classifyReadingStatsArtifactMember, READING_STATS_ARTIFACT_NAME, READING_STATS_ARTIFACT_PATH, READING_STATS_ARTIFACT_MAX_BYTES } from './reading-stats-artifact';

export type BackupPackageReader = Pick<VaultAdapter, 'read' | 'list' | 'workspaceRoot'>;
type Issue = { path: string; rule: string; severity: 'error' };
const MANIFEST_NAME = 'backup-manifest.json';
const MARKER_PATH = 'workspace/workspace.json';
const SUPPORT_PARENT = 'workspace/artifacts';
const ERROR_KEYS = ['code', 'retryable', 'userAction', 'message', 'cause'] as const;
const issue = (path: string, rule: string): Issue => ({
  path: isSafeRelativePath(path) && !path.includes(':') ? path : '.', rule, severity: 'error',
});

const policy = Object.freeze({
  timeOk: isAnnotationCreatedAtV3, idOk: isStableId, allows: backupProfileAllows,
  maxStatsBytes: READING_STATS_ARTIFACT_MAX_BYTES,
  memberKind(path: unknown): BackupInventoryFile['kind'] | undefined {
    if (!isSafeRelativePath(path) || path.includes(':')) return undefined;
    if (path === MARKER_PATH) return 'marker';
    const statsPrefix = `${READING_STATS_ARTIFACT_PATH}/`;
    if (path.startsWith(statsPrefix) && classifyReadingStatsArtifactMember(path.slice(statsPrefix.length))) return 'reading-stats';
    const parts = path.split('/');
    if (parts.length === 3 && parts[0] === 'workspace' && parts[1] === 'books') {
      if (isBookNoteOwnershipLeaf(parts[2])) return 'ownership';
      if (parts[2].endsWith('.json') && isStableId(parts[2].slice(0, -5))) return 'workspace';
    }
    if (parts.length === 3 && parts[0] === 'workspace' && parts[1] === 'states' &&
        parts[2].endsWith('.json') && isStableId(parts[2].slice(0, -5))) return 'state';
    if (parts.length === 2 && parts[0] === 'notes' && parts[1].length > 3 && parts[1].endsWith('.md')) return 'note';
    if (parts.length === 2 && parts[0] === 'library' && parts[1].length > 5 && parts[1].endsWith('.epub')) return 'source';
    return undefined;
  },
});

export function validateBackupManifest(value: unknown): BackupManifest | undefined {
  return captureManifest(value, policy);
}
function projection(value: unknown): DomainError | undefined {
  try {
    if (typeof value !== 'object' || value === null) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value);
    const out: Record<string, unknown> = {};
    for (const key of ERROR_KEYS) {
      const d = fields[key];
      if (d && 'value' in d) out[key] = d.value;
    }
    return isDomainError(out) ? out : undefined;
  } catch { return undefined; }
}
function raise(value: DomainError): never {
  throw Object.assign(new Error(value.message ?? value.code), value);
}
function packageReject(issues: readonly BackupInventoryIssue[], message = 'invalid backup package'): never {
  raise(securityRejected(message, { kind: 'backup-package-issues', issues }));
}
function conflict(message: string, path: string, rule = 'snapshot-changed', error?: DomainError): never {
  const cause = { kind: 'backup-package-issues', issues: [issue(path, rule)], ...(error ? { error } : {}) };
  raise(createDomainError('conflict', { message, cause }));
}
function checkAbort(ctx: OperationContext): void {
  if (ctx.signal.aborted) raise(createDomainError('cancelled'));
}
function failure(ctx: OperationContext, error: unknown): DomainError {
  if (ctx.signal.aborted) return createDomainError('cancelled');
  return projection(error) ?? createDomainError('failed', { message: 'backup package verification failed', cause: error });
}
async function run<T>(context: OperationContext, job: (ctx: OperationContext) => Promise<T>): Promise<Result<T>> {
  const ctx = { ...context };
  try {
    checkAbort(ctx);
    return okResult(ctx.operationId, await job(ctx));
  } catch (error) {
    return errorResult(ctx.operationId, failure(ctx, error));
  }
}
async function checked<T>(ctx: OperationContext, path: string, pending: Promise<Result<T>>): Promise<T> {
  const result = await pending;
  checkAbort(ctx);
  if (result.ok) return result.value;
  const original = result.error;
  if (original.code === 'missing') raise(createDomainError('missing', {
    message: 'backup package member missing',
    cause: { kind: 'backup-package-issues', issues: [issue(path, 'missing-member')], error: original },
  }));
  raise(original);
}
function joinPhysical(root: string, relative: string): string {
  return relative ? `${root}/${relative}` : root;
}
function portableName(value: string): string { return value.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC'); }
function cmp(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function depth(path: string): number { return path.split('/').length; }
function allowedStandard(profile: BackupManifest['profile']): readonly string[] {
  if (profile === 'knowledge') return ['notes'];
  if (profile === 'workspace') return V3_DIRECTORIES.filter(path => path !== 'library');
  return V3_DIRECTORIES;
}

async function traverse(vault: BackupPackageReader, root: string, manifest: BackupManifest,
  ctx: OperationContext, published: boolean, canonical: boolean): Promise<string> {
  const required = new Set<string>();
  for (const file of manifest.files) {
    const parts = file.path.split('/');
    for (let count = 1; count < parts.length; count++) required.add(parts.slice(0, count).join('/'));
  }
  const standards = canonical ? V3_DIRECTORIES : allowedStandard(manifest.profile);
  if (canonical) for (const dir of standards) required.add(dir);
  const standardSet = new Set(standards);
  const extras = [...required].filter(dir => !standardSet.has(dir)).sort((a, b) => depth(a) - depth(b) || cmp(a, b));
  const directories = new Set([...standards, ...extras]);
  const files = new Set(manifest.files.map(file => file.path));
  const seenDirs = new Set<string>(), seenFiles = new Set<string>();
  const evidence: Array<[string, string]> = [];
  const activeRoot = canonical && root === workspacePaths(vault).V3_ROOT;

  for (const parent of ['', ...directories]) {
    if (parent && !seenDirs.has(parent)) continue;
    checkAbort(ctx);
    const physicalParent = joinPhysical(root, parent);
    const listed = await checked(ctx, parent || '.', vault.list(physicalParent, ctx));
    if (!Array.isArray(listed)) packageReject([issue(parent || '.', 'invalid-listing')]);
    const prefix = `${physicalParent}/`;
    const issues: Issue[] = [], portableLeaves = new Set<string>();
    for (const raw of listed) {
      const fields = raw && typeof raw === 'object' ? Object.getOwnPropertyDescriptors(raw) : {};
      const physical: unknown = fields.path && 'value' in fields.path ? fields.path.value : undefined;
      const kind: unknown = fields.kind && 'value' in fields.kind ? fields.kind.value : undefined;
      const leaf = typeof physical === 'string' && physical.startsWith(prefix) ? physical.slice(prefix.length) : '';
      const relative = !leaf ? '.' : parent ? `${parent}/${leaf}` : leaf;
      if (!leaf || leaf.includes('/') || !isSafeRelativePath(relative) || relative.includes(':') || (kind !== 'file' && kind !== 'folder')) {
        issues.push(issue(relative, 'invalid-directory-entry'));
        continue;
      }
      const portable = portableName(leaf);
      // The live support parent is shared with technical jobs. A portable package has no such exception.
      if (activeRoot && parent === SUPPORT_PARENT && portable !== READING_STATS_ARTIFACT_NAME) continue;
      if (portableLeaves.has(portable)) issues.push(issue(relative, 'duplicate-or-portable-name-collision'));
      portableLeaves.add(portable);
      if (!published && relative === MANIFEST_NAME) conflict('backup manifest already present', MANIFEST_NAME, 'manifest-already-present');
      if (activeRoot && relative === SUPPORT_PARENT && !directories.has(relative)) {
        if (kind !== 'folder') issues.push(issue(relative, 'invalid-member-kind'));
      } else if (directories.has(relative)) {
        if (kind !== 'folder') issues.push(issue(relative, 'invalid-member-kind'));
        else { seenDirs.add(relative); evidence.push([relative, 'folder']); }
      } else if (files.has(relative) || (published && relative === MANIFEST_NAME)) {
        if (kind !== 'file') issues.push(issue(relative, 'invalid-member-kind'));
        else { seenFiles.add(relative); evidence.push([relative, 'file']); }
      } else issues.push(issue(relative, 'unknown-member'));
    }
    // No descendant can be read once a parent's listing is invalid or ambiguous.
    if (issues.length) packageReject(issues);
  }
  const missing: Issue[] = [];
  for (const dir of required) if (!seenDirs.has(dir)) missing.push(issue(dir, 'missing-directory'));
  for (const path of files) if (!seenFiles.has(path)) missing.push(issue(path, 'missing-member'));
  if (published && !seenFiles.has(MANIFEST_NAME)) missing.push(issue(MANIFEST_NAME, 'missing-manifest'));
  if (missing.length) packageReject(missing);
  evidence.sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b)));
  return JSON.stringify(evidence);
}
async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
async function read(vault: BackupPackageReader, root: string, path: string, ctx: OperationContext): Promise<Uint8Array> {
  checkAbort(ctx);
  return Uint8Array.from(await checked(ctx, path, vault.read(joinPhysical(root, path), ctx)));
}
function memberId(path: string, kind: BackupInventoryFile['kind']): string | undefined {
  if (kind !== 'workspace' && kind !== 'state') return undefined;
  return path.slice(path.lastIndexOf('/') + 1, -5);
}
async function inspectMembers(vault: BackupPackageReader, root: string, manifest: BackupManifest,
  ctx: OperationContext, parse: boolean, evidence: BackupAssessmentMember[], progress: BackupProgress,
  observer: BackupProgressObserver | undefined): Promise<void> {
  // One member's raw bytes at a time. Only compact parsed evidence survives the first pass.
  for (const file of [...manifest.files].sort((a, b) => cmp(a.path, b.path))) {
    const raw = await read(vault, root, file.path, ctx);
    const id = memberId(file.path, file.kind);
    const descriptor = { path: file.path, kind: file.kind, ...(id === undefined ? {} : { id }) };
    let member: BackupAssessmentMember;
    try {
      member = await inspectBackupMember(descriptor, raw, manifest.workspaceId, parse);
    } catch (error) {
      const reported = failure(ctx, error);
      if (file.kind === 'marker' && reported.code === 'conflict')
        conflict('backup marker workspace identity mismatch', file.path, 'workspace-identity-mismatch', reported);
      raise(reported);
    }
    checkAbort(ctx);
    const mismatch = member.bytes !== file.bytes ? 'byte-size-mismatch' : member.sha256 !== file.sha256 ? 'sha256-mismatch' : undefined;
    if (mismatch) {
      if (parse) packageReject([issue(file.path, mismatch)]);
      conflict('backup member changed during verification', file.path);
    }
    if (parse) evidence.push(member);
    progress.completed = (progress.completed ?? 0) + 1;
    progress.bytes = (progress.bytes ?? 0) + file.bytes;
    emitBackupProgress(observer, progress);
  }
}
async function inspectCore(vault: BackupPackageReader, root: string, manifest: BackupManifest,
  ctx: OperationContext, observer: BackupProgressObserver | undefined, published: boolean,
  canonical = false): Promise<BackupInventory> {
  emitBackupProgress(observer, { phase: 'checking' });
  const before = await traverse(vault, root, manifest, ctx, published, canonical);
  const totalBytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
  const progress: BackupProgress = { phase: 'verifying', completed: 0, total: manifest.files.length * 2, bytes: 0, totalBytes: totalBytes * 2 };
  emitBackupProgress(observer, progress);
  const parsed: BackupAssessmentMember[] = [];
  await inspectMembers(vault, root, manifest, ctx, true, parsed, progress, observer);
  await inspectMembers(vault, root, manifest, ctx, false, parsed, progress, observer);
  const after = await traverse(vault, root, manifest, ctx, published, canonical);
  if (before !== after) conflict('backup directory listing changed during verification', '.');
  const tuples = parsed.map(({ path, kind, bytes, sha256 }) => [path, kind, bytes, sha256]);
  const observationDigest = await sha256(new TextEncoder().encode(JSON.stringify([manifest, before, tuples])));
  checkAbort(ctx);
  const inventory = assessBackupMembers(parsed, manifest.workspaceId, manifest.profile, observationDigest);
  if (!inventory.canPackage) packageReject(inventory.issues, 'backup package semantic or relationship validation failed');
  return inventory;
}
async function published(vault: BackupPackageReader, root: string, ctx: OperationContext,
  observer: BackupProgressObserver | undefined): Promise<BackupPackageReport> {
  const raw = await read(vault, root, MANIFEST_NAME, ctx);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { packageReject([issue(MANIFEST_NAME, 'invalid-manifest-json')]); }
  const manifest = suppliedManifest(value);
  const manifestSha256 = await sha256(raw);
  checkAbort(ctx);
  const inventory = await inspectCore(vault, root, manifest, ctx, observer, true);
  const finalRaw = await read(vault, root, MANIFEST_NAME, ctx);
  if (raw.byteLength !== finalRaw.byteLength || raw.some((byte, index) => byte !== finalRaw[index]))
    conflict('backup manifest changed during verification', MANIFEST_NAME);
  checkAbort(ctx);
  return { root, manifest, manifestSha256, inventory };
}
function suppliedManifest(input: unknown): BackupManifest {
  const value = validateBackupManifest(input);
  if (!value) packageReject([issue(MANIFEST_NAME, 'invalid-manifest')]);
  return value;
}

export function inspectBackupPackageContents(vault: BackupPackageReader, root: string, input: BackupManifest,
  context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<BackupInventory>> {
  return run(context, ctx => {
    if (!isBackupRoot(root)) packageReject([issue('.', 'invalid-backup-root')]);
    return inspectCore(vault, root, suppliedManifest(input), ctx, onProgress, false);
  });
}
export async function verifyBackupPackage(vault: BackupPackageReader, root: string, context: OperationContext,
  onProgress?: BackupProgressObserver): Promise<Result<VerifiedBackup>> {
  // Keep guard and publication settlement at the same await boundary. An extra
  // async wrapper would let a later abort replace an already determined error.
  const ctx = { ...context };
  try {
    checkAbort(ctx);
    if (!isBackupRoot(root)) packageReject([issue('.', 'invalid-backup-root')]);
    return okResult(ctx.operationId, { ...await published(vault, root, ctx, onProgress), kind: 'backup-verified' });
  } catch (error) {
    return errorResult(ctx.operationId, failure(ctx, error));
  }
}
export function inspectRestoreStageContents(vault: BackupPackageReader, root: string, input: BackupManifest,
  context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<BackupInventory>> {
  return run(context, ctx => {
    if (!isRestoreStageRoot(root)) packageReject([issue('.', 'invalid-restore-stage-root')]);
    return inspectCore(vault, root, suppliedManifest(input), ctx, onProgress, false);
  });
}
export function verifyRestoreStagePackage(vault: BackupPackageReader, root: string, context: OperationContext,
  onProgress?: BackupProgressObserver): Promise<Result<BackupPackageReport>> {
  return run(context, ctx => {
    if (!isRestoreStageRoot(root)) packageReject([issue('.', 'invalid-restore-stage-root')]);
    return published(vault, root, ctx, onProgress);
  });
}
export function inspectRestoreActivationContents(vault: BackupPackageReader, root: string, input: BackupManifest,
  context: OperationContext, onProgress?: BackupProgressObserver): Promise<Result<BackupInventory>> {
  return run(context, ctx => {
    if (root !== workspacePaths(vault).V3_ROOT && !isJsonStagingRoot(root)) packageReject([issue('.', 'invalid-activation-root')]);
    const manifest = suppliedManifest(input);
    if (manifest.profile === 'knowledge') packageReject([issue('.', 'knowledge-profile-cannot-activate')]);
    return inspectCore(vault, root, manifest, ctx, onProgress, false, true);
  });
}
export function captureBackupDirectoryPath(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const path = input.trim().replace(/\/+$/, '');
  if (!path || path.includes(':') || !isSafeRelativePath(path)) return undefined;
  const blocked = /^(?:\.trash|\.obsidian|\.git|ob-ebook)$/i;
  const generated = /^ob-ebook-(?:staging|asset-import|restore-activation|preservation|empty|recovery)(?:-|$)/i;
  return path.split('/').some(part => blocked.test(part) || generated.test(part)) ? undefined : path;
}
export function verifyBackupDirectorySource(vault: BackupPackageReader, root: string, context: OperationContext,
  onProgress?: BackupProgressObserver): Promise<Result<BackupPackageReport>> {
  return run(context, ctx => {
    if (captureBackupDirectoryPath(root) !== root) packageReject([issue('.', 'invalid-backup-directory-source')]);
    return published(vault, root, ctx, onProgress);
  });
}
