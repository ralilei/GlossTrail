import { workspacePaths } from "./v3-paths";
import {
  createDomainError, errorResult, invalidInput, isJsonObject, isResult, okResult, operationContextError, securityRejected, validateLocatorResolution,
  type BookId, type DomainError, type OperationContext, type Result, type LocatorResolution,
} from "./contracts";
import type { VaultAdapter, VaultChange } from "./adapter-contracts";
import { decodeBookNoteAuthorityMarker } from "./book-note-authority";
import { bootstrapBytes } from "./bootstrap-publication";
import { equalBytes, sha256Hex } from "./source-bytes";
import { watchWorkspaceMarker } from "./workspace-marker-guard";
import { createBookNotesArtifacts } from "./workspace-artifacts-knowledge";
import {
  captureSemanticMarkdownCreateCohort, validateBookNoteBinding, validateMarkdownPatchReceipt, validateSemanticMarkdownPatchCommand,
  type BookNoteBinding, type BookNoteMutationObservation, type BookNotes, type DirectNotification, type MarkdownAggregate,
  type MarkdownPatchCommand, type MarkdownPatchReceipt, type CreateMarkdownUnitCommand, type Unsubscribe, type WorkspaceStore,
} from "./reader-data-contracts";
import {
  parseSemanticBookNoteV3, patchSemanticBookNoteV3, patchSemanticBookNoteCreateBatchV3, semanticBookNoteAggregateV3, type BookNoteSourceOrderV3,
} from "./book-notes-v3-semantic";
import type { PublicationService } from "./publication-contracts";
import { decodeEpubLocatorV3, validateBookDocumentV3, validateWorkspaceMarkerV3, type BookDocumentV3 } from "./v3-models";

import { captureCoverageBook, projectionBookHash, projectionNoteHash } from "./projection-coverage-v1";
import type { ProjectionCoverageV1 } from "./reader-data-contracts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function conflict(message: string) {
  return createDomainError("conflict", { message });
}

function cancelled() {
  return createDomainError("cancelled");
}

const MAX_MUTATION_PARSE_BYTES = 1024 * 1024;
const MAX_WATCHED_PARSE_BYTES = 512 * 1024;

type ParseSlot = {
  last?: { binding: BookNoteBinding; bytes: Uint8Array; aggregate: MarkdownAggregate };
};

function equalBinding(left: BookNoteBinding, right: BookNoteBinding): boolean {
  return left.bookId === right.bookId
    && left.workspaceId === right.workspaceId
    && left.notePath === right.notePath;
}

function sameRaw(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (left === null || right === null) return left === right;
  return equalBytes(left, right);
}

export interface V3BookNotesDiagnostic {
  bookId: BookId;
  error: DomainError;
}
export interface V3BookNotesDependencies {
  vaultAdapter: VaultAdapter;
  workspaceStore: WorkspaceStore;
  /** Current source-verified locator resolution is the only ordering authority. Missing capability appends explicitly. */
  publicationService?: PublicationService;
  /** Async refresh and consumer exceptions cannot be represented by subscribe's synchronous return type. */
  onDiagnostic?: (diagnostic: V3BookNotesDiagnostic) => void;
}
interface Subscriber {
  active: boolean;
  listener: (notification: DirectNotification) => void;
}
interface Watch {
  subscribers: Set<Subscriber>;
  binding?: BookNoteBinding;
  /** Event filter only. A missing note cannot grant read/write authority. */
  missingNotePath?: string;
  pending: VaultChange[];
  running: boolean;
  initialized: boolean;
  authorityAvailable: boolean;
}
interface Artifacts {
  stageRoot: string;
  staged: string;
  backup: string;
}

