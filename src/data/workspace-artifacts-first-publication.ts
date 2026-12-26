import type { WorkspaceWriteScope } from "./workspace-marker-guard";
import type { VaultAdapter } from "./adapter-contracts";
import { createDomainError, errorResult, operationContextError, type BookId, type OperationContext, type Result } from "./contracts";
import { artifactDiagnostic, describeArtifacts } from "./internal-artifact-tools";
import type { WriteReceipt } from "./reader-data-contracts";
import { sha256Hex } from "./source-bytes";
import { workspacePaths } from "./v3-paths";
import { retireSettledWorkingCopy } from "./working-copy-retirement";

type Publication = { kind: "initial-state"; bookId: BookId } | { kind: "epub-source"; sourcePath: string };

/** A create-only candidate disappears into one fixed canonical slot. Unlike Book updates,
 * neither operation ever owns a preimage. No entrypoint can open a discovered root for removal. */
export function openFirstPublication(
  vault: VaultAdapter,
  spec: Publication,
  operation: OperationContext,
  bytes: Uint8Array,
) {
  const contextError = operationContextError(operation);
  if (contextError) return contextError;
  if (operation.signal.aborted) return createDomainError('cancelled');
  if (
    spec.kind === 'initial-state' &&
    operation.bookId !== undefined &&
    operation.bookId !== spec.bookId
  ) {
    return createDomainError('conflict', { message: 'State candidate is outside this Book operation' });
  }

  const paths = workspacePaths(vault);
  const context = { ...operation };
  const id = crypto.randomUUID();
  const locations = describeArtifacts(
    spec.kind === 'initial-state'
      ? { kind: 'json-replacement', id, area: 'states', bookId: spec.bookId }
      : { kind: 'epub-source', id, sourcePath: spec.sourcePath },
    paths.V3_ROOT,
  );
  if ('code' in locations) return locations;

  const canonical = spec.kind === 'initial-state'
    ? paths.v3BookPath(spec.bookId, 'states')
    : paths.v3VaultPath(spec.sourcePath);
  if (typeof canonical !== 'string') return canonical;

  const { root, directories, slots } = locations[0];
  const candidate = slots[0].path;
  const previousSlot = slots[1]?.path;
  // Keep one private byte snapshot and memoize its digest for source cleanup guards.
  const expected = Uint8Array.from(bytes);
  let phase: 'fresh' | 'creating' | 'staged' | 'publishing' | 'published' | 'settled' = 'fresh';
  let marker: Uint8Array;
  let scope: WorkspaceWriteScope;
  let digest: Promise<string> | undefined;

  const sha256 = (): Promise<string> => (digest ??= sha256Hex(expected));
  const refuse = (message: string) =>
    errorResult<never>(context.operationId, createDomainError('conflict', { message }));

  function retained(reason: 'cancelled' | 'safe-cleanup-unavailable' | 'not-published'): WriteReceipt {
    return {
      cleanup: {
        status: 'retained',
        path: root,
        reason,
        diagnostic: artifactDiagnostic({
          kind: 'json-replacement',
          phase: 'retirement',
          disposition: 'retained',
          context,
          path: root,
          error: createDomainError(
            reason === 'cancelled' ? 'cancelled'
              : reason === 'safe-cleanup-unavailable' ? 'unsupported'
              : 'conflict',
          ),
        }),
      },
    };
  }

  return {
    root,
    candidate,
    previousSlot,
    sha256,
    byteSize: expected.length,
    matches(observed: Uint8Array): boolean {
      return expected.length === observed.length && expected.every((byte, i) => byte === observed[i]);
    },
    async create(markerBytes: Uint8Array, writeScope: WorkspaceWriteScope): Promise<Result<WriteReceipt>> {
      if (phase !== 'fresh') return refuse('Candidate already allocated');
      phase = 'creating';
      marker = Uint8Array.from(markerBytes);
      scope = writeScope;

      const exists = await vault.exists(root, context);
      if (!exists.ok) return exists;
      if (exists.value) return refuse('Candidate root already exists');
      for (const path of directories) {
        const checked = await scope.check(context);
        if (!checked.ok) return checked;
        const created = await vault.mkdir(path, context, scope.current);
        if (!created.ok) return created;
      }
      const checked = await scope.check(context);
      if (!checked.ok) return checked;
      const created = await vault.create(candidate, expected, context, scope.current);
      if (created.ok) phase = 'staged';
      return created;
    },
    readCandidate: (ctx: OperationContext) => vault.read(candidate, ctx),
    async publish(): Promise<Result<WriteReceipt>> {
      if (phase !== 'staged') return refuse('Candidate not ready for publication');
      // A lost host reply is not a lease to retry the create-only move.
      phase = 'publishing';
      const published = await vault.rename(candidate, canonical, context, true, scope.current);
      if (published.ok) phase = 'published';
      return published;
    },
    async settleVerified(): Promise<WriteReceipt> {
      if (phase !== 'published') return retained('not-published');
      phase = 'settled';
      if (context.signal.aborted) return retained('cancelled');
      if (!vault.removeSettledWorkingCopy && !vault.retireWorkingCopy) {
        return retained('safe-cleanup-unavailable');
      }
      const guard = spec.kind === 'epub-source'
        ? { path: canonical, sha256: await sha256(), byteSize: expected.length }
        : { path: canonical, expectedRaw: expected };
      return retireSettledWorkingCopy(vault, {
        kind: 'json-replacement',
        root,
        directories,
        files: [],
        guards: [{ path: paths.V3_MARKER, expectedRaw: marker }, guard],
      }, context, scope.current);
    },
  };
}
