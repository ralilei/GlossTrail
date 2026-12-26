import type { VaultAdapter } from "./adapter-contracts";
import { bookNoteOwnershipFiles, bookNoteOwnershipKey, type BookNoteOwnershipFile } from "./book-note-ownership";
import { parseSemanticBookNoteV3 } from "./book-notes-v3-semantic";
import { createDomainError, errorResult, okResult, securityRejected, type OperationContext, type Result } from "./contracts";
import { openNoteClaimHandoff } from "./workspace-artifacts-note-rename";
import { workspacePaths } from "./v3-paths";
import type { WorkspaceWriteScope } from "./workspace-marker-guard";

/** Exact evidence from one G4 event chain. Authority also requires the active Book and its workspace's ownership proof. */
export interface BookNoteRenameProof {
  paths: readonly string[];
  markerBytes: Uint8Array;
  targetBytes: Uint8Array;
  /** Observable only during the original attempt; never grants a new write at a successor path. */
  continued(this: void): boolean;
}

export interface BookNoteRenameSettlement {
  checkBeforeActivation(context: OperationContext): Promise<Result<true>>;
  finishActivatedRename(context: OperationContext, checkActiveBook: () => Promise<Result<true>>): Promise<Result<true>>;
}

type BookNoteRenameInput = {
  bookId: string; workspaceId: string; oldNotePath: string; nextNotePath: string;
  proof: BookNoteRenameProof;
};

function validateRenameAuthority(
  location: ReturnType<typeof workspacePaths>, paths: readonly string[], bookId: string,
  oldNotePath: string, nextNotePath: string, original: OperationContext,
): boolean {
  const prefix = `${location.V3_ROOT}/`;
  if (original.bookId !== bookId || oldNotePath === nextNotePath || paths.length < 2 || paths.length > 32) return false;
  if (new Set(paths).size !== paths.length || !paths.slice(0, -1).includes(`${prefix}${oldNotePath}`) ||
      paths.at(-1) !== `${prefix}${nextNotePath}`) return false;
  return !paths.some(path => !location.pattern(/^notes\/[^/:]+\.md$/).test(path) || location.validateV3PhysicalPath(path));
}

async function readRenameExact(
  vault: VaultAdapter, path: string, expected: Uint8Array, ctx: OperationContext,
  mismatch: () => Result<never>,
): Promise<Result<true>> {
  const read = await vault.read(path, ctx);
  if (!read.ok) return read;
  if (read.value.length !== expected.length || !read.value.every((byte, index) => byte === expected[index])) return mismatch();
  return okResult(ctx.operationId, true);
}

