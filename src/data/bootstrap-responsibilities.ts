import { portableSourcePathKey, workspacePaths } from "./v3-paths";
import { bookNoteOwnershipFiles, decodeBookNoteOwnershipClaim, isBookNoteOwnershipLeaf } from "./book-note-ownership";
import type { VaultAdapter, VaultEntry } from "./adapter-contracts";
import { inspectAssetImportResponsibility } from "./asset-import";
import { observeBookRecordImport, recordImportMember, recordImportPaths } from "./book-record-import-evidence";
import { inspectImportCheckpointResponsibility } from "./import-checkpoint";
import { inspectBootstrapCandidateResponsibility } from "./bootstrap-publication";
import { artifactBasename, isAssetImportRoot, isImportStageRoot, isJsonStagingRoot } from "./v3-paths";
import { createDomainError, errorResult, isResult, isSafeRelativePath, okResult, operationContextError, type DomainError, type OperationContext, type Result } from "./contracts";
import { inspectBookNoteIdentityV3 } from "./book-notes-v3";
import { validateBookDocumentV3, validateReadingStateV3, validateWorkspaceMarkerV3 } from "./v3-models";
import { decodeOrdinaryHighlightEvidence, equalHighlightBytes, highlightDigest, ordinaryHighlightArtifact, ordinaryHighlightTerminalBytes } from "./highlight-transaction";
import { decodeBookNoteAuthorityMarker, ordinaryHighlightNoteAuthority } from "./book-note-authority";
import { verifiesOrdinaryHighlightMarkdown } from "./ordinary-highlight-execution";

class DutyFailure extends Error { constructor(readonly detail: DomainError) { super(detail.message); } }

/** A retained transaction is read-only here. A historical settlement is not a proof about
 * later live assets; without it, only an independently verified current terminal pair suffices. */
export async function inspectOrdinaryHighlightMaintenanceEvidence(
  vault: VaultAdapter,
  root: string,
  bookId: string,
  context: OperationContext,
  hasTerminal = false,
): Promise<Result<void>> {
  const paths = workspacePaths(vault);
  const slot = `${root}/${bookId}.highlight.json`;

  const failed = (reason: string, cause?: unknown) =>
    errorResult<void>(context.operationId, createDomainError('partial', {
      message: reason,
      cause: { kind: 'bootstrap-duty', root, cause },
    }));

  async function checked<T>(pending: Promise<Result<T>>): Promise<T> {
    const result = await pending;
    if (!isResult(result) || result.operationId !== context.operationId) {
      throw new Error('invalid highlight maintenance observation');
    }
    if (!result.ok) throw new DutyFailure(result.error);
    if (context.signal.aborted) throw new DutyFailure(createDomainError('cancelled'));
    return result.value;
  }

  const read = async (path: string): Promise<Uint8Array> =>
    Uint8Array.from(await checked(vault.read(path, context)));

  try {
    if (
      typeof paths.v3BookPath(bookId, 'books') !== 'string' ||
      !root.startsWith(`${paths.V3_ARTIFACTS}/`) ||
      !isJsonStagingRoot(root) ||
      paths.validateV3PhysicalPath(slot)
    ) {
      return failed('invalid retained highlight transaction scope');
    }

    const [retained, markerRaw] = await Promise.all([read(slot), read(paths.V3_MARKER)]);
    const marker = decodeBookNoteAuthorityMarker(markerRaw);
    if (!marker) return failed('retained highlight transaction has no matching workspace');

    const evidence = decodeOrdinaryHighlightEvidence(retained, {
      bookId,
      workspaceId: marker.workspaceId,
    });
    if (!evidence || !equalHighlightBytes(evidence.marker, markerRaw)) {
      return failed('retained highlight transaction evidence does not match its workspace');
    }

    const { binding, change } = evidence;
    const authority = ordinaryHighlightNoteAuthority(vault, marker, change.before);
    if (!authority || authority.binding.notePath !== binding.notePath) {
      return failed('retained highlight transaction note binding is unsafe or changed');
    }

    const layout = await ordinaryHighlightArtifact(
      paths.V3_ROOT, binding.workspaceId, bookId, change.kind, change.annotationId,
    );
    if (layout.root !== root || layout.slots[0].path !== slot) {
      return failed('retained highlight transaction address changed');
    }

    const terminal = layout.slots[1].path;
    const members = new Set(hasTerminal ? [slot, terminal] : [slot]);
    const guards: Array<[string, Uint8Array]> = [
      [paths.V3_MARKER, markerRaw],
      [slot, retained],
    ];

    if (hasTerminal) {
      const actual = await read(terminal);
      if (!equalHighlightBytes(actual, await ordinaryHighlightTerminalBytes(root, binding, retained))) {
        return failed('retained highlight settlement does not bind the original evidence');
      }
      guards.push([terminal, actual]);
    } else {
      const { bookPath, notePath, proveOwnership } = authority;
      const [bookRaw, note] = await Promise.all([
        read(bookPath),
        checked(authority.readNote(context)),
      ]);
      const currentNote = note.bytes;
      if (!equalHighlightBytes(bookRaw, new TextEncoder().encode(JSON.stringify(change.final)))) {
        return failed('retained highlight transaction does not prove the exact final Book bytes');
      }
      if (await highlightDigest(currentNote) !== evidence.noteAfterSha256) {
        return failed('retained highlight transaction does not prove the exact final Markdown bytes');
      }
      if (!await verifiesOrdinaryHighlightMarkdown(change, binding, evidence.beforeNote, currentNote)) {
        return failed('retained highlight transaction does not prove its final Markdown unit');
      }
      if (proveOwnership) {
        const ownership = await checked(proveOwnership(context));
        for (const proof of ownership) guards.push([proof.path, proof.expectedRaw]);
      }
      guards.push([bookPath, bookRaw], [notePath, currentNote]);
    }

    const unchanged = await Promise.all(guards.map(async ([path, expectedRaw]) =>
      equalHighlightBytes(expectedRaw, await read(path)),
    ));
    const children = await checked(vault.list(root, context));
    if (
      unchanged.includes(false) ||
      children.length !== members.size ||
      children.some(child => child.kind !== 'file' || !members.delete(child.path))
    ) {
      return failed('retained highlight transaction changed during maintenance inspection');
    }
    return okResult(context.operationId, undefined);
  } catch (cause) {
    return failed(
      'retained highlight transaction could not be independently settled',
      cause instanceof DutyFailure ? cause.detail : cause,
    );
  }
}

