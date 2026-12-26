import type { VaultAdapter } from "./adapter-contracts";
import { bookNoteOwnershipFiles, decodeBookNoteOwnershipClaim, type BookNoteOwnershipFile } from "./book-note-ownership";
import { decodeBookNoteAuthorityMarker, readBookNoteOwnershipFiles } from "./book-note-authority";
import { validateBookDocumentV3 } from "./v3-models";
import { createDomainError, errorResult, okResult, operationContextError, type OperationContext, type Result } from "./contracts";
import { describeArtifacts } from "./internal-artifact-tools";
import { workspacePaths } from "./v3-paths";
import type { WorkspaceWriteScope } from "./workspace-marker-guard";

interface NoteClaimHandoff {
  checkVacant(context: OperationContext): Promise<Result<true>>;
  preserve(context: OperationContext, confirmNewBinding: () => Promise<Result<true>>): Promise<Result<true>>;
}

/** This artifact is retained evidence, not a Book preimage or a copy of the Markdown. Pin the
 * original claim before Book activation. Preparation is read-only and the single move has no inverse. */
export async function openNoteClaimHandoff(vault: VaultAdapter, input: BookNoteOwnershipFile, workspaceId: string,
  nextNotePath: string, operation: OperationContext, scope: WorkspaceWriteScope): Promise<Result<NoteClaimHandoff>> {
  const stamp = { ...operation };
  const invalid = operationContextError(stamp);
  if (invalid) return errorResult(stamp.operationId, invalid);
  const fail = (message: string): Result<never> => errorResult(stamp.operationId, createDomainError("conflict", { message }));
  if (!stamp.bookId || stamp.signal.aborted) return fail("Inactive Note claim handoff");
  if (!vault.captureNoteClaimHandoff) {
    return errorResult(stamp.operationId, createDomainError("unsupported", { message: "Note rename needs an original claim witness" }));
  }
  const paths = workspacePaths(vault);
  const relative = input.path;
  const expected = Uint8Array.from(input.bytes);
  const artifacts = describeArtifacts({ kind: "note-rename-claim", id: crypto.randomUUID(), claimPath: relative }, paths.V3_ROOT);
  if ("code" in artifacts) return errorResult(stamp.operationId, artifacts);
  const { root, directories, slots } = artifacts[0];
  const destination = slots[0].path;
  const source = `${paths.V3_ROOT}/${relative}`;
  const pin = await vault.captureNoteClaimHandoff(source, destination, expected, stamp);
  if (!pin.ok) return pin;
  const claim = await decodeBookNoteOwnershipClaim(relative, expected);
  if (pin.operationId !== stamp.operationId || claim?.bookId !== stamp.bookId || claim.workspaceId !== workspaceId || !pin.value.current()) return fail("Wrong Note claim or workspace");
  const bookPath = paths.v3BookPath(stamp.bookId, "books");
  if (typeof bookPath !== "string" || !/^notes\/[^/:]+\.md$/.test(nextNotePath) || paths.validateV3PhysicalPath(`${paths.V3_ROOT}/${nextNotePath}`)) return fail("Invalid Note rename destination");
  const successors = await bookNoteOwnershipFiles(workspaceId, stamp.bookId, nextNotePath);
  if (successors[0].path === relative) return fail("The same claim slot cannot be handed off");
  // A callback alone is not proof that the current claim can be moved. Confirm that the
  // canonical Book and both successor slots have taken over its responsibility.
  const verify = async (ctx: OperationContext, confirm: () => Promise<Result<true>>): Promise<Result<true>> => {
    const markerRead = await vault.read(paths.V3_MARKER, ctx);
    if (!markerRead.ok) return markerRead;
    const marker = decodeBookNoteAuthorityMarker(markerRead.value);
    if (marker?.schemaVersion !== 2 || marker.workspaceId !== workspaceId) return fail("Note claim workspace changed");

    const raw = await vault.read(bookPath, ctx);
    if (!raw.ok) return raw;
    try {
      const book = validateBookDocumentV3(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.value)));
      if (!book.ok || book.value.bookId !== stamp.bookId || book.value.note.path !== nextNotePath) {
        return fail("Published Book has not adopted the new Note binding");
      }
    } catch {
      return fail("Invalid Book during Note claim handoff");
    }
    const ownership = await readBookNoteOwnershipFiles(vault, successors, ctx);
    if (!ownership.ok) return ownership;
    const confirmed = await confirm();
    if (!confirmed.ok || confirmed.operationId !== stamp.operationId) return confirmed;
    const markerCheck = await scope.check(ctx);
    return markerCheck.ok ? confirmed : markerCheck;
  };
  let used = false;
  const current = (ctx: OperationContext) => ctx.bookId === stamp.bookId && ctx.operationId === stamp.operationId
    && ctx.generation === stamp.generation && !ctx.signal.aborted && scope.current() && pin.value.current();
  return okResult(stamp.operationId, {
    async checkVacant(ctx: OperationContext): Promise<Result<true>> {
      if (used || !current(ctx)) return fail("Note claim handoff is no longer current");
      const occupied = await vault.exists(root, ctx);
      if (!occupied.ok) return occupied;
      if (occupied.value || !current(ctx)) return fail("Note claim evidence root is occupied or stale");
      return okResult(stamp.operationId, true);
    },

    async preserve(ctx: OperationContext, confirmNewBinding: () => Promise<Result<true>>): Promise<Result<true>> {
      if (used || !current(ctx)) return fail("Note claim handoff is no longer current");
      // Consume before any wait; a late failure never permits replay of mkdir or move.
      used = true;
      const fresh = await vault.exists(root, ctx);
      if (!fresh.ok) return fresh;
      if (fresh.value) return fail("Note claim evidence root already exists");
      const first = await verify(ctx, confirmNewBinding);
      if (!first.ok) return first;
      if (first.operationId !== stamp.operationId) return fail("Mismatched Note claim confirmation");

      for (const directory of directories) {
        if (!current(ctx)) return fail("Old Note claim replaced during handoff");
        const markerCheck = await scope.check(ctx);
        if (!markerCheck.ok) return markerCheck;
        const made = await vault.mkdir(directory, ctx, () => current(ctx));
        if (!made.ok) return made;
      }
      const final = await verify(ctx, confirmNewBinding);
      if (!final.ok) return final;
      if (final.operationId !== stamp.operationId || !current(ctx)) return fail("Old Note claim changed before handoff");

      const moved = await pin.value.move(ctx, scope.current);
      if (!moved.ok) return moved;
      const uncertain = (): Result<never> => errorResult(stamp.operationId, createDomainError("partial", {
        message: "Old Note claim transfer could not be confirmed; preserve both locations", cause: { source, destination },
      }));
      if (moved.operationId !== stamp.operationId || moved.value.path !== destination) return uncertain();
      const observed = await vault.read(destination, ctx);
      const remaining = await vault.exists(source, ctx);
      if (!observed.ok || observed.value.length !== expected.length ||
          !expected.every((byte, index) => byte === observed.value[index]) || !remaining.ok || remaining.value) {
        return uncertain();
      }
      const markerCheck = await scope.check(ctx);
      return markerCheck.ok ? okResult(stamp.operationId, true) : uncertain();
    },
  });
}
