import type { VaultAdapter } from "./adapter-contracts";
import { sha256Hex } from "./source-bytes";
import { createDomainError, errorResult, isResult, isStableId, okResult, type OperationContext, type Result } from "./contracts";
import { isJsonStagingRoot, portableSourcePathKey, workspacePaths } from "./v3-paths";
import { readBookRecordImportArtifacts, recordImportMember, recordImportPaths, recordImportUuid } from "./workspace-artifacts-record-import";

export { recordImportMember, recordImportPaths, recordImportUuid } from "./workspace-artifacts-record-import";
const digest = /^[a-f0-9]{64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
export function recordImportText(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}
export function recordImportRaw(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}
export function recordImportBytes(text: string): Uint8Array {
  return encoder.encode(text);
}
const roles = ["book", "note", "state"] as const;
export type RecordImportRole = typeof roles[number];
export interface BookRecordImportEvidence {
  kind: "book-record-import";
  version: 1;
  workspaceId: string;
  bookId: string;
  archiveBookId: string;
  manifestSha256: string;
  markerSha256: string;
  timestamp: string;
  before: Record<RecordImportRole, string>;
  after: Record<RecordImportRole, string>;
}

/** The original v2 journal shape. Preview-only evidence never belongs in these bytes. */
export interface BookRecordJournalSummary {
  annotations: number;
  bookmarks: number;
  note: "missing" | "empty" | "present";
  position?: { progress?: number; updatedAt: string };
}

/** Replacement evidence needs exact observations, not a second copy of discarded user Markdown. */
export interface BookRecordReplacementEvidence extends Omit<BookRecordImportEvidence, "version" | "before"> {
  version: 2;
  sequence: number;
  before: { book: string; note: string | null; state: string | null };
  summary: BookRecordJournalSummary;
}

/** A resumable tuple is exactly a prefix of its journalled publication order. */
export function bookRecordReplacementPrefix(record: BookRecordReplacementEvidence,
  observed: Partial<Record<RecordImportRole, string | null>>): ReadonlySet<RecordImportRole> | undefined {
  const published = new Set<RecordImportRole>();
  let waiting = false;
  for (const role of ["note", "state", "book"] as const) {
    if (observed[role] === record.before[role]) {
      if (!waiting && record.before[role] !== record.after[role]) waiting = true;
      continue;
    }
    if (waiting || observed[role] !== record.after[role]) return undefined;
    published.add(role);
  }
  return published;
}

function validSummary(value: BookRecordJournalSummary): boolean {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!count(value.annotations) || !count(value.bookmarks) || !["missing", "empty", "present"].includes(value.note)) return false;
  const { position } = value;
  if (Object.keys(value).length !== (position === undefined ? 3 : 4)) return false;
  if (position === undefined) return true;
  if (typeof position.updatedAt !== "string" || !Number.isFinite(Date.parse(position.updatedAt))) return false;
  const { progress } = position;
  if (progress !== undefined && (typeof progress !== "number" || !(progress >= 0 && progress <= 1))) return false;
  return Object.keys(position).length === (progress === undefined ? 1 : 2);
}

export function decodeBookRecordImportEvidence(raw: Uint8Array, bookId: string, sequence = 0): BookRecordImportEvidence | BookRecordReplacementEvidence | undefined {
  try {
    const v = JSON.parse(recordImportText(raw)) as BookRecordImportEvidence | BookRecordReplacementEvidence;
    const isDigest = (value: unknown): value is string => typeof value === "string" && digest.test(value);
    if (v?.kind !== "book-record-import" || v.bookId !== bookId || !recordImportUuid.test(bookId)
      || !isStableId(v.workspaceId) || !isStableId(v.archiveBookId) || !isDigest(v.manifestSha256) || !isDigest(v.markerSha256)
      || typeof v.timestamp !== "string" || new Date(v.timestamp).toISOString() !== v.timestamp
      || Object.keys(v.before).length !== 3 || Object.keys(v.after).length !== 3
      || !roles.every(role => isDigest(v.after[role]))) return;
    if (!sequence) {
      // Original v1 before-images are strings, not a newly imposed digest format.
      if (v.version !== 1 || Object.keys(v).length !== 10 || !roles.every(role => typeof v.before[role] === "string")) return;
      return v;
    }
    if (v.version !== 2 || v.sequence !== sequence || Object.keys(v).length !== 12 || !validSummary(v.summary)) return;
    if (!roles.every(role => isDigest(v.before[role]) || (role !== "book" && v.before[role] === null))) return;
    return v;
  } catch { return; }
}

export async function recordImportTerminal(raw: Uint8Array) {
  return recordImportRaw({ kind: "book-record-import-settled", version: 1, journalSha256: await sha256Hex(raw) });
}

export function pendingBookRecordImportError(bookId: string) {
  return createDomainError("partial", { message: "An earlier reading-record import remains unsettled; select its original backup to resume", userAction: "resolve",
    cause: { kind: "book-record-import-pending", bookId } });
}