/** Inspect only the top level of staging folders. An interrupted operation may
 * have written its preimage but no Book yet, or both assets but no terminal.
 * Neither phase can be discovered by looking for pending annotation rows. */
export async function outstandingBookHighlight(
  vault: VaultAdapter, bookId: string, context: OperationContext,
): Promise<Result<{ kind: "create" | "remove"; annotationId: string } | null>> {
  const paths = workspacePaths(vault);
  if (!vault.listJsonStagingRoots) return errorResult(context.operationId, createDomainError("unsupported", {
    message: "Retained highlight discovery is unavailable",
  }));
  let evidencePath: string | undefined;
  const failed = (message: string, cause?: unknown) => errorResult<never>(context.operationId, createDomainError("partial", {
    message, userAction: "resolve", cause: { evidencePath, cause },
  }));
  async function checked<T>(request: Promise<Result<T>>): Promise<T> {
    const result = await request;
    if (!isResult(result) || result.operationId !== context.operationId) throw new Error("Invalid highlight discovery result");
    if (!result.ok) throw new DutyFailure(result.error);
    if (context.signal.aborted) throw new DutyFailure(createDomainError("cancelled"));
    return result.value;
  }
  try {
    const roots = await checked(vault.listJsonStagingRoots(context));
    let found: { kind: "create" | "remove"; annotationId: string } | null = null;
    const seen = new Set<string>();
    for (const entry of roots) {
      const root = entry.path;
      if (!isJsonStagingRoot(root) || entry.kind !== "folder") return failed("Invalid highlight staging directory");
      const name = artifactBasename(root);
      const key = portableSourcePathKey(name);
      if ((root !== name && root !== paths.V3_ARTIFACTS + "/" + name) || seen.has(key))
        return failed("Ambiguous highlight staging directory");
      seen.add(key);
      const slot = root + "/" + bookId + ".highlight.json";
      const terminal = root + "/" + bookId + ".highlight-settled.json";
      const children = await checked(vault.list(root, context));
      const prefix = root + "/";
      if (children.some(child => !isSafeRelativePath(child.path) || !child.path.startsWith(prefix)
        || child.path.slice(prefix.length).includes("/") || (child.kind !== "file" && child.kind !== "folder")))
        return failed("Unverified highlight staging member");
      const names = [portableSourcePathKey(slot), portableSourcePathKey(terminal)];
      if (!children.some(child => names.includes(portableSourcePathKey(child.path)))) continue;
      evidencePath = slot;
      const settled = children.some(child => child.path === terminal);
      if (children.length !== (settled ? 2 : 1) || !children.some(child => child.path === slot)
        || children.some(child => child.kind !== "file")) return failed("Ambiguous highlight recovery evidence");
      if (settled) {
        const proof = await inspectOrdinaryHighlightMaintenanceEvidence(vault, root, bookId, context, true);
        if (!proof.ok) return proof;
        continue;
      }
      if (found) return failed("More than one highlight needs explicit reconciliation for this book");
      const [raw, marker] = await Promise.all([checked(vault.read(slot, context)), checked(vault.read(paths.V3_MARKER, context))]);
      const owner = decodeBookNoteAuthorityMarker(marker);
      const evidence = owner && decodeOrdinaryHighlightEvidence(raw, { bookId, workspaceId: owner.workspaceId });
      if (!evidence || !equalHighlightBytes(evidence.marker, marker)) return failed("Original highlight recovery evidence changed; never replay");
      const { kind, annotationId } = evidence.change;
      const layout = await ordinaryHighlightArtifact(paths.V3_ROOT, evidence.binding.workspaceId, bookId, kind, annotationId);
      if (layout.root !== root || layout.slots[0].path !== slot) return failed("Unexpected highlight recovery address");
      found = { kind, annotationId };
    }
    return okResult(context.operationId, found);
  } catch (cause) {
    if (cause instanceof DutyFailure && cause.detail.code === "cancelled") return errorResult(context.operationId, cause.detail);
    return failed("Could not verify pending highlights for this book", cause instanceof DutyFailure ? cause.detail : cause);
  }
}

