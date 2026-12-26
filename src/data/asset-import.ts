import { isWorkspaceRoot } from "./workspace-location";
import { workspacePaths } from "./v3-paths";
import type { VaultAdapter } from "./adapter-contracts";
import { decodeAssetImportCleanupTerminal, encodeAssetImportCleanupTerminal,
  isInternalAssetImportRoot, matchesAssetImportCleanupSuffix, type AssetImportFileFingerprint } from "./asset-import-cleanup";
import { assetImportArtifactIdentity as assetImportIdentity, assetImportOutputRoles as outputRoles, createAssetImportArtifacts,
  type AssetImportArtifacts, type AssetImportArtifactReader, type AssetImportCleanupOutcome, type CompletedAssetImportArtifacts } from "./workspace-artifacts-asset-import";
export type { AssetImportCleanupOutcome } from "./workspace-artifacts-asset-import";
import {
  createDomainError, errorResult, isSafeRelativePath, isStableId, okResult, operationContextError, sameJsonValue, securityRejected,
  type DomainError, type OperationContext, type Result,
} from "./contracts";
import type {
  AssetImportRequest, AssetImportCommitRequest, AssetImportPlan, AssetImportOutcome, AssetImportCatalog, AssetImportContinuationRequest,
  AssetImportContinuationCommitRequest, AssetImportContinuationPreview, AssetImportOriginalOperation, AssetImportOriginalOperationsRequest, BackupInventoryFile, ExistingAssetImportAction, WorkspaceStore,
} from "./reader-data-contracts";
import { isAnnotationCreatedAtV3 } from "./reader-data-contracts";
import { captureBackupSourceLocation, isBackupSourceId, readSelectedBackup, resolveBackupSource, verifySelectedBackup, type BackupSourceLocation } from "./backup-source";
import { inspectBookNoteIdentityV3 } from "./book-notes-v3";
import { createEmptyBookNoteV3, parseSemanticBookNoteV3, rebindBookNoteWorkspaceV3 } from "./book-notes-v3-semantic";
import { bookNoteOwnershipFiles, isBookNoteOwnershipLeaf } from "./book-note-ownership";
import { validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3, type BookDocumentV3, type WorkspaceMarkerV3 } from "./v3-models";
import { isAssetImportRoot, isBackupRoot, V3_ROOT } from "./v3-paths";
import { sameBookReadingRecords, sameReplaceableReadingState, sameSavedReadingPosition } from "./reading-record-comparison";
import { verifyNoRetainedBookWork } from "./retained-book-work";
import { inspectBookSourceSlot } from "./library-source-recovery";
import { bookRecordReplacementPrefix, checkBookRecordImportDuties, observeBookRecordImport } from "./book-record-import-evidence";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const digest = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sourceRoles = ["marker", "book", "state", "note", "source"] as const;
type SourceRole = typeof sourceRoles[number];
type OutputRole = typeof outputRoles[number];

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function portable(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function raw(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

function json(bytes: Uint8Array): unknown {
  return JSON.parse(decoder.decode(bytes));
}

// A finalized tombstone still witnesses earlier responsibility for the Note.
function permitsInitialNote(book: BookDocumentV3): boolean {
  return !book.annotations.length && !book.tombstones?.length;
}

async function hash(bytes: Uint8Array): Promise<string> {
  const result = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...result].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

class AssetFailure extends Error {
  constructor(readonly detail: DomainError) {
    super(detail.message);
  }
}

function fail(code: DomainError["code"], message: string): never {
  throw new AssetFailure(createDomainError(code, { message }));
}

function take<T>(result: Result<T>): T {
  if (!result.ok) throw new AssetFailure(result.error);
  return result.value;
}

function failure(cause: unknown): DomainError {
  if (cause instanceof AssetFailure) return cause.detail;
  return createDomainError("failed", { message: "Asset import operation failed", cause });
}

function stop(context: OperationContext): void {
  if (context.signal.aborted) fail("cancelled", "Asset import cancelled");
}
function object(input: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const ownKeys = Reflect.ownKeys(descriptors);
  if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return undefined;
  const entries: [string, unknown][] = [];
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return undefined;
    entries.push([key, descriptor.value]);
  }
  return Object.fromEntries(entries);
}
/** Capture before queue waits: do not execute accessors or retain caller-owned fields. */
function requestFields(input: unknown, commit: boolean): Record<string, unknown> | undefined {
  try {
    const hasPolicy = input !== null && typeof input === "object" &&
      Object.prototype.hasOwnProperty.call(input, "readingStatePolicy");
    const fields = object(input, ["root", "bookId", ...(commit ? ["token"] : []), ...(hasPolicy ? ["readingStatePolicy"] : [])]);
    if (!fields || !(isBackupRoot(fields.root) || isBackupSourceId(fields.root)) || !isStableId(fields.bookId)) return undefined;
    if (hasPolicy && fields.readingStatePolicy !== "reset" && fields.readingStatePolicy !== "from-backup") return undefined;
    if (commit && (typeof fields.token !== "string" || !digest.test(fields.token))) return undefined;
    return fields;
  } catch {
    return undefined;
  }
}
function capturedPolicy(value: { readingStatePolicy?: unknown }): Pick<AssetImportRequest, "readingStatePolicy"> {
  return value.readingStatePolicy === "reset" || value.readingStatePolicy === "from-backup"
    ? { readingStatePolicy: value.readingStatePolicy }
    : {};
}
export function captureAssetImportRequest(input: unknown): AssetImportRequest | undefined {
  const fields = requestFields(input, false);
  if (!fields) return undefined;
  return { root: fields.root as string, bookId: fields.bookId as string, ...capturedPolicy(fields) };
}
export function captureAssetImportCommitRequest(input: unknown): AssetImportCommitRequest | undefined {
  const fields = requestFields(input, true);
  if (!fields) return undefined;
  return {
    root: fields.root as string,
    bookId: fields.bookId as string,
    token: fields.token as string,
    ...capturedPolicy(fields),
  };
}
export function captureAssetImportOriginalOperationsRequest(input: unknown): AssetImportOriginalOperationsRequest | undefined {
  try {
    const hasBookId = input !== null && typeof input === "object" &&
      Object.prototype.hasOwnProperty.call(input, "bookId");
    const fields = object(input, hasBookId ? ["bookId"] : []);
    if (!fields || (hasBookId && !isStableId(fields.bookId))) return undefined;
    return hasBookId ? { bookId: fields.bookId as string } : {};
  } catch {
    return undefined;
  }
}
function continuationFields(input: unknown, commit: boolean): Record<string, unknown> | undefined {
  try {
    const hasSourceRoot = input !== null && typeof input === "object" &&
      Object.prototype.hasOwnProperty.call(input, "sourceRoot");
    const fields = object(input, commit
      ? ["operationRoot", "bookId", "previewId"]
      : ["operationRoot", "bookId", ...(hasSourceRoot ? ["sourceRoot"] : [])]);
    if (!fields || !isAssetImportRoot(fields.operationRoot) || !isStableId(fields.bookId)) return undefined;
    if (commit && (typeof fields.previewId !== "string" || !uuid.test(fields.previewId))) return undefined;
    if (!commit && hasSourceRoot &&
        !(isBackupRoot(fields.sourceRoot) || isBackupSourceId(fields.sourceRoot))) return undefined;
    return fields;
  } catch {
    return undefined;
  }
}
export function captureAssetImportContinuationRequest(input: unknown): AssetImportContinuationRequest | undefined {
  const fields = continuationFields(input, false);
  if (!fields) return undefined;
  return {
    operationRoot: fields.operationRoot as string,
    bookId: fields.bookId as string,
    ...(typeof fields.sourceRoot === "string" ? {sourceRoot: fields.sourceRoot} : {}),
  };
}
export function captureAssetImportContinuationCommitRequest(input: unknown): AssetImportContinuationCommitRequest | undefined {
  const fields = continuationFields(input, true);
  if (!fields) return undefined;
  return {
    operationRoot: fields.operationRoot as string,
    bookId: fields.bookId as string,
    previewId: fields.previewId as string,
  };
}

export interface AssetImportMember { role: SourceRole; path: string; bytes: number; sha256: string }
export interface AssetImportOutput { role: OutputRole; targetPath: string; bytes: number; sha256: string }
export interface AssetImportIntent {
  kind: "ob-ebook-asset-import-intent"; schemaVersion: 1 | 2 | 3; operationId: string; bookId: string;
  /** v1/v2 have reset policy; v3 is explicitly from-backup only. */
  readingStatePolicy?: "from-backup";
  /** v3 pins the original backup fact even after current progress legitimately changes. */
  savedPosition?: "available" | "not-saved";
  source: { workspaceId: string; backupId: string; profile: "workspace" | "full"; bookRevision: number;
    manifestSha256: string; members: AssetImportMember[] } & ({ packagePath: string; location?: never } | { location: BackupSourceLocation; packagePath?: never });
  target: { workspaceId: string; markerSha256: string; sourceMode: "included" | "missing";
    noteMode: "included" | "absent" | "generated"; outputs: AssetImportOutput[] };
}
export interface AssetImportResult {
  kind: "ob-ebook-asset-import-result"; schemaVersion: 1; operationId: string; bookId: string;
  intentSha256: string; outcome: "published" | "not-published"; observedAt: string;
}
const ASSET_IMPORT_RECORD_LIMIT = 64 * 1024;

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function sha(value: unknown): value is string {
  return typeof value === "string" && digest.test(value);
}

function assetImportIsLowerUuid(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

function assetImportIsBackupId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value) && assetImportIsLowerUuid(value.toLowerCase());
}

function memberPath(role: SourceRole, path: unknown, bookId: string): path is string {
  if (!isSafeRelativePath(path) || path.includes(":")) return false;
  switch (role) {
    case "marker": return path === "workspace/workspace.json";
    case "book": return path === `workspace/books/${bookId}.json`;
    case "state": return path === `workspace/states/${bookId}.json`;
    case "note": return /^notes\/[^/]+\.md$/.test(path);
    default: return /^library\/[^/]+\.epub$/.test(path);
  }
}

