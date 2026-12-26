import { createDomainError, errorResult, okResult, type DomainError, type JsonObject, type OperationContext, type Result } from "../../src/data/contracts";
import type { AssetImportPublicationWitness, AssetImportWitnessRequest, BootstrapWitnessRequest, ExistingMarkdownActivationReceipt, LibraryRemovalActivation, VaultAdapter, VaultChange, VaultEntry } from "../../src/data/adapter-contracts";
import { isBackupRoot, isPreservationRoot, isRestoreStageRoot, isRestoreActivationRoot, isAssetImportRoot, isAssetImportCandidateMove, isJsonStagingRoot, isImportStageRoot, artifactRootForPath, v3BookPath, validateV3PhysicalPath } from "../../src/data/v3-paths";

import { captureBootstrapObjectWitness } from "../../src/data/bootstrap-witness";
import { captureAssetImportObjectWitness } from "../../src/data/asset-import-witness";

const pathRoot = (path: string) => artifactRootForPath(path) ?? path.split("/", 1)[0];

export interface G3VaultCall { method: string; path: string; next?: string; context: OperationContext }
export type G3VaultHook = (call: G3VaultCall, phase: "before" | "after") => void | DomainError | Promise<void | DomainError>;

/** Batch 4 only: shared maps survive instance replacement; native rename never overwrites a destination. */
export class G3MemoryVault implements VaultAdapter {
  constructor(readonly workspaceRoot = "ob-ebook") {}
  readonly files = new Map<string, Uint8Array>();
  readonly identities = new Map<string, { path: string; deleted: boolean }>();
  fileIdentity(path: string) {
    if (!this.files.has(path)) return undefined;
    if (!this.identities.has(path)) this.identities.set(path, { path, deleted: false });
    return this.identities.get(path)!;
  }
  readonly directoryIdentities = new Map<string, { path: string; deleted: boolean }>();
  directoryIdentity(path: string) {
    if (!this.dirs.has(path)) return undefined;
    if (!this.directoryIdentities.has(path)) this.directoryIdentities.set(path, { path, deleted: false });
    return this.directoryIdentities.get(path)!;
  }
  replaceDirectoryIdentity(path: string) { const old = this.directoryIdentities.get(path); if (old) old.deleted = true; this.directoryIdentities.delete(path); }
  replaceFileIdentity(path: string) { const old = this.identities.get(path); if (old) old.deleted = true; this.identities.delete(path); }
  captureAssetImportPublicationWitness(request: AssetImportWitnessRequest, context: OperationContext): Promise<Result<AssetImportPublicationWitness>> {
    if (context.bookId !== request.bookId) return Promise.resolve(errorResult(context.operationId, createDomainError("security-rejected")));
    return this.run({ method: "asset-witness", path: request.operationRoot, context }, () => okResult(context.operationId, captureAssetImportObjectWitness(request, {
      lookup: path => this.files.has(path) ? this.fileIdentity(path)! : this.directoryIdentity(path) ?? null,
      describe: value => {
        const node = value as { path: string; deleted: boolean };
        if (node.deleted) throw new Error("SDK object was replaced");
        const folder = this.directoryIdentities.get(node.path) === node;
        const direct = (path: string) => path.startsWith(`${node.path}/`) && !path.slice(node.path.length + 1).includes("/");
        return { path: node.path, kind: folder ? "folder" as const : "file" as const, ...(folder ? { children: [
          ...[...this.dirs].filter(direct).map(path => this.directoryIdentity(path)!), ...[...this.files.keys()].filter(direct).map(path => this.fileIdentity(path)!),
        ] } : {}) };
      },
      physical: (_paths, operation) => this.run({ method: "asset-witness-verify", path: request.operationRoot, context: operation }, () => okResult(operation.operationId, undefined)),
      mkdir: (path, operation, fence) => this.run({ method: "mkdir", path, context: operation }, () => {
        fence();
        if (this.files.has(path) || this.dirs.has(path)) return errorResult(operation.operationId, createDomainError("conflict"));
        this.dirs.add(path); return okResult(operation.operationId, this.directoryIdentity(path)!);
      }),
      create: (path, bytes, operation, fence) => this.run({ method: "create", path, context: operation }, () => {
        fence();
        if (this.files.has(path) || this.dirs.has(path)) return errorResult(operation.operationId, createDomainError("conflict"));
        if (!this.dirs.has(path.slice(0, path.lastIndexOf("/")))) return errorResult(operation.operationId, createDomainError("missing"));
        this.files.set(path, Uint8Array.from(bytes)); const node = this.fileIdentity(path)!;
        this.emit({ kind: "create", path }); return okResult(operation.operationId, node);
      }),
      rename: (from, to, operation, fence) => this.renameBound(from, to, operation, fence),
    })));
  }
  captureBootstrapPublicationWitness(request: BootstrapWitnessRequest, context: OperationContext) {
    return this.run({ method: "bootstrap-witness", path: request.candidateRoot, context }, () => okResult(context.operationId, captureBootstrapObjectWitness(request, {
      lookup: path => this.files.has(path) ? this.fileIdentity(path)! : this.directoryIdentity(path) ?? null,
      describe: value => {
        const node = value as { path: string; deleted: boolean };
        if (node.deleted) throw new Error("SDK object was replaced");
        const folder = this.directoryIdentities.get(node.path) === node;
        const direct = (path: string) => path.startsWith(`${node.path}/`) && !path.slice(node.path.length + 1).includes("/");
        return { path: node.path, kind: folder ? "folder" as const : "file" as const, ...(folder ? { children: [
          ...[...this.dirs].filter(direct).map(path => this.directoryIdentity(path)!), ...[...this.files.keys()].filter(direct).map(path => this.fileIdentity(path)!),
        ] } : {}) };
      },
      rename: (from, to, operation, fence) => this.renameBound(from, to, operation, fence),
    })));
  }
  readonly dirs = new Set<string>();
  readonly calls: G3VaultCall[] = [];
  readonly listeners = new Set<(change: VaultChange) => void>();
  hook?: G3VaultHook;
  aliasReads = false;
  private async run<T>(call: G3VaultCall, action: () => Result<T>): Promise<Result<T>> {
    this.calls.push(call);
    const conditional = call.method === "activate" || call.method === "state-activate" || call.method === "book-activate" || call.method === "library-activate";
    const invalid = validateV3PhysicalPath(call.path, this.workspaceRoot) ?? (call.next ? validateV3PhysicalPath(call.next, this.workspaceRoot) : null);
    if (invalid) return errorResult(call.context.operationId, invalid);
    if (call.context.signal.aborted) return errorResult(call.context.operationId, createDomainError("cancelled"));
    const before = await this.hook?.(call, "before");
    if (before) return errorResult(call.context.operationId, before);
    const result = action();
    // A conditional refusal never reaches the post-commit hook, and post-hook errors cannot erase a commit.
    if (conditional && !result.ok) return result;
    try {
      const after = await this.hook?.(call, "after");
      if (after && conditional && result.ok) return errorResult(call.context.operationId, createDomainError("partial", {
        message: "activation returned an error after commit", cause: { cause: after, verifiedCommitted: true },
      }));
      return after ? errorResult(call.context.operationId, after) : result;
    } catch (cause) {
      if (conditional && result.ok) return errorResult(call.context.operationId, createDomainError("partial", {
        message: "activation threw after commit", cause: { cause, verifiedCommitted: true },
      }));
      throw cause;
    }
  }
  exists(path: string, context: OperationContext) {
    return this.run({ method: "exists", path, context }, () => okResult(context.operationId, this.files.has(path) || this.dirs.has(path)));
  }
  list(path: string, context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run({ method: "list", path, context }, () => {
      if (!this.dirs.has(path)) return errorResult(context.operationId, createDomainError("missing"));
      const direct = (member: string) => member.startsWith(`${path}/`) && !member.slice(path.length + 1).includes("/");
      return okResult(context.operationId, [
        ...[...this.dirs].filter(direct).map((member): VaultEntry => ({ path: member, kind: "folder" })),
        ...[...this.files.keys()].filter(direct).map((member): VaultEntry => ({ path: member, kind: "file" })),
      ]);
    });
  }
  listJsonStagingRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    const generated = isJsonStagingRoot;
    return this.run({ method: "json-roots", path: this.workspaceRoot, context }, () => okResult(context.operationId, [
      ...[...this.dirs].filter(generated).map((path): VaultEntry => ({ path, kind: "folder" })),
      ...[...this.files.keys()].filter(generated).map((path): VaultEntry => ({ path, kind: "file" })),
    ]));
  }
  listImportStageRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run({ method: "import-roots", path: this.workspaceRoot, context }, () => okResult(context.operationId, [
      ...[...this.dirs].filter(isImportStageRoot)
        .map((path): VaultEntry => ({ path, kind: "folder" })),
      ...[...this.files.keys()].filter(isImportStageRoot)
        .map((path): VaultEntry => ({ path, kind: "file" })),
    ]));
  }
  listAssetImportRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run({ method: "asset-import-roots", path: this.workspaceRoot, context }, () => okResult(context.operationId, [
      ...[...this.dirs].filter(isAssetImportRoot).map((path): VaultEntry => ({ path, kind: "folder" })),
      ...[...this.files.keys()].filter(isAssetImportRoot).map((path): VaultEntry => ({ path, kind: "file" })),
    ]));
  }
  listBackupRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    const selected = (path: string) => isBackupRoot(path) || isRestoreStageRoot(path);
    return this.run({ method: "backup-roots", path: this.workspaceRoot, context }, () => okResult(context.operationId, [
      ...[...this.dirs].filter(selected).map((path): VaultEntry => ({ path, kind: "folder" })),
      ...[...this.files.keys()].filter(selected).map((path): VaultEntry => ({ path, kind: "file" })),
    ]));
  }
  listRestoreActivationRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run({ method: "activation-roots", path: this.workspaceRoot, context }, () => okResult(context.operationId, [
      ...[...this.dirs].filter(isRestoreActivationRoot).map((path): VaultEntry => ({ path, kind: "folder" })),
      ...[...this.files.keys()].filter(isRestoreActivationRoot).map((path): VaultEntry => ({ path, kind: "file" })),
    ]));
  }
  mkdir(path: string, context: OperationContext, isCurrent?: () => boolean) {
    return this.run<JsonObject>({ method: "mkdir", path, context }, () => {
      if (isCurrent && !isCurrent()) return errorResult(context.operationId, createDomainError("stale"));
      if (isAssetImportRoot(pathRoot(path)) && path !== pathRoot(path) && !path.endsWith("/candidate")) return errorResult(context.operationId, createDomainError("security-rejected"));
      // Snapshot tests model native createFolder's refusal, including a destination arriving after exists().
      if ((isAssetImportRoot(pathRoot(path)) || isBackupRoot(pathRoot(path)) || isPreservationRoot(pathRoot(path)) || isRestoreStageRoot(pathRoot(path)) || isRestoreActivationRoot(pathRoot(path)) || isJsonStagingRoot(pathRoot(path))) && (this.dirs.has(path) || this.files.has(path))) return errorResult(context.operationId, createDomainError("conflict"));
      if (path.startsWith(`${this.workspaceRoot}/workspace/artifacts/`)) {
        for (const parent of [this.workspaceRoot, `${this.workspaceRoot}/workspace`, `${this.workspaceRoot}/workspace/artifacts`]) {
          if (this.files.has(parent)) return errorResult(context.operationId, createDomainError("security-rejected"));
          this.dirs.add(parent);
        }
      }
      this.dirs.add(path); this.directoryIdentity(path); return okResult(context.operationId, {});
    });
  }
  read(path: string, context: OperationContext) {
    return this.run<Uint8Array>({ method: "read", path, context }, () => {
      const value = this.files.get(path);
      return value ? okResult(context.operationId, this.aliasReads ? value : Uint8Array.from(value)) : errorResult(context.operationId, createDomainError("missing"));
    });
  }
  create(path: string, value: Uint8Array, context: OperationContext, isCurrent?: () => boolean) {
    return this.run<JsonObject>({ method: "create", path, context }, () => {
      if (isCurrent && !isCurrent()) return errorResult(context.operationId, createDomainError("stale"));
      if (isAssetImportRoot(pathRoot(path)) && (path === pathRoot(path) || path.endsWith("/candidate"))) return errorResult(context.operationId, createDomainError("security-rejected"));
      if (this.files.has(path) || this.dirs.has(path)) return errorResult(context.operationId, createDomainError("conflict"));
      if (!this.dirs.has(path.slice(0, path.lastIndexOf("/")))) return errorResult(context.operationId, createDomainError("missing"));
      this.files.set(path, Uint8Array.from(value)); this.fileIdentity(path); this.emit({ kind: "create", path }); return okResult(context.operationId, {});
    });
  }
  write(path: string, value: Uint8Array, context: OperationContext) {
    return this.run<JsonObject>({ method: "write", path, context }, () => {
      if (isAssetImportRoot(pathRoot(path))) return errorResult(context.operationId, createDomainError("security-rejected"));
      this.files.set(path, Uint8Array.from(value)); this.emit({ kind: "modify", path }); return okResult(context.operationId, {});
    });
  }
  activateExistingMarkdownIfUnchanged(path: string, expectedRaw: Uint8Array, proposedRaw: Uint8Array, context: OperationContext, isCurrent?: () => boolean): Promise<Result<ExistingMarkdownActivationReceipt>> {
    return this.activateText("activate", path, expectedRaw, proposedRaw, context, isCurrent);
  }
  activateExistingHighlightBookIfUnchanged(path: string, expectedRaw: Uint8Array, proposedRaw: Uint8Array, context: OperationContext, isCurrent?: () => boolean) {
    if (!context.bookId || path !== v3BookPath(context.bookId, "books", this.workspaceRoot)) {
      return Promise.resolve(errorResult<ExistingMarkdownActivationReceipt>(context.operationId, createDomainError("security-rejected")));
    }
    return this.activateText("book-activate", path, expectedRaw, proposedRaw, context, isCurrent);
  }
  async captureLibraryRemovalActivation(context: OperationContext): Promise<Result<LibraryRemovalActivation>> {
    const path = context.bookId && v3BookPath(context.bookId, "books", this.workspaceRoot), marker = `${this.workspaceRoot}/workspace/workspace.json`;
    if (typeof path !== "string") return errorResult(context.operationId, createDomainError("security-rejected"));
    const bookNode = this.fileIdentity(path), markerNode = this.fileIdentity(marker);
    const book = this.files.get(path), activeMarker = this.files.get(marker);
    if (!book || !activeMarker) return errorResult(context.operationId, createDomainError("missing"));
    const expected = Uint8Array.from(book), expectedMarker = Uint8Array.from(activeMarker);
    const equal = (actual: Uint8Array | undefined, bytes: Uint8Array) => actual?.length === bytes.length && actual.every((byte, index) => byte === bytes[index]);
    let used = false;
    return okResult(context.operationId, { bookBytes: Uint8Array.from(expected), markerBytes: Uint8Array.from(expectedMarker), activate: async (proposed: Uint8Array, isCurrent: () => boolean) => {
      if (used) return errorResult(context.operationId, createDomainError("stale"));
      used = true;
      const owns = () => isCurrent() && bookNode === this.fileIdentity(path) && markerNode === this.fileIdentity(marker) && equal(this.files.get(marker), expectedMarker);
      const result = await this.run<ExistingMarkdownActivationReceipt>({ method: "library-activate", path, context }, () => {
        if (context.signal.aborted || !isCurrent()) return errorResult(context.operationId, createDomainError("cancelled"));
        if (!owns() || !equal(this.files.get(path), expected)) return errorResult(context.operationId, createDomainError("conflict"));
        this.files.set(path, Uint8Array.from(proposed)); this.emit({ kind: "modify", path });
        return okResult(context.operationId, { path, activation: "applied" });
      });
      return result.ok && (!owns() || !equal(this.files.get(path), proposed)) ? errorResult(context.operationId, createDomainError("partial")) : result;
    } });
  }
  private activateText(method: "activate" | "book-activate", path: string, expectedRaw: Uint8Array, proposedRaw: Uint8Array, context: OperationContext, isCurrent?: () => boolean) {
    const expected = Uint8Array.from(expectedRaw); const proposed = Uint8Array.from(proposedRaw);
    context = { ...context };
    const identity = this.fileIdentity(path);
    return this.run<ExistingMarkdownActivationReceipt>({ method, path, context }, () => {
      if (isCurrent && !isCurrent()) return errorResult(context.operationId, createDomainError("stale"));
      if (method === "book-activate" && context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
      const current = this.files.get(path);
      if (!identity || identity !== this.fileIdentity(path) || !current || current.length !== expected.length
        || current.some((byte, index) => byte !== expected[index])) return errorResult(context.operationId, createDomainError("conflict"));
      this.files.set(path, proposed); this.emit({ kind: "modify", path });
      return okResult(context.operationId, { path, activation: "applied" });
    });
  }
  async activateBookNoteOwnershipIfUnchanged(path: string, expected: Uint8Array, proposed: Uint8Array, context: OperationContext, isCurrent?: () => boolean) {
    const { decodeBookNoteOwnershipClaim } = await import("../../src/data/book-note-ownership");
    const relative = path.slice(this.workspaceRoot.length + 1);
    const [old, next] = await Promise.all([decodeBookNoteOwnershipClaim(relative, expected), decodeBookNoteOwnershipClaim(relative, proposed)]);
    if (!path.startsWith(`${this.workspaceRoot}/`) || !old || !next || old.bookId !== context.bookId || next.bookId !== old.bookId || old.workspaceId !== next.workspaceId) return errorResult<ExistingMarkdownActivationReceipt>(context.operationId, createDomainError("security-rejected"));
    return this.activateExistingMarkdownIfUnchanged(path, expected, proposed, context, isCurrent);
  }
  activateWorkspaceMarkerIfUnchanged(path: string, expected: Uint8Array, proposed: Uint8Array, context: OperationContext, isCurrent?: () => boolean) {
    if (path !== `${this.workspaceRoot}/workspace/workspace.json`) throw new Error("unexpected marker path");
    return this.activateExistingMarkdownIfUnchanged(path, expected, proposed, context, isCurrent);
  }
  activateExistingReadingStateIfUnchanged(path: string, expectedRaw: Uint8Array, proposedRaw: Uint8Array, context: OperationContext, isCurrent?: () => boolean): Promise<Result<ExistingMarkdownActivationReceipt>> {
    const expected = Uint8Array.from(expectedRaw), proposed = Uint8Array.from(proposedRaw), identity = this.fileIdentity(path);
    context = { ...context };
    return this.run({ method: "state-activate", path, context }, () => {
      if (isCurrent && !isCurrent()) return errorResult(context.operationId, createDomainError("stale"));
      const current = this.files.get(path);
      if (!/^ob-ebook\/workspace\/states\/[A-Za-z0-9_-]{1,128}\.json$/.test(path)) return errorResult(context.operationId, createDomainError("security-rejected"));
      if (context.signal.aborted) return errorResult(context.operationId, createDomainError("cancelled"));
      if (!identity || identity !== this.fileIdentity(path) || !current || current.length !== expected.length
        || current.some((byte, index) => byte !== expected[index])) return errorResult(context.operationId, createDomainError("conflict"));
      this.files.set(path, proposed); this.emit({ kind: "modify", path });
      return okResult(context.operationId, { path, activation: "applied" as const });
    });
  }
  async captureNoteClaimHandoff(path: string, next: string, raw: Uint8Array, context: OperationContext) {
    const original = this.fileIdentity(path), marker = this.fileIdentity(`${this.workspaceRoot}/workspace/workspace.json`);
    const current = () => !!original && this.fileIdentity(path) === original && this.fileIdentity(`${this.workspaceRoot}/workspace/workspace.json`) === marker;
    let spent = false;
    return okResult(context.operationId, { current, move: (ctx: OperationContext, isCurrent?: () => boolean) => {
      if (spent || !current()) return Promise.resolve(errorResult<{ path: string }>(ctx.operationId, createDomainError("conflict")));
      spent = true; return this.moveCapturedNoteClaim(path, next, raw, ctx, () => current() && (!isCurrent || isCurrent()));
    } });
  }
  private async moveCapturedNoteClaim(path: string, next: string, raw: Uint8Array, context: OperationContext, captured: () => boolean) {
    const relative = path.slice(this.workspaceRoot.length + 1), root = artifactRootForPath(next);
    const expected = Uint8Array.from(raw), original = this.fileIdentity(path), parentPath = next.slice(0, next.lastIndexOf("/"));
    const parent = this.directoryIdentity(parentPath);
    const { decodeBookNoteOwnershipClaim } = await import("../../src/data/book-note-ownership");
    if (!root || !isJsonStagingRoot(root) || !root.startsWith(`${this.workspaceRoot}/workspace/artifacts/`)
      || !path.startsWith(`${this.workspaceRoot}/`) || !/^workspace\/books\/[0-9a-f]{64}\.note-owner$/.test(relative)
      || next !== `${root}/${relative}` || !context.bookId
      || (await decodeBookNoteOwnershipClaim(relative, expected))?.bookId !== context.bookId) {
      return errorResult<{ path: string }>(context.operationId, createDomainError("security-rejected"));
    }
    const matches = (bytes: Uint8Array | undefined) => bytes?.length === expected.length && bytes.every((byte, index) => expected[index] === byte);
    let dispatched = false;
    try {
      const moved = await this.renameBound(path, next, context, () => {
        if (context.signal.aborted || !captured() || !original || original !== this.fileIdentity(path) || !matches(this.files.get(path))
          || !parent || parent !== this.directoryIdentity(parentPath) || this.files.has(next) || this.dirs.has(next)) throw new Error("G4 move fence rejected");
        dispatched = true;
      });
      if (moved.ok && !this.files.has(path) && original === this.fileIdentity(next) && matches(this.files.get(next))) return okResult(context.operationId, { path: next });
    } catch { /* A refused fence or uncertain move never grants another movement. */ }
    return errorResult<{ path: string }>(context.operationId, createDomainError(dispatched ? "partial" : "conflict"));
  }
  rename(path: string, next: string, context: OperationContext, _onlyCreatedCandidate?: true, isCurrent?: () => boolean) {
    return this.renameBound(path, next, context, undefined, isCurrent);
  }
  private renameBound(path: string, next: string, context: OperationContext, fence?: () => void, isCurrent?: () => boolean) {
    return this.run<JsonObject>({ method: "rename", path, next, context }, () => {
      fence?.();
      if (isCurrent && !isCurrent()) return errorResult(context.operationId, createDomainError("stale"));
      if ([path, next].some(member => [this.workspaceRoot, `${this.workspaceRoot}/workspace`, `${this.workspaceRoot}/workspace/artifacts`].includes(member))) return errorResult(context.operationId, createDomainError("security-rejected"));
      if ([path, next].some(member => isAssetImportRoot(pathRoot(member)))
        && (!isAssetImportCandidateMove(path, next, context.bookId) || !this.files.has(path))) return errorResult(context.operationId, createDomainError("security-rejected"));
      if (this.files.has(next) || this.dirs.has(next)) return errorResult(context.operationId, createDomainError("conflict"));
      if (this.dirs.has(path)) {
        if (next.includes("/") && !this.dirs.has(next.slice(0, next.lastIndexOf("/")))) return errorResult(context.operationId, createDomainError("missing"));
        for (const member of [...this.dirs]) if (member === path || member.startsWith(`${path}/`)) {
          const identity = this.directoryIdentity(member)!, moved = `${next}${member.slice(path.length)}`;
          this.dirs.delete(member); this.dirs.add(moved); this.directoryIdentities.delete(member);
          identity.path = moved; this.directoryIdentities.set(moved, identity);
        }
        for (const [member, bytes] of [...this.files]) if (member.startsWith(`${path}/`)) {
          const moved = `${next}${member.slice(path.length)}`, identity = this.fileIdentity(member);
          this.files.delete(member); this.files.set(moved, bytes); this.identities.delete(member);
          if (identity) { identity.path = moved; this.identities.set(moved, identity); }
        }
        this.emit({ kind: "rename", path: next, previousPath: path });
        return okResult(context.operationId, {});
      }
      const value = this.files.get(path);
      if (!value) return errorResult(context.operationId, createDomainError("missing"));
      if (!this.dirs.has(next.slice(0, next.lastIndexOf("/")))) return errorResult(context.operationId, createDomainError("missing"));
      const identity = this.fileIdentity(path);
      this.files.delete(path); this.files.set(next, value); this.identities.delete(path);
      if (identity) { identity.path = next; this.identities.set(next, identity); }
      this.emit({ kind: "rename", path: next, previousPath: path });
      return okResult(context.operationId, {});
    });
  }
  delete(path: string, context: OperationContext) {
    return this.run<JsonObject>({ method: "delete", path, context }, () => {
      if (isAssetImportRoot(pathRoot(path))) return errorResult(context.operationId, createDomainError("security-rejected"));
      const identity = this.fileIdentity(path);
      if (identity) identity.deleted = true;
      this.identities.delete(path); this.files.delete(path); this.emit({ kind: "delete", path });
      return okResult(context.operationId, {});
    });
  }
  cleanupTemporaryRoot(path: string, context: OperationContext) {
    return this.run<JsonObject>({ method: "cleanup", path, context }, () => {
      if (!/^ob-ebook-staging-[0-9a-f-]{36}$/.test(path)) return errorResult(context.operationId, createDomainError("security-rejected"));
      for (const member of [...this.files.keys()]) if (member.startsWith(`${path}/`)) {
        const identity = this.identities.get(member);
        if (identity) identity.deleted = true;
        this.identities.delete(member); this.files.delete(member);
      }
      for (const member of [...this.dirs]) if (member === path || member.startsWith(`${path}/`)) this.dirs.delete(member);
      return okResult(context.operationId, {});
    });
  }
  subscribe(listener: (change: VaultChange) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  emit(change: VaultChange) { for (const listener of [...this.listeners]) listener(change); }
}
