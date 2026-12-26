import readerSessionSource from "../src/data/reader-session.ts?raw";
import contractsSource from "../src/data/contracts.ts?raw";
import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type TypedEpubTextLocator, type LocatorV3, type OperationContext, type Result, type SelectionSnapshot } from "../src/data/contracts";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import type { BookSnapshot, DataOutcome, ReaderDataCommand, ReaderDataService, ReadingStateSnapshot, ReadingStatePatch } from "../src/data/reader-data-contracts";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3ReaderSession } from "../src/data/reader-session";

const locator: LocatorV3 = { kind: "epub-text", payload: { adapter: "test" } };
const metadata = { title: "Book", authors: ["Author"], format: "epub" as const };
const book = (bookId = "book-1") => ({
  kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
  metadata, source: { path: "library/book.epub", sha256: "a".repeat(64), byteSize: 4 },
  note: { path: "notes/book.md", format: "reading-notes-v3" }, annotations: [],
  createdAt: "2026-09-23T00:00:00.000Z", updatedAt: "2026-09-23T00:00:00.000Z",
}) as BookSnapshot;
const selection = (generation = 1): SelectionSnapshot => ({ format: "epub", payload: {
  sourceId: "book-1", generation, purpose: "highlight", href: "OPS/chapter.xhtml",
  range: { unit: "utf16", start: 0, end: 5 },
  quote: { normalization: "safe-content-utf16-v1", exact: "Hello", prefix: "", suffix: "\n" },
} });
const context = (operationId = "session-op"): OperationContext =>
  ({ operationId, generation: 0, signal: new AbortController().signal });
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}
function publicationHandle(overrides: Partial<PublicationHandle> = {}): PublicationHandle {
  return {
    metadata: () => metadata, navigation: () => ({ entries: [] }),
    search: async () => okResult("session-op", []),
    captureLocator: async () => okResult("session-op", locator),
    resolveLocator: async () => okResult("session-op", { status: "exact", payload: {} }),
    close: async () => okResult("session-op", undefined), ...overrides,
  };
}
function services(
  open: PublicationService["open"], loadBook: ReaderDataService["loadBook"],
  apply: ReaderDataService["apply"] = async () => okResult("session-op", {
    kind: "color-updated", bookId: "book-1", annotationId: "annotation-1", revision: 1, color: "yellow",
  }),
): { publicationService: PublicationService; readerDataService: ReaderDataService } {
  return {
    publicationService: { inspect: async () => okResult("session-op", metadata), open },
    readerDataService: {
      initialize: async () => okResult("session-op", {}), listBooks: async () => okResult("session-op", []),
      importBook: async () => okResult("session-op", { kind: "duplicate-source", existingBookIds: [] }),
      loadBook, apply,
      loadReadingState: async () => okResult("session-op", { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 }),
      saveReadingState: async () => okResult("session-op", { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 }),
      reconcile: async () => okResult("session-op", { kind: "reconciled", bookId: "book-1", diagnostics: [] }),
    },
  };
}

const readingLocator = (): TypedEpubTextLocator => ({ kind: "epub-text", payload: {
  href: "OPS/chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 },
  quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" },
} });
const readingState = (revision = 0): ReadingStateSnapshot => ({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision,
  resume: { locator: { kind: "epub-text", ...readingLocator().payload }, progress: 0.9, updatedAt: "2026-10-03T00:00:00Z" } });
const readingPatch = (expectedRevision = 0): ReadingStatePatch => ({ payload: { expectedRevision, expectedSource: book().source, reason: "toc", resume: { locator: readingLocator() } } });
async function stateSession() {
  const resolve = vi.fn<PublicationHandle["resolveLocator"]>(async (_locator, ctx) => okResult(ctx.operationId, { status: "approximate", payload: { href: "OPS/chapter.xhtml" }, reason: "chapter-level point" }));
  const close = vi.fn<PublicationHandle["close"]>(async (ctx) => okResult(ctx.operationId, undefined));
  const open = vi.fn<PublicationService["open"]>(async (_source, ctx) => okResult(ctx.operationId, publicationHandle({ resolveLocator: resolve, close })));
  const options = services(open, async (id) => okResult("session-op", book(id)));
  const query = vi.fn<ReaderDataService["loadReadingState"]>(async (_id, ctx) => okResult(ctx.operationId, readingState()));
  const save = vi.fn<ReaderDataService["saveReadingState"]>(async (_id, patch, ctx) => okResult(ctx.operationId, readingState((patch.payload.expectedRevision as number) + 1)));
  options.readerDataService.loadReadingState = query; options.readerDataService.saveReadingState = save;
  const session = new V3ReaderSession(options); await session.load("book-1", context());
  return { session, query, save, resolve, open, close, options };
}

