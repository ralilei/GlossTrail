import type { VaultAdapter, VaultChange } from "./adapter-contracts";
import { createDomainError, errorResult, isResult, okResult, securityRejected, type OperationContext, type Result } from "./contracts";
import { workspacePaths } from "./v3-paths";

// The SDK can supply bytes from a different Window. Use the intrinsic brand
// check without consulting a foreign value's own toStringTag getter.
const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype) as object;
function isByteView(value: unknown) {
  return ArrayBuffer.isView(value) && Reflect.get(typedArrayPrototype, Symbol.toStringTag, value) === "Uint8Array";
}

export interface WorkspaceWriteScope {
  readonly current: () => boolean;
  readonly check: (ctx: OperationContext) => Promise<Result<true>>;
}

/**
 * Hold one marker observation across the whole operation. Exact bytes are checked
 * after yielding reads. A rename (including an ancestor), replacement or observed
 * edit revokes the operation even when the original bytes later return. The final
 * synchronous predicate can run inside Vault.process or immediately before rename.
 * This does not turn writes to separate SDK files into a filesystem transaction.
 */
export function watchWorkspaceMarker(vault: VaultAdapter, bookId?: string,
  invalidates?: (change: VaultChange) => boolean) {
  const paths = workspacePaths(vault);
  const path = paths.V3_MARKER;
  const sameFile = vault.captureWorkspaceMarker?.(bookId);
  const watched: string[] = [path];
  if (bookId !== undefined) {
    const book = paths.v3BookPath(bookId, "books");
    if (typeof book !== "string") throw new Error("Invalid state Book identity");
    watched.push(book);
  }
  const related = (name?: string) => !!name && watched.some(target => name === target || target.startsWith(name + "/"));
  let revoked = false;
  let closed = false;
  const detach = vault.subscribe(change => {
    if (related(change.path) || related(change.previousPath) || invalidates?.(change)) revoked = true;
  }, { includeWorkspaceAncestors: true });

  const current = () => {
    if (closed || revoked) return false;
    try {
      if (sameFile && sameFile() !== true) revoked = true;
    } catch { revoked = true; }
    return !revoked;
  };

  async function verify(expected: Uint8Array, ctx: OperationContext): Promise<Result<true>> {
    const changed = () => {
      revoked = true;
      return errorResult<true>(ctx.operationId, createDomainError("conflict", { message: "Workspace or source Book changed during write" }));
    };
    if (ctx.signal.aborted) return errorResult(ctx.operationId, createDomainError("cancelled"));
    if (!current()) return changed();
    const read = await vault.read(path, ctx);
    if (!isResult(read) || read.operationId !== ctx.operationId || (read.ok && !isByteView(read.value))) {
      revoked = true;
      return errorResult(ctx.operationId, securityRejected("Invalid workspace marker observation"));
    }
    if (!read.ok) {
      revoked = true;
      return read;
    }
    if (ctx.signal.aborted) return errorResult(ctx.operationId, createDomainError("cancelled"));
    if (!current() || read.value.length !== expected.length || !expected.every((byte, index) => read.value[index] === byte)) {
      return changed();
    }
    return okResult(ctx.operationId, true);
  }

  return {
    current, verify,
    bind(expected: Uint8Array, owns: () => boolean): WorkspaceWriteScope {
      const snapshot = Uint8Array.from(expected);
      const active = () => current() && owns();
      return {
        current: active,
        async check(ctx) {
          const checked = await verify(snapshot, ctx);
          if (!checked.ok) return checked;
          return active() ? checked : errorResult(ctx.operationId, createDomainError("stale"));
        },
      };
    },
    close(this: void) {
      if (closed) return;
      closed = true;
      // Listener disposal must never relabel a previously dispatched write.
      try { detach(); } catch { /* The predicate is already permanently false. */ }
    },
  };
}
