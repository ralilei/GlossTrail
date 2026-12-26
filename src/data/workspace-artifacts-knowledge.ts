import type { VaultAdapter, WorkingCopyEvidence } from "./adapter-contracts";
import { authorityBytesEqual, decodeBookNoteAuthorityMarker } from "./book-note-authority";
import {
  createDomainError, errorResult, isJsonObject, isResult, okResult, operationContextError, securityRejected,
  type BookId, type OperationContext, type Result,
} from "./contracts";
import { ordinaryHighlightArtifact, ordinaryHighlightTerminalBytes, type OrdinaryHighlightKind } from "./highlight-transaction";
import { describeArtifacts } from "./internal-artifact-tools";
import { validateBookNoteBinding, type BookNoteBinding, type MarkdownPatchReceipt, type WriteReceipt } from "./reader-data-contracts";
import { validateBookDocumentV3 } from "./v3-models";
import { watchWorkspaceMarker } from "./workspace-marker-guard";
import { workspacePaths } from "./v3-paths";
import { freezeWorkingCopyEvidence, matchesWorkingCopyEvidence, retireSettledWorkingCopy } from "./working-copy-retirement";

const conflict = (message: string) => createDomainError("conflict", { message });
const cancelled = () => createDomainError("cancelled");
const decoder = new TextDecoder("utf-8", { fatal: true });
type ByteDigest = Awaited<ReturnType<typeof freezeWorkingCopyEvidence>>;
type NoteEffect = Pick<MarkdownPatchReceipt, "annotationId" | "operation">;
type NoteCopy = { area: BookNotesArea; previous: ByteDigest | null; expected: ByteDigest; original: OperationContext };
type NoteOwner = { bookId: BookId; copies: NoteCopy[]; effects: Map<string, NoteEffect["operation"]>; finishing: boolean };

function checked<T>(result: Result<T>, context: OperationContext): Result<T> {
  if (!isResult(result) || result.operationId !== context.operationId) {
    return errorResult(context.operationId, securityRejected("Invalid knowledge artifact receipt"));
  }
  return result;
}

async function observeBytes(
  vault: VaultAdapter,
  path: string,
  context: OperationContext,
  copy = true,
): Promise<Result<Uint8Array>> {
  const result = checked(await vault.read(path, context), context);
  if (!result.ok) return result;
  if (Object.prototype.toString.call(result.value) !== "[object Uint8Array]") {
    return errorResult(context.operationId, securityRejected("Invalid knowledge artifact bytes"));
  }
  return okResult(context.operationId, copy ? Uint8Array.from(result.value) : result.value);
}

/** A private working area never gains authority from a discovered path. */
class BookNotesArea {
  private readonly notes: string;
  readonly paths: Readonly<{ stageRoot: string; staged: string; backup: string }>;

  private prepared = false;
  private preserveSent = false;
  private publishSent = false;

  constructor(
    private readonly vault: VaultAdapter,
    private readonly authority: Readonly<BookNoteBinding>,
    root: string,
    private readonly mode: "first" | "replace",
    private readonly current: () => boolean,
    private readonly expectedMarker?: Uint8Array,
  ) {
    const layouts = describeArtifacts(
      { kind: "book-notes", id: crypto.randomUUID() },
      root,
    );
    if ("code" in layouts) throw new Error("Invalid BookNotes artifact scope", { cause: layouts });
    const layout = layouts[0];
    this.notes = layout.directories[1];
    this.paths = Object.freeze({
      stageRoot: layout.root,
      staged: layout.slots[0].path,
      backup: layout.slots[1].path,
    });
  }

  async prepare(context: OperationContext): Promise<Result<true>> {
    const occupied = checked(
      await this.vault.exists(this.paths.stageRoot, context),
      context,
    );
    if (!occupied.ok) return occupied;
    if (occupied.value !== false) {
      return errorResult(
        context.operationId,
        conflict("generated BookNotes staging root is occupied"),
      );
    }

    if (context.signal.aborted || !this.current()) {
      return errorResult(context.operationId, cancelled());
    }
    const rootCreated = checked(
      await this.vault.mkdir(this.paths.stageRoot, context, this.current),
      context,
    );
    if (!rootCreated.ok) return rootCreated;

    if (context.signal.aborted || !this.current()) {
      return errorResult(context.operationId, cancelled());
    }
    const notesCreated = checked(await this.vault.mkdir(this.notes, context, this.current), context);
    if (!notesCreated.ok) return notesCreated;

    this.prepared = true;
    return okResult(context.operationId, true);
  }

