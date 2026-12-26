import { matchesBookSource } from "./source-bytes";
import type { CreatedRecordWitness, VaultAdapter, VaultChange, VaultEntry } from "./adapter-contracts";
import type { WriteReceipt } from "./reader-data-contracts";
import { createDomainError, errorResult, isJsonObject, isResult, isSafeRelativePath, isStableId, okResult, securityRejected,
  type BookId, type JsonObject, type OperationContext, type Result } from "./contracts";
import { portableSourcePathKey, workspacePaths } from "./v3-paths";
import { watchWorkspaceMarker } from "./workspace-marker-guard";
import type { BookDocumentV3 } from "./v3-models";

export interface BookSourceTarget {
  workspaceId: string;
  bookId: BookId;
  expectedSource: Pick<BookDocumentV3["source"], "path" | "sha256" | "byteSize">;
}
export interface RestoreBookSourceRequest extends BookSourceTarget {
  bytes: Uint8Array;
  /** An externally placed file can be verified, but this request must not write. */
  verifyOnly?: true;
}
export type RestoreBookSourceOutcome = {
  workspaceId: string; bookId: BookId; kind: "book-source-restored"; status: "restored" | "already-present"; stagingRetained?: true;
};
export const SOURCE_PLACEMENT_UNAVAILABLE = "This vault cannot create and verify the original EPUB at its registered path.";

function isBytes(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]";
}
function originalBookPath(value: unknown): value is string {
  return isSafeRelativePath(value) && /^library\/[^/:]+\.epub$/.test(value);
}
export function captureBookSourceTarget(input: BookSourceTarget): BookSourceTarget | undefined {
  const { workspaceId, bookId, expectedSource } = input;
  if (!isStableId(workspaceId) || !isStableId(bookId) || !isJsonObject(expectedSource) || Object.keys(expectedSource).length !== 3) return undefined;
  const { path, byteSize, sha256 } = expectedSource;
  if (!originalBookPath(path) || typeof byteSize !== "number" || !Number.isSafeInteger(byteSize) || byteSize <= 0
    || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256)) return undefined;
  return { workspaceId, bookId, expectedSource: { path, byteSize, sha256 } };
}

/** Snapshot the request before the same-Book barrier can suspend it. */
export function captureRestoreBookSource(request: RestoreBookSourceRequest): RestoreBookSourceRequest | undefined {
  try {
    if (!request || typeof request !== "object"
      || Object.keys(request).some(key => !["workspaceId", "bookId", "expectedSource", "bytes", "verifyOnly"].includes(key))
      || ("verifyOnly" in request && request.verifyOnly !== true)) return undefined;
    const target = captureBookSourceTarget(request), bytes = request.bytes;
    if (!target || !isBytes(bytes)) return undefined;
    return { ...target, bytes: Uint8Array.from(bytes), ...(request.verifyOnly ? { verifyOnly: true as const } : {}) };
  } catch { return undefined; }
}

function exactSourceRecoveryResult(value: unknown, operationId: string): boolean {
  return isResult(value) && value.operationId === operationId;
}
function sameSource(a: BookSourceTarget["expectedSource"], b: BookSourceTarget["expectedSource"]): boolean {
  return a.path === b.path && a.byteSize === b.byteSize && a.sha256.toLowerCase() === b.sha256.toLowerCase();
}
function completeSlotEntry(entry: VaultEntry, prefix: string): boolean {
  return !!entry && isSafeRelativePath(entry.path) && entry.path.startsWith(prefix)
    && !entry.path.slice(prefix.length).includes("/") && (entry.kind === "file" || entry.kind === "folder");
}

