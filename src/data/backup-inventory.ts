import { inventoryAllowsMember } from "./backup-member-policy";
import { workspacePaths } from "./v3-paths";
import type { VaultAdapter, VaultEntry } from "./adapter-contracts";
import {
  createDomainError, errorResult, invalidInput, isDomainError, isSafeRelativePath, isStableId, okResult,
  type DomainError, type OperationContext, type Result,
} from "./contracts";
import type {
  BackupInventory, BackupInventoryFile, BackupInventoryIssue, BackupInventoryRequest,
  ImportInventory, JsonReplacementInventory,
} from "./reader-data-contracts";
import {
  validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3,
  type BookDocumentV3, type ReadingStateV3, type WorkspaceMarkerV3,
} from "./v3-models";
import { isJsonStagingRoot, V3_DIRECTORIES } from "./v3-paths";
import { inspectBookNoteIdentityV3 } from "./book-notes-v3";
import { bookNoteOwnershipFiles, isBookNoteOwnershipLeaf } from "./book-note-ownership";
import { parseSemanticBookNoteV3, type ParsedSemanticBookNoteV3 } from "./book-notes-v3-semantic";
import { classifyReadingStatsArtifactMember, isReadingStatsArtifactDirectory, READING_STATS_ARTIFACT_PATH,
  READING_STATS_ARTIFACT_MAX_BYTES, validateReadingStatsArtifactMember } from "./reading-stats-artifact";

type Kind = BackupInventoryFile["kind"];
/** Parsed member evidence shared by live inventory and the independent package reader. No retained raw EPUB bytes. */
export interface BackupAssessmentMember extends BackupInventoryFile {
  id?: string;
  book?: BookDocumentV3;
  state?: ReadingStateV3;
  note?: ParsedSemanticBookNoteV3;
  marker?: WorkspaceMarkerV3;
  /** Independently derived from BookDocument; never decoded from a purported ownership member. */
  ownershipClaims?: readonly BackupInventoryFile[];
  invalid?: string;
}

interface RetainedQueries {
  queryImports(context: OperationContext): Promise<Result<ImportInventory>>;
  queryJsonReplacements(context: OperationContext): Promise<Result<JsonReplacementInventory>>;
}

function backupError(code: Parameters<typeof createDomainError>[0], message?: string): DomainError {
  return createDomainError(code, { message });
}

function backupException(code: DomainError['code'], message?: string): Error {
  return Object.assign(new Error(message), backupError(code, message));
}

function backupUnwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  const failure = new Error(result.error.message ?? result.error.code);
  throw Object.assign(failure, result.error);
}

async function backupHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function backupCompare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function backupPortable(path: string): string { return path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC'); }
function backupSafePath(path: unknown): string {
  try { return typeof path === 'string' && !path.includes(':') && isSafeRelativePath(path) ? path : '.'; }
  catch { return '.'; }
}

export function captureBackupInventoryRequest(value: unknown): BackupInventoryRequest | undefined {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return undefined;
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string' || (key !== 'profile' && key !== 'bookId'))) return undefined;
    if (!keys.includes('profile')) return undefined;
    const data = (key: string): PropertyDescriptor | undefined => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      return d?.enumerable === true && Object.prototype.hasOwnProperty.call(d, 'value') ? d : undefined;
    };
    const profile: unknown = data('profile')?.value;
    if (profile !== 'knowledge' && profile !== 'workspace' && profile !== 'full') return undefined;
    if (!keys.includes('bookId')) return { profile };
    const bookId: unknown = data('bookId')?.value;
    return typeof bookId === 'string' && isStableId(bookId) ? { profile, bookId } : undefined;
  } catch { return undefined; }
}