  async preserve(bytes: Uint8Array, context: OperationContext): Promise<Result<true>> {
    if (
      !this.prepared ||
      this.preserveSent ||
      context.signal.aborted ||
      !this.current()
    ) {
      return errorResult(context.operationId, cancelled());
    }

    // A failed or uncertain create does not restore the one-shot permission.
    this.preserveSent = true;
    const path = this.mode === "first" ? this.paths.staged : this.paths.backup;
    const created = checked(
      await this.vault.create(path, Uint8Array.from(bytes), context, this.current),
      context,
    );
    if (!created.ok) return created;

    const observed = await observeBytes(this.vault, path, context);
    if (!observed.ok) return observed;
    if (!authorityBytesEqual(observed.value, bytes)) {
      return errorResult(
        context.operationId,
        conflict(
          this.mode === "first"
            ? "staged note readback mismatch"
            : "backup copy readback mismatch",
        ),
      );
    }

    return okResult(context.operationId, true);
  }

  readCandidate(context: OperationContext): Promise<Result<Uint8Array>> {
    return observeBytes(this.vault, this.paths.staged, context);
  }

  async publishFirstNote(context: OperationContext): Promise<Result<WriteReceipt>> {
    if (
      !this.prepared ||
      !this.preserveSent ||
      this.publishSent ||
      this.mode !== "first" ||
      !this.current() ||
      context.signal.aborted
    ) {
      return errorResult(context.operationId, cancelled());
    }

    this.publishSent = true;
    return checked(
      await this.vault.rename(
        this.paths.staged,
        this.authority.notePath,
        context,
        true,
        this.current,
      ),
      context,
    );
  }

  async capturePublished(
    before: Uint8Array | null,
    after: Uint8Array,
    original: OperationContext,
  ): Promise<NoteCopy> {
    const previous =
      before === null
        ? null
        : await freezeWorkingCopyEvidence(this.paths.backup, before);
    const expected = await freezeWorkingCopyEvidence(this.authority.notePath, after);
    return {
      area: this,
      previous,
      expected,
      original: { ...original },
    };
  }

  async retire(
    copy: NoteCopy,
    expected: ByteDigest,
    context: OperationContext,
    verify: (
      binding: BookNoteBinding,
      context: OperationContext,
      full: boolean,
    ) => Promise<Result<true>>,
    effects?: ReadonlyMap<string, NoteEffect["operation"]>,
    canRetire?: () => boolean,
    originalWatch?: ReturnType<typeof watchWorkspaceMarker>,
  ): Promise<Result<true>> {
    const marker = originalWatch ?? watchWorkspaceMarker(this.vault);
    try {
      return await this.retireWithMarker(copy, expected, context, verify, marker, effects, canRetire);
    } finally {
      if (!originalWatch) marker.close();
    }
  }