export async function inspectBookSourceSlot(vault: VaultAdapter, path: string, context: OperationContext): Promise<Result<"occupied" | "absent">> {
  const { operationId } = context, parent = path.slice(0, path.lastIndexOf("/")), key = portableSourcePathKey(path);
  const unverified = (message: string) => errorResult<never>(operationId, securityRejected(message));
  const conflict = (message: string) => errorResult<never>(operationId, createDomainError("conflict", { message }));
  const listed = await vault.list(parent, context);
  if (!exactSourceRecoveryResult(listed, operationId)) return unverified("Invalid Library listing result");
  if (!listed.ok) return listed;
  if (!Array.isArray(listed.value)) return unverified("Invalid Library listing");
  let occupied = false;
  for (const entry of listed.value as readonly VaultEntry[]) {
    if (!completeSlotEntry(entry, `${parent}/`)) return unverified("Incomplete Library slot listing");
    if (portableSourcePathKey(entry.path) !== key) continue;
    if (occupied || entry.path !== path || entry.kind !== "file") return conflict("The EPUB slot has a portable-equivalent occupant");
    occupied = true;
  }
  const exists = await vault.exists(path, context);
  if (!exactSourceRecoveryResult(exists, operationId)) return unverified("Invalid source presence result");
  if (!exists.ok) return exists;
  if (exists.value !== occupied) return conflict("The EPUB slot changed during inspection");
  if (!occupied && vault.verifyBookSourceVacancy) {
    const physical = await vault.verifyBookSourceVacancy(path, context);
    if (!exactSourceRecoveryResult(physical, operationId) || (physical.ok && physical.value !== undefined)) return unverified("Invalid Library vacancy result");
    if (!physical.ok) return physical;
  }
  return context.signal.aborted ? errorResult(operationId, createDomainError("cancelled")) : okResult(operationId, occupied ? "occupied" : "absent");
}

/** Pin the source and its unique Book owner while asynchronous checks run.
 * Changes are permanent evidence, even if the host reuses the file and its stat.
 * During a create-only call only one exact creation at that destination is expected.
 * The adapter still has to establish vacancy and verify its own resulting file.
 */
export function watchBookRecovery(vault: VaultAdapter, bookId: BookId, path: string) {
  const root = workspacePaths(vault).V3_ROOT;
  const books = portableSourcePathKey(root + "/workspace/books");
  const notes = portableSourcePathKey(root + "/notes");
  const source = portableSourcePathKey(path);
  const library = source.slice(0, source.lastIndexOf("/") + 1);
  const created = new Map<string, { proof: CreatedRecordWitness; notified: boolean }>();
  let pending: { slot: string; event?: VaultChange } | undefined;
  let state: string | undefined, note: string | undefined;
  let checkNoteClaims = false, invalid = false;
  let isolation: "inactive" | "checking" | "changed" | "sealed" = "inactive";

  function relevant(name?: string) {
    if (!name) return false;
    const key = portableSourcePathKey(name);
    if (key === source || source.startsWith(key + "/") || key === books || key.startsWith(books + "/")) return true;
    if (isolation !== "inactive" && key.startsWith(library) && key.endsWith(".epub") && !key.slice(library.length).includes("/")) {
      if (isolation === "sealed") return true;
      isolation = "changed";
    }
    return (checkNoteClaims && key.startsWith(notes + "/"))
      || [note, state].some(slot => slot !== undefined && (slot === key || slot.startsWith(key + "/")));
  }

  const guard = watchWorkspaceMarker(vault, bookId, change => {
    if (change.kind === "create" && !change.previousPath) {
      if (pending && change.path === pending.slot && !pending.event) {
        pending.event = change;
        return false;
      }
      const file = created.get(change.path);
      if (file && !file.notified && file.proof.owns(change)) {
        file.notified = true;
        return false;
      }
    }
    return relevant(change.path) || relevant(change.previousPath);
  });
  return {
    current() {
      try {
        for (const file of created.values()) if (!file.proof.current()) invalid = true;
      } catch { invalid = true; }
      return !invalid && guard.current();
    },
    close: guard.close,
    protectNote(slot: string) { note = portableSourcePathKey(slot); },
    protectNoteClaims() { checkNoteClaims = true; },
    protectState(slot: string) { state = portableSourcePathKey(slot); },
    beginIsolation() { isolation = "checking"; },
    sealIsolation() {
      const changed = isolation === "changed";
      isolation = "sealed";
      return changed;
    },
    expectCreate(slot: string) { pending = { slot }; },
    endCreate(receipt?: WriteReceipt) {
      if (pending && receipt && vault.takeCreatedRecordWitness) {
        const proof = vault.takeCreatedRecordWitness(receipt);
        if (!proof || (pending.event && !proof.owns(pending.event))) invalid = true;
        else created.set(pending.slot, { proof, notified: !!pending.event });
      }
      pending = undefined;
    },
  };
}