/** A finite read-only admission check, not a collector or a new history registry. Completed
 * records are checked against their own protocol proof, never against later live payload edits. */
export async function inspectBootstrapResponsibilities(
  vault: VaultAdapter,
  context: OperationContext,
  ownCandidateRoot?: string,
): Promise<Result<void>> {
  const { V3_ROOT, V3_ARTIFACTS, V3_MARKER } = workspacePaths(vault);
  const contextError = operationContextError(context);
  if (contextError) return errorResult<void>(context.operationId, contextError);

  const failed = (message: string, root?: string): Result<void> =>
    errorResult<void>(context.operationId, createDomainError('partial', {
      message,
      cause: { kind: 'bootstrap-duty', ...(root ? { root } : {}) },
    }));

  try {
    if (
      !vault.listAssetImportRoots ||
      !vault.listImportStageRoots ||
      !vault.listJsonStagingRoots
    ) {
      return errorResult<void>(context.operationId, createDomainError('unsupported', {
        message: 'typed bootstrap responsibility discovery unavailable',
      }));
    }

    async function checked<T>(pending: Promise<Result<T>>): Promise<T> {
      const result = await pending;
      if (!isResult(result) || result.operationId !== context.operationId) {
        throw new DutyFailure(createDomainError('security-rejected', {
          message: 'bootstrap duty provider returned another operation',
        }));
      }
      if (!result.ok) throw new DutyFailure(result.error);
      if (context.signal.aborted) throw new DutyFailure(createDomainError('cancelled'));
      return result.value;
    }

    async function roots(
      pending: Promise<Result<readonly VaultEntry[]>>,
      valid: (path: unknown) => boolean,
    ): Promise<readonly VaultEntry[]> {
      const entries = await checked(pending);
      const names = new Set<string>();
      for (const entry of entries) {
        const name = artifactBasename(entry.path).toLowerCase();
        if (!valid(entry.path) || names.has(name) || entry.kind !== 'folder') {
          throw new DutyFailure(createDomainError('conflict', {
            message: 'ambiguous typed bootstrap duty discovery',
          }));
        }
        names.add(name);
      }
      return entries;
    }

    const parseJson = (bytes: Uint8Array): unknown =>
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

    function sameBytes(first: ArrayLike<number>, second: ArrayLike<number>): boolean {
      if (first.length !== second.length) return false;
      for (let i = 0; i < first.length; i++) {
        if (first[i] !== second[i]) return false;
      }
      return true;
    }

    for (const entry of await roots(vault.listAssetImportRoots(context), isAssetImportRoot)) {
      const duty = await checked(inspectAssetImportResponsibility(vault, entry.path, context));
      if (duty.pending) return failed('unsettled P1 asset import blocks bootstrap', entry.path);
    }

    for (const entry of await roots(vault.listImportStageRoots(context), isImportStageRoot)) {
      const duty = await checked(inspectImportCheckpointResponsibility(vault, entry.path, context));
      if (duty.pending) return failed('unsettled EPUB import blocks bootstrap', entry.path);
    }

    for (const entry of await roots(vault.listJsonStagingRoots(context), isJsonStagingRoot)) {
      const root = entry.path;
      if (root === ownCandidateRoot) continue;

      if (root.startsWith(`${V3_ROOT}/workspace/artifacts/`)) {
        const duty = await checked(inspectBootstrapCandidateResponsibility(vault, root, context));
        if (!duty.pending) continue;
        // Known intent and terminal names must not be reclassified as generic preimages.
        if (
          (await checked(vault.exists(`${root}/bootstrap.json`, context))) ||
          (await checked(vault.exists(`${root}/settled.json`, context)))
        ) {
          return failed('unsettled bootstrap intent blocks a new operation', root);
        }
      }

      const queue = [root];
      const seen = new Set<string>();
      const files: string[] = [];
      while (queue.length > 0) {
        const directory = queue.shift()!;
        const children = await checked(vault.list(directory, context));
        for (const child of children) {
          if (seen.has(child.path)) return failed('duplicate JSON working-copy member', root);
          seen.add(child.path);
          const relative = child.path.slice(root.length + 1);
          const prefix = `${directory}/`;
          if (!child.path.startsWith(prefix) || child.path.slice(prefix.length).includes('/')) {
            return failed('aliased JSON working-copy member', root);
          }
          if (
            child.kind === 'folder' && (
              relative === 'library' ||
              relative === 'notes' ||
              relative === 'workspace' ||
              relative === 'workspace/books' ||
              relative === 'workspace/states' ||
              (relative === 'workspace/highlights' && root.startsWith(`${V3_ARTIFACTS}/`))
            )
          ) {
            queue.push(child.path);
          } else if (child.kind === 'file') {
            files.push(relative);
          } else {
            return failed('unknown JSON working-copy member', root);
          }
        }
      }

      if (files.some(relative => recordImportMember.test(relative))) {
        const matching = files.filter(relative => recordImportMember.test(relative));
        const id = recordImportMember.exec(matching[0])![1];
        if (recordImportPaths(vault, id).root !== root || seen.size !== matching.length) {
          return failed('unknown or mixed reading-record import evidence', root);
        }
        const observation = await checked(observeBookRecordImport(vault, id, context));
        if (!observation || !observation.settled) {
          return failed('unsettled reading-record import blocks bootstrap', root);
        }
        continue;
      }

      if (files.some(relative => /\.highlight(?:-settled)?\.json$/.test(relative))) {
        const original = files.find(relative => /^([A-Za-z0-9_-]{1,128})\.highlight\.json$/.test(relative));
        if (!original) return failed('highlight transaction settlement has no original evidence', root);
        const bookId = original.slice(0, -'.highlight.json'.length);
        const hasTerminal = files.includes(`${bookId}.highlight-settled.json`);
        if (seen.size !== (hasTerminal ? 2 : 1) || files.length !== seen.size) {
          return failed('unknown or mixed highlight transaction evidence', root);
        }
        await checked(inspectOrdinaryHighlightMaintenanceEvidence(vault, root, bookId, context, hasTerminal));
        continue;
      }

      if (seen.has(`${root}/workspace/highlights`)) {
        if (files.length === 0 && seen.size === 2) continue;
        return failed('unclassified historical highlight transaction evidence', root);
      }

      for (const relative of files) {
        const replacement = /^workspace\/(books|states)\/([A-Za-z0-9_-]{1,128})\.json\.old$/.exec(relative);
        if (replacement) {
          const [, area, bookId] = replacement;
          const canonical = `${V3_ROOT}/workspace/${area}/${bookId}.json`;
          if (!(await checked(vault.exists(canonical, context)))) {
            return failed('canonical JSON missing with retained replacement evidence', root);
          }
          const document = parseJson(await checked(vault.read(canonical, context)));
          if (area === 'states') {
            const state = validateReadingStateV3(document);
            if (!state.ok || state.value.bookId !== bookId) {
              return failed('state replacement authority unavailable', root);
            }
          } else {
            const book = validateBookDocumentV3(document);
            if (
              !book.ok || book.value.bookId !== bookId ||
              !book.value.annotations.every(annotation => annotation.projectionState === 'consistent') ||
              book.value.tombstones?.some(tombstone => tombstone.status === 'pending')
            ) {
              return failed('knowledge replacement remains pending', root);
            }
          }
          continue;
        }

        if (/^workspace\/books\/[0-9a-f]{64}\.note-owner$/.test(relative)) {
          if (files.length !== 1 || seen.size !== 3 || !root.startsWith(`${V3_ARTIFACTS}/`)) {
            return failed('unknown or mixed G4 BookNotes retention evidence', root);
          }
          const retiredPath = `${root}/${relative}`;
          const retiredBytes = Uint8Array.from(await checked(vault.read(retiredPath, context)));
          const old = await decodeBookNoteOwnershipClaim(relative, retiredBytes);
          const markerBytes = Uint8Array.from(await checked(vault.read(V3_MARKER, context)));
          const marker = validateWorkspaceMarkerV3(parseJson(markerBytes));
          if (
            !old || !marker.ok || marker.value.schemaVersion !== 2 ||
            marker.value.workspaceId !== old.workspaceId
          ) {
            return failed('retained G4 BookNotes claim has no matching workspace', root);
          }

          const bookPath = `${V3_ROOT}/workspace/books/${old.bookId}.json`;
          const bookBytes = Uint8Array.from(await checked(vault.read(bookPath, context)));
          const book = validateBookDocumentV3(parseJson(bookBytes));
          if (!book.ok || book.value.bookId !== old.bookId || book.value.note.path === old.notePath) {
            return failed('retained G4 BookNotes claim lacks its canonical successor', root);
          }
          const slots = await bookNoteOwnershipFiles(old.workspaceId, old.bookId, book.value.note.path);
          for (const slot of slots) {
            const actual = await checked(vault.read(`${V3_ROOT}/${slot.path}`, context));
            if (!sameBytes(actual, slot.bytes)) {
              return failed('canonical G4 BookNotes ownership is not paired', root);
            }
          }
          if (
            !sameBytes(await checked(vault.read(bookPath, context)), bookBytes) ||
            !sameBytes(await checked(vault.read(V3_MARKER, context)), markerBytes) ||
            !sameBytes(await checked(vault.read(retiredPath, context)), retiredBytes)
          ) {
            return failed('G4 BookNotes retention evidence changed during inspection', root);
          }
          continue;
        }

        if (relative === 'notes/previous.md') {
          const identity = inspectBookNoteIdentityV3(await checked(vault.read(`${root}/${relative}`, context)));
          if (!identity.ok) return failed('unclassified Markdown preimage blocks bootstrap', root);
          const bookId = identity.value.bookId;
          const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
          if (!(await checked(vault.exists(bookPath, context)))) {
            return failed('Markdown preimage has no canonical Book authority', root);
          }
          const book = validateBookDocumentV3(parseJson(await checked(vault.read(bookPath, context))));
          if (
            !book.ok || book.value.bookId !== bookId ||
            !(await checked(vault.exists(`${V3_ROOT}/${book.value.note.path}`, context)))
          ) {
            return failed('Markdown canonical is missing with retained preimage', root);
          }
          const canonicalIdentity = inspectBookNoteIdentityV3(
            await checked(vault.read(`${V3_ROOT}/${book.value.note.path}`, context)),
          );
          if (!canonicalIdentity.ok || canonicalIdentity.value.bookId !== bookId) {
            return failed('Markdown canonical identity is unavailable', root);
          }
          continue;
        }

        return failed('unconsumed or unknown JSON/knowledge candidate blocks bootstrap', root);
      }
    }

    const booksRoot = `${V3_ROOT}/workspace/books`;
    if (!ownCandidateRoot && (await checked(vault.exists(booksRoot, context)))) {
      const prefix = `${booksRoot}/`;
      for (const entry of await checked(vault.list(booksRoot, context))) {
        if (entry.kind !== 'file') continue;
        if (entry.path.startsWith(prefix) && isBookNoteOwnershipLeaf(entry.path.slice(prefix.length))) {
          continue;
        }
        const book = validateBookDocumentV3(parseJson(await checked(vault.read(entry.path, context))));
        if (
          !book.ok ||
          book.value.annotations.some(annotation => annotation.projectionState !== 'consistent') ||
          book.value.tombstones?.some(tombstone => tombstone.status === 'pending')
        ) {
          return failed('unsettled knowledge lifecycle blocks identity publication', entry.path);
        }
      }
    }

    return okResult(context.operationId, undefined);
  } catch (cause) {
    return errorResult<void>(context.operationId, createDomainError('partial', {
      message: 'bootstrap responsibilities could not be proven settled',
      cause: cause instanceof DutyFailure ? cause.detail : cause,
    }));
  }
}