  private async retireWithMarker(
    copy: NoteCopy,
    expected: ByteDigest,
    context: OperationContext,
    verify: (
      binding: BookNoteBinding,
      context: OperationContext,
      full: boolean,
    ) => Promise<Result<true>>,
    markerWatch: ReturnType<typeof watchWorkspaceMarker>,
    effects?: ReadonlyMap<string, NoteEffect["operation"]>,
    canRetire?: () => boolean,
  ): Promise<Result<true>> {
    const workspace = workspacePaths(this.vault);
    if (expected.path !== this.authority.notePath) {
      return errorResult(context.operationId, conflict("BookNotes scope changed note path"));
    }

    const stageListing = checked(
      await this.vault.list(this.paths.stageRoot, context),
      context,
    );
    if (!stageListing.ok) return stageListing;
    if (stageListing.value.length !== 1 || stageListing.value[0].kind !== "folder"
      || stageListing.value[0].path !== this.notes) {
      return errorResult(
        context.operationId,
        conflict("unexpected staging root contents retained"),
      );
    }

    const notesListing = checked(await this.vault.list(this.notes, context), context);
    if (!notesListing.ok) return notesListing;
    const entries = notesListing.value;
    const expectedNotesContents = copy.previous === null ? entries.length === 0
      : entries.length === 1 && entries[0].kind === "file" && entries[0].path === this.paths.backup;
    if (!expectedNotesContents) {
      return errorResult(
        context.operationId,
        conflict("unexpected staging note contents retained"),
      );
    }

    if (copy.previous !== null) {
      const backupBytes = await observeBytes(this.vault, this.paths.backup, context);
      if (!backupBytes.ok) return backupBytes;
      if (
        !(await matchesWorkingCopyEvidence(backupBytes.value, copy.previous))
      ) {
        return errorResult(
          context.operationId,
          conflict("changed backup bytes retained"),
        );
      }
    }

    const fullyVerified = await verify(this.authority, context, true);
    if (!fullyVerified.ok) return fullyVerified;

    const activeBytes = await observeBytes(
      this.vault,
      this.authority.notePath,
      context,
    );
    if (!activeBytes.ok) return activeBytes;
    if (
      !(await matchesWorkingCopyEvidence(activeBytes.value, expected))
    ) {
      return errorResult(
        context.operationId,
        conflict("active note changed before cleanup; backup retained"),
      );
    }

    const settledVerified = await verify(this.authority, context, false);
    if (!settledVerified.ok) return settledVerified;

    const markerBytes = await observeBytes(this.vault, workspace.V3_MARKER, context);
    if (!markerBytes.ok) return markerBytes;
    const marker = decodeBookNoteAuthorityMarker(markerBytes.value);
    if (marker?.workspaceId !== this.authority.workspaceId) {
      return errorResult(
        context.operationId,
        conflict("workspace changed before note retirement"),
      );
    }

    const bookPath = workspace.v3BookPath(this.authority.bookId, "books");
    if (typeof bookPath !== "string") {
      return errorResult(context.operationId, bookPath);
    }
    const bookBytes = await observeBytes(this.vault, bookPath, context);
    if (!bookBytes.ok) return bookBytes;
    const validatedBook = validateBookDocumentV3(
      JSON.parse(decoder.decode(bookBytes.value)),
    );
    if (!validatedBook.ok || validatedBook.value.bookId !== this.authority.bookId
      || `${workspace.V3_ROOT}/${validatedBook.value.note.path}` !== this.authority.notePath) {
      return errorResult(
        context.operationId,
        conflict("Book binding changed before note retirement"),
      );
    }

    // Settlement is defined by the actual Book projection/tombstone, not aliases in Markdown.
    if (effects) for (const [annotationId, operation] of effects) {
      const annotation = validatedBook.value.annotations.find((item) => item.annotationId === annotationId);
      const tombstone = validatedBook.value.tombstones?.find((item) => item.annotationId === annotationId);
      const settled = operation === "remove-unit" ? annotation === undefined && tombstone?.status === "finalized"
        : annotation?.projectionState === "consistent" && tombstone === undefined;
      if (!settled) return errorResult(context.operationId, conflict("BookNotes target Book phase is not settled"));
    }

    if (context.signal.aborted || (canRetire && !canRetire())) {
      return errorResult(context.operationId, cancelled());
    }

    const exactMarker = await markerWatch.verify(this.expectedMarker ?? markerBytes.value, context);
    if (!exactMarker.ok) return exactMarker;

    const cleaned = await retireSettledWorkingCopy(this.vault, {
      kind: "book-notes",
      root: this.paths.stageRoot,
      directories: [this.paths.stageRoot, this.notes],
      files: copy.previous === null ? [] : [copy.previous],
      guards: [expected, { path: workspace.V3_MARKER, expectedRaw: markerBytes.value }, { path: bookPath, expectedRaw: bookBytes.value }],
    }, context, () => markerWatch.current() && (canRetire?.() ?? true));
    const cleanup = cleaned.cleanup;
    if (isJsonObject(cleanup) && cleanup.status === "retired") return okResult(context.operationId, true);

    const reason = isJsonObject(cleanup) ? cleanup.reason : undefined;
    const code =
      reason === "safe-cleanup-unavailable"
        ? "unsupported"
        : reason === "cancelled"
          ? "cancelled"
          : "failed";
    return errorResult(
      context.operationId,
      createDomainError(
        code,
        { message: "Note saved; working-copy removal was retained", cause: { stageRoot: this.paths.stageRoot, cleanup } },
      ),
    );
  }
}