export async function prepareBookNoteRename(
  vault: VaultAdapter, input: BookNoteRenameInput, context: OperationContext, scope: WorkspaceWriteScope,
): Promise<Result<BookNoteRenameSettlement>> {
  const location = workspacePaths(vault);
  const { bookId, workspaceId, oldNotePath, nextNotePath } = input;
  const proof = input.proof;
  const authorized = vault.activateBookNoteOwnershipIfUnchanged?.bind(vault);
  const fail = (message: string): Result<never> => errorResult(context.operationId, createDomainError("conflict", { message }));
  const prefix = `${location.V3_ROOT}/`;
  const paths = [...proof.paths];
  if (!authorized || !validateRenameAuthority(location, paths, bookId, oldNotePath, nextNotePath, context)) {
    return errorResult(context.operationId, securityRejected("Invalid or unsupported BookNotes rename authority"));
  }
  const marker = Uint8Array.from(proof.markerBytes), target = Uint8Array.from(proof.targetBytes);
  const before = await bookNoteOwnershipFiles(workspaceId, bookId, oldNotePath);
  const after = await bookNoteOwnershipFiles(workspaceId, bookId, nextNotePath);
  const oldPathSlot = before[0], nextPathSlot = after[0];
  const sameSlot = oldPathSlot.path === nextPathSlot.path;
  const opened = sameSlot ? undefined : await openNoteClaimHandoff(vault, oldPathSlot, workspaceId, nextNotePath, context, scope);
  if (opened && !opened.ok) return opened;
  const handoff = opened?.value;
  const oldCollisionKey = bookNoteOwnershipKey(oldNotePath);
  const candidateSlots = await Promise.all(paths.map(path => {
    const relative = path.slice(prefix.length);
    if (bookNoteOwnershipKey(relative) === oldCollisionKey) return Promise.resolve(undefined);
    return bookNoteOwnershipFiles(workspaceId, bookId, relative).then(files => `${prefix}${files[0].path}`);
  }));
  const vacantSlots = new Set(candidateSlots.filter((path): path is string => path !== undefined));
  const targetPath = paths[paths.length - 1];
  const readExact = (path: string, expected: Uint8Array, ctx: OperationContext) =>
    readRenameExact(vault, path, expected, ctx, () => fail("BookNotes rename evidence changed"));
  const claimsMatch = async (files: readonly BookNoteOwnershipFile[], ctx: OperationContext): Promise<Result<true>> => {
    for (const file of files) {
      const check = await readExact(`${prefix}${file.path}`, file.bytes, ctx);
      if (!check.ok) return check;
    }
    return okResult(ctx.operationId, true);
  };
  const checkVacant = async (vacant: Iterable<string>, ctx: OperationContext): Promise<Result<true>> => {
    for (const path of vacant) {
      const exists = await vault.exists(path, ctx);
      if (!exists.ok) return exists;
      if (exists.value) return fail("BookNotes rename path or ownership slot is occupied");
    }
    return okResult(ctx.operationId, true);
  };
  const markerMatches = (ctx: OperationContext) => readExact(location.V3_MARKER, marker, ctx);
  const parsed = await parseSemanticBookNoteV3(target, bookId, workspaceId);
  if (!parsed.ok || new Set(parsed.value.units.map(unit => unit.annotationId)).size !== parsed.value.units.length) {
    return errorResult(context.operationId, securityRejected("Invalid or ambiguous BookNotes rename destination"));
  }
  const checkBeforeActivation = async (ctx: OperationContext): Promise<Result<true>> => {
    const binding = await claimsMatch(before, ctx);
    if (!binding.ok) return binding;
    if (handoff) {
      const available = await handoff.checkVacant(ctx);
      if (!available.ok) return available;
    }
    const vacancy = await checkVacant([...paths.slice(0, -1), ...vacantSlots], ctx);
    if (!vacancy.ok) return vacancy;
    const moved = await readExact(targetPath, target, ctx);
    if (!moved.ok) return moved;
    const proofMarker = await markerMatches(ctx);
    return proofMarker.ok ? scope.check(ctx) : proofMarker;
  };
  const replace = async (old: BookNoteOwnershipFile, next: BookNoteOwnershipFile, ctx: OperationContext): Promise<Result<true>> => {
    const path = `${prefix}${old.path}`;
    const written = await authorized(path, old.bytes, next.bytes, ctx, scope.current);
    if (!written.ok) return written;
    if (written.value.path !== path || written.value.activation !== "applied") return fail("Unverified BookNotes conditional ownership receipt");
    return readExact(path, next.bytes, ctx);
  };
  const finishActivatedRename: BookNoteRenameSettlement["finishActivatedRename"] = async (ctx, checkActiveBook) => {
    const checkLiveCommit = async (): Promise<Result<true>> => {
      // A genuine continuation may take the verified Markdown to the next name before readback.
      // Finish only this activation's recorded metadata; the successor needs its own G4 proof.
      const moved = await readExact(targetPath, target, ctx);
      if (!moved.ok) {
        const present = await vault.exists(targetPath, ctx);
        if (!present.ok || present.value || !proof.continued()) return moved;
      }
      const active = await checkActiveBook();
      if (!active.ok) return active;
      const proofMarker = await markerMatches(ctx);
      return proofMarker.ok ? scope.check(ctx) : proofMarker;
    };
    const oldClaims = await claimsMatch(before, ctx);
    if (!oldClaims.ok) return oldClaims;
    const live = await checkLiveCommit();
    if (!live.ok) return live;
    if (sameSlot) {
      const claimed = await replace(oldPathSlot, nextPathSlot, ctx);
      if (!claimed.ok) return claimed;
    } else {
      const vacant = await checkVacant([`${prefix}${nextPathSlot.path}`], ctx);
      if (!vacant.ok) return vacant;
      const markerCheck = await scope.check(ctx);
      if (!markerCheck.ok) return markerCheck;
      const claimed = await vault.create(`${prefix}${nextPathSlot.path}`, nextPathSlot.bytes, ctx, scope.current);
      if (!claimed.ok) return claimed;
      const observed = await claimsMatch([nextPathSlot], ctx);
      if (!observed.ok) return observed;
    }
    const stillLive = await checkLiveCommit();
    if (!stillLive.ok) return stillLive;
    const reverse = await replace(before[1], after[1], ctx);
    if (!reverse.ok) return reverse;
    if (handoff) {
      const retained = await handoff.preserve(ctx, checkLiveCommit);
      if (!retained.ok) return retained;
    }
    const committed = await claimsMatch(after, ctx);
    if (!committed.ok) return committed;
    return checkLiveCommit();
  };
  return okResult(context.operationId, { checkBeforeActivation, finishActivatedRename });
}

