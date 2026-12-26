import type { BookRecordImportArtifactWitness, VaultAdapter } from "./adapter-contracts";
import { captureBookRecordImportArtifacts, openBookRecordImportArtifacts } from "./workspace-artifacts-record-import";
import { BACKUP_STREAM_LIMITS } from "./backup-transfer";
import { discoverBackupPackages } from "./backup-discovery";
import { isBackupSourceId, openBackupArchiveSource, openBackupVaultSource, resolveBackupSource, type VerifiedBackupSource } from "./backup-source";
import { inspectBookNoteIdentityV3 } from "./book-notes-v3";
import { createEmptyBookNoteV3, parseSemanticBookNoteV3, rebindImportedBookNoteV3 } from "./book-notes-v3-semantic";
import { createDomainError, errorResult, isResult, isSafeRelativePath, okResult, operationContextError, sameJsonValue,
  type DomainError, type OperationContext, type Result } from "./contracts";
import { captureBookSourceTarget, inspectBookSourceSlot, type BookSourceTarget } from "./library-source-recovery";
import type { createLibrarySourceRecovery } from "./library-source-recovery-service";
import { verifyNoRetainedBookWork } from "./retained-book-work";
import { matchesBookSource, sha256Hex } from "./source-bytes";
import { compareReplaceableState, latestRecordedBookChange, sameBookReadingRecords, sameReplaceableReadingState,
  type BookRecordChangeEvidence, type BookRecordDifference } from "./reading-record-comparison";
import { validateBookDocumentTransitionV3, validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3,
  type BookDocumentV3, type ReadingStateV3 } from "./v3-models";
import { isBackupRoot, portableSourcePathKey, workspacePaths } from "./v3-paths";
import { bookRecordReplacementPrefix, observeBookRecordImport, pendingBookRecordImportError, recordImportBytes, recordImportRaw,
  recordImportText, recordImportUuid, type BookRecordImportEvidence, type BookRecordReplacementEvidence,
  type BookRecordJournalSummary, type RecordImportRole } from "./book-record-import-evidence";
export type { BookRecordChangeEvidence, BookRecordDifference } from "./reading-record-comparison";
import type { BackupArchiveSource, WorkspaceStore } from "./reader-data-contracts";

/** Fixed row from Backup: only this BookId and these verified manifest bytes. */
export interface SelectedBookRecordBackup {
  kind: "selected-backup";
  root: string;
  manifestSha256: string;
  bookId: string;
}
export type BookRecordImportSelection = { kind: "vault"; root: string } | { kind: "archive"; archive: BackupArchiveSource; name: string } | SelectedBookRecordBackup;
export interface BookRecordImportBackup { root: string; createdAt: string }
export interface BookRecordSummary extends BookRecordJournalSummary {
  /** Latest retained business timestamp, not the exact last edit. Omitted if unknown. */
  lastRecordedChange?: BookRecordChangeEvidence;
}
interface BookRecordComparison {
  current: BookRecordSummary;
  backup: BookRecordSummary;
  /** Omitted during recovery if original content is no longer available. */
  differences?: readonly BookRecordDifference[];
  /** Bounded plain text from the same verified Note tuple, for the fixed Backup review only. */
  noteExcerpts?: { current: string; backup: string };
}
export interface BookRecordImportCandidate {
  bookId: string; title: string; annotations: number; bookmarks: number; savedPosition: boolean; token?: string; continuing?: true;
  missingOnly?: readonly ("note" | "state")[];
  alreadyCurrent?: true;
  existingOriginalMissing?: true;
  comparison?: BookRecordComparison;
  replacement?: BookRecordComparison & { token: string; continuing?: true };
}
export interface BookRecordImportOutcome { kind: "book-reading-records-imported"; workspaceId: string; bookId: string; stagingRetained?: true }

