import { createDomainError, errorResult, okResult, type OperationContext } from "../../src/data/contracts";
import { isEmptyWorkingCopyDirectory } from "../../src/data/working-copy-retirement";
import type { G3MemoryVault, G3VaultCall } from "./g3-memory-vault";

/** Fault-injection only; residual/trash acceptance is measured separately on disposable disk. */
export function enableEmptyWorkingCopyRemoval(vault: G3MemoryVault) {
  Object.assign(vault, { removeEmptyTemporaryDirectory: async (path: string, context: OperationContext) => {
    const call: G3VaultCall = { method: "empty-rmdir", path, context };
    vault.calls.push(call);
    if (!isEmptyWorkingCopyDirectory(path)) return errorResult(context.operationId, createDomainError("security-rejected"));
    const before = await vault.hook?.(call, "before");
    if (before) return errorResult(context.operationId, before);
    if (!vault.dirs.has(path) || [...vault.files.keys(), ...vault.dirs].some(member => member.startsWith(`${path}/`))) {
      return errorResult(context.operationId, createDomainError("conflict"));
    }
    vault.dirs.delete(path);
    const after = await vault.hook?.(call, "after");
    return after ? errorResult(context.operationId, after) : okResult(context.operationId, { path });
  } });
}
