import type { VaultAdapter, WorkingCopyEvidence } from "./adapter-contracts";
import { authorityBytesEqual as sameBytes, decodeBookNoteAuthorityMarker, ordinaryHighlightNoteAuthority } from "./book-note-authority";
import { parseSemanticBookNoteV3 } from "./book-notes-v3-semantic";
import { createDomainError, isResult, isStableId, okResult, operationContextError, securityRejected,
  type DomainError, type JsonObject, type JsonValue, type OperationContext, type Result } from "./contracts";
import { alignOrdinaryHighlightChange, allowsHighlightRemoval, decodeOrdinaryHighlightEvidence, encodeOrdinaryHighlightEvidence, highlightDigest,
  validOrdinaryHighlightChange,
  type OrdinaryHighlightChange, type OrdinaryHighlightCommit, type OrdinaryHighlightKind, type OrdinaryHighlightPlanner,
} from "./highlight-transaction";
import { validateMarkdownPatchReceipt, type BookNoteBinding } from "./reader-data-contracts";
import { validateBookDocumentTransitionV3, validateBookDocumentV3, type BookDocumentV3, type WorkspaceMarkerV3 } from "./v3-models";
import { workspacePaths } from "./v3-paths";
import { watchWorkspaceMarker } from "./workspace-marker-guard";
import { openOrdinaryHighlightArtifacts } from "./workspace-artifacts-knowledge";

