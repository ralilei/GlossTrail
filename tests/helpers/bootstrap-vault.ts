import type { BootstrapWitnessRequest, VaultAdapter, VaultEntry } from "../../src/data/adapter-contracts";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../../src/data/contracts";
import { isAssetImportRoot, isImportStageRoot, isJsonStagingRoot, isRestoreActivationRoot } from "../../src/data/v3-paths";
import { captureBootstrapObjectWitness } from "../../src/data/bootstrap-witness";
import type { G3VaultCall, G3VaultHook } from "./g3-memory-vault";

/** Disposable protocol fixture. Physical/path/ownership adapter acceptance is tested separately. */
export class BootstrapVault implements VaultAdapter {
  constructor(readonly workspaceRoot = "ob-ebook") {}
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>();
  readonly calls: G3VaultCall[] = [];
  hook?: G3VaultHook;
  private readonly sdk = new Map<string, { path: string; kind: "file" | "folder"; bytes?: Uint8Array }>();
  replaceSdkObject(path: string) { this.sdk.delete(path); }
  private lookup = (path: string): object | null => {
    const kind = this.files.has(path) ? "file" : this.dirs.has(path) ? "folder" : undefined;
    if (!kind) return null;
    let node = this.sdk.get(path);
    if (!node || node.kind !== kind || kind === "file" && node.bytes !== this.files.get(path)) {
      node = { path, kind, ...(kind === "file" ? { bytes: this.files.get(path) } : {}) }; this.sdk.set(path, node);
    }
    return node;
  };
  async captureBootstrapPublicationWitness(request: BootstrapWitnessRequest, context: OperationContext) {
    return okResult(context.operationId, captureBootstrapObjectWitness(request, {
      lookup: this.lookup,
      describe: value => {
        const node = value as { path: string; kind: "file" | "folder" };
        const direct = (path: string) => path.startsWith(`${node.path}/`) && !path.slice(node.path.length + 1).includes("/");
        return { path: node.path, kind: node.kind, ...(node.kind === "folder" ? { children: [...this.dirs, ...this.files.keys()].filter(direct).map(path => this.lookup(path)!) } : {}) };
      },
      rename: (from, to, operation, fence) => this.renameBound(from, to, operation, fence),
    }, this.workspaceRoot));
  }
  private async run<T>(call: G3VaultCall, action: () => Result<T>): Promise<Result<T>> {
    this.calls.push(call);
    if (call.context.signal.aborted) return errorResult(call.context.operationId, createDomainError("cancelled"));
    const before = await this.hook?.(call, "before");
    if (before) return errorResult(call.context.operationId, before);
    const result = action(), after = await this.hook?.(call, "after");
    return after ? errorResult(call.context.operationId, after) : result;
  }
  exists(path: string, context: OperationContext) { return this.run({ method: "exists", path, context }, () => okResult(context.operationId, this.files.has(path) || this.dirs.has(path))); }
  list(path: string, context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return this.run({ method: "list", path, context }, () => {
      if (!this.dirs.has(path)) return errorResult(context.operationId, createDomainError("missing"));
      const direct = (name: string) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes("/");
      return okResult(context.operationId, [
        ...[...this.dirs].filter(direct).map(name => ({ path: name, kind: "folder" as const })),
        ...[...this.files.keys()].filter(direct).map(name => ({ path: name, kind: "file" as const })),
      ]);
    });
  }
  listJsonStagingRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return Promise.resolve(okResult(context.operationId, [...this.dirs].filter(isJsonStagingRoot).map(path => ({ path, kind: "folder" as const }))));
  }
  listAssetImportRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return Promise.resolve(okResult(context.operationId, [...this.dirs].filter(isAssetImportRoot).map(path => ({ path, kind: "folder" as const }))));
  }
  listImportStageRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return Promise.resolve(okResult(context.operationId, [...this.dirs].filter(isImportStageRoot).map(path => ({ path, kind: "folder" as const }))));
  }
  listRestoreActivationRoots(context: OperationContext): Promise<Result<readonly VaultEntry[]>> {
    return Promise.resolve(okResult(context.operationId, [...this.dirs].filter(isRestoreActivationRoot).map(path => ({ path, kind: "folder" as const }))));
  }
  mkdir(path: string, context: OperationContext) {
    return this.run<{}>({ method: "mkdir", path, context }, () => {
      if (this.dirs.has(path) || this.files.has(path)) return errorResult(context.operationId, createDomainError("conflict"));
      const separator = path.lastIndexOf("/");
      if (separator >= 0 && !this.dirs.has(path.slice(0, separator))) return errorResult(context.operationId, createDomainError("missing"));
      this.dirs.add(path); return okResult(context.operationId, {});
    });
  }
  read(path: string, context: OperationContext) {
    return this.run<Uint8Array>({ method: "read", path, context }, () => this.files.has(path) ? okResult(context.operationId, Uint8Array.from(this.files.get(path)!)) : errorResult(context.operationId, createDomainError("missing")));
  }
  create(path: string, bytes: Uint8Array, context: OperationContext) {
    return this.run<{}>({ method: "create", path, context }, () => {
      if (this.dirs.has(path) || this.files.has(path)) return errorResult(context.operationId, createDomainError("conflict"));
      if (!this.dirs.has(path.slice(0, path.lastIndexOf("/")))) return errorResult(context.operationId, createDomainError("missing"));
      this.files.set(path, bytes.slice()); return okResult(context.operationId, {});
    });
  }
  write(path: string, bytes: Uint8Array, context: OperationContext) {
    return this.run({ method: "write", path, context }, () => { this.files.set(path, bytes.slice()); return okResult(context.operationId, {}); });
  }
  rename(path: string, next: string, context: OperationContext) { return this.renameBound(path, next, context); }
  private renameBound(path: string, next: string, context: OperationContext, fence?: () => void) {
    return this.run<{}>({ method: "rename", path, next, context }, () => {
      fence?.();
      if ([this.workspaceRoot, `${this.workspaceRoot}/workspace`, `${this.workspaceRoot}/workspace/artifacts`].includes(path)) return errorResult(context.operationId, createDomainError("security-rejected"));
      if (this.dirs.has(next) || this.files.has(next)) return errorResult(context.operationId, createDomainError("conflict"));
      if (!this.dirs.has(next.slice(0, next.lastIndexOf("/")))) return errorResult(context.operationId, createDomainError("missing"));
      if (this.files.has(path)) { this.files.set(next, this.files.get(path)!); this.files.delete(path); }
      else if (this.dirs.has(path)) {
        for (const directory of [...this.dirs]) if (directory === path || directory.startsWith(`${path}/`)) { this.dirs.delete(directory); this.dirs.add(`${next}${directory.slice(path.length)}`); }
        for (const [name, bytes] of [...this.files]) if (name.startsWith(`${path}/`)) { this.files.delete(name); this.files.set(`${next}${name.slice(path.length)}`, bytes); }
      } else return errorResult(context.operationId, createDomainError("missing"));
      for (const [key, node] of [...this.sdk]) if (key === path || key.startsWith(`${path}/`)) {
        this.sdk.delete(key); node.path = `${next}${key.slice(path.length)}`; this.sdk.set(node.path, node);
      }
      return okResult(context.operationId, {});
    });
  }
  delete(path: string, context: OperationContext) { return this.run({ method: "delete", path, context }, () => { this.files.delete(path); return okResult(context.operationId, {}); }); }
  cleanupTemporaryRoot(_path: string, context: OperationContext) { return Promise.resolve(errorResult<{}>(context.operationId, createDomainError("security-rejected"))); }
  subscribe() { return () => undefined; }
}
