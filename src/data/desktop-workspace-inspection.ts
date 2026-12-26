import type { FileSystemAdapter } from "obsidian";
import { desktopHostModules } from "../desktop-host-modules";
import type { VaultAdapter, VaultEntry } from "./adapter-contracts";
import type { WriteReceipt } from "./reader-data-contracts";
import { createDomainError, errorResult, okResult, operationContextError, securityRejected, type OperationContext, type Result } from "./contracts";
import { createWorkspacePaths, isAssetImportRoot, isImportStageRoot, isJsonStagingRoot, isRestoreActivationRoot, V3_DIRECTORIES } from "./v3-paths";

interface FileKind { isFile(): boolean; isDirectory(): boolean }
interface Identity extends FileKind { dev: bigint; ino: bigint; nlink: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
interface ReadHandle { stat(options: { bigint: true }): Promise<Identity>; readFile(): Promise<Uint8Array>; close(): Promise<void> }
interface InspectionFs {
  lstat(full: string, options: { bigint: true }): Promise<Identity>;
  readdir(full: string, options: { withFileTypes: true }): Promise<Array<FileKind & { name: string }>>;
  open(full: string, flags: number): Promise<ReadHandle>;
}
interface InspectionPath { resolve(...segments: string[]): string; isAbsolute(path: string): boolean }
type ChainEntry = { full: string; identity: Identity };
type Include = (path: string) => boolean;

function missing(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "ENOENT";
}
function sameNode(before: Identity, after: Identity) { return before.dev === after.dev && before.ino === after.ino; }
function sameInspectionTimes(before: Identity, after: Identity) { return before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs; }
function independentFile(identity: Identity) { return identity.isFile() && identity.nlink === BigInt(1); }
function sameFile(before: Identity, after: Identity) {
  return independentFile(after) && sameNode(before, after) && before.size === after.size && sameInspectionTimes(before, after);
}

export const isWorkspaceDirectorySidecar = (name: string) => name === ".DS_Store" || name === ".gitkeep";

/** The chosen location may be observed on disk; this adapter never publishes SDK objects or authorizes writes. */
export function createDesktopWorkspaceInspection(adapter: Pick<FileSystemAdapter, "getBasePath" | "getFullPath">,
  view: Window, root: string): VaultAdapter | undefined {
  const modules = desktopHostModules(view);
  if (!modules || typeof BigInt !== "function") return undefined;
  let fs: InspectionFs, nodePath: InspectionPath, readFlags: number;
  try {
    fs = modules.fsPromises() as InspectionFs;
    nodePath = modules.path() as InspectionPath;
    const { constants } = modules.fs() as { constants: Record<string, number> };
    if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK || !Number.isInteger(constants.O_RDONLY)
      || typeof fs?.lstat !== "function" || typeof fs?.readdir !== "function" || typeof fs?.open !== "function"
      || typeof nodePath?.resolve !== "function" || typeof nodePath?.isAbsolute !== "function") return undefined;
    readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  } catch { return undefined; }

