import type { VaultAdapter, VaultEntry } from "./adapter-contracts";
import { discoverBackupPackages } from "./backup-discovery";
import { isVerifiedBackupSource, openBackupArchiveSource, openBackupVaultSource, type VerifiedBackupSource } from "./backup-source";
import { parseSemanticBookNoteV3 } from "./book-notes-v3-semantic";
import { inspectBookNoteIdentityV3 } from "./book-notes-v3";
import { isBookNoteOwnershipLeaf } from "./book-note-ownership";
import { checkBookRecordImportDuties } from "./book-record-import-evidence";
import { createDomainError, errorResult, isResult, isSafeRelativePath, okResult, operationContextError, type DomainError, type DomainErrorCode,
  type JsonObject, type OperationContext, type Result } from "./contracts";
import { captureBookSourceTarget, confirmOriginal, watchBookRecovery, type BookSourceTarget, type RestoreBookSourceOutcome, type RestoreBookSourceRequest } from "./library-source-recovery";
import type { BackupArchiveSource, BackupManifest, WorkspaceStore } from "./reader-data-contracts";
import { verifyNoRetainedBookWork } from "./retained-book-work";
import { matchesBookSource, sha256Hex } from "./source-bytes";
import { validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3, type BookDocumentV3 } from "./v3-models";
import { portableSourcePathKey, workspacePaths } from "./v3-paths";

export interface RestoreMissingBookRecordsRequest extends BookSourceTarget { source: BackupArchiveSource; name: string }
type RecordRole = "note" | "state";
export interface RestoreMissingBookRecordsOutcome {
  kind: "book-records-restored";
  workspaceId: string;
  bookId: string;
  restored: readonly RecordRole[];
  preserved: readonly RecordRole[];
  stagingRetained?: true;
}
const bookSourceTargetKeys: readonly string[] = ["workspaceId", "bookId", "expectedSource"];
const archiveRequestKeys = [...bookSourceTargetKeys, "source", "name"];

/** Retain the exact range reader while a Book or maintenance barrier runs. */
export function captureRestoreMissingBookRecords(input: RestoreMissingBookRecordsRequest): RestoreMissingBookRecordsRequest | undefined {
  try {
    if (!input) return undefined;
    const keys = Object.keys(input);
    if (keys.length !== archiveRequestKeys.length || keys.some(key => !archiveRequestKeys.includes(key))) return undefined;
    const target = captureBookSourceTarget(input), { source, name } = input;
    if (!target || !source || !Number.isSafeInteger(source.size) || source.size <= 0 || typeof source.read !== "function"
      || typeof name !== "string" || !/^[^/\\]{1,255}\.zip$/i.test(name)) return undefined;
    return { ...target, source: Object.freeze({ size: source.size, read: source.read.bind(source) }), name };
  } catch { return undefined; }
}

type Stamp = { book: BookDocumentV3; marker: JsonObject; workspaceCreated: string; removedAt?: string };
type Ports = {
  vault: VaultAdapter;
  store: WorkspaceStore;
  current(): boolean;
  readBook(id: string, context: OperationContext): Promise<Result<BookDocumentV3>>;
  restore(request: RestoreBookSourceRequest, context: OperationContext): Promise<Result<RestoreBookSourceOutcome>>;
};
class Refusal extends Error { constructor(readonly reason: DomainError) { super(reason.message); } }
function stop(code: DomainErrorCode, message: string): never { throw new Refusal(createDomainError(code, { message })); }
function take<T>(value: Result<T>, context: OperationContext): T {
  if (!isResult(value) || value.operationId !== context.operationId) stop("security-rejected", "Unconfirmed source operation response");
  if (!value.ok) throw new Refusal(value.error);
  return value.value;
}
async function result<T>(context: OperationContext, run: () => Promise<T>): Promise<Result<T>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  try { return okResult(context.operationId, await run()); }
  catch (cause) {
    const reason = cause instanceof Refusal ? cause.reason : createDomainError("failed", { message: "Book source operation failed", cause });
    return errorResult(context.operationId, reason);
  }
}
const bookMember = (id: string) => `workspace/books/${id}.json`;
function eligible(manifest: BackupManifest, target: BookSourceTarget): boolean {
  if (manifest.workspaceId !== target.workspaceId || manifest.profile !== "full" || !manifest.sourceIncluded) return false;
  return manifest.files.some(file => file.kind === "workspace" && file.path === bookMember(target.bookId))
    && manifest.files.some(file => file.kind === "source" && file.bytes === target.expectedSource.byteSize
      && file.sha256 === target.expectedSource.sha256.toLowerCase());
}