export async function inspectBackupMember(
  entry: { path: string; kind: Kind; id?: string }, bytes: Uint8Array, workspaceId: string, parse = true,
): Promise<BackupAssessmentMember> {
  const base: BackupAssessmentMember = { ...entry, bytes: bytes.byteLength, sha256: await backupHash(bytes) };
  if (!parse || entry.kind === 'source' || entry.kind === 'ownership') return base;

  if (entry.kind === 'reading-stats') {
    if (bytes.byteLength > READING_STATS_ARTIFACT_MAX_BYTES) base.invalid = 'reading-stats-member-too-large';
    else {
      const prefix = `${READING_STATS_ARTIFACT_PATH}/`;
      const suffix = entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : '';
      if (!suffix || !classifyReadingStatsArtifactMember(suffix) ||
          !validateReadingStatsArtifactMember(suffix, workspaceId, bytes)) {
        base.invalid = 'invalid-reading-stats-member';
      }
    }
    return base;
  }

  if (entry.kind === 'note') {
    const identity = inspectBookNoteIdentityV3(bytes);
    if (!identity.ok || typeof identity.value.bookId !== 'string') {
      base.invalid = 'invalid-note-identity'; return base;
    }
    base.id = identity.value.bookId;
    const note = await parseSemanticBookNoteV3(bytes, identity.value.bookId, workspaceId);
    if (!note.ok) base.invalid = 'invalid-note';
    else base.note = note.value;
    return base;
  }

  let json: unknown;
  try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { base.invalid = 'invalid-json'; return base; }

  if (entry.kind === 'workspace') {
    const document = validateBookDocumentV3(json);
    if (!document.ok) { base.invalid = 'invalid-document'; return base; }
    base.book = document.value;
    if (document.value.bookId !== entry.id) { base.invalid = 'identity-mismatch'; return base; }
    const notePath = document.value.note?.path;
    if (typeof notePath === 'string' && !notePath.includes(':')) {
      const claims = await bookNoteOwnershipFiles(workspaceId, document.value.bookId, notePath);
      const sha256 = await backupHash(claims[0].bytes); // Both slots contain the same canonical bytes.
      base.ownershipClaims = claims.map((claim) => ({
        path: claim.path, kind: 'ownership', bytes: claim.bytes.byteLength, sha256,
      }));
    }
  } else if (entry.kind === 'state') {
    const state = validateReadingStateV3(json);
    if (!state.ok) base.invalid = 'invalid-document';
    else {
      base.state = state.value;
      if (state.value.bookId !== entry.id) base.invalid = 'identity-mismatch';
    }
  } else if (entry.kind === 'marker') {
    const marker = validateWorkspaceMarkerV3(json);
    if (!marker.ok) base.invalid = 'invalid-marker';
    else {
      base.marker = marker.value;
      if (marker.value.workspaceId !== workspaceId) {
        const message = 'workspace marker identity changed';
        throw backupException('conflict', message);
      }
    }
  }
  return base;
}