/** A pending cleanup chain belongs to the original runtime owner, not a path or ID. */
export function createBookNotesArtifacts(
  vault: VaultAdapter,
  verify: (
    binding: BookNoteBinding,
    context: OperationContext,
    full: boolean,
  ) => Promise<Result<true>>,
) {
  const paths = workspacePaths(vault);

  type CapturedContext = Pick<
    OperationContext,
    "operationId" | "bookId" | "generation" | "signal"
  >;
  type Lease = {
    state: NoteOwner;
    owner?: object;
    input?: OperationContext;
    captured?: CapturedContext;
    depth: number;
    signal: AbortController;
    settled: boolean;
  };

  const active = new Map<BookId, Lease>();
  const known = new WeakMap<object, NoteOwner>();
  const issued = new WeakSet<OperationContext>();

  const scopeMismatch = (): never => {
    throw new Error("BookNotes cleanup owner scope mismatch");
  };

  const unknownOwner = (operationId: string): Result<void> =>
    errorResult(operationId, conflict("unknown BookNotes runtime cleanup owner"));

  const outsideLease = (operationId: string): Result<void> =>
    errorResult(operationId, conflict("BookNotes cleanup is outside its active lease"));

  const matchesInput = (lease: Lease, context: OperationContext | undefined): boolean => {
    const captured = lease.captured;
    return (
      context !== undefined &&
      context !== null &&
      context === lease.input &&
      captured !== undefined &&
      context.signal === captured.signal &&
      context.bookId === captured.bookId &&
      context.operationId === captured.operationId &&
      context.generation === captured.generation
    );
  };

  const releaseFor = (bookId: BookId, lease: Lease): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      lease.depth -= 1;
      if (lease.depth === 0) {
        if (active.get(bookId) === lease) active.delete(bookId);
        lease.signal.abort();
      }
    };
  };

  const begin = (
    bookId: BookId,
    context?: OperationContext,
    owner?: object,
  ): (() => void) => {
    const existing = active.get(bookId);
    if ((context && (operationContextError(context) || (context.bookId !== undefined && context.bookId !== bookId)))
      || (owner && !context) || (existing && (existing.owner !== owner || existing.input !== context))) return scopeMismatch();
    if (existing) {
      existing.depth += 1;
      return releaseFor(bookId, existing);
    }
    const state: NoteOwner = (owner && known.get(owner)) || { bookId, copies: [], effects: new Map(), finishing: false };
    if (state.bookId !== bookId || (context && issued.has(context))) return scopeMismatch();
    if (owner) known.set(owner, state);
    if (context) issued.add(context);

    const lease: Lease = {
      state,
      owner,
      input: context,
      captured: context && { ...context },
      depth: 0,
      signal: new AbortController(),
      settled: false,
    };
    active.set(bookId, lease);
    lease.depth += 1;
    return releaseFor(bookId, lease);
  };

  const capture = (
    bookId: BookId,
    context: OperationContext,
    notificationBarrier: () => boolean,
  ) => {
    const lease = active.get(bookId);
    if (lease && !matchesInput(lease, context)) return undefined;
    if (!lease && issued.has(context)) return undefined;

    const current = (): boolean =>
      active.get(bookId) === lease &&
      (!lease || (!lease.state.finishing && !lease.settled));
    const held = notificationBarrier();
    const mayRetireImmediately = (): boolean =>
      !lease && !held && !notificationBarrier() && current();

    const open = (
      binding: BookNoteBinding,
      first: boolean,
      marker?: { watch: ReturnType<typeof watchWorkspaceMarker>; bytes: Uint8Array },
    ) => {
      if (
        !current() ||
        validateBookNoteBinding(binding) ||
        binding.bookId !== bookId ||
        !paths.pattern(/^notes\/[^/]+\.md$/).test(binding.notePath) ||
        paths.validateV3PhysicalPath(binding.notePath)
      ) {
        throw new Error("Invalid BookNotes artifact binding");
      }

      const authority = Object.freeze({ ...binding });
      const area = new BookNotesArea(
        vault,
        authority,
        paths.V3_ROOT,
        first ? "first" : "replace",
        () => current() && (marker?.watch.current() ?? true),
        marker && Uint8Array.from(marker.bytes),
      );

      const published = async (
        before: Uint8Array | null,
        after: Uint8Array,
        effects: readonly NoteEffect[],
        original: OperationContext,
      ) => {
        const copy = await area.capturePublished(before, after, original);
        if (marker && !marker.watch.current()) throw new Error("BookNotes workspace changed after activation");
        if (lease) {
          lease.state.copies.push(copy);
          for (const effect of effects) {
            lease.state.effects.set(effect.annotationId, effect.operation);
          }
        }

        return {
          deferred: !mayRetireImmediately(),
          retire: (operation: OperationContext) => {
            if (!mayRetireImmediately()) {
              return Promise.resolve(errorResult<true>(operation.operationId, conflict("BookNotes requires whole-business settlement")));
            }
            return area.retire(
              copy,
              copy.expected,
              operation,
              verify,
              undefined,
              mayRetireImmediately,
              marker?.watch,
            );
          },
        };
      };

      return {
        paths: area.paths,
        prepare: (operation: OperationContext) => area.prepare(operation),
        preserve: (bytes: Uint8Array, operation: OperationContext) =>
          area.preserve(bytes, operation),
        readCandidate: (operation: OperationContext) => area.readCandidate(operation),
        publishFirstNote: (operation: OperationContext) =>
          area.publishFirstNote(operation),
        published,
      };
    };

    return { current, open };
  };

  const finish = async (
    bookId: BookId,
    context: OperationContext,
    owner?: object,
  ): Promise<Result<void>> => {
    const lease = active.get(bookId);
    if (operationContextError(context) || (context.bookId !== undefined && context.bookId !== bookId)
      || (owner && known.get(owner)?.bookId !== bookId) || (lease && lease.owner !== owner) || (owner && !lease)) {
      return unknownOwner(context.operationId);
    }
    if (!lease) return okResult(context.operationId, undefined);
    if (lease.state.finishing || (owner
      ? lease.captured?.operationId !== context.operationId || lease.captured.generation !== context.generation
      : !matchesInput(lease, context))) return outsideLease(context.operationId);
    if (!lease.state.copies.length) return okResult(context.operationId, undefined);

    const requested = context.signal;
    const revoked = lease.signal.signal;
    const cleanup = new AbortController();
    const abortCleanup = (): void => cleanup.abort();
    if (requested.aborted || revoked.aborted) return errorResult(context.operationId, cancelled());
    requested.addEventListener("abort", abortCleanup, { once: true });
    revoked.addEventListener("abort", abortCleanup, { once: true });
    lease.state.finishing = true;

    try {
      const initialCopies = lease.state.copies;
      const finalExpected = initialCopies[initialCopies.length - 1].expected;
      for (let index = 1; index < initialCopies.length; index += 1) {
        const previous = initialCopies[index - 1].expected;
        const currentCopy = initialCopies[index];
        const prior = currentCopy.previous;
        if (
          !prior ||
          prior.byteSize !== previous.byteSize ||
          prior.sha256 !== previous.sha256 ||
          currentCopy.expected.path !== previous.path
        ) {
          return errorResult(
            context.operationId,
            conflict("BookNotes cleanup chain changed between owned patches"),
          );
        }
      }

      for (const copy of [...initialCopies]) {
        if (cleanup.signal.aborted) {
          return errorResult(context.operationId, cancelled());
        }
        const retirement = await copy.area.retire(
          copy,
          finalExpected,
          { ...copy.original, signal: cleanup.signal },
          verify,
          lease.state.effects,
        );
        if (!retirement.ok) {
          return errorResult(context.operationId, retirement.error);
        }
        lease.state.copies.shift();
      }

      lease.state.effects.clear();
      lease.settled = true;
      return okResult(context.operationId, undefined);
    } finally {
      // A caller-provided signal can throw while unbinding; it must not strand the owner.
      lease.state.finishing = false;
      requested.removeEventListener("abort", abortCleanup);
      revoked.removeEventListener("abort", abortCleanup);
    }
  };

  return {
    begin,
    capture,
    finish,
  };
}