/** Re-read after ownership checks even if no file event was delivered. A sibling
 * may invalidate the alias scan. Allow one new scan and reject further drift.
 */
export async function confirmOriginal(vault: VaultAdapter, path: string, expected: BookSourceTarget["expectedSource"],
  context: OperationContext, guard: ReturnType<typeof watchBookRecovery>): Promise<Result<void>> {
  const { operationId } = context;
  const changed = () => errorResult<never>(operationId, createDomainError("source-changed"));
  if (!guard.current()) return changed();
  const final = await vault.read(path, context);
  if (!exactSourceRecoveryResult(final, operationId)) return errorResult(operationId, securityRejected("Invalid final EPUB readback"));
  if (!final.ok) return final;
  if (!isBytes(final.value) || !await matchesBookSource(final.value, expected)) return changed();
  if (guard.sealIsolation()) {
    if (!vault.inspectBookSourceAliases) return changed();
    const aliases = await vault.inspectBookSourceAliases(path, context);
    if (!exactSourceRecoveryResult(aliases, operationId) || (aliases.ok && aliases.value !== undefined)) {
      return errorResult(operationId, securityRejected("Invalid source isolation result"));
    }
    if (!aliases.ok) return aliases;
  }
  if (context.signal.aborted) return errorResult(operationId, createDomainError("cancelled"));
  return guard.current() ? okResult(operationId, undefined) : changed();
}

interface RecoveryPorts {
  vault: VaultAdapter;
  path: string;
  readBook: (context: OperationContext) => Promise<Result<BookDocumentV3>>;
  verifyWorkspace: (context: OperationContext) => Promise<Result<JsonObject>>;
  resolveOwner: (context: OperationContext) => Promise<Result<BookId | null>>;
  runtimeCurrent: () => boolean;
  importIdle: () => boolean;
}