export async function inspectBackupInventory(
  vault: VaultAdapter, workspaceId: string, request: BackupInventoryRequest,
  context: OperationContext, retained: RetainedQueries,
): Promise<Result<BackupInventory>> {
  const paths = workspacePaths(vault);
  const captured = captureBackupInventoryRequest(request);
  const ctx = { ...context };
  const operationId = ctx.operationId;
  if (!captured || !isStableId(workspaceId) || (ctx.bookId !== undefined && ctx.bookId !== captured.bookId)) {
    return errorResult(operationId, invalidInput('invalid backup inventory profile or scope'));
  }
  const root = paths.V3_ROOT;
  const artifact = paths.V3_ARTIFACTS;
  const artifactRelative = artifact.startsWith(`${root}/`) ? artifact.slice(root.length + 1) : '';
  const wholeLibrary = captured.profile === 'full' && captured.bookId === undefined;
  const cmpTuple = (a: unknown, b: unknown): number => backupCompare(JSON.stringify(a), JSON.stringify(b));
  const fail = (cause: unknown): Result<BackupInventory> => {
    if (ctx.signal.aborted) return errorResult(operationId, backupError('cancelled'));
    try {
      if (cause && typeof cause === 'object') {
        const descriptors = Object.getOwnPropertyDescriptors(cause);
        const fields: Record<string, unknown> = {};
        for (const key of ['code', 'retryable', 'userAction', 'message', 'cause']) {
          const descriptor = descriptors[key];
          if (descriptor && 'value' in descriptor) fields[key] = descriptor.value;
        }
        if (isDomainError(fields)) return errorResult(operationId, fields);
      }
    } catch { /* Partial reflection is not complete provider evidence. */ }
    return errorResult(operationId, createDomainError('failed', { message: 'backup inventory inspection failed', cause }));
  };
  const check = (): void => { if (ctx.signal.aborted) throw backupException('cancelled'); };
  const checked = async <T>(pending: Promise<Result<T>>): Promise<T> => {
    const received = await pending;
    check();
    return backupUnwrap(received);
  };
  const join = (relative: string): string => `${root}/${relative}`;
  const retainedPass = async (queries: RetainedQueries) => {
    if (!vault.listJsonStagingRoots) {
      throw backupException('unsupported', 'complete backup interruption inspection is unavailable');
    }
    const imports = structuredClone(await checked(queries.queryImports(ctx)));
    const replacements = structuredClone(await checked(queries.queryJsonReplacements(ctx)));
    const roots = structuredClone(await checked(vault.listJsonStagingRoots(ctx)));
    if (!Array.isArray(imports?.imports) || !Array.isArray(imports?.issues) ||
        !Array.isArray(replacements?.replacements) || replacements.workspaceId !== workspaceId) {
      throw backupException('security-rejected', 'invalid retained backup inspection evidence');
    }
    const rootKeys = new Set<string>();
    for (const entry of roots) {
      if (!entry || typeof entry.path !== 'string' || (entry.kind !== 'file' && entry.kind !== 'folder') ||
          !isJsonStagingRoot(entry.path) || rootKeys.has(backupPortable(entry.path))) {
        throw backupException('security-rejected', 'invalid retained backup inspection evidence');
      }
      rootKeys.add(backupPortable(entry.path));
    }
    const strings = (rows: readonly unknown[]): string[] => rows.map((row) => JSON.stringify(row)).sort(backupCompare);
    const evidence = JSON.stringify([
      strings(imports.imports), strings(imports.issues), strings(replacements.replacements),
      roots.map((entry) => [entry.path, entry.kind]).sort(cmpTuple),
    ]);
    return { imports, replacements, roots, evidence };
  };
  const listing = (physical: string) => {
    check();
    return checked(vault.list(physical, ctx));
  };
  const scanLayout = async () => {
    const evidence: unknown[][] = [];
    const issues: { path: string; rule: string }[] = [];
    const candidates = new Map<string, { path: string; physical: string; kind: Kind; id?: string }>();
    const copies = new Map<string, { path: string; id: string }>();
    const reached = new Set<string>();
    const fixed = new Set<string>(V3_DIRECTORIES);
    let markerExists = false, artifactFolder = false;
    const issue = (path: unknown, rule: string): void => { issues.push({ path: backupSafePath(path), rule }); };
    const direct = (entry: VaultEntry, parent: string, relParent: string) => {
      const prefix = `${parent}/`;
      if (typeof entry.path !== 'string' || !entry.path.startsWith(prefix)) return undefined;
      const leaf = entry.path.slice(prefix.length), relative = relParent ? `${relParent}/${leaf}` : leaf;
      if (!leaf || leaf.includes('/') || !isSafeRelativePath(relative) || relative.includes(':')) return undefined;
      return { leaf, relative };
    };
    const display = (entry: VaultEntry, parent: string, relParent: string): string => {
      if (!entry.path.startsWith(`${parent}/`)) return '.';
      const leaf = entry.path.slice(parent.length + 1);
      return leaf && relParent ? `${relParent}/${leaf}` : leaf || '.';
    };
    const add = (relative: string, physical: string, kind: Kind, id?: string): void => {
      candidates.set(relative, { path: relative, physical, kind, id });
    };
    const classify = (entries: readonly VaultEntry[], parent: string, relParent: string): void => {
      const portable = new Map<string, { physical: string; relative: string }>(), physical = new Set<string>();
      for (const e of entries) {
        if (e.path !== artifact) evidence.push([relParent, e.path, e.kind]);
        const shown = display(e, parent, relParent);
        if (physical.has(e.path)) issue(shown, 'duplicate-entry');
        physical.add(e.path);
        const key = backupPortable(e.path), previous = portable.get(key);
        if (previous && previous.physical !== e.path) {
          issue(shown, 'portable-name-collision'); issue(previous.relative, 'portable-name-collision');
        }
        portable.set(key, { physical: e.path, relative: e.path.slice(root.length + 1) });
        const d = direct(e, parent, relParent);
        if (!d) { issue(shown, 'unknown-member'); continue; }
        const { leaf, relative } = d;
        if (fixed.has(relative)) {
          if (e.kind !== 'folder') issue(relative, 'invalid-member-kind'); else reached.add(relative);
          continue;
        }
        if (relative === artifactRelative && e.path === artifact) {
          if (e.kind !== 'folder') issue(relative, 'invalid-member-kind'); else artifactFolder = true;
          continue;
        }
        if (relParent === 'workspace' && leaf === 'workspace.json') {
          if (e.kind !== 'file') issue(relative, 'invalid-member-kind');
          else { markerExists = true; add(relative, e.path, 'marker'); }
          continue;
        }
        if (relParent === 'workspace/states') {
          const copy = paths.classifyReadingStateCopy(e.path, e.kind);
          if (copy) { copies.set(relative, { path: relative, id: copy.bookId }); continue; }
        }
        if (relParent === 'library' && leaf.endsWith('.epub') && leaf.length > 5) {
          if (e.kind !== 'file') issue(relative, 'invalid-member-kind'); else add(relative, e.path, 'source');
          continue;
        }
        if (relParent === 'notes' && leaf.endsWith('.md') && leaf.length > 3) {
          if (e.kind !== 'file') issue(relative, 'invalid-member-kind'); else add(relative, e.path, 'note');
          continue;
        }
        if (relParent === 'workspace/books' && isBookNoteOwnershipLeaf(leaf)) {
          if (e.kind !== 'file') issue(relative, 'invalid-member-kind'); else add(relative, e.path, 'ownership');
          continue;
        }
        if (relParent === 'workspace/books' || relParent === 'workspace/states') {
          if (leaf.endsWith('.json')) {
            const id = leaf.slice(0, -5);
            if (id && isStableId(id)) {
              if (e.kind !== 'file') issue(relative, 'invalid-member-kind');
              else add(relative, e.path, relParent === 'workspace/books' ? 'workspace' : 'state', id);
              continue;
            }
          }
        }
        issue(relative, 'unknown-member');
      }
    };

    classify(await listing(root), root, '');
    for (const relative of V3_DIRECTORIES) if (reached.has(relative)) classify(await listing(join(relative)), join(relative), relative);
    for (const relative of V3_DIRECTORIES) if (!reached.has(relative)) issue(relative, 'missing-directory');
    if (!markerExists) issue('workspace/workspace.json', 'marker-missing');

    if (wholeLibrary && artifactFolder) {
      const statsRoot = READING_STATS_ARTIFACT_PATH;
      const queue = [artifactRelative];
      for (const parent of queue) {
        const entries = await listing(join(parent));
        const seen = new Set<string>();
        for (const entry of entries) {
          const prefix = join(parent) + '/';
          const leaf = entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : '';
          if (!leaf || leaf.includes('/')) continue;
          const relative = `${parent}/${leaf}`;
          const insideStats = parent !== artifactRelative;
          const suffix = relative.slice(statsRoot.length + 1);
          const file = insideStats && !!classifyReadingStatsArtifactMember(suffix);
          const folder = relative === statsRoot || insideStats && isReadingStatsArtifactDirectory(suffix);
          const key = backupPortable(relative);
          if (!file && !folder) {
            const folded = backupPortable(suffix);
            if (key === statsRoot || insideStats && (classifyReadingStatsArtifactMember(folded) ||
                suffix.includes('/') && isReadingStatsArtifactDirectory(folded))) {
              issues.push({ path: relative, rule: 'portable-name-collision' });
            }
            continue;
          }
          if (seen.has(key)) { issues.push({ path: relative, rule: 'duplicate-or-portable-name-collision' }); continue; }
          seen.add(key);
          evidence.push([parent, entry.path, entry.kind]);
          if (entry.kind !== (file ? 'file' : 'folder')) issues.push({ path: relative, rule: 'invalid-member-kind' });
          else if (file) add(relative, entry.path, 'reading-stats');
          else queue.push(relative);
        }
        // A stats alias or ambiguity cannot authorize descending into any queued role.
        if (issues.some((x) => x.path.startsWith(parent + '/'))) break;
      }
    }

    return {
      candidates: [...candidates.values()].sort((a, b) => backupCompare(a.path, b.path)),
      issues, copies: [...copies.values()].sort((a, b) => backupCompare(a.path, b.path)),
      directoryEvidence: JSON.stringify(evidence.sort(cmpTuple)), markerExists,
    };
  };
  const observation = async (parseMembers: boolean) => {
    // A completed layout read hands off to member reads only if still current.
    const layout = await scanLayout();
    const members: BackupAssessmentMember[] = [];
    for (const { physical, path, kind, id } of layout.candidates) {
      check(); const result = await vault.read(physical, ctx); check();
      if (!result.ok && result.error.code === 'missing') {
        throw backupException('conflict', 'backup member disappeared during observation');
      }
      const bytes = Uint8Array.from(backupUnwrap(result));
      const member = await inspectBackupMember({ path, kind, ...(id === undefined ? {} : { id }) }, bytes, workspaceId, parseMembers);
      check(); members.push(member);
    }
    const tuples = members.map((m) => [m.path, m.kind, m.bytes, m.sha256]);
    const digest = await backupHash(new TextEncoder().encode(JSON.stringify([layout.directoryEvidence, tuples])));
    check();
    return { ...layout, members, digest };
  };

  try {
    if (!retained || typeof retained.queryImports !== 'function' || typeof retained.queryJsonReplacements !== 'function') {
      throw backupException('unsupported', 'complete backup interruption inspection is unavailable');
    }
    const queries = { queryImports: retained.queryImports.bind(retained), queryJsonReplacements: retained.queryJsonReplacements.bind(retained) };
    check();
    const verifyMigration = vault.verifyReadingStatsMigration?.bind(vault);
    if (wholeLibrary && verifyMigration) await checked(verifyMigration(workspaceId, ctx));
    const retainedA = await retainedPass(queries);
    const a = await observation(true);
    const b = await observation(false);
    const retainedB = await retainedPass(queries);
    if (wholeLibrary && verifyMigration) await checked(verifyMigration(workspaceId, ctx));
    const finalListing = await scanLayout();
    if (a.digest !== b.digest || a.directoryEvidence !== finalListing.directoryEvidence ||
        retainedA.evidence !== retainedB.evidence) {
      // Both observations settled: a late abort must not hide established divergence.
      return errorResult(operationId, backupError('conflict', 'backup inventory changed during observation'));
    }
    if (a.markerExists) {
      const markerBytes = await checked(vault.read(`${root}/workspace/workspace.json`, ctx));
      const markerHash = await backupHash(Uint8Array.from(markerBytes));
      const first = a.members.find((member) => member.path === 'workspace/workspace.json' && member.kind === 'marker');
      if (!first || markerHash !== first.sha256) throw backupException('conflict', 'workspace marker changed during backup observation');
    }
    const observationDigest = await backupHash(new TextEncoder().encode(JSON.stringify([
      workspaceId, captured, a.digest, retainedA.evidence,
    ])));
    check();
    return okResult(operationId, buildBackupAssessment({
      members: a.members, layoutIssues: a.issues, copies: a.copies,
      retained: { imports: retainedA.imports, replacements: retainedA.replacements, roots: retainedA.roots },
      workspaceId, request: captured, observationDigest, root,
    }));
  } catch (cause) { return fail(cause); }
}