/** Observation alone cannot authorize retirement of a deterministic checkpoint. */
type OrdinaryHighlightArtifactContext = Parameters<typeof observeBytes>[2];
type OrdinaryHighlightRecord = Parameters<typeof ordinaryHighlightTerminalBytes>[2];
type OrdinaryHighlightRetirementProof = {
  binding: BookNoteBinding;
  marker: Uint8Array;
  book: Uint8Array;
  note: Uint8Array;
  ownership: readonly WorkingCopyEvidence[];
};
type OrdinaryHighlightArtifactHandle = {
  stage: string;
  evidencePath: string;
  observeRoot(ctx: OrdinaryHighlightArtifactContext): Promise<Result<boolean>>;
  readEvidence(ctx: OrdinaryHighlightArtifactContext): Promise<Result<Uint8Array>>;
  verifyEvidence(
    expected: Uint8Array,
    ctx: OrdinaryHighlightArtifactContext,
  ): Promise<Result<true>>;
  createEvidence(
    bytes: Uint8Array,
    ctx: OrdinaryHighlightArtifactContext,
  ): Promise<Result<true>>;
  retireVerifiedPair(
    proof: OrdinaryHighlightRetirementProof,
    ctx: OrdinaryHighlightArtifactContext,
  ): Promise<WriteReceipt>;
  recordVerifiedTerminal(
    binding: BookNoteBinding,
    record: OrdinaryHighlightRecord,
    verifyPair: () => Promise<boolean>,
    ctx: OrdinaryHighlightArtifactContext,
  ): Promise<boolean>;
};