  const scope = createWorkspacePaths(root), rawBase = adapter.getBasePath();
  if (typeof rawBase !== "string" || !nodePath.isAbsolute(rawBase)) throw new Error("Invalid workspace inspection base path");
  const base = nodePath.resolve(rawBase), sidecarDirectories = new Set([root, ...V3_DIRECTORIES.map(name => `${root}/${name}`)]);
  async function stat(full: string): Promise<Identity | null> {
    try { return await fs.lstat(full, { bigint: true }); }
    catch (cause) { if (missing(cause)) return null; throw cause; }
  }
  async function locate(path: string): Promise<ChainEntry[] | null> {
    const expected = nodePath.resolve(base, path), mapped = adapter.getFullPath(path);
    if (adapter.getBasePath() !== rawBase || typeof mapped !== "string" || !nodePath.isAbsolute(mapped) || nodePath.resolve(mapped) !== expected) {
      throw new Error("Workspace inspection base path changed");
    }
    const anchor = await stat(base);
    if (!anchor?.isDirectory() || anchor.ino <= 0) throw new Error("Workspace inspection base is not a physical directory");
    const parts = path ? path.split("/") : [], chain = [{ full: base, identity: anchor }];
    for (const [index, part] of parts.entries()) {
      const full = nodePath.resolve(base, ...parts.slice(0, index + 1)), identity = await stat(full);
      if (!identity) return null;
      if (identity.dev !== anchor.dev || identity.ino <= 0 || (!identity.isDirectory() && (index + 1 !== parts.length || !independentFile(identity)))) {
        throw new Error("Workspace inspection path is not an independent file or directory");
      }
      if (path === root) {
        // lstat cannot alone distinguish exact spelling on an aliasing volume.
        const entries = await fs.readdir(chain[index].full, { withFileTypes: true });
        if (!entries.some(entry => entry.name === part && entry.isDirectory())) throw new Error("Workspace location is not the exact directory name on disk");
      }
      chain.push({ full, identity });
    }
    return chain;
  }
  async function checkChain(chain: ChainEntry[], directoryRead = false) {
    for (const [index, { full, identity }] of chain.entries()) {
      const found = await stat(full);
      if (!found || !(identity.isDirectory() ? found.isDirectory() && sameNode(identity, found) : sameFile(identity, found))
        || (directoryRead && index === chain.length - 1 && !sameInspectionTimes(identity, found))) {
        throw new Error("Workspace path changed during inspection");
      }
    }
  }
  async function run<T>(context: OperationContext, path: string | undefined, observe: () => Promise<T>): Promise<Result<T>> {
    const error = operationContextError(context) || (path === undefined ? null : scope.validateV3PhysicalPath(path));
    if (error) return errorResult(context?.operationId, error);
    if (path !== undefined && path !== root && !path.startsWith(`${root}/`)) {
      const external = path.split("/", 1)[0];
      if (![isImportStageRoot, isAssetImportRoot, isJsonStagingRoot, isRestoreActivationRoot].some(role => role(external))) {
        return errorResult(context.operationId, securityRejected("Workspace inspection does not read unrelated Vault paths"));
      }
    }
    if (context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
    try {
      const observed = await observe();
      return context.signal.aborted ? errorResult(context.operationId, createDomainError("cancelled")) : okResult(context.operationId, observed);
    } catch (cause) {
      return errorResult(context.operationId, context.signal.aborted ? createDomainError("cancelled")
        : createDomainError(missing(cause) ? "missing" : "failed", { message: "Could not observe the selected workspace on disk", cause }));
    }
  }
  async function list(path: string, include: Include, optional = false): Promise<VaultEntry[]> {
    const chain = await locate(path);
    if (!chain && optional) return [];
    const entry = chain?.[chain.length - 1];
    if (!chain || !entry?.identity.isDirectory()) throw new Error("Workspace inspection directory is missing or not a directory");
    const entries: VaultEntry[] = [];
    for (const member of await fs.readdir(entry.full, { withFileTypes: true })) {
      const child = path ? `${path}/${member.name}` : member.name;
      if (!include(child) || (sidecarDirectories.has(path) && member.isFile() && isWorkspaceDirectorySidecar(member.name))) continue;
      if (!member.isDirectory() && !member.isFile()) throw new Error("Workspace inspection found an unsupported directory member");
      entries.push({ path: child, kind: member.isDirectory() ? "folder" : "file" });
    }
    await checkChain(chain, true);
    return entries;
  }
  const listRoots = (context: OperationContext, include: Include) => run(context, undefined, async () => [
    ...await list("", include), ...await list(scope.V3_ARTIFACTS, include, true),
  ]);
  const rejectMutation = async (context: OperationContext): Promise<Result<WriteReceipt>> => errorResult(context.operationId, securityRejected("Desktop workspace inspection is read-only"));
  return {
    workspaceRoot: root,
    list: (path, context) => run(context, path, () => list(path, () => true)),
    listImportStageRoots: context => listRoots(context, isImportStageRoot),
    listAssetImportRoots: context => listRoots(context, isAssetImportRoot),
    listJsonStagingRoots: context => listRoots(context, isJsonStagingRoot),
    listRestoreActivationRoots: context => listRoots(context, isRestoreActivationRoot),
    exists: (path, context) => run(context, path, async () => {
      const chain = await locate(path);
      if (chain) await checkChain(chain);
      return !!chain;
    }),
    read: (path, context) => run(context, path, async () => {
      const chain = await locate(path);
      if (!chain) throw Object.assign(new Error("Workspace inspection file is missing"), { code: "ENOENT" });
      const { full, identity } = chain[chain.length - 1];
      if (!identity.isFile()) throw new Error("Workspace inspection path is not a file");
      const handle = await fs.open(full, readFlags);
      try {
        if (!sameFile(identity, await handle.stat({ bigint: true }))) throw new Error("Workspace inspection file was replaced");
        await checkChain(chain);
        if (context.signal.aborted) throw new Error("Workspace inspection cancelled");
        const bytes = await handle.readFile();
        if (!sameFile(identity, await handle.stat({ bigint: true }))) throw new Error("Workspace inspection file changed during read");
        await checkChain(chain);
        return Uint8Array.from(bytes);
      } finally { await handle.close(); }
    }),
    mkdir: (_path, context) => rejectMutation(context), create: (_path, _bytes, context) => rejectMutation(context),
    write: (_path, _bytes, context) => rejectMutation(context), rename: (_path, _next, context) => rejectMutation(context),
    delete: (_path, context) => rejectMutation(context), cleanupTemporaryRoot: (_path, context) => rejectMutation(context),
    subscribe: () => () => {},
  };
}