type Slots<T> = Record<RecordImportRole, T>;
type EvidenceObservation = NonNullable<Extract<Awaited<ReturnType<typeof observeBookRecordImport>>, { ok: true }>["value"]>;
type SourceSlot = "occupied" | "absent";
interface Snapshot { sourceSlot: SourceSlot; marker: Uint8Array; current: Slots<Uint8Array | null> & { book: Uint8Array }; paths: Slots<string>; evidence?: EvidenceObservation }
interface Plan { record: BookRecordImportEvidence | BookRecordReplacementEvidence; after: Slots<Uint8Array>; candidate: BookRecordImportCandidate; noChanges: boolean }
interface ReplacementPlan extends Plan { record: BookRecordReplacementEvidence; comparison: BookRecordComparison }
type ImportMode = "import" | "replace";
interface Authorization { mode: ImportMode; target: BookSourceTarget; source: VerifiedBackupSource; archiveBookId: string; stamp: string; timestamp: string; signal: AbortSignal; gaps?: NonNullable<BookRecordImportCandidate["missingOnly"]>; targetStamp?: string; selected?: SelectedBookRecordBackup; sourceSlot?: SourceSlot; witness?: BookRecordImportArtifactWitness }
function heldSourceMatches(selection: SelectedBookRecordBackup | undefined, source: VerifiedBackupSource): boolean {
  return !selection ||
    !isBackupSourceId(selection.root) ||
    resolveBackupSource(selection.root) === source;
}
const roles = ["note", "state", "book"] as const;
function blankState(bookId: string): ReadingStateV3 {
  return { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 };
}
function same(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return a === b || (a !== null && b !== null && a.length === b.length &&
    a.every((value, index) => value === b[index]));
}
function decode(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
const recordBookMember = /^workspace\/books\/([A-Za-z0-9_-]{1,128})\.json$/;
function matchesEdition(book: BookDocumentV3, target: BookSourceTarget): boolean {
  return book.source.byteSize === target.expectedSource.byteSize &&
    book.source.sha256.toLowerCase() === target.expectedSource.sha256.toLowerCase();
}
function bookMember(id: string): string { return `workspace/books/${id}.json`; }
function stateMember(id: string): string { return `workspace/states/${id}.json`; }
function invalid(message: string): DomainError {
  return createDomainError("conflict", { message });
}
class Refusal extends Error {
  public readonly error: DomainError;
  constructor(error: DomainError) {
    super(error.message);
    this.error = error;
  }
}
function fail(error: DomainError): never {
  throw new Refusal(error);
}
function take<T>(result: Result<T>, context: OperationContext): T {
  if (!isResult(result) || result.operationId !== context.operationId) {
    return fail(createDomainError("security-rejected", { message: "Invalid reading-record provider receipt" }));
  }
  if (!result.ok) return fail(result.error);
  if (context.signal.aborted) return fail(createDomainError("cancelled"));
  return result.value;
}
function bookBytes(bytes: Uint8Array): BookDocumentV3 {
  const result = validateBookDocumentV3(decode(bytes));
  if (result.ok) return result.value;
  return fail(invalid("Invalid BookDocument"));
}
function stateBytes(bytes: Uint8Array): ReadingStateV3 {
  const result = validateReadingStateV3(decode(bytes));
  if (result.ok) return result.value;
  return fail(invalid("Invalid ReadingState"));
}

/** Import into a pristine target or explicitly replace an existing Book’s matched tuple. Never merge record sets. */
export function createBookRecordImport(vault: VaultAdapter, store: WorkspaceStore, isCurrent: () => boolean,
  existingGaps: () => Pick<ReturnType<typeof createLibrarySourceRecovery>, "previewExistingRecordGaps" | "fillExistingRecordGaps"> | undefined = () => undefined) {
  const paths = workspacePaths(vault), authorizations = new Map<string, Map<string, Authorization>>();
  const contextFor = (context: OperationContext, bookId?: string): OperationContext => ({ ...context, bookId });

  const current = (context: OperationContext, isIdle = () => true): void => {
    if (context.signal.aborted) fail(createDomainError("cancelled"));
    if (!isCurrent() || !isIdle()) fail(invalid("Workspace, library owner or import scope changed"));
  };

  const read = async (path: string, context: OperationContext) => {
    const bytes = take(await vault.read(path, context), context);
    return Uint8Array.from(bytes);
  };

  const dir = async (path: string, context: OperationContext) => {
    const listed = take(await vault.list(path, context), context);
    const seen = new Set<string>();
    for (const item of listed) {
      if (!item || !isSafeRelativePath(item.path) || !item.path.startsWith(`${path}/`) || item.path.slice(path.length + 1).includes("/")
          || seen.has(portableSourcePathKey(item.path)) || item.kind !== "file") {
        fail(invalid("Reading-record directory has ambiguous occupants"));
      }
      seen.add(portableSourcePathKey(item.path));
    }
    return listed;
  };

  const readSlot = async (path: string, context: OperationContext): Promise<Uint8Array | null> => {
    const parent = path.slice(0, path.lastIndexOf("/"));
    const match = (await dir(parent, context)).find(item => portableSourcePathKey(item.path) === portableSourcePathKey(path));
    if (match?.path === path) return read(path, context);
    // A portable alias or a file omitted from its listing cannot establish vacancy.
    if (match || take(await vault.exists(path, context), context)) {
      fail(invalid("A target reading-record slot is ambiguous"));
    }
    return null;
  };

  const verifySameSlots = async (stamp: Snapshot, context: OperationContext): Promise<void> => {
    for (const role of roles) {
      const before = stamp.current[role];
      const observed = await readSlot(stamp.paths[role], context);
      if (!same(before, observed)) fail(invalid("Target reading records changed during import"));
    }
  };

  async function verifyNoPendingImports(bookId: string, ctx: OperationContext): Promise<void> {
    const globalCtx = contextFor(ctx);
    const globalResult = await store.queryImports!(globalCtx);
    const global = take(globalResult, globalCtx);
    const assetResult = await store.listOriginalBookAssetImports!({ bookId }, contextFor(ctx, bookId));
    const assets = take(assetResult, ctx);
    if (global.issues.length || global.imports.some(item => item.bookId === bookId && item.status !== "published")
        || assets.some(asset => asset.responsibility === "pending")) {
      fail(invalid("Unfinished reading or import work protects the target"));
    }
  }

  async function guardTarget(target: BookSourceTarget, stamp: Snapshot, ctx: OperationContext, idle?: () => boolean): Promise<void> {
    current(ctx, idle);
    const registered = bookBytes(stamp.current.book);
    const expected = target.expectedSource;
    const sourcePath = `${paths.V3_ROOT}/${expected.path}`;
    if (registered.bookId !== target.bookId || registered.source.path !== expected.path
        || registered.source.sha256.toLowerCase() !== expected.sha256.toLowerCase() || registered.source.byteSize !== expected.byteSize
        || paths.validateV3PhysicalPath(sourcePath)) {
      fail(invalid("Registered EPUB identity changed"));
    }
    const observed = take(await inspectBookSourceSlot(vault, sourcePath, ctx), ctx);
    if (observed !== stamp.sourceSlot) fail(createDomainError("source-changed"));
    if (observed === "occupied") {
      const bytes = await read(sourcePath, ctx);
      if (!await matchesBookSource(bytes, target.expectedSource)) fail(createDomainError("source-changed"));
      const afterDigest = take(await inspectBookSourceSlot(vault, sourcePath, ctx), ctx);
      if (afterDigest !== "occupied") fail(createDomainError("source-changed"));
    }
    const marker = await read(paths.V3_MARKER, ctx);
    if (!same(marker, stamp.marker)) fail(invalid("Workspace marker changed"));
    current(ctx, idle);
  }

  async function snapshot(target: BookSourceTarget, ctx: OperationContext, compareOnly = false): Promise<Snapshot> {
    current(ctx);
    const markerBytes = await read(paths.V3_MARKER, ctx);
    const markerInfo = validateWorkspaceMarkerV3(decode(markerBytes));
    if (!markerInfo.ok || markerInfo.value.workspaceId !== target.workspaceId
        || (markerInfo.value.schemaVersion !== 3 && !(compareOnly && markerInfo.value.schemaVersion === 2))) {
      const legacyPaired = !compareOnly && markerInfo.ok && markerInfo.value.workspaceId === target.workspaceId
        && markerInfo.value.schemaVersion === 2;
      return fail(createDomainError("unsupported", {
        message: "Reading-record import requires verified embedded Book Note ownership",
        ...(legacyPaired ? { cause: { kind: "legacy-paired-record-replacement" } } : {}),
      }));
    }
    const embedded = markerInfo.value.schemaVersion === 3;
    if (!store.readBookNoteBinding || !store.queryImports || !store.listOriginalBookAssetImports
        || (!compareOnly && (!vault.activateExistingMarkdownIfUnchanged || !vault.activateExistingHighlightBookIfUnchanged || !vault.activateExistingReadingStateIfUnchanged))) {
      fail(createDomainError("unsupported", { message: "Safe reading-record import is unavailable on this host" }));
    }

    const evidence = take(await observeBookRecordImport(vault, target.bookId, ctx), ctx) ?? undefined;
    const bookPath = `${paths.V3_ROOT}/${bookMember(target.bookId)}`;
    const statePath = `${paths.V3_ROOT}/${stateMember(target.bookId)}`;
    const rawBook = await read(bookPath, ctx);
    const liveBook = bookBytes(rawBook);
    const notePath = `${paths.V3_ROOT}/${liveBook.note.path}`;
    if ([bookPath, statePath, notePath].some(path => paths.validateV3PhysicalPath(path))) {
      fail(invalid("Unsafe canonical reading-record paths"));
    }
    const note = await readSlot(notePath, ctx);
    const state = await readSlot(statePath, ctx);
    const sourceScope = paths.v3VaultPath(target.expectedSource.path);
    if (typeof sourceScope !== "string") return fail(sourceScope);
    const sourceSlot = take(await inspectBookSourceSlot(vault, sourceScope, ctx), ctx);
    if (sourceSlot === "absent") {
      // Published gaps can hide an earlier operation's dependence on the EPUB.
      if (evidence && !evidence.settled && (evidence.evidence.version !== 2 || evidence.evidence.archiveBookId !== target.bookId
          || evidence.evidence.before.note === null || evidence.evidence.before.state === null)) {
        fail(pendingBookRecordImportError(target.bookId));
      }
      if (!embedded || note === null || state === null) fail(invalid("An absent original requires an existing same-Book reading-record tuple"));
    }
    const snap: Snapshot = { marker: markerBytes, sourceSlot, current: { book: rawBook, note, state }, paths: { book: bookPath, note: notePath, state: statePath }, evidence };

    const bindingResult = await store.readBookNoteBinding(target.bookId, ctx);
    if (!isResult(bindingResult) || bindingResult.operationId !== ctx.operationId) fail(createDomainError("security-rejected"));
    if (bindingResult.ok) {
      const binding = take(bindingResult, ctx);
      if ((embedded && note === null) || binding.bookId !== target.bookId || binding.workspaceId !== target.workspaceId || binding.notePath !== notePath) {
        fail(invalid("Target Note ownership changed"));
      }
    } else {
      const { error } = bindingResult;
      const cause = error.cause as { kind?: string; notePath?: string } | undefined;
      if (note !== null || error.code !== "missing" || cause?.kind !== "missing-owned-markdown" || cause.notePath !== notePath) fail(error);
    }
    await verifyNoPendingImports(target.bookId, ctx);
    await guardTarget(target, snap, ctx);
    await verifySameSlots(snap, ctx);
    take(await verifyNoRetainedBookWork(vault, [target.bookId], ctx), ctx);
    return snap;
  }

  async function assertHistoricalVacancy(archived: BookDocumentV3, target: BookSourceTarget, ctx: OperationContext): Promise<void> {
    const { bookId } = archived;
    const globalCtx = contextFor(ctx);
    const sameId = bookId === target.bookId;
    if (!sameId) {
      // Even a physically vacant historical Book can be owned by an unfinished operation.
      const historicalCtx = contextFor(ctx, bookId);
      const imports = take(await store.queryImports!(globalCtx), globalCtx);
      const assets = take(await store.listOriginalBookAssetImports!({ bookId }, historicalCtx), historicalCtx);
      const observed = take(await observeBookRecordImport(vault, bookId, historicalCtx), historicalCtx);
      if (imports.issues.length || imports.imports.some(item => item.bookId === bookId && item.status !== "published")
          || assets.some(asset => asset.responsibility === "pending") || (observed && !observed.settled)) {
        fail(invalid("Unfinished work protects the historical records"));
      }
    }

    const targetBookPath = `${paths.V3_ROOT}/${bookMember(target.bookId)}`;
    const liveBook = bookBytes(await read(targetBookPath, ctx));
    const targetNotePath = liveBook.note.path;
    const historicalKey = bookId.toLowerCase();
    for (const row of await dir(`${paths.V3_ROOT}/workspace/books`, globalCtx)) {
      const leaf = row.path.split("/").at(-1)!;
      if (!/^[A-Za-z0-9_-]{1,128}\.json$/.test(leaf)) fail(invalid("Book ownership inventory is not provable"));
      const id = leaf.slice(0, -5);
      if (id === target.bookId) continue;
      if (id.toLowerCase() === historicalKey) fail(invalid("The historical Book still has independent records in the library"));
      const other = bookBytes(await read(row.path, globalCtx));
      if (other.bookId !== id || portableSourcePathKey(other.note.path) === portableSourcePathKey(targetNotePath)
          || portableSourcePathKey(other.source.path) === portableSourcePathKey(target.expectedSource.path)) {
        fail(invalid("Another Book claims a target asset"));
      }
    }
    for (const row of await dir(`${paths.V3_ROOT}/workspace/states`, globalCtx)) {
      const leaf = row.path.split("/").at(-1)!.toLowerCase();
      const match = /^([A-Za-z0-9_-]+)(?: [1-9][0-9]*)?\.json$/i.exec(leaf);
      if (!match || (match[1] === target.bookId.toLowerCase() && !leaf.endsWith(`${target.bookId.toLowerCase()}.json`))
          || (!sameId && match[1] === historicalKey)) {
        fail(invalid("An independent or recovery ReadingState may already own these records"));
      }
    }
    for (const row of await dir(`${paths.V3_ROOT}/notes`, globalCtx)) {
      if (row.path === `${paths.V3_ROOT}/${targetNotePath}`) continue;
      const identity = inspectBookNoteIdentityV3(await read(row.path, globalCtx));
      if (!identity.ok || [target.bookId.toLowerCase(), historicalKey].includes(identity.value.bookId.toLowerCase())) {
        fail(invalid("An independent Note may already own these records"));
      }
    }
  }

  async function assertCandidate(target: BookSourceTarget, stamp: Snapshot, source: VerifiedBackupSource, archived: BookDocumentV3,
    mode: ImportMode, context: OperationContext): Promise<void> {
    const previous = stamp.evidence;
    if (stamp.sourceSlot === "absent" && (mode !== "replace" || archived.bookId !== target.bookId
        || archived.createdAt !== bookBytes(stamp.current.book).createdAt)) {
      fail(invalid("An absent original requires the same registered Book in the backup"));
    }
    if (previous && !previous.settled && (previous.evidence.version !== (mode === "replace" ? 2 : 1)
        || previous.evidence.workspaceId !== target.workspaceId || previous.evidence.archiveBookId !== archived.bookId
        || previous.evidence.manifestSha256 !== source.report.manifestSha256 || previous.evidence.markerSha256 !== await sha256Hex(stamp.marker))) {
      fail(pendingBookRecordImportError(target.bookId));
    }
    if (archived.source.sha256.toLowerCase() !== target.expectedSource.sha256.toLowerCase() || archived.source.byteSize !== target.expectedSource.byteSize) {
      fail(invalid("The saved Book belongs to a different EPUB edition"));
    }
    await assertHistoricalVacancy(archived, target, context);
    if (archived.bookId !== target.bookId) {
      take(await verifyNoRetainedBookWork(vault, [archived.bookId], context), context);
    }
  }

  async function backupRecords(target: BookSourceTarget, source: VerifiedBackupSource, archived: BookDocumentV3,
    context: OperationContext): Promise<{ savedState: ReadingStateV3; note?: Uint8Array }> {
    const { report } = source;
    const { manifest } = report;
    if (archived.annotations.some(annotation => annotation.projectionState !== "consistent")
        || archived.tombstones?.some(tombstone => tombstone.status === "pending")) {
      fail(invalid("The saved Book has unfinished reading-record operations"));
    }
    const savedState = stateBytes(take(await source.read(stateMember(archived.bookId), context), context));
    if (savedState.bookId !== archived.bookId) fail(invalid("Backup ReadingState identity mismatch"));
    const hasNote = manifest.files.some(file => file.path === archived.note.path && file.kind === "note");
    if (!hasNote) {
      if (archived.annotations.length || manifest.files.some(file => file.path === archived.note.path)
          || report.inventory.issues.some(issue => issue.rule === "orphan-note" && issue.bookId === archived.bookId)) {
        fail(invalid("The backup is missing an independently matched Note"));
      }
      return { savedState, note: undefined };
    }
    const bytes = take(await source.read(archived.note.path, context), context);
    const from = { bookId: archived.bookId, workspaceId: manifest.workspaceId };
    const parsed = await parseSemanticBookNoteV3(bytes, from.bookId, from.workspaceId);
    if (!parsed.ok || parsed.value.units.length !== archived.annotations.length
        || archived.annotations.some(annotation => !parsed.value.units.some(unit => unit.annotationId === annotation.annotationId))) {
      fail(invalid("Backup Note does not close over the saved annotations"));
    }
    const rebound = await rebindImportedBookNoteV3(bytes, from, { bookId: target.bookId, workspaceId: target.workspaceId });
    return { savedState, note: rebound.ok ? rebound.value : fail(invalid("Backup Note return links cannot be rebound without changing content")) };
  }

  async function prepare(target: BookSourceTarget, stamp: Snapshot, source: VerifiedBackupSource, archived: BookDocumentV3,
    timestamp: string, context: OperationContext): Promise<Plan> {
    const previous = stamp.evidence;
    if (previous?.settled) fail(invalid("An earlier reading-record import is already complete"));
    await assertCandidate(target, stamp, source, archived, "import", context);
    if (stamp.current.note === null || stamp.current.state === null) return fail(invalid("A target reading-record slot is missing"));
    const before = previous?.evidence.version === 1 ? previous.evidence.before : {
      book: recordImportText(stamp.current.book), note: recordImportText(stamp.current.note), state: recordImportText(stamp.current.state),
    };
    const book = bookBytes(recordImportBytes(before.book));
    const state = stateBytes(recordImportBytes(before.state));
    if (book.bookId !== target.bookId || `${paths.V3_ROOT}/${book.note.path}` !== stamp.paths.note
        || book.source.path !== target.expectedSource.path || book.source.sha256.toLowerCase() !== target.expectedSource.sha256.toLowerCase()
        || book.source.byteSize !== target.expectedSource.byteSize || book.annotations.length || book.bookmarks?.length || book.tombstones?.length
        || state.bookId !== target.bookId || state.revision !== 0 || Object.keys(state).length !== 4
        || !same(recordImportBytes(before.note), createEmptyBookNoteV3(book.bookId, book.metadata.title))) {
      fail(invalid("The current Book already has independent notes, reading state or annotations"));
    }
    const backup = await backupRecords(target, source, archived, context);
    const nextState = { ...backup.savedState, bookId: target.bookId, revision: 0 };
    const hasState = Object.keys(nextState).length > Object.keys(blankState(target.bookId)).length;
    const changed = archived.annotations.length || archived.bookmarks?.length;
    const nextBook = {
      ...book,
      revision: book.revision + 1,
      updatedAt: Date.parse(book.updatedAt) > Date.parse(timestamp) ? book.updatedAt : timestamp,
      annotations: archived.annotations,
      ...(archived.bookmarks?.length ? { bookmarks: archived.bookmarks } : {}),
    };
    if (changed && !validateBookDocumentTransitionV3(book, nextBook).ok) fail(invalid("Invalid existing Book transition"));
    const after = {
      book: changed ? recordImportRaw(nextBook) : recordImportBytes(before.book),
      note: backup.note ?? recordImportBytes(before.note),
      state: hasState ? recordImportRaw({ ...nextState, revision: 1 }) : recordImportBytes(before.state),
    };
    const record: BookRecordImportEvidence = {
      kind: "book-record-import", version: 1, workspaceId: target.workspaceId, bookId: target.bookId,
      archiveBookId: archived.bookId, manifestSha256: source.report.manifestSha256, markerSha256: await sha256Hex(stamp.marker), timestamp, before,
      after: { book: await sha256Hex(after.book), note: await sha256Hex(after.note), state: await sha256Hex(after.state) },
    };
    if (previous && !same(previous.raw, recordImportRaw(record))) fail(pendingBookRecordImportError(target.bookId));

    let waiting = false;
    let noChanges = true;
    for (const role of roles) {
      const original = recordImportBytes(before[role]);
      const willChange = !same(original, after[role]);
      const stillOriginal = same(stamp.current[role], original);
      // A later role already published cannot authorize skipping an earlier changed role.
      if (!stillOriginal && (!previous || waiting || !same(stamp.current[role], after[role]))) {
        fail(invalid("A target record changed during an earlier import"));
      }
      if (willChange) {
        noChanges = false;
        waiting ||= stillOriginal;
      }
    }
    const comparison = await compareRecords(target, { book, state, note: recordImportBytes(before.note) },
      { book: archived, state: backup.savedState, note: backup.note ?? null });
    return { record, after, noChanges, candidate: { bookId: archived.bookId, title: archived.metadata.title,
      annotations: archived.annotations.length, bookmarks: archived.bookmarks?.length ?? 0, savedPosition: !!backup.savedState.resume,
      comparison, ...(previous ? { continuing: true as const } : {}) } };
  }

  function withRecordedChange(value: BookRecordJournalSummary, book: BookDocumentV3): BookRecordSummary {
    const recorded = latestRecordedBookChange(book, value.position?.updatedAt);
    return recorded ? { ...value, lastRecordedChange: recorded } : value;
  }

  function summary(book: BookDocumentV3, state: ReadingStateV3, note: BookRecordSummary["note"]): BookRecordSummary {
    const resume = state.resume;
    return withRecordedChange({ annotations: book.annotations.length, bookmarks: book.bookmarks?.length ?? 0, note,
      ...(resume ? { position: { updatedAt: resume.updatedAt, ...(resume.progress === undefined ? {} : { progress: resume.progress }) } } : {}),
    }, book);
  }

  type RecordView = { book: BookDocumentV3; state: ReadingStateV3; note: Uint8Array | null };
  async function describeNote(bytes: Uint8Array | null, title: string, target: BookSourceTarget, expectAnnotations?: BookDocumentV3["annotations"]) {
    if (bytes === null) return { status: "missing" as const };
    const parsed = await parseSemanticBookNoteV3(bytes, target.bookId, target.workspaceId);
    if (!parsed.ok) return fail(invalid("The target Note's editable structure is not verified"));
    if (expectAnnotations) {
      const ids = new Set(parsed.value.units.map(unit => unit.annotationId));
      if (ids.size !== expectAnnotations.length || expectAnnotations.some(annotation => !ids.has(annotation.annotationId))) {
        fail(invalid("The target Note does not close over the registered Book's annotations"));
      }
    }
    const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
    let position = 0, free = "";
    const managed: [string, string][] = [];
    for (const unit of parsed.value.units) {
      if (unit.noteMarkdown?.trim()) managed.push([unit.annotationId, normalize(unit.noteMarkdown)]);
      free += recordImportText(bytes.subarray(position, unit.start));
      position = unit.end;
    }
    free += recordImportText(bytes.subarray(position));
    const normalized = normalize(free);
    const empty = normalize(recordImportText(createEmptyBookNoteV3(target.bookId, title)));
    const status = managed.length || normalized.trimEnd() !== empty.trimEnd() ? "present" as const : "empty" as const;
    // The semantic parser already owns identity and managed scaffolding; compare only authored prose here.
    const body = normalized.split("\n").slice(5).join("\n").replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
    return { status, body, managed: managed.sort(([a], [b]) => a.localeCompare(b)) };
  }

  function makeNoteExcerpts(current: string, backup: string) {
    let offset = 0;
    while (offset < current.length && offset < backup.length && current[offset] === backup[offset]) offset++;
    const excerpt = (text: string) => {
      const start = Math.max(0, offset - 60), end = Math.min(text.length, start + 236);
      return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
    };
    return { current: excerpt(current), backup: excerpt(backup) };
  }

  async function compareRecords(target: BookSourceTarget, current: RecordView, backup: RecordView,
    previous?: BookRecordSummary, requireLocalClosure = false, includeNoteExcerpts = false): Promise<BookRecordComparison> {
    const savedNote = await describeNote(backup.note, backup.book.metadata.title, target);
    const backupSummary = summary(backup.book, backup.state, savedNote.status);
    if (previous) return { current: previous, backup: backupSummary };
    const localNote = await describeNote(current.note, current.book.metadata.title, target, requireLocalClosure ? current.book.annotations : undefined);
    const differences = compareReplaceableState(current.state, backup.state);
    if (!sameJsonValue(current.book.annotations, backup.book.annotations)) differences.push("annotations");
    if (!sameJsonValue(current.book.bookmarks ?? [], backup.book.bookmarks ?? [])) differences.push("bookmarks");
    if (!same(current.note, backup.note)) {
      if (localNote.body !== undefined && savedNote.body !== undefined
          && (localNote.body !== savedNote.body || !sameJsonValue(localNote.managed, savedNote.managed))) {
        differences.push("note-body");
      } else differences.push("note-document");
    }
    let noteExcerpts: BookRecordComparison["noteExcerpts"];
    if (includeNoteExcerpts && differences.includes("note-body") && localNote.body !== undefined && savedNote.body !== undefined) {
      if (localNote.body !== savedNote.body) noteExcerpts = makeNoteExcerpts(localNote.body, savedNote.body);
      else {
        const localMap = new Map(localNote.managed), savedMap = new Map(savedNote.managed);
        const id = [...new Set([...localMap.keys(), ...savedMap.keys()])].find(key => localMap.get(key) !== savedMap.get(key));
        if (id) noteExcerpts = makeNoteExcerpts(localMap.get(id) ?? "", savedMap.get(id) ?? "");
      }
    }
    return { current: summary(current.book, current.state, localNote.status), backup: backupSummary, differences, ...(noteExcerpts ? { noteExcerpts } : {}) };
  }

  async function summarizeGaps(target: BookSourceTarget, stamp: Snapshot, source: VerifiedBackupSource, archived: BookDocumentV3,
    ctx: OperationContext): Promise<BookRecordComparison> {
    const book = bookBytes(stamp.current.book);
    const state = stamp.current.state ? stateBytes(stamp.current.state) : blankState(book.bookId);
    if (state.bookId !== book.bookId) fail(invalid("ReadingState ownership changed"));
    const saved = await backupRecords(target, source, archived, ctx);
    return compareRecords(target, { book, state, note: stamp.current.note }, { book: archived, state: saved.savedState, note: saved.note ?? null });
  }

  function exactHash(bytes: Uint8Array | null): Promise<string | null> {
    return bytes === null ? Promise.resolve(null) : sha256Hex(bytes);
  }

  async function proveAlreadyCurrent(target: BookSourceTarget, stamp: Snapshot, source: VerifiedBackupSource, archived: BookDocumentV3,
    ctx: OperationContext): Promise<BookRecordImportCandidate | undefined> {
    if (!stamp.current.note || !stamp.current.state || (stamp.evidence && !stamp.evidence.settled)) return;
    const book = bookBytes(stamp.current.book), state = stateBytes(stamp.current.state);
    // A no-op plan does not prove equality: it may preserve tombstones or omit data from an old package.
    if (state.bookId !== book.bookId || !sameBookReadingRecords(book, archived)) return;
    await assertCandidate(target, stamp, source, archived, "replace", ctx);
    const saved = await backupRecords(target, source, archived, ctx);
    if (!saved.note || !same(stamp.current.note, saved.note) || !sameReplaceableReadingState(state, saved.savedState)) return;
    const comparison = await compareRecords(target, { book, state, note: stamp.current.note },
      { book: archived, state: saved.savedState, note: saved.note }, undefined, stamp.sourceSlot === "absent");
    return { bookId: archived.bookId, title: archived.metadata.title, annotations: comparison.backup.annotations,
      bookmarks: comparison.backup.bookmarks, savedPosition: !!saved.savedState.resume, alreadyCurrent: true, comparison };
  }

  async function prepareReplacement(target: BookSourceTarget, stamp: Snapshot, source: VerifiedBackupSource, archived: BookDocumentV3,
    timestamp: string, context: OperationContext, gaps?: BookRecordImportCandidate["missingOnly"], includeNoteExcerpts = false): Promise<ReplacementPlan> {
    await assertCandidate(target, stamp, source, archived, "replace", context);
    const historical = stamp.evidence?.evidence;
    const previous = !stamp.evidence?.settled && historical?.version === 2 ? historical : undefined;
    const oldBook = bookBytes(stamp.current.book);
    const oldState = stamp.current.state ? stateBytes(stamp.current.state) : blankState(oldBook.bookId);
    if (oldState.bookId !== oldBook.bookId || oldBook.annotations.some(row => row.projectionState === "pending")
        || oldBook.tombstones?.some(row => row.status === "pending")) {
      fail(invalid("The current Book has unfinished reading-record operations"));
    }
    const observed = { book: await sha256Hex(stamp.current.book), note: await exactHash(stamp.current.note), state: await exactHash(stamp.current.state) };
    const before = previous?.before ?? observed;
    const published = previous ? bookRecordReplacementPrefix(previous, observed) : new Set<RecordImportRole>();
    if (!published) return fail(pendingBookRecordImportError(target.bookId));
    const { savedState, note: savedNote } = await backupRecords(target, source, archived, context);
    // Old backup omissions don't carry authority to clear a Note; a verified empty Note does.
    if (!savedNote) return fail(invalid("The backup has no verified Book Note to replace the current record"));
    const previousSummary = previous && (published.has("book") ? previous.summary : withRecordedChange(previous.summary, oldBook));
    const comparison = await compareRecords(target, { book: oldBook, state: oldState, note: stamp.current.note },
      { book: archived, state: savedState, note: savedNote }, previousSummary, stamp.sourceSlot === "absent", includeNoteExcerpts);
    const { current: { annotations, bookmarks, note: noteStatus, position }, backup } = comparison;
    const afterNote = published.has("note") ? stamp.current.note! : savedNote;
    const statePayload = { ...savedState, bookId: oldBook.bookId, revision: oldState.revision };
    const stateChanged = !sameReplaceableReadingState(oldState, savedState);
    const nextState = { ...statePayload, revision: oldState.revision + 1 };
    let afterState: Uint8Array;
    if (published.has("state")) afterState = stamp.current.state!;
    else if (!stamp.current.state && !stateChanged) afterState = recordImportRaw(oldState);
    else afterState = stateChanged ? recordImportRaw(nextState) : stamp.current.state!;
    if (!published.has("state") && stateChanged && !validateReadingStateV3(nextState).ok) fail(invalid("Invalid replacement ReadingState"));

    const bookChanged = !sameJsonValue(oldBook.annotations, archived.annotations) || !sameJsonValue(oldBook.bookmarks ?? [], archived.bookmarks ?? []);
    const activeAnnotationIds = new Set(archived.annotations.map(row => row.annotationId));
    const nextBook: BookDocumentV3 = {
      ...oldBook,
      revision: oldBook.revision + 1,
      updatedAt: Date.parse(oldBook.updatedAt) > Date.parse(timestamp) ? oldBook.updatedAt : timestamp,
      annotations: archived.annotations,
      bookmarks: archived.bookmarks ?? [],
      ...(oldBook.tombstones ? { tombstones: oldBook.tombstones.filter(row => !activeAnnotationIds.has(row.annotationId)) } : {}),
    };
    // This is a confirmed, journalled replacement, not the ordinary edit transition.
    if (!published.has("book") && bookChanged && !validateBookDocumentV3(nextBook).ok) fail(invalid("Invalid replacement Book"));
    const afterBook = published.has("book") || !bookChanged ? stamp.current.book : recordImportRaw(nextBook);
    const after = { book: afterBook, note: afterNote, state: afterState };
    const sequence = previous?.sequence ?? (historical?.version === 2 ? historical.sequence + 1 : 1);
    if (sequence > 999999999) fail(createDomainError("unsupported", { message: "The Book's reading-record history is full" }));
    const record: BookRecordReplacementEvidence = {
      kind: "book-record-import",
      version: 2,
      sequence,
      workspaceId: target.workspaceId,
      bookId: target.bookId,
      archiveBookId: archived.bookId,
      manifestSha256: source.report.manifestSha256,
      markerSha256: await sha256Hex(stamp.marker),
      timestamp,
      before,
      summary: previous?.summary ?? { annotations, bookmarks, note: noteStatus, ...(position ? { position } : {}) },
      after: { book: await sha256Hex(after.book), note: await sha256Hex(after.note), state: await sha256Hex(after.state) },
    };
    if (previous && !same(stamp.evidence!.raw, recordImportRaw(record))) fail(pendingBookRecordImportError(target.bookId));
    const difference = roles.some(role => (role === "book" || !gaps?.includes(role)) && !same(stamp.current[role], after[role]));
    return { record, after, comparison, noChanges: !previous && !difference, candidate: {
      bookId: archived.bookId, title: archived.metadata.title, annotations: backup.annotations, bookmarks: backup.bookmarks,
      savedPosition: !!savedState.resume, comparison,
    } };
  }

  async function scoped<T>(context: OperationContext, run: () => Promise<T>): Promise<Result<T>> {
    try {
      const scopeError = operationContextError(context);
      if (scopeError) return errorResult(context?.operationId, scopeError);
      current(context);
      return okResult(context.operationId, await run());
    } catch (cause) {
      const error = cause instanceof Refusal ? cause.error
        : createDomainError("failed", { message: "Could not verify and import the selected reading records", cause });
      return errorResult(context?.operationId, error);
    }
  }
  function capture(target: BookSourceTarget, context: OperationContext): BookSourceTarget {
    const snapshot = captureBookSourceTarget(target);
    if (!snapshot || !recordImportUuid.test(snapshot.bookId) || (context.bookId !== undefined && context.bookId !== snapshot.bookId)) {
      return fail(createDomainError("security-rejected", { message: "Invalid existing EPUB target" }));
    }
    return snapshot;
  }
  async function fingerprint(plan: Plan, evidence?: EvidenceObservation): Promise<string> {
    // A proposal cannot reuse its token after another runtime changes the journal status.
    return sha256Hex(recordImportRaw([plan.record, evidence ? [await sha256Hex(evidence.raw), evidence.settled] : null]));
  }
  async function targetStamp(stamp: Snapshot): Promise<string> {
    return sha256Hex(recordImportRaw(await Promise.all(roles.map(async role => [stamp.paths[role], await exactHash(stamp.current[role])]))));
  }
  async function checkTargetStamp(issued: Authorization, stamp: Snapshot, context: OperationContext, isIdle: () => boolean): Promise<void> {
    if (issued.targetStamp === undefined || (stamp.evidence && !stamp.evidence.settled) || issued.targetStamp === await targetStamp(stamp)) return;
    // Only diagnose changed target records after the selected backup itself still verifies.
    take(await issued.source.verify(context), context);
    current(context, isIdle);
    fail(createDomainError("stale", { message: "The target reading records changed since preview", cause: { kind: "book-record-target-changed" } }));
  }
  return {
    list(input: BookSourceTarget, context: OperationContext): Promise<Result<readonly BookRecordImportBackup[]>> {
      return scoped<readonly BookRecordImportBackup[]>(context, async () => {
        const target = capture(input, context);
        const sourcePath = paths.v3VaultPath(target.expectedSource.path);
        if (typeof sourcePath !== "string") return fail(sourcePath);
        const slot = take(await inspectBookSourceSlot(vault, sourcePath, context), context);
        let registered: BookDocumentV3 | undefined;
        if (slot === "absent") {
          registered = bookBytes(await read(`${paths.V3_ROOT}/${bookMember(target.bookId)}`, context));
          if (registered.bookId !== target.bookId || registered.source.path !== target.expectedSource.path || !matchesEdition(registered, target)) {
            fail(invalid("The registered EPUB identity changed"));
          }
        }
        const packages = take(await discoverBackupPackages(vault, context), context);
        const matches: BookRecordImportBackup[] = [];
        // Listing can cheaply identify compatible candidates, but never grants a write token.
        for (const { kind, status, root, manifest } of packages) {
          if (kind !== "backup" || status !== "unverified" || !manifest || manifest.profile === "knowledge") continue;
          if (manifest.sourceIncluded && !manifest.files.some(file => file.kind === "source" && file.bytes === target.expectedSource.byteSize
              && file.sha256 === target.expectedSource.sha256.toLowerCase())) continue;
          for (const file of manifest.files) {
            const member = recordBookMember.exec(file.path);
            if (file.kind !== "workspace" || !member || file.bytes > BACKUP_STREAM_LIMITS.maxMemberBytes) continue;
            current(context);
            const found = await vault.read(`${root}/${file.path}`, context);
            if (isResult(found) && found.operationId === context.operationId && !found.ok && found.error.code === "missing") continue;
            const bytes = take(found, context);
            if (bytes.length !== file.bytes || await sha256Hex(bytes) !== file.sha256) continue;
            let raw: unknown;
            try { raw = decode(bytes); } catch { continue; }
            const parsed = validateBookDocumentV3(raw);
            if (!parsed.ok || parsed.value.bookId !== member[1] || !matchesEdition(parsed.value, target)) continue;
            if (registered && (parsed.value.bookId !== registered.bookId || parsed.value.createdAt !== registered.createdAt)) continue;
            matches.push({ root, createdAt: manifest.createdAt });
            break;
          }
        }
        current(context);
        return matches;
      });
    },
    preview(input: BookSourceTarget, selected: BookRecordImportSelection, context: OperationContext) {
      return scoped<readonly BookRecordImportCandidate[]>(context, async () => {
        const target = capture(input, context);
        const operation = contextFor(context, target.bookId);
        const issued = new Map<string, Authorization>();
        // Earlier previews lose authority synchronously, not when this inspection settles.
        authorizations.get(target.bookId)?.clear();
        authorizations.set(target.bookId, issued);
        while (authorizations.size > 32) {
          const oldest = authorizations.keys().next();
          if (oldest.done) break;
          authorizations.get(oldest.value)?.clear();
          authorizations.delete(oldest.value);
        }
        operation.signal.addEventListener("abort", () => {
          if (authorizations.get(target.bookId) === issued) authorizations.delete(target.bookId);
        }, { once: true });

        let source: VerifiedBackupSource;
        let fixed: SelectedBookRecordBackup | undefined;
        if (selected?.kind === "selected-backup") {
          const { root, bookId, manifestSha256 } = selected;
          if (bookId !== target.bookId || typeof manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifestSha256)) {
            fail(createDomainError("security-rejected", { message: "The selected backup must contain this book's identity" }));
          }
          fixed = { kind: "selected-backup", root, manifestSha256, bookId };
          if (isBackupRoot(root)) {
            source = take(await openBackupVaultSource(vault, root, operation), operation);
          } else {
            const held = isBackupSourceId(root) ? resolveBackupSource(root) : undefined;
            if (!held) return fail(createDomainError("stale", { message: "Select the original backup source again" }));
            source = held;
            take(await source.verify(operation), operation);
          }
          if (source.report.manifestSha256 !== manifestSha256 || !heldSourceMatches(fixed, source)) {
            fail(createDomainError("stale", { message: "The selected backup changed" }));
          }
        } else if (selected?.kind === "archive") {
          source = take(await openBackupArchiveSource(selected.archive, selected.name, operation), operation);
        } else if (selected?.kind === "vault" && isBackupRoot(selected.root)) {
          source = take(await openBackupVaultSource(vault, selected.root, operation), operation);
        } else {
          return fail(createDomainError("security-rejected", { message: "Choose an existing Vault backup or external backup ZIP" }));
        }
        const { manifest } = source.report;
        if (manifest.profile === "knowledge") fail(invalid("Choose a verified full or workspace backup"));

        const gapPorts = existingGaps();
        let gapCandidate: BookRecordImportCandidate | undefined;
        let gapBook: BookDocumentV3 | undefined;
        let lastBlock: DomainError | undefined;
        const withGapComparison = async (candidate: BookRecordImportCandidate, archived: BookDocumentV3, stamp?: Snapshot) => {
          try {
            const checked = stamp ?? await snapshot(target, operation, true);
            if (checked.evidence && !checked.evidence.settled) fail(pendingBookRecordImportError(target.bookId));
            const measured = (["note", "state"] as const).filter(role => checked.current[role] === null);
            if (measured.length !== candidate.missingOnly!.length || measured.some(role => !candidate.missingOnly!.includes(role))) {
              return fail(createDomainError("stale", { message: "The verified gaps changed during preview" }));
            }
            const comparison = await summarizeGaps(target, checked, source, archived, operation);
            await verifySameSlots(checked, operation);
            const choice = issued.get(candidate.token!);
            if (choice) choice.targetStamp = await targetStamp(checked);
            return { ...candidate, comparison, annotations: comparison.backup.annotations, bookmarks: comparison.backup.bookmarks,
              savedPosition: !!comparison.backup.position };
          } catch (cause) {
            // Missing compare-only ports or unreadable siblings don't widen an independently proven gap.
            if (cause instanceof SyntaxError || (cause instanceof Refusal && ["conflict", "missing", "unsupported"].includes(cause.error.code))) return candidate;
            throw cause;
          }
        };
        if (gapPorts && manifest.workspaceId === target.workspaceId && manifest.files.some(file => file.path === bookMember(target.bookId))) {
          const prior = take(await observeBookRecordImport(vault, target.bookId, operation), operation);
          if (!prior || prior.settled) {
            try {
              const gaps = take(await gapPorts.previewExistingRecordGaps(target, source, operation), operation);
              if (gaps) {
                gapBook = bookBytes(take(await source.read(bookMember(target.bookId), operation), operation));
                const token = crypto.randomUUID();
                issued.set(token, { mode: "import", target, source, archiveBookId: target.bookId, stamp: gaps.fingerprint,
                  timestamp: "", gaps: [...gaps.missing], signal: operation.signal, selected: fixed });
                gapCandidate = { bookId: target.bookId, title: gapBook.metadata.title, annotations: gapBook.annotations.length,
                  bookmarks: gapBook.bookmarks?.length ?? 0, savedPosition: false, missingOnly: gaps.missing, token };
              }
            } catch (cause) {
              if (!(cause instanceof Refusal) || !["conflict", "missing"].includes(cause.error.code)) throw cause;
              lastBlock = cause.error;
            }
          }
        }
        let stamp: Snapshot;
        try {
          stamp = await snapshot(target, operation);
        } catch (cause) {
          if (!gapCandidate || !gapBook || !(cause instanceof Refusal) || !["conflict", "unsupported"].includes(cause.error.code)) throw cause;
          const candidate = await withGapComparison(gapCandidate, gapBook);
          current(operation);
          if (authorizations.get(target.bookId) !== issued || !heldSourceMatches(fixed, source)) fail(createDomainError("stale"));
          return [candidate];
        }
        const pending = stamp.evidence && !stamp.evidence.settled ? stamp.evidence.evidence : undefined;
        const witness = vault.captureBookRecordImportArtifacts
          ? take(await captureBookRecordImportArtifacts(vault, {
            marker: stamp.marker,
            book: stamp.current.book,
            ...(stamp.sourceSlot === "absent" ? { sourceAbsent: true as const } : {}),
          }, operation), operation)
          : undefined;
        const targetAtPreview = pending ? undefined : await targetStamp(stamp);
        const time = pending?.timestamp ?? new Date().toISOString();
        const candidates: BookRecordImportCandidate[] = [];
        for (const file of manifest.files) {
          const match = recordBookMember.exec(file.path);
          if (!match || file.kind !== "workspace") continue;
          if ((fixed || stamp.sourceSlot === "absent") && match[1] !== target.bookId) continue;
          if (pending && match[1] !== pending.archiveBookId) continue;
          const book = bookBytes(take(await source.read(file.path, operation), operation));
          if (book.bookId !== match[1]) fail(invalid("Manifest Book identity mismatch"));
          if (!matchesEdition(book, target)) continue;
          if (candidates.length >= 64) fail(createDomainError("unsupported", { message: "Too many matching records; choose a single-book backup" }));

          let candidate = gapCandidate?.bookId === book.bookId ? await withGapComparison(gapCandidate, book, stamp) : undefined;
          let block: DomainError | undefined;
          let ordinaryNoChanges = false;
          for (const mode of ["import", "replace"] as const) {
            // The fixed row may only resume a pre-existing ordinary journal, not grant a fresh ordinary import.
            if (mode === "import" && (candidate || stamp.sourceSlot === "absent" || pending?.version === 2 || (fixed && pending?.version !== 1))) continue;
            if (mode === "replace" && (!witness || pending?.version === 1 || ordinaryNoChanges || (candidate?.token && !candidate.missingOnly))) continue;
            try {
              const replacement = mode === "replace"
                ? await prepareReplacement(target, stamp, source, book, time, operation, candidate?.missingOnly, !!fixed)
                : undefined;
              const plan = replacement ?? await prepare(target, stamp, source, book, time, operation);
              if (plan.noChanges) {
                ordinaryNoChanges ||= mode === "import";
                continue;
              }
              if (!witness) continue;
              const token = crypto.randomUUID();
              const authorization: Authorization = {
                mode, target, source, archiveBookId: book.bookId,
                stamp: await fingerprint(plan, stamp.evidence), timestamp: time,
                signal: operation.signal, targetStamp: targetAtPreview, selected: fixed,
                sourceSlot: stamp.sourceSlot, witness,
              };
              issued.set(token, authorization);
              candidate = replacement
                ? { ...(candidate ?? plan.candidate), replacement: { token, ...replacement.comparison, ...(pending ? { continuing: true as const } : {}) } }
                : { ...plan.candidate, token };
            } catch (error) {
              if (!(error instanceof Refusal) || !["conflict", "partial"].includes(error.error.code)) throw error;
              block = error.error;
            }
          }
          if (!candidate && !pending) {
            try {
              candidate = await proveAlreadyCurrent(target, stamp, source, book, operation);
            } catch (error) {
              if (!(error instanceof Refusal) || !["conflict", "partial"].includes(error.error.code)) throw error;
              block = error.error;
            }
          }
          if (candidate) {
            candidates.push(stamp.sourceSlot === "absent" ? { ...candidate, existingOriginalMissing: true } : candidate);
          } else if (block || ordinaryNoChanges) {
            if (block && !ordinaryNoChanges) lastBlock = block;
            candidates.push({ bookId: book.bookId, title: book.metadata.title, annotations: book.annotations.length,
              bookmarks: book.bookmarks?.length ?? 0, savedPosition: false });
          }
        }

        const hasCurrent = candidates.some(candidate => candidate.alreadyCurrent);
        if (hasCurrent || (issued.size && stamp.sourceSlot === "absent")) {
          await verifySameSlots(stamp, operation);
          const latest = take(await observeBookRecordImport(vault, target.bookId, operation), operation);
          if (hasCurrent ? latest && !latest.settled : !same(latest?.raw ?? null, stamp.evidence?.raw ?? null) || latest?.settled !== stamp.evidence?.settled) {
            fail(pendingBookRecordImportError(target.bookId));
          }
          await verifyNoPendingImports(target.bookId, operation);
          take(await verifyNoRetainedBookWork(vault, [target.bookId], operation), operation);
          await guardTarget(target, stamp, operation);
        }
        current(operation);
        if (authorizations.get(target.bookId) !== issued || !heldSourceMatches(fixed, source) || (witness && !witness.current())) {
          fail(createDomainError("stale"));
        }
        if (!issued.size && !hasCurrent && lastBlock) fail(lastBlock);
        if (!candidates.length && stamp.evidence && !stamp.evidence.settled) fail(pendingBookRecordImportError(target.bookId));
        return candidates;
      });
    },
    commit(input: BookSourceTarget, token: string, context: OperationContext, hostIdle: (notePath?: string) => boolean, mode: ImportMode = "import") {
      return scoped<BookRecordImportOutcome>(context, async () => {
        const target = capture(input, context);
        const operation = contextFor(context, target.bookId);
        const byToken = authorizations.get(target.bookId);
        const issued = byToken?.get(token);
        if (!issued || issued.mode !== mode || issued.signal.aborted || JSON.stringify(issued.target) !== JSON.stringify(target)) {
          return fail(createDomainError("stale", { message: "Select and confirm the reading records again" }));
        }
        byToken?.clear();
        authorizations.delete(target.bookId);
        current(operation);

        const { source, gaps } = issued;
        const authorizationIsCurrent = () => !issued.signal.aborted && heldSourceMatches(issued.selected, source);
        // Each read validates against the manifest captured by the original backup source.
        const readBackupManifest = mode === "replace" && source.location.kind === "vault-backup"
          ? async () => { take(await source.read("backup-manifest.json", operation), operation); }
          : undefined;
        if (!authorizationIsCurrent()) fail(createDomainError("stale", { message: "The selected backup changed" }));
        if (issued.selected) take(await source.verify(operation), operation);
        else if (readBackupManifest) await readBackupManifest();
        if (!authorizationIsCurrent()) fail(createDomainError("stale", { message: "The selected backup changed" }));

        if (gaps) {
          const gapAdapter = existingGaps();
          if (!gapAdapter) return fail(createDomainError("unsupported"));
          const earlier = take(await observeBookRecordImport(vault, target.bookId, operation), operation);
          if (earlier && !earlier.settled) fail(pendingBookRecordImportError(target.bookId));

          const registeredBook = bookBytes(await read(`${paths.V3_ROOT}/${bookMember(target.bookId)}`, operation));
          const physicalNotePath = paths.v3VaultPath(registeredBook.note.path);
          if (registeredBook.bookId !== target.bookId || typeof physicalNotePath !== "string") {
            return fail(invalid("The registered Book Note path changed"));
          }
          const isIdle = () => authorizationIsCurrent() && hostIdle(physicalNotePath);
          current(operation, isIdle);
          const fillResult = await gapAdapter.fillExistingRecordGaps(target, source, issued.stamp, operation, isIdle);
          // Only an exact stale refusal merits the stricter read-only stamp check;
          // it is not a prerequisite for successful independent gap placement.
          if (isResult(fillResult) && fillResult.operationId === operation.operationId && !fillResult.ok
              && fillResult.error.code === "stale" && issued.targetStamp) {
            const comparison = await scoped(operation, () => snapshot(target, operation, true));
            if (comparison.ok) await checkTargetStamp(issued, comparison.value, operation, isIdle);
          }
          const receipt = take(fillResult, operation);
          if (receipt?.kind !== "book-records-restored" || receipt.workspaceId !== target.workspaceId || receipt.bookId !== target.bookId
              || !Array.isArray(receipt.restored) || receipt.restored.length !== gaps.length || gaps.some(role => !receipt.restored.includes(role))) {
            fail(createDomainError("partial", { message: "Missing reading-record placement could not be confirmed" }));
          }
          return {
            kind: "book-reading-records-imported",
            workspaceId: target.workspaceId,
            bookId: target.bookId,
            ...(receipt.stagingRetained ? { stagingRetained: true as const } : {}),
          };
        }

        const stamp = await snapshot(target, operation);
        const isIdle = () => authorizationIsCurrent() && hostIdle(stamp.paths.note);
        current(operation, isIdle);
        if (stamp.sourceSlot !== issued.sourceSlot) {
          fail(createDomainError("stale", { message: "The EPUB slot changed since preview", cause: { kind: "book-record-target-changed" } }));
        }
        await checkTargetStamp(issued, stamp, operation, isIdle);
        const archived = bookBytes(take(await source.read(bookMember(issued.archiveBookId), operation), operation));
        const plan = await (mode === "replace" ? prepareReplacement : prepare)(target, stamp, source, archived, issued.timestamp, operation);
        if (issued.stamp !== await fingerprint(plan, stamp.evidence) || plan.noChanges) {
          fail(createDomainError("stale", { message: "The confirmed reading-record plan changed" }));
        }
        const witness = issued.witness;
        if (!witness) return fail(createDomainError("unsupported"));
        const sequence = plan.record.version === 2 ? plan.record.sequence : 0;
        const journal = recordImportRaw(plan.record);
        const checkRetained = async () => take(await verifyNoRetainedBookWork(vault, [target.bookId, archived.bookId], operation), operation);
        const guard = () => !operation.signal.aborted && isCurrent() && isIdle();
        const guardActivation = () => guard() && witness.current();
        const verify = async (expected: Uint8Array | null, settled: boolean) => {
          await assertHistoricalVacancy(archived, target, operation);
          await guardTarget(target, stamp, operation, isIdle);
          const observed = take(await observeBookRecordImport(vault, target.bookId, operation, true), operation);
          if (!same(expected, observed?.raw ?? null) || (observed?.settled ?? false) !== settled) {
            fail(pendingBookRecordImportError(target.bookId));
          }
          await verifyNoPendingImports(target.bookId, operation);
          await checkRetained();
          if (readBackupManifest) await readBackupManifest();
          await verifySameSlots(stamp, operation);
          current(operation, isIdle);
          if (!witness.current()) fail(pendingBookRecordImportError(target.bookId));
        };

        const area = take(openBookRecordImportArtifacts(vault, witness, {
          sequence,
          journal,
          context: operation,
          guard,
          verifyPrevious: () => scoped(operation, () => verify(stamp.evidence?.raw ?? null, !!stamp.evidence?.settled)),
          verifyFinal: () => scoped(operation, () => verify(journal, false)),
        }), operation);
        let evidenceMayExist = !!stamp.evidence && !stamp.evidence.settled;
        try {
          if (!evidenceMayExist) {
            // A host rejection after dispatch does not establish a vacant slot.
            evidenceMayExist = true;
            const createResult = await area.createJournal();
            if (isResult(createResult) && createResult.operationId === operation.operationId && !createResult.ok && createResult.error.code !== "partial") {
              evidenceMayExist = false;
            }
            take(createResult, operation);
          }

          const activate = {
            note: vault.activateExistingMarkdownIfUnchanged!.bind(vault),
            state: vault.activateExistingReadingStateIfUnchanged!.bind(vault),
            book: vault.activateExistingHighlightBookIfUnchanged!.bind(vault),
          };
          for (const role of roles) {
            const before = stamp.current[role];
            const after = plan.after[role];
            const path = stamp.paths[role];
            if (same(before, after)) continue;
            await verify(journal, false);
            const observed = await readSlot(path, operation);
            if (!same(before, observed)) fail(invalid("The next reading-record slot changed before publication"));
            current(operation, isIdle);
            if (before === null) {
              // Only replacement may fill the precise vacancy measured by the plan.
              if (mode !== "replace" || role === "book") return fail(invalid("The canonical reading-record slot disappeared"));
              const created = take(await area.createMissing(role, after), operation);
              if (created.path !== path) fail(pendingBookRecordImportError(target.bookId));
            } else {
              const activated = take(await activate[role](path, before.slice(), after.slice(), operation, guardActivation), operation);
              if (activated.path !== path || activated.activation !== "applied") fail(pendingBookRecordImportError(target.bookId));
            }
            stamp.current[role] = after;
          }

          take(await area.settle(), operation);
          const finished = take(await observeBookRecordImport(vault, target.bookId, operation, true), operation);
          if (!guard() || !area.current() || !finished?.settled || !same(finished.raw, journal)) {
            fail(pendingBookRecordImportError(target.bookId));
          }
          return { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
        } catch (error) {
          if (!evidenceMayExist) throw error;
          return fail(pendingBookRecordImportError(target.bookId));
        }
      });
    },
  };
}
