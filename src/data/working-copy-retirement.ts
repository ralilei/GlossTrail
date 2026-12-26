import { createWorkspacePaths, artifactWorkspaceRoot, isInternalArtifactRoot } from "./v3-paths";
import { workspacePaths } from "./v3-paths";
import { bookNoteOwnershipFiles } from "./book-note-ownership";
import { decodeBookNoteAuthorityMarker } from "./book-note-authority";
import type { VaultAdapter, WorkingCopyEvidence, SettledWorkingCopyRemoval } from "./adapter-contracts";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "./contracts";
import type { WriteReceipt } from "./reader-data-contracts";
import { artifactRootForPath, artifactBasename, isAssetImportRoot, isImportStageRoot, isJsonStagingRoot } from "./v3-paths";
import { artifactDiagnostic, type ArtifactPhase } from "./internal-artifact-tools";

/** Exact empty-only skeletons; backup/preservation/restore payloads are never eligible. */
export function isEmptyWorkingCopyDirectory(path: string): boolean {
  const root = artifactRootForPath(path);
  if (!root) return false;

  const relative = path === root ? '' : path.slice(root.length + 1);
  const isRoot = relative.length === 0;
  const parts = relative.split('/');

  if (/^ob-ebook-empty-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(artifactBasename(root))) {
    return isRoot;
  }
  if (isAssetImportRoot(root)) return isRoot || relative === 'candidate';
  if (isImportStageRoot(root)) {
    return isRoot || relative === 'workspace' || relative === 'library';
  }
  if (!isJsonStagingRoot(root)) return false;

  if (isRoot) return true;
  if (parts.length === 1) {
    if (parts[0] === 'workspace' || parts[0] === 'library' || parts[0] === 'notes') {
      return true;
    }
  }
  if (parts.length === 2 && parts[0] === 'workspace') {
    if (parts[1] === 'books' || parts[1] === 'states') return true;
  }
  if (!isInternalArtifactRoot(root)) return false;

  switch (relative) {
    case 'reserved-empty':
    case 'reserved-empty/library':
    case 'reserved-empty/notes':
    case 'reserved-empty/workspace':
    case 'reserved-empty/workspace/books':
    case 'reserved-empty/workspace/states':
    case 'workspace/artifacts':
      return true;
    default:
      return false;
  }
}

export async function freezeWorkingCopyEvidence(
  path: string,
  bytes: Uint8Array,
): Promise<WorkingCopyEvidence & { byteSize: number; sha256: string }> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return Object.freeze({ path, byteSize: bytes.length, sha256 });
}

export async function matchesWorkingCopyEvidence(
  bytes: Uint8Array,
  evidence: WorkingCopyEvidence,
): Promise<boolean> {
  if ('expectedRaw' in evidence) {
    const expected = evidence.expectedRaw;
    if (bytes.length !== expected.length) return false;
    for (let index = 0; index < bytes.length; index++) {
      if (bytes[index] !== expected[index]) return false;
    }
    return true;
  }
  if (bytes.length !== evidence.byteSize) return false;
  return (await freezeWorkingCopyEvidence(evidence.path, bytes)).sha256 === evidence.sha256;
}

export function captureWorkingCopyRequest(
  input: SettledWorkingCopyRemoval,
): SettledWorkingCopyRemoval {
  const copyEvidence = (evidence: WorkingCopyEvidence): WorkingCopyEvidence =>
    'expectedRaw' in evidence
      ? { path: evidence.path, expectedRaw: Uint8Array.from(evidence.expectedRaw) }
      : { path: evidence.path, byteSize: evidence.byteSize, sha256: evidence.sha256 };

  return {
    kind: input.kind,
    root: input.root,
    directories: [...input.directories],
    files: input.files.map(copyEvidence),
    ...(input.guards ? { guards: input.guards.map(copyEvidence) } : {}),
  };
}

function validEvidence(evidence: WorkingCopyEvidence): boolean {
  return 'expectedRaw' in evidence
    ? evidence.expectedRaw instanceof Uint8Array
    : Number.isSafeInteger(evidence.byteSize) &&
        evidence.byteSize >= 0 &&
        /^[a-f0-9]{64}$/.test(evidence.sha256);
}

export function isBootstrapRecordRetirement(
  request: SettledWorkingCopyRemoval,
  inspectSuffix = false,
): boolean {
  const { root, files, guards } = request;
  const paths = createWorkspacePaths(artifactWorkspaceRoot(root));
  if (request.kind !== 'json-replacement') return false;
  if (!root.startsWith(`${paths.V3_ARTIFACTS}/`) || !isJsonStagingRoot(root)) return false;
  if (files.length !== 0 && files.length !== 2 && !(inspectSuffix && files.length === 1)) {
    return false;
  }
  // A partial inspection can accept only the remaining tail, never a reordered pair.
  const records = ['bootstrap.json', 'settled.json'];
  const offset = records.length - files.length;
  return files.every((file, index) => file.path === `${root}/${records[offset + index]}`) &&
    guards?.length === 1 && guards[0].path === paths.V3_MARKER;
}

