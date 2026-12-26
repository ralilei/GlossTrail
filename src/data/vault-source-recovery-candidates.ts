import { isSafeRelativePath } from "./contracts";
import { matchesBookSource } from "./source-bytes";
import { artifactRootForPath, internalArtifactNamespace, isBackupRoot, isInternalArtifactRoot, isV3ManagedPath, portableSourcePathKey } from "./v3-paths";
import { isSupportedBookFilePath } from "../not-imported-scan";

export interface VaultSourceRecoveryCandidate { readonly path: string; readonly byteSize: number; readonly sha256: string }
export interface VaultSourceRecoveryBook { readonly source: { readonly path: string; readonly byteSize: number; readonly sha256: string } }
export interface VaultSourceRecoveryFile {
  readonly path: string;
  readonly stat?: { readonly size?: number; readonly ctime?: number; readonly mtime?: number };
}
export interface VaultSourceRecoveryVault<TFile extends VaultSourceRecoveryFile = VaultSourceRecoveryFile> {
  readonly configDir?: string;
  getFiles(): readonly TFile[];
  getAbstractFileByPath(path: string): unknown;
  readBinary(file: TFile): Promise<ArrayBuffer | ArrayBufferView>;
}
export interface VaultSourceRecoveryRequest<TFile extends VaultSourceRecoveryFile = VaultSourceRecoveryFile> {
  readonly vault: VaultSourceRecoveryVault<TFile>;
  readonly workspaceRoot: string;
  readonly books: readonly VaultSourceRecoveryBook[];
  readonly expectedSource: { readonly byteSize: number; readonly sha256: string };
  readonly isCurrent: () => boolean;
}

type CandidateStamp = Readonly<{ path: string; size: number; ctime: number; mtime: number }>;
type CandidateTarget<TFile extends VaultSourceRecoveryFile> = Readonly<{ file: TFile; stamp: CandidateStamp }>;
export const VAULT_SOURCE_CANDIDATES_UNVERIFIED = "Could not verify Vault EPUB candidates.";
export const VAULT_SOURCE_CANDIDATE_CHANGED = "The Vault EPUB changed. Search again before restoring it.";

function failClosed(): never { throw new Error(VAULT_SOURCE_CANDIDATES_UNVERIFIED); }
function changed(): never { throw new Error(VAULT_SOURCE_CANDIDATE_CHANGED); }
function assertRequest(request: VaultSourceRecoveryRequest): void {
  if (!request || !request.vault || typeof request.vault.getFiles !== "function"
    || typeof request.vault.getAbstractFileByPath !== "function" || typeof request.vault.readBinary !== "function"
    || !isSafeRelativePath(request.workspaceRoot) || request.workspaceRoot.includes(":") || !Array.isArray(request.books)
    || !request.expectedSource || !Number.isSafeInteger(request.expectedSource.byteSize) || request.expectedSource.byteSize <= 0
    || typeof request.expectedSource.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(request.expectedSource.sha256)
    || typeof request.isCurrent !== "function") failClosed();
}
function assertCurrent(request: VaultSourceRecoveryRequest): void {
  try { if (request.isCurrent()) return; } catch { /* An unreadable owner cannot continue a scan. */ }
  const error = new Error("Vault source recovery is no longer current."); error.name = "AbortError";
  throw error;
}

function registeredPathKeys(request: VaultSourceRecoveryRequest): Set<string> {
  const keys = new Set<string>();
  for (const book of request.books) {
    const path = book?.source?.path;
    if (!isSafeRelativePath(path) || !/^library\/[^/:]+\.epub$/i.test(path)) failClosed();
    keys.add(portableSourcePathKey(`${request.workspaceRoot}/${path}`));
  }
  return keys;
}
function hasPathSequence(parts: readonly string[], sequence: readonly string[]): boolean {
  return sequence.length > 0 && parts.some((_, offset) => sequence.every((key, index) => parts[offset + index] === key));
}
function isWithin(path: string, root: string): boolean {
  const pathKey = portableSourcePathKey(path), rootKey = portableSourcePathKey(root);
  return pathKey === rootKey || pathKey.startsWith(`${rootKey}/`);
}
function isActiveWorkspaceTechnicalPath(path: string, root: string): boolean {
  const prefix = `${portableSourcePathKey(root)}/workspace/`, key = portableSourcePathKey(path);
  return key.startsWith(prefix) && ["artifacts", "books", "states"].includes(key.slice(prefix.length).split("/", 1)[0]);
}
function isTechnicalPath(path: string, root: string, otherRoots: ReadonlySet<string>, configDir?: string): boolean {
  const segments = path.toLowerCase().split("/");
  const config = typeof configDir === "string" && isSafeRelativePath(configDir) ? configDir.toLowerCase().split("/") : [];
  if (segments.some(segment => segment === ".trash" || segment === ".git") || hasPathSequence(segments, config)) return true;
  if ([...otherRoots].some(other => isWithin(path, other))) return true;
  if (isWithin(path, root)) {
    if (isActiveWorkspaceTechnicalPath(path, root)) return true;
  } else if (isV3ManagedPath(path, [...otherRoots])) return true;
  const namespace = internalArtifactNamespace(path);
  if (namespace && isBackupRoot(path.slice(namespace.length + 1).split("/", 1)[0])) return true;
  const artifact = artifactRootForPath(path);
  return !!artifact && isInternalArtifactRoot(artifact);
}

