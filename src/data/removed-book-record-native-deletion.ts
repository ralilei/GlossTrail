import type { TAbstractFile, TFile, TFolder, Vault } from "obsidian";
import type { RemovedBookRecordDisposal } from "./adapter-contracts";
import { bookNoteOwnershipFiles } from "./book-note-ownership";
import { inspectBookNoteIdentityV3 } from "./book-notes-v3";
import { createDomainError, errorResult, isJsonObject, isResult, okResult, operationContextError, securityRejected,
  type DomainError, type JsonValue, type OperationContext, type Result } from "./contracts";
import { validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3, type BookDocumentV3, type WorkspaceMarkerV3 } from "./v3-models";
import { portableSourcePathKey, type createWorkspacePaths } from "./v3-paths";

type WorkspacePaths = ReturnType<typeof createWorkspacePaths>;
const decoder = new TextDecoder("utf-8", { fatal: true });
const readJSON = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes)) as JsonValue;
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
  return true;
}
function sameJSON(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return (a as readonly JsonValue[]).every((item, index) => sameJSON(item, (b as readonly JsonValue[])[index]));
  }
  if (!isJsonObject(a) || !isJsonObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameJSON(a[key], b[key]));
}
const conflict = (message: string) => createDomainError("conflict", { message });
const cancelled = () => createDomainError("cancelled");
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const folder = (node: TAbstractFile | null): node is TFolder => !!node && "children" in node && Array.isArray(node.children);
const file = (node: TAbstractFile | null): node is TFile => !!node && !("children" in node) && "extension" in node && typeof node.extension === "string";
class Refusal extends Error { constructor(readonly reason: DomainError) { super(reason.message); } }
const refuse = (error: DomainError): never => { throw new Refusal(error); };