function intentDTO(value: unknown): AssetImportIntent | undefined {
  const hasPolicy = !!value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "readingStatePolicy");
  const hasPosition = !!value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "savedPosition");
  const top = object(value, ["kind", "schemaVersion", "operationId", "bookId",
    ...(hasPolicy ? ["readingStatePolicy"] : []), ...(hasPosition ? ["savedPosition"] : []), "source", "target"]);
  if (!top || top.kind !== "ob-ebook-asset-import-intent") return undefined;
  const version = top.schemaVersion;
  if (version !== 1 && version !== 2 && version !== 3) return undefined;
  if (version === 3 ? top.readingStatePolicy !== "from-backup" || top.savedPosition !== "available" && top.savedPosition !== "not-saved"
    : hasPolicy || hasPosition) return undefined;
  if (!assetImportIsLowerUuid(top.operationId) || !isStableId(top.bookId)) return undefined;

  const source = object(top.source, ["workspaceId", "backupId", "profile", "bookRevision", "manifestSha256", version === 1 ? "packagePath" : "location", "members"]);
  const location = version !== 1 && source ? captureBackupSourceLocation(source.location) : undefined;
  const target = object(top.target, ["workspaceId", "markerSha256", "sourceMode", "noteMode", "outputs"]);
  if (!source || !target || !isStableId(source.workspaceId) || !isStableId(target.workspaceId)
    || !assetImportIsBackupId(source.backupId) || (source.profile !== "workspace" && source.profile !== "full")
    || !integer(source.bookRevision) || !sha(source.manifestSha256) || (version === 1 ? !isBackupRoot(source.packagePath) : !location)) return undefined;
  const { profile } = source;
  const { sourceMode, noteMode } = target;
  if (!sha(target.markerSha256) || (sourceMode !== "included" && sourceMode !== "missing") || sourceMode !== (profile === "full" ? "included" : "missing")
    || (noteMode !== "included" && noteMode !== "absent" && noteMode !== "generated")) return undefined;
  if (!Array.isArray(source.members) || source.members.length < 3 || source.members.length > 5
    || !Array.isArray(target.outputs) || target.outputs.length < 2 || target.outputs.length > 4) return undefined;

  const bookOutput = target.outputs.find(item => item && typeof item === "object" && (item as Record<string, unknown>).role === "book") as Record<string, unknown> | undefined;
  const bookSuffix = `/workspace/books/${top.bookId}.json`;
  if (typeof bookOutput?.targetPath !== "string" || !bookOutput.targetPath.endsWith(bookSuffix)) return undefined;
  const workspaceRoot = bookOutput.targetPath.slice(0, -bookSuffix.length);
  if (!isWorkspaceRoot(workspaceRoot)) return undefined;
  const rootPrefix = `${workspaceRoot}/`;

  const members: AssetImportMember[] = [];
  for (const item of source.members) {
    const member = object(item, ["role", "path", "bytes", "sha256"]);
    if (!member) return undefined;
    const role = member.role as SourceRole;
    if (!sourceRoles.includes(role) || !memberPath(role, member.path, top.bookId) || !integer(member.bytes) || !sha(member.sha256)) return undefined;
    members.push({ role, path: member.path, bytes: member.bytes, sha256: member.sha256 });
  }
  const outputs: AssetImportOutput[] = [];
  for (const item of target.outputs) {
    const output = object(item, ["role", "targetPath", "bytes", "sha256"]);
    if (!output) return undefined;
    const role = output.role as OutputRole;
    if (!outputRoles.includes(role) || typeof output.targetPath !== "string" || !output.targetPath.startsWith(rootPrefix)
      || !memberPath(role, output.targetPath.slice(rootPrefix.length), top.bookId) || !integer(output.bytes) || !sha(output.sha256)) return undefined;
    outputs.push({ role, targetPath: output.targetPath, bytes: output.bytes, sha256: output.sha256 });
  }
  const wantedSourceRoles = sourceRoles.filter(role => role !== "source" || sourceMode === "included").filter(role => role !== "note" || noteMode === "included");
  const wantedOutputRoles = outputRoles.filter(role => role !== "source" || sourceMode === "included").filter(role => role !== "note" || noteMode !== "absent");
  if (members.length !== wantedSourceRoles.length || members.some((member, index) => member.role !== wantedSourceRoles[index])
    || outputs.length !== wantedOutputRoles.length || outputs.some((output, index) => output.role !== wantedOutputRoles[index])
    || new Set(members.map(member => portable(member.path))).size !== members.length
    || new Set(outputs.map(output => portable(output.targetPath))).size !== outputs.length) return undefined;

  return {
    kind: "ob-ebook-asset-import-intent", schemaVersion: version, operationId: top.operationId, bookId: top.bookId,
    ...(version === 3 ? { readingStatePolicy: "from-backup" as const, savedPosition: top.savedPosition as "available" | "not-saved" } : {}),
    source: { workspaceId: source.workspaceId, backupId: source.backupId, profile, bookRevision: source.bookRevision,
      manifestSha256: source.manifestSha256, ...(location ? { location } : { packagePath: source.packagePath as string }), members },
    target: { workspaceId: target.workspaceId, markerSha256: target.markerSha256, sourceMode, noteMode, outputs },
  };
}

function resultDTO(value: unknown): AssetImportResult | undefined {
  const result = object(value, ["kind", "schemaVersion", "operationId", "bookId", "intentSha256", "outcome", "observedAt"]);
  if (!result || result.kind !== "ob-ebook-asset-import-result" || result.schemaVersion !== 1
    || !assetImportIsLowerUuid(result.operationId) || !isStableId(result.bookId) || !sha(result.intentSha256)
    || (result.outcome !== "published" && result.outcome !== "not-published") || !isAnnotationCreatedAtV3(result.observedAt)) return undefined;
  return { kind: "ob-ebook-asset-import-result", schemaVersion: 1, operationId: result.operationId, bookId: result.bookId,
    intentSha256: result.intentSha256, outcome: result.outcome, observedAt: result.observedAt };
}

/** Small generated records only. Do not re-encode the bound asset JSON or Markdown. */
function decode<T>(bytes: Uint8Array, project: (value: unknown) => T | undefined): T | undefined {
  try {
    if (bytes.length > ASSET_IMPORT_RECORD_LIMIT) return undefined;
    const dto = project(json(bytes));
    if (dto === undefined || !bytesEqual(raw(dto), bytes)) return undefined;
    return dto;
  } catch {
    return undefined;
  }
}

export const decodeAssetImportIntent = (bytes: Uint8Array) => decode(bytes, intentDTO);
export const decodeAssetImportResult = (bytes: Uint8Array) => decode(bytes, resultDTO);

export function encodeAssetImportIntent(value: AssetImportIntent): Uint8Array {
  const dto = intentDTO(value);
  if (!dto) fail("invalid-input", "Invalid asset import intent");
  const bytes = raw(dto);
  if (bytes.length > ASSET_IMPORT_RECORD_LIMIT) fail("invalid-input", "Asset import intent exceeds record limit");
  return bytes;
}

export function encodeAssetImportResult(value: AssetImportResult): Uint8Array {
  const dto = resultDTO(value);
  if (!dto) fail("invalid-input", "Invalid asset import result");
  return raw(dto);
}

export interface AssetImportCleanupCandidate { root: string; bookId?: string; kind: "completed" | "empty" }
export interface AssetImportCleanupMember {
  path: string;
  kind: "file" | "folder";
  action: "remove" | "remove-if-empty";
  /** A cleanup record may be prepared by the existing protocol before being retired. */
  phase: "existing" | "cleanup-record";
}
export interface AssetImportCleanupPreview extends AssetImportCleanupCandidate {
  previewId: string;
  /** Display only. Cleanup authority remains the private single-use retirement lease. */
  members?: readonly AssetImportCleanupMember[];
}
interface CompletedAssetImportScope {
  artifacts: CompletedAssetImportArtifacts;
  members: readonly AssetImportCleanupMember[];
}
function completedAssetImportScope(area: AssetImportArtifactReader, artifacts: CompletedAssetImportArtifacts,
  entries: readonly { path: string; kind: "file" | "folder" }[]): CompletedAssetImportScope {
  const members: AssetImportCleanupMember[] = entries.map(entry => ({ path: entry.path, kind: entry.kind,
    action: entry.kind === "folder" ? "remove-if-empty" : "remove", phase: "existing" }));
  const terminalPath = area.path("terminal");
  if (artifacts.terminalRaw && !members.some(member => member.path === terminalPath)) {
    members.push({ path: terminalPath, kind: "file", action: "remove", phase: "cleanup-record" });
  }
  members.push({ path: area.root, kind: "folder", action: "remove-if-empty", phase: "existing" });
  return { artifacts, members };
}

/** Read-only completion, not ownership. Old external roots have no cleanup protocol. */
export async function readCompletedAssetImportArtifacts(vault: VaultAdapter, root: string, context: OperationContext): Promise<Result<CompletedAssetImportArtifacts>> {
  const opened = createAssetImportArtifacts(vault).openRead(root, context);
  if (!opened.ok) return opened;
  return observeCompletedAssetImport(opened.value, context);
}
async function observeCompletedAssetImport(area: AssetImportArtifactReader, context: OperationContext): Promise<Result<CompletedAssetImportArtifacts>> {
  const observed = await readCompletedAssetImportScope(area, context);
  if (!observed.ok) return observed;
  return okResult(context.operationId, observed.value.artifacts);
}

async function readCompletedAssetImportScope(area: AssetImportArtifactReader, context: OperationContext): Promise<Result<CompletedAssetImportScope>> {
  const { root, candidateDirectory, path } = area;
  try {
    if (!isInternalAssetImportRoot(root)) fail("security-rejected", "P1 cleanup only accepts internal operation roots");
    const entries = take(await area.listRoot(context));
    const process = ["intent", "result"] as const;
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.path)) fail("conflict", "Unknown P1 cleanup member");
      seen.add(entry.path);
      const valid = entry.kind === "folder" ? entry.path === candidateDirectory
        : entry.kind === "file" && [path("intent"), path("result"), path("terminal")].includes(entry.path);
      if (!valid) fail("conflict", "Unknown P1 cleanup member");
    }
    if (entries.length === 0) return okResult(context.operationId, completedAssetImportScope(area, { root, files: [] }, entries));
    if (seen.has(candidateDirectory) && take(await area.listCandidates(context)).length) fail("conflict", "P1 candidate has not been consumed");

    const files: AssetImportFileFingerprint[] = [];
    const records = new Map<typeof process[number], Uint8Array>();
    for (const slot of process) {
      if (!seen.has(path(slot))) continue;
      const bytes = Uint8Array.from(take(await area.read(slot, context)));
      records.set(slot, bytes);
      files.push({ path: path(slot), byteSize: bytes.length, sha256: await hash(bytes) });
    }
    const intentRaw = records.get("intent"), resultRaw = records.get("result");
    if (seen.has(path("terminal"))) {
      if (seen.has(candidateDirectory)) fail("conflict", "P1 cleanup terminal has an unexpected candidate directory");
      const terminalRaw = Uint8Array.from(take(await area.read("terminal", context)));
      const terminal = decodeAssetImportCleanupTerminal(terminalRaw, root);
      if (!terminal || !matchesAssetImportCleanupSuffix(terminal, files)) fail("conflict", "P1 cleanup suffix is invalid");
      const intent = intentRaw && decodeAssetImportIntent(intentRaw), result = resultRaw && decodeAssetImportResult(resultRaw);
      if (intentRaw && (!intent || intent.operationId !== terminal.operationId || intent.bookId !== terminal.bookId)
        || resultRaw && (!result || result.operationId !== terminal.operationId || result.bookId !== terminal.bookId
          || result.outcome !== "published" || result.intentSha256 !== terminal.files[0].sha256)) fail("conflict", "P1 terminal record binding is invalid");
      // Terminal lists original fingerprints; report only the independently observed suffix.
      const artifacts: CompletedAssetImportArtifacts = { root, bookId: terminal.bookId, files, terminalRaw };
      return okResult(context.operationId, completedAssetImportScope(area, artifacts, entries));
    }

    const intent = intentRaw && decodeAssetImportIntent(intentRaw), result = resultRaw && decodeAssetImportResult(resultRaw);
    if (!intent || !result || result.outcome !== "published" || assetImportIdentity(root) !== intent.operationId
      || result.operationId !== intent.operationId || result.bookId !== intent.bookId || result.intentSha256 !== await hash(intentRaw)) {
      fail("conflict", "P1 published record pair is not confirmed");
    }
    const terminalRaw = encodeAssetImportCleanupTerminal({ kind: "asset-import-cleanup-complete", version: 1,
      operationId: intent.operationId, bookId: intent.bookId, files });
    const artifacts: CompletedAssetImportArtifacts = { root, bookId: intent.bookId, files, terminalRaw };
    return okResult(context.operationId, completedAssetImportScope(area, artifacts, entries));
  } catch (cause) { return errorResult(context.operationId, failure(cause)); }
}

/** A historical completion settles responsibility without granting cleanup or pinning later payloads. */
export async function inspectAssetImportResponsibility(vault: VaultAdapter, root: string, context: OperationContext): Promise<Result<{ pending: boolean }>> {
  try {
    const area = take(createAssetImportArtifacts(vault).openRead(root, context));
    const { candidateDirectory, path } = area;
    const entries = take(await area.listRoot(context));
    const names = new Set<string>();
    for (const entry of entries) {
      if (names.has(entry.path)) fail("conflict", "Unknown P1 responsibility member");
      names.add(entry.path);
      if (entry.kind === "folder" ? entry.path !== candidateDirectory : entry.kind !== "file"
        || ![path("intent"), path("result"), ...(isInternalAssetImportRoot(root) ? [path("terminal")] : [])].includes(entry.path)) {
        fail("conflict", "Unknown P1 responsibility member");
      }
    }
    if (names.has(path("terminal"))) {
      const completed = await observeCompletedAssetImport(area, context);
      if (completed.ok) return okResult(context.operationId, { pending: false });
      if (!names.has(path("intent")) || !names.has(path("result"))) throw new AssetFailure(completed.error);
    }
    if (!names.has(path("intent")) && !names.has(path("result"))) {
      const empty = !entries.length || entries.length === 1 && names.has(candidateDirectory) && !take(await area.listCandidates(context)).length;
      return okResult(context.operationId, { pending: !empty });
    }
    const intentRaw = take(await area.read("intent", context));
    const intent = decodeAssetImportIntent(intentRaw);
    if (!intent || assetImportIdentity(root) !== intent.operationId) fail("conflict", "P1 intent identity is invalid");
    if (names.has(candidateDirectory)) {
      const candidates = take(await area.listCandidates(context));
      const expected = new Set(intent.target.outputs.map(output => path(output.role)));
      const seen = new Set<string>();
      for (const candidate of candidates) {
        if (seen.has(candidate.path) || candidate.kind !== "file" || !expected.has(candidate.path)) fail("conflict", "Unknown P1 candidate member");
        seen.add(candidate.path);
      }
    }
    if (!names.has(path("result"))) return okResult(context.operationId, { pending: true });
    const result = decodeAssetImportResult(take(await area.read("result", context)));
    if (!result || result.operationId !== intent.operationId || result.bookId !== intent.bookId
      || result.intentSha256 !== await hash(intentRaw)) fail("conflict", "P1 result does not settle this intent");
    return okResult(context.operationId, { pending: false });
  } catch (cause) { return errorResult(context.operationId, failure(cause)); }
}