export function createLibrarySourceRecovery(ports: Ports) {
  const paths = workspacePaths(ports.store);
  function live(context: OperationContext): void {
    if (context.signal.aborted || !ports.current()) stop("cancelled", "The source operation is no longer current");
  }
  function capture(input: BookSourceTarget, context: OperationContext): BookSourceTarget {
    live(context);
    const target = input && Object.keys(input).every(key => bookSourceTargetKeys.includes(key)) ? captureBookSourceTarget(input) : undefined;
    if (!target || (context.bookId !== undefined && context.bookId !== target.bookId)) stop("invalid-input", "Invalid book source scope");
    return target;
  }
  function sourcePath(target: BookSourceTarget): string {
    const path = paths.v3VaultPath(target.expectedSource.path);
    if (typeof path !== "string") throw new Refusal(path);
    return path;
  }
  async function inspect(target: BookSourceTarget, context: OperationContext, removed: boolean): Promise<Stamp> {
    live(context);
    const { store, vault } = ports;
    if (!store.validateWorkspace || !store.resolveBookIdBySourcePath || workspacePaths(vault).V3_ROOT !== paths.V3_ROOT) {
      stop("unsupported", "Verified workspace scope is unavailable");
    }
    const marker = take(await store.validateWorkspace(context, target.workspaceId), context);
    const owner = take(await store.resolveBookIdBySourcePath(sourcePath(target), { ...context, bookId: undefined }, "portable"), context);
    const book = take(await ports.readBook(target.bookId, context), context);
    live(context);
    const source = target.expectedSource;
    if (marker.workspaceId !== target.workspaceId || typeof marker.createdAt !== "string" || owner !== target.bookId || book.bookId !== target.bookId
      || book.source.path !== source.path || book.source.sha256.toLowerCase() !== source.sha256.toLowerCase() || book.source.byteSize !== source.byteSize
      || (removed && typeof book.libraryMetadata?.removedFromLibraryAt !== "string")) {
      stop("conflict", "The registered book, membership or original EPUB changed");
    }
    return { book, marker, workspaceCreated: marker.createdAt, removedAt: book.libraryMetadata?.removedFromLibraryAt };
  }
  function unchanged(before: Stamp, after: Stamp): void {
    // A same-revision replacement is not the captured Book.
    if (JSON.stringify(before.book) !== JSON.stringify(after.book)
      || before.workspaceCreated !== after.workspaceCreated || before.removedAt !== after.removedAt) {
      stop("stale", "The book or workspace changed during source verification");
    }
  }
  function parseMember(bytes: Uint8Array): unknown { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  async function open(root: string, target: BookSourceTarget, stamp: Stamp, context: OperationContext) {
    live(context);
    const source = take(await openBackupVaultSource(ports.vault, root, context), context), report = source.report;
    if (!eligible(report.manifest, target)) stop("conflict", "The backup does not contain the selected original");
    const book = validateBookDocumentV3(parseMember(take(await source.read(bookMember(target.bookId), context), context)));
    if (!book.ok || book.value.bookId !== target.bookId || book.value.createdAt !== stamp.book.createdAt
      || book.value.source.path !== target.expectedSource.path || book.value.source.byteSize !== target.expectedSource.byteSize
      || book.value.source.sha256.toLowerCase() !== target.expectedSource.sha256.toLowerCase()) {
      stop("conflict", "The backup Book does not own the registered original");
    }
    const archived = book.value.source;
    if (!report.manifest.files.some(file => file.kind === "source" && file.path === archived.path
      && file.bytes === archived.byteSize && file.sha256 === archived.sha256.toLowerCase())) {
      stop("conflict", "The backup Book does not own the registered original");
    }
    const marker = parseMember(take(await source.read("workspace/workspace.json", context), context));
    if (!marker || typeof marker !== "object" || !("createdAt" in marker) || marker.createdAt !== stamp.workspaceCreated) {
      stop("conflict", "The backup workspace identity changed");
    }
    live(context);
    return { root, source, path: archived.path };
  }
  async function find(target: BookSourceTarget, stamp: Stamp, context: OperationContext) {
    const packages = take(await discoverBackupPackages(ports.vault, context), context);
    const candidates = packages.filter(pkg => pkg.kind === "backup" && pkg.manifest && eligible(pkg.manifest, target))
      .sort((first, second) => second.manifest!.createdAt.localeCompare(first.manifest!.createdAt));
    for (const choice of candidates) {
      live(context);
      try { return await open(choice.root, target, stamp, context); }
      catch (cause) {
        live(context);
        if (!(cause instanceof Refusal) || cause.reason.code === "cancelled") throw cause;
        // An unusable historical package grants no authority; continue with the next read-only candidate.
      }
    }
  }
  async function directFiles(parent: string, operation: OperationContext): Promise<readonly VaultEntry[]> {
    const entries = take(await ports.vault.list(parent, operation), operation), prefix = `${parent}/`;
    if (!Array.isArray(entries) || (entries as readonly VaultEntry[]).some(entry => !entry || !isSafeRelativePath(entry.path)
      || !entry.path.startsWith(prefix) || entry.path.slice(prefix.length).includes("/") || !["file", "folder"].includes(entry.kind))) {
      stop("security-rejected", "Invalid reading-record directory listing");
    }
    return entries as readonly VaultEntry[];
  }
  async function occupied(path: string, operation: OperationContext): Promise<boolean> {
    const parent = path.slice(0, path.lastIndexOf("/"));
    const occupants = (await directFiles(parent, operation)).filter(entry => portableSourcePathKey(entry.path) === portableSourcePathKey(path));
    if (occupants.length > 1 || occupants.some(entry => entry.path !== path || entry.kind !== "file")) {
      stop("conflict", "Reading-record slot has a portable-equivalent occupant");
    }
    const present = take(await ports.vault.exists(path, operation), operation);
    if (present !== (occupants.length === 1)) stop("conflict", "Reading-record slot changed during verification");
    return present;
  }
  async function assertNoteOwner(stamp: Stamp, notePath: string, operation: OperationContext): Promise<void> {
    const { book, marker } = stamp, { store, vault } = ports;
    if (!store.readBookNoteBinding || (marker.schemaVersion !== 2 && marker.schemaVersion !== 3)) stop("unsupported", "Verified Note ownership is unavailable");
    const binding = await store.readBookNoteBinding(book.bookId, operation);
    if (!isResult(binding) || binding.operationId !== operation.operationId) stop("security-rejected", "Invalid Book Note ownership result");
    if (binding.ok) {
      if (binding.value.bookId !== book.bookId || binding.value.workspaceId !== marker.workspaceId || binding.value.notePath !== notePath) {
        stop("conflict", "Book Note ownership changed");
      }
    } else {
      const cause = binding.error.cause as { kind?: string; notePath?: string } | undefined;
      if (marker.schemaVersion !== 3 || binding.error.code !== "missing" || cause?.kind !== "missing-owned-markdown" || cause.notePath !== notePath) throw new Refusal(binding.error);
    }

    const bookDirectory = `${paths.V3_ROOT}/workspace/books`;
    for (const entry of await directFiles(bookDirectory, operation)) {
      const leaf = entry.path.slice(bookDirectory.length + 1);
      if (marker.schemaVersion === 2 && isBookNoteOwnershipLeaf(leaf)) continue;
      if (entry.kind !== "file" || !/^[A-Za-z0-9_-]{1,128}\.json$/.test(leaf)) stop("conflict", "Book Note claim inventory is ambiguous");
      const id = leaf.slice(0, -5), owner = take(await ports.readBook(id, { ...operation, bookId: id }), operation);
      if (owner.bookId !== id || (id !== book.bookId && portableSourcePathKey(owner.note.path) === portableSourcePathKey(book.note.path))) {
        stop("conflict", "Another Book claims the Note path");
      }
    }
    // A missing owned Note can have been moved outside its original slot.
    for (const entry of await directFiles(`${paths.V3_ROOT}/notes`, operation)) {
      if (entry.path === notePath) continue;
      if (entry.kind !== "file" || !entry.path.endsWith(".md")) stop("conflict", "Book Note inventory is ambiguous");
      const identity = inspectBookNoteIdentityV3(take(await vault.read(entry.path, { ...operation, bookId: undefined }), operation));
      if (!identity.ok || identity.value.bookId === book.bookId) stop("conflict", "A different Note file may already belong to this Book");
    }
  }

  function restoreMissingFromBackup(
    input: BookSourceTarget, openSource: () => Promise<Result<VerifiedBackupSource>>,
    context: OperationContext, importIdle: () => boolean, mode: "removed" | "preview-existing" | { expectedGaps: string },
  ) {
    type Outcome = RestoreMissingBookRecordsOutcome & { fingerprint?: string };
    return result<Outcome>(context, async () => {
      const target = capture(input, context);
      const watch = watchBookRecovery(ports.vault, target.bookId, sourcePath(target));
      try {
        const receipt = await recover(target, watch);
        if (!watch.current()) stop(mode !== "preview-existing" && receipt.restored.length ? "partial" : "stale",
          "Book or reading records changed during recovery");
        return receipt;
      } finally { watch.close(); }
    });

    async function recover(target: BookSourceTarget, watch: ReturnType<typeof watchBookRecovery>): Promise<Outcome> {
      const existing = mode !== "removed", before = await inspect(target, context, !existing);
      const { book } = before, { store, vault } = ports, { bookId } = book;
      const notePath = paths.v3VaultPath(book.note.path), statePath = paths.v3BookPath(bookId, "states");
      if (typeof notePath !== "string" || typeof statePath !== "string" || paths.validateV3PhysicalPath(notePath)) {
        stop("security-rejected", "Invalid canonical reading-record paths");
      }
      watch.protectNote(notePath);
      const noteExists = await occupied(notePath, context), stateExists = await occupied(statePath, context);
      if (!noteExists) watch.protectNoteClaims();
      if (!stateExists) watch.protectState(statePath);
      const outcome = (restored: readonly RecordRole[], preserved: readonly RecordRole[]): RestoreMissingBookRecordsOutcome => ({
        kind: "book-records-restored", workspaceId: target.workspaceId, bookId, restored, preserved,
      });
      if (existing && noteExists && stateExists) {
        if (mode !== "preview-existing") stop("stale", "The confirmed reading-record gaps are no longer vacant");
        return outcome([], ["note", "state"]);
      }

      const source = take(await openSource(), context);
      if (!isVerifiedBackupSource(source)) stop("security-rejected", "Unverified reading-record source");
      const manifest = source.report.manifest;
      if (manifest.workspaceId !== target.workspaceId || manifest.profile === "knowledge") stop("conflict", "Choose a workspace or full backup from this library");
      const marker = validateWorkspaceMarkerV3(parseMember(take(await source.read("workspace/workspace.json", context), context)));
      const archived = validateBookDocumentV3(parseMember(take(await source.read(bookMember(bookId), context), context)));
      if (!marker.ok || marker.value.workspaceId !== target.workspaceId || marker.value.createdAt !== before.workspaceCreated
        || !archived.ok || archived.value.bookId !== bookId || archived.value.createdAt !== book.createdAt || archived.value.revision > book.revision
        || archived.value.source.path !== book.source.path || archived.value.source.sha256.toLowerCase() !== book.source.sha256.toLowerCase()
        || archived.value.source.byteSize !== book.source.byteSize) stop("conflict", "Backup does not match the current Book and original edition");

      const hasScope = (operation: OperationContext) => !operation.signal.aborted && ports.current() && importIdle() && watch.current();
      const guard = async (operation: OperationContext, checkRetained = true) => {
        if (!hasScope(operation)) stop("conflict", "Reading-record recovery is no longer current");
        if ((!existing && !store.queryJsonReplacements) || !store.queryImports || !store.listOriginalBookAssetImports) {
          stop("unsupported", "Reading-record recovery cannot inspect unfinished activity");
        }
        const replacements = existing ? undefined : take(await store.queryJsonReplacements!(operation), operation);
        const imports = take(await store.queryImports({ ...operation, bookId: undefined }), operation);
        const assetImports = take(await store.listOriginalBookAssetImports({ bookId }, operation), operation);
        if (replacements?.replacements.length || imports.issues.length || imports.imports.some(item => item.bookId === bookId && item.status !== "published")
          || assetImports.some(item => item.responsibility === "pending") || book.annotations.some(annotation => annotation.projectionState === "pending")
          || book.tombstones?.some(tombstone => tombstone.status === "pending")) stop("conflict", "An unfinished operation protects these reading records");
        if (existing && !await matchesBookSource(take(await vault.read(sourcePath(target), operation), operation), target.expectedSource)) {
          stop("source-changed", "The registered EPUB no longer matches its original identity");
        }
        const after = await inspect(target, operation, !existing);
        unchanged(before, after);
        take(await checkBookRecordImportDuties(vault, { ...operation, bookId }), operation);
        if (existing && checkRetained) take(await verifyNoRetainedBookWork(vault, [bookId], operation), operation);
        if (JSON.stringify(before.marker) !== JSON.stringify(after.marker) || !hasScope(operation)) stop("conflict", "Reading-record workspace changed");
      };
      await guard(context, false);
      if (noteExists !== await occupied(notePath, context) || stateExists !== await occupied(statePath, context)) {
        stop("stale", "A reading-record slot changed during preparation");
      }
      const state = await store.readState(bookId, context);
      if (!isResult(state) || state.operationId !== context.operationId) stop("security-rejected", "Invalid reading state result");
      if (stateExists ? !state.ok : state.ok || state.error.code !== "missing") stop("conflict", "A current or recoverable ReadingState already owns its slot");

      const pending: { role: RecordRole; path: string; bytes: Uint8Array }[] = [], preserved: RecordRole[] = [];
      if (noteExists) preserved.push("note");
      else {
        const saved = archived.value;
        if (saved.note.path !== book.note.path || JSON.stringify(saved.annotations) !== JSON.stringify(book.annotations)
          || JSON.stringify(saved.tombstones ?? []) !== JSON.stringify(book.tombstones ?? [])
          || book.annotations.some(annotation => annotation.projectionState !== "consistent")) stop("conflict", "The backup Note cannot be paired with the current Book annotations");
        await assertNoteOwner(before, notePath, context);
        const bytes = take(await source.read(saved.note.path, context), context);
        const note = await parseSemanticBookNoteV3(bytes, bookId, target.workspaceId);
        if (!note.ok || note.value.units.length !== book.annotations.length
          || book.annotations.some(annotation => !note.value.units.some(unit => unit.annotationId === annotation.annotationId))) {
          stop("conflict", "Backup Note relationships are incomplete");
        }
        pending.push({ role: "note", path: notePath, bytes });
      }
      if (stateExists) preserved.push("state");
      else {
        const bytes = take(await source.read(`workspace/states/${bookId}.json`, context), context);
        const saved = validateReadingStateV3(parseMember(bytes));
        if (!saved.ok || saved.value.bookId !== bookId) stop("conflict", "Invalid backup ReadingState");
        pending.push({ role: "state", path: statePath, bytes });
      }
      const restore = vault.restoreBookRecordIfAbsent?.bind(vault);
      if (pending.length && !restore && !existing) stop("unsupported", "This vault cannot safely fill an absent reading record without overwriting");
      await guard(context);
      if (existing) {
        const members = await Promise.all(pending.map(async record => [record.role, record.path, await sha256Hex(record.bytes)]));
        const fingerprint = await sha256Hex(new TextEncoder().encode(JSON.stringify([before.marker, before.book, source.report.manifestSha256, preserved, members])));
        if (mode === "preview-existing") return { ...outcome(pending.map(record => record.role), preserved), fingerprint };
        if (mode.expectedGaps !== fingerprint) stop("stale", "The confirmed reading-record gaps changed");
      }

      const restored: RecordRole[] = [];
      let stagingRetained = false;
      async function verifyRestored(operation: OperationContext) {
        // An earlier member can change without a timely host notification.
        for (const record of pending) {
          if (!restored.includes(record.role)) continue;
          const bytes = take(await vault.read(record.path, operation), operation);
          if (!(bytes instanceof Uint8Array) || bytes.length !== record.bytes.length
              || !bytes.every((byte, index) => byte === record.bytes[index])) {
            stop("partial", "A restored reading record changed before recovery finished");
          }
        }
        if (!hasScope(operation)) stop("partial", "The reading-record recovery scope changed");
      }
      function uncertainPlacement(cause: unknown): never {
        throw new Refusal(createDomainError("partial", { message: "Reading-record placement outcome is unknown", cause }));
      }
      try {
        for (const record of pending) {
          const verifyScope = (operation: OperationContext) => result<void>(operation, async () => {
            if (record.role === "note") await assertNoteOwner(before, notePath, operation);
            else {
              const latest = await store.readState(bookId, operation);
              if (!isResult(latest) || latest.operationId !== operation.operationId || (!latest.ok && latest.error.code !== "missing")) {
                stop("conflict", "The ReadingState slot gained recovery evidence");
              }
            }
            await guard(operation);
            if (restore && restored.length) await verifyRestored(operation);
          });
          if (!restore) {
            take(await verifyScope(context), context);
            if (await occupied(record.path, context) || !hasScope(context)) stop("conflict", "The confirmed reading-record slot is no longer vacant");
            if (restored.length) await verifyRestored(context);
            // The existing create-only SDK path is never substituted with modify or a retry.
            const proposed = Uint8Array.from(record.bytes);
            try {
              watch.expectCreate(record.path);
              const receipt = await vault.create(record.path, proposed, context, () => hasScope(context));
              if (!isResult(receipt) || !receipt.ok || receipt.operationId !== context.operationId || receipt.value.path !== record.path) {
                stop("partial", "Reading-record create receipt is unconfirmed");
              }
              watch.endCreate(receipt.value);
              const found = take(await vault.read(record.path, context), context);
              if (!(found instanceof Uint8Array) || found.length !== proposed.length || !found.every((byte, index) => byte === proposed[index])) {
                stop("partial", "New reading record could not be verified");
              }
              await guard(context);
            } catch (cause) { uncertainPlacement(cause); }
            restored.push(record.role);
            continue;
          }
          const receipt = await (async () => {
            if (!hasScope(context)) stop("conflict", "The reading-record placement scope changed");
            watch.expectCreate(record.path);
            try { return await restore({ ...record, verifyScope, isCurrent: () => hasScope(context) }, context); }
            catch (cause) { return uncertainPlacement(cause); }
            finally { watch.endCreate(); }
          })();
          if (!isResult(receipt) || receipt.operationId !== context.operationId
            || (receipt.ok && (receipt.value?.path !== record.path || !["retained", "cleared"].includes(receipt.value.staging)))) {
            stop("partial", "Reading-record placement receipt unconfirmed");
          }
          const placed = take(receipt, context);
          restored.push(record.role);
          stagingRetained ||= placed.staging === "retained";
        }
        if (restored.length) await verifyRestored(context);
      } catch (cause) {
        if (!restored.length) throw cause;
        throw new Refusal(createDomainError("partial", { message: "Reading-record recovery could not be confirmed. Check the existing records before retrying.", cause: { restored, cause } }));
      }
      return { ...outcome(restored, preserved), ...(stagingRetained ? { stagingRetained: true as const } : {}) };
    }
  }

  return {
    restoreMissingBookRecords(request: RestoreMissingBookRecordsRequest, context: OperationContext, importIdle: () => boolean) {
      const { source, name, ...target } = request;
      return restoreMissingFromBackup(target, () => openBackupArchiveSource(source, name, context), context, importIdle, "removed");
    },
    async previewExistingRecordGaps(target: BookSourceTarget, source: VerifiedBackupSource, context: OperationContext) {
      const preview = await restoreMissingFromBackup(target, () => Promise.resolve(okResult(context.operationId, source)), context, () => true, "preview-existing");
      if (!preview.ok) return preview;
      const { fingerprint, restored } = preview.value;
      return okResult(context.operationId, fingerprint ? { fingerprint, missing: restored } : null);
    },
    fillExistingRecordGaps(target: BookSourceTarget, source: VerifiedBackupSource, fingerprint: string, context: OperationContext, importIdle: () => boolean) {
      return restoreMissingFromBackup(target, () => Promise.resolve(okResult(context.operationId, source)), context, importIdle, { expectedGaps: fingerprint });
    },
    resolveRemovedBookSource(input: BookSourceTarget, context: OperationContext): Promise<Result<string>> {
      const operation = { ...context };
      return result<string>(operation, async () => {
        const target = capture(input, operation), path = sourcePath(target);
        const watch = watchBookRecovery(ports.vault, target.bookId, path);
        try {
          const before = await inspect(target, operation, true);
          const bytes = take(await ports.vault.read(path, operation), operation);
          if (!(bytes instanceof Uint8Array) || !await matchesBookSource(bytes, target.expectedSource)) {
            stop("source-changed", "The registered EPUB no longer matches its original identity");
          }
          // Recheck isolation after reading, not just before opening a potentially large book.
          live(operation);
          if (!ports.vault.inspectBookSourceAliases) stop("unsupported", "Physical source isolation checks are unavailable");
          watch.beginIsolation();
          take(await ports.vault.inspectBookSourceAliases(path, operation), operation);
          unchanged(before, await inspect(target, operation, true));
          take(await confirmOriginal(ports.vault, path, target.expectedSource, operation, watch), operation);
          if (!watch.current()) stop("source-changed", "The registered EPUB changed before handoff");
          live(operation);
          return path;
        } finally { watch.close(); }
      });
    },
    restoreBookSourceFromBackup(input: BookSourceTarget, context: OperationContext): Promise<Result<RestoreBookSourceOutcome>> {
      const operation = { ...context };
      return result<RestoreBookSourceOutcome>(operation, async () => {
        const target = capture(input, operation), before = await inspect(target, operation, false), backup = await find(target, before, operation);
        if (!backup) stop("missing", "No verified full backup contains this original EPUB");
        const bytes = take(await backup.source.read(backup.path, operation), operation);
        unchanged(before, await inspect(target, operation, false));
        return take(await ports.restore({ ...target, bytes }, operation), operation);
      });
    },
  };
}