/** Bind storage and notification capabilities without performing Vault I/O. */
export function createV3BookNotes(dependencies: V3BookNotesDependencies): BookNotes {
  const locationPaths = workspacePaths(dependencies.vaultAdapter);
  const vault = dependencies.vaultAdapter;
  const store = dependencies.workspaceStore;
  // Per-book inFlight is a storage gate, not an application intent queue.
  const inFlight = new Set<BookId>();
  const watches = new Map<BookId, Watch>();
  const mutationDepth = new Map<BookId, number>();
  const artifacts = createBookNotesArtifacts(vault, unchanged);
  const mutating = (bookId: BookId): boolean =>
    inFlight.has(bookId) || (mutationDepth.get(bookId) ?? 0) > 0;
  let upstream: Unsubscribe | undefined;

  function diagnostic(bookId: BookId, error: DomainError): void {
    try {
      if (dependencies.onDiagnostic) dependencies.onDiagnostic({ bookId, error });
      else console.warn("V3 BookNotes diagnostic", { bookId, error });
    } catch (cause) {
      console.error("V3 BookNotes diagnostic sink failed", { bookId, error, cause });
    }
  }

  function scope(bookId: BookId, ctx: OperationContext): DomainError | null {
    const contextError = operationContextError(ctx);
    if (contextError) return contextError;
    if (typeof bookId !== "string" || !UUID.test(bookId)) return invalidInput("BookNotes requires a canonical UUID bookId");
    if (ctx.bookId !== undefined && ctx.bookId !== bookId) return conflict("BookNotes context scope mismatch");
    return ctx.signal.aborted ? cancelled() : null;
  }

  async function boundary<T>(
    ctx: OperationContext,
    name: string,
    run: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    try {
      const result: unknown = await run();
      if (isResult(result)) return result as Result<T>;
      return errorResult(ctx.operationId, securityRejected(`invalid ${name} Result`));
    } catch (cause) {
      return errorResult(ctx.operationId, createDomainError("failed", { message: `${name} threw`, cause }));
    }
  }

  async function binding(
    bookId: BookId,
    ctx: OperationContext,
    sample?: (book: BookDocumentV3, markdown?: Uint8Array) => void,
  ): Promise<Result<BookNoteBinding>> {
    if (!store.readBookNoteBinding) {
      return errorResult(
        ctx.operationId,
        createDomainError("unsupported", { message: "read-only BookNotes ownership capability unavailable" }),
      );
    }
    const result = await boundary(ctx, "BookNotes binding lookup", () => store.readBookNoteBinding!(bookId, ctx, sample));
    if (!result.ok) return errorResult(ctx.operationId, result.error);

    const validationError = validateBookNoteBinding(result.value);
    if (validationError) return errorResult(ctx.operationId, validationError);
    const owner = result.value;
    if (owner.bookId !== bookId) {
      return errorResult(ctx.operationId, securityRejected("BookNotes binding identity mismatch"));
    }
    return okResult(ctx.operationId, { ...owner });
  }

  async function unchanged(
    expected: BookNoteBinding,
    ctx: OperationContext,
    fullOwnership = false,
  ): Promise<Result<true>> {
    if (fullOwnership) {
      const current = await binding(expected.bookId, ctx);
      if (!current.ok) return errorResult(ctx.operationId, current.error);
      if (!equalBinding(current.value, expected)) {
        return errorResult(ctx.operationId, conflict("BookNotes workspace or note path changed"));
      }
      return okResult(ctx.operationId, true);
    }
    // The intermediate load can check continuity, not acquire fresh write ownership.
    const current = await boundary(ctx, "BookNotes target continuity", () => store.readBook(expected.bookId, ctx));
    if (!current.ok) return errorResult(ctx.operationId, current.error);
    const document = validateBookDocumentV3(current.value);
    if (!document.ok || document.value.bookId !== expected.bookId || `${locationPaths.V3_ROOT}/${document.value.note.path}` !== expected.notePath) {
      return errorResult(ctx.operationId, conflict("BookNotes target identity or note path changed"));
    }
    const markerBytes = await readBytes(locationPaths.V3_MARKER, ctx);
    if (!markerBytes.ok) return errorResult(ctx.operationId, markerBytes.error);
    try {
      const marker = validateWorkspaceMarkerV3(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(markerBytes.value)));
      if (marker.ok && marker.value.workspaceId === expected.workspaceId) return okResult(ctx.operationId, true);
    } catch { /* A bad marker cannot authorize an owned Note read. */ }
    return errorResult(ctx.operationId, conflict("BookNotes workspace identity changed"));
  }

  // The Vault owns the returned view. Consume it synchronously: keep a private
  // copy for later use, or compare it immediately without cloning the EPUB.
  async function inspectBytes<T>(
    path: string,
    ctx: OperationContext,
    inspect: (value: Uint8Array) => T,
  ): Promise<Result<T>> {
    const result = await boundary(ctx, "Vault note read", () => vault.read(path, ctx));
    if (!result.ok) return errorResult(ctx.operationId, result.error);
    const value = result.value;
    if (!ArrayBuffer.isView(value) || Object.prototype.toString.call(value) !== "[object Uint8Array]") {
      return errorResult(ctx.operationId, securityRejected("Vault note read returned non-byte data"));
    }
    return okResult(ctx.operationId, inspect(value));
  }

  function readBytes(path: string, ctx: OperationContext) {
    return inspectBytes(path, ctx, value => new Uint8Array(value));
  }

  function matchesBytes(path: string, expected: Uint8Array, ctx: OperationContext) {
    return inspectBytes(path, ctx, value => equalBytes(value, expected));
  }

  async function raw(
    path: string,
    ctx: OperationContext,
  ): Promise<Result<Uint8Array | null>> {
    const existence = await boundary(ctx, "Vault note existence", () => vault.exists(path, ctx));
    if (!existence.ok) return errorResult(ctx.operationId, existence.error);
    if (typeof existence.value !== "boolean") {
      return errorResult(ctx.operationId, securityRejected("invalid Vault existence value"));
    }
    if (!existence.value) return okResult(ctx.operationId, null);
    return readBytes(path, ctx);
  }

  async function coverageBook(bookId: BookId, ctx: OperationContext): Promise<BookDocumentV3 | undefined> {
    const coverageCtx = { ...ctx, operationId: ctx.operationId + "-coverage" };
    try {
      const result: unknown = await store.readBook(bookId, coverageCtx);
      if (!isResult(result) || !result.ok) return undefined;
      const captured = captureCoverageBook(result.value);
      if (!captured || captured.bookId !== bookId) return undefined;
      return captured;
    } catch {
      return undefined;
    }
  }

  const mutationParses = new Map<BookId, ParseSlot>();
  let watchedParse: { watch: Watch; slot: ParseSlot } | undefined;

  function parseSlot(bookId: BookId, withCoverage: boolean): ParseSlot | undefined {
    if (!withCoverage) return mutationParses.get(bookId);
    const watch = watches.get(bookId);
    if (!watch) return undefined;
    // Keep at most one recently inspected Markdown across Reader notifications.
    // The live binding, active file bytes and independent readback are required.
    if (watchedParse?.watch !== watch) watchedParse = { watch, slot: {} };
    return watchedParse.slot;
  }

  function previousParse(bookId: BookId, slot: ParseSlot | undefined) {
    if (!slot || slot.last) return slot?.last;
    return watchedParse && watchedParse.watch === watches.get(bookId) ? watchedParse.slot.last : undefined;
  }

  function rememberParse(
    slot: ParseSlot, owner: BookNoteBinding, bytes: Uint8Array, aggregate: MarkdownAggregate, withCoverage: boolean,
  ) {
    const limit = withCoverage ? MAX_WATCHED_PARSE_BYTES : MAX_MUTATION_PARSE_BYTES;
    slot.last = bytes.byteLength <= limit ? { binding: { ...owner }, bytes, aggregate } : undefined;
  }

  // Paired ownership is independent of the note header. Reuse the verified
  // Book instead of rereading it for coverage, and keep the normal file gates.
  const pairedSnapshot: NonNullable<WorkspaceStore["readEmbeddedNoteSnapshot"]> = async (bookId, ctx, phase) => {
    if (!store.readPairedNoteOwner) return okResult(ctx.operationId, null);
    const result = await boundary(ctx, "paired BookNotes owner", () => store.readPairedNoteOwner!(bookId, ctx));
    if (!result.ok) return result;
    if (result.value === null) return okResult(ctx.operationId, null);
    return readPairedMarkdown(result.value, bookId, ctx, phase);
  };

  async function readPairedMarkdown(
    evidence: { binding: BookNoteBinding; book: BookDocumentV3 },
    bookId: BookId, ctx: OperationContext, phase: "sample" | "verify",
  ): Promise<Result<{ binding: BookNoteBinding; book: BookDocumentV3; markdown: Uint8Array }>> {
    const { binding: owner, book } = evidence;
    if (validateBookNoteBinding(owner) || owner.bookId !== bookId || book.bookId !== bookId
      || owner.notePath !== `${locationPaths.V3_ROOT}/${book.note.path}`) {
      return errorResult(ctx.operationId, securityRejected("Paired BookNotes identity mismatch"));
    }
    const active = await raw(owner.notePath, ctx);
    if (!active.ok) return active;
    if (active.value === null) {
      if (phase === "verify") return errorResult(ctx.operationId, conflict("active note changed during semantic load"));
      const current = await unchanged(owner, ctx);
      if (!current.ok) return current;
      if (ctx.signal.aborted) return errorResult(ctx.operationId, cancelled());
      return errorResult(ctx.operationId, createDomainError("missing", { message: "owned BookNotes file is missing" }));
    }
    return okResult(ctx.operationId, { book, binding: owner, markdown: active.value });
  }

  async function observeSnapshot(
    bookId: BookId,
    ctx: OperationContext,
    withCoverage: boolean,
    paired = false,
    opening?: { book: BookDocumentV3; binding: BookNoteBinding; markdown?: Uint8Array },
  ): Promise<Result<BookNoteMutationObservation | null>> {
    const readSnapshot = paired ? pairedSnapshot : store.readEmbeddedNoteSnapshot?.bind(store);
    if (!readSnapshot) return okResult(ctx.operationId, null);

    const slot = parseSlot(bookId, withCoverage);
    // Reuse the Reader's parse, never its ownership observation. The first
    // read in a new mutation must still detect edits between sample and verify.
    // Paired ownership is independent of the Markdown. Require both complete
    // ownership lookups around the parse even when the bytes are familiar.
    const sample = paired || withCoverage || !slot?.last;
    const previous = previousParse(bookId, slot);
    const firstResult = opening
      ? opening.markdown === undefined
        ? await readPairedMarkdown(opening, bookId, ctx, "sample")
        : okResult(ctx.operationId, { ...opening, markdown: opening.markdown })
      : await readSnapshot(bookId, ctx, sample ? "sample" : "verify");
    if (!firstResult.ok) return errorResult(ctx.operationId, firstResult.error);
    if (!firstResult.value) return okResult(ctx.operationId, null);

    const first = firstResult.value;
    const owner = first.binding;
    const book = first.book;
    const markdown = first.markdown;
    if (validateBookNoteBinding(owner) || owner.bookId !== bookId || book.bookId !== bookId
      || `${locationPaths.V3_ROOT}/${book.note.path}` !== owner.notePath) {
      return errorResult(ctx.operationId, securityRejected("Embedded note snapshot identity mismatch"));
    }
    const cacheHit = previous && equalBinding(previous.binding, owner) && equalBytes(previous.bytes, markdown);
    let aggregate: MarkdownAggregate;
    let final = first;
    let coverage: ProjectionCoverageV1 | undefined;
    if (cacheHit) aggregate = previous.aggregate;
    else {
      const parsed = await parseSemanticBookNoteV3(markdown, bookId, owner.workspaceId);
      if (!parsed.ok) {
        const error = parsed.code === "conflict" ? conflict(parsed.reason) : securityRejected(parsed.reason);
        return errorResult(ctx.operationId, error);
      }
      aggregate = semanticBookNoteAggregateV3(parsed.value);
    }
    if (withCoverage) {
      try {
        const [bookHash, noteHash] = await Promise.all([projectionBookHash(book), projectionNoteHash(markdown)]);
        coverage = { kind: "book-notes-v1", ...owner, bookHash, noteHash };
      } catch { /* Optional evidence cannot grant authority. */ }
    }
    if (!cacheHit || sample) {
      const verified = await readSnapshot(bookId, ctx, "verify");
      if (!verified.ok) return errorResult(ctx.operationId, verified.error);
      if (!verified.value || !equalBinding(owner, verified.value.binding) || !equalBytes(markdown, verified.value.markdown)) {
        return errorResult(ctx.operationId, conflict(paired ? "active note changed during semantic load" : "Embedded note changed during semantic load"));
      }
      final = verified.value;
      if (coverage && JSON.stringify(book) !== JSON.stringify(final.book)) coverage = undefined;
    }

    // Paired verification already ends in a fresh Markdown read after
    // checking both ownership records. Embedded identity ends in marker I/O.
    let latest = final.markdown;
    if (!paired) {
      const latestBytes = await readBytes(owner.notePath, ctx);
      if (!latestBytes.ok) return errorResult(ctx.operationId, latestBytes.error);
      if (!equalBytes(markdown, latestBytes.value)) {
        return errorResult(ctx.operationId, conflict("active note changed during semantic load"));
      }
      latest = latestBytes.value;
    }
    if (ctx.signal.aborted) return errorResult(ctx.operationId, cancelled());

    if (slot && aggregate !== slot.last?.aggregate) {
      rememberParse(slot, owner, latest, aggregate, withCoverage);
    }

    return okResult(ctx.operationId, {
      book: final.book,
      binding: final.binding,
      aggregate: {
        bookId,
        units: slot ? aggregate.units.map((unit) => ({ ...unit })) : aggregate.units,
        ...(coverage ? { coverage } : {}),
      },
    });
  }

  async function loadCaptured(
    bookId: BookId,
    ctx: OperationContext,
    withCoverage = true,
  ): Promise<Result<MarkdownAggregate>> {
    const embedded = await observeSnapshot(bookId, ctx, withCoverage);
    if (!embedded.ok) return errorResult(ctx.operationId, embedded.error);
    if (embedded.value) return okResult(ctx.operationId, embedded.value.aggregate);

    // Repeated reads can take both Book samples from live ownership checks.
    // Keep the cold path for first materialization and older stores.
    if (parseSlot(bookId, withCoverage)?.last && store.readPairedNoteOwner) {
      const paired = await observeSnapshot(bookId, ctx, withCoverage, true);
      if (!paired.ok) return errorResult(ctx.operationId, paired.error);
      if (paired.value) return okResult(ctx.operationId, paired.value.aggregate);
    }

    const beforeBook = withCoverage ? await coverageBook(bookId, ctx) : undefined;
    const ownerResult = await binding(bookId, ctx);
    if (!ownerResult.ok) return errorResult(ctx.operationId, ownerResult.error);
    const owner = ownerResult.value;

    const initial = await raw(owner.notePath, ctx);
    if (!initial.ok) return errorResult(ctx.operationId, initial.error);
    const continuity = await unchanged(owner, ctx);
    if (!continuity.ok) return errorResult(ctx.operationId, continuity.error);
    if (ctx.signal.aborted) return errorResult(ctx.operationId, cancelled());
    if (initial.value === null) {
      return errorResult(
        ctx.operationId,
        createDomainError("missing", { message: "owned BookNotes file is missing" }),
      );
    }

    // Paired and legacy ownership still perform both binding and byte reads.
    // Share only the pure parse of exact Markdown.
    const slot = parseSlot(bookId, withCoverage);
    const previous = previousParse(bookId, slot);
    let aggregate: MarkdownAggregate;
    if (previous && equalBinding(previous.binding, owner) && equalBytes(previous.bytes, initial.value)) {
      aggregate = previous.aggregate;
    } else {
      const parsed = await parseSemanticBookNoteV3(initial.value, bookId, owner.workspaceId);
      if (!parsed.ok) {
        const error = parsed.code === "conflict" ? conflict(parsed.reason) : securityRejected(parsed.reason);
        return errorResult(ctx.operationId, error);
      }
      aggregate = semanticBookNoteAggregateV3(parsed.value);
    }
    let coverage: ProjectionCoverageV1 | undefined;
    if (withCoverage) {
      const afterBook = await coverageBook(bookId, ctx);
      if (
        beforeBook &&
        afterBook &&
        `${locationPaths.V3_ROOT}/${beforeBook.note.path}` === owner.notePath &&
        `${locationPaths.V3_ROOT}/${afterBook.note.path}` === owner.notePath
      ) {
        try {
          const [beforeBookHash, afterBookHash, noteHash] = await Promise.all([
            projectionBookHash(beforeBook),
            projectionBookHash(afterBook),
            projectionNoteHash(initial.value),
          ]);
          if (beforeBookHash === afterBookHash) {
            coverage = {
              kind: "book-notes-v1",
              ...owner,
              bookHash: beforeBookHash,
              noteHash,
            };
          }
        } catch {
          // Coverage is optional; the semantic load remains authoritative.
        }
      }
    }

    const finalContinuity = await unchanged(owner, ctx, true);
    if (!finalContinuity.ok) return errorResult(ctx.operationId, finalContinuity.error);
    const finalRaw = await raw(owner.notePath, ctx);
    if (!finalRaw.ok) return errorResult(ctx.operationId, finalRaw.error);
    if (!sameRaw(finalRaw.value, initial.value)) {
      return errorResult(ctx.operationId, conflict("active note changed during semantic load"));
    }
    if (ctx.signal.aborted) return errorResult(ctx.operationId, cancelled());

    if (slot && aggregate !== slot.last?.aggregate) {
      rememberParse(slot, owner, initial.value, aggregate, withCoverage);
    }
    return okResult(ctx.operationId, {
      bookId,
      units: slot ? aggregate.units.map(unit => ({ ...unit })) : aggregate.units,
      ...(coverage ? { coverage } : {}),
    });
  }

  type SourceOrderValue = { order: BookNoteSourceOrderV3; document?: BookDocumentV3; source?: Uint8Array };

  const retained = (
    ctx: OperationContext,
    error: DomainError,
    paths: Artifacts,
    committed: boolean,
    partial: boolean,
  ): Result<never> =>
    errorResult(
      ctx.operationId,
      createDomainError(partial ? "partial" : error.code, {
        message: error.message ?? "BookNotes storage operation failed",
        retryable: partial || error.retryable,
        userAction: error.userAction,
        cause: { error, paths: { ...paths }, verifiedCommitted: committed },
      }),
    );

  const inspectCommitted = async (
    authority: BookNoteBinding,
    proposed: Uint8Array,
    ctx: OperationContext,
  ): Promise<boolean> => {
    const observed = await matchesBytes(authority.notePath, proposed, ctx);
    if (!observed.ok || !observed.value) return false;
    const stable = await unchanged(authority, ctx);
    return stable.ok;
  };

  const orderProof = async (
    command: MarkdownPatchCommand,
    previous: Uint8Array | null,
    authority: BookNoteBinding,
    ctx: OperationContext,
    cohort?: ReadonlySet<string>,
    prospectivePending?: BookDocumentV3,
  ): Promise<Result<SourceOrderValue>> => {
    const failSecurity = (message: string): Result<never> =>
      errorResult(ctx.operationId, securityRejected(message));
    const unavailable = (
      reason: BookNoteSourceOrderV3["unavailableReason"],
      document?: BookDocumentV3,
    ): Result<SourceOrderValue> =>
      okResult(ctx.operationId, {
        order: { positions: [], unavailableReason: reason },
        ...(document ? { document } : {}),
      });
    const resolutionOutcome = (
      value: LocatorResolution,
      locator: Extract<ReturnType<typeof decodeEpubLocatorV3>, { ok: true }>["value"],
    ):
      | { kind: "position"; sectionIndex: number; start: number; end: number }
      | { kind: "unproved" }
      | { kind: "source-missing" }
      | { kind: "source-changed" } => {
      if (value.status === "source-missing") return { kind: "source-missing" };
      if (value.status === "source-changed") return { kind: "source-changed" };
      if (value.status !== "exact") return { kind: "unproved" };
      const payload = value.payload;
      if (
        payload.href !== locator.payload.href ||
        payload.start !== locator.payload.range.start ||
        payload.end !== locator.payload.range.end ||
        !Number.isSafeInteger(payload.sectionIndex) ||
        (payload.sectionIndex as number) < 0
      ) {
        return { kind: "unproved" };
      }
      return {
        kind: "position",
        sectionIndex: payload.sectionIndex as number,
        start: payload.start,
        end: payload.end,
      };
    };
    const lostSourceError = (kind: "source-missing" | "source-changed"): Result<never> =>
      errorResult(
        ctx.operationId,
        createDomainError(kind === "source-missing" ? "missing" : "source-changed", {
          message: "source-order resolution lost its source proof",
        }),
      );
    const failed = (cause: unknown): Result<never> =>
      errorResult(
        ctx.operationId,
        createDomainError("failed", {
          message: "source-order resolution threw",
          cause,
        }),
      );

    const publication = dependencies.publicationService;
    if (!publication && !cohort) return unavailable("source-unavailable");
    const read = prospectivePending ? okResult(ctx.operationId, prospectivePending)
      : await boundary(ctx, "source-order BookDocument read", () => store.readBook(command.bookId, ctx));
    if (!read.ok) return errorResult(ctx.operationId, read.error);
    const checked = validateBookDocumentV3(read.value);
    if (!checked.ok || checked.value.bookId !== command.bookId
      || authority.notePath !== `${locationPaths.V3_ROOT}/${checked.value.note.path}`) {
      return failSecurity("invalid source-order BookDocument binding");
    }
    const document = structuredClone(checked.value);
    const target = document.annotations.find((item) => item.annotationId === command.annotationId);
    const pending = (annotation: BookDocumentV3["annotations"][number]) => annotation.projectionState === "pending";
    const tombstones = document.tombstones ?? [];
    const hasTombstone = (id: string) => tombstones.some((item) => item.annotationId === id);
    if (!target || !pending(target) || hasTombstone(target.annotationId)) {
      return errorResult(ctx.operationId, conflict("source-order creation no longer owns a pending annotation"));
    }
    if (cohort && ([...cohort].some((id) => !document.annotations.some((item) => item.annotationId === id && pending(item)) || hasTombstone(id))
      || document.annotations.some((item) => pending(item) && !cohort.has(item.annotationId))
      || tombstones.some((item) => item.status === "pending"))) {
      return errorResult(ctx.operationId, conflict("unknown pending lifecycle is outside this creation cohort"));
    }
    if (tombstones.some((item) => item.status === "pending") || document.annotations.some((item) =>
      item.annotationId !== command.annotationId && pending(item) && !cohort?.has(item.annotationId))) {
      return unavailable("unsettled-projection", document);
    }

    const cached = mutationParses.get(command.bookId)?.last;
    let units: MarkdownAggregate["units"] = [];
    if (previous !== null) {
      if (cached && equalBinding(cached.binding, authority) && equalBytes(cached.bytes, previous)) units = cached.aggregate.units;
      else {
        const parsed = await parseSemanticBookNoteV3(previous, command.bookId, authority.workspaceId);
        if (!parsed.ok) return failSecurity(parsed.reason);
        units = parsed.value.units;
      }
    }
    const hashes = new Map(units.map((unit) => [unit.annotationId, unit.entryHash] as const));
    const consistentIds = new Set(document.annotations.filter((item) => item.projectionState === "consistent").map((item) => item.annotationId));
    if (units.some((unit) => !consistentIds.has(unit.annotationId)) || document.annotations.some((item) =>
      item.annotationId !== command.annotationId && !cohort?.has(item.annotationId)
      && (item.projectionState !== "consistent" || !hashes.has(item.annotationId)))) {
      return unavailable("unsettled-projection", document);
    }
    if (!publication) return unavailable("source-unavailable", document);
    const observed = await readBytes(`${locationPaths.V3_ROOT}/${document.source.path}`, ctx);
    if (!observed.ok) return errorResult(ctx.operationId, observed.error);
    const sourceBytes = observed.value;
    if (publication.resolveSourceLocators !== undefined && typeof publication.resolveSourceLocators !== "function") {
      return failSecurity("invalid one-shot source-order capability");
    }
    const resolveSourceLocators = publication.resolveSourceLocators?.bind(publication);
    const orderedAnnotations = [target, ...document.annotations.filter((item) => item.annotationId !== target.annotationId
      && (cohort?.has(item.annotationId) || hashes.has(item.annotationId)))];

    const resultFromPositions = (
      positions: BookNoteSourceOrderV3["positions"][number][],
      unproved: boolean,
    ): Result<SourceOrderValue> =>
      okResult(ctx.operationId, {
        order: {
          positions,
          ...(unproved ? { unavailableReason: "unproved-position" } : {}),
        },
        document,
        source: sourceBytes,
      });

    if (resolveSourceLocators) {
      const locators = [];
      let unproved = false;
      for (const annotation of orderedAnnotations) {
        const decoded = decodeEpubLocatorV3(annotation.locator);
        if (!decoded.ok) { unproved = true; break; }
        // The decoder owns its payload. Only the request crosses the adapter boundary.
        locators.push(decoded.value);
      }
      const request = {
        source: { sourceId: document.bookId, format: "epub" as const, relativePath: document.source.path },
        bytes: new Uint8Array(sourceBytes),
        expectedSha256: document.source.sha256,
        expectedByteSize: document.source.byteSize,
        locators: structuredClone(locators),
      };
      const proofContext = { ...ctx };
      const proof = await boundary(ctx, "source-order one-shot proof", () => resolveSourceLocators(request, proofContext));
      if (proof.operationId !== ctx.operationId || proofContext.operationId !== ctx.operationId || proofContext.bookId !== ctx.bookId
        || proofContext.generation !== ctx.generation || proofContext.signal !== ctx.signal || request.source.sourceId !== document.bookId
        || request.source.format !== "epub" || request.source.relativePath !== document.source.path
        || request.expectedSha256 !== document.source.sha256 || request.expectedByteSize !== document.source.byteSize
        || !equalBytes(request.bytes, sourceBytes) || JSON.stringify(request.locators) !== JSON.stringify(locators)) {
        return failSecurity("one-shot source-order proof changed its inputs or operation");
      }
      if (!proof.ok) return errorResult(ctx.operationId, proof.error);

      const resolutions = proof.value;
      if (!Array.isArray(resolutions) || resolutions.length !== locators.length) {
        return failSecurity("invalid one-shot source-order resolution count or values");
      }
      for (let index = 0; index < resolutions.length; index += 1) {
        if (
          !Object.prototype.hasOwnProperty.call(resolutions, index) ||
          !validateLocatorResolution(resolutions[index]).ok
        ) {
          return failSecurity("invalid one-shot source-order resolution count or values");
        }
      }
      if (ctx.signal.aborted) return errorResult(ctx.operationId, cancelled());

      const positions: BookNoteSourceOrderV3["positions"][number][] = [];
      for (const [index, value] of (resolutions as readonly LocatorResolution[]).entries()) {
        const annotation = orderedAnnotations[index];
        const outcome = resolutionOutcome(value, locators[index]);
        if (outcome.kind === "source-missing" || outcome.kind === "source-changed") {
          return lostSourceError(outcome.kind);
        }
        if (outcome.kind === "unproved") {
          unproved = true;
          break;
        }
        positions.push({
          annotationId: annotation.annotationId,
          entryHash: hashes.get(annotation.annotationId),
          spineIndex: outcome.sectionIndex,
          start: outcome.start,
          end: outcome.end,
        });
      }
      return resultFromPositions(positions, unproved);
    }

    // Do not add a promise turn between the digest and the receiver's open call.
    const digest = await crypto.subtle.digest("SHA-256", sourceBytes);
    const actualSha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (sourceBytes.length !== document.source.byteSize || actualSha256 !== document.source.sha256.toLowerCase()) {
      return errorResult(
        ctx.operationId,
        createDomainError("source-changed", {
          message: "source-order EPUB bytes changed",
        }),
      );
    }

    const openSource = { sourceId: document.bookId, format: "epub" as const, relativePath: document.source.path };
    const openOptions = { expectedSha256: document.source.sha256 };
    const opened = await boundary(ctx, "source-order Publication.open", () => publication.open(openSource, ctx, openOptions));
    if (!opened.ok) return errorResult(ctx.operationId, opened.error);
    let prior: Result<SourceOrderValue> | undefined;
    try {
      if (opened.operationId !== ctx.operationId || openSource.sourceId !== document.bookId || openSource.format !== "epub"
        || openSource.relativePath !== document.source.path || openOptions.expectedSha256 !== document.source.sha256
        || typeof opened.value.resolveLocator !== "function" || typeof opened.value.close !== "function") {
        throw new Error("Publication changed source-order inputs or returned an invalid handle");
      }
      const positions: BookNoteSourceOrderV3["positions"][number][] = [];
      let unproved = false;
      for (const annotation of orderedAnnotations) {
        const decoded = decodeEpubLocatorV3(annotation.locator);
        if (!decoded.ok) { unproved = true; break; }
        const input = structuredClone(decoded.value);
        const resolved = await opened.value.resolveLocator(input, ctx);
        if (!isResult(resolved) || resolved.operationId !== ctx.operationId || JSON.stringify(input) !== JSON.stringify(decoded.value)) {
          prior = failSecurity("invalid source-order locator resolution");
          break;
        }
        if (!resolved.ok) { prior = errorResult(ctx.operationId, resolved.error); break; }
        const outcome = resolutionOutcome(resolved.value, decoded.value);
        if (outcome.kind === "source-missing" || outcome.kind === "source-changed") { prior = lostSourceError(outcome.kind); break; }
        if (outcome.kind === "unproved") { unproved = true; break; }
        positions.push({ annotationId: annotation.annotationId, entryHash: hashes.get(annotation.annotationId),
          spineIndex: outcome.sectionIndex, start: outcome.start, end: outcome.end });
      }
      prior ??= resultFromPositions(positions, unproved);
    } catch (cause) {
      prior = failed(cause);
    }
    // The open capability has been acquired even when selector inspection failed.
    const closed = await boundary({ ...ctx, signal: new AbortController().signal }, "source-order handle close", () =>
      opened.value.close({ ...ctx, signal: new AbortController().signal }));
    if (!closed.ok) return errorResult(ctx.operationId, closed.error);
    if (closed.operationId !== ctx.operationId || closed.value !== undefined) return failSecurity("invalid source-order handle close receipt");
    return prior;
  };

  async function patchCaptured(
    command: MarkdownPatchCommand,
    context: OperationContext,
    sourceContext: OperationContext,
    cohort?: readonly CreateMarkdownUnitCommand[],
    batchReceipts?: MarkdownPatchReceipt[],
  ): Promise<Result<MarkdownPatchReceipt>> {
    const workspace = { watch: watchWorkspaceMarker(vault) };
    try {
      return await patchWatchingMarker(command, context, sourceContext, workspace, cohort, batchReceipts);
    } finally {
      workspace.watch.close();
    }
  }

  async function patchWatchingMarker(
    command: MarkdownPatchCommand,
    context: OperationContext,
    sourceContext: OperationContext,
    workspace: { watch: ReturnType<typeof watchWorkspaceMarker> },
    cohort?: readonly CreateMarkdownUnitCommand[],
    batchReceipts?: MarkdownPatchReceipt[],
  ): Promise<Result<MarkdownPatchReceipt>> {
    const bookId = command.bookId;
    const lifetime = artifacts.capture(bookId, sourceContext, () => (mutationDepth.get(bookId) ?? 0) > 0);
    if (!lifetime?.current()) return errorResult(context.operationId, conflict("BookNotes patch is outside its active lease"));
    const markerRead = await readBytes(locationPaths.V3_MARKER, context);
    if (!markerRead.ok) return markerRead;
    let markerBytes = markerRead.value;
    const initialMarker = decodeBookNoteAuthorityMarker(markerBytes);
    if (!initialMarker) return errorResult(context.operationId, securityRejected("invalid BookNotes workspace marker"));

    const bound = await binding(bookId, context);
    if (!bound.ok) return errorResult(context.operationId, bound.error);
    const authority = bound.value;
    if (initialMarker.workspaceId !== authority.workspaceId || !workspace.watch.current()) {
      return errorResult(context.operationId, conflict("BookNotes workspace changed before planning"));
    }
    const snapshot = await raw(authority.notePath, context);
    if (!snapshot.ok) return errorResult(context.operationId, snapshot.error);
    const before = snapshot.value;
    const first = before === null;
    const isCreate = command.payload.operation === "create-unit";
    if (isCreate && command.payload.requireExistingFile === true && first) {
      return errorResult(context.operationId, conflict("create-unit requires its existing owned Markdown file"));
    }
    if (first && initialMarker.schemaVersion === 3) {
      return errorResult(context.operationId, conflict("missing owned Markdown cannot be created by a highlight"));
    }
    const activateExisting = vault.activateExistingMarkdownIfUnchanged?.bind(vault);
    if (!first && typeof activateExisting !== "function") {
      return errorResult(context.operationId, createDomainError("unsupported", { message: "conditional existing BookNotes activation unavailable" }));
    }
    const proofResult = isCreate ? await orderProof(command, before, authority, context, cohort && new Set(cohort.map((unit) => unit.annotationId)))
      : okResult(context.operationId, { order: undefined, document: undefined, source: undefined });
    if (!proofResult.ok) return errorResult(context.operationId, proofResult.error);
    const proof = proofResult.value;
    const orderUnchanged = async (checkContext: OperationContext): Promise<DomainError | undefined> => {
      if (!proof.document) return undefined;
      const currentBook = await boundary(checkContext, "source-order BookDocument recheck", () => store.readBook(bookId, checkContext));
      if (!currentBook.ok) return currentBook.error;
      if (JSON.stringify(currentBook.value) !== JSON.stringify(proof.document)) {
        return conflict("source-order BookDocument changed during activation");
      }
      if (!proof.source) return undefined;
      const currentSource = await matchesBytes(`${locationPaths.V3_ROOT}/${proof.document.source.path}`, proof.source, checkContext);
      if (!currentSource.ok) return currentSource.error;
      if (!currentSource.value) return createDomainError("source-changed", { message: "source-order EPUB changed during activation" });
      return undefined;
    };
    const plannedResult = cohort
      ? await patchSemanticBookNoteCreateBatchV3(before, bookId, authority.workspaceId, cohort, proof.order)
        .then((result) => result.ok ? { ...result, value: { ...result.value, receipt: result.value.receipts[0] } } : result)
      : await patchSemanticBookNoteV3(before, bookId, authority.workspaceId, command, proof.order)
        .then((result) => result.ok ? { ...result, value: { ...result.value, receipts: [result.value.receipt] } } : result);
    if (!plannedResult.ok) return errorResult(context.operationId, plannedResult.code === "conflict" ? conflict(plannedResult.reason) : securityRejected(plannedResult.reason));
    const planned = plannedResult.value;
    const receipts = planned.receipts;
    const receiptValidationError = receipts.map(validateMarkdownPatchReceipt).find(Boolean);
    if (receiptValidationError) return errorResult(context.operationId, receiptValidationError);
    if (context.signal.aborted) return errorResult(context.operationId, cancelled());
    if (inFlight.has(bookId) || !lifetime.current()) {
      return errorResult(context.operationId, conflict("BookNotes storage activation already in progress or lease changed"));
    }

    inFlight.add(bookId);
    const recoveryContext = { ...context, signal: new AbortController().signal };
    let paths: Artifacts | undefined;
    let activeDispatched = false;
    let activationIdentityVerified = false;
    let committed = false;
    const markerCurrent = () => workspace.watch.current();
    const verifyMarker = (operation: OperationContext) => workspace.watch.verify(markerBytes, operation);
    const verifyCommit = async () => markerCurrent()
      && await inspectCommitted(authority, planned.bytes, recoveryContext)
      && (await verifyMarker(recoveryContext)).ok;

    try {
      let legacyDigest: string | undefined;
      if (initialMarker.schemaVersion === 1) {
        legacyDigest = await sha256Hex(markerBytes);
        const beforePromotion = await verifyMarker(context);
        if (!beforePromotion.ok) return beforePromotion;
      }
      const promoted = await store.promoteLegacyOwnershipForWrite?.(context, legacyDigest);
      if (promoted && !promoted.ok) return promoted;
      if (promoted?.value) {
        if (initialMarker.schemaVersion !== 1) {
          return errorResult(context.operationId, conflict("unexpected BookNotes workspace marker promotion"));
        }
        // The store just wrote the one authorized marker transition. Bind its
        // exact published bytes before accepting any post-promotion authority.
        markerBytes = bootstrapBytes({ ...initialMarker, schemaVersion: 2, bookNoteOwnership: "paired-v1" });
        workspace.watch.close();
        workspace.watch = watchWorkspaceMarker(vault);
        const upgraded = await verifyMarker(context);
        if (!upgraded.ok) return upgraded;
        const owned = await unchanged(authority, context, true);
        if (!owned.ok) return owned;
        const afterUpgrade = await raw(authority.notePath, context);
        if (!afterUpgrade.ok) return afterUpgrade;
        if (!sameRaw(before, afterUpgrade.value)) return errorResult(context.operationId, conflict("BookNotes changed during ownership upgrade"));
      }
      if (!lifetime.current()) return errorResult(context.operationId, conflict("BookNotes lease changed before staging"));
      const beforeStage = await verifyMarker(context);
      if (!beforeStage.ok) return beforeStage;
      const area = lifetime.open(authority, first, { watch: workspace.watch, bytes: markerBytes });
      paths = area.paths;
      const ownedPaths = paths;
      const preDispatchFailure = (error: DomainError) => retained(context, error, ownedPaths, false, false);
      const prepared = await area.prepare(context);
      if (!prepared.ok) return preDispatchFailure(prepared.error);
      if (first) {
        const preserved = await area.preserve(planned.bytes, context);
        if (!preserved.ok) return preDispatchFailure(preserved.error);
      }
      const output = planned.aggregate;
      if (receipts.some((receipt) => (output.units.find((unit) => unit.annotationId === receipt.annotationId)?.entryHash ?? null) !== receipt.entryHash)) {
        return preDispatchFailure(securityRejected("staged semantic receipt mismatch"));
      }
      if (!first) {
        const preserved = await area.preserve(before, context);
        if (!preserved.ok) return preDispatchFailure(preserved.error);
      }
      const stable = await unchanged(authority, context);
      if (!stable.ok) return preDispatchFailure(stable.error);
      const beforeActivation = await raw(authority.notePath, context);
      if (!beforeActivation.ok) return preDispatchFailure(beforeActivation.error);
      if (!sameRaw(before, beforeActivation.value)) return preDispatchFailure(conflict("active note bytes changed before activation"));
      const lastBinding = await unchanged(authority, context);
      if (!lastBinding.ok) return preDispatchFailure(lastBinding.error);
      if (context.signal.aborted) return preDispatchFailure(cancelled());
      const initialOrderError = await orderUnchanged(context);
      if (initialOrderError) return preDispatchFailure(initialOrderError);
      if (context.signal.aborted) return preDispatchFailure(cancelled());
      if (first) {
        const candidate = await area.readCandidate(context);
        if (!candidate.ok) return preDispatchFailure(candidate.error);
        if (!equalBytes(candidate.value, planned.bytes)) return preDispatchFailure(conflict("staged note changed before activation"));
      }
      const activationBinding = await unchanged(authority, context, true);
      if (!activationBinding.ok) return preDispatchFailure(activationBinding.error);
      const finalMarker = await verifyMarker(context);
      if (!finalMarker.ok) return preDispatchFailure(finalMarker.error);
      if (context.signal.aborted) return preDispatchFailure(cancelled());
      if (!lifetime.current()) return preDispatchFailure(conflict("BookNotes lease changed before activation"));

      activeDispatched = true;
      if (!first) {
        let activationFailure: DomainError | undefined;
        let activationUncertain = false;
        try {
          const activation = await activateExisting!(authority.notePath, new Uint8Array(before), new Uint8Array(planned.bytes),
            recoveryContext, () => lifetime.current() && markerCurrent());
          if (!isResult(activation) || activation.operationId !== recoveryContext.operationId) {
            activationFailure = securityRejected("invalid BookNotes conditional activation Result");
            activationUncertain = true;
          } else if (!activation.ok) {
            activationFailure = activation.error;
            activationUncertain = activation.error.code === "partial";
            const cause = activation.error.cause;
            activationIdentityVerified = activationUncertain && typeof cause === "object" && cause !== null
              && (cause as { verifiedCommitted?: unknown }).verifiedCommitted === true;
          } else if (!activation.value || activation.value.path !== authority.notePath || activation.value.activation !== "applied") {
            activationFailure = securityRejected("invalid BookNotes conditional activation receipt");
            activationUncertain = true;
          } else activationIdentityVerified = true;
        } catch (cause) {
          activationFailure = createDomainError("failed", { message: "BookNotes conditional activation threw", cause });
          activationUncertain = true;
        }

        if (activationFailure) {
          if (!activationUncertain && activationFailure.code === "stale") activeDispatched = false;
          if (activationUncertain) {
            const plannedObserved = await verifyCommit();
            committed = activationIdentityVerified && plannedObserved;
          }
          return retained(
            context,
            activationFailure,
            paths,
            committed,
            activationUncertain,
          );
        }
      } else {
        const publishedFirst = await boundary(recoveryContext, "BookNotes activation rename", () => area.publishFirstNote(recoveryContext));
        if (!publishedFirst.ok) {
          const original = publishedFirst.error;
          if (original.code === "stale" && !markerCurrent()) {
            activeDispatched = false;
            return preDispatchFailure(original);
          }
          const plannedStateObserved = await verifyCommit();
          const amendedError = {
            ...original,
            cause: { error: original, plannedStateObserved },
          } as DomainError;
          return retained(context, amendedError, paths, false, true);
        }
      }

      const finalRead = await readBytes(authority.notePath, recoveryContext);
      if (!finalRead.ok || !equalBytes(finalRead.value, planned.bytes)) {
        return retained(context, finalRead.ok ? conflict("active note readback mismatch; active content retained") : finalRead.error, paths, false, true);
      }
      const finalBinding = await unchanged(authority, recoveryContext, true);
      if (!finalBinding.ok) return retained(context, finalBinding.error, paths, false, true);
      const committedMarker = await verifyMarker(recoveryContext);
      if (!committedMarker.ok) return retained(context, committedMarker.error, paths, false, true);
      committed = true;

      const mutationSlot = mutationParses.get(bookId);
      if (
        mutationSlot?.last &&
        equalBinding(mutationSlot.last.binding, authority)
      ) {
        mutationSlot.last = finalRead.value.byteLength <= MAX_MUTATION_PARSE_BYTES
          ? { binding: { ...authority }, bytes: finalRead.value, aggregate: output }
          : undefined;
      }

      const published = await area.published(
        before,
        planned.bytes,
        receipts,
        recoveryContext,
      );

      if (!published.deferred && !context.signal.aborted) {
        const beforeRetireOrderError = await orderUnchanged(recoveryContext);
        if (beforeRetireOrderError) {
          return retained(
            context,
            beforeRetireOrderError,
            paths,
            true,
            true,
          );
        }

        const retirement = await published.retire(context);
        if (!retirement.ok && retirement.error.code !== "unsupported"
          && !(retirement.error.code === "cancelled" && context.signal.aborted)) {
          return retained(context, retirement.error, paths, true, true);
        }
        if (!retirement.ok && retirement.error.code === "unsupported") console.warn("BookNotes saved with retained recovery artifacts", retirement.error);
      }
      const settledBinding = await unchanged(authority, recoveryContext);
      if (!settledBinding.ok) return retained(context, settledBinding.error, paths, true, true);
      const cleanupRead = await readBytes(authority.notePath, recoveryContext);
      if (!cleanupRead.ok || !equalBytes(cleanupRead.value, planned.bytes)) {
        return retained(context, cleanupRead.ok ? conflict("active note changed during cleanup") : cleanupRead.error, paths, true, true);
      }
      const afterRetireOrderError = await orderUnchanged(recoveryContext);
      if (afterRetireOrderError) return retained(context, afterRetireOrderError, paths, true, true);
      const settledMarker = await verifyMarker(recoveryContext);
      if (!settledMarker.ok) return retained(context, settledMarker.error, paths, false, true);

      const reader = parseSlot(bookId, true);
      if (reader) rememberParse(reader, authority, cleanupRead.value, output, true);
      batchReceipts?.push(...receipts);
      return okResult(context.operationId, { ...planned.receipt });
    } catch (cause) {
      const failure = createDomainError("failed", {
        message: "BookNotes patch failed",
        cause,
      });
      if (activeDispatched && !committed) {
        const plannedObserved = await verifyCommit();
        committed = activationIdentityVerified && plannedObserved;
      }
      return paths
        ? retained(context, failure, paths, committed && markerCurrent(), activeDispatched)
        : errorResult(context.operationId, failure);
    } finally {
      inFlight.delete(bookId);
      const watch = watches.get(bookId);
      if (watch && activeDispatched) watch.pending.push({ kind: "modify", path: authority.notePath });
      if (watch && (watch.pending.length || !watch.initialized)) startRefresh(bookId, watch);
    }
  }

  function emit(bookId: BookId, watch: Watch, notification: DirectNotification): void {
    const subscribers = [...watch.subscribers];
    for (const subscriber of subscribers) {
      if (!subscriber.active || watches.get(bookId) !== watch) continue;
      try {
        subscriber.listener(notification);
      } catch (cause) {
        diagnostic(bookId, createDomainError("failed", { message: "BookNotes subscriber threw", cause }));
      }
    }
  }

  function relevant(bookId: BookId, watch: Watch, change: VaultChange): boolean {
    const paths: string[] = [];
    if (change.path !== undefined) paths.push(change.path);
    if (change.previousPath !== undefined) paths.push(change.previousPath);
    const actualBookPath = locationPaths.v3BookPath(bookId, "books");

    return paths.some(
      (path) =>
        path === watch.binding?.notePath ||
        path === watch.missingNotePath ||
        path === actualBookPath ||
        path === locationPaths.V3_MARKER ||
        path === locationPaths.V3_ROOT ||
        path === `${locationPaths.V3_ROOT}/notes` ||
        path === `${locationPaths.V3_ROOT}/workspace` ||
        path === `${locationPaths.V3_ROOT}/workspace/books`,
    );
  }

  async function refresh(bookId: BookId, watch: Watch): Promise<void> {
    const ctx: OperationContext = {
        operationId: "v3-notes-notification",
        bookId,
        generation: 0,
        signal: new AbortController().signal,
    };
    try {
      while (
        watches.get(bookId) === watch &&
        watch.subscribers.size > 0 &&
        !mutating(bookId)
      ) {
        const changes = watch.pending.splice(0);
        const initial = !watch.initialized;
        let opening: { book: BookDocumentV3; markdown?: Uint8Array } | undefined;
        const bindingResult = await binding(bookId, ctx, (book, markdown) => { opening = { book, markdown }; });

        if (watches.get(bookId) !== watch || watch.subscribers.size === 0) return;
        if (mutating(bookId)) {
          watch.pending.unshift(...changes);
          return;
        }

        const oldBinding = watch.binding;
        const previouslyAvailable = watch.authorityAvailable;
        watch.initialized = true;
        const matched = changes.some((change) => relevant(bookId, watch, change)
          || (bindingResult.ok && [change.path, change.previousPath].includes(bindingResult.value.notePath)));

        if (!bindingResult.ok) {
          const error = bindingResult.error;
          watch.authorityAvailable = false;
          const cause = error.cause;
          const missing = error.code === "missing" && isJsonObject(cause) && cause.kind === "missing-owned-markdown"
            && typeof cause.notePath === "string" && locationPaths.pattern(/^notes\/[^/:]+\.md$/).test(cause.notePath) ? cause.notePath : undefined;
          watch.missingNotePath = missing ?? watch.missingNotePath;
          if (!missing) diagnostic(bookId, error);
          // A schema 3 lookup cannot inspect an unsupported destination.
          // Report the move only for the known missing canonical path.
          const movedOutside = missing && changes.some(change => change.kind === "rename"
            && change.previousPath === missing && (!locationPaths.pattern(/^notes\/[^/:]+\.md$/).test(change.path)
              || !!locationPaths.validateV3PhysicalPath(change.path)));

          if (initial || matched || previouslyAvailable) {
            emit(bookId, watch, {
              bookId,
              payload: {
                kind: missing ? "missing" : "diagnostic",
                ...(movedOutside ? { reason: "unsupported-path" } : {}),
                code: error.code,
                message: error.message ?? "BookNotes binding refresh failed",
              },
            });
          }
        } else {
          const nextBinding = bindingResult.value;
          const changed = oldBinding !== undefined && !equalBinding(oldBinding, nextBinding);
          watch.missingNotePath = undefined;
          watch.binding = nextBinding;

          const shouldLoad = matched || changed || (!initial && !previouslyAvailable);
          if (!shouldLoad) {
            watch.authorityAvailable = true;
          } else {
            // The lookup just sampled this exact binding. Keep the independent
            // verification after parsing and hashing, including on cache hits.
            const snapshot = opening
              ? await observeSnapshot(bookId, ctx, true, opening.markdown === undefined, { ...opening, binding: nextBinding })
              : undefined;
            const loadResult = snapshot && !snapshot.ok ? snapshot
              : snapshot?.value ? okResult(ctx.operationId, snapshot.value.aggregate)
              : await loadCaptured(bookId, ctx);
            if (watches.get(bookId) !== watch || watch.subscribers.size === 0) return;
            if (mutating(bookId)) {
              watch.pending.unshift(...changes);
              return;
            }

            watch.authorityAvailable = true;
            if (loadResult.ok) {
              emit(bookId, watch, {
                bookId,
                payload: {
                  kind: "refreshed",
                  ...(loadResult.value.coverage
                    ? { coverage: loadResult.value.coverage }
                    : {}),
                },
              });
            } else {
              const error = loadResult.error;
              if (error.code !== "missing") diagnostic(bookId, error);

              emit(bookId, watch, {
                bookId,
                payload: {
                  kind: error.code === "missing" ? "missing" : "diagnostic",
                  code: error.code,
                  message: error.message ?? "BookNotes refresh failed",
                },
              });
            }
          }
        }

        if (watch.pending.length === 0) return;
      }
    } catch (cause) {
      const message = "BookNotes notification refresh threw";
      diagnostic(bookId, createDomainError("failed", { message: message, cause }));
      if (watches.get(bookId) === watch) {
        emit(bookId, watch, {
          bookId,
          payload: { kind: "diagnostic", code: "failed", message },
        });
      }
    } finally {
      watch.running = false;
      if (
        watches.get(bookId) === watch &&
        watch.pending.length > 0 &&
        !mutating(bookId)
      ) {
        startRefresh(bookId, watch);
      }
    }
  }

  function startRefresh(bookId: BookId, watch: Watch): void {
    if (
      watch.running ||
      mutating(bookId) ||
      watches.get(bookId) !== watch
    ) {
      return;
    }
    watch.running = true;
    void refresh(bookId, watch);
  }

  function onChange(change: VaultChange): void {
    const paths = [change.path, change.previousPath];
    for (const [bookId, watch] of watches) {
      const initialV3Change =
        !watch.initialized &&
        paths.some((path) => path === locationPaths.V3_ROOT || path?.startsWith(`${locationPaths.V3_ROOT}/`));
      const bookDocumentChange = paths.some((path) => path?.startsWith(`${locationPaths.V3_ROOT}/workspace/books/`));
      if (!relevant(bookId, watch, change) && !initialV3Change && !bookDocumentChange) continue;

      watch.pending.push({ ...change });
      startRefresh(bookId, watch);
    }
  }

  function subscribe(bookId: BookId, listener: Subscriber["listener"]): Unsubscribe {
    if (!UUID.test(bookId) || typeof listener !== "function") {
      diagnostic(bookId, invalidInput("invalid BookNotes subscription"));
      return () => undefined;
    }

    let watch = watches.get(bookId);
    if (watch === undefined) {
      watch = {
        subscribers: new Set<Subscriber>(),
        pending: [],
        running: false,
        initialized: false,
        authorityAvailable: false,
      };
      watches.set(bookId, watch);
    }

    const subscriber: Subscriber = { active: true, listener };
    watch.subscribers.add(subscriber);

    if (!upstream) {
      let live = true;
      try {
        const detach = vault.subscribe((change) => {
          if (live) onChange(change);
        });
        upstream = () => {
          live = false;
          detach();
        };
      } catch (cause) {
        live = false;
        diagnostic(bookId, createDomainError("failed", { message: "Vault BookNotes subscribe threw", cause }));
      }
    }

    startRefresh(bookId, watch);
    const ownedWatch = watch;
    return () => {
      if (!subscriber.active) return;
      subscriber.active = false;
      ownedWatch.subscribers.delete(subscriber);

      if (ownedWatch.subscribers.size === 0 && watches.get(bookId) === ownedWatch) {
        watches.delete(bookId);
        if (watchedParse?.watch === ownedWatch) watchedParse = undefined;
      }

      if (!watches.size && upstream) {
        const detach = upstream;
        upstream = undefined;
        try {
          detach();
        } catch (cause) {
          diagnostic(bookId, createDomainError("failed", { message: "Vault BookNotes unsubscribe threw", cause }));
        }
      }
    };
  }

  return {
    beginMutation(bookId, context, owner) {
      const endArtifacts =
        context || owner
          ? artifacts.begin(bookId, context, owner)
          : undefined;
      const depth = mutationDepth.get(bookId) ?? 0;
      if (!depth) mutationParses.set(bookId, {});
      mutationDepth.set(bookId, depth + 1);

      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        endArtifacts?.();
        const nextDepth = (mutationDepth.get(bookId) ?? 1) - 1;
        if (!nextDepth) {
          mutationDepth.delete(bookId);
          mutationParses.delete(bookId);
        } else {
          mutationDepth.set(bookId, nextDepth);
        }
        const watch = watches.get(bookId);
        if (watch) startRefresh(bookId, watch);
      };
    },

    async finishMutation(bookId, context, owner?: object) {
      if (inFlight.has(bookId)) {
        return errorResult(context.operationId, conflict("BookNotes activation is still in flight"));
      }
      return boundary(context, "BookNotes working-copy settlement", () =>
        artifacts.finish(bookId, context, owner),
      );
    },

    async loadMutationObservation(bookId, context) {
      const error = scope(bookId, context);
      if (error) return errorResult(context?.operationId, error);
      return boundary(context, "embedded mutation observation", () =>
        observeSnapshot(bookId, { ...context }, false),
      );
    },

    async loadPairedReadback(bookId, context) {
      const error = scope(bookId, context);
      if (error) return errorResult(context?.operationId, error);
      return boundary(context, "paired mutation readback", () =>
        observeSnapshot(bookId, { ...context }, false, true),
      );
    },

    async loadForMutation(bookId, context) {
      const error = scope(bookId, context);
      if (error) return errorResult(context?.operationId, error);
      return boundary(context, "mutation BookNotes load", () =>
        loadCaptured(bookId, { ...context }, false),
      );
    },

    async planOrdinaryHighlightPatch(
      command,
      pending,
      authority,
      beforeNote,
      context,
    ) {
      const validationError =
        scope(command.bookId, context) ??
        validateSemanticMarkdownPatchCommand(command) ??
        validateBookNoteBinding(authority);
      if (validationError) return errorResult(context.operationId, validationError);

      if (
        pending.bookId !== authority.bookId ||
        command.bookId !== authority.bookId ||
        authority.notePath !== `${locationPaths.V3_ROOT}/${pending.note.path}` ||
        (command.payload.operation !== "create-unit" && command.payload.operation !== "remove-unit")
      ) {
        return errorResult(context.operationId, securityRejected("invalid ordinary highlight planning scope"));
      }

      return boundary(context, "ordinary highlight plan", async () => {
        const proof =
          command.payload.operation === "create-unit"
            ? await orderProof(
                command,
                beforeNote,
                authority,
                context,
                undefined,
                pending,
              )
            : okResult(context.operationId, {
                order: undefined,
                source: undefined,
              });
        if (!proof.ok) return proof;

        const patched = await patchSemanticBookNoteV3(
          beforeNote,
          command.bookId,
          authority.workspaceId,
          command,
          proof.value.order,
        );
        if (!patched.ok) return errorResult(context.operationId, patched.code === "conflict" ? conflict(patched.reason) : securityRejected(patched.reason));
        return okResult(context.operationId, {
          bytes: patched.value.bytes,
          receipt: patched.value.receipt,
          async verifySource(checkContext) {
            if (!proof.value.source) return okResult(checkContext.operationId, true);
            const observed = await matchesBytes(`${locationPaths.V3_ROOT}/${pending.source.path}`, proof.value.source, checkContext);
            if (!observed.ok) return observed;
            if (!observed.value) {
              return errorResult(checkContext.operationId, createDomainError("source-changed", { message: "source-order EPUB changed during highlight transaction" }));
            }
            return okResult(checkContext.operationId, true);
          },
          observeActivation() {
            const watch = watches.get(command.bookId);
            if (watch) {
              watch.pending.push({ kind: "modify", path: authority.notePath });
              startRefresh(command.bookId, watch);
            }
          },
        });
      });
    },

    async patchCreateBatch(commands, context) {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId, contextError);

      const cohort = captureSemanticMarkdownCreateCohort(commands);
      if (!cohort) return errorResult(context.operationId, invalidInput("Invalid creation cohort"));
      const first = cohort[0];
      const scopeError = scope(first.bookId, context);
      if (scopeError) return errorResult(context.operationId, scopeError);

      const receipts: MarkdownPatchReceipt[] = [];
      const patched = await boundary(context, "BookNotes create cohort", () =>
        patchCaptured(first, { ...context }, context, cohort, receipts),
      );
      return patched.ok ? okResult(context.operationId, receipts) : patched;
    },

    async load(bookId, context) {
      const error = scope(bookId, context);
      if (error) {
        return errorResult(
          context?.operationId ?? "v3-notes-invalid-context",
          error,
        );
      }
      const captured = { ...context };
      try {
        return await loadCaptured(bookId, captured);
      } catch (cause) {
        return errorResult(
          captured.operationId,
          createDomainError("failed", { message: "BookNotes load threw", cause }),
        );
      }
    },

    async patch(command, context) {
      const contextError = operationContextError(context);
      if (contextError) return errorResult(context?.operationId ?? "v3-notes-invalid-context", contextError);
      const captured = { ...context };
      try {
        const commandError = validateSemanticMarkdownPatchCommand(command);
        if (commandError) return errorResult(captured.operationId, commandError);
        const scopeError = scope(command.bookId, captured);
        if (scopeError) return errorResult(captured.operationId, scopeError);
        const snapshot = { ...command, precondition: { ...command.precondition }, payload: { ...command.payload } };
        return await patchCaptured(snapshot, captured, context);
      } catch (cause) {
        return errorResult(captured.operationId, createDomainError("failed", { message: "BookNotes patch threw", cause }));
      }
    },

    subscribe,
  };
}
