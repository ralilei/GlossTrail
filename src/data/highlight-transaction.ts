import { isJsonObject, isSafeRelativePath, isStableId, type OperationContext, type Result } from "./contracts";
import { describeArtifacts } from "./internal-artifact-tools";
import type { BookNoteBinding, MarkdownPatchReceipt } from "./reader-data-contracts";
import { validateBookDocumentTransitionV3, validateBookDocumentV3, type AnnotationV3, type BookDocumentV3, type TombstoneV3 } from "./v3-models";

export type OrdinaryHighlightKind = "create" | "remove";
export interface OrdinaryHighlightChange {
  kind: OrdinaryHighlightKind;
  /** Only the explicit combined-removal command sets this. */
  confirmedNoteRemoval?: true;
  annotationId: string;
  before: BookDocumentV3;
  pending: BookDocumentV3;
  final: BookDocumentV3;
  entryHash: string;
}
export interface PlannedOrdinaryHighlightPatch {
  bytes: Uint8Array;
  receipt: MarkdownPatchReceipt;
  verifySource(context: OperationContext): Promise<Result<true>>;
  observeActivation(): void;
}
export type OrdinaryHighlightPlanner = (binding: BookNoteBinding, beforeNote: Uint8Array,
  context: OperationContext) => Promise<Result<PlannedOrdinaryHighlightPatch>>;
export interface OrdinaryHighlightCommit {
  document: BookDocumentV3;
  patch: MarkdownPatchReceipt;
  cleanupRetained: boolean;
  /** The canonical pair was read back, but its maintenance proof was not. */
  maintenanceProofUnconfirmed?: true;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const digestPattern = /^[a-f0-9]{64}$/;
export function equalHighlightBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function allowsHighlightRemoval(change: OrdinaryHighlightChange,
  target: { annotationId: string; entryHash: string; noteMarkdown?: string | null }): boolean {
  if (change.kind !== "remove" || change.annotationId !== target.annotationId || change.entryHash !== target.entryHash) return false;
  return target.noteMarkdown === null || change.confirmedNoteRemoval === true;
}

function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, index) => equalJson(item, b[index]));
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>, keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}

type Delta = { pendingAt: string; finalizedAt: string; target: AnnotationV3 | TombstoneV3 };
function ordinaryHighlightDelta(change: OrdinaryHighlightChange): Delta {
  return { pendingAt: change.pending.updatedAt, finalizedAt: change.final.updatedAt,
    target: change.kind === "create" ? change.pending.annotations.at(-1)! : change.pending.tombstones!.at(-1)! };
}
function evolve(before: BookDocumentV3, kind: OrdinaryHighlightKind, annotationId: string, entryHash: string,
  { pendingAt, finalizedAt, target }: Delta): OrdinaryHighlightChange {
  const next = { ...before, revision: before.revision + 1, updatedAt: pendingAt };
  if (kind === "create") {
    const row = target as AnnotationV3;
    const pending = { ...next, annotations: [...before.annotations, row] };
    const final = { ...pending, revision: pending.revision + 1, updatedAt: finalizedAt,
      annotations: [...before.annotations, { ...row, projectionState: "consistent" as const, updatedAt: finalizedAt }] };
    return { kind, annotationId, entryHash, before, pending, final };
  }
  const row = target as TombstoneV3, history = before.tombstones ?? [];
  const pending = { ...next, tombstones: [...history, row] };
  const final = { ...pending, revision: pending.revision + 1, updatedAt: finalizedAt,
    annotations: before.annotations.filter(item => item.annotationId !== annotationId),
    tombstones: [...history, { ...row, status: "finalized" as const, finalizedAt }] };
  return { kind, annotationId, entryHash, before, pending, final };
}

/** Grant a Book write only for the exact ordered transition of this highlight. */
export function validOrdinaryHighlightChange(change: OrdinaryHighlightChange): boolean {
  const { before, pending, final, annotationId, entryHash, kind, confirmedNoteRemoval } = change;
  if (confirmedNoteRemoval !== undefined && (confirmedNoteRemoval !== true || kind !== "remove")) return false;
  if (!isStableId(annotationId) || typeof entryHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(entryHash)
    || ![before, pending, final].every(book => validateBookDocumentV3(book).ok)
    || before.annotations.some(item => item.projectionState === "pending")
    || before.tombstones?.some(row => row.status === "pending" || row.annotationId === annotationId)
    || pending.revision !== before.revision + 1 || final.revision !== pending.revision + 1) return false;
  const original = before.annotations.find(row => row.annotationId === annotationId);
  if (kind === "create") {
    const row = pending.annotations.at(-1);
    if (original || !row || row.annotationId !== annotationId || row.type !== "highlight" || row.projectionState !== "pending"
      || row.createdAt !== row.updatedAt || Date.parse(row.createdAt) > Date.parse(pending.updatedAt)) return false;
  } else if (kind === "remove") {
    const row = pending.tombstones?.at(-1);
    if (!original || original.type !== "highlight" || original.projectionState !== "consistent" || !row
      || row.annotationId !== annotationId || row.expectedEntryHash !== entryHash || row.status !== "pending"
      || Date.parse(row.createdAt) > Date.parse(pending.updatedAt)) return false;
  } else return false;
  const expected = evolve(before, kind, annotationId, entryHash, ordinaryHighlightDelta(change));
  return equalJson(pending, expected.pending) && equalJson(final, expected.final);
}