/** The terminal binds this journal only, not the assets after later ordinary edits. */
export async function observeBookRecordImport(vault: VaultAdapter, bookId: string, context: OperationContext, forWriting = false):
Promise<Result<{ raw: Uint8Array; evidence: BookRecordImportEvidence | BookRecordReplacementEvidence; settled: boolean } | null>> {
  if (!recordImportUuid.test(bookId)) return okResult(context.operationId, null);
  const area = readBookRecordImportArtifacts(vault, bookId, context), { root } = area;
  const failure = () => errorResult<never>(context.operationId, pendingBookRecordImportError(bookId));
  const receipt = (value: unknown): value is Result<unknown> => isResult(value) && value.operationId === context.operationId;
  try {
    const exists = await area.exists();
    if (!receipt(exists)) return failure();
    if (!exists.ok) return exists;
    if (exists.value === false) return okResult(context.operationId, null);
    if (exists.value !== true) return failure();
    const listed = await area.list();
    if (!receipt(listed)) return failure();
    if (!listed.ok) return listed;
    const generations = new Map<number, { journal?: true; terminal?: true }>(), occupied = new Set<string>();
    for (const member of listed.value) {
      const leaf = member.path.slice(root.length + 1), match = recordImportMember.exec(leaf);
      // Read-only consumers do not take responsibility for unrelated artifacts in the shared root.
      // Mutation must not continue through unknown/mixed membership.
      if (!match) { if (forWriting) return failure(); continue; }
      const sequence = Number(match[2] ?? 0), role = match[3] ? "terminal" : "journal";
      const key = portableSourcePathKey(member.path);
      if (member.kind !== "file" || member.path !== recordImportPaths(vault, bookId, sequence)[role] || occupied.has(key)) return failure();
      occupied.add(key);
      const files = generations.get(sequence) ?? {};
      files[role] = true;
      generations.set(sequence, files);
    }
    const ordered = [...generations.entries()].sort(([a], [b]) => a - b);
    let nextPositive = 1;
    let latest: { raw: Uint8Array; evidence: BookRecordImportEvidence | BookRecordReplacementEvidence; settled: boolean } | null = null;
    for (const [sequence, files] of ordered) {
      if (sequence) {
        if (sequence !== nextPositive) return failure();
        nextPositive += 1;
      }
      // Never read through an earlier unclosed publication, even to inspect its successor.
      if (!files.journal || (latest && !latest.settled)) return failure();
      const raw = await area.read(sequence, "journal");
      if (!receipt(raw) || !raw.ok || !(raw.value instanceof Uint8Array)) return failure();
      const evidence = decodeBookRecordImportEvidence(raw.value, bookId, sequence);
      if (!evidence) return failure();
      const settled = files.terminal === true;
      if (settled) {
        const terminal = await area.read(sequence, "terminal");
        if (!receipt(terminal) || !terminal.ok || !(terminal.value instanceof Uint8Array)) return failure();
        if (recordImportText(terminal.value) !== recordImportText(await recordImportTerminal(raw.value))) return failure();
      }
      latest = { raw: raw.value.slice(), evidence, settled };
    }
    return okResult(context.operationId, latest);
  } catch { return failure(); }
}

/** Backup/whole-workspace maintenance cannot publish a snapshot of a mixed tuple. */
export async function checkBookRecordImportDuties(vault: VaultAdapter, context: OperationContext): Promise<Result<void>> {
  const unresolved = (bookId: string) => errorResult<void>(context.operationId, pendingBookRecordImportError(bookId));
  const observe = async (id: string) => {
    const value = await observeBookRecordImport(vault, id, context);
    if (!value.ok) return value;
    return value.value && !value.value.settled ? unresolved(id) : okResult(context.operationId, undefined);
  };
  if (context.bookId) return observe(context.bookId);
  if (!vault.listJsonStagingRoots) return okResult(context.operationId, undefined);
  const roots = await vault.listJsonStagingRoots(context);
  if (!roots.ok) return roots;
  const { V3_ARTIFACTS } = workspacePaths(vault);
  for (const root of roots.value) {
    if (root.kind !== "folder" || !isJsonStagingRoot(root.path) || !root.path.startsWith(`${V3_ARTIFACTS}/`)) continue;
    const members = await vault.list(root.path, context);
    if (!members.ok) return members;
    const records = members.value.filter(member => member.path.startsWith(`${root.path}/`) && recordImportMember.test(member.path.slice(root.path.length + 1)));
    if (!records.length) continue;
    const id = recordImportMember.exec(records[0].path.slice(root.path.length + 1))![1];
    if (!recordImportUuid.test(id) || recordImportPaths(vault, id).root !== root.path) return unresolved(id);
    const observed = await observe(id);
    if (!observed.ok) return observed;
  }
  return okResult(context.operationId, undefined);
}