interface OrdinaryHighlightRuntime {
  vault: VaultAdapter;
  workspaceIsCurrent(marker: WorkspaceMarkerV3): boolean;
  scope(bookId: string): { operationId: string } | undefined;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function failure(context: OperationContext, error: DomainError) {
  return { ok: false as const, operationId: context.operationId, error };
}
const invalid = (message: string, cause?: unknown) => createDomainError("failed", { message, cause });
const conflict = (message: string) => createDomainError("conflict", { message });

async function readHighlightBytes(vault: VaultAdapter, path: string, context: OperationContext): Promise<Result<Uint8Array>> {
  const result = await vault.read(path, context);
  if (!isResult(result) || result.operationId !== context.operationId || (result.ok && !(result.value instanceof Uint8Array))) {
    return failure(context, securityRejected("Invalid highlight byte observation"));
  }
  if (!result.ok) return result;
  return okResult(context.operationId, Uint8Array.from(result.value));
}

async function readExact(vault: VaultAdapter, path: string, expected: Uint8Array, context: OperationContext): Promise<Result<true>> {
  const result = await vault.read(path, context);
  if (!isResult(result) || result.operationId !== context.operationId || (result.ok && !(result.value instanceof Uint8Array))) {
    return failure(context, securityRejected("Invalid highlight byte observation"));
  }
  if (!result.ok) return result;
  if (!sameBytes(result.value, expected)) return failure(context, conflict(`Highlight transaction bytes changed: ${path}`));
  return okResult(context.operationId, true);
}

/** Keep one recovery record across both canonical files and all three writes. */
export async function commitOrdinaryHighlight(runtime: OrdinaryHighlightRuntime, change: OrdinaryHighlightChange, planner: OrdinaryHighlightPlanner,
  context: OperationContext): Promise<Result<OrdinaryHighlightCommit | null>> {
  const { vault } = runtime;
  const paths = workspacePaths(vault);
  const contextError = operationContextError(context);
  if (contextError) return failure(context, contextError);
  const activateBook = vault.activateExistingHighlightBookIfUnchanged?.bind(vault);
  const activateNote = vault.activateExistingMarkdownIfUnchanged?.bind(vault);
  const supportsRetirement = typeof vault.removeSettledWorkingCopy === "function" || typeof vault.retireWorkingCopy === "function";
  const original = { ...context };
  let stage: string | undefined;
  let evidencePath: string | undefined;
  let retain = false;
  let phase = "preflight";
  let noteObserved: (() => void) | undefined;
  let markerGuard: ReturnType<typeof watchWorkspaceMarker> | undefined;
  const unsettled = (cause?: unknown): Result<never> => failure(original, createDomainError("partial", {
    message: phase === "retirement" ? "Highlight committed; current pair or recovery cleanup needs independent observation"
      : "Highlight transaction needs independent observation; recovery stage left untouched",
    userAction: "resolve", cause: { phase, stage, evidencePath, cause },
  }));

  try {
    const captured = structuredClone(change);
    const { before, pending, final, kind, annotationId, entryHash } = captured;
    if (typeof planner !== "function" || original.bookId !== before?.bookId || !validOrdinaryHighlightChange(captured)
      || !validateBookDocumentTransitionV3(before, pending).ok || !validateBookDocumentTransitionV3(pending, final).ok) {
      return failure(original, securityRejected("Invalid ordinary highlight transaction"));
    }
    const operationScope = runtime.scope(before.bookId);
    if (operationScope?.operationId !== original.operationId) {
      return failure(original, securityRejected("Ordinary highlight requires its active book mutation scope"));
    }
    const recovery = { ...original, signal: new AbortController().signal };
    if (original.signal.aborted) return failure(original, createDomainError("cancelled"));
    const watch = markerGuard = watchWorkspaceMarker(vault);
    const markerRead = await readHighlightBytes(vault, paths.V3_MARKER, original);
    if (!markerRead.ok) return markerRead;
    const markerBytes = markerRead.value;
    const owner = decodeBookNoteAuthorityMarker(markerBytes);
    if (!owner || owner.schemaVersion === 1 || !watch.current() || !runtime.workspaceIsCurrent(owner)) {
      return failure(original, conflict("Highlight workspace identity changed"));
    }
    if (!activateBook || !activateNote || !supportsRetirement) return okResult(original.operationId, null);

    const authority = ordinaryHighlightNoteAuthority(vault, owner, before);
    if (!authority) return failure(original, securityRejected("Invalid highlight asset path"));
    const { binding, bookPath, notePath, proveOwnership } = authority;
    const scopeIsCurrent = () => watch.current() && runtime.workspaceIsCurrent(owner) && runtime.scope(before.bookId) === operationScope;
    const verifyMarker = (op: OperationContext) => watch.verify(markerBytes, op);
    const artifacts = await openOrdinaryHighlightArtifacts(
      vault, owner.workspaceId, before.bookId, kind, annotationId, "new", scopeIsCurrent, verifyMarker,
    );
    ({ stage, evidencePath } = artifacts);
    const root = await artifacts.observeRoot(original);
    if (!root.ok) return root;
    if (root.value !== false) return unsettled(conflict("Original highlight transaction address is occupied; never re-dispatch"));

    const bookRead = await readHighlightBytes(vault, bookPath, original);
    if (!bookRead.ok) return bookRead;
    const beforeBook = bookRead.value;
    const actual = validateBookDocumentV3(JSON.parse(decoder.decode(beforeBook)));
    if (!actual.ok || !sameJsonSnapshot(actual.value, before)) {
      return failure(original, conflict("BookDocument changed before highlight preparation"));
    }
    // An observed existing Note must not silently fall back to first creation.
    const noteRead = await authority.readNote(original);
    if (!noteRead.ok) return noteRead;
    if (proveOwnership) {
      const owned = await proveOwnership(original);
      if (!owned.ok) return owned;
    }
    const beforeNote = noteRead.value.bytes;
    let removedSpan: { start: number; end: number } | undefined;
    if (kind === "remove") {
      const parsed = await parseSemanticBookNoteV3(beforeNote, before.bookId, owner.workspaceId);
      const target = parsed.ok ? parsed.value.units.find(unit => unit.annotationId === annotationId) : undefined;
      if (!target || !allowsHighlightRemoval(captured, target)) {
        return failure(original, conflict("Ordinary removal cannot remove a changed unit or attached note"));
      }
      removedSpan = target;
    }

    const planned = await planner({ ...binding }, Uint8Array.from(beforeNote), original);
    if (!isResult(planned) || planned.operationId !== original.operationId) {
      return failure(original, securityRejected("Invalid ordinary Markdown plan Result"));
    }
    if (!planned.ok) return planned;
    const plan = planned.value;
    const { bytes, receipt } = plan;
    const patch = structuredClone(receipt);
    if (!(bytes instanceof Uint8Array) || typeof plan.verifySource !== "function" || typeof plan.observeActivation !== "function"
      || validateMarkdownPatchReceipt(patch) || patch.bookId !== before.bookId || patch.annotationId !== annotationId
      || (kind === "create" ? patch.operation !== "create-unit" || patch.previousEntryHash !== null || patch.entryHash !== entryHash
        : patch.operation !== "remove-unit" || patch.previousEntryHash !== entryHash || patch.entryHash !== null)) {
      return failure(original, securityRejected("Ordinary Markdown plan does not match the requested unit"));
    }
    const nextNote = Uint8Array.from(bytes);
    if (!await provesOneMarkdownSplice(captured, binding, beforeNote, nextNote, removedSpan)) {
      return failure(original, securityRejected("Ordinary Markdown plan does not prove exactly one managed unit change"));
    }
    const aligned = alignOrdinaryHighlightChange(captured, actual.value);
    if (!sameJsonSnapshot(aligned.pending, pending) || !sameJsonSnapshot(aligned.final, final)) {
      return failure(original, securityRejected("Ordinary highlight delta cannot reconstruct its exact transition"));
    }
    const pendingBook = encoder.encode(JSON.stringify(aligned.pending));
    const finalBook = encoder.encode(JSON.stringify(aligned.final));
    const record = await encodeOrdinaryHighlightEvidence(aligned, binding, original.operationId, markerBytes, beforeBook, beforeNote, nextNote);

    const stable = async (book: Uint8Array, note: Uint8Array, op: OperationContext,
      { bookLast = false, checkEvidence = false } = {}): Promise<Result<WorkingCopyEvidence[]>> => {
      if (checkEvidence) {
        const evidence = await artifacts.verifyEvidence(record, op);
        if (!evidence.ok) return evidence;
      }
      const markerExact = await readExact(vault, paths.V3_MARKER, markerBytes, op);
      if (!markerExact.ok) return markerExact;
      const owned = proveOwnership ? await proveOwnership(op) : undefined;
      if (owned && !owned.ok) return owned;
      const ordered = bookLast ? [[notePath, note], [bookPath, book]] as const : [[bookPath, book], [notePath, note]] as const;
      for (const [path, expected] of ordered) {
        const exact = await readExact(vault, path, expected, op);
        if (!exact.ok) return exact;
      }
      const finalMarker = await verifyMarker(op);
      if (!finalMarker.ok) return finalMarker;
      if (op.signal.aborted) return failure(op, createDomainError("cancelled"));
      if (!scopeIsCurrent()) return failure(op, conflict("Workspace or operation changed highlight authority"));
      return okResult(op.operationId, owned?.value ?? []);
    };
    const sourceStable = async (op: OperationContext): Promise<Result<true>> => {
      const receipt = await plan.verifySource(op);
      if (!isResult(receipt) || receipt.operationId !== op.operationId || (receipt.ok && receipt.value !== true)) {
        return failure(op, securityRejected("Invalid highlight source-order receipt"));
      }
      return receipt;
    };
    const dispatch = async (activate: NonNullable<VaultAdapter["activateExistingMarkdownIfUnchanged"]>, path: string,
      previous: Uint8Array, next: Uint8Array): Promise<Result<true>> => {
      if (!scopeIsCurrent()) return failure(recovery, conflict("Workspace or operation changed before highlight activation"));
      const receipt = await activate(path, Uint8Array.from(previous), Uint8Array.from(next), recovery, scopeIsCurrent);
      if (!isResult(receipt) || receipt.operationId !== recovery.operationId
        || (receipt.ok && (receipt.value?.activation !== "applied" || receipt.value.path !== path))) {
        return failure(recovery, securityRejected("Invalid conditional highlight activation receipt"));
      }
      if (!receipt.ok) return receipt;
      return okResult(recovery.operationId, true);
    };

    if (original.signal.aborted) return failure(original, createDomainError("cancelled"));
    phase = "recovery-evidence";
    retain = true;
    const created = await artifacts.createEvidence(record, original);
    if (!created.ok) return unsettled(created.error);
    const beforeGate = await stable(beforeBook, beforeNote, original, { checkEvidence: true });
    if (!beforeGate.ok || original.signal.aborted) return unsettled(beforeGate.ok ? createDomainError("cancelled") : beforeGate.error);

    phase = "pending-book";
    const started = await dispatch(activateBook, bookPath, beforeBook, pendingBook);
    if (!started.ok) return unsettled(started.error);
    const sourceBeforeNote = await sourceStable(recovery);
    if (!sourceBeforeNote.ok) return unsettled(sourceBeforeNote.error);
    const beforeNoteGate = await stable(pendingBook, beforeNote, recovery, { bookLast: true, checkEvidence: true });
    if (!beforeNoteGate.ok || original.signal.aborted) return unsettled(beforeNoteGate.ok ? createDomainError("cancelled") : beforeNoteGate.error);

    phase = "markdown";
    noteObserved = () => plan.observeActivation();
    const edited = await dispatch(activateNote, notePath, beforeNote, nextNote);
    if (!edited.ok) return unsettled(edited.error);
    const beforeFinal = await stable(pendingBook, nextNote, recovery, { checkEvidence: true });
    if (!beforeFinal.ok) return unsettled(beforeFinal.error);
    phase = "final-book";
    const finished = await dispatch(activateBook, bookPath, pendingBook, finalBook);
    if (!finished.ok) return unsettled(finished.error);
    const sourceAfter = await sourceStable(recovery);
    if (!sourceAfter.ok) return unsettled(sourceAfter.error);
    const verified = await stable(finalBook, nextNote, recovery, { bookLast: true });
    if (!verified.ok) return unsettled(verified.error);

    // Completing a canonical pair and deleting evidence have different Stop rules.
    phase = "retirement";
    const retired = await artifacts.retireVerifiedPair({ binding, marker: markerBytes, book: finalBook, note: nextNote, ownership: verified.value }, original);
    const cleanupRetained = (retired.cleanup as JsonObject | undefined)?.status !== "retired";
    const settled = await stable(finalBook, nextNote, recovery, { bookLast: true });
    if (!settled.ok) return unsettled(settled.error);
    let maintenanceVerified = true;
    if (cleanupRetained) {
      maintenanceVerified = await artifacts.recordVerifiedTerminal(binding, record,
        async () => (await stable(finalBook, nextNote, recovery, { bookLast: true, checkEvidence: true })).ok, recovery);
      const afterTerminal = await stable(finalBook, nextNote, recovery, { bookLast: true });
      if (!afterTerminal.ok) return unsettled(afterTerminal.error);
    }
    return okResult(original.operationId, {
      document: aligned.final, patch, cleanupRetained, ...(!maintenanceVerified ? { maintenanceProofUnconfirmed: true as const } : {}),
    });
  } catch (cause) {
    return retain ? unsettled(cause) : failure(original, invalid("Ordinary highlight preflight failed", cause));
  } finally {
    markerGuard?.close();
    // Observers can invalidate a projection; they cannot relabel a storage outcome.
    try { noteObserved?.(); } catch { /* No effect on the transaction. */ }
  }
}

export async function inspectOrdinaryHighlight(runtime: OrdinaryHighlightRuntime, book: BookDocumentV3, kind: OrdinaryHighlightKind,
  annotationId: string, context: OperationContext, settleFinalBook?: true | "terminal-only"): Promise<Result<"pending-markdown" | "finalizable" | "finalized" | null>> {
  const { vault } = runtime;
  const paths = workspacePaths(vault);
  const contextError = operationContextError(context);
  if (contextError) return failure(context, contextError);
  if (!isStableId(annotationId) || (kind !== "create" && kind !== "remove") || !validateBookDocumentV3(book).ok
    || (context.bookId !== undefined && context.bookId !== book.bookId)) {
    return failure(context, securityRejected("Invalid highlight inspection scope"));
  }

  const partial = (message: string, path: string, cause?: unknown) => failure(context, createDomainError("partial", {
    message, userAction: "resolve", cause: { evidencePath: path, cause },
  }));
  let observedEvidencePath: string | undefined;
  let markerGuard: ReturnType<typeof watchWorkspaceMarker> | undefined;
  try {
    const { bookId } = book;
    context = { ...context };
    const operationScope = runtime.scope(bookId);
    if (settleFinalBook && operationScope?.operationId !== context.operationId) {
      return failure(context, securityRejected("Highlight settlement requires its active book mutation scope"));
    }
    const watch = markerGuard = watchWorkspaceMarker(vault);
    const marker = await readHighlightBytes(vault, paths.V3_MARKER, context);
    if (!marker.ok) return marker;
    const owner = decodeBookNoteAuthorityMarker(marker.value);
    if (!owner || owner.schemaVersion === 1 || !watch.current() || !runtime.workspaceIsCurrent(owner)) {
      return failure(context, conflict("Highlight recovery workspace identity changed"));
    }
    const workspaceIsCurrent = () => watch.current() && runtime.workspaceIsCurrent(owner);
    const scopeIsCurrent = () => workspaceIsCurrent() && !!settleFinalBook && runtime.scope(bookId) === operationScope;
    const artifacts = await openOrdinaryHighlightArtifacts(vault, owner.workspaceId, bookId, kind, annotationId, "recovery", scopeIsCurrent);
    const path = artifacts.evidencePath;
    const root = await artifacts.observeRoot(context);
    if (!root.ok) return root;
    if (root.value === false) {
      const finalMarker = await watch.verify(marker.value, context);
      if (!finalMarker.ok) return finalMarker;
      return workspaceIsCurrent() ? okResult(context.operationId, null)
        : failure(context, conflict("Highlight recovery workspace identity changed"));
    }
    observedEvidencePath = path;

    const authority = ordinaryHighlightNoteAuthority(vault, owner, book);
    if (!authority) return partial("Highlight recovery paths are invalid", path);
    const { notePath, bookPath, proveOwnership } = authority;
    const raw = await artifacts.readEvidence(context);
    if (!raw.ok) return partial("Original highlight recovery evidence is unavailable; never replay", path, raw.error);
    const entry = decodeOrdinaryHighlightEvidence(raw.value, authority.binding);
    if (!entry || entry.change.annotationId !== annotationId || entry.change.kind !== kind || !sameBytes(entry.marker, marker.value)
      || entry.change.before.note.path !== book.note.path) {
      return partial("Original highlight recovery evidence changed; never replay", path);
    }

    const currentBook = await readHighlightBytes(vault, bookPath, context);
    const currentNote = await authority.readNote(context);
    if (!currentBook.ok || !currentNote.ok) return partial("Managed highlight assets could not be verified", path);
    const pending = sameBytes(currentBook.value, encoder.encode(JSON.stringify(entry.change.pending)));
    const final = sameBytes(currentBook.value, encoder.encode(JSON.stringify(entry.change.final)));
    if (!pending && !final) return partial("Original highlight Book phase is uncertain; never replay", path);

    const verified = async (expectedBook: Uint8Array, op: OperationContext): Promise<boolean> => {
      if (!(await artifacts.verifyEvidence(raw.value, op)).ok) return false;
      if (!(await readExact(vault, paths.V3_MARKER, marker.value, op)).ok) return false;
      if (proveOwnership && !(await proveOwnership(op)).ok) return false;
      for (const [assetPath, expected] of [[notePath, currentNote.value.bytes], [bookPath, expectedBook]] as const) {
        if (!(await readExact(vault, assetPath, expected, op)).ok) return false;
      }
      const finalMarker = await watch.verify(marker.value, op);
      return finalMarker.ok && workspaceIsCurrent() && !op.signal.aborted
        && (!settleFinalBook || runtime.scope(bookId) === operationScope);
    };
    const noteMatchesAfter = await highlightDigest(currentNote.value.bytes) === entry.noteAfterSha256;
    if (!noteMatchesAfter) {
      if (pending && sameBytes(entry.beforeNote, currentNote.value.bytes)) {
        if (!await verified(currentBook.value, context)) return partial("Pending highlight pair changed during observation", path);
        return okResult(context.operationId, "pending-markdown");
      }
      return partial("Original highlight Markdown phase is uncertain; never replay", path);
    }

    // The digest alone cannot say that the editor only changed this managed unit.
    if (!await verifiesOrdinaryHighlightMarkdown(entry.change, entry.binding, entry.beforeNote, currentNote.value.bytes)) {
      return partial("Recovered highlight Markdown does not prove its original target", path);
    }
    const activate = vault.activateExistingHighlightBookIfUnchanged?.bind(vault);
    // A subsequent user edit can confirm the already-final pair. Only an
    // explicit reconcile may advance a pending Book, even after a concurrent edit.
    if (final || settleFinalBook !== true || !activate) {
      if (!await verified(currentBook.value, context)) return partial("Recovered highlight pair changed during observation", path);
      if (final && settleFinalBook && (!await artifacts.recordVerifiedTerminal(entry.binding, raw.value,
        () => verified(currentBook.value, context), { ...context, bookId },
      ) || !await verified(currentBook.value, context))) {
        return partial("Highlight committed; historical maintenance proof could not be confirmed", path,
          { verifiedCommitted: true, revision: entry.change.final.revision });
      }
      return okResult(context.operationId, final ? "finalized" : "finalizable");
    }

    const sourcePath = paths.v3VaultPath(entry.change.pending.source.path);
    if (typeof sourcePath !== "string") return partial("Recovered highlight source path is invalid", path);
    const source = await readHighlightBytes(vault, sourcePath, context);
    if (!source.ok || source.value.length !== entry.change.pending.source.byteSize
      || await highlightDigest(source.value) !== entry.change.pending.source.sha256.toLowerCase()
      || !await verified(currentBook.value, context)) {
      return partial("Recovered highlight authority changed before settlement", path);
    }
    const operation = { ...context, bookId, signal: new AbortController().signal };
    const finalBook = encoder.encode(JSON.stringify(entry.change.final));
    let applied;
    try {
      if (!scopeIsCurrent()) return partial("Recovered highlight authority changed before settlement", path);
      applied = await activate(bookPath, Uint8Array.from(currentBook.value), Uint8Array.from(finalBook), operation, scopeIsCurrent);
    } catch (cause) {
      return partial("Highlight finalization outcome is unknown; evidence retained", path, cause);
    }
    if (!isResult(applied) || !applied.ok || applied.operationId !== operation.operationId || applied.value?.path !== bookPath
      || applied.value.activation !== "applied" || !await verified(finalBook, operation)) {
      return partial("Highlight finalization could not be verified; evidence retained", path, applied);
    }
    if (!await artifacts.recordVerifiedTerminal(entry.binding, raw.value, () => verified(finalBook, operation), operation)
      || !await verified(finalBook, operation)) {
      return partial("Highlight committed; historical maintenance proof could not be confirmed", path,
        { verifiedCommitted: true, revision: entry.change.final.revision });
    }
    return okResult(context.operationId, "finalized");
  } catch (cause) {
    if (observedEvidencePath) return partial("Highlight recovery inspection failed; evidence retained", observedEvidencePath, cause);
    return failure(context, invalid("Highlight recovery inspection failed", cause));
  } finally {
    markerGuard?.close();
  }
}

/** Recovered bytes must independently prove the same single-unit splice. */
export async function verifiesOrdinaryHighlightMarkdown(change: OrdinaryHighlightChange, binding: BookNoteBinding,
  before: Uint8Array, after: Uint8Array): Promise<boolean> {
  let removedSpan: { start: number; end: number } | undefined;
  if (change.kind === "remove") {
    const parsed = await parseSemanticBookNoteV3(before, binding.bookId, binding.workspaceId);
    const target = parsed.ok ? parsed.value.units.find(unit => unit.annotationId === change.annotationId) : undefined;
    if (!target || !allowsHighlightRemoval(change, target)) return false;
    removedSpan = target;
  }
  return provesOneMarkdownSplice(change, binding, before, after, removedSpan);
}

async function provesOneMarkdownSplice(change: OrdinaryHighlightChange, binding: BookNoteBinding,
  before: Uint8Array, after: Uint8Array, removedSpan: { start: number; end: number } | undefined): Promise<boolean> {
  const withoutSpan = (larger: Uint8Array, smaller: Uint8Array, start: number, end: number) => {
    return sameBytes(larger.subarray(0, start), smaller.subarray(0, start))
      && sameBytes(larger.subarray(end), smaller.subarray(start));
  };
  const parsed = await parseSemanticBookNoteV3(after, binding.bookId, binding.workspaceId);
  if (!parsed.ok) return false;
  const nextUnit = parsed.value.units.find(unit => unit.annotationId === change.annotationId);
  if (removedSpan) return !nextUnit && withoutSpan(before, after, removedSpan.start, removedSpan.end);
  const target = change.pending.annotations.find(item => item.annotationId === change.annotationId);
  if (!nextUnit || !target || nextUnit.entryHash !== change.entryHash || nextUnit.noteMarkdown !== null || nextUnit.excerpt !== target.excerpt) return false;
  const { start, end } = nextUnit;
  // Accept only the framing EOL when appending directly to an unterminated source.
  let eol = 0;
  if (after[start - 1] === 10) eol = after[start - 2] === 13 ? 2 : 1;
  else if (after[start - 1] === 13) eol = 1;
  const separator = start - eol;
  const previous = after[separator - 1];
  return withoutSpan(after, before, start, end) || !!(eol && separator === before.length && previous !== 10 && previous !== 13
    && withoutSpan(after, before, separator, end));
}

function sameJsonSnapshot(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    const first = left as readonly JsonValue[];
    const second = right as readonly JsonValue[];
    return first.length === second.length && first.every((part, index) => sameJsonSnapshot(part, second[index]));
  }
  const first = left as JsonObject;
  const second = right as JsonObject;
  const keys = Object.keys(first);
  if (keys.length !== Object.keys(second).length) return false;
  return keys.every(key => Object.prototype.hasOwnProperty.call(second, key) && sameJsonSnapshot(first[key], second[key]));
}