/** In a Markdown-owned workspace the Book reference is the only metadata that moves. */
export async function prepareMarkdownBookNoteRename(
  vault: VaultAdapter, input: BookNoteRenameInput, context: OperationContext,
): Promise<Result<BookNoteRenameSettlement>> {
  const location = workspacePaths(vault);
  const { bookId, workspaceId, oldNotePath, nextNotePath, proof } = input;
  const prefix = `${location.V3_ROOT}/`;
  const paths = proof.paths;
  const targetPath = `${prefix}${nextNotePath}`;
  if (!validateRenameAuthority(location, paths, bookId, oldNotePath, nextNotePath, context)) {
    return errorResult(context.operationId, securityRejected("Invalid Markdown BookNotes rename authority"));
  }
  const parsed = await parseSemanticBookNoteV3(proof.targetBytes, bookId, workspaceId);
  if (!parsed.ok) return errorResult(context.operationId, securityRejected("Invalid or ambiguous BookNotes rename destination"));
  const readExact = (path: string, expected: Uint8Array, ctx: OperationContext) =>
    readRenameExact(vault, path, expected, ctx, () => errorResult<never>(ctx.operationId,
      createDomainError("conflict", { message: "BookNotes rename evidence changed" })));
  const checkPrevious = async (ctx: OperationContext): Promise<Result<true>> => {
    for (const path of paths.slice(0, -1)) {
      const exists = await vault.exists(path, ctx);
      if (!exists.ok) return exists;
      if (exists.value) return errorResult(ctx.operationId, createDomainError("conflict", { message: "BookNotes rename old or intermediate name was recreated" }));
    }
    return okResult(ctx.operationId, true);
  };
  const checkBeforeActivation = async (ctx: OperationContext): Promise<Result<true>> => {
    const vacant = await checkPrevious(ctx);
    if (!vacant.ok) return vacant;
    const target = await readExact(targetPath, proof.targetBytes, ctx);
    return target.ok ? readExact(location.V3_MARKER, proof.markerBytes, ctx) : target;
  };
  const finishActivatedRename: BookNoteRenameSettlement["finishActivatedRename"] = async (ctx, checkActiveBook) => {
    const vacant = await checkPrevious(ctx);
    if (!vacant.ok) return vacant;
    const target = await readExact(targetPath, proof.targetBytes, ctx);
    if (!target.ok) {
      // A queued successor can move this exact, already proved name while the Book is activating.
      // A vacant target alone grants nothing; only the original G4 chain can finish this step.
      const present = await vault.exists(targetPath, ctx);
      if (!present.ok || present.value || !proof.continued()) return target;
    }
    const marker = await readExact(location.V3_MARKER, proof.markerBytes, ctx);
    return marker.ok ? checkActiveBook() : marker;
  };
  return okResult(context.operationId, { checkBeforeActivation, finishActivatedRename });
}
