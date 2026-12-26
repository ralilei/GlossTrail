import type { VaultAdapter, VaultEntry } from "./adapter-contracts";
import { inspectOrdinaryHighlightMaintenanceEvidence } from "./bootstrap-responsibilities";
import { inspectBookNoteIdentityV3 } from "./book-notes-v3";
import { createDomainError, errorResult, isResult, isSafeRelativePath, isStableId, okResult, securityRejected,
  type DomainError, type OperationContext, type Result } from "./contracts";
import { artifactBasename, isJsonStagingRoot, portableSourcePathKey, workspacePaths } from "./v3-paths";

class Refusal extends Error {
  constructor(readonly reason: DomainError) { super(reason.message); }
}
const conflict = (message: string) =>
  new Refusal(createDomainError('conflict', { message }));

/** Cold-path gate only: canonical records alone cannot rule out retained evidence. */
export async function verifyNoRetainedBookWork(
  vault: VaultAdapter, bookIds: readonly string[], context: OperationContext,
): Promise<Result<void>> {
  const operationId = context.operationId;
  const artifacts = workspacePaths(vault).V3_ARTIFACTS;
  const take = <T>(r: Result<T>): T => {
    if (!isResult(r) || r.operationId !== operationId)
      throw new Refusal(securityRejected('Invalid retained Book work inspection result'));
    if (!r.ok) throw new Refusal(r.error);
    if (context.signal.aborted) throw new Refusal(createDomainError('cancelled'));
    return r.value;
  };
  const list = async (directory: string): Promise<readonly VaultEntry[]> => {
    const entries = take(await vault.list(directory, context));
    const prefix = `${directory}/`;
    if (entries.some(e => !e || !isSafeRelativePath(e.path) || !e.path.startsWith(prefix)
      || e.path.slice(prefix.length).includes('/') || (e.kind !== 'file' && e.kind !== 'folder'))) {
      throw conflict('Staging members are unverified');
    }
    return entries;
  };
  const match = (entries: readonly VaultEntry[], path: string) => {
    const key = portableSourcePathKey(path);
    return entries.filter(entry => portableSourcePathKey(entry.path) === key);
  };
  const listFolder = (entries: readonly VaultEntry[], path: string): Promise<readonly VaultEntry[]> => {
    const hits = match(entries, path);
    if (!hits.length) return Promise.resolve([]);
    if (hits.length !== 1 || hits[0].path !== path || hits[0].kind !== 'folder')
      throw conflict('A staging directory is ambiguous');
    return list(path);
  };

  try {
    if (!vault.listJsonStagingRoots)
      throw new Refusal(createDomainError('unsupported', { message: 'Retained Book work inspection is unavailable' }));
    if (bookIds.some(id => !isStableId(id))) throw new Refusal(securityRejected('Invalid retained Book work identity'));
    const roots = take(await vault.listJsonStagingRoots(context));
    const names = new Set<string>();
    const ids = [...new Set(bookIds)];
    const owners = new Set(ids.map(id => id.toLowerCase()));

    for (const root of roots) {
      if (!root || root.kind !== 'folder' || !isJsonStagingRoot(root.path))
        throw conflict('Staging root is unverified');
      const name = artifactBasename(root.path), lower = name.toLowerCase();
      if ((root.path !== name && root.path !== `${artifacts}/${name}`) || names.has(lower))
        throw conflict('Staging identity is ambiguous');
      names.add(lower);
      const members = await list(root.path);

      for (const id of ids) {
        const path = `${root.path}/${id}.highlight.json`;
        const settledPath = `${root.path}/${id}.highlight-settled.json`;
        const evidence = match(members, path), settled = match(members, settledPath);
        if (!evidence.length && !settled.length) continue;
        if (evidence.length !== 1 || settled.length !== 1 || evidence[0].path !== path ||
            settled[0].path !== settledPath || evidence[0].kind !== 'file' || settled[0].kind !== 'file')
          throw conflict('The selected Book has unsettled highlight evidence');
        take(await inspectOrdinaryHighlightMaintenanceEvidence(
          vault, root.path, id, { ...context, bookId: id }, true,
        ));
      }

      const workspace = await listFolder(members, `${root.path}/workspace`);
      for (const name of ['books', 'states']) {
        const directory = `${root.path}/workspace/${name}`;
        const entries = await listFolder(workspace, directory);
        if (ids.some(id => ['.json', '.json.old'].some(suffix =>
          match(entries, `${directory}/${id}${suffix}`).length > 0)))
          throw conflict('The selected Book or State has retained replacement evidence');
      }
      // Inspect both original slots on this root before touching the next root.
      const notes = `${root.path}/notes`;
      const entries = await listFolder(members, notes);
      const slots = [...match(entries, `${notes}/previous.md`), ...match(entries, `${notes}/proposed.md`)];
      for (const entry of slots) {
        if (entry.kind !== 'file') throw conflict('A retained Note working-copy slot is ambiguous');
        const note = inspectBookNoteIdentityV3(take(await vault.read(entry.path, context)));
        if (note.ok && owners.has(note.value.bookId.toLowerCase())) {
          throw conflict('The selected Note has retained working-copy evidence');
        }
      }
    }
    return okResult(operationId, undefined);
  } catch (error) {
    return error instanceof Refusal ? errorResult(operationId, error.reason) :
      errorResult(operationId, createDomainError('failed', {
        message: 'Could not inspect retained Book work', cause: error,
      }));
  }
}