/** Use the actual Book preimage's property order when materializing the delta. */
export function alignOrdinaryHighlightChange(change: OrdinaryHighlightChange, before: BookDocumentV3): OrdinaryHighlightChange {
  const aligned = evolve(before, change.kind, change.annotationId, change.entryHash, ordinaryHighlightDelta(change));
  if (change.confirmedNoteRemoval) aligned.confirmedNoteRemoval = true;
  return aligned;
}
export async function highlightDigest(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
}
export async function ordinaryHighlightArtifact(workspaceRoot: string, workspaceId: string, bookId: string,
  kind: OrdinaryHighlightKind, annotationId: string) {
  const domain = JSON.stringify(["ordinary-highlight-v1", workspaceId, bookId, kind, annotationId]);
  const hex = (await highlightDigest(encoder.encode(domain))).slice(0, 32);
  const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  const result = describeArtifacts({ kind: "highlight-transaction", id, bookId }, workspaceRoot);
  if ("code" in result) throw new Error("Invalid ordinary highlight artifact scope", { cause: result });
  return result[0];
}

/** Keep the actual UTF-8 preimages and the exact historical field order. */
export async function encodeOrdinaryHighlightEvidence(change: OrdinaryHighlightChange, binding: BookNoteBinding,
  operationId: string, marker: Uint8Array, beforeBook: Uint8Array, beforeNote: Uint8Array, nextNote: Uint8Array): Promise<Uint8Array> {
  const policy = change.confirmedNoteRemoval === true ? { type: "ob-ebook-highlight-removal-v2", confirmedNoteRemoval: true }
    : { type: "ob-ebook-ordinary-highlight-v1" };
  const row = { ...policy, operationId, binding, kind: change.kind, annotationId: change.annotationId, entryHash: change.entryHash,
    marker: decoder.decode(marker), beforeBook: decoder.decode(beforeBook), beforeNote: decoder.decode(beforeNote),
    ...ordinaryHighlightDelta(change), noteAfterSha256: await highlightDigest(nextNote) };
  return encoder.encode(JSON.stringify(row));
}
export function decodeOrdinaryHighlightEvidence(raw: Uint8Array, scope: Omit<BookNoteBinding, "notePath"> & { notePath?: string }) {
  try {
    const row: unknown = JSON.parse(decoder.decode(raw));
    if (!isJsonObject(row) || !isJsonObject(row.binding) || !isSafeRelativePath(row.binding.notePath)) return;
    const combined = row.type === "ob-ebook-highlight-removal-v2";
    if (combined ? row.kind !== "remove" || row.confirmedNoteRemoval !== true
      : row.type !== "ob-ebook-ordinary-highlight-v1" || Object.hasOwn(row, "confirmedNoteRemoval")) return;
    const binding: BookNoteBinding = { bookId: scope.bookId, workspaceId: scope.workspaceId, notePath: row.binding.notePath };
    if (!equalJson(row.binding, binding) || scope.notePath !== undefined && binding.notePath !== scope.notePath
      || typeof row.marker !== "string" || typeof row.beforeBook !== "string" || typeof row.beforeNote !== "string"
      || typeof row.operationId !== "string" || !row.operationId || typeof row.noteAfterSha256 !== "string" || !digestPattern.test(row.noteAfterSha256)
      || row.kind !== "create" && row.kind !== "remove" || !isStableId(row.annotationId) || typeof row.entryHash !== "string"
      || typeof row.pendingAt !== "string" || typeof row.finalizedAt !== "string") return;
    const book = validateBookDocumentV3(JSON.parse(row.beforeBook.replace(/^\uFEFF/u, "")));
    if (!book.ok || book.value.bookId !== binding.bookId) return;
    // Validate the wire target in its Book context, including tombstone ownership, before materializing the final state.
    const before = book.value;
    const pending = validateBookDocumentV3({ ...before, revision: before.revision + 1, updatedAt: row.pendingAt,
      ...(row.kind === "create" ? { annotations: [...before.annotations, row.target] }
        : { tombstones: [...(before.tombstones ?? []), row.target] }) });
    if (!pending.ok) return;
    const target = row.kind === "create" ? pending.value.annotations.at(-1) : pending.value.tombstones?.at(-1);
    if (!target) return;
    const change = evolve(before, row.kind, row.annotationId, row.entryHash, { pendingAt: row.pendingAt, finalizedAt: row.finalizedAt, target });
    if (combined) change.confirmedNoteRemoval = true;
    if (!validOrdinaryHighlightChange(change) || !validateBookDocumentTransitionV3(change.before, change.pending).ok
      || !validateBookDocumentTransitionV3(change.pending, change.final).ok) return;
    return { change, binding, marker: encoder.encode(row.marker), beforeBook: encoder.encode(row.beforeBook),
      beforeNote: encoder.encode(row.beforeNote), noteAfterSha256: row.noteAfterSha256 };
  } catch { return undefined; }
}

/** Historical proof only, never ongoing write or deletion authority. */
export async function ordinaryHighlightTerminalBytes(root: string, binding: BookNoteBinding, evidence: Uint8Array): Promise<Uint8Array> {
  const { workspaceId, bookId, notePath } = binding;
  return encoder.encode(JSON.stringify({ type: "ob-ebook-ordinary-highlight-settled-v1", root,
    binding: { workspaceId, bookId, notePath }, evidenceSha256: await highlightDigest(evidence) }));
}