function buildBackupAssessment(input: {
  members: readonly BackupAssessmentMember[];
  layoutIssues?: readonly { path: string; rule: string }[];
  copies?: readonly { path: string; id: string }[];
  retained?: {
    imports: ImportInventory;
    replacements: JsonReplacementInventory;
    roots: readonly VaultEntry[];
  };
  workspaceId: string;
  request: BackupInventoryRequest;
  observationDigest: string;
  root?: string;
}): BackupInventory {
  type Options = {
    bookId?: string;
    blocking?: boolean;
    knowledgeBlock?: boolean;
  };
  const { members, request } = input;
  const scoped = request.bookId !== undefined;
  const root = input.root === undefined ? 'ob-ebook' : input.root;
  const markerPath = 'workspace/workspace.json';
  const bookPath = (id: string) => `workspace/books/${id}.json`;
  const statePath = (id: string) => `workspace/states/${id}.json`;
  const sanitize = (path: string) =>
    !isSafeRelativePath(path) || path.includes(':') ? '.' : path;
  const fold = (path: string) =>
    path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
  const last = new Map<string, BackupAssessmentMember>();
  for (const member of members) last.set(member.path, member);

  const schema = last.get(markerPath)?.marker?.schemaVersion;
  const ownership = members.filter((m) => m.kind === 'ownership');
  const ownershipLane = schema !== 3 && (schema === 2 || ownership.length > 0);
  const live = input.retained !== undefined;
  const books = members.filter(
    (m) => m.kind === 'workspace' && !!m.book && !m.invalid,
  );
  const scopedBooks = books.filter((m) => !scoped || m.id === request.bookId);
  const notes = members.filter(
    (m) => m.kind === 'note' && typeof m.id === 'string' && m.id.length > 0,
  );
  const noteOwners = new Map<string, BackupAssessmentMember[]>();
  const sourceOwners = new Map<string, BackupAssessmentMember[]>();
  for (const owner of books) {
    const b = owner.book!;
    const nk = fold(b.note.path);
    noteOwners.set(nk, [...(noteOwners.get(nk) ?? []), owner]);
    sourceOwners.set(b.source.path, [
      ...(sourceOwners.get(b.source.path) ?? []),
      owner,
    ]);
  }
  const preferred = (owners: readonly BackupAssessmentMember[]) =>
    (scoped ? owners.find((o) => o.id === request.bookId) : undefined) ??
    owners[0];

  const selected = new Set<string>();
  if (!scoped) {
    for (const m of members) {
      if (live && m.kind === 'source' && !sourceOwners.has(m.path)) continue;
      selected.add(m.path);
    }
  } else {
    selected.add(markerPath);
    selected.add(bookPath(request.bookId!));
    selected.add(statePath(request.bookId!));
    for (const owner of scopedBooks) {
      selected.add(owner.book!.note.path);
      selected.add(owner.book!.source.path);
    }
    for (const note of notes) if (note.id === request.bookId) selected.add(note.path);
    if (ownershipLane) {
      for (const owner of scopedBooks) {
        if (owner.id !== undefined && owner.id === request.bookId) {
          for (const claim of owner.ownershipClaims ?? []) selected.add(claim.path);
        }
      }
    }
  }

  const issues: BackupInventoryIssue[] = [];
  const add = (path: string, rule: string, options: Options = {}) => {
    const affected =
      !scoped ||
      options.bookId === request.bookId ||
      selected.has(path);
    const severity: BackupInventoryIssue['severity'] =
      affected &&
      options.blocking !== false &&
      (request.profile !== 'knowledge' || options.knowledgeBlock === true)
        ? 'error'
        : 'warning';
    const issue: BackupInventoryIssue = { path: sanitize(path), rule, severity };
    if (options.bookId !== undefined) issue.bookId = options.bookId;
    issues.push(issue);
  };
  const ownershipIssue = (path: string) =>
    issues.push({
      path,
      rule: 'unexpected-note-ownership-record',
      severity: request.profile === 'knowledge' ? 'warning' : 'error',
    });
  const raw = (path: string, rule: string, severity: BackupInventoryIssue['severity']) =>
    issues.push({ path: sanitize(path), rule, severity });

  for (const m of members) {
    if (m.invalid) {
      const included = inventoryAllowsMember(
        request.profile,
        m.kind,
        scoped,
        schema === 2,
      );
      add(m.path, m.invalid, { bookId: m.id, knowledgeBlock: included });
    }
  }
  for (const owners of noteOwners.values()) {
    if (owners.length > 1) {
      const o = preferred(owners);
      add(o.book!.note.path, 'duplicate-note-ownership', {
        bookId: o.id,
        knowledgeBlock: true,
      });
    }
  }
  for (const owners of sourceOwners.values()) {
    if (owners.length > 1) {
      const o = preferred(owners);
      add(o.book!.source.path, 'duplicate-source-ownership', { bookId: o.id });
    }
  }
  const ids = new Map<string, BackupAssessmentMember[]>();
  for (const n of notes) ids.set(n.id!, [...(ids.get(n.id!) ?? []), n]);
  for (const group of ids.values()) {
    if (group.length > 1)
      for (const n of group)
        add(n.path, 'duplicate-note-identity', {
          bookId: n.id,
          knowledgeBlock: true,
        });
  }
  for (const n of notes) {
    const owners = noteOwners.get(fold(n.path));
    if (!owners?.length) {
      add(n.path, 'orphan-note', { bookId: n.id, blocking: false });
      if ((n.note?.units ?? []).length)
        add(n.path, 'orphan-unit', { bookId: n.id, blocking: false });
    } else {
      const o = preferred(owners);
      if (owners.some((x) => x.book!.note.path !== n.path))
        add(n.path, 'note-path-spelling-mismatch', {
          bookId: o.id,
          knowledgeBlock: true,
        });
      if (owners.some((x) => x.id !== n.id))
        add(n.path, 'note-identity-mismatch', {
          bookId: o.id,
          knowledgeBlock: true,
        });
    }
  }
  const validIds = new Set(books.map((b) => b.id));
  for (const m of members) {
    if (m.kind === 'state' && !validIds.has(m.id))
      add(m.path, 'orphan-state', { bookId: m.id, blocking: false });
    if (m.kind === 'source' && !sourceOwners.has(m.path))
      add(m.path, 'orphan-source', { blocking: false });
  }

  for (const owner of scopedBooks) {
    const b = owner.book!;
    const source = last.get(b.source.path);
    if (!source || source.kind !== 'source')
      add(b.source.path, 'source-missing', {
        bookId: owner.id,
        blocking: request.profile === 'full',
      });
    else if (
      source.bytes !== b.source.byteSize ||
      source.sha256 !== b.source.sha256.toLowerCase()
    )
      add(b.source.path, 'source-changed', {
        bookId: owner.id,
        blocking: request.profile === 'full',
      });

    const canonicalState = statePath(owner.id!);
    if (!last.has(canonicalState)) add(canonicalState, 'state-missing', { bookId: owner.id });

    const tombstones = b.tombstones ?? [];
    const pendingDeletes = tombstones.some((t) => t.status === 'pending');
    const noteMember = last.get(b.note.path);
    if (!noteMember) {
      if (b.annotations.length || pendingDeletes)
        add(b.note.path, 'note-missing', { bookId: owner.id, knowledgeBlock: true });
      else if (schema === 3) add(b.note.path, 'note-missing', { bookId: owner.id });
      else add(b.note.path, 'note-not-materialized', { bookId: owner.id, blocking: false });
    } else if (noteMember.kind !== 'note' || noteMember.id !== owner.id) {
      add(b.note.path, 'note-identity-mismatch', {
        bookId: owner.id,
        knowledgeBlock: true,
      });
    }

    const unitMap = new Map<string, ParsedSemanticBookNoteV3['units'][number]>();
    for (const unit of noteMember?.note?.units ?? []) unitMap.set(unit.annotationId, unit);
    const annotationIds = new Set(b.annotations.map((a) => a.annotationId));
    const tombstoneIds = new Set(tombstones.map((t) => t.annotationId));
    for (const a of b.annotations) {
      const unit = unitMap.get(a.annotationId);
      const pending = a.projectionState === 'pending';
      if (pending) add(owner.path, 'pending-annotation', { bookId: owner.id, blocking: false });
      if (pending && !unit)
        add(b.note.path, 'pending-missing-projection', { bookId: owner.id, blocking: false });
      if (pending && unit && unit.excerpt !== a.excerpt)
        add(b.note.path, 'projection-conflict', { bookId: owner.id, blocking: false });
      if (a.projectionState === 'detached' || (noteMember?.note !== undefined && !unit))
        add(b.note.path, 'detached-annotation', { bookId: owner.id, blocking: false });
    }
    for (const unit of unitMap.values()) {
      if (!annotationIds.has(unit.annotationId) && !tombstoneIds.has(unit.annotationId))
        add(b.note.path, 'orphan-unit', { bookId: owner.id, blocking: false });
    }
    for (const tombstone of tombstones) {
      add(
        owner.path,
        tombstone.status === 'pending' ? 'pending-deletion' : 'finalized-deletion',
        { bookId: owner.id, blocking: false },
      );
      const unit = unitMap.get(tombstone.annotationId);
      if (unit && (tombstone.status === 'finalized' || tombstone.expectedEntryHash !== unit.entryHash))
        add(b.note.path, 'deletion-conflict', { bookId: owner.id });
    }
  }

  if (scoped && !scopedBooks.length) {
    const hasNote = notes.some((n) => n.id === request.bookId && !n.invalid);
    add(bookPath(request.bookId!), 'book-unavailable', {
      bookId: request.bookId,
      knowledgeBlock: !hasNote,
    });
  }

  if (schema === 3) {
    for (const m of ownership) ownershipIssue(m.path);
  } else if (ownershipLane) {
    const expected = new Set<string>();
    for (const owner of books) {
      if (owner.ownershipClaims === undefined) {
        add(owner.path, 'invalid-note-ownership-binding', { bookId: owner.id });
        continue;
      }
      for (const claim of owner.ownershipClaims) {
        expected.add(claim.path);
        const actual = last.get(claim.path);
        if (!actual && schema === 2)
          add(claim.path, 'note-ownership-record-missing', { bookId: owner.id });
        else if (
          actual &&
          (actual.kind !== claim.kind || actual.bytes !== claim.bytes || actual.sha256 !== claim.sha256)
        ) add(claim.path, 'note-ownership-record-mismatch', { bookId: owner.id });
      }
    }
    for (const m of ownership) {
      if (!expected.has(m.path) || (schema !== 2 && !live)) ownershipIssue(m.path);
    }
  }

  for (const copy of input.copies ?? []) {
    add(copy.path, 'numeric-state-copy-excluded', { bookId: copy.id, blocking: false });
    if (!last.has(statePath(copy.id)))
      add(statePath(copy.id), 'numeric-state-copy-canonical-missing', { bookId: copy.id });
  }
  if (input.retained) {
    for (const row of input.retained.imports.imports) {
      if (scoped && row.bookId !== request.bookId) continue;
      const blocking = request.profile !== 'knowledge' && row.status !== 'published';
      add(bookPath(row.bookId), `import-${row.status}`, {
        bookId: row.bookId,
        blocking,
      });
    }
    for (const row of input.retained.imports.issues)
      raw(row.path, `import-inspection:${row.reason}`, request.profile === 'knowledge' ? 'warning' : 'error');
    const prefix = `${root}/`;
    for (const row of input.retained.replacements.replacements) {
      if (scoped && row.bookId !== request.bookId) continue;
      const path = row.canonicalPath.startsWith(prefix) ? row.canonicalPath.slice(prefix.length) : row.canonicalPath;
      add(path, 'json-replacement-canonical-missing', { bookId: row.bookId });
    }
    for (const entry of input.retained.roots)
      add(entry.path, 'retained-json-root-excluded', { blocking: false });
    add('.', 'retained-artifacts-excluded', { blocking: false });
  }

  for (const layout of input.layoutIssues ?? []) {
    const directory = ['notes', 'workspace', 'workspace/books', 'workspace/states'].includes(layout.path);
    const affected = !scoped || selected.has(layout.path) || directory || (request.profile === 'full' && layout.path === 'library');
    issues.push({ path: layout.path, rule: layout.rule, severity: affected ? 'error' : 'warning' });
  }
  if (request.profile === 'knowledge') add('.', 'knowledge-not-activatable', { blocking: false });
  if (scoped) add('.', 'single-book-scope-not-library-protection', { blocking: false });

  const selectedMembers = members.filter((m) => selected.has(m.path));
  const files = members.filter((m) => {
    if (!selected.has(m.path)) return false;
    return inventoryAllowsMember(request.profile, m.kind, scoped, schema === 2);
  }).map(({ path, kind, bytes, sha256 }) => ({ path, kind, bytes, sha256 }));
  const count = (kind: Kind) => selectedMembers.filter((m) => m.kind === kind).length;
  const counts = {
    books: count('workspace'), notes: count('note'), states: count('state'), sources: count('source'),
    annotations: scopedBooks.reduce((n, m) => n + m.book!.annotations.length, 0),
    bookmarks: scopedBooks.reduce((n, m) => n + (m.book!.bookmarks?.length ?? 0), 0),
    pendingAnnotations: scopedBooks.reduce((n, m) => n + m.book!.annotations.filter((a) => a.projectionState === 'pending').length, 0),
    pendingDeletions: scopedBooks.reduce((n, m) => n + (m.book!.tombstones ?? []).filter((t) => t.status === 'pending').length, 0),
    finalizedDeletions: scopedBooks.reduce((n, m) => n + (m.book!.tombstones ?? []).filter((t) => t.status === 'finalized').length, 0),
  };
  issues.sort((a, b) => backupCompare(JSON.stringify(a), JSON.stringify(b)));
  const captured: BackupInventoryRequest = { profile: request.profile, ...(request.bookId === undefined ? {} : { bookId: request.bookId }) };
  return {
    workspaceId: input.workspaceId,
    ...captured,
    files,
    issues,
    counts,
    canPackage: issues.every((i) => i.severity !== 'error'),
    observationDigest: input.observationDigest,
  };
}

export function assessBackupMembers(
  members: readonly BackupAssessmentMember[],
  workspaceId: string,
  profile: BackupInventoryRequest['profile'],
  observationDigest: string,
): BackupInventory {
  return buildBackupAssessment({ members, workspaceId, request: { profile }, observationDigest });
}
