import { isSafeRelativePath, isStableId, securityRejected, type BookId, type DomainError } from './contracts';
import { assertWorkspaceRoot, workspaceRootOf, type WorkspaceLocationSource } from './workspace-location';
import { isBookNoteOwnershipLeaf } from './book-note-ownership';
import {
  READING_STATS_ARTIFACT_NAME,
  READING_STATS_ARTIFACT_PATH,
  classifyReadingStatsArtifactMember,
  isReadingStatsArtifactDirectory,
} from './reading-stats-artifact';

export const V3_ROOT = 'ob-ebook';
export const V3_MARKER = 'ob-ebook/workspace/workspace.json';
export const V3_ARTIFACTS = 'ob-ebook/workspace/artifacts';
export const V3_DIRECTORIES = ['library', 'notes', 'workspace', 'workspace/books', 'workspace/states'] as const;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_RE = new RegExp(`^${UUID}$`, 'i');
const BOUNDARY = '/workspace/artifacts/';
const CONTAINER = '/workspace/artifacts';
const STATS_NAME = READING_STATS_ARTIFACT_NAME;
const STATS_PATH = READING_STATS_ARTIFACT_PATH;
const GENERIC_STAGE = /^ob-ebook-(?:staging|empty)-[A-Za-z0-9_-]{1,128}$/;