/** Only the native prompt can remove a witnessed file. Neither an index nor a disk observation is a deletion lock. */
export async function prepareRemovedBookRecordDisposal(vault: Vault, paths: WorkspacePaths, book: BookDocumentV3,
  marker: WorkspaceMarkerV3, context: OperationContext, promptForDeletion: (file: TFile) => Promise<boolean>,
  physicalIdentity?: (path: string) => Promise<string>): Promise<Result<RemovedBookRecordDisposal>> {
  const invalid = operationContextError(context);
  if (invalid) return errorResult(context?.operationId, invalid);
  context = { ...context };
  const id = context.operationId;
  type Slot = { path: string; node: TFile | null; raw?: Uint8Array; physical?: string };
  try {
    if (typeof promptForDeletion !== "function" || typeof vault.adapter?.list !== "function" || typeof vault.adapter?.exists !== "function") {
      return errorResult(id, createDomainError("unsupported", { message: "Native record deletion is unavailable" }));
    }
    const candidate = validateBookDocumentV3(structuredClone(book)), scope = validateWorkspaceMarkerV3(structuredClone(marker));
    if (!candidate.ok || candidate.value.bookId !== context.bookId || !candidate.value.libraryMetadata?.removedFromLibraryAt
      || !scope.ok || ![2, 3].includes(scope.value.schemaVersion)) return errorResult(id, securityRejected("Invalid removed Book deletion scope"));
    book = candidate.value; marker = scope.value;
    const toPath = (relative: string) => {
      const resolved = paths.v3VaultPath(relative);
      if (typeof resolved !== "string" || paths.validateV3PhysicalPath(resolved)) return refuse(securityRejected("Invalid removed book record path"));
      return resolved;
    };
    const source = toPath(book.source.path), bookPath = toPath(`workspace/books/${book.bookId}.json`), notePath = toPath(book.note.path);
    const claimsForBook = marker.schemaVersion === 2 ? await bookNoteOwnershipFiles(marker.workspaceId, book.bookId, book.note.path) : [];
    const parents = new Map<string, TFolder>();
    for (const path of [paths.V3_ROOT, parentOf(paths.V3_MARKER), parentOf(source), parentOf(bookPath), toPath("workspace/states"), parentOf(notePath)]) {
      const found = vault.getAbstractFileByPath(path);
      if (!folder(found) || found.path !== path) return refuse(conflict("Record directory identity is unavailable"));
      parents.set(path, found);
    }
    const exactIndex = (path: string, expected: TFile | null) => {
      const parent = parents.get(parentOf(path))!, key = portableSourcePathKey(path);
      const equivalents = parent.children.filter(node => portableSourcePathKey(node.path) === key);
      if (vault.getAbstractFileByPath(path) !== expected) return false;
      return expected === null ? !equivalents.length : expected.path === path && equivalents.length === 1 && equivalents[0] === expected;
    };
    const exactDisk = async (path: string, present: boolean) => {
      const entries = await vault.adapter.list(parentOf(path)), key = portableSourcePathKey(path);
      const equivalents = [...entries.files, ...entries.folders].filter(name => portableSourcePathKey(name) === key);
      const exists = await vault.adapter.exists(path);
      const matching = present ? equivalents.length === 1 && equivalents[0] === path && entries.files.includes(path) : !equivalents.length;
      if (exists !== present || !matching) refuse(conflict("A physical record or original EPUB occupies an unexpected path"));
    };
    const rawFile = async (node: TFile) => Uint8Array.from(new Uint8Array(await vault.readBinary(node)));
    const capture = async (path: string, required: boolean): Promise<Slot> => {
      const node = vault.getAbstractFileByPath(path);
      if (!(file(node) || node === null && !required) || !exactIndex(path, node)) return refuse(conflict("Record slot is missing or aliased"));
      await exactDisk(path, !!node);
      if (node === null) return { path, node };
      const physical = await physicalIdentity?.(path), raw = await rawFile(node);
      return { path, node, raw, physical };
    };
    if (!exactIndex(source, null)) return refuse(conflict("The registered original EPUB is not missing"));
    await exactDisk(source, false);
    const markerSlot = await capture(paths.V3_MARKER, true);
    const bookSlot = await capture(bookPath, true);
    const state = await capture(toPath(`workspace/states/${book.bookId}.json`), false), note = await capture(notePath, false);
    const stateProof = state.raw && validateReadingStateV3(readJSON(state.raw));
    const noteProof = note.raw && inspectBookNoteIdentityV3(note.raw);
    if (!sameJSON(readJSON(bookSlot.raw!), book) || !sameJSON(readJSON(markerSlot.raw!), marker)
      || stateProof && (!stateProof.ok || stateProof.value.bookId !== book.bookId)
      || noteProof && (!noteProof.ok || noteProof.value.bookId !== book.bookId)) {
      return refuse(conflict("The removed Book or its canonical records changed or are not owned by this Book"));
    }
    const claims: Slot[] = [];
    for (const { path, bytes } of claimsForBook) {
      // A paired Note requires both claims until the Note itself is gone.
      const captured = await capture(toPath(path), !!note.node);
      if (captured.raw && !sameBytes(captured.raw, bytes)) return refuse(conflict("Note ownership claim does not match the removed Book"));
      claims.push(captured);
    }
    // Keep the Book visible if deletion stops partway through; leave ownership claims until after the Note.
    const records = [state, note, ...claims, bookSlot], ordered = records.filter(slot => slot.node !== null);
    let used = false;
    const removed: string[] = [];
    const nodeNow = (slot: Slot) => removed.includes(slot.path) ? null : slot.node;
    const fenced = () => {
      for (const [path, node] of parents) if (node.path !== path || vault.getAbstractFileByPath(path) !== node) return false;
      return exactIndex(source, null) && [markerSlot, ...records].every(slot => exactIndex(slot.path, nodeNow(slot)));
    };
    const checkLive = async (next?: Slot) => {
      await exactDisk(source, false);
      const order = [markerSlot, ...records.filter(slot => slot !== next)];
      if (next) order.push(next);
      for (const slot of order) {
        const node = nodeNow(slot);
        await exactDisk(slot.path, !!node);
        if (node && (slot.physical !== await physicalIdentity?.(slot.path) || !sameBytes(slot.raw!, await rawFile(node)))) {
          refuse(conflict("A reading record changed before its native deletion prompt"));
        }
      }
      if (!fenced()) refuse(conflict("The original record identities no longer match the Vault"));
    };
    if (context.signal.aborted) return refuse(cancelled());
    await checkLive();
    if (context.signal.aborted) return refuse(cancelled());
    const affected = Object.freeze(ordered.map(slot => slot.path));
    return okResult(id, {
      paths: affected,
      async prompt(verifyBeforeDispatch, isCurrent) {
        if (used) return errorResult(id, conflict("The record deletion witnesses are already spent"));
        used = true;
        let attempted: string | undefined;
        const checkCurrent = () => { if (context.signal.aborted || !isCurrent()) refuse(cancelled()); };
        try {
          for (const slot of ordered) {
            checkCurrent();
            const authorization = await verifyBeforeDispatch();
            if (!isResult(authorization) || authorization.operationId !== id) return refuse(securityRejected("Unverified deletion scope"));
            if (!authorization.ok) return refuse(authorization.error);
            await checkLive(slot);
            checkCurrent();
            if (!fenced()) return refuse(conflict("The original record identities no longer match the Vault"));
            attempted = slot.path;
            const reply: unknown = await promptForDeletion(slot.node!);
            if (reply === false) {
              // False counts as cancellation only if the unresolved operation left everything unchanged.
              await checkLive(slot);
              attempted = undefined;
              return refuse(cancelled());
            }
            if (reply !== true) return refuse(securityRejected("Unrecognized native deletion response"));
            // Even if the UI has retired, separately confirm what the native action already did.
            await exactDisk(slot.path, false);
            if (!exactIndex(slot.path, null)) return refuse(conflict("Deleted record absence cannot be verified"));
            removed.push(slot.path);
            attempted = undefined;
          }
          await checkLive();
          return okResult(id, Object.freeze([...removed]));
        } catch (cause) {
          const error = cause instanceof Refusal ? cause.reason : createDomainError("failed", { message: "Native record deletion failed", cause });
          if (!attempted && !removed.length) return errorResult(id, error);
          // Remaining means unconfirmed, not that every listed file still exists.
          return errorResult(id, createDomainError("partial", { message: "Record deletion could not be fully verified; refresh and inspect the remaining records",
            userAction: "repair", cause: { removed: [...removed], remaining: affected.filter(path => !removed.includes(path)), ...(attempted ? { attempted } : {}), error } }));
        }
      },
    });
  } catch (cause) {
    return errorResult(id, cause instanceof Refusal ? cause.reason : createDomainError("failed", { message: "Unable to establish safe record deletion scope", cause }));
  }
}