export async function openOrdinaryHighlightArtifacts(
  vault: VaultAdapter,
  workspaceId: string,
  bookId: BookId,
  kind: OrdinaryHighlightKind,
  annotationId: string,
  mode: "new" | "recovery",
  current: () => boolean,
  verifyMarker?: (ctx: OrdinaryHighlightArtifactContext) => Promise<Result<true>>,
): Promise<OrdinaryHighlightArtifactHandle> {
  const paths = workspacePaths(vault);
  const layout = await ordinaryHighlightArtifact(
    paths.V3_ROOT,
    workspaceId,
    bookId,
    kind,
    annotationId,
  );
  const stage = layout.root;
  const evidencePath = layout.slots[0].path;
  const terminalPath = layout.slots[1].path;

  let createStarted = false;
  let vacant = false;
  let retirementDispatched = false;
  let terminalWriteStarted = false;
  let created: Uint8Array | undefined;

  const live = (ctx: OrdinaryHighlightArtifactContext): boolean =>
    !ctx.signal.aborted && current();

  const validBinding = (binding: BookNoteBinding): boolean => !validateBookNoteBinding(binding)
    && binding.workspaceId === workspaceId && binding.bookId === bookId
    && paths.pattern(/^notes\/[^/]+\.md$/).test(binding.notePath) && !paths.validateV3PhysicalPath(binding.notePath);

  const retainedReceipt = (): WriteReceipt => ({
    cleanup: {
      status: "retained",
      path: stage,
      reason: "highlight-retirement-unconfirmed",
    },
  });

  return {
    stage,
    evidencePath,

    observeRoot: async (ctx) => {
      const result = checked(
        await vault.exists(stage, ctx),
        ctx,
      );
      if (mode === "new" && result.ok && !createStarted) {
        vacant = result.value === false;
      }
      return result;
    },

    readEvidence: (ctx) => observeBytes(vault, evidencePath, ctx),

    verifyEvidence: async (expected, ctx) => {
      const observed = await observeBytes(vault, evidencePath, ctx, false);
      if (!observed.ok) return observed;
      if (!authorityBytesEqual(observed.value, expected)) {
        return errorResult(ctx.operationId, conflict("Highlight recovery evidence changed"));
      }
      return okResult(ctx.operationId, true);
    },

    createEvidence: async (bytes, ctx) => {
      if (!vacant || createStarted || !live(ctx)) {
        return errorResult(
          ctx.operationId, conflict("Highlight checkpoint is not vacant or its scope changed"),
        );
      }
      createStarted = true;

      const beforeCreate = checked(
        await vault.exists(stage, ctx),
        ctx,
      );
      if (!beforeCreate.ok) return beforeCreate;
      if (beforeCreate.value !== false || !live(ctx)) {
        return errorResult(
          ctx.operationId, conflict("Highlight checkpoint was occupied before creation"),
        );
      }

      const captured = Uint8Array.from(bytes);
      for (const directory of layout.directories) {
        const marker = await verifyMarker?.(ctx);
        if (marker && !marker.ok) return marker;
        if (!live(ctx)) return errorResult(ctx.operationId, cancelled());
        const made = checked(await vault.mkdir(directory, ctx, current), ctx);
        if (!made.ok) return made;
      }
      const marker = await verifyMarker?.(ctx);
      if (marker && !marker.ok) return marker;
      if (!live(ctx)) return errorResult(ctx.operationId, cancelled());
      const createdEvidence = checked(await vault.create(evidencePath, Uint8Array.from(captured), ctx, current), ctx);
      if (!createdEvidence.ok) return createdEvidence;
      created = captured;
      return okResult(ctx.operationId, true);
    },

    retireVerifiedPair: async (proof, ctx) => {
      const bookPath = paths.v3BookPath(bookId, "books");
      if (!created || retirementDispatched || !live(ctx) || typeof bookPath !== "string" || !validBinding(proof.binding)) {
        return retainedReceipt();
      }

      const marker = await verifyMarker?.(ctx);
      if (retirementDispatched || (marker && !marker.ok) || !live(ctx)) return retainedReceipt();
      retirementDispatched = true;
      return retireSettledWorkingCopy(
        vault,
        {
          kind: "highlight-transaction",
          root: stage,
          directories: layout.directories,
          files: [{ path: evidencePath, expectedRaw: created }],
          guards: [
            { path: paths.V3_MARKER, expectedRaw: proof.marker },
            ...proof.ownership,
            { path: proof.binding.notePath, expectedRaw: proof.note },
            { path: bookPath, expectedRaw: proof.book },
          ],
        },
        ctx,
        current,
      );
    },

    recordVerifiedTerminal: async (binding, record, verifyPair, ctx) => {
      try {
        if (!validBinding(binding) || !live(ctx)) return false;
        const bytes = await ordinaryHighlightTerminalBytes(stage, binding, record);

        const terminal = await observeBytes(vault, terminalPath, ctx);
        if (terminal.ok) {
          return (
            authorityBytesEqual(terminal.value, bytes) &&
            (await verifyPair()) &&
            live(ctx)
          );
        }
        if (terminal.error.code !== "missing") return false;

        const evidence = await observeBytes(vault, evidencePath, ctx);
        if (!evidence.ok) {
          return retirementDispatched && evidence.error.code === "missing" && live(ctx);
        }
        if (!authorityBytesEqual(evidence.value, record)) return false;
        if (!(await verifyPair())) return false;
        if (!live(ctx) || terminalWriteStarted) return false;

        terminalWriteStarted = true;
        try {
          await vault.create(terminalPath, Uint8Array.from(bytes), ctx, current);
        } catch {
          // A late write may have succeeded despite the operation failure.
        }

        const afterWrite = await observeBytes(vault, terminalPath, ctx);
        return afterWrite.ok && authorityBytesEqual(afterWrite.value, bytes) && live(ctx);
      } catch {
        return false;
      }
    },
  };
}