function strictPath(value: unknown): value is string {
  return typeof value === 'string' && isSafeRelativePath(value) && !value.includes(':');
}
function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
function first(path: string): string {
  const i = path.indexOf('/');
  return i < 0 ? path : path.slice(0, i);
}
function base(path: string): string {
  const ns = internalArtifactNamespace(path);
  const prefix = ns === undefined ? '' : `${ns}/`;
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}
function safeSingle(value: unknown): value is string {
  return strictPath(value) && !value.includes('/');
}
function escaped(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function rootedPattern(root: string, relative: RegExp): RegExp {
  return new RegExp(`^${escaped(root)}/${relative.source.replace(/^\^/, '')}`, relative.flags);
}
function isStatsPath(relative: string): boolean {
  return relative === STATS_NAME || relative.startsWith(`${STATS_NAME}/`);
}
function statsValid(relative: string): boolean {
  if (relative === STATS_NAME) return true;
  if (!relative.startsWith(`${STATS_NAME}/`)) return false;
  const suffix = relative.slice(STATS_NAME.length + 1);
  return isReadingStatsArtifactDirectory(suffix) || Boolean(classifyReadingStatsArtifactMember(suffix));
}
function reject(message: string): DomainError {
  return securityRejected(message);
}
function directExtension(name: string, extension: '.epub' | '.md'): boolean {
  return name.length > extension.length && !name.includes('/') && name.endsWith(extension);
}

export function portableSourcePathKey(path: string): string {
  return path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

export function physicalNoteRoot(path: unknown): string | undefined {
  return strictPath(path) ? /^(.+)\/notes\/[^/]+\.md$/.exec(path)?.[1] : undefined;
}

export function internalArtifactNamespace(path: unknown): string | undefined {
  if (!strictPath(path)) return undefined;
  const hits: number[] = [];
  for (let from = 0, i = 0; (i = path.indexOf(BOUNDARY, from)) >= 0; from = i + 1) {
    if (i > 0) hits.push(i);
  }
  if (!hits.length) return undefined;
  let selected = hits[hits.length - 1];
  const rest = path.slice(selected + BOUNDARY.length);
  if ((rest === STATS_NAME || rest.startsWith(`${STATS_NAME}/`)) && hits.length > 1) {
    const previous = hits[hits.length - 2];
    const between = path.slice(previous + BOUNDARY.length, selected);
    if (/^ob-ebook-staging-(?:restore-)?[0-9a-f-]{36}$/i.test(between)) selected = previous;
  }
  return path.slice(0, selected + BOUNDARY.length - 1);
}

export function artifactBasename(path: string): string {
  return base(path);
}

export function artifactWorkspaceRoot(path: string): string {
  const ns = internalArtifactNamespace(path);
  return ns === undefined ? V3_ROOT : ns.slice(0, ns.lastIndexOf(CONTAINER));
}

export function artifactRootForPath(path: string): string | undefined {
  const ns = internalArtifactNamespace(path);
  const namespaced = ns !== undefined && path.startsWith(`${ns}/`);
  const tail = namespaced ? path.slice(ns.length + 1) : path;
  const name = first(tail);
  const retained = new RegExp(`^retained-${UUID}$`, 'i').test(name);
  if (retained && (namespaced || !name.startsWith('retained-'))) return namespaced ? `${ns}/${name}` : name;
  if (!new RegExp(`^ob-ebook-(?:staging-import|staging-restore|staging|asset-import|restore-activation|empty)-${UUID}$`, 'i').test(name)) {
    return undefined;
  }
  return namespaced ? `${ns}/${name}` : name;
}

export function isInternalArtifactRoot(path: unknown): path is string {
  return typeof path === 'string' && internalArtifactNamespace(path) !== undefined && artifactRootForPath(path) === path;
}
function rootGuard(path: unknown, pattern: RegExp, requireSafe: boolean): path is string {
  return typeof path === 'string' && (!requireSafe || strictPath(path)) && pattern.test(base(path));
}
export function isImportStageRoot(path: unknown): path is string {
  return rootGuard(path, new RegExp(`^ob-ebook-staging-import-${UUID}$`, 'i'), false);
}
export function isJsonStagingRoot(path: unknown): path is string {
  return rootGuard(path, new RegExp(`^ob-ebook-staging-${UUID}$`, 'i'), false);
}
export function isRestoreStageRoot(path: unknown): path is string {
  return rootGuard(path, new RegExp(`^ob-ebook-staging-restore-${UUID}$`, 'i'), true);
}
export function isRestoreActivationRoot(path: unknown): boolean {
  return typeof path === 'string' && new RegExp(`^ob-ebook-restore-activation-${UUID}$`, 'i').test(base(path));
}
export function isAssetImportRoot(path: unknown): path is string {
  return typeof path === 'string' && /^ob-ebook-asset-import-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(base(path));
}

export function isAssetImportCandidateMove(
  path: unknown,
  nextPath: unknown,
  bookId: unknown,
  workspaceRoot: string = V3_ROOT,
): boolean {
  if (typeof path !== 'string' || typeof nextPath !== 'string' || !isStableId(bookId)) return false;
  const match = new RegExp(`^(ob-ebook-asset-import-${UUID})/candidate/(book\\.json|state\\.json|source\\.epub|note\\.md)$`).exec(base(path));
  if (!match || !isAssetImportRoot(match[1])) return false;
  if (match[2] === 'book.json') return nextPath === `${workspaceRoot}/workspace/books/${bookId}.json`;
  if (match[2] === 'state.json') return nextPath === `${workspaceRoot}/workspace/states/${bookId}.json`;
  const origin = `${workspaceRoot}/`;
  if (!nextPath.startsWith(origin)) return false;
  const relative = nextPath.slice(workspaceRoot.length + 1);
  const [folder, leaf, extra] = relative.split('/');
  const source = match[2] === 'source.epub';
  return extra === undefined && leaf !== undefined && folder === (source ? 'library' : 'notes')
    && directExtension(leaf, source ? '.epub' : '.md');
}

function validUtc(value: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(value);
  if (!m) return undefined;
  const ms = m[7] ?? '000';
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${ms}Z`;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}_${m[4]}-${m[5]}-${m[6]}-${ms}Z`;
}
export function backupRootName(backupId: string, createdAt: string): string | undefined {
  if (!isUuid(backupId) || typeof createdAt !== 'string') return undefined;
  const time = validUtc(createdAt);
  return time === undefined ? undefined : `GlossTrail-backup-${time}--${backupId.slice(0, 8).toLowerCase()}`;
}
export function isBackupRoot(value: unknown): value is string {
  if (!safeSingle(value)) return false;
  const name = value;
  if (new RegExp(`^ob-ebook-backup-${UUID}$`, 'i').test(name)) return true;
  const m = /^(?:GlossTrail|ob-ebook)-backup-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d{3})Z--([0-9a-f]{8})$/.exec(name);
  return !!m && validUtc(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) !== undefined;
}
export function isPreservationRoot(path: unknown): path is string {
  return safeSingle(path) && new RegExp(`^ob-ebook-preservation-${UUID}$`, 'i').test(path);
}
export function isV3ManagedPath(path: unknown, workspaceRoots: readonly string[] = []): boolean {
  if (typeof path !== 'string') return false;
  if (workspaceRoots.some((root) => path === root || path.startsWith(`${root}/`))) return true;
  const top = first(path);
  return top === V3_ROOT || top.startsWith('ob-ebook-asset-import-') || isBackupRoot(top) ||
    isPreservationRoot(top) || isRestoreActivationRoot(top) ||
    GENERIC_STAGE.test(top);
}

export function v3VaultPath(relativePath: unknown, root: string = V3_ROOT): string | DomainError {
  assertWorkspaceRoot(root);
  if (!strictPath(relativePath) || !['library', 'notes', 'workspace'].includes(first(relativePath))) {
    return reject('path must be a safe relative path inside the V3 workspace');
  }
  return `${root}/${relativePath}`;
}
export function v3BookPath(bookId: BookId, kind: 'books' | 'states', root: string = V3_ROOT): string | DomainError {
  assertWorkspaceRoot(root);
  return isStableId(bookId) ? `${root}/workspace/${kind}/${bookId}.json` : reject('bookId is not safe for a V3 filename');
}
export function internalArtifactRoot(name: string, root: string = V3_ROOT): string {
  assertWorkspaceRoot(root);
  return `${root}/workspace/artifacts/${name}`;
}
export function classifyReadingStateCopy(
  path: unknown,
  kind: unknown,
  root: string = V3_ROOT,
): { bookId: BookId; canonicalPath: string; copyPath: string } | undefined {
  if (kind !== 'file' || !strictPath(path)) return undefined;
  const prefix = `${root}/workspace/states/`;
  if (!path.startsWith(prefix)) return undefined;
  const m = /^([A-Za-z0-9_-]{1,128}) ([1-9][0-9]*)\.json$/.exec(path.slice(prefix.length));
  if (!m || !isStableId(m[1])) return undefined;
  const bookId = m[1];
  return { bookId, canonicalPath: `workspace/states/${bookId}.json`, copyPath: `workspace/states/${bookId} ${m[2]}.json` };
}

function assetLayout(relative: string): DomainError | null {
  if (relative === '' || relative === 'intent.json' || relative === 'result.json' || relative === 'candidate') return null;
  if (relative.startsWith('candidate/')) {
    const leaf = relative.slice('candidate/'.length);
    if (['book.json', 'state.json', 'source.epub', 'note.md'].includes(leaf)) return null;
  }
  return reject('path is outside the asset import layout');
}
function preservationLayout(relative: string): DomainError | null {
  return relative === '' || relative === 'files' || relative === 'preservation-report.json' ||
    /^files\/(?:[1-9]|[1-9][0-9]|100)\.bin$/.test(relative)
    ? null : reject('path is outside the non-restorable preservation layout');
}
const ACTIVATION_FILES = new Set(['activation.json', 'settled.json', 'backup-manifest.json', 'marker.json', 'cleanup-complete.json']);
function activationLayout(relative: string): DomainError | null {
  return relative === '' || ACTIVATION_FILES.has(relative) ? null : reject('path is outside restore activation evidence');
}
function importLayout(relative: string): DomainError | null {
  if (relative === '' || relative === 'library' || relative === 'workspace') return null;
  if (relative.startsWith('library/') && directExtension(relative.slice(8), '.epub')) return null;
  if (relative.startsWith('workspace/') && ['import.json', 'import-source.json', 'import-note.json', 'import-note.md', 'import-settled.json'].includes(relative.slice(10))) return null;
  return reject('path is outside the import evidence layout');
}
function manifest(relative: string): DomainError | null | undefined {
  if (relative === 'backup-manifest.json') return null;
  if (relative.startsWith('backup-manifest.json/')) return reject('invalid backup manifest path');
  return undefined;
}

interface Layout { stats: boolean; old: boolean }
function ordinary(relative: string, options: Layout): DomainError | null {
  if (!relative) return null;
  const top = first(relative);
  if (top !== 'library' && top !== 'notes' && top !== 'workspace') return reject('Vault path is outside the V3 layout');
  if (top === 'library' || top === 'notes') {
    if (relative === top) return null;
    const name = relative.slice(top.length + 1);
    if (!name || name.includes('/') || !(top === 'library' ? directExtension(name, '.epub') : directExtension(name, '.md'))) {
      return reject('invalid V3 content path');
    }
    return null;
  }
  if (relative === 'workspace') return null;
  if (relative === 'workspace/workspace.json') return null;
  if (relative.startsWith('workspace/workspace.json/')) return reject('invalid V3 marker path');
  if (relative === 'workspace/artifacts') return options.stats ? null : reject('unknown V3 workspace path');
  if (options.stats && relative.startsWith('workspace/artifacts/')) {
    const member = relative.slice('workspace/artifacts/'.length);
    if (isStatsPath(member)) return statsValid(member) ? null : reject('path is outside the reading statistics asset layout');
  }
  let area: 'books' | 'states' | undefined;
  if (relative === 'workspace/books' || relative.startsWith('workspace/books/')) area = 'books';
  if (relative === 'workspace/states' || relative.startsWith('workspace/states/')) area = 'states';
  if (!area) return reject('unknown V3 workspace path');
  const prefix = `workspace/${area}`;
  if (relative === prefix) return null;
  const leaf = relative.slice(prefix.length + 1);
  if (area === 'books' && !leaf.includes('/') && isBookNoteOwnershipLeaf(leaf)) return null;
  const json = /^(.+)\.json$/.exec(leaf);
  if (json && isStableId(json[1])) return null;
  const old = /^(.+)\.json\.old$/.exec(leaf);
  return options.old && old && isStableId(old[1]) ? null : reject('invalid V3 JSON filename');
}
function jsonStageExtra(rootName: string, relative: string): boolean {
  if (relative === 'bootstrap.json' || relative === 'settled.json' || relative === 'reserved-empty' ||
      V3_DIRECTORIES.some((item) => relative === `reserved-empty/${item}`)) return true;
  const prefix = 'ob-ebook-staging-';
  const suffix = rootName.replace(/^ob-ebook-staging-/i, '');
  if (rootName.startsWith(prefix)) {
    const highlight = /^([A-Za-z0-9_-]{1,128})\.highlight(?:-settled)?\.json$/.exec(relative);
    if (highlight && isStableId(highlight[1])) return true;
  }
  const record = new RegExp(`^(${UUID})\\.record-import(?:-[1-9][0-9]{0,8})?(?:-settled)?\\.json$`, 'i').exec(relative);
  return !!record && record[1].toLowerCase() === suffix;
}
function physicalRole(path: string, root: string): DomainError | null {
  const diskTop = first(path);
  const selected = path === root || path.startsWith(root + '/') ? root : diskTop;
  const relative = path.slice(selected.length + 1);

  // Name-only recognizers are not interchangeable with a physical role. Keep
  // each dedicated slot check ahead of the generic legacy fallback.
  if (selected.startsWith('ob-ebook-asset-import-')) {
    return isAssetImportRoot(selected) ? assetLayout(relative) : reject('invalid asset import root');
  }
  if (isPreservationRoot(diskTop)) return preservationLayout(relative);
  if (isRestoreActivationRoot(selected)) return activationLayout(relative);
  const restoration = isRestoreStageRoot(selected);
  if (selected.startsWith('ob-ebook-staging-restore-') && !restoration) return reject('invalid restore staging root');
  const backup = isBackupRoot(selected);
  if (selected !== root && !backup && !GENERIC_STAGE.test(selected)) return reject('Vault path is outside the V3 boundary');
  if (!relative) return null;
  if (backup || restoration) {
    const decision = manifest(relative);
    if (decision !== undefined) return decision;
  }
  if (isImportStageRoot(selected)) return importLayout(relative);
  return ordinary(relative, { stats: backup, old: selected !== root && !backup && !restoration });
}

function physicalPath(path: unknown, root: string): DomainError | null {
  if (!strictPath(path)) return reject('unsafe Vault path');
  const artifacts = `${root}/workspace/artifacts`;
  if (path === artifacts) return null;
  if (!path.startsWith(artifacts + '/')) return physicalRole(path, root);

  const withinArtifacts = path.slice(artifacts.length + 1);
  if (isStatsPath(withinArtifacts)) return statsValid(withinArtifacts) ? null : reject('path is outside the reading statistics asset layout');
  const operation = artifactRootForPath(path);
  if (!operation) return reject('unknown internal artifact root');
  const name = base(operation), relative = path.slice(operation.length + 1);
  const stage = isJsonStagingRoot(operation);
  if (stage || isRestoreStageRoot(operation)) {
    if (relative === 'workspace/artifacts') return null;
    if (relative === STATS_PATH || relative.startsWith(STATS_PATH + '/')) {
      const nested = relative.slice('workspace/artifacts/'.length);
      return statsValid(nested) ? null : reject('path is outside the reading statistics asset layout');
    }
  }
  if (name.startsWith('ob-ebook-empty-')) return relative ? reject('reserved empty root cannot contain members') : null;
  if (stage && jsonStageExtra(name, relative)) return null;
  if (relative === 'cleanup-complete.json' && isAssetImportRoot(operation)) return null;

  // The retained spelling changes only the layout role, never the path used by an I/O caller.
  const legacy = name.startsWith('retained-') ? 'ob-ebook-staging-' + name.slice('retained-'.length) : name;
  return physicalPath(relative ? legacy + '/' + relative : legacy, root);
}

export function validateV3PhysicalPath(path: unknown, workspaceRoot: string = V3_ROOT): DomainError | null {
  assertWorkspaceRoot(workspaceRoot);
  return physicalPath(path, workspaceRoot);
}

export function createWorkspacePaths(root: string = V3_ROOT) {
  assertWorkspaceRoot(root);
  return Object.freeze({
    V3_ROOT: root,
    V3_MARKER: `${root}/workspace/workspace.json` as const,
    V3_ARTIFACTS: `${root}/workspace/artifacts` as const,
    v3VaultPath: (relativePath: unknown) => v3VaultPath(relativePath, root),
    v3BookPath: (bookId: BookId, kind: 'books' | 'states') => v3BookPath(bookId, kind, root),
    validateV3PhysicalPath: (path: unknown) => validateV3PhysicalPath(path, root),
    classifyReadingStateCopy: (path: unknown, kind: unknown) => classifyReadingStateCopy(path, kind, root),
    internalArtifactRoot: (name: string) => internalArtifactRoot(name, root),
    isAssetImportCandidateMove: (path: unknown, nextPath: unknown, bookId: unknown) =>
      isAssetImportCandidateMove(path, nextPath, bookId, root),
    pattern: (relative: RegExp) => rootedPattern(root, relative),
  });
}

export function workspacePaths(source: WorkspaceLocationSource) {
  const root = workspaceRootOf(source);
  return createWorkspacePaths(root);
}