function captureStamp(file: VaultSourceRecoveryFile): CandidateStamp | undefined {
  try {
    const { path, stat } = file;
    if (!isSafeRelativePath(path) || path.includes(":") || !stat || !Number.isSafeInteger(stat.size) || stat.size! < 0
      || !Number.isFinite(stat.ctime) || !Number.isFinite(stat.mtime)) return undefined;
    return { path, size: stat.size!, ctime: stat.ctime!, mtime: stat.mtime! };
  } catch { return undefined; }
}
function sameStamp(before: CandidateStamp, current: CandidateStamp | undefined): boolean {
  return !!current && before.path === current.path && before.size === current.size && before.ctime === current.ctime && before.mtime === current.mtime;
}
function candidateStillSame<TFile extends VaultSourceRecoveryFile>(request: VaultSourceRecoveryRequest<TFile>, target: CandidateTarget<TFile>): boolean {
  return sameStamp(target.stamp, captureStamp(target.file)) && request.vault.getAbstractFileByPath(target.stamp.path) === target.file;
}

function captureCandidateIndex<TFile extends VaultSourceRecoveryFile>(request: VaultSourceRecoveryRequest<TFile>): CandidateTarget<TFile>[] {
  const value: unknown = request.vault.getFiles();
  if (!Array.isArray(value)) failClosed();
  const files = value as readonly TFile[], otherRoots = new Set<string>();
  const activeKey = portableSourcePathKey(request.workspaceRoot), suffix = "/workspace/workspace.json";
  for (const file of files) {
    const path = file?.path;
    if (typeof path !== "string" || !path.endsWith(suffix)) continue;
    const root = path.slice(0, -suffix.length);
    if (isSafeRelativePath(root) && !root.includes(":") && portableSourcePathKey(root) !== activeKey) otherRoots.add(root);
  }

  const registered = registeredPathKeys(request), seen = new Set<string>(), targets: CandidateTarget<TFile>[] = [];
  for (const file of files) {
    const path = file?.path;
    if (typeof path !== "string" || !isSupportedBookFilePath(path)) continue;
    if (!isSafeRelativePath(path) || path.includes(":")) failClosed();
    const key = portableSourcePathKey(path);
    if (seen.has(key)) failClosed();
    seen.add(key);
    if (registered.has(key) || isTechnicalPath(path, request.workspaceRoot, otherRoots, request.vault.configDir)) continue;
    const stamp = captureStamp(file);
    if (!stamp || request.vault.getAbstractFileByPath(path) !== file) failClosed();
    targets.push({ file, stamp });
  }
  return targets.sort((a, b) => a.stamp.path.localeCompare(b.stamp.path));
}
function sameCandidateIndex<TFile extends VaultSourceRecoveryFile>(before: readonly CandidateTarget<TFile>[], after: readonly CandidateTarget<TFile>[]): boolean {
  if (before.length !== after.length) return false;
  const byPath = new Map(after.map(item => [item.stamp.path, item]));
  for (const { file, stamp } of before) {
    const current = byPath.get(stamp.path);
    if (!current || current.file !== file || !sameStamp(stamp, captureStamp(current.file))) return false;
  }
  return true;
}
function bytesFromHost(value: ArrayBuffer | ArrayBufferView): Uint8Array | undefined {
  try {
    if (ArrayBuffer.isView(value)) return Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") return Uint8Array.from(new Uint8Array(value));
  } catch { return undefined; }
  return undefined;
}
function recaptureAndVerify<TFile extends VaultSourceRecoveryFile>(request: VaultSourceRecoveryRequest<TFile>, before: readonly CandidateTarget<TFile>[]) {
  if (!sameCandidateIndex(before, captureCandidateIndex(request))) changed();
  assertCurrent(request);
}

/** Read-only match against the selected Book source; unlike the import projection, same-content copies remain eligible. */
export async function findVaultSourceRecoveryCandidates<TFile extends VaultSourceRecoveryFile>(
  request: VaultSourceRecoveryRequest<TFile>,
): Promise<readonly VaultSourceRecoveryCandidate[]> {
  assertRequest(request); assertCurrent(request);
  const snapshot = captureCandidateIndex(request), found: VaultSourceRecoveryCandidate[] = [];
  for (const target of snapshot) {
    assertCurrent(request);
    if (target.stamp.size !== request.expectedSource.byteSize) continue;
    if (!candidateStillSame(request, target)) changed();
    const bytes = bytesFromHost(await request.vault.readBinary(target.file));
    assertCurrent(request);
    if (!bytes || !candidateStillSame(request, target) || bytes.byteLength !== target.stamp.size) changed();
    if (await matchesBookSource(bytes, request.expectedSource)) {
      found.push({ path: target.stamp.path, byteSize: bytes.byteLength, sha256: request.expectedSource.sha256.toLowerCase() });
    }
    assertCurrent(request);
    if (!candidateStillSame(request, target)) changed();
  }
  recaptureAndVerify(request, snapshot);
  return found;
}

/** A selection names one literal SDK path; re-read it rather than granting authority from the displayed result. */
export async function readVaultSourceRecoveryCandidate<TFile extends VaultSourceRecoveryFile>(
  request: VaultSourceRecoveryRequest<TFile>, path: string,
): Promise<Uint8Array> {
  assertRequest(request); assertCurrent(request);
  if (typeof path !== "string" || !isSupportedBookFilePath(path)) changed();
  const snapshot = captureCandidateIndex(request), target = snapshot.find(item => item.stamp.path === path);
  if (!target || target.stamp.size !== request.expectedSource.byteSize) changed();
  const bytes = bytesFromHost(await request.vault.readBinary(target.file));
  assertCurrent(request);
  if (!bytes || !await matchesBookSource(bytes, request.expectedSource) || !candidateStillSame(request, target)) changed();
  recaptureAndVerify(request, snapshot);
  return bytes;
}