async function packageBook(vault: VaultAdapter, root: string, member: BackupInventoryFile, context: OperationContext): Promise<BookDocumentV3> {
  stop(context);
  const bytes = take(await readSelectedBackup(vault, root, member.path, context));
  if (bytes.length !== member.bytes) fail("stale", "Selected backup book changed");
  if (await hash(bytes) !== member.sha256) fail("stale", "Selected backup book changed");
  const parsed = validateBookDocumentV3(json(bytes));
  if (!parsed.ok || member.kind !== "workspace" || member.path !== `workspace/books/${parsed.value.bookId}.json`) {
    fail("security-rejected", "Invalid backup book identity");
  }
  return parsed.value;
}

/** A catalog discloses selected book identity, not retained bytes or publication authority. */
export async function listAssetImportBooks(vault: VaultAdapter, root: string, context: OperationContext): Promise<Result<AssetImportCatalog>> {
  const contextError = operationContextError(context);
  if (contextError) return errorResult(context?.operationId, contextError);
  const operationContext = { ...context };
  try {
    if (!isBackupRoot(root) && !isBackupSourceId(root)) fail("security-rejected", "Invalid asset backup root");
    const { manifest, manifestSha256 } = take(await verifySelectedBackup(vault, root, operationContext));
    if (manifest.profile !== "workspace" && manifest.profile !== "full") fail("unsupported", "Knowledge-only packages cannot import complete book assets");
    const books: AssetImportCatalog["books"][number][] = [];
    for (const member of manifest.files.filter(file => file.kind === "workspace")) {
      const book = await packageBook(vault, root, member, operationContext);
      books.push({ bookId: book.bookId, title: book.metadata.title,
        hasNote: manifest.files.some(file => file.kind === "note" && file.path === book.note.path) });
    }
    const manifestBytes = take(await readSelectedBackup(vault, root, "backup-manifest.json", operationContext));
    if (await hash(manifestBytes) !== manifestSha256) fail("stale", "Backup manifest changed");
    stop(operationContext);
    return okResult(operationContext.operationId, { root, manifestSha256, profile: manifest.profile, sourceWorkspaceId: manifest.workspaceId, books });
  } catch (cause) { return errorResult(operationContext.operationId, failure(cause)); }
}

/** A native path comes only from the verified package member, never from the UI. */
export async function readAssetImportNote(vault: VaultAdapter, input: AssetImportRequest & { manifestSha256: string },
  context: OperationContext): Promise<Result<{ path: string; sha256: string }>> {
  const contextError = operationContextError(context);
  if (contextError) return errorResult(context?.operationId, contextError);
  const operationContext = { ...context };
  try {
    const fields = object(input, ["root", "bookId", "manifestSha256"]);
    if (!fields || !sha(fields.manifestSha256)) fail("security-rejected", "Invalid backup note request");
    const request = captureAssetImportRequest({ root: fields.root, bookId: fields.bookId });
    if (!request || operationContext.bookId !== undefined && operationContext.bookId !== request.bookId) fail("security-rejected", "Invalid backup note scope");
    if (isBackupSourceId(request.root)) fail("unsupported", "Selected source notes require a read-only preview, not a native Vault path");
    const { manifest, manifestSha256 } = take(await verifySelectedBackup(vault, request.root, operationContext));
    if (manifest.profile === "knowledge" || manifestSha256 !== fields.manifestSha256) fail("stale", "Selected backup changed");
    const memberPathForBook = `workspace/books/${request.bookId}.json`;
    const member = manifest.files.find(file => file.kind === "workspace" && file.path === memberPathForBook);
    if (!member) fail("missing", "Selected book is missing from backup");
    const book = await packageBook(vault, request.root, member, operationContext);
    const note = manifest.files.find(file => file.kind === "note" && file.path === book.note.path);
    if (!note || !memberPath("note", note.path, book.bookId)) fail("missing", "Selected book has no saved Markdown note");
    const bytes = take(await readSelectedBackup(vault, request.root, note.path, operationContext));
    const identity = inspectBookNoteIdentityV3(bytes);
    if (bytes.length !== note.bytes || await hash(bytes) !== note.sha256 || !identity.ok || identity.value.bookId !== request.bookId) {
      fail("stale", "Selected backup note changed");
    }
    const manifestBytes = take(await readSelectedBackup(vault, request.root, "backup-manifest.json", operationContext));
    if (await hash(manifestBytes) !== manifestSha256) fail("stale", "Backup manifest changed");
    stop(operationContext);
    return okResult(operationContext.operationId, { path: `${request.root}/${note.path}`, sha256: note.sha256 });
  } catch (cause) { return errorResult(operationContext.operationId, failure(cause)); }
}

interface History { root: string; intent: AssetImportIntent; result?: AssetImportResult }
interface HistoryObservation { records: History[]; evidence: unknown[]; problems: string[] }
function matchingOriginalOperations(records: readonly History[], workspaceId: string, bookId?: string): AssetImportOriginalOperation[] {
  const matches = records.filter(record => (bookId === undefined || record.intent.bookId === bookId)
    && record.intent.target.workspaceId === workspaceId && record.result?.outcome !== "not-published");
  const selected: AssetImportOriginalOperation[] = matches.map(record => ({
    operationRoot: record.root, bookId: record.intent.bookId,
    readingStatePolicy: record.intent.schemaVersion === 3 ? "from-backup" : "reset",
    responsibility: record.result ? "published" : "pending",
  }));
  if (selected.length > 32) fail("unsupported", "Too many matching original import records to select safely");
  return selected;
}
interface Slot { path: string; bytes: number | null; sha256: string | null }
interface Observation {
  slots: Slot[]; stable: string; problems: string[]; targetProblems: string[]; history: History[];
  localBook?: BookDocumentV3; localState?: import("./v3-models").ReadingStateV3; stateValid: boolean;
}
/** Internal handoff after one-shot verification, while the service holds the admitted Book/import queues. */
export type AssetImportReuse = (selection: { workspaceId: string; markerSha256: string; book: BookDocumentV3; action: ExistingAssetImportAction;
  source: Uint8Array; guard: (context: OperationContext, sourcePhase?: "placement" | "present") => Promise<Result<void>> }, context: OperationContext) => Promise<Result<{ sourceStagingRetained?: true }>>;
interface Prepared {
  plan: AssetImportPlan; intent: AssetImportIntent; outputs: Map<OutputRole, Uint8Array>; book: BookDocumentV3;
  observation: Observation;
  markerVersion: WorkspaceMarkerV3["schemaVersion"];
}
interface ContinuationState {
  intent: AssetImportIntent; intentRaw: Uint8Array; result?: AssetImportResult;
  book?: BookDocumentV3; observation?: Observation; outputs: Map<OutputRole, Uint8Array>;
  prefix: number; missing: OutputRole[]; fingerprint: string; savedPosition?: "available" | "not-saved";
}
type ContinuationSelection = Extract<Awaited<ReturnType<AssetImportArtifacts["captureContinuation"]>>, { ok: true }>["value"];
type RetirementSelection = Extract<Awaited<ReturnType<AssetImportArtifacts["prepareRetirementPreview"]>>, { ok: true }>["value"];
type ActivePublication = Extract<Awaited<ReturnType<AssetImportArtifacts["openNew"]>>, { ok: true }>["value"];
interface ContinuationAuthorization {
  request: AssetImportContinuationRequest; preview: AssetImportContinuationPreview;
  state: ContinuationState; selection: ContinuationSelection;
}
export interface AssetImportDependencies {
  vault: VaultAdapter;
  ready(context: OperationContext): Promise<Result<WorkspaceMarkerV3>>;
  store: Pick<WorkspaceStore, "readBook" | "readState" | "readBookNoteBinding" | "queryImports" | "queryJsonReplacements" | "promoteLegacyOwnershipForWrite"> & {
    reserveBookNoteOwnership?(book: BookDocumentV3, context: OperationContext): Promise<Result<true>>;
  };
}

/** Finite, create-only single-book import. An observed match never grants repair or receipt authority. */
export class AssetImports {
  private cleanupPreview?: { previewId: string; workspaceId: string; selection: RetirementSelection };
  private cleanupPreviewRequest = 0;
  // Confirmation is one-shot and instance-local. A content hash alone becomes valid again when
  // completed process history exits and the target later returns to exactly the same vacancy.
  private readonly confirmations = new Map<string, { root: string; token: string; fingerprint: string }>();
  private readonly pendingInspections = new Map<string, number>();
  private inspectionRequest = 0;
  private readonly continuations = new Map<string, ContinuationAuthorization>();
  private readonly continuationInspections = new Map<string, number>();
  private continuationInspection = 0;
  private readonly paths;
  private readonly artifacts: AssetImportArtifacts;
  constructor(private readonly dependencies: AssetImportDependencies) {
    this.paths = workspacePaths(dependencies.vault);
    this.artifacts = createAssetImportArtifacts(dependencies.vault);
  }