function workingCopyParent(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

async function validRequest(request: SettledWorkingCopyRemoval): Promise<boolean> {
  const locationPaths = createWorkspacePaths(artifactWorkspaceRoot(request.root));
  const { kind, root, directories, files, guards } = request;
  if (kind === 'epub-import' ? !isImportStageRoot(root) : !isJsonStagingRoot(root)) {
    return false;
  }

  const rootPrefix = `${root}/`;
  const directorySet = new Set(directories);
  if (!directorySet.has(root) || directorySet.size !== directories.length) return false;
  if (new Set(files.map(({ path }) => path)).size !== files.length) return false;
  if (directories.some((path) =>
    (path !== root && !path.startsWith(rootPrefix)) || !isEmptyWorkingCopyDirectory(path),
  )) return false;
  if (guards?.some((guard) => !validEvidence(guard) ||
    (guard.path !== locationPaths.V3_MARKER && !guard.path.startsWith(`${locationPaths.V3_ROOT}/`))
  )) return false;

  if (kind === 'highlight-transaction') {
    const file = files[0];
    if (
      !isInternalArtifactRoot(root) ||
      !artifactBasename(root).startsWith('ob-ebook-staging-') ||
      directories.length !== 1 ||
      files.length !== 1 ||
      !file ||
      !file.path.startsWith(rootPrefix) ||
      !validEvidence(file) ||
      !guards
    ) return false;

    const match = /^([A-Za-z0-9_-]{1,128})\.highlight\.json$/.exec(
      file.path.slice(rootPrefix.length),
    );
    const bookId = match?.[1];
    if (!bookId) return false;

    const marker = guards.find(({ path }) => path === locationPaths.V3_MARKER);
    const notePattern = locationPaths.pattern(/^notes\/[^/]+\.md$/);
    const note = guards.find(({ path }) =>
      notePattern.test(path) && !locationPaths.validateV3PhysicalPath(path),
    );
    const bookPath = locationPaths.v3BookPath(bookId, 'books');
    if (!marker || !('expectedRaw' in marker) || !note || !guards.some(({ path }) => path === bookPath)) {
      return false;
    }

    const authority = decodeBookNoteAuthorityMarker(marker.expectedRaw);
    if (authority?.schemaVersion === 3) return guards.length === 3;
    if (authority?.schemaVersion !== 2 || guards.length !== 5) return false;

    // Schema 2 needs the two persisted ownership records as well as the live authorities.
    const workspacePrefix = `${locationPaths.V3_ROOT}/`;
    const slots = await bookNoteOwnershipFiles(
      authority.workspaceId,
      bookId,
      note.path.slice(workspacePrefix.length),
    );
    for (const slot of slots) {
      const guard = guards.find(({ path }) => path === `${workspacePrefix}${slot.path}`);
      if (!guard || !(await matchesWorkingCopyEvidence(slot.bytes, guard))) return false;
    }
    return true;
  }

  return files.every((file) => {
    if (!validEvidence(file) || !directorySet.has(workingCopyParent(file.path))) return false;
    const relative = file.path.slice(rootPrefix.length);
    switch (kind) {
      case 'json-replacement':
        return isBootstrapRecordRetirement(request, true) || /^workspace\/(?:books|states)\/[A-Za-z0-9_-]{1,128}\.json\.old$/.test(relative);
      case 'book-notes':
        return relative === 'notes/previous.md' || relative === 'notes/proposed.md';
      default:
        return /^workspace\/import(?:-source|-note|-settled)?\.json$/.test(relative);
    }
  });
}

export async function inspectWorkingCopy(
  vault: VaultAdapter,
  request: SettledWorkingCopyRemoval,
  context: OperationContext,
): Promise<Result<true>> {
  if (!(await validRequest(request))) {
    return errorResult(context.operationId, createDomainError('security-rejected', {
      message: 'invalid working-copy retirement scope',
    }));
  }

  const changedMembers = () => errorResult<true>(context.operationId, createDomainError('conflict', {
    message: 'working copy has unknown or changed members; retained',
  }));
  for (const directory of request.directories) {
    // Preserve file and directory entries separately: two claims on one path are not one member.
    const expected: { path: string; kind: 'folder' | 'file' }[] = [];
    for (const path of request.directories) {
      if (path !== directory && workingCopyParent(path) === directory) {
        expected.push({ path, kind: 'folder' });
      }
    }
    for (const { path } of request.files) {
      if (workingCopyParent(path) === directory) expected.push({ path, kind: 'file' });
    }

    const listed = await vault.list(directory, context);
    if (!listed.ok) return errorResult(context.operationId, listed.error);
    if (listed.value.length !== expected.length) return changedMembers();

    const seen = new Set<string>();
    for (const { path, kind } of listed.value) {
      if (seen.has(path) || !expected.some(member => member.path === path && member.kind === kind)) {
        return changedMembers();
      }
      seen.add(path);
    }
  }

  for (const evidence of [...request.files, ...(request.guards ?? [])]) {
    const read = await vault.read(evidence.path, context);
    if (!read.ok) return errorResult(context.operationId, read.error);
    if (!(await matchesWorkingCopyEvidence(read.value, evidence))) {
      return errorResult(context.operationId, createDomainError('conflict', {
        message: 'working-copy bytes changed; retained',
      }));
    }
  }
  return okResult(context.operationId, true);
}

export async function retireSettledWorkingCopy(
  vault: VaultAdapter,
  input: SettledWorkingCopyRemoval,
  context: OperationContext,
  isCurrent?: () => boolean,
): Promise<WriteReceipt> {
  const paths = workspacePaths(vault);
  let phase: ArtifactPhase = 'inspection';
  let diagnosticPath = input.root;
  const retained = (
    reason: string,
    error: unknown,
  ): WriteReceipt => ({
    cleanup: {
      status: 'retained',
      path: input.root,
      reason,
      diagnostic: artifactDiagnostic({
        kind: input.kind,
        phase,
        disposition: 'retained',
        context,
        path: diagnosticPath,
        error,
      }),
    },
  });
  const unavailable = () => retained('safe-cleanup-unavailable', createDomainError('unsupported'));

  try {
    const request = captureWorkingCopyRequest(input);
    const inspected = await inspectWorkingCopy(vault, request, context);
    if (!inspected.ok) return retained(inspected.error.code, inspected.error);

    if (isCurrent && !isCurrent()) return retained('stale', createDomainError('stale'));
    phase = 'retirement';
    const guardedEmptySettlement =
      vault.removeSettledWorkingCopy &&
      request.guards &&
      (request.guards.length >= 2 || isBootstrapRecordRetirement(request)) &&
      request.guards.some(({ path }) => path === paths.V3_MARKER);

    if (
      request.files.length > 0 ||
      guardedEmptySettlement ||
      (!vault.removeEmptyTemporaryDirectory && vault.retireWorkingCopy)
    ) {
      let retired: Result<WriteReceipt>;
      if (vault.removeSettledWorkingCopy) {
        retired = await vault.removeSettledWorkingCopy(request, context, isCurrent);
      } else if (vault.retireWorkingCopy) {
        // The legacy port needs raw evidence; do not hand it bytes that failed revalidation.
        const hydrate = async (
          evidence: WorkingCopyEvidence,
        ): Promise<{ path: string; expectedRaw: Uint8Array }> => {
          const read = await vault.read(evidence.path, context);
          if (!read.ok) throw new Error('working-copy evidence unreadable', { cause: read.error });
          if (!(await matchesWorkingCopyEvidence(read.value, evidence))) {
            throw new Error('working-copy evidence changed', { cause: createDomainError('conflict') });
          }
          return { path: evidence.path, expectedRaw: read.value };
        };
        const hydrated = {
          kind: request.kind,
          root: request.root,
          directories: request.directories,
          files: await Promise.all(request.files.map(hydrate)),
          ...(request.guards ? { guards: await Promise.all(request.guards.map(hydrate)) } : {}),
        };
        if (isCurrent && !isCurrent()) return retained('stale', createDomainError('stale'));
        retired = await vault.retireWorkingCopy(hydrated, context, isCurrent);
      } else {
        return unavailable();
      }
      return retired.ok
        ? { cleanup: { status: 'retired', path: request.root } }
        : retained(retired.error.code, retired.error);
    }

    if (!vault.removeEmptyTemporaryDirectory) return unavailable();
    phase = 'directory-removal';
    const deepestFirst = [...request.directories].sort(
      (first, second) => second.split('/').length - first.split('/').length,
    );
    for (const directory of deepestFirst) {
      diagnosticPath = directory;
      if (isCurrent && !isCurrent()) return retained('stale', createDomainError('stale'));
      const removed = await vault.removeEmptyTemporaryDirectory(directory, context, isCurrent);
      if (!removed.ok) return retained(removed.error.code, removed.error);
    }
    return { cleanup: { status: 'retired', path: request.root } };
  } catch (error) {
    return retained('cleanup-failed', error);
  }
}