describe("V3ReaderSession copy diagnostics", () => {
  const snapshot = (bookId = "book-1", workspaceId = "ws-copy") => ({ workspaceId, copies: [{ bookId, canonicalPath: `workspace/states/${bookId}.json`,
    copyPaths: [`workspace/states/${bookId} 3.json`], total: 1, truncated: false }], total: 1, truncated: false });
  it("binds a metadata-only query to the active book and generation without navigation, capture, or saving", async () => {
    const f = await stateSession(); const query = vi.fn(async (ctx: OperationContext) => okResult(ctx.operationId, snapshot()));
    f.options.readerDataService.queryReadingStateCopies = query;
    const navigate = vi.spyOn(f.session, "recordNavigation");
    expect(await f.session.queryReadingStateCopies(context())).toMatchObject({ ok: true, value: snapshot() });
    expect(query.mock.calls[0][0]).toMatchObject({ bookId: "book-1", generation: f.session.currentGeneration });
    expect(navigate).not.toHaveBeenCalled(); expect(f.query).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled(); expect(f.resolve).not.toHaveBeenCalled();
    expect(await f.session.queryReadingStateCopies({ ...context(), bookId: "other" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(query).toHaveBeenCalledTimes(1);
  });
  it.each(["reload", "cancel", "dispose", "parent-abort"])("fences a late diagnostic result after %s and aborts its linked context", async (action) => {
    const f = await stateSession(); const pending = deferred<ReturnType<typeof okResult<ReturnType<typeof snapshot>>>>(); let bound: OperationContext | undefined;
    f.options.readerDataService.queryReadingStateCopies = async (ctx) => { bound = ctx; return pending.promise; };
    const controller = new AbortController(); const query = f.session.queryReadingStateCopies({ ...context(), signal: controller.signal });
    if (action === "reload") await f.session.load("book-2", context());
    else if (action === "dispose") await f.session.dispose(context());
    else if (action === "cancel") f.session.cancel();
    else controller.abort();
    expect(bound?.signal.aborted).toBe(true); pending.resolve(okResult("session-op", snapshot()));
    expect(await query).toMatchObject({ ok: false, error: { code: action === "parent-abort" ? "cancelled" : "stale" } });
  });
  it.each(["workspace", "book", "dto", "result", "hidden-group"])("rejects %s mismatch from optional diagnostic service", async (fault) => {
    const f = await stateSession();
    f.options.readerDataService.validateWorkspace = async () => okResult("session-op", { workspaceId: "ws-copy" });
    await f.session.load("book-1", context());
    f.options.readerDataService.queryReadingStateCopies = async () => fault === "result" ? {} as never : okResult("session-op",
      fault === "workspace" ? snapshot("book-1", "other") : fault === "book" ? snapshot("other")
        : fault === "hidden-group" ? { ...snapshot(), total: 2, truncated: true } : { ...snapshot(), total: 0 });
    expect(await f.session.queryReadingStateCopies(context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
  });
  it.each(["book", "workspace"])("review P2 Session rejects Result value getters changing %s without invoking them", async (fault) => {
    const f = await stateSession(); let gets = 0;
    f.options.readerDataService.validateWorkspace = async () => okResult("session-op", { workspaceId: "ws-copy" }); await f.session.load("book-1", context());
    const legal = snapshot(), foreign = snapshot(fault === "book" ? "book-2" : "book-1", fault === "workspace" ? "foreign-workspace" : "ws-copy");
    const response = Object.defineProperty({ ok: true, operationId: "session-op" }, "value", { enumerable: true, get() { return ++gets <= 4 ? legal : foreign; } });
    f.options.readerDataService.queryReadingStateCopies = async () => response as Result<ReturnType<typeof snapshot>>;
    expect(await f.session.queryReadingStateCopies(context())).toMatchObject({ ok: false, error: { code: "security-rejected" } }); expect(gets).toBe(0);
  });
  it.each(["generation", "parent-abort"])("review P2 Session fences %s changes during external descriptor capture", async (fault) => {
    const f = await stateSession(); const controller = new AbortController(); let reflected = false;
    const payload = new Proxy(snapshot(), { getOwnPropertyDescriptor(target, key) {
      reflected = true; if (fault === "generation") f.session.cancel(); else controller.abort();
      return Reflect.getOwnPropertyDescriptor(target, key);
    } });
    f.options.readerDataService.queryReadingStateCopies = async () => okResult("session-op", payload);
    expect(await f.session.queryReadingStateCopies({ ...context(), signal: controller.signal })).toMatchObject({ ok: false, error: { code: fault === "generation" ? "stale" : "cancelled" } });
    expect(reflected).toBe(true);
  });
  it("keeps optional legacy services compatible and releases linked listeners", async () => {
    const f = await stateSession(); expect(await f.session.queryReadingStateCopies(context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    f.options.readerDataService.queryReadingStateCopies = async () => okResult("session-op", snapshot());
    const parent = context(), remove = vi.spyOn(parent.signal, "removeEventListener");
    expect((await f.session.queryReadingStateCopies(parent)).ok).toBe(true); expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("V3ReaderSession navigation origin and cancellation", () => {
  it.each(["explicit", "highlight-backlink", "reflow-anchor"] as const)("preserves the requested %s origin", async (origin) => {
    const f = await stateSession();
    const recorded = vi.spyOn(f.session, "recordNavigation");
    expect(await f.session.resolveLocator(readingLocator(), context(), { origin })).toMatchObject({ ok: true });
    expect(recorded).toHaveBeenCalledExactlyOnceWith(origin);
    expect(f.save).not.toHaveBeenCalled();
  });

  it("keeps two-argument navigation explicit", async () => {
    const f = await stateSession(); const recorded = vi.spyOn(f.session, "recordNavigation");
    expect(await f.session.resolveLocator(readingLocator(), context())).toMatchObject({ ok: true });
    expect(recorded).toHaveBeenCalledExactlyOnceWith("explicit");
  });

  it("does not let a late backlink resolution replace a newer explicit navigation", async () => {
    const f = await stateSession();
    const delayed = deferred<Awaited<ReturnType<PublicationHandle["resolveLocator"]>>>();
    f.resolve.mockImplementationOnce(() => delayed.promise);
    const pending = f.session.resolveLocator(readingLocator(), context(), { origin: "highlight-backlink" });
    const latest = f.session.recordNavigation("explicit");
    delayed.resolve(okResult("session-op", { status: "exact", payload: { sectionIndex: 0, start: 1, end: 2 } }));
    expect(await pending).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.session.isNavigationCurrent(1, latest)).toBe(true);
    expect(f.save).not.toHaveBeenCalled();
  });

  it("rejects an already aborted navigation without recording or dispatching", async () => {
    const f = await stateSession(); const recorded = vi.spyOn(f.session, "recordNavigation");
    const controller = new AbortController(); controller.abort();
    expect(await f.session.resolveLocator(readingLocator(), { ...context(), signal: controller.signal }, { origin: "highlight-backlink" }))
      .toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.resolve).not.toHaveBeenCalled(); expect(recorded).not.toHaveBeenCalled();
  });

  it("forwards caller abort to an in-flight readonly navigation", async () => {
    const f = await stateSession();
    const delayed = deferred<Awaited<ReturnType<PublicationHandle["resolveLocator"]>>>();
    let received: OperationContext | undefined;
    f.resolve.mockImplementationOnce((_locator, ctx) => { received = ctx; return delayed.promise; });
    const controller = new AbortController();
    const pending = f.session.resolveLocator(readingLocator(), { ...context(), signal: controller.signal }, { origin: "highlight-backlink" });
    controller.abort();
    expect(received?.signal.aborted).toBe(true);
    delayed.resolve(okResult("session-op", { status: "exact", payload: {} }));
    expect(await pending).toMatchObject({ ok: false, error: { code: "cancelled" } });
  });

  it("rejects unknown/getter/prototype navigation options before any dispatch", async () => {
    const f = await stateSession(); const recorded = vi.spyOn(f.session, "recordNavigation");
    let reads = 0;
    const getter = Object.defineProperty({}, "origin", { enumerable: true, get: () => { reads++; return "explicit"; } });
    for (const invalid of [{ origin: "unknown" }, { origin: "explicit", extra: true }, getter,
      Object.assign(Object.create({ inherited: true }), { origin: "explicit" })]) {
      expect(await f.session.resolveLocator(readingLocator(), context(), invalid as unknown as Parameters<V3ReaderSession["resolveLocator"]>[2]))
        .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    }
    expect(reads).toBe(0); expect(f.resolve).not.toHaveBeenCalled(); expect(recorded).not.toHaveBeenCalled();
  });

  it("forwards a frozen snapshot of the original capture-source tuple across an async resolve", async () => {
    const f = await stateSession();
    const delayed = deferred<Awaited<ReturnType<PublicationHandle["resolveLocator"]>>>();
    let forwarded: Parameters<PublicationHandle["resolveLocator"]>[2] | undefined;
    f.resolve.mockImplementationOnce((_locator, _ctx, options) => { forwarded = options; return delayed.promise; });
    const original = { sha256: "b".repeat(64), byteSize: 17 };
    const options = { captureSource: original };
    const resolving = f.session.resolveLocator(readingLocator(), context(), options);

    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.resolve.mock.calls[0]).toHaveLength(3);
    expect(forwarded).toEqual({ captureSource: { sha256: "b".repeat(64), byteSize: 17 } });
    expect(forwarded?.captureSource).not.toBe(original);
    expect(Object.isFrozen(forwarded?.captureSource)).toBe(true);

    original.sha256 = "c".repeat(64); original.byteSize = 91;
    options.captureSource = { sha256: "d".repeat(64), byteSize: 92 };
    expect(forwarded?.captureSource).toEqual({ sha256: "b".repeat(64), byteSize: 17 });
    delayed.resolve(okResult("session-op", { status: "exact", payload: {} }));
    expect(await resolving).toMatchObject({ ok: true });
    await f.session.dispose(context());
  });

  it("does not infer missing capture-source proof from the current Book", async () => {
    const f = await stateSession();
    expect(f.open.mock.calls[0][2]).toEqual({ locatorSourceSha256: "a".repeat(64) });
    expect(await f.session.resolveLocator(readingLocator(), context(), { origin: "explicit" })).toMatchObject({ ok: true });
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.resolve.mock.calls[0]).toHaveLength(2);
    await f.session.dispose(context());
  });

  it.each([
    ["extra source key", { sha256: "b".repeat(64), byteSize: 17, extra: true }],
    ["malformed SHA", { sha256: "not-a-sha", byteSize: 17 }],
    ["invalid byte size", { sha256: "b".repeat(64), byteSize: 0 }],
  ] as const)("rejects %s before navigation or publication dispatch", async (_problem, captureSource) => {
    const f = await stateSession(); const recorded = vi.spyOn(f.session, "recordNavigation");
    const options = { captureSource } as unknown as NonNullable<Parameters<V3ReaderSession["resolveLocator"]>[2]>;
    expect(await f.session.resolveLocator(readingLocator(), context(), options))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.resolve).not.toHaveBeenCalled(); expect(recorded).not.toHaveBeenCalled();
    await f.session.dispose(context());
  });

  it.each(["generation", "navigation-token", "caller-abort"] as const)(
    "keeps a proof-bearing pending resolution fenced after %s and releases linked listeners", async boundary => {
      const f = await stateSession();
      const delayed = deferred<Awaited<ReturnType<PublicationHandle["resolveLocator"]>>>();
      const caller = new AbortController(); const removeCallerListener = vi.spyOn(caller.signal, "removeEventListener");
      let received: OperationContext | undefined;
      f.resolve.mockImplementationOnce((_locator, ctx) => { received = ctx; return delayed.promise; });
      const resolving = f.session.resolveLocator(readingLocator(), { ...context(), signal: caller.signal }, {
        captureSource: { sha256: "b".repeat(64), byteSize: 17 },
      });
      expect(f.resolve.mock.calls[0]).toHaveLength(3);
      expect(received).toMatchObject({ bookId: "book-1", generation: f.session.currentGeneration });

      if (boundary === "generation") {
        expect(await f.session.load("book-2", context("replacement-book"))).toMatchObject({ ok: true, value: { bookId: "book-2" } });
      } else if (boundary === "navigation-token") {
        f.session.recordNavigation("explicit");
      } else {
        caller.abort();
      }
      expect(received!.signal.aborted).toBe(boundary !== "navigation-token");

      delayed.resolve(okResult("session-op", { status: "exact", payload: {} }));
      expect(await resolving).toMatchObject({ ok: false, error: { code: boundary === "caller-abort" ? "cancelled" : "stale" } });
      expect(removeCallerListener).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function));
      await f.session.dispose(context());
    },
  );
});

describe("V3ReaderSession explicit state seam", () => {
  it("queries/restores only when requested, decoding flat storage through the actual handle with no writes or hard SHA gate", async () => {
    const f = await stateSession(); expect(f.query).not.toHaveBeenCalled();
    const restored = await f.session.restoreReadingState(context(), { layoutReady: true });
    expect(restored).toMatchObject({ ok: true, value: { kind: "resolved-resume", generation: 1, resolution: { status: "approximate" } } });
    expect(f.resolve).toHaveBeenCalledWith(readingLocator(), expect.objectContaining({ bookId: "book-1", generation: 1 }));
    if (restored.ok) expect(f.session.isNavigationCurrent(restored.value.generation, restored.value.navigationToken)).toBe(true);
    expect(f.open).toHaveBeenCalledTimes(1);
    expect(f.open.mock.calls[0][2]).toEqual({ locatorSourceSha256: "a".repeat(64) });
    expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context()); expect(f.save).not.toHaveBeenCalled();
  });
  it.each(["missing", "empty"])("returns %s no-resume without manufacturing a position", async (problem) => {
    const f = await stateSession();
    f.query.mockResolvedValueOnce(problem === "missing" ? errorResult("session-op", createDomainError("missing"))
      : okResult("session-op", { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: "book-1", revision: 0 }));
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toMatchObject({ ok: true, value: { kind: "no-resume", reason: problem === "missing" ? "missing-state" : "empty-state" } });
    expect(f.resolve).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it.each(["invalid", "higher-schema", "wrong-book", "query-throw"])("refuses %s state without resolving/writing", async (problem) => {
    const f = await stateSession();
    if (problem === "query-throw") f.query.mockRejectedValueOnce(new Error("state read"));
    else f.query.mockResolvedValueOnce(okResult("session-op", problem === "invalid" ? { ...readingState(), resume: {} }
      : problem === "higher-schema" ? { ...readingState(), schemaVersion: 99 } : { ...readingState(), bookId: "other-book" }) as Result<ReadingStateSnapshot>);
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toMatchObject({ ok: false, error: { code: problem === "query-throw" ? "failed" : "security-rejected" } });
    expect(f.resolve).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it.each([
    ["invalid canonical bytes", createDomainError("security-rejected", { message: "invalid V3 JSON" }), "corrupt-state"],
    ["protected missing canonical", createDomainError("conflict", { userAction: "repair", message: "canonical state needs inspection", cause: {
      kind: "reading-state-copy-protection", workspaceId: "ws-copy", bookId: "book-1", canonicalPath: "workspace/states/book-1.json",
      copyPaths: ["workspace/states/book-1 3.json"], total: 1, truncated: false, reason: "canonical-missing",
      originalError: { code: "missing", retryable: false, message: "V3 state missing" },
    } }), "state-copy-protected"],
    ["unavailable copy inventory", createDomainError("failed", { message: "state copy inventory unavailable" }), "state-inspection-unavailable"],
  ] as const)("reports %s as an explicit no-resume choice without guessing or writing", async (_label, error, reason) => {
    const f = await stateSession(); f.query.mockResolvedValueOnce(errorResult("session-op", error));
    const restored = await f.session.restoreReadingState(context(), { layoutReady: true });
    expect(restored).toMatchObject({ ok: true, value: { kind: "resume-unavailable", reason, error: { code: error.code } } });
    if (reason === "state-copy-protected" && restored.ok && restored.value.kind === "resume-unavailable") {
      expect(restored.value.copyProtection).toMatchObject({ kind: "reading-state-copy-protection", bookId: "book-1", reason: "canonical-missing" });
      expect(restored.value.copyProtection?.originalError).not.toHaveProperty("cause");
    }
    expect(f.resolve).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it("grades only the active book/workspace canonical-read marker as position unavailable", async () => {
    const f = await stateSession();
    f.options.readerDataService.validateWorkspace = async ctx => okResult(ctx.operationId, { workspaceId: "ws-copy" });
    expect(await f.session.load("book-1", context("read-marker-workspace"))).toMatchObject({ ok: true });
    const marker = { kind: "reading-state-read-unavailable", workspaceId: "ws-copy", bookId: "book-1",
      canonicalPath: "workspace/states/book-1.json", originalError: { code: "failed", retryable: true, message: "read I/O failed" } };
    f.query.mockResolvedValueOnce(errorResult("session-op", createDomainError("failed", { message: "read I/O failed", cause: marker })));
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toMatchObject({ ok: true,
      value: { kind: "resume-unavailable", reason: "canonical-read-unavailable", error: { code: "failed" } } });
    expect(f.resolve).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it.each([
    { kind: "reading-state-read-unavailable", workspaceId: "other-workspace", bookId: "book-1", canonicalPath: "workspace/states/book-1.json",
      originalError: { code: "failed", retryable: true } },
    { kind: "reading-state-read-unavailable", workspaceId: "ws-copy", bookId: "other-book", canonicalPath: "workspace/states/other-book.json",
      originalError: { code: "failed", retryable: true } },
    { kind: "reading-state-read-unavailable", workspaceId: "ws-copy", bookId: "book-1", canonicalPath: "workspace/states/other-book.json",
      originalError: { code: "failed", retryable: true } },
  ])("does not downgrade a canonical-read marker from another scope", async marker => {
    const f = await stateSession();
    f.options.readerDataService.validateWorkspace = async ctx => okResult(ctx.operationId, { workspaceId: "ws-copy" });
    await f.session.load("book-1", context("foreign-read-marker-workspace"));
    const failure = errorResult("session-op", createDomainError("failed", { message: "read I/O failed", cause: marker }));
    f.query.mockResolvedValueOnce(failure as Result<ReadingStateSnapshot>);
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toBe(failure);
    await f.session.dispose(context());
  });
  it.each([
    createDomainError("conflict", { message: "workspace identity changed" }),
    createDomainError("conflict", { message: "Book identity changed" }),
    createDomainError("source-changed", { message: "source hash changed" }),
    createDomainError("failed", { message: "canonical adapter read failed" }),
    createDomainError("security-rejected", { message: "invalid reading-state schema or identity" }),
  ])("does not downgrade non-state restore faults", async error => {
    const f = await stateSession(); f.query.mockResolvedValueOnce(errorResult("session-op", error));
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toMatchObject({ ok: false, error });
    expect(f.resolve).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it.each(["explicit", "highlight-backlink", "reflow-anchor"] as const)("does not override higher-priority %s navigation", async (origin) => {
    const f = await stateSession(); f.session.recordNavigation(origin);
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.query).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it.each([
    ["loadBook", "explicit"], ["loadBook", "highlight-backlink"], ["loadBook", "reflow-anchor"],
    ["open", "explicit"], ["open", "highlight-backlink"], ["open", "reflow-anchor"],
  ] as const)("preserves %s-time %s navigation through load completion", async (boundary, origin) => {
    const f = await stateSession(); const gate = deferred<void>(); let blocked = false;
    // A previous generation's priority must not leak, but this generation's navigation must survive.
    f.session.recordNavigation("explicit");
    if (boundary === "loadBook") f.options.readerDataService.loadBook = async (id, ctx) => {
      blocked = true; await gate.promise; return okResult(ctx.operationId, book(id));
    };
    else f.open.mockImplementationOnce(async (_source, ctx) => {
      blocked = true; await gate.promise; return okResult(ctx.operationId, publicationHandle({ resolveLocator: f.resolve, close: f.close }));
    });
    const loading = f.session.load("book-1", context());
    await vi.waitFor(() => expect(blocked).toBe(true));
    const generation = f.session.currentGeneration;
    const token = f.session.recordNavigation(origin);
    gate.resolve(); expect(await loading).toMatchObject({ ok: true, value: { generation } });
    expect(f.session.isNavigationCurrent(generation, token)).toBe(true);
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.session.isNavigationCurrent(generation, token)).toBe(true);
    expect(f.query).not.toHaveBeenCalled(); expect(f.resolve).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
    await f.session.dispose(context());
  });
  it("resets the prior generation's priority before loadBook but does not reset it again on success", async () => {
    const f = await stateSession(); f.session.recordNavigation("explicit");
    const gate = deferred<void>(); let started = false;
    f.options.readerDataService.loadBook = async (id, ctx) => { started = true; await gate.promise; return okResult(ctx.operationId, book(id)); };
    const loading = f.session.load("book-1", context()); await vi.waitFor(() => expect(started).toBe(true));
    gate.resolve(); expect((await loading).ok).toBe(true);
    expect(await f.session.restoreReadingState(context(), { layoutReady: true })).toMatchObject({ ok: true, value: { kind: "resolved-resume", generation: 2 } });
    expect(f.query).toHaveBeenCalledTimes(1); expect(f.resolve).toHaveBeenCalledTimes(1); expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it.each(["query", "resolve"])("latest user navigation wins a late %s restore", async (boundary) => {
    const f = await stateSession(); const pendingState = deferred<Result<ReadingStateSnapshot>>();
    const pendingResolve = deferred<Awaited<ReturnType<PublicationHandle["resolveLocator"]>>>();
    if (boundary === "query") f.query.mockImplementationOnce(async () => pendingState.promise);
    else f.resolve.mockImplementationOnce(async () => pendingResolve.promise);
    const restore = f.session.restoreReadingState(context(), { layoutReady: true });
    await vi.waitFor(() => expect(boundary === "query" ? f.query : f.resolve).toHaveBeenCalledTimes(1));
    f.session.recordNavigation("explicit");
    if (boundary === "query") pendingState.resolve(okResult("session-op", readingState()));
    else pendingResolve.resolve(okResult("session-op", { status: "exact", payload: {} }));
    expect(await restore).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it.each(["query", "resolve"])("forwards caller abort during %s and never publishes a position", async (boundary) => {
    const f = await stateSession(); const controller = new AbortController(); const gate = deferred<void>(); let received: OperationContext | undefined;
    if (boundary === "query") f.query.mockImplementationOnce(async (_id, ctx) => { received = ctx; await gate.promise; return okResult(ctx.operationId, readingState()); });
    else f.resolve.mockImplementationOnce(async (_loc, ctx) => { received = ctx; await gate.promise; return okResult(ctx.operationId, { status: "exact", payload: {} }); });
    const restore = f.session.restoreReadingState({ ...context(), signal: controller.signal }, { layoutReady: true });
    await vi.waitFor(() => expect(received).toBeDefined()); controller.abort(); expect(received!.signal.aborted).toBe(true); gate.resolve();
    expect(await restore).toMatchObject({ ok: false, error: { code: "cancelled" } }); expect(f.save).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it("refuses missing readiness, foreign scope and stale generation before query", async () => {
    const f = await stateSession();
    expect(await f.session.restoreReadingState(context(), { layoutReady: false } as unknown as { layoutReady: true })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(await f.session.queryReadingState({ ...context(), bookId: "book-2" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.session.queryReadingState({ ...context(), generation: 99 })).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.query).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it("captures an immutable legitimate draft and flushes that draft on dispose without recapturing position", async () => {
    const f = await stateSession(); const patch = readingPatch();
    expect(f.session.markReadingStateDirty(patch, context())).toMatchObject({ ok: true });
    (patch.payload.resume as { locator: TypedEpubTextLocator }).locator.payload.href = "mutated.xhtml";
    const copy = f.session.readingStateDraft!; (copy.patch.payload.resume as { locator: TypedEpubTextLocator }).locator.payload.href = "other.xhtml";
    expect(f.save).not.toHaveBeenCalled(); expect(await f.session.dispose(context())).toMatchObject({ ok: true });
    expect(f.save).toHaveBeenCalledTimes(1); expect(f.save.mock.calls[0][1]).toEqual(readingPatch());
    expect(f.resolve).not.toHaveBeenCalled(); expect(f.session.readingStateDraft).toBeUndefined(); expect(f.close).toHaveBeenCalledTimes(1);
  });
  it.each(["conflict", "partial", "throw", "invalid-result"])("keeps the exact dirty draft on %s during dispose and still closes", async (problem) => {
    const f = await stateSession(); const patch = readingPatch(); f.session.markReadingStateDirty(patch, context());
    if (problem === "throw") f.save.mockRejectedValueOnce(new Error("uncertain activation"));
    else if (problem === "invalid-result") f.save.mockResolvedValueOnce(okResult("session-op", { ...readingState(), bookId: "foreign-book" }));
    else f.save.mockResolvedValueOnce(errorResult("session-op", createDomainError(problem as "conflict" | "partial")));
    expect(await f.session.dispose(context())).toMatchObject({ ok: false, error: { code: problem === "conflict" ? "conflict" : "partial" } });
    expect(f.session.readingStateDraft?.patch).toEqual(patch); expect(f.close).toHaveBeenCalledTimes(1); expect(f.resolve).not.toHaveBeenCalled();
  });
  it.each(["layout", "settings", "close-derived", "reflow", "initialization"])("does not mark %s positions dirty", async (reason) => {
    const f = await stateSession(); const patch = readingPatch(); Object.assign(patch.payload, { reason });
    expect(f.session.markReadingStateDirty(patch, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.session.readingStateDraft).toBeUndefined(); await f.session.dispose(context()); expect(f.save).not.toHaveBeenCalled();
  });
  it.each(["book-change", "generation-change"])("retains dirty copy across %s without writing into another session", async (problem) => {
    const f = await stateSession(); const patch = readingPatch(); f.session.markReadingStateDirty(patch, context());
    if (problem === "book-change") await f.session.load("book-2", context()); else f.session.cancel();
    expect((await f.session.flushReadingState(context())).ok).toBe(false); expect(f.save).not.toHaveBeenCalled();
    expect(f.session.readingStateDraft?.patch).toEqual(patch); expect((await f.session.dispose(context())).ok).toBe(false); expect(f.close).toHaveBeenCalled();
  });
  it("does not publish restore after a new book/source generation", async () => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>(); f.query.mockImplementationOnce(async () => pending.promise);
    const restored = f.session.restoreReadingState(context(), { layoutReady: true }); await f.session.load("book-2", context());
    pending.resolve(okResult("session-op", readingState())); expect(await restored).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.resolve).not.toHaveBeenCalled(); await f.session.dispose(context());
  });
  it("preserves committed save success but retains prior-generation draft if view changes in flight", async () => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>(); f.save.mockImplementationOnce(async () => pending.promise);
    f.session.markReadingStateDirty(readingPatch(), context()); const saved = f.session.flushReadingState(context());
    await f.session.load("book-2", context()); pending.resolve(okResult("session-op", readingState(1)));
    expect(await saved).toMatchObject({ ok: true, value: { revision: 1 } }); expect(f.session.readingStateDraft?.bookId).toBe("book-1");
    await f.session.dispose(context()); expect(f.save).toHaveBeenCalledTimes(1);
  });
  it("keeps a newer dirty intent during save and advances it only after its own verified commit", async () => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>(); f.save.mockImplementationOnce(async () => pending.promise);
    f.session.markReadingStateDirty(readingPatch(), context()); const saved = f.session.flushReadingState(context());
    const latest = readingPatch(); (latest.payload.resume as { locator: TypedEpubTextLocator }).locator.payload.href = "OPS/next.xhtml";
    f.session.markReadingStateDirty(latest, context()); pending.resolve(okResult("session-op", readingState(1)));
    expect((await saved).ok).toBe(true); expect(f.session.readingStateDraft?.patch.payload.expectedRevision).toBe(1);
    expect((await f.session.flushReadingState(context())).ok).toBe(true); expect(f.save.mock.calls[1][1].payload).toMatchObject({ expectedRevision: 1, resume: { locator: { payload: { href: "OPS/next.xhtml" } } } });
    expect(f.session.readingStateDraft).toBeUndefined(); await f.session.dispose(context());
  });
  it("dispose flushes a newer already-legal dirty intent after an in-flight save without deriving another position", async () => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>(); f.save.mockImplementationOnce(async () => pending.promise);
    f.session.markReadingStateDirty(readingPatch(), context()); const first = f.session.flushReadingState(context());
    const latest = readingPatch(); Object.assign(latest.payload, { reason: "search" });
    f.session.markReadingStateDirty(latest, context()); const closed = f.session.dispose(context());
    pending.resolve(okResult("session-op", readingState(1))); expect((await first).ok).toBe(true);
    expect(await closed).toMatchObject({ ok: true }); expect(f.save).toHaveBeenCalledTimes(2);
    expect(f.save.mock.calls[1][1].payload).toMatchObject({ reason: "search", expectedRevision: 1 });
    expect(f.session.readingStateDraft).toBeUndefined(); expect(f.resolve).not.toHaveBeenCalled(); expect(f.close).toHaveBeenCalledTimes(1);
  });
  it("retains failure and can retry the same draft without timestamp-winner navigation", async () => {
    const f = await stateSession(); f.save.mockResolvedValueOnce(errorResult("session-op", createDomainError("conflict")));
    f.session.markReadingStateDirty(readingPatch(), context()); expect((await f.session.flushReadingState(context())).ok).toBe(false);
    expect(f.session.readingStateDraft?.patch.payload.expectedRevision).toBe(0); expect(f.resolve).not.toHaveBeenCalled();
    expect((await f.session.flushReadingState(context())).ok).toBe(true); expect(f.session.readingStateDraft).toBeUndefined(); await f.session.dispose(context());
  });
});

describe("V3ReaderSession", () => {
  it("validates BookDocument first and opens its source by bookId without a hard SHA gate", async () => {
    const order: string[] = [];
    const open = vi.fn(async () => { order.push("open"); return okResult("session-op", publicationHandle()); });
    const loadBook = vi.fn(async () => { order.push("loadBook"); return okResult("session-op", book()); });
    const options = services(open, loadBook);
    const loadReadingState = vi.fn(options.readerDataService.loadReadingState);
    options.readerDataService.loadReadingState = loadReadingState;
    const session = new V3ReaderSession(options);
    expect(await session.load("book-1", context())).toMatchObject({ ok: true, value: { bookId: "book-1", generation: 1 } });
    expect(loadReadingState).not.toHaveBeenCalled();
    expect(order).toEqual(["loadBook", "open"]);
    expect(open).toHaveBeenCalledWith(
      { sourceId: "book-1", format: "epub", relativePath: "library/book.epub" },
      expect.objectContaining({ bookId: "book-1", generation: 1 }), { locatorSourceSha256: "a".repeat(64) },
    );
    expect(session.currentBookId).toBe("book-1");
    await session.dispose(context());
  });

  it("captures through the active publication with bound context and unchanged selection provenance", async () => {
    const received: SelectionSnapshot[] = [];
    const capture = vi.fn<PublicationHandle["captureLocator"]>(async (snapshot, ctx) => {
      received.push(snapshot);
      return okResult(ctx.operationId, locator);
    });
    const session = new V3ReaderSession(services(async () => okResult("session-op", publicationHandle({ captureLocator: capture })),
      async () => okResult("session-op", book())));
    await session.load("book-1", context());
    const snapshot = { ...selection(9), payload: { ...selection(9).payload } };
    expect(await session.captureLocator(snapshot, context("selection-op"))).toMatchObject({ ok: true, operationId: "selection-op", value: locator });
    expect(capture).toHaveBeenCalledWith(snapshot, expect.objectContaining({ bookId: "book-1", generation: 1 }));
    expect(received[0]).not.toBe(snapshot);
    expect(received[0].payload.generation).toBe(9);
    snapshot.payload.sourceId = "later-caller-edit";
    expect(received[0].payload.sourceId).toBe("book-1");
    await session.dispose(context());
  });

  it("rejects missing, foreign-book and aborted capture before publication dispatch", async () => {
    const capture = vi.fn<PublicationHandle["captureLocator"]>(async (_snapshot, ctx) => okResult(ctx.operationId, locator));
    const session = new V3ReaderSession(services(async () => okResult("session-op", publicationHandle({ captureLocator: capture })),
      async () => okResult("session-op", book())));
    expect(await session.captureLocator(selection(), context())).toMatchObject({ ok: false, error: { code: "missing" } });
    await session.load("book-1", context());
    expect(await session.captureLocator(selection(), { ...context(), bookId: "book-2" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    const controller = new AbortController(); controller.abort();
    expect((await session.captureLocator(selection(), { ...context(), signal: controller.signal })).ok).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    await session.dispose(context());
  });

  it("does not dispatch an unsafe selection getter", async () => {
    const capture = vi.fn<PublicationHandle["captureLocator"]>(async (_snapshot, ctx) => okResult(ctx.operationId, locator));
    const session = new V3ReaderSession(services(async () => okResult("session-op", publicationHandle({ captureLocator: capture })),
      async () => okResult("session-op", book())));
    await session.load("book-1", context());
    const snapshot = selection();
    Object.defineProperty(snapshot.payload, "href", { enumerable: true, get: () => { throw new Error("must not evaluate"); } });
    expect(await session.captureLocator(snapshot, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(capture).not.toHaveBeenCalled();
    await session.dispose(context());
  });

  it("discards an uncommitted capture result after the session is cancelled", async () => {
    const pending = deferred<Result<LocatorV3>>();
    const session = new V3ReaderSession(services(async () => okResult("session-op", publicationHandle({ captureLocator: async () => pending.promise })),
      async () => okResult("session-op", book())));
    await session.load("book-1", context());
    const captured = session.captureLocator(selection(), context());
    session.cancel();
    pending.resolve(okResult("session-op", locator));
    expect(await captured).toMatchObject({ ok: false, error: { code: "stale" } });
    await session.dispose(context());
  });

  it("does not publish a capture result after its caller is aborted", async () => {
    const pending = deferred<Result<LocatorV3>>();
    const session = new V3ReaderSession(services(async () => okResult("session-op", publicationHandle({ captureLocator: async () => pending.promise })),
      async () => okResult("session-op", book())));
    await session.load("book-1", context());
    const controller = new AbortController();
    const captured = session.captureLocator(selection(), { ...context(), signal: controller.signal });
    controller.abort();
    pending.resolve(okResult("session-op", locator));
    expect(await captured).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(session.currentBookId).toBe("book-1");
    await session.dispose(context());
  });

  it("reports publication capture exceptions as failures", async () => {
    const session = new V3ReaderSession(services(async () => okResult("session-op", publicationHandle({ captureLocator: async () => { throw new Error("capture failure"); } })),
      async () => okResult("session-op", book())));
    await session.load("book-1", context());
    expect(await session.captureLocator(selection(), context())).toMatchObject({ ok: false, error: { code: "failed" } });
    await session.dispose(context());
  });

  it("rejects invalid or mismatched BookDocuments before opening", async () => {
    const open = vi.fn(async () => okResult("session-op", publicationHandle()));
    const session = new V3ReaderSession(services(open, async () => okResult("session-op", book("other-book"))));
    expect(await session.load("book-1", context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects non-EPUB books in the Phase A reader host", async () => {
    const open = vi.fn(async () => okResult("session-op", publicationHandle()));
    const pdfBook = {
      kind: "ob-ebook-book", schemaVersion: 1, bookId: "book-1", revision: 0,
      metadata: { title: "Book", authors: ["Author"], format: "pdf" },
      source: { path: "library/book.pdf", sha256: "a".repeat(64), byteSize: 4 },
      note: { path: "notes/book.md", format: "reading-notes-v3" }, annotations: [],
      createdAt: "2026-09-23T00:00:00.000Z", updatedAt: "2026-09-23T00:00:00.000Z",
    } as BookSnapshot;
    const session = new V3ReaderSession(services(open, async () => okResult("session-op", pdfBook)));
    expect(await session.load("book-1", context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(open).not.toHaveBeenCalled();
  });

  it("passes Book source provenance but adds the hard SHA precondition only when requested", async () => {
    const open = vi.fn(async () => okResult("session-op", publicationHandle()));
    const session = new V3ReaderSession(services(open, async () => okResult("session-op", book())));
    expect((await session.load("book-1", context())).ok).toBe(true);
    expect(open).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { locatorSourceSha256: "a".repeat(64) });
    expect((await session.load("book-1", context(), { expectedSha256: "a".repeat(64) })).ok).toBe(true);
    expect(open).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {
      locatorSourceSha256: "a".repeat(64), expectedSha256: "a".repeat(64),
    });
    await session.dispose(context());
  });

  it("discards and closes a late open after close", async () => {
    const pending = deferred<Result<PublicationHandle>>();
    const close = vi.fn(async () => okResult("first", undefined));
    const session = new V3ReaderSession(services(async () => pending.promise, async () => okResult("first", book())));
    const loading = session.load("book-1", context("first"));
    await Promise.resolve();
    await session.dispose(context());
    pending.resolve(okResult("first", publicationHandle({ close })));
    expect(await loading).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes the active publication when disposed", async () => {
    const close = vi.fn(async () => okResult("session-op", undefined));
    const session = new V3ReaderSession(services(
      async () => okResult("session-op", publicationHandle({ close })),
      async () => okResult("session-op", book()),
    ));
    expect((await session.load("book-1", context())).ok).toBe(true);
    expect((await session.dispose(context())).ok).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes a late first handle when a second book wins", async () => {
    const pending = deferred<Result<PublicationHandle>>();
    const closed = vi.fn(async () => okResult("first", undefined));
    let openCount = 0;
    const open: PublicationService["open"] = async () => {
      openCount += 1;
      return openCount === 1 ? pending.promise : okResult("second", publicationHandle());
    };
    const session = new V3ReaderSession(services(open, async (id) => okResult("session-op", book(id))));
    const first = session.load("book-1", context("first"));
    await Promise.resolve();
    const second = session.load("book-2", context("second"));
    expect(await second).toMatchObject({ ok: true, value: { bookId: "book-2" } });
    pending.resolve(okResult("first", publicationHandle({ close: closed })));
    expect(await first).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(closed).toHaveBeenCalledOnce();
    await session.dispose(context());
  });

  it("keeps navigation generation-bound and preserves the dispatched fake apply Result after cancellation (supporting control; no commit claim)", async () => {
    const pending = deferred<Result<DataOutcome>>();
    const applied: ReaderDataCommand[] = [];
    const session = new V3ReaderSession(services(
      async () => okResult("session-op", publicationHandle()),
      async () => okResult("session-op", book()),
      async (command) => { applied.push(command); return pending.promise; },
    ));
    await session.load("book-1", context());
    expect((await session.resolveLocator(locator, context())).ok).toBe(true);
    const mutation = session.apply({ kind: "set-color", bookId: "book-1", annotationId: "annotation-1",
      payload: { color: "green", expectedRevision: 0 } }, context());
    session.cancel();
    await session.dispose(context());
    const committed = okResult<DataOutcome>("session-op", {
      kind: "color-updated", bookId: "book-1", annotationId: "annotation-1", revision: 1, color: "green",
    });
    pending.resolve(committed);
    expect(await mutation).toBe(committed);
    expect(applied).toHaveLength(1);
  });

  it.each([
    ["already-aborted caller", "cancelled"],
    ["foreign context book", "conflict"],
    ["stale nonzero generation", "stale"],
    ["wrong command book", "conflict"],
  ] as const)("U6 rejects %s before ReaderDataService dispatch", async (problem, code) => {
    const f = await stateSession();
    const apply = vi.spyOn(f.options.readerDataService, "apply");
    const command: ReaderDataCommand = { kind: "set-color", bookId: "book-1", annotationId: "annotation-1",
      payload: { color: "green", expectedRevision: 0 } };
    let input = context(`u6-${problem}`);
    if (problem === "already-aborted caller") {
      const controller = new AbortController(); controller.abort(); input = { ...input, signal: controller.signal };
    } else if (problem === "foreign context book") input = { ...input, bookId: "book-2" };
    else if (problem === "stale nonzero generation") input = { ...input, generation: 99 };
    else command.bookId = "book-2";
    expect(await f.session.apply(command, input)).toMatchObject({ ok: false, error: { code } });
    expect(apply).not.toHaveBeenCalled();
    await f.session.dispose(context());
  });

  it("U6 rejects apply after cancel invalidates the publication generation", async () => {
    const f = await stateSession();
    const apply = vi.spyOn(f.options.readerDataService, "apply");
    f.session.cancel();
    expect(await f.session.apply({ kind: "set-color", bookId: "book-1", annotationId: "annotation-1",
      payload: { color: "green", expectedRevision: 0 } }, context("u6-after-cancel")))
      .toMatchObject({ ok: false, error: { code: "stale" } });
    expect(apply).not.toHaveBeenCalled();
    await f.session.dispose(context());
  });

  it("U6 rejects fresh apply while actual dispose drains a held legal state flush", async () => {
    const f = await stateSession();
    const pending = deferred<Result<ReadingStateSnapshot>>();
    f.save.mockImplementationOnce(async () => pending.promise);
    expect(f.session.markReadingStateDirty(readingPatch(), context())).toMatchObject({ ok: true });
    const disposing = f.session.dispose(context("u6-held-dispose"));
    expect(f.save).toHaveBeenCalledTimes(1);
    const apply = vi.spyOn(f.options.readerDataService, "apply");
    expect(await f.session.apply({ kind: "set-color", bookId: "book-1", annotationId: "annotation-1",
      payload: { color: "green", expectedRevision: 0 } }, context("u6-closing-apply")))
      .toMatchObject({ ok: false, operationId: "u6-closing-apply", error: { code: "failed" } });
    expect(apply).not.toHaveBeenCalled();
    pending.resolve(okResult("u6-held-dispose", readingState(1)));
    expect(await disposing).toMatchObject({ ok: true });
    expect(f.session.readingStateDraft).toBeUndefined();
  });

  it("U6 accepts generation zero and the current nonzero generation while binding the session scope", async () => {
    const f = await stateSession();
    const apply = vi.spyOn(f.options.readerDataService, "apply");
    const command: ReaderDataCommand = { kind: "set-color", bookId: "book-1", annotationId: "annotation-1",
      payload: { color: "green", expectedRevision: 0 } };
    const caller = new AbortController();
    expect((await f.session.apply(command, { ...context("u6-generation-zero"), signal: caller.signal })).ok).toBe(true);
    expect((await f.session.apply(command, { ...context("u6-current-generation"), bookId: "book-1",
      generation: f.session.currentGeneration })).ok).toBe(true);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls.map(([, received]) => ({ bookId: received.bookId, generation: received.generation })))
      .toEqual([{ bookId: "book-1", generation: 1 }, { bookId: "book-1", generation: 1 }]);
    expect(apply.mock.calls[0][1].signal).not.toBe(caller.signal);
    await f.session.dispose(context());
  });

  it("U6 forwards caller abort in flight and returns the dispatched fake Result unchanged (supporting control; no commit claim)", async () => {
    const f = await stateSession();
    const pending = deferred<Result<DataOutcome>>();
    let received: OperationContext | undefined;
    f.options.readerDataService.apply = vi.fn(async (_command, operationContext) => {
      received = operationContext;
      return pending.promise;
    });
    const caller = new AbortController();
    const dispatched = f.session.apply({ kind: "set-color", bookId: "book-1", annotationId: "annotation-1",
      payload: { color: "green", expectedRevision: 0 } }, { ...context("u6-caller-abort"), signal: caller.signal });
    expect(received).toBeDefined();
    expect(received!.signal).not.toBe(caller.signal);
    expect(received).toMatchObject({ operationId: "u6-caller-abort", bookId: "book-1", generation: 1 });
    caller.abort();
    expect(received!.signal.aborted).toBe(true);
    const serviceResult = okResult<DataOutcome>("u6-caller-abort", {
      kind: "color-updated", bookId: "book-1", annotationId: "annotation-1", revision: 1, color: "green",
    });
    pending.resolve(serviceResult);
    expect(await dispatched).toBe(serviceResult);
    await f.session.dispose(context());
  });

  it.each(["success", "typed-error", "rejection"] as const)("U6 releases linked listeners after %s without masking the service outcome", async (mode) => {
    const f = await stateSession();
    const caller = new AbortController();
    const sessionSignal = (f.session as unknown as { controller?: AbortController }).controller!.signal;
    const tracked = [caller.signal, sessionSignal].map((signal) => ({
      added: vi.spyOn(signal, "addEventListener"),
      removed: vi.spyOn(signal, "removeEventListener"),
    }));
    const rejection = new Error("U6 service rejection");
    const expected = mode === "typed-error"
      ? errorResult<DataOutcome>("u6-listener-release", createDomainError("conflict"))
      : okResult<DataOutcome>("u6-listener-release", { kind: "color-updated", bookId: "book-1",
        annotationId: "annotation-1", revision: 1, color: "green" });
    f.options.readerDataService.apply = vi.fn(async () => {
      if (mode === "rejection") throw rejection;
      return expected;
    });
    const operation = f.session.apply({ kind: "set-color", bookId: "book-1", annotationId: "annotation-1",
      payload: { color: "green", expectedRevision: 0 } }, { ...context("u6-listener-release"), signal: caller.signal });
    if (mode === "rejection") await expect(operation).rejects.toBe(rejection);
    else expect(await operation).toBe(expected);
    for (const { added, removed } of tracked) {
      expect(added).toHaveBeenCalledTimes(1);
      expect(removed).toHaveBeenCalledExactlyOnceWith("abort", added.mock.calls[0][1]);
    }
    await f.session.dispose(context());
  });

  it("keeps the seam free of host, parser and filesystem imports", () => {
    const sourceText = `${contractsSource}\n${readerSessionSource}`.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(sourceText).not.toMatch(/from ["'](?:obsidian|node:fs|node:path|epubjs|pdfjs-dist|jszip|localforage)["']/);
    expect(sourceText).not.toMatch(/\b(?:TFile|DOMParser|HTMLElement|MutationObserver|Document|Range)\b/);
  });
});


describe("CORE session resolution concurrency", () => {
  it.each(["discard", "save-local"] as const)("%s waits for pending mutation and rejects a newer draft", async (choice) => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>();
    f.save.mockImplementationOnce(() => pending.promise);
    f.session.markReadingStateDirty(readingPatch(), context()); const draft = f.session.readingStateDraft!;
    const flush = f.session.flushReadingState(context());
    let settled = false;
    const resolution = f.session.resolveReadingStateDraft({ draftId: draft.draftId, choice, expectedSnapshot: readingState(1) }, context()).then((r) => { settled = true; return r; });
    await Promise.resolve(); expect(settled).toBe(false); expect(f.session.readingStateDraft?.draftId).toBe(draft.draftId);
    f.session.markReadingStateDirty(readingPatch(), context()); const newer = f.session.readingStateDraft!;
    pending.resolve(errorResult("session-op", createDomainError("conflict"))); await flush;
    expect(await resolution).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.session.readingStateDraft).toEqual(newer); expect(f.save).toHaveBeenCalledTimes(1);
  });
  it.each(["navigation", "cancel", "abort", "new-book"] as const)("rechecks %s after waiting for in-flight save", async (change) => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>(); f.save.mockImplementationOnce(() => pending.promise);
    f.session.markReadingStateDirty(readingPatch(), context()); const draft = f.session.readingStateDraft!;
    const flush = f.session.flushReadingState(context()); const controller = new AbortController();
    const resolution = f.session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "discard" }, { ...context(), signal: controller.signal });
    if (change === "navigation") f.session.recordNavigation("explicit");
    if (change === "cancel") f.session.cancel();
    if (change === "abort") controller.abort();
    if (change === "new-book") await f.session.load("book-2", context());
    pending.resolve(errorResult("session-op", createDomainError("conflict"))); await flush;
    expect((await resolution).ok).toBe(false); expect(f.session.readingStateDraft).toEqual(draft);
  });
  it("does not label an already committed in-flight draft discarded", async () => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>(); f.save.mockImplementationOnce(() => pending.promise);
    f.session.markReadingStateDirty(readingPatch(), context()); const draft = f.session.readingStateDraft!;
    const flush = f.session.flushReadingState(context()); const resolution = f.session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "discard" }, context());
    pending.resolve(okResult("session-op", readingState(1))); await flush;
    expect(await resolution).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.session.readingStateDraft).toBeUndefined(); expect(f.session.readingStateCommitOutcome?.kind).toBe("committed");
  });
  it("newer C survives a late explicit B commit and advances only from that own verified commit", async () => {
    const f = await stateSession(); const pending = deferred<Result<ReadingStateSnapshot>>(); f.save.mockImplementationOnce(() => pending.promise);
    f.session.markReadingStateDirty(readingPatch(), context()); const draft = f.session.readingStateDraft!;
    const b = readingPatch(); (b.payload.resume as { locator: TypedEpubTextLocator }).locator.payload.href = "B.xhtml";
    const resolution = f.session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "save-local", expectedSnapshot: readingState(1), patch: b }, context());
    const c: ReadingStatePatch = { payload: { ...readingPatch(1).payload, expectedSnapshot: readingState(1) } };
    (c.payload.resume as { locator: TypedEpubTextLocator }).locator.payload.href = "C.xhtml";
    f.session.markReadingStateDirty(c, context()); const cId = f.session.readingStateDraft!.draftId;
    pending.resolve(okResult("session-op", readingState(2)));
    expect(await resolution).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.session.readingStateDraft).toMatchObject({ draftId: cId, patch: { payload: { expectedRevision: 2, resume: { locator: { payload: { href: "C.xhtml" } } } } } });
    expect(f.session.readingStateDraft?.patch.payload.expectedSnapshot).toEqual(readingState(2));
  });
  it("does not silently rebase ordinary Retry or accept local resolution without a displayed snapshot", async () => {
    const f = await stateSession(); f.save.mockResolvedValue(errorResult("session-op", createDomainError("conflict")));
    f.session.markReadingStateDirty(readingPatch(), context()); const draft = f.session.readingStateDraft!;
    await f.session.flushReadingState(context()); await f.session.flushReadingState(context());
    expect(f.save.mock.calls.map((call) => call[1].payload.expectedRevision)).toEqual([0, 0]);
    expect(await f.session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "save-local" }, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.session.readingStateDraft).toEqual(draft); expect(f.save).toHaveBeenCalledTimes(2);
  });
  it("rejects a selected B from another source without replacing A", async () => {
    const f = await stateSession(); f.session.markReadingStateDirty(readingPatch(), context()); const draft = f.session.readingStateDraft!;
    const b = readingPatch(); (b.payload.expectedSource as { path: string }).path = "library/foreign.epub";
    expect(await f.session.resolveReadingStateDraft({ draftId: draft.draftId, choice: "save-local", expectedSnapshot: readingState(1), patch: b }, context()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.session.readingStateDraft).toEqual(draft); expect(f.save).not.toHaveBeenCalled();
  });
  it("does not fall back to a second write when the detailed-save port violates Result", async () => {
    const f = await stateSession();
    f.options.readerDataService.saveReadingStateWithOutcome = async () => undefined as never;
    f.session.markReadingStateDirty(readingPatch(), context());
    expect(await f.session.flushReadingState(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.session.readingStateDraft).toBeDefined(); expect(f.save).not.toHaveBeenCalled();
  });
});


describe("CORE resolution input ownership", () => {
  it("rejects noncloneable resolution without throwing or settling a draft", async () => {
    const f = await stateSession(); f.session.markReadingStateDirty(readingPatch(), context()); const draft = f.session.readingStateDraft!;
    const input = new Proxy({ draftId: draft.draftId, choice: "discard" as const }, {});
    expect(await f.session.resolveReadingStateDraft(input, context())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.session.readingStateDraft).toEqual(draft); expect(f.save).not.toHaveBeenCalled();
  });
});


describe("BM Session read-only confirmation seam", () => {
  function intent() {
    const checked = validateBookDocumentV3(book()); if (!checked.ok) throw new Error("book fixture");
    return { kind: "add-bookmark" as const, bookId: "book-1", expectedDocument: checked.value,
      bookmark: { bookmarkId: "bookmark-one", locator: { kind: "epub-text" as const, ...readingLocator().payload }, createdAt: "2026-10-19T00:00:00Z" } };
  }
  function observation(value: ReturnType<typeof intent>) {
    return { kind: "bookmark-mutation-observed" as const, operation: "add-bookmark" as const, bookId: value.bookId, bookmarkId: value.bookmark.bookmarkId,
      book: { ...value.expectedDocument, revision: 1, updatedAt: value.bookmark.createdAt, bookmarks: [value.bookmark] } };
  }
  it("forwards frozen intent through a public service port without navigation or saves", async () => {
    const f = await stateSession(); const input = intent();
    const confirm = vi.fn<NonNullable<ReaderDataService["confirmBookmarkMutation"]>>(async (_intent, ctx) => okResult(ctx.operationId, observation(input)));
    f.options.readerDataService.confirmBookmarkMutation = confirm;
    expect(await f.session.confirmBookmarkMutation(input, context())).toMatchObject({ ok: true, value: { kind: "bookmark-mutation-observed", bookmarkId: "bookmark-one" } });
    expect(confirm).toHaveBeenCalledWith(input, expect.objectContaining({ generation: 1, bookId: "book-1" }));
    expect(f.save).not.toHaveBeenCalled(); expect(f.resolve).not.toHaveBeenCalled();
  });
  it.each(["book", "source"])("rejects foreign %s before service observation", async (scope) => {
    const f = await stateSession(); const input = intent(); const confirm = vi.fn<NonNullable<ReaderDataService["confirmBookmarkMutation"]>>();
    f.options.readerDataService.confirmBookmarkMutation = confirm;
    if (scope === "book") { input.bookId = "book-2"; input.expectedDocument.bookId = "book-2"; }
    else input.expectedDocument.source.path = "library/foreign.epub";
    expect(await f.session.confirmBookmarkMutation(input, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(confirm).not.toHaveBeenCalled();
  });
  it.each(["new-generation", "abort"])("does not publish observation after %s", async (change) => {
    const f = await stateSession(); const input = intent(); const gate = deferred<void>(); const controller = new AbortController();
    f.options.readerDataService.confirmBookmarkMutation = async (_intent, ctx) => { await gate.promise; return okResult(ctx.operationId, observation(input)); };
    const pending = f.session.confirmBookmarkMutation(input, { ...context(), signal: controller.signal });
    if (change === "new-generation") await f.session.load("book-2", context()); else controller.abort();
    gate.resolve(); expect(await pending).toMatchObject({ ok: false, error: { code: change === "abort" ? "cancelled" : "stale" } });
    expect(f.save).not.toHaveBeenCalled();
  });
});