  async listOriginalOperations(input: AssetImportOriginalOperationsRequest, context: OperationContext): Promise<Result<readonly AssetImportOriginalOperation[]>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const request = captureAssetImportOriginalOperationsRequest(input);
    if (!request || request.bookId !== undefined && context.bookId !== undefined && request.bookId !== context.bookId) {
      return errorResult(context.operationId, securityRejected("Invalid original import discovery scope"));
    }
    // An empty request from a book-scoped caller cannot discover other books.
    const bookId = request.bookId ?? context.bookId;
    const ctx = { ...context, ...(bookId ? { bookId } : {}) };
    try {
      const marker = take(await this.dependencies.ready(ctx));
      const markerHash = await hash(take(await this.vault.read(this.paths.V3_MARKER, ctx)));
      const history = await this.history(ctx);
      if (history.problems.length) fail("conflict", "Unknown or damaged original import history requires preservation");
      const selected = matchingOriginalOperations(history.records, marker.workspaceId, bookId);
      const latest = take(await this.dependencies.ready(ctx));
      if (latest.workspaceId !== marker.workspaceId) fail("stale", "Workspace changed during original import discovery");
      const latestMarkerHash = await hash(take(await this.vault.read(this.paths.V3_MARKER, ctx)));
      if (latestMarkerHash !== markerHash) fail("stale", "Workspace changed during original import discovery");
      stop(ctx);
      return okResult(ctx.operationId, selected);
    } catch (cause) { return errorResult(ctx.operationId, failure(cause)); }
  }

  async listCompletedCleanup(context: OperationContext): Promise<Result<readonly AssetImportCleanupCandidate[]>> {
    try {
      take(await this.dependencies.ready(context));
      const roots = take(await this.artifacts.listRoots(context));
      const candidates: AssetImportCleanupCandidate[] = [];
      for (const entry of roots) {
        stop(context);
        if (entry.kind !== "folder" || !this.artifacts.isInternalRoot(entry.path)) continue;
        if (roots.filter(candidate => assetImportIdentity(candidate.path) === assetImportIdentity(entry.path)).length !== 1) continue;
        const observed = await observeCompletedAssetImport(take(this.artifacts.openRead(entry.path, context)), context);
        if (!observed.ok) continue;
        candidates.push({ root: entry.path, ...(observed.value.bookId ? { bookId: observed.value.bookId } : {}),
          kind: observed.value.terminalRaw ? "completed" : "empty" });
      }
      return okResult(context.operationId, candidates);
    } catch (cause) { return errorResult(context.operationId, failure(cause)); }
  }

  async previewCompletedCleanup(root: string, context: OperationContext): Promise<Result<AssetImportCleanupPreview>> {
    const requestSequence = ++this.cleanupPreviewRequest;
    this.cleanupPreview?.selection.release();
    this.cleanupPreview = undefined;
    let selection: RetirementSelection | undefined;
    try {
      const marker = take(await this.dependencies.ready(context));
      if (!this.artifacts.isInternalRoot(root)) fail("security-rejected", "P1 cleanup requires an internal root");
      const roots = take(await this.artifacts.listRoots(context));
      const matching = roots.filter(entry => assetImportIdentity(entry.path) === assetImportIdentity(root));
      if (matching.length !== 1 || !roots.some(entry => entry.path === root && entry.kind === "folder")) {
        fail("conflict", "P1 operation identity is ambiguous");
      }
      const scope = take(await readCompletedAssetImportScope(take(this.artifacts.openRead(root, context)), context));
      const observed = scope.artifacts;
      selection = take(await this.artifacts.prepareRetirementPreview(observed, context));
      const latest = await this.dependencies.ready(context);
      if (requestSequence !== this.cleanupPreviewRequest || !latest.ok || latest.value.workspaceId !== marker.workspaceId || context.signal.aborted) {
        fail("stale", "Workspace changed during P1 cleanup preview");
      }
      const preview: AssetImportCleanupPreview = { root, ...(observed.bookId ? { bookId: observed.bookId } : {}),
        kind: observed.terminalRaw ? "completed" : "empty", previewId: crypto.randomUUID(), members: scope.members };
      this.cleanupPreview = { previewId: preview.previewId, workspaceId: marker.workspaceId, selection };
      selection = undefined;
      return okResult(context.operationId, preview);
    } catch (cause) { return errorResult(context.operationId, failure(cause)); }
    finally { selection?.release(); }
  }

  async cleanupCompleted(previewId: string, context: OperationContext): Promise<Result<AssetImportCleanupOutcome>> {
    const selected = this.cleanupPreview;
    if (!selected || selected.previewId !== previewId) {
      return errorResult(context.operationId, createDomainError("stale", { message: "Inspect this P1 cleanup again" }));
    }
    this.cleanupPreview = undefined;
    try {
      const marker = take(await this.dependencies.ready(context));
      if (marker.workspaceId !== selected.workspaceId) fail("stale", "P1 cleanup workspace changed");
      return await selected.selection.retireConfirmed(context);
    } catch (cause) { return errorResult(context.operationId, failure(cause)); }
    finally { selected.selection.release(); }
  }

  private get vault() {
    return this.dependencies.vault;
  }

  private async optional(path: string, context: OperationContext): Promise<Uint8Array | undefined> {
    const found = take(await this.vault.exists(path, context));
    if (!found) return undefined;
    return Uint8Array.from(take(await this.vault.read(path, context)));
  }
  private async history(context: OperationContext, ignoreRoot?: string): Promise<HistoryObservation> {
    const roots = take(await this.artifacts.listRoots(context));
    const observation: HistoryObservation = { records: [], evidence: [], problems: [] };
    const pathsByIdentity = new Map<string, Set<string>>();
    for (const entry of roots) {
      if (!isAssetImportRoot(entry.path)) continue;
      const identity = assetImportIdentity(entry.path)!;
      let paths = pathsByIdentity.get(identity);
      if (!paths) {
        paths = new Set<string>();
        pathsByIdentity.set(identity, paths);
      }
      paths.add(entry.path);
    }
    // Check both layouts before ignoring the selected root for its own reinspection.
    for (const paths of pathsByIdentity.values()) {
      if (paths.size > 1) fail("conflict", "Asset import operation identity exists in multiple artifact layouts");
    }

    const seen = new Set<string>();
    for (const entry of [...roots].sort((a, b) => compare(a.path, b.path))) {
      stop(context);
      if (!isAssetImportRoot(entry.path) || seen.has(entry.path)) fail("security-rejected", "Invalid asset import discovery");
      seen.add(entry.path);
      const root = entry.path;
      if (root === ignoreRoot) continue;
      if (entry.kind !== "folder") {
        observation.problems.push("invalid-asset-history");
        observation.evidence.push([root, entry.kind]);
        continue;
      }
      const area = take(this.artifacts.openRead(root, context));
      const { candidateDirectory, path } = area;
      const names = take(await area.listRoot(context));
      observation.evidence.push([root, names.map(member => [member.path, member.kind]).sort()]);
      if (!names.length || names.length === 1 && names[0].path === candidateDirectory && names[0].kind === "folder"
        && !take(await area.listCandidates(context)).length) continue;

      const intentPath = path("intent"), resultPath = path("result"), terminalPath = path("terminal");
      const internal = this.artifacts.isInternalRoot(root);
      if (internal && names.some(member => member.path === terminalPath)) {
        const completed = await observeCompletedAssetImport(area, context);
        if (completed.ok) {
          observation.evidence.push([root, completed.value.files, await hash(completed.value.terminalRaw!)]);
          continue;
        }
      }
      const allowedRecords = internal ? [intentPath, resultPath, terminalPath] : [intentPath, resultPath];
      const validNames = names.every(member => member.path === candidateDirectory && member.kind === "folder"
        || member.kind === "file" && allowedRecords.includes(member.path));
      const intentBytes = names.some(member => member.path === intentPath && member.kind === "file")
        ? Uint8Array.from(take(await area.read("intent", context))) : undefined;
      const resultBytes = names.some(member => member.path === resultPath && member.kind === "file")
        ? Uint8Array.from(take(await area.read("result", context))) : undefined;
      const intent = intentBytes && decodeAssetImportIntent(intentBytes), result = resultBytes && decodeAssetImportResult(resultBytes);
      const intentDigest = intentBytes ? await hash(intentBytes) : null;
      const resultDigest = resultBytes ? await hash(resultBytes) : null;
      observation.evidence.push([root, intentDigest, resultDigest]);
      let valid = validNames && new Set(names.map(member => member.path)).size === names.length && !!intent
        && assetImportIdentity(root) === intent.operationId && (!resultBytes || (!!result && result.operationId === intent.operationId
          && result.bookId === intent.bookId && result.intentSha256 === await hash(intentBytes)));
      if (names.some(member => member.path === candidateDirectory && member.kind === "folder")) {
        const candidates = take(await area.listCandidates(context));
        observation.evidence.push([candidateDirectory, candidates.map(member => [member.path, member.kind]).sort()]);
        const expected = intent?.target.outputs.map(output => path(output.role)) ?? [];
        valid = valid && new Set(candidates.map(member => member.path)).size === candidates.length
          && candidates.every(member => member.kind === "file" && expected.includes(member.path));
      }
      if (!valid || !intent) observation.problems.push("invalid-asset-history");
      else observation.records.push({ root, intent, ...(result ? { result } : {}) });
    }
    return observation;
  }
  private async closure(book: BookDocumentV3, note: Uint8Array | undefined, workspaceId: string): Promise<string[]> {
    const reasons: string[] = [];
    const annotations = book.annotations, tombstones = book.tombstones;
    if (annotations.some(annotation => annotation.projectionState !== "consistent") || tombstones?.some(tombstone => tombstone.status === "pending")) {
      reasons.push("source-lifecycle-incomplete");
    }
    if (!note) {
      if (annotations.length) reasons.push("note-required");
      return reasons;
    }
    const parsed = await parseSemanticBookNoteV3(note, book.bookId, workspaceId);
    if (!parsed.ok) return [...reasons, "unsupported-note-structure"];
    const noteIds = new Set(parsed.value.units.map(unit => unit.annotationId));
    const relationshipsMatch = !annotations.some(annotation => !noteIds.has(annotation.annotationId))
      && !parsed.value.units.some(unit => !annotations.some(annotation => annotation.annotationId === unit.annotationId));
    if (!relationshipsMatch || tombstones?.some(tombstone => tombstone.status === "finalized" && noteIds.has(tombstone.annotationId))) {
      reasons.push("asset-relationship-incomplete");
    }
    return reasons;
  }

  private async reserveOwnership(book: BookDocumentV3, context: OperationContext): Promise<void> {
    const store = this.dependencies.store;
    if (!store.reserveBookNoteOwnership) fail("unsupported", "BookNotes ownership registration unavailable");
    take(await store.reserveBookNoteOwnership(book, context));
  }
  private async observe(intent: AssetImportIntent, book: BookDocumentV3, context: OperationContext, ignoreRoot?: string): Promise<Observation> {
    stop(context);
    const marker = take(await this.dependencies.ready(context));
    if (ignoreRoot && marker.schemaVersion === 1 || marker.workspaceId !== intent.target.workspaceId
      || await hash(take(await this.vault.read(this.paths.V3_MARKER, context))) !== intent.target.markerSha256) fail("conflict", "Asset import workspace changed");

    const bookId = book.bookId;
    const planned = new Set(outputRoles.map(role => targetPath(book, role, this.paths.V3_ROOT)));
    const pairedOwnership = marker.schemaVersion === 2, materializedNoteRequired = marker.schemaVersion === 3;
    const ownershipFiles = pairedOwnership ? await bookNoteOwnershipFiles(marker.workspaceId, bookId, book.note.path) : [];
    const targetClaims = new Map<string, Uint8Array>(ownershipFiles.map(({ path, bytes }) => [`${this.paths.V3_ROOT}/${path}`, bytes] as const));
    const problems: string[] = [], targetProblems: string[] = [];
    const addBoth = (problem: string) => { problems.push(problem); targetProblems.push(problem); };
    const listings: unknown[] = [], owners: unknown[] = [], noteIds: unknown[] = [];
    if (materializedNoteRequired && intent.target.noteMode === "absent" || !materializedNoteRequired && intent.target.noteMode === "generated") {
      addBoth("invalid-target-note-mode");
    }

    for (const directory of ["library", "notes", "workspace/books", "workspace/states"]) {
      const parent = `${this.paths.V3_ROOT}/${directory}`;
      const entries = take(await this.vault.list(parent, context)), seen = new Set<string>();
      listings.push([parent, entries.filter(entry => !planned.has(entry.path) && !targetClaims.has(entry.path)).map(entry => [entry.path, entry.kind]).sort()]);
      for (const entry of entries) {
        const leaf = entry.path.startsWith(`${parent}/`) ? entry.path.slice(parent.length + 1) : "";
        const folded = portable(entry.path);
        if (!leaf || leaf.includes("/") || !isSafeRelativePath(entry.path) || entry.path.includes(":") || seen.has(folded) || entry.kind !== "file") {
          problems.push("ambiguous-target-listing");
          continue;
        }
        seen.add(folded);
        if ([...planned].some(path => portable(path) === folded && path !== entry.path)) problems.push("portable-target-collision");

        if (directory === "workspace/books") {
          if (isBookNoteOwnershipLeaf(leaf)) {
            if (!pairedOwnership) addBoth("unexpected-note-ownership-record");
            continue;
          }
          if (!/^[A-Za-z0-9_-]{1,128}\.json$/.test(leaf)) { problems.push("invalid-target-book"); continue; }
          const bytes = Uint8Array.from(take(await this.vault.read(entry.path, context)));
          let validated: ReturnType<typeof validateBookDocumentV3> | undefined;
          try { validated = validateBookDocumentV3(json(bytes)); } catch { /* Malformed metadata cannot prove vacancy. */ }
          if (!validated?.ok || validated.value.bookId !== leaf.slice(0, -5)
            || typeof this.paths.v3VaultPath(validated.value.note.path) !== "string"
            || typeof this.paths.v3VaultPath(validated.value.source.path) !== "string") {
            problems.push("invalid-target-book");
            continue;
          }
          const other = validated.value;
          if (other.bookId !== bookId) {
            // Unrelated reading revisions do not change ownership evidence.
            owners.push([entry.path, other.bookId, other.source.path, other.note.path]);
            if (portable(other.note.path) === portable(book.note.path) || portable(other.source.path) === portable(book.source.path)) {
              addBoth("target-owned-by-another-book");
            }
          }
        } else if (directory === "notes") {
          if (!/^.+\.md$/.test(leaf)) { problems.push("invalid-target-note"); continue; }
          if (!planned.has(entry.path)) {
            const identity = inspectBookNoteIdentityV3(take(await this.vault.read(entry.path, context)));
            const ownerBookId = identity.ok ? identity.value.bookId : null;
            noteIds.push([entry.path, ownerBookId]);
            if (!identity.ok) problems.push("unproved-note-ownership");
            else if (ownerBookId === bookId) addBoth("duplicate-target-note-identity");
          }
        } else if (directory === "library" ? !/^.+\.epub$/.test(leaf) : !/^[A-Za-z0-9_-]{1,128}(?: [1-9][0-9]*)?\.json$/.test(leaf)) {
          problems.push("invalid-target-listing");
        }
      }
      const after = take(await this.vault.list(parent, context));
      if (JSON.stringify(entries.map(entry => [entry.path, entry.kind]).sort()) !== JSON.stringify(after.map(entry => [entry.path, entry.kind]).sort())) {
        fail("stale", "Target listing changed during inspection");
      }
    }

    const slots: Slot[] = [];
    for (const path of [...planned].sort()) {
      const bytes = await this.optional(path, context);
      slots.push({ path, bytes: bytes?.length ?? null, sha256: bytes ? await hash(bytes) : null });
    }
    const store = this.dependencies.store;
    const bookRead = await store.readBook(bookId, context);
    const stateRead = await store.readState(bookId, context);
    for (const [path, expected] of targetClaims) {
      const found = await this.optional(path, context);
      if (found ? !bytesEqual(found, expected) : bookRead.ok) addBoth("target-note-ownership-conflict");
    }
    if (!bookRead.ok && bookRead.error.code !== "missing") addBoth("target-book-protected");
    if (!stateRead.ok && stateRead.error.code !== "missing") addBoth("target-state-protected");
    if (stateRead.ok && (!validateReadingStateV3(stateRead.value).ok || stateRead.value.bookId !== bookId)) targetProblems.push("invalid-target-state");
    if (!store.queryImports || !store.queryJsonReplacements) fail("unsupported", "Import interruption inspection is unavailable");
    const imports = take(await store.queryImports(context));
    const replacements = take(await store.queryJsonReplacements({ ...context, bookId }));
    if (imports.issues.length || imports.imports.some(item => item.bookId === bookId && item.status !== "published")) problems.push("raw-import-protected");
    if (replacements.replacements.length) problems.push("json-replacement-protected");
    const history = await this.history(context, ignoreRoot);
    problems.push(...history.problems);
    for (const record of history.records) {
      if (record.intent.bookId === bookId && record.intent.target.workspaceId === marker.workspaceId && !record.result) problems.push("asset-import-protected");
    }
    const finalMarker = take(await this.dependencies.ready(context));
    if (finalMarker.workspaceId !== marker.workspaceId
      || await hash(take(await this.vault.read(this.paths.V3_MARKER, context))) !== intent.target.markerSha256) fail("stale", "Workspace changed during inspection");
    for (const slot of slots) {
      const bytes = await this.optional(slot.path, context);
      if ((bytes?.length ?? null) !== slot.bytes || (bytes ? await hash(bytes) : null) !== slot.sha256) fail("stale", "Target assets changed during inspection");
    }
    stop(context);
    const checkedBook = bookRead.ok ? validateBookDocumentV3(bookRead.value) : undefined;
    const checkedState = stateRead.ok ? validateReadingStateV3(stateRead.value) : undefined;
    const localBook = checkedBook?.ok && checkedBook.value.bookId === bookId ? checkedBook.value : undefined;
    const localState = checkedState?.ok && checkedState.value.bookId === bookId ? checkedState.value : undefined;
    return { slots, stable: JSON.stringify([listings, owners.sort(), noteIds.sort(), imports, replacements, history.evidence]),
      problems: [...new Set(problems)], targetProblems: [...new Set(targetProblems)], history: history.records, localBook, localState, stateValid: !!localState };
  }
  private sameRegistration(a: BookDocumentV3 | undefined, b: BookDocumentV3): a is BookDocumentV3 {
    return !!a && a.bookId === b.bookId && a.createdAt === b.createdAt
      && a.source.byteSize === b.source.byteSize && a.source.sha256.toLowerCase() === b.source.sha256.toLowerCase();
  }

  private async verifyReuseDuties(book: BookDocumentV3, workspaceId: string, context: OperationContext): Promise<void> {
    const store = this.dependencies.store;
    const readBinding = store.readBookNoteBinding;
    if (!readBinding) fail("unsupported", "Verified Book Note ownership is unavailable");
    const binding = take(await readBinding.call(store, book.bookId, context));
    if (binding.bookId !== book.bookId || binding.workspaceId !== workspaceId || binding.notePath !== targetPath(book, "note", this.paths.V3_ROOT)) {
      fail("conflict", "Book Note ownership changed");
    }
    if (book.annotations.some(annotation => annotation.projectionState === "pending") || book.tombstones?.some(tombstone => tombstone.status === "pending")) {
      fail("conflict", "Unfinished reading records protect this Book");
    }
    take(await checkBookRecordImportDuties(this.vault, context));
    take(await verifyNoRetainedBookWork(this.vault, [book.bookId], context));
  }
  private async prepare(request: AssetImportRequest, context: OperationContext, ignoreRoot?: string): Promise<Prepared> {
    stop(context);
    const marker = take(await this.dependencies.ready(context));
    const markerSha256 = await hash(take(await this.vault.read(this.paths.V3_MARKER, context)));
    const report = take(await verifySelectedBackup(this.vault, request.root, context));
    const { manifest } = report;
    if (manifest.profile !== "workspace" && manifest.profile !== "full") fail("unsupported", "Knowledge-only packages cannot import complete book assets");

    const selected: AssetImportMember[] = [];
    const inputs = new Map<SourceRole, Uint8Array>();
    const load = async (role: SourceRole, path: string, required: boolean): Promise<void> => {
      const file = manifest.files.find(candidate => candidate.path === path);
      if (!file) {
        if (required) fail("missing", "Selected book member is missing");
        return;
      }
      if (file.kind !== (role === "book" ? "workspace" : role)) fail("security-rejected", "Selected member role differs from manifest");
      const bytes = Uint8Array.from(take(await readSelectedBackup(this.vault, request.root, path, context)));
      if (bytes.length !== file.bytes || await hash(bytes) !== file.sha256) fail("stale", "Selected backup member changed");
      selected.push({ role, path, bytes: file.bytes, sha256: file.sha256 });
      inputs.set(role, bytes);
    };
    await load("marker", "workspace/workspace.json", true);
    await load("book", `workspace/books/${request.bookId}.json`, true);
    await load("state", `workspace/states/${request.bookId}.json`, true);
    const parsed = validateBookDocumentV3(json(inputs.get("book")!));
    if (!parsed.ok || parsed.value.bookId !== request.bookId || typeof this.paths.v3VaultPath(parsed.value.source.path) !== "string"
      || typeof this.paths.v3VaultPath(parsed.value.note.path) !== "string") fail("security-rejected", "Invalid selected BookDocument");
    const sourceBook = parsed.value;
    await load("note", sourceBook.note.path, false);
    if (manifest.profile === "full") await load("source", sourceBook.source.path, true);

    const reasons = await this.closure(sourceBook, inputs.get("note"), manifest.workspaceId);
    const book = structuredClone(sourceBook);
    book.revision = 0;
    let noteMode: AssetImportIntent["target"]["noteMode"] = "absent";
    const outputs = new Map<OutputRole, Uint8Array>();
    const sourceBytes = inputs.get("source");
    if (sourceBytes) outputs.set("source", sourceBytes);
    const noteBytes = inputs.get("note");
    if (noteBytes) {
      let outputNote = noteBytes;
      if (manifest.workspaceId !== marker.workspaceId) {
        const rebound = await rebindBookNoteWorkspaceV3(noteBytes, book.bookId, marker.workspaceId);
        if (!rebound.ok || rebound.value.historicalWorkspaceIds.some(workspaceId => workspaceId !== manifest.workspaceId)) {
          reasons.push("unsupported-backlink-rebind");
        } else outputNote = rebound.value.bytes;
      }
      outputs.set("note", outputNote);
      noteMode = "included";
    } else if (marker.schemaVersion === 3) {
      const sourceMarker = validateWorkspaceMarkerV3(json(inputs.get("marker")!));
      // A different Note of this identity is not proof of an originally empty slot.
      if (sourceMarker.ok && sourceMarker.value.schemaVersion !== 3 && permitsInitialNote(sourceBook)
        && !report.inventory.issues.some(issue => issue.rule === "orphan-note" && issue.bookId === book.bookId)) {
        outputs.set("note", createEmptyBookNoteV3(book.bookId, book.metadata.title));
        noteMode = "generated";
      } else reasons.push("source-note-absence-unproved");
    }
    // Even a reset must prove it addresses an undamaged source State for this Book.
    const sourceState = validateReadingStateV3(json(inputs.get("state")!));
    if (!sourceState.ok || sourceState.value.bookId !== book.bookId) fail("security-rejected", "Invalid selected ReadingState");
    const fromBackup = request.readingStatePolicy === "from-backup";
    outputs.set("state", fromBackup ? raw({ ...sourceState.value, revision: 0 })
      : raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: book.bookId, revision: 0 }));
    outputs.set("book", raw(book));
    reasons.push(...await this.closure(book, outputs.get("note"), marker.workspaceId));

    const descriptors: AssetImportOutput[] = [];
    for (const [role, bytes] of outputs) {
      descriptors.push({ role, targetPath: targetPath(book, role, this.paths.V3_ROOT), bytes: bytes.length, sha256: await hash(bytes) });
    }
    const intent: AssetImportIntent = {
      kind: "ob-ebook-asset-import-intent", schemaVersion: fromBackup ? 3 : isBackupSourceId(request.root) ? 2 : 1,
      operationId: "00000000-0000-0000-0000-000000000000", bookId: book.bookId,
      ...(fromBackup ? { readingStatePolicy: "from-backup" as const, savedPosition: sourceState.value.resume ? "available" as const : "not-saved" as const } : {}),
      source: { workspaceId: manifest.workspaceId, backupId: manifest.backupId, profile: manifest.profile, bookRevision: sourceBook.revision,
        manifestSha256: report.manifestSha256, ...(isBackupSourceId(request.root) ? { location: resolveBackupSource(request.root)!.location }
          : fromBackup ? { location: { kind: "vault-backup" as const, root: request.root } } : { packagePath: request.root }), members: selected },
      target: { workspaceId: marker.workspaceId, markerSha256, sourceMode: manifest.profile === "full" ? "included" : "missing", noteMode, outputs: descriptors },
    };
    const initial = !ignoreRoot ? await this.dependencies.store.readBook(book.bookId, context) : undefined;
    const local = initial?.ok ? validateBookDocumentV3(initial.value) : undefined;
    const targetBook = local?.ok && this.sameRegistration(local.value, book) ? local.value : book;
    const observation = await this.observe(intent, targetBook, context, ignoreRoot);
    if (targetBook !== book && JSON.stringify(targetBook) !== JSON.stringify(observation.localBook)) {
      fail("stale", "The registered Book changed during inspection");
    }
    const slot = (role: OutputRole) => observation.slots.find(candidate => candidate.path === targetPath(targetBook, role, this.paths.V3_ROOT));
    const sameBook = this.sameRegistration(observation.localBook, book);
    const original = slot("source"), sourceVacant = original?.bytes === null;
    const sourcePresent = sameBook && original?.bytes === targetBook.source.byteSize && original.sha256 === targetBook.source.sha256.toLowerCase();
    const existingOriginalMissing = sameBook && sourceVacant && !observation.problems.some(problem =>
      problem === "portable-target-collision" || problem === "ambiguous-target-listing") && await this.proveOriginalVacancy(targetBook, context);
    const sourceDescriptor = descriptors.find(descriptor => descriptor.role === "source");
    const matchedBackupSource = sourceDescriptor?.bytes === targetBook.source.byteSize && sourceDescriptor.sha256 === targetBook.source.sha256.toLowerCase();
    const noteOutput = descriptors.find(descriptor => descriptor.role === "note");
    const localState = observation.localState;
    const recordsDiffer = sameBook && !!localState && (!sameBookReadingRecords(targetBook, sourceBook)
      || !sameSavedReadingPosition(localState, sourceState.value)
      || !!noteOutput && (slot("note")?.bytes !== noteOutput.bytes || slot("note")?.sha256 !== noteOutput.sha256));
    const originalOperations = matchingOriginalOperations(observation.history, marker.workspaceId, book.bookId);
    let canReviewMissing = false, pendingReplacement = false, pendingRecordWork = false;

    if (!ignoreRoot && existingOriginalMissing && marker.schemaVersion === 3 && inputs.has("note") && localState
      && !reasons.length && !observation.problems.length && !observation.targetProblems.length
      && this.vault.captureBookRecordImportArtifacts && this.vault.activateExistingMarkdownIfUnchanged
      && this.vault.activateExistingReadingStateIfUnchanged && this.vault.activateExistingHighlightBookIfUnchanged) {
      const observed = await observeBookRecordImport(this.vault, book.bookId, context, true);
      pendingRecordWork = !observed.ok || !!observed.value && !observed.value.settled;
      const journal = observed.ok && observed.value && !observed.value.settled ? observed.value.evidence : undefined;
      pendingReplacement = journal?.version === 2 && journal.workspaceId === marker.workspaceId && journal.bookId === book.bookId
        && journal.archiveBookId === book.bookId && journal.manifestSha256 === report.manifestSha256 && journal.markerSha256 === markerSha256
        && journal.before.note !== null && journal.before.state !== null
        && !!bookRecordReplacementPrefix(journal, { note: slot("note")?.sha256, state: slot("state")?.sha256, book: slot("book")?.sha256 });
      const differsInReplaceableRecords = !sameReplaceableReadingState(localState, sourceState.value)
        || !sameJsonValue(targetBook.annotations, sourceBook.annotations) || !sameJsonValue(targetBook.bookmarks ?? [], sourceBook.bookmarks ?? [])
        || slot("note")?.sha256 !== noteOutput?.sha256;
      if (((!pendingRecordWork && differsInReplaceableRecords) || pendingReplacement) && slot("note")?.sha256) {
        const retained = await verifyNoRetainedBookWork(this.vault, [book.bookId], context);
        const bytes = await this.optional(targetPath(targetBook, "note", this.paths.V3_ROOT), context);
        if (!bytes || await hash(bytes) !== slot("note")?.sha256) fail("stale", "Target Note changed during inspection");
        // A matching replacement prefix can already have published its Note before Book.
        canReviewMissing = retained.ok && !targetBook.annotations.some(item => item.projectionState === "pending")
          && !targetBook.tombstones?.some(item => item.status === "pending")
          && (pendingReplacement || !(await this.closure(targetBook, bytes, marker.workspaceId)).length);
      }
    }

    const removed = !!targetBook.libraryMetadata?.removedFromLibraryAt;
    let action: ExistingAssetImportAction | undefined;
    if (!ignoreRoot && !reasons.length && sameBook && observation.stateValid && !observation.problems.length && !observation.targetProblems.length
      && marker.schemaVersion !== 1 && matchedBackupSource && (existingOriginalMissing || sourcePresent && removed)) {
      if (sourceVacant && !this.vault.restoreBookSourceIfAbsent || removed && !this.vault.captureLibraryRemovalActivation) {
        reasons.push("existing-book-placement-unavailable");
      } else {
        try {
          await this.verifyReuseDuties(targetBook, marker.workspaceId, context);
          action = sourceVacant ? removed ? "restore-source-and-return" : "restore-source" : "return-to-library";
        } catch (cause) {
          if (!(cause instanceof AssetFailure) || context.signal.aborted || !["unsupported", "conflict", "missing", "partial"].includes(cause.detail.code)) throw cause;
          reasons.push("existing-book-protected");
        }
      }
    }
    const oldMatch = this.complete(intent, book, observation, "existing");
    const covered = sameBook && observation.stateValid && (sourcePresent || existingOriginalMissing && manifest.profile === "workspace" && inputs.has("note"))
      && !recordsDiffer && !pendingRecordWork;
    const protectedHistory = observation.problems.includes("asset-import-protected");
    let status: AssetImportPlan["status"];
    if (action) status = "reuse";
    else if (!reasons.length && !observation.targetProblems.length && (covered || oldMatch && protectedHistory)) status = "existing";
    else if (!reasons.length && observation.slots.every(candidate => candidate.bytes === null) && !observation.problems.length) status = "new";
    else status = "candidate";
    const allReasons = status === "existing" ? (protectedHistory ? ["association-receipt-unconfirmed"] : []) : status !== "candidate" ? []
      : [...new Set([...reasons, ...observation.problems, ...((recordsDiffer || pendingReplacement) && (sourcePresent || existingOriginalMissing)
        ? ["reading-records-differ"] : observation.slots.some(candidate => candidate.bytes !== null) ? ["target-occupied-or-different"] : [])])];
    const canReview = !ignoreRoot && (canReviewMissing && (status === "candidate" || status === "reuse" && recordsDiffer)
      || status === "candidate" && sourcePresent && !observation.targetProblems.length
      && !originalOperations.some(operation => operation.responsibility === "pending") && (recordsDiffer || !observation.stateValid));
    const token = await hash(raw([request, intent.source, intent.target, observation.stable, observation.slots, status, allReasons, action,
      recordsDiffer, existingOriginalMissing, canReview]));
    const existingBookSha256 = action ? await hash(raw([intent.target.markerSha256, observation.slots])) : undefined;
    await this.sourceUnchanged(intent, context, request.root);
    if (existingOriginalMissing && !await this.proveOriginalVacancy(targetBook, context)) fail("stale", "The registered EPUB slot changed during inspection");
    stop(context);
    return { plan: { ...request, ...(canReview ? { canReviewReadingRecords: true as const } : {}),
      ...(action ? { existingBookAction: action, existingBookSha256 } : {}), ...(recordsDiffer ? { readingRecordsDiffer: true as const } : {}),
      ...(existingOriginalMissing ? { existingOriginalMissing: true as const } : {}), ...(originalOperations.length ? { originalOperations } : {}),
      ...(fromBackup ? { savedPosition: sourceState.value.resume ? "available" as const : "not-saved" as const } : {}),
      manifestSha256: report.manifestSha256, status, token, sourceMissing: intent.target.sourceMode === "missing", association: "unproven", reasons: allReasons },
      intent, outputs, book: targetBook, observation, markerVersion: marker.schemaVersion };
  }
  private async proveOriginalVacancy(book: BookDocumentV3, context: OperationContext): Promise<boolean> {
    const inspected = await inspectBookSourceSlot(this.vault, targetPath(book, "source", this.paths.V3_ROOT), context);
    if (!inspected.ok) {
      if (inspected.error.code === "conflict" || inspected.error.code === "security-rejected") return false;
      take(inspected);
    }
    return inspected.ok && inspected.value === "absent";
  }

  private complete(intent: AssetImportIntent, book: BookDocumentV3, observation: Observation, purpose: "existing" | "settle"): boolean {
    const match = (role: OutputRole) => {
      const output = intent.target.outputs.find(candidate => candidate.role === role);
      const slot = observation.slots.find(candidate => candidate.path === targetPath(book, role, this.paths.V3_ROOT));
      if (output) return !!slot && slot.bytes === output.bytes && slot.sha256 === output.sha256;
      if (slot?.bytes === null) return true;
      // Omitting a source in a records-only package cannot require removing a verified original.
      return purpose === "existing" && role === "source" && !!slot
        && slot.bytes === book.source.byteSize && slot.sha256 === book.source.sha256.toLowerCase();
    };
    const original = intent.source.members.find(member => member.role === "book")!;
    const currentBook = observation.slots.find(slot => slot.path === targetPath(book, "book", this.paths.V3_ROOT));
    const bookMatches = match("book") || (intent.source.workspaceId === intent.target.workspaceId
      && currentBook?.bytes === original.bytes && currentBook.sha256 === original.sha256);
    return !!observation.localBook && observation.stateValid && bookMatches && match("note") && match("source")
      && observation.slots.some(slot => slot.path === targetPath(book, "state", this.paths.V3_ROOT) && slot.bytes !== null);
  }

  private async sourceUnchanged(intent: AssetImportIntent, context: OperationContext, root: string): Promise<void> {
    const manifest = take(await readSelectedBackup(this.vault, root, "backup-manifest.json", context));
    if (await hash(manifest) !== intent.source.manifestSha256) fail("stale", "Backup manifest changed");
    for (const member of intent.source.members) {
      const bytes = take(await readSelectedBackup(this.vault, root, member.path, context));
      if (bytes.length !== member.bytes || await hash(bytes) !== member.sha256) fail("stale", "Selected source assets changed");
    }
  }

  async inspect(input: AssetImportRequest, context: OperationContext): Promise<Result<AssetImportPlan>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const request = captureAssetImportRequest(input);
    if (!request || context.bookId !== undefined && context.bookId !== request.bookId) {
      return errorResult(context.operationId, securityRejected("Invalid asset import request scope"));
    }
    const bookId = request.bookId, scoped = { ...context, bookId };
    const inspection = ++this.inspectionRequest;
    this.confirmations.delete(bookId);
    this.pendingInspections.set(bookId, inspection);
    try {
      const prepared = await this.prepare(request, scoped);
      const token = await hash(raw([prepared.plan.token, [...crypto.getRandomValues(new Uint8Array(32))]]));
      stop(scoped);
      if (this.pendingInspections.get(bookId) !== inspection) fail("stale", "A newer book inspection replaced this confirmation");
      this.confirmations.set(bookId, { root: request.root, token, fingerprint: prepared.plan.token });
      return okResult(scoped.operationId, { ...prepared.plan, token });
    } catch (cause) { return errorResult(scoped.operationId, failure(cause)); }
    finally { if (this.pendingInspections.get(bookId) === inspection) this.pendingInspections.delete(bookId); }
  }

  private async ownLayout(area: AssetImportArtifactReader, prepared: Prepared, activated: Set<OutputRole>, intentRaw: Uint8Array, context: OperationContext): Promise<void> {
    const { candidateDirectory, path } = area;
    const storedIntent = take(await area.read("intent", context));
    if (!bytesEqual(storedIntent, intentRaw)) fail("conflict", "Asset import intent changed");
    const rootMembers = take(await area.listRoot(context));
    if (rootMembers.length !== 2 || !rootMembers.some(entry => entry.path === path("intent") && entry.kind === "file")
      || !rootMembers.some(entry => entry.path === candidateDirectory && entry.kind === "folder")) fail("conflict", "Unexpected asset import root members");
    const candidates = take(await area.listCandidates(context));
    const expected = [...prepared.outputs.keys()].filter(role => !activated.has(role)).map(role => path(role));
    if (candidates.length !== expected.length || new Set(candidates.map(entry => entry.path)).size !== candidates.length
      || candidates.some(entry => entry.kind !== "file" || !expected.includes(entry.path))) fail("conflict", "Asset import candidate set changed");
  }

  private async progress(area: AssetImportArtifactReader, prepared: Prepared, activated: Set<OutputRole>, intentRaw: Uint8Array, context: OperationContext): Promise<void> {
    await this.ownLayout(area, prepared, activated, intentRaw, context);
    await this.sourceUnchanged(prepared.intent, context, prepared.plan.root);
    const observation = await this.observe(prepared.intent, prepared.book, context, area.root);
    if (observation.stable !== prepared.observation.stable || observation.problems.length) fail("conflict", "Asset import ownership or interruption evidence changed");
    for (const slot of observation.slots) {
      const output = prepared.intent.target.outputs.find(candidate => candidate.targetPath === slot.path);
      if (output && activated.has(output.role)) {
        if (slot.bytes !== output.bytes || slot.sha256 !== output.sha256) fail("conflict", "Activated asset changed");
      } else if (slot.bytes !== null) fail("conflict", "Asset import destination appeared");
    }
  }
  private async continuationState(request: AssetImportContinuationRequest, context: OperationContext): Promise<ContinuationState> {
    stop(context);
    const root = request.operationRoot;
    const area = take(this.artifacts.openRead(root, context));
    const { candidateDirectory, path } = area;
    const intentRaw = take(await area.read("intent", context));
    const intent = decodeAssetImportIntent(intentRaw);
    if (!intent || intent.bookId !== request.bookId || intent.operationId !== assetImportIdentity(root)) {
      fail("conflict", "Selected original import intent is unknown or mismatched");
    }
    const history = await this.history(context, root);
    if (history.problems.length !== 0) fail("conflict", "Unknown asset-import responsibility must be retained");

    const rootEntries = take(await area.listRoot(context));
    const intentPath = path("intent"), resultPath = path("result");
    const rootNames = new Set<string>();
    for (const member of rootEntries) {
      if (rootNames.has(member.path) || (member.kind === "folder" ? member.path !== candidateDirectory
        : member.kind !== "file" || member.path !== intentPath && member.path !== resultPath)) fail("conflict", "Unknown selected import member");
      rootNames.add(member.path);
    }
    const approved = intent.target.outputs;
    if (rootNames.has(candidateDirectory)) {
      const candidateEntries = take(await area.listCandidates(context));
      const names = new Set<string>();
      for (const member of candidateEntries) {
        if (names.has(member.path) || member.kind !== "file" || !approved.some(output => member.path === path(output.role))) {
          fail("conflict", "Unknown selected candidate member");
        }
        names.add(member.path);
      }
    }
    const resultRaw = take(await area.readOptional("result", context));
    const result = resultRaw && decodeAssetImportResult(resultRaw);
    if (resultRaw && (!result || result.operationId !== intent.operationId || result.bookId !== intent.bookId
      || result.intentSha256 !== await hash(intentRaw) || result.outcome !== "published")) {
      fail("conflict", "Original import is closed or its result is unproved");
    }
    if (intent.schemaVersion !== 3) {
      const resetState = raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: intent.bookId, revision: 0 });
      const stateSpec = approved.find(output => output.role === "state")!;
      if (stateSpec.bytes !== resetState.length || stateSpec.sha256 !== await hash(resetState)) {
        fail("conflict", "Legacy intent does not describe its original reset policy");
      }
    }

    const outputs = new Map<OutputRole, Uint8Array>();
    const missing: OutputRole[] = [], slots: unknown[] = [];
    let prefix = 0, candidateSeen = false, missingSeen = false;
    const formalBook = await this.optional(approved.find(output => output.role === "book")!.targetPath, context);
    for (const spec of approved) {
      const role = spec.role;
      const candidate = take(await area.readOptional(role, context));
      const formal = await this.optional(spec.targetPath, context);
      if (candidate && formal) fail("conflict", "Original role exists in both candidate and canonical slots");
      const bytes = candidate ?? formal;
      if (bytes && (bytes.length !== spec.bytes || await hash(bytes) !== spec.sha256)) {
        let validFormalStateForExistingBook = false;
        // Current progress can remain authoritative only after an exact formal Book exists.
        if (role === "state" && formal && formalBook) {
          try {
            const checkedState = validateReadingStateV3(json(formal));
            validFormalStateForExistingBook = checkedState.ok && checkedState.value.bookId === intent.bookId;
          } catch { /* Invalid progress stays protected. */ }
        }
        if (!validFormalStateForExistingBook) fail("conflict", "Original selected role bytes changed");
      }
      slots.push([role, candidate ? await hash(candidate) : null, formal ? await hash(formal) : null]);
      if (formal) {
        if (candidateSeen || missingSeen) fail("conflict", "Canonical roles are not a reachable publication prefix");
        ++prefix;
      } else {
        candidateSeen = true;
        if (!candidate) {
          missingSeen = true;
          missing.push(role);
        } else if (missingSeen) fail("conflict", "Candidate preparation is not a reachable prefix");
      }
      if (bytes) outputs.set(role, bytes);
    }
    if (missing.length && prefix) fail("conflict", "A dispatched publication has missing original candidates");
    if (result && prefix !== approved.length) fail("conflict", "Published result does not match a completed original operation");

    let book: BookDocumentV3 | undefined;
    const originalBookBytes = outputs.get("book");
    if (originalBookBytes) {
      const checkedBook = validateBookDocumentV3(json(originalBookBytes));
      if (!checkedBook.ok || checkedBook.value.bookId !== intent.bookId || checkedBook.value.revision !== 0) {
        fail("conflict", "Original candidate book is invalid or not a local revision0 publication");
      }
      book = checkedBook.value;
    }
    if (missing.length && request.sourceRoot) {
      const prepared = await this.prepare({ root: request.sourceRoot, bookId: request.bookId,
        readingStatePolicy: intent.schemaVersion === 3 ? "from-backup" : "reset" }, context, root);
      if (prepared.intent.source.manifestSha256 !== intent.source.manifestSha256
        || JSON.stringify(prepared.intent.source.members) !== JSON.stringify(intent.source.members)
        || JSON.stringify(prepared.intent.target) !== JSON.stringify(intent.target)) {
        fail("stale", "Fresh source does not reproduce the original manifest and fixed outputs");
      }
      book = prepared.book;
      for (const role of missing) outputs.set(role, prepared.outputs.get(role)!);
    }

    let observation: Observation | undefined;
    if (book) {
      const confirmedBook = book;
      for (const output of approved) {
        if (output.targetPath !== targetPath(confirmedBook, output.role, this.paths.V3_ROOT)) fail("conflict", "Original book paths differ from the fixed outputs");
      }
      if (intent.target.noteMode === "generated") {
        const expectedNote = createEmptyBookNoteV3(book.bookId, book.metadata.title);
        const noteSpec = approved.find(output => output.role === "note")!;
        if (!permitsInitialNote(book) || noteSpec.bytes !== expectedNote.length || noteSpec.sha256 !== await hash(expectedNote)) {
          fail("conflict", "Original generated note is not the fixed initial Markdown for this book");
        }
      }
      const closure = await this.closure(book, outputs.get("note"), intent.target.workspaceId);
      if (closure.length && !missing.includes("note")) fail("conflict", "Original book relationships are not closed");
      observation = await this.observe(intent, book, context, root);
      if (observation.problems.length || observation.targetProblems.length) fail("conflict", "Original import target has another unresolved responsibility");
      for (const role of outputRoles.filter(role => !approved.some(output => output.role === role))) {
        const expectedPath = targetPath(confirmedBook, role, this.paths.V3_ROOT);
        if (observation.slots.find(slot => slot.path === expectedPath)?.bytes !== null) fail("conflict", "An omitted original role is occupied");
      }
      if (prefix === approved.length && !this.complete(intent, book, observation, "settle")) {
        fail("conflict", "Completed original assets cannot be independently confirmed");
      }
    } else {
      const ready = take(await this.dependencies.ready(context));
      if (ready.schemaVersion === 1 || ready.workspaceId !== intent.target.workspaceId
        || await hash(take(await this.vault.read(this.paths.V3_MARKER, context))) !== intent.target.markerSha256) fail("stale", "Original workspace changed");
    }

    const savedPosition = intent.schemaVersion === 3 ? intent.savedPosition : undefined;
    const stateBytes = outputs.get("state");
    if (stateBytes) {
      const checkedState = validateReadingStateV3(json(stateBytes));
      if (!checkedState.ok || checkedState.value.bookId !== intent.bookId || prefix < approved.length && checkedState.value.revision !== 0) {
        fail("conflict", "Original reading state is invalid or not a local revision0 publication");
      }
      const stateSpec = approved.find(output => output.role === "state")!;
      if (intent.schemaVersion === 3 && await hash(stateBytes) === stateSpec.sha256) {
        const actualSavedPosition = checkedState.value.resume ? "available" : "not-saved";
        if (savedPosition !== actualSavedPosition) fail("conflict", "Original saved-position fact differs from its fixed state output");
      }
    }
    if (!bytesEqual(take(await area.read("intent", context)), intentRaw)) fail("stale", "Original intent changed during preview");
    const fingerprint = await hash(raw([
      await hash(intentRaw), resultRaw ? await hash(resultRaw) : null, slots, observation?.stable ?? null, observation?.slots ?? null,
    ]));
    stop(context);
    return { intent, intentRaw, ...(result ? { result } : {}), book, observation, outputs, prefix, missing, fingerprint,
      ...(savedPosition ? { savedPosition } : {}) };
  }

  async previewContinuation(input: AssetImportContinuationRequest, context: OperationContext): Promise<Result<AssetImportContinuationPreview>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const request = captureAssetImportContinuationRequest(input);
    if (!request || context.bookId !== undefined && context.bookId !== request.bookId) {
      return errorResult(context.operationId, securityRejected("Invalid original import preview scope"));
    }
    const scoped = { ...context, bookId: request.bookId };
    this.continuations.get(request.bookId)?.selection.release();
    this.continuations.delete(request.bookId);
    const inspection = ++this.continuationInspection;
    this.continuationInspections.set(request.bookId, inspection);
    let selection: ContinuationSelection | undefined;
    try {
      const initial = await this.continuationState(request, scoped);
      const approved = initial.intent.target.outputs;
      selection = take(await this.artifacts.captureContinuation({
        operationRoot: request.operationRoot,
        bookId: request.bookId,
        outputs: approved.map(({ role, targetPath: outputPath }) => ({ role, targetPath: outputPath })),
        vacantPaths: initial.book ? outputRoles.filter(role => !approved.some(output => output.role === role))
          .map(role => targetPath(initial.book!, role, this.paths.V3_ROOT)) : [],
      }, scoped));
      const state = await this.continuationState(request, scoped);
      take(await selection.verify(scoped));
      if (initial.fingerprint !== state.fingerprint || this.continuationInspections.get(request.bookId) !== inspection) {
        fail("stale", "Original operation changed during preview");
      }
      const sourceRequired = state.missing.length > 0 && (!request.sourceRoot || !state.book);
      const outputs = state.intent.target.outputs;
      const preview: AssetImportContinuationPreview = {
        operationRoot: request.operationRoot, bookId: request.bookId, previewId: crypto.randomUUID(),
        readingStatePolicy: state.intent.schemaVersion === 3 ? "from-backup" : "reset",
        status: sourceRequired ? "source-required" : state.prefix === outputs.length ? "settle" : "continue",
        publishedRoles: outputs.slice(0, state.prefix).map(output => output.role),
        remainingRoles: outputs.slice(state.prefix).map(output => output.role),
        sourceMissing: state.intent.target.sourceMode === "missing",
        ...(state.savedPosition ? { savedPosition: state.savedPosition } : {}),
      };
      if (!sourceRequired) {
        this.continuations.set(request.bookId, { request, preview, state, selection });
        selection = undefined;
      }
      return okResult(scoped.operationId, preview);
    } catch (cause) { return errorResult(scoped.operationId, failure(cause)); }
    finally {
      selection?.release();
      if (this.continuationInspections.get(request.bookId) === inspection) this.continuationInspections.delete(request.bookId);
    }
  }

  async continueOriginal(input: AssetImportContinuationCommitRequest, context: OperationContext, settleOnly = false): Promise<Result<AssetImportOutcome>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const request = captureAssetImportContinuationCommitRequest(input);
    if (!request || context.bookId !== undefined && context.bookId !== request.bookId) {
      return errorResult(context.operationId, securityRejected("Invalid original import confirmation scope"));
    }
    const scoped = { ...context, bookId: request.bookId };
    const selected = this.continuations.get(request.bookId);
    if (!selected || selected.preview.previewId !== request.previewId || selected.request.operationRoot !== request.operationRoot) {
      return errorResult(scoped.operationId, createDomainError("stale", { message: "Preview and confirm this original import again" }));
    }
    // Only the exact original lease is consumed before waiting on the host.
    this.continuations.delete(request.bookId);
    const verification = { ...scoped, signal: new AbortController().signal }, root = request.operationRoot;
    let dispatched = false, verifyDispatch: ContinuationSelection["verify"] | undefined;
    try {
      const publication = take(selected.selection.resume(scoped));
      verifyDispatch = publication.verify;
      take(await publication.verify(scoped));
      let state = await this.continuationState(selected.request, scoped);
      if (state.fingerprint !== selected.state.fingerprint) fail("stale", "Original operation changed since confirmation");
      if (settleOnly && state.prefix !== state.intent.target.outputs.length) fail("conflict", "Settlement cannot publish remaining original roles");
      const stableObservation = state.observation?.stable;
      const confirmedState = state.outputs.get("state")!;
      const check = async (signalContext: OperationContext) => {
        take(await publication.verify(signalContext));
        const latest = await this.continuationState(selected.request, signalContext);
        if (!bytesEqual(latest.intentRaw, selected.state.intentRaw) || latest.observation?.stable !== stableObservation) {
          fail("conflict", "Original publication dependencies changed");
        }
        const currentState = latest.outputs.get("state");
        if (!currentState || !bytesEqual(currentState, confirmedState)) {
          fail("stale", "Current reading progress changed; obtain a fresh original import preview");
        }
        return latest;
      };

      if (state.missing.length) {
        if (!selected.request.sourceRoot || !state.book) fail("missing", "Select the matching original source to finish preparation");
        stop(scoped);
        dispatched = true;
        take(await publication.ensureCandidate());
        for (const role of state.missing) {
          await check(scoped);
          stop(scoped);
          const bytes = state.outputs.get(role)!;
          dispatched = true;
          take(await publication.createCandidate(role, bytes, verification));
        }
        state = await check(scoped);
      }
      if (state.book && state.prefix < state.intent.target.outputs.length && take(await this.dependencies.ready(scoped)).schemaVersion === 2) {
        dispatched = true;
        await this.reserveOwnership(state.book, scoped);
      }
      const approved = state.intent.target.outputs;
      for (const output of approved.slice(state.prefix)) {
        const current = await check(scoped);
        if (current.missing.length || current.prefix !== approved.findIndex(member => member.role === output.role)) {
          fail("conflict", "Original publication prefix changed");
        }
        stop(scoped);
        dispatched = true;
        const moved = await publication.transfer(output.role);
        if (!moved.ok) {
          await publication.verify(verification);
          throw new AssetFailure(moved.error);
        }
        await check(verification);
      }
      const completed = await check(verification);
      if (completed.prefix !== completed.intent.target.outputs.length) fail("conflict", "Original publication remains incomplete");
      const receiptBytes = completed.result ? undefined : await resultBytes(completed.intent, completed.intentRaw, "published");
      if (receiptBytes) dispatched = true;
      const settled = take(await publication.settlePublished(receiptBytes, observeCompletedAssetImport, verification));
      const reasons = [
        ...(!settled.confirmed ? ["association-receipt-unconfirmed"] : []),
        ...(settled.cleanup?.status === "retained" ? ["process-cleanup-retained"] : []),
      ];
      return okResult(scoped.operationId, {
        kind: "asset-import", bookId: request.bookId, status: "published", readingStatePolicy: selected.preview.readingStatePolicy,
        ...(selected.preview.savedPosition ? { savedPosition: selected.preview.savedPosition } : {}),
        sourceMissing: completed.intent.target.sourceMode === "missing", association: settled.confirmed ? "proven" : "unproven", reasons,
        operationRoot: root, ...(!settled.confirmed ? { receiptPending: true as const } : {}), ...(settled.cleanup ? { cleanup: settled.cleanup } : {}),
      });
    } catch (cause) {
      if (!dispatched) return errorResult(scoped.operationId, failure(cause));
      await verifyDispatch?.(verification);
      return errorResult(scoped.operationId, createDomainError("partial", { message: "Original import stopped; obtain a fresh preview before continuing",
        userAction: "resolve", cause: { kind: "asset-import-interrupted", bookId: request.bookId, operationRoot: root, error: failure(cause) } }));
    } finally { selected.selection.release(); }
  }

  private async importExisting(prepared: Prepared, context: OperationContext, reuse?: AssetImportReuse): Promise<AssetImportOutcome> {
    const { plan, intent, book, observation } = prepared;
    const action = plan.existingBookAction!, source = prepared.outputs.get("source");
    if (!source || !reuse) fail("unsupported", "Confirmed existing-book import is unavailable");
    const sourcePath = targetPath(book, "source", this.paths.V3_ROOT);
    const guard: Parameters<AssetImportReuse>[0]["guard"] = async (operation, sourcePhase) => {
      try {
        // The placement port independently proves vacancy or exact installed bytes; the shelf effect must recheck the backup.
        if (sourcePhase !== "placement") await this.sourceUnchanged(intent, operation, plan.root);
        await this.verifyReuseDuties(book, intent.target.workspaceId, operation);
        const current = await this.observe(intent, book, operation);
        if (current.problems.length || current.targetProblems.length || current.stable !== observation.stable
          || current.slots.some((slot, index) => sourcePhase && slot.path === sourcePath
            ? !(sourcePhase === "placement" && slot.bytes === null || slot.bytes === book.source.byteSize && slot.sha256 === book.source.sha256.toLowerCase())
            : JSON.stringify(slot) !== JSON.stringify(observation.slots[index]))) fail("stale", "The confirmed existing-book assets changed");
        stop(operation);
        return okResult(operation.operationId, undefined);
      } catch (cause) { return errorResult(operation.operationId, failure(cause)); }
    };
    const result = take(await reuse({ workspaceId: intent.target.workspaceId, markerSha256: intent.target.markerSha256, book, action, source, guard }, context));
    return { kind: "asset-import", bookId: book.bookId, status: "published", sourceMissing: false, association: "proven", reasons: [],
      ...capturedPolicy(plan), ...(plan.savedPosition ? { savedPosition: plan.savedPosition } : {}), existingBookAction: action,
      ...(plan.readingRecordsDiffer ? { readingRecordsDiffer: true } : {}), ...result };
  }

  async import(input: AssetImportCommitRequest, context: OperationContext, reuse?: AssetImportReuse): Promise<Result<AssetImportOutcome>> {
    const contextError = operationContextError(context);
    if (contextError) return errorResult(context?.operationId, contextError);
    const request = captureAssetImportCommitRequest(input);
    if (!request || (context.bookId !== undefined && context.bookId !== request.bookId)) {
      return errorResult(context.operationId, securityRejected("Invalid asset import confirmation scope"));
    }
    const { root, bookId } = request;
    const scopedContext = { ...context, bookId };
    const authorization = this.confirmations.get(bookId);
    if (!authorization || authorization.root !== root || authorization.token !== request.token) {
      return errorResult(scopedContext.operationId, createDomainError("stale", { message: "Inspect and confirm this book import again" }));
    }
    this.confirmations.delete(bookId);
    const verificationContext = { ...scopedContext, signal: new AbortController().signal };

    let prepared: Prepared | undefined, publication: ActivePublication | undefined, intentRaw: Uint8Array | undefined;
    let intentVerified = false, canonicalDispatched = false;
    try {
      prepared = await this.prepare({ root, bookId, ...capturedPolicy(request) }, scopedContext);
      const { plan, intent } = prepared;
      if (plan.token !== authorization.fingerprint) fail("stale", "Asset import confirmation changed; inspect again");
      if (plan.status === "reuse") return okResult(scopedContext.operationId, await this.importExisting(prepared, scopedContext, reuse));
      if (plan.status !== "new") {
        return okResult(scopedContext.operationId, { kind: "asset-import", bookId, ...capturedPolicy(request),
          ...(plan.savedPosition ? { savedPosition: plan.savedPosition } : {}),
          ...(plan.originalOperations ? { originalOperations: plan.originalOperations } : {}),
          status: plan.status, sourceMissing: plan.sourceMissing, association: plan.association, reasons: plan.reasons,
          ...(plan.reasons.includes("association-receipt-unconfirmed") ? { receiptPending: true as const } : {}) });
      }
      if (prepared.markerVersion === 1) {
        const store = this.dependencies.store;
        const promote = store.promoteLegacyOwnershipForWrite?.bind(store);
        if (!promote) fail("unsupported", "Asset import requires formal BookNotes ownership");
        take(await promote(scopedContext, intent.target.markerSha256));
        // The ownership upgrade changes the exact marker bound to the consumed lease.
        fail("stale", "Workspace ownership was upgraded; inspect and confirm this book import again");
      }

      const intentOperationId = crypto.randomUUID().toLowerCase();
      intent.operationId = intentOperationId;
      intentRaw = encodeAssetImportIntent(intent);
      publication = take(await this.artifacts.openNew(intentOperationId, intent.target.outputs, scopedContext));
      const operationRoot = publication.root;
      take(await publication.initialize(intentRaw));
      intentVerified = true;
      take(await publication.ensureCandidate());
      for (const [role, bytes] of prepared.outputs) {
        take(await publication.createCandidate(role, bytes));
      }
      if (take(await this.dependencies.ready(scopedContext)).schemaVersion === 2) {
        canonicalDispatched = true;
        await this.reserveOwnership(prepared.book, scopedContext);
      }

      const activated = new Set<OutputRole>();
      for (const output of intent.target.outputs) {
        await this.progress(publication, prepared, activated, intentRaw, scopedContext);
        if (output.role === "book") {
          const verifiedBackup = take(await verifySelectedBackup(this.vault, root, scopedContext));
          if (verifiedBackup.manifestSha256 !== intent.source.manifestSha256) fail("stale", "Backup changed before book publication");
          // The backup read yields to the host; recheck the publication scope afterwards.
          await this.progress(publication, prepared, activated, intentRaw, scopedContext);
        }
        const candidateBytes = take(await publication.read(output.role, scopedContext));
        if (!bytesEqual(candidateBytes, prepared.outputs.get(output.role)!)) fail("conflict", "Asset candidate changed before activation");
        stop(scopedContext);
        canonicalDispatched = true;
        // Matching bytes cannot convert a failed dispatch into an applied role.
        take(await publication.transfer(output.role));
        activated.add(output.role);
        await this.progress(publication, prepared, activated, intentRaw, verificationContext);
      }
      const { confirmed, cleanup } = await publication.settlePublished(
        await resultBytes(intent, intentRaw, "published"), observeCompletedAssetImport, verificationContext,
      );
      const reasons = [
        ...(!confirmed ? ["association-receipt-unconfirmed"] : []),
        ...(cleanup?.status === "retained" ? ["process-cleanup-retained"] : []),
      ];
      return okResult(scopedContext.operationId, { kind: "asset-import", bookId, status: "published", sourceMissing: plan.sourceMissing,
        ...capturedPolicy(request), ...(plan.savedPosition ? { savedPosition: plan.savedPosition } : {}),
        association: confirmed ? "proven" : "unproven", reasons, operationRoot,
        ...(cleanup ? { cleanup } : {}), ...(!confirmed ? { receiptPending: true as const } : {}) });
    } catch (cause) {
      if (!publication) return errorResult(scopedContext.operationId, failure(cause));
      // Only the earlier reset protocol can close an unused attempt without a publication.
      const settledUnpublished = prepared && intentRaw && intentVerified && !canonicalDispatched && prepared.intent.schemaVersion !== 3
        ? await publication.settleUnpublished(await resultBytes(prepared.intent, intentRaw, "not-published"), verificationContext) : false;
      return errorResult(scopedContext.operationId, createDomainError("partial", { message: "Asset import stopped; inspect current assets without replaying this operation",
        userAction: "resolve", cause: { kind: "asset-import-interrupted", bookId, operationRoot: publication.root, canonicalDispatched,
          pendingIntent: intentVerified && !settledUnpublished, error: failure(cause) } }));
    } finally {
      publication?.release();
    }
  }
}
async function resultBytes(intent: AssetImportIntent, intentRaw: Uint8Array, outcome: AssetImportResult["outcome"]): Promise<Uint8Array> {
  return encodeAssetImportResult({
    kind: "ob-ebook-asset-import-result", schemaVersion: 1, operationId: intent.operationId, bookId: intent.bookId,
    intentSha256: await hash(intentRaw), outcome, observedAt: new Date().toISOString(),
  });
}