export async function restoreBookSource(ports: RecoveryPorts, intent: RestoreBookSourceRequest,
  context: OperationContext): Promise<Result<RestoreBookSourceOutcome>> {
  const { vault, path } = ports, { operationId } = context;
  const conflict = (message: string) => errorResult<never>(operationId, createDomainError("conflict", { message }));
  const unverified = (message: string) => errorResult<never>(operationId, securityRejected(message));
  const cancelled = () => errorResult<never>(operationId, createDomainError("cancelled"));
  let guard: ReturnType<typeof watchBookRecovery> | undefined;
  const current = (operation: OperationContext) => !operation.signal.aborted && ports.runtimeCurrent()
    && (!guard || guard.current());
  const outcome = (status: RestoreBookSourceOutcome["status"], retained = false) => okResult<RestoreBookSourceOutcome>(operationId, {
    kind: "book-source-restored", workspaceId: intent.workspaceId, bookId: intent.bookId, status,
    ...(retained ? { stagingRetained: true as const } : {}),
  });

  try {
    if (!current(context)) return cancelled();
    guard = watchBookRecovery(vault, intent.bookId, path);
    const workspace = await ports.verifyWorkspace(context);
    if (!exactSourceRecoveryResult(workspace, operationId)) return unverified("Invalid source recovery workspace result");
    if (!workspace.ok) return workspace;
    if (workspace.value.workspaceId !== intent.workspaceId) return unverified("Source recovery workspace changed");
    const book = await ports.readBook(context);
    if (!book.ok) return book;
    if (!sameSource(book.value.source, intent.expectedSource)) return conflict("The registered EPUB identity changed");
    if (!await matchesBookSource(intent.bytes, intent.expectedSource)) return conflict("The selected EPUB bytes do not match this book's original");

    const verifyIdentity = async (operation: OperationContext): Promise<Result<void>> => {
      if (!current(operation)) return cancelled();
      const latest = await ports.readBook(operation);
      if (!latest.ok) return latest;
      if (latest.value.createdAt !== book.value.createdAt || !sameSource(latest.value.source, intent.expectedSource)) return conflict("The registered book or EPUB identity changed");
      const scope = await ports.verifyWorkspace(operation);
      if (!exactSourceRecoveryResult(scope, operationId)) return unverified("Invalid source recovery workspace result");
      if (!scope.ok) return scope;
      if (scope.value.workspaceId !== intent.workspaceId || scope.value.createdAt !== workspace.value.createdAt) return conflict("The original workspace changed");
      return current(operation) ? okResult(operationId, undefined) : cancelled();
    };
    const verifyScope = async (operation: OperationContext): Promise<Result<void>> => {
      if (!current(operation)) return cancelled();
      const owner = await ports.resolveOwner(operation);
      if (!exactSourceRecoveryResult(owner, operationId)) return unverified("Invalid source ownership result");
      if (!owner.ok) return owner;
      if (owner.value !== intent.bookId) return conflict("The source is no longer uniquely owned by this book");
      return verifyIdentity(operation);
    };

    const slot = await inspectBookSourceSlot(vault, path, context);
    if (!slot.ok) return slot;
    // For a vacant placement, the adapter must verify scope inside its own create-only boundary.
    if (slot.value === "occupied" || intent.verifyOnly || !vault.restoreBookSourceIfAbsent) {
      const scope = await verifyScope(context);
      if (!scope.ok) return scope;
    }
    if (slot.value === "occupied") {
      const found = await vault.read(path, context);
      if (!exactSourceRecoveryResult(found, operationId)) return unverified("Invalid original EPUB readback");
      if (!found.ok) return found;
      if (!isBytes(found.value) || !await matchesBookSource(found.value, intent.expectedSource)) return conflict("The existing EPUB does not match the registered original");
      const again = await inspectBookSourceSlot(vault, path, context);
      if (!again.ok) return again;
      if (again.value !== "occupied") return conflict("The EPUB disappeared during verification");
      if (vault.inspectBookSourceAliases) {
        guard.beginIsolation();
        const aliases = await vault.inspectBookSourceAliases(path, context);
        if (!exactSourceRecoveryResult(aliases, operationId) || (aliases.ok && aliases.value !== undefined)) return unverified("Invalid source isolation result");
        if (!aliases.ok) return aliases;
      }
      const scope = await verifyScope(context);
      if (!scope.ok) return scope;
      const confirmed = await confirmOriginal(vault, path, intent.expectedSource, context, guard);
      if (!confirmed.ok) return confirmed;
      return current(context) ? outcome("already-present") : cancelled();
    }
    if (intent.verifyOnly) return errorResult(operationId, createDomainError("missing"));
    if (!ports.importIdle()) return conflict("Import activity changed while preparing placement");
    if (!vault.restoreBookSourceIfAbsent) return errorResult(operationId, createDomainError("unsupported", { message: SOURCE_PLACEMENT_UNAVAILABLE }));

    // A thrown call or a malformed success may follow placement: don't dispatch again.
    const partial = () => errorResult<never>(operationId, createDomainError("partial", { message: "Original EPUB placement was not confirmed" }));
    try {
      if (!current(context)) return cancelled();
      guard.expectCreate(path);
      const placed = await vault.restoreBookSourceIfAbsent({ path, bytes: intent.bytes, isCurrent: () => current(context) && ports.importIdle(), verifyScope }, context);
      if (!exactSourceRecoveryResult(placed, operationId)) return partial();
      if (!placed.ok) return placed;
      if (placed.value?.path !== path || !["cleared", "retained"].includes(placed.value.staging) || !current(context) || !ports.importIdle()) return partial();
      return outcome("restored", placed.value.staging === "retained");
    } catch { return partial(); }
  } catch (cause) {
    return errorResult(operationId, createDomainError("failed", { message: "Could not verify original EPUB recovery", cause }));
  } finally {
    guard?.close();
  }
}
