import type { VaultAdapter } from "./adapter-contracts";
import { checkBookRecordImportDuties } from "./book-record-import-evidence";
import { createDomainError, errorResult, isJsonObject, isResult, isStableId, okResult, securityRejected,
  type DomainError, type OperationContext, type Result } from "./contracts";
import type { WorkspaceStore } from "./reader-data-contracts";
import { validateBookDocumentV3, validateWorkspaceMarkerV3, type BookDocumentV3 } from "./v3-models";
import { verifyNoRetainedBookWork } from "./retained-book-work";
import { workspacePaths } from "./v3-paths";

export interface DeleteRemovedBookRecordsRequest {
  workspaceId: string;
  bookId: string;
  expectedDocument: BookDocumentV3;
}
export interface DeletedRemovedBookRecords {
  kind: "removed-book-records-deleted";
  bookId: string;
  removed: string[];
}

/** Capture the rendered Book; even edits at the same revision can invalidate it. */
export function captureDeleteRemovedBookRecords(input: unknown): DeleteRemovedBookRecordsRequest | undefined {
  try {
    const captured: unknown = structuredClone(input);
    if (!isJsonObject(captured) || Object.keys(captured).length !== 3 || !Object.hasOwn(captured, "expectedDocument")) return;
    const { workspaceId, bookId, expectedDocument } = captured;
    if (!isStableId(workspaceId) || !isStableId(bookId)) return;
    const checked = validateBookDocumentV3(expectedDocument);
    if (checked.ok && checked.value.bookId === bookId && checked.value.libraryMetadata?.removedFromLibraryAt) {
      return { workspaceId, bookId, expectedDocument: checked.value };
    }
  } catch { /* Uncloneable inputs carry no deletion authority. */ }
}

interface DeletionPorts { vault: VaultAdapter; store: WorkspaceStore; isCurrent(this: void): boolean }
class Refusal extends Error { constructor(readonly reason: DomainError) { super(reason.message); } }
const conflict = (message: string) => new Refusal(createDomainError("conflict", { message }));
const unsupported = () => new Refusal(createDomainError("unsupported", { message: "Verified workspace and native record deletion are required" }));
function take<T>(value: Result<T>, context: OperationContext): T {
  if (isResult(value) && value.operationId === context.operationId) {
    if (value.ok) return value.value;
    throw new Refusal(value.error);
  }
  throw new Refusal(securityRejected("Record disposal operation returned an invalid result"));
}
function noDispatchError(cause: unknown): DomainError {
  if (cause instanceof Refusal) {
    if (cause.reason.code !== "partial") return cause.reason;
    return createDomainError("conflict", {
      message: "There is unresolved recovery evidence; no record deletion was dispatched", cause: cause.reason,
    });
  }
  return createDomainError("failed", { message: "Book record deletion could not be prepared", cause });
}

/** Hand off to the native deletion confirmation; do not back up or remove records here. */
export async function deleteRemovedBookRecords({ vault, store, isCurrent }: DeletionPorts,
  { workspaceId, bookId, expectedDocument: book }: DeleteRemovedBookRecordsRequest,
  context: OperationContext): Promise<Result<DeletedRemovedBookRecords>> {
  const id = context.operationId, paths = workspacePaths(store);
  const prepare = vault.prepareRemovedBookRecordDisposal?.bind(vault), validateWorkspace = store.validateWorkspace?.bind(store);
  const resolve = store.resolveBookIdBySourcePath?.bind(store), imports = store.queryImports?.bind(store);
  const assetImports = store.listOriginalBookAssetImports?.bind(store), stateCopies = store.queryReadingStateCopies?.bind(store);
  if (workspacePaths(vault).V3_ROOT !== paths.V3_ROOT || !prepare || !validateWorkspace || !resolve || !imports || !assetImports || !stateCopies) {
    return errorResult(id, unsupported().reason);
  }
  const source = paths.v3VaultPath(book.source.path);
  if (typeof source !== "string") return errorResult(id, source);
  const unscoped = { ...context, bookId: undefined };
  const current = () => {
    if (context.signal.aborted) throw new Refusal(createDomainError("cancelled"));
    if (!isCurrent()) throw conflict("The record deletion scope is no longer current");
  };
  const verifyAuthority = async () => {
    current();
    const journal = take(await imports(unscoped), context), original = take(await assetImports({ bookId }, context), context);
    const importing = journal.issues.length || journal.imports.some(row => row.bookId === bookId && row.status !== "published")
      || original.some(row => row.responsibility === "pending");
    if (importing || book.annotations.some(row => row.projectionState === "pending") || book.tombstones?.some(row => row.status === "pending")) {
      throw conflict("An unfinished operation still protects these records");
    }
    take(await verifyNoRetainedBookWork(vault, [bookId], context), context);
    take(await checkBookRecordImportDuties(vault, { ...context, bookId }), context);
    const copies = take(await stateCopies(context), context);
    if (copies.total !== 0 || copies.workspaceId !== workspaceId) throw conflict("The selected State has retained copy evidence");
    const marker = validateWorkspaceMarkerV3(take(await validateWorkspace(context, workspaceId), context));
    if (!marker.ok || marker.value.workspaceId !== workspaceId) throw conflict("The active workspace changed");
    const owner = take(await resolve(source, unscoped, "portable", { bookId, notePath: book.note.path }), context);
    if (owner !== bookId) throw conflict("The removed Book no longer uniquely owns its registered source");
    current();
    return marker.value;
  };
  try {
    const marker = await verifyAuthority();
    const disposal = take(await prepare(book, marker, context), context);
    current();
    const reauthorize = async () => {
      try { await verifyAuthority(); return okResult(id, undefined); }
      catch (cause) { return errorResult<never>(id, noDispatchError(cause)); }
    };
    try {
      const reply = await disposal.prompt(reauthorize, isCurrent);
      if (!isResult(reply) || reply.operationId !== id) throw new Error("Unconfirmed native deletion outcome");
      if (!reply.ok) return reply;
      const removed = reply.value;
      if (!Array.isArray(removed) || removed.length !== disposal.paths.length || disposal.paths.some((path, index) => removed[index] !== path)) {
        throw new Error("Unconfirmed record removal set");
      }
      return okResult(id, { kind: "removed-book-records-deleted", bookId, removed: [...removed as readonly string[]] });
    } catch (cause) {
      return errorResult(id, createDomainError("partial", { message: "Native deletion outcome is unconfirmed; refresh and inspect before continuing", userAction: "repair",
        cause: { removed: [], remaining: [...disposal.paths], cause } }));
    }
  } catch (cause) { return errorResult(id, noDispatchError(cause)); }
}