function targetPath(book: BookDocumentV3, role: OutputRole, root = V3_ROOT): string {
  if (role === "source") return `${root}/${book.source.path}`;
  if (role === "note") return `${root}/${book.note.path}`;
  return `${root}/workspace/${role === "book" ? "books" : "states"}/${book.bookId}.json`;
}

/** A selected direct source has no native Vault note file. Return verified read-only text. */
export async function readAssetImportSourceNote(vault: VaultAdapter, input: AssetImportRequest & { manifestSha256: string },
  context: OperationContext): Promise<Result<{ kind: "backup-note-preview"; markdown: string; sha256: string }>> {
  const contextError = operationContextError(context);
  if (contextError) return errorResult(context?.operationId, contextError);
  try {
    const fields = object(input, ["root", "bookId", "manifestSha256"]);
    const request = fields && captureAssetImportRequest({ root: fields.root, bookId: fields.bookId });
    if (!fields || !sha(fields.manifestSha256) || !request || !isBackupSourceId(request.root)
      || context.bookId !== undefined && context.bookId !== request.bookId) fail("security-rejected", "Invalid source note request");
    const { manifest, manifestSha256 } = take(await verifySelectedBackup(vault, request.root, context));
    if (manifest.profile === "knowledge" || manifestSha256 !== fields.manifestSha256) fail("stale", "Selected backup changed");
    const memberPathForBook = `workspace/books/${request.bookId}.json`;
    const member = manifest.files.find(file => file.kind === "workspace" && file.path === memberPathForBook);
    if (!member) fail("missing", "Selected book is missing");
    const book = await packageBook(vault, request.root, member, context);
    const note = manifest.files.find(file => file.kind === "note" && file.path === book.note.path);
    if (!note) fail("missing", "Selected book has no saved Markdown note");
    const bytes = take(await readSelectedBackup(vault, request.root, note.path, context));
    const identity = inspectBookNoteIdentityV3(bytes);
    if (!identity.ok || identity.value.bookId !== request.bookId || bytes.length !== note.bytes || await hash(bytes) !== note.sha256) {
      fail("stale", "Selected source note changed");
    }
    const manifestBytes = take(await readSelectedBackup(vault, request.root, "backup-manifest.json", context));
    if (await hash(manifestBytes) !== manifestSha256) fail("stale", "Selected manifest changed");
    stop(context);
    return okResult(context.operationId, { kind: "backup-note-preview", markdown: decoder.decode(bytes), sha256: note.sha256 });
  } catch (cause) { return errorResult(context.operationId, failure(cause)); }
}
