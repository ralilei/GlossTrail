import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { readerDataCommandForIntent, type CreateHighlightIntent, type ReaderDataService, type ReadingStatePatch } from "../src/data/reader-data-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_DIRECTORIES, V3_MARKER } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";

const bookId = "12345678-1234-4234-8234-123456789abc", workspaceId = "buffered-workspace";
const ids = ["11111111-1234-4234-8234-123456789abc", "22222222-1234-4234-8234-123456789abc", "33333333-1234-4234-8234-123456789abc"];
const timestamp = "2026-11-02T00:00:00.000Z", later = "2026-11-02T01:00:00.000Z";
const bookPath = `ob-ebook/workspace/books/${bookId}.json`, statePath = `ob-ebook/workspace/states/${bookId}.json`, notePath = "ob-ebook/notes/book.md";
const bytes = (text: string) => new TextEncoder().encode(text), decode = (raw: Uint8Array) => new TextDecoder().decode(raw);
const context = (): OperationContext => ({ operationId: "buffered-save", bookId, generation: 0, signal: new AbortController().signal });
const readBook = (vault: G3MemoryVault) => JSON.parse(decode(vault.files.get(bookPath)!));
async function fixture() {
  const vault = new G3MemoryVault(); vault.dirs.add("ob-ebook");
  for (const path of V3_DIRECTORIES) vault.dirs.add(`ob-ebook/${path}`);
  const sourceBytes = bytes("Explicit source-order contract fixture, not a real EPUB");
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", sourceBytes)), b => b.toString(16).padStart(2, "0")).join("");
  const source = { path: "library/book.epub", byteSize: sourceBytes.length, sha256 };
  vault.files.set(V3_MARKER, bytes(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId, createdAt: timestamp })));
  vault.files.set(bookPath, bytes(JSON.stringify({ kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
    metadata: { title: "Book", authors: [], format: "epub" }, source, note: { path: "notes/book.md", format: "reading-notes-v3" },
    annotations: [], createdAt: timestamp, updatedAt: timestamp })));
  vault.files.set(statePath, bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));
  vault.files.set(`ob-ebook/${source.path}`, sourceBytes);
  // Existing free content must survive a single multi-unit activation, including CRLF.
  const free = `---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${bookId}\r\n---\r\n\r\n# Free 用户 bytes\r\n`;
  vault.files.set(notePath, bytes(free));
  const publication = {
    open: async (_source, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    inspect: async (_source, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    resolveSourceLocators: vi.fn<NonNullable<PublicationService["resolveSourceLocators"]>>(async (request, ctx) => okResult(ctx.operationId, request.locators.map(locator => ({ status: "exact" as const, payload: {
      href: locator.payload.href, sectionIndex: 0, start: (locator.payload.range as { start: number }).start, end: (locator.payload.range as { end: number }).end,
    } })))),
  } as PublicationService;
  const store = new V3WorkspaceStore(vault);
  expect((await store.validateExistingWorkspace({ ...context(), bookId: undefined })).ok).toBe(true);
  const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store, publicationService: publication });
  const service = createV3ReaderDataService({ workspaceStore: store, vaultAdapter: vault, bookNotes: notes, publicationService: publication, now: () => later });
  expect((await service.queryBook!(bookId, context())).ok).toBe(true); vault.calls.splice(0);
  const intent = (index: number, revision = 0): CreateHighlightIntent => ({ kind: "create-highlight", bookId, annotationId: ids[index], expectedRevision: revision,
    expectedSource: source, sectionPath: ["Chapter"], locator: { kind: "epub-text", payload: { href: "chapter.xhtml",
      range: { unit: "utf16", start: index * 8, end: index * 8 + 4 },
      quote: { normalization: "safe-content-utf16-v1", exact: "text", prefix: "", suffix: "" } } } });
  return { vault, store, notes, service, intent, source, free, publication };
}
function admit(service: ReaderDataService, intent: CreateHighlightIntent) {
  const result = service.bufferMutation!(readerDataCommandForIntent(intent), context());
  if (!result.ok) throw new Error(JSON.stringify(result)); return result.value;
}

function enableFixtureSourceVerification(f: Awaited<ReturnType<typeof fixture>>) {
  const handle: PublicationHandle = {
    metadata: () => ({ title: "Book", authors: [], format: "epub" }), navigation: () => ({ entries: [] }),
    search: async (_query, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    captureLocator: async (_selection, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    resolveLocator: async (_locator, ctx) => errorResult(ctx.operationId, createDomainError("unsupported")),
    close: async ctx => okResult(ctx.operationId, undefined),
  };
  // Explicit contract fake for this non-EPUB fixture: still verify actual source bytes,
  // requested path/SHA and handle cleanup rather than bypassing reconcile's source gate.
  vi.spyOn(f.publication, "open").mockImplementation(async (source, ctx, options) => {
    const raw = f.vault.files.get(`ob-ebook/${source.relativePath}`);
    if (!raw) return errorResult(ctx.operationId, createDomainError("missing"));
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), byte => byte.toString(16).padStart(2, "0")).join("");
    return options?.expectedSha256 === sha256 ? okResult(ctx.operationId, handle) : errorResult(ctx.operationId, createDomainError("source-changed"));
  });
}
async function failedStateFixture() {
  const f = await fixture(), state = await f.service.loadReadingState(bookId, context()); if (!state.ok) throw state.error;
  let hit = false;
  const injectedFailure = vi.spyOn(f.store, "writeState").mockImplementationOnce(async (_command, ctx) => {
    hit = true; return errorResult(ctx.operationId, createDomainError("failed", { message: "injected state dispatch failure" }));
  });
  const admitted = f.service.bufferReadingState!(bookId, { payload: { expectedRevision: 0, expectedSnapshot: state.value, expectedSource: f.source,
    reason: "toc", resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 8, end: 8 },
      quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } } } }, context());
  if (!admitted.ok) throw admitted.error;
  expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); expect(hit).toBe(true);
  expect((await admitted.value.completion).ok).toBe(false);
  injectedFailure.mockRestore();
  return { ...f, ticket: admitted.value, originalState: state.value };
}

describe("real G3 buffered knowledge cohorts", () => {
  it.each([false, true])("keeps buffered position saves independent of note ownership (external edit=%s)", async external => {
    const f = await fixture();
    const binding = vi.spyOn(f.store, "readBookNoteBinding");
    const begin = vi.spyOn(f.notes, "beginMutation");
    const changed = vi.fn();
    const off = f.notes.subscribe(bookId, changed);
    try {
      await vi.waitFor(() => expect(binding.mock.settledResults[0]?.type).toBe("fulfilled"));
      const initial = await f.service.loadReadingState(bookId, context());
      if (!initial.ok) throw initial.error;
      binding.mockClear();
      let activated = false;
      f.vault.hook = (call, phase) => {
        if (call.method !== "state-activate" || phase !== "before") return;
        activated = true;
        if (external) {
          f.vault.files.set(notePath, bytes(f.free + "External edit\n"));
          f.vault.emit({ kind: "modify", path: notePath });
        }
      };
      const queued = f.service.bufferReadingState!(bookId, { payload: {
        expectedRevision: 0, expectedSnapshot: initial.value, expectedSource: f.source, reason: "toc",
        resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml",
          range: { unit: "utf16", start: 8, end: 8 },
          quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } },
      } }, context());
      if (!queued.ok) throw queued.error;
      expect((await f.service.flushPendingWrites!(context())).ok).toBe(true);
      expect(await queued.value.completion).toMatchObject({ ok: true, value: { kind: "committed", state: { revision: 1 } } });
      expect(activated).toBe(true);
      if (external) {
        await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(expect.objectContaining({
          bookId, payload: expect.objectContaining({ kind: "refreshed" }),
        })));
        expect(decode(f.vault.files.get(notePath)!)).toBe(f.free + "External edit\n");
      } else {
        expect(binding).not.toHaveBeenCalled();
        expect(changed).not.toHaveBeenCalled();
      }
      expect(begin).not.toHaveBeenCalled();
    } finally {
      off(); binding.mockRestore(); begin.mockRestore(); f.service.dispose!();
    }
  });

  it("observes a late throw after state activation without replaying or notifying a commit", async () => {
    const f = await fixture();
    const caller = new AbortController();
    const submit = { ...context(), signal: caller.signal };
    const commit = vi.fn();
    const subscription = f.service.subscribeReadingStateCommits!(commit, context());
    expect(subscription.ok).toBe(true);
    const initial = await f.service.loadReadingState(bookId, submit);
    if (!initial.ok) throw initial.error;
    const patchedReadingState: ReadingStatePatch = { payload: {
      expectedRevision: 0, expectedSnapshot: initial.value, expectedSource: f.source, reason: "toc",
      resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 8, end: 8 },
        quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } },
    } };
    const read = vi.spyOn(f.store, "readState");
    const actualWrite = f.store.writeState.bind(f.store);
    const cause = new Error("state reply lost after activation");
    const write = vi.spyOn(f.store, "writeState").mockImplementationOnce(async (request, operation) => {
      expect(await actualWrite(request, operation)).toMatchObject({ ok: true });
      caller.abort();
      throw cause;
    });
    try {
      expect(await f.service.saveReadingState(bookId, patchedReadingState, submit)).toMatchObject({
        ok: false, operationId: submit.operationId, error: {
          code: "partial", message: "reading-state write threw; activation is uncertain and the draft must be retained",
          cause: { cause, observed: { ok: true, value: { bookId, revision: 1 } } },
        },
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[0][1].signal).toBe(caller.signal);
      expect(read.mock.calls[1][1].signal).not.toBe(caller.signal);
      expect(read.mock.calls[1][1].signal.aborted).toBe(false);
      expect(JSON.parse(decode(f.vault.files.get(statePath)!))).toMatchObject({ bookId, revision: 1 });
      expect(commit).not.toHaveBeenCalled();
    } finally {
      if (subscription.ok) subscription.value();
      f.service.dispose?.();
    }
  });

  it("checks the painted Book before a single stored deletion, including same-revision edits", async () => {
    const f = await fixture();
    try {
      expect((await admit(f.service, f.intent(0)).completion).ok).toBe(true);
      const displayed = await f.service.queryBook!(bookId, context());
      if (!displayed.ok || !displayed.value.coverage) throw new Error("missing painted Book proof");
      const remove = readerDataCommandForIntent({ kind: "remove-highlight", bookId, annotationId: ids[0],
        expectedBookHash: displayed.value.coverage.bookHash, expectedEntryHash: displayed.value.entries[0].entryHash! });
      const original = f.vault.files.get(bookPath)!.slice(), note = f.vault.files.get(notePath)!.slice();
      const changed = readBook(f.vault); changed.metadata.title = "External edit";
      const foreign = bytes(JSON.stringify(changed)); f.vault.files.set(bookPath, foreign);
      expect(await f.service.apply(remove, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(f.vault.files.get(bookPath)).toEqual(foreign); expect(f.vault.files.get(notePath)).toEqual(note);
      f.vault.files.set(bookPath, original);
      expect(await f.service.apply(remove, context())).toMatchObject({ ok: true, value: { kind: "annotation-removed" } });
      expect(readBook(f.vault).tombstones[0].status).toBe("finalized");
      expect(decode(f.vault.files.get(notePath)!)).toContain("Free 用户 bytes");
    } finally { f.service.dispose!(); }
  });
  it("queues the requested color on the durable reused identity, not the provisional ID", async () => {
    const f = await fixture();
    const existing = admit(f.service, f.intent(0));
    expect(await existing.completion).toMatchObject({ ok: true, value: { annotationId: ids[0] } });
    const noteBefore = f.vault.files.get(notePath)!.slice();
    const reused = admit(f.service, { ...f.intent(0, 2), annotationId: ids[1] });
    const recolor = reused.highlightAction!({ kind: "set-color", color: "green" }, undefined, context());
    const flushed = await f.service.flushPendingWrites!(context());
    expect(flushed.ok).toBe(true);
    expect(await reused.completion).toMatchObject({ ok: true, value: { annotationId: ids[0], reused: true } });
    expect(await recolor).toMatchObject({ ok: true, value: { annotationId: ids[0], kind: "color-updated", color: "green" } });
    expect(readBook(f.vault).annotations).toMatchObject([{ annotationId: ids[0], color: "green" }]);
    expect(f.vault.files.get(notePath)).toEqual(noteBefore);
    f.service.dispose!();
  });

  it("blocks queued recolor and removal on the original create failure without changing persisted data", async () => {
    const f = await fixture();
    const bookBefore = f.vault.files.get(bookPath)!.slice(), noteBefore = f.vault.files.get(notePath)!.slice();
    const writes = vi.spyOn(f.store, "writeBook").mockImplementationOnce(async (_input, ctx) =>
      errorResult(ctx.operationId, createDomainError("failed", { message: "injected original write failure" })));
    const ticket = admit(f.service, f.intent(0));
    const recolor = ticket.highlightAction!({ kind: "set-color", color: "green" }, undefined, context());
    const remove = ticket.highlightAction!({ kind: "remove-highlight" }, undefined, context());
    const flushed = await f.service.flushPendingWrites!(context());
    const original = await ticket.completion;
    expect(original.ok).toBe(false);
    expect(await recolor).toEqual(original);
    expect(await remove).toEqual(original);
    expect(flushed).toEqual(original);
    expect(f.service.pendingWrites!(bookId)).toMatchObject([{ sequence: ticket.sequence, phase: "failed" }]);
    expect(writes).toHaveBeenCalledOnce();
    expect(f.vault.files.get(bookPath)).toEqual(bookBefore);
    expect(f.vault.files.get(notePath)).toEqual(noteBefore);
    f.service.dispose!();
  });

  it("returns the follow-up failure from a flush even after the original ticket is gone", async () => {
    const f = await fixture();
    const ticket = admit(f.service, f.intent(0));
    expect(await ticket.completion).toMatchObject({ ok: true, value: { kind: "annotation-created" } });
    const snapshot = f.vault.files.get(bookPath)!.slice();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(f.store, "writeBook").mockImplementationOnce(async (_command, ctx) => {
      enter(); await gate;
      return errorResult(ctx.operationId, createDomainError("failed", { message: "controlled follow-up write failure" }));
    });
    try {
      const recolor = ticket.highlightAction!({ kind: "set-color", color: "green" }, undefined, context());
      await entered;
      expect(f.service.pendingWrites!(bookId)).toEqual([]);
      expect(f.service.hasPendingHighlightActions!(bookId)).toBe(true);
      const flushing = f.service.flushPendingWrites!(context(), bookId);
      release();
      const failed = await recolor;
      expect(failed).toMatchObject({ ok: false, error: { message: expect.stringContaining("controlled follow-up write failure") } });
      expect(await flushing).toEqual(failed);
      expect(f.vault.files.get(bookPath)).toEqual(snapshot);
      expect(f.service.hasPendingHighlightActions!(bookId)).toBe(false);
    } finally { release(); f.service.dispose!(); }
  });

  it("measures fewer logical full-file operations for a real cohort than two sequential verified creates", async () => {
    const sequential = await fixture(), cohort = await fixture();
    const singleWrites = vi.spyOn(sequential.store, "writeBook"), batchWrites = vi.spyOn(cohort.store, "writeBook");
    const singleScans = vi.spyOn(sequential.store, "readBookNoteBinding"), batchScans = vi.spyOn(cohort.store, "readBookNoteBinding");
    const measure = (vault: G3MemoryVault) => {
      const counters = { read: 0, create: 0, write: 0, rename: 0, trash: 0, readBytes: 0, writeBytes: 0 };
      vault.hook = (call, phase) => {
        if (phase !== "after") return;
        const size = vault.files.get(call.path)?.byteLength ?? 0;
        if (call.method === "read") { counters.read++; counters.readBytes += size; }
        if (call.method === "create") { counters.create++; counters.writeBytes += size; }
        if (call.method === "write" || call.method === "activate") { counters.write++; counters.writeBytes += size; }
        if (call.method === "rename") counters.rename++;
        if (call.method === "cleanup") counters.trash++; // Legacy cleanup is the production trash port; this path must stay unused.
      };
      return counters;
    };
    const singleIO = measure(sequential.vault), cohortIO = measure(cohort.vault);
    expect((await sequential.service.apply(readerDataCommandForIntent(sequential.intent(0)), context())).ok).toBe(true);
    expect((await sequential.service.apply(readerDataCommandForIntent(sequential.intent(1, 2)), context())).ok).toBe(true);
    admit(cohort.service, cohort.intent(0)); admit(cohort.service, cohort.intent(1));
    expect((await cohort.service.flushPendingWrites!(context())).ok).toBe(true);
    const count = (vault: G3MemoryVault, method: string, path: string) => vault.calls.filter(call => call.method === method && call.path === path).length;
    const measured = { singleBookCommits: singleWrites.mock.calls.length, cohortBookCommits: batchWrites.mock.calls.length,
      singleNoteActivations: count(sequential.vault, "activate", notePath), cohortNoteActivations: count(cohort.vault, "activate", notePath),
      singleBookReads: count(sequential.vault, "read", bookPath), cohortBookReads: count(cohort.vault, "read", bookPath) };
    expect(measured).toMatchObject({ singleBookCommits: 4, cohortBookCommits: 2, singleNoteActivations: 2, cohortNoteActivations: 1 });
    expect(measured.cohortBookReads).toBeLessThan(measured.singleBookReads);
    expect(cohortIO.readBytes).toBeLessThan(singleIO.readBytes); expect(cohortIO.writeBytes).toBeLessThan(singleIO.writeBytes);
    expect(cohortIO.trash).toBe(0); expect(singleIO.trash).toBe(0);
    console.info("Isolated logical I/O fixture (not Native timing)", { ...measured,
      singleFullOwnershipScans: singleScans.mock.calls.length, cohortFullOwnershipScans: batchScans.mock.calls.length,
      singleRetainedWorkingFiles: [...sequential.vault.files.keys()].filter(path => path.startsWith("ob-ebook-staging-")).length,
      cohortRetainedWorkingFiles: [...cohort.vault.files.keys()].filter(path => path.startsWith("ob-ebook-staging-")).length,
      sequential: singleIO, cohort: cohortIO });
    sequential.service.dispose!(); cohort.service.dispose!();
  });
  it("rebases a later local create only along the independently verified in-flight commit chain", async () => {
    const f = await fixture(); let release!: () => void, started!: () => void;
    const gate = new Promise<void>(done => { release = done; }), entered = new Promise<void>(done => { started = done; });
    let held = false;
    f.vault.hook = async (call, phase) => { if (!held && call.method === "activate" && call.path === notePath && phase === "before") { held = true; started(); await gate; } };
    const first = admit(f.service, f.intent(0)); const flushing = f.service.flushPendingWrites!(context()); await entered;
    const next = admit(f.service, f.intent(1)); // UI still owns revision 0, not a guessed pending revision.
    const secondFlush = f.service.flushPendingWrites!(context()); release();
    expect(await flushing).toMatchObject({ ok: true }); expect(await first.completion).toMatchObject({ ok: true });
    expect(await secondFlush).toMatchObject({ ok: true }); expect(await next.completion).toMatchObject({ ok: true, value: { revision: 4 } });
    expect(readBook(f.vault).annotations).toHaveLength(2); f.service.dispose!();
  });
  it("rebases in-flight overlapping state only from its own full snapshot receipt, retaining the latest frozen position", async () => {
    const f = await fixture(); const original = await f.service.loadReadingState(bookId, context()); if (!original.ok) throw original.error;
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(done => { started = done; }), gate = new Promise<void>(done => { release = done; });
    const write = f.store.writeState.bind(f.store); let held = false;
    vi.spyOn(f.store, "writeState").mockImplementation(async (command, ctx) => { if (!held) { held = true; started(); await gate; } return write(command, ctx); });
    const patch = (start: number): ReadingStatePatch => ({ payload: { expectedRevision: 0, expectedSnapshot: original.value, expectedSource: f.source,
      reason: "toc", resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start, end: start },
        quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } } } });
    const first = f.service.bufferReadingState!(bookId, patch(0), context()); if (!first.ok) throw first.error;
    const flushing = f.service.flushPendingWrites!(context()); await entered;
    const next = f.service.bufferReadingState!(bookId, patch(8), context()); if (!next.ok) throw next.error;
    const laterFlush = f.service.flushPendingWrites!(context()); release();
    expect(await flushing).toMatchObject({ ok: true }); expect(await first.value.completion).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
    expect(await laterFlush).toMatchObject({ ok: true }); expect(await next.value.completion).toMatchObject({ ok: true, value: { state: { revision: 2 } } });
    expect(JSON.parse(decode(f.vault.files.get(statePath)!)).resume.locator.range.start).toBe(8); f.service.dispose!();
  });
  it("flushes prior colors before explicit note completion while keeping note bodies out of BookDocument", async () => {
    const f = await fixture(); const created = admit(f.service, f.intent(0)); await f.service.flushPendingWrites!(context());
    const receipt = await created.completion; if (!receipt.ok || receipt.value.kind !== "annotation-created") throw new Error("creation failed");
    const queued = f.service.bufferMutation!(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: ids[0], expectedRevision: 2, color: "blue" }), context());
    expect(queued.ok).toBe(true);
    const completed = await f.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId, annotationId: ids[0], expectedEntryHash: receipt.value.entryHash,
      userMarkdown: "**Frozen** note text" }), context());
    expect(completed).toMatchObject({ ok: true, value: { kind: "note-updated", revision: 3 } });
    expect(readBook(f.vault).annotations[0].color).toBe("blue"); expect(decode(f.vault.files.get(bookPath)!)).not.toContain("Frozen");
    expect(decode(f.vault.files.get(notePath)!)).toContain("**Frozen** note text"); f.service.dispose!();
  });
  it("does not join unknown pending annotations to a new creation cohort", async () => {
    const f = await fixture(); const unknown = { ...f.intent(2), kind: undefined };
    const doc = readBook(f.vault); doc.annotations.push({ annotationId: ids[2], type: "highlight", color: "yellow", locator: { kind: "epub-text", ...unknown.locator.payload },
      sectionPath: ["Chapter"], excerpt: "text", projectionState: "pending", createdAt: later, updatedAt: later });
    f.vault.files.set(bookPath, bytes(JSON.stringify(doc))); await f.service.queryBook!(bookId, context()); f.vault.calls.splice(0);
    const first = admit(f.service, f.intent(0)), next = admit(f.service, f.intent(1));
    expect(await f.service.flushPendingWrites!(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await first.completion).toMatchObject({ ok: false }); expect(await next.completion).toMatchObject({ ok: false });
    expect(f.vault.calls.some(call => ["create", "rename", "activate"].includes(call.method))).toBe(false); f.service.dispose!();
  });
  it("admits immediately, writes one pendingBook/one Markdown/one finalBook, and returns shared real revision", async () => {
    const f = await fixture(); const writes = vi.spyOn(f.store, "writeBook");
    const first = admit(f.service, f.intent(1)), second = admit(f.service, f.intent(0));
    expect(f.service.pendingWrites!()).toHaveLength(2); expect(writes).not.toHaveBeenCalled();
    expect(await f.service.flushPendingWrites!(context(), bookId)).toMatchObject({ ok: true });
    expect(await first.completion).toMatchObject({ ok: true, value: { kind: "annotation-created", revision: 2, annotationId: ids[1] } });
    expect(await second.completion).toMatchObject({ ok: true, value: { kind: "annotation-created", revision: 2, annotationId: ids[0] } });
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes.mock.calls.map(([command]) => [command.payload.revision, (command.payload.annotations as any[]).map(item => item.projectionState)]))
      .toEqual([[1, ["pending", "pending"]], [2, ["consistent", "consistent"]]]);
    expect(f.vault.calls.filter(call => call.method === "activate" && call.path === notePath)).toHaveLength(1);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path.endsWith("/proposed.md"))).toHaveLength(0);
    const note = await parseSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, workspaceId);
    expect(note.ok && note.value.units.map(unit => unit.annotationId)).toEqual([ids[0], ids[1]]);
    expect(decode(f.vault.files.get(notePath)!)).toContain(f.free);
    expect(f.publication.resolveSourceLocators).toHaveBeenCalledOnce();
    expect(f.service.pendingWrites!()).toEqual([]); f.service.dispose!();
  });
  it("uses a single BookDocument commit for a color cohort and explicitly supersedes an old undispatched color", async () => {
    const f = await fixture(); admit(f.service, f.intent(0)); admit(f.service, f.intent(1)); await f.service.flushPendingWrites!(context());
    const projection = await f.service.queryBook!(bookId, context());
    if (!projection.ok) throw projection.error;
    const originalHash = projection.value.entries.find(entry => entry.annotationId === ids[0])?.entryHash;
    expect(originalHash).toBeTruthy();
    const writes = vi.spyOn(f.store, "writeBook");
    const color = (id: string, value: "green" | "blue") => f.service.bufferMutation!(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: id, expectedRevision: 2, color: value }), context());
    const old = color(ids[0], "green"), next = color(ids[0], "blue"), other = color(ids[1], "green");
    if (!old.ok || !next.ok || !other.ok) throw new Error("color admission failed");
    expect(await old.value.completion).toMatchObject({ ok: true, value: { kind: "superseded" } });
    const staleRemoval = old.value.highlightAction!({ kind: "remove-highlight" }, originalHash, context());
    const flushed = await f.service.flushPendingWrites!(context());
    expect(await staleRemoval).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(flushed).toEqual(await staleRemoval);
    expect(writes).toHaveBeenCalledOnce();
    expect(readBook(f.vault).annotations.map((entry: any) => entry.annotationId)).toEqual([ids[0], ids[1]]);
    expect(await next.value.completion).toMatchObject({ ok: true, value: { revision: 3, color: "blue" } });
    expect(await other.value.completion).toMatchObject({ ok: true, value: { revision: 3, color: "green" } }); f.service.dispose!();
  });
  it("supersedes an earlier same-target color after both owned revisions normalize to the same current prestate", async () => {
    const f = await fixture(); admit(f.service, f.intent(0)); await f.service.flushPendingWrites!(context());
    const write = f.store.writeBook.bind(f.store); let entered!: () => void, release!: () => void, held = false;
    const started = new Promise<void>(done => { entered = done; }), gate = new Promise<void>(done => { release = done; });
    const writes = vi.spyOn(f.store, "writeBook").mockImplementation(async (command, ctx) => {
      const result = await write(command, ctx);
      if (!held) { held = true; entered(); await gate; }
      return result;
    });
    const color = (value: "green" | "blue", revision: number) => {
      const admitted = f.service.bufferMutation!(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: ids[0],
        expectedRevision: revision, color: value }), context());
      if (!admitted.ok) throw admitted.error; return admitted.value;
    };
    const first = color("blue", 2), firstFlush = f.service.flushPendingWrites!(context()); await started;
    const green = color("green", 2); // Held while the preceding commit still owns R2 in memory.
    // Use the verified receipt while the R2 color is still pending. Waiting for
    // the flush first would give that color its own dispatch under the new policy.
    const newer = first.completion.then(result => {
      if (!result.ok || result.value.kind !== "color-updated") throw new Error("Initial color did not commit");
      expect(result.value.revision).toBe(3);
      expect(f.service.pendingWrites!(bookId)).toContainEqual(expect.objectContaining({ sequence: green.sequence, phase: "pending" }));
      return color("blue", result.value.revision);
    });
    release();
    const blue = await newer;
    expect((await firstFlush).ok).toBe(true);
    expect(await green.completion).toMatchObject({ ok: true, value: { kind: "superseded", sequence: green.sequence, supersededBy: blue.sequence } });
    expect(await blue.completion).toMatchObject({ ok: true, value: { kind: "color-updated", color: "blue", revision: 4 } });
    expect(readBook(f.vault).annotations[0].color).toBe("blue"); expect(writes).toHaveBeenCalledTimes(2);
    expect(f.service.pendingWrites!()).toEqual([]); f.service.dispose!();
  });
  it("rejects same-revision foreign full-book changes after admission without erasing them", async () => {
    const f = await fixture(); const first = admit(f.service, f.intent(0));
    const foreign = { ...readBook(f.vault), externalTechnical: { preserve: true } };
    const raw = bytes(JSON.stringify(foreign)); f.vault.files.set(bookPath, raw);
    expect(await f.service.flushPendingWrites!(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await first.completion).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.vault.files.get(bookPath)).toEqual(raw); expect(f.service.pendingWrites!()).toMatchObject([{ phase: "failed" }]);
    f.service.dispose!();
  });
  it("retries an explicitly retained frozen ID after pending publication without refreshing its foreign preconditions", async () => {
    const f = await fixture(); let fail = true;
    f.vault.hook = (call, phase) => { if (fail && call.method === "activate" && call.path === notePath && phase === "before") { fail = false; return createDomainError("failed"); } };
    const original = f.intent(0), ticket = admit(f.service, original);
    expect(await f.service.flushPendingWrites!(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await ticket.completion).toMatchObject({ ok: false }); expect(readBook(f.vault).annotations[0].projectionState).toBe("pending");
    expect(f.service.discardPendingWrite!(bookId, ticket.sequence, context()).ok).toBe(true);
    const retry = admit(f.service, original);
    expect(await f.service.flushPendingWrites!(context())).toMatchObject({ ok: true });
    expect(await retry.completion).toMatchObject({ ok: true, value: { annotationId: ids[0], reused: true } });
    expect(readBook(f.vault).annotations).toHaveLength(1); f.service.dispose!();
  });
  it("explicitly resumes one owned failed cohort member without discarding siblings or inventing new preconditions", async () => {
    const f = await fixture(); let hit = false;
    const begin = vi.spyOn(f.store, "beginBookWorkingCopyScope"), retire = vi.spyOn(f.store, "retireBookWorkingCopies");
    const finish = vi.spyOn(f.notes, "finishMutation");
    f.vault.hook = (call, phase) => { if (!hit && call.method === "activate" && call.path === notePath && phase === "before") { hit = true; return createDomainError("failed"); } };
    const first = admit(f.service, f.intent(0)), second = admit(f.service, f.intent(1));
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); f.vault.hook = undefined;
    const owner = begin.mock.results[0].value?.owner;
    expect(owner).toBeDefined();
    expect(await f.service.retryPendingHighlight!(bookId, first.sequence, { ...context(), operationId: "retry-first" })).toMatchObject({ ok: true, value: { annotationId: ids[0], reused: true } });
    expect(retire).not.toHaveBeenCalled(); expect(finish).not.toHaveBeenCalled();
    expect(f.service.pendingWrites!()).toMatchObject([{ sequence: second.sequence, phase: "failed" }]);
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); // Backup still sees the unresolved sibling.
    expect(await f.service.retryPendingHighlight!(bookId, second.sequence, { ...context(), operationId: "retry-second" })).toMatchObject({ ok: true, value: { annotationId: ids[1], reused: true } });
    expect(retire).toHaveBeenCalledTimes(1); expect(retire.mock.calls[0][3]).toBe(owner);
    expect(finish).toHaveBeenCalledTimes(1); expect(finish.mock.calls[0][2]).toBe(owner);
    expect(f.service.pendingWrites!()).toEqual([]);
    expect((await first.completion).ok).toBe(false); // Old error receipts are immutable, not retroactively rewritten.
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(true);
    expect(readBook(f.vault).annotations).toHaveLength(2); f.service.dispose!();
  });
  it("does not treat a discarded failed cohort sibling as permission to retire shared preimages", async () => {
    const f = await fixture(); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "activate" && call.path === notePath && phase === "before") { hit = true; return createDomainError("failed"); }
    };
    const first = admit(f.service, f.intent(0)), second = admit(f.service, f.intent(1));
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); f.vault.hook = undefined;
    const retire = vi.spyOn(f.store, "retireBookWorkingCopies"), finish = vi.spyOn(f.notes, "finishMutation");
    try {
      expect(f.service.discardPendingWrite!(bookId, first.sequence, context()).ok).toBe(true);
      expect(await f.service.retryPendingHighlight!(bookId, second.sequence, { ...context(), operationId: "retry-survivor" }))
        .toMatchObject({ ok: true, value: { annotationId: ids[1] } });
      expect(retire).not.toHaveBeenCalled(); expect(finish).not.toHaveBeenCalled();
      expect(readBook(f.vault).annotations.find((item: { annotationId: string }) => item.annotationId === ids[0]).projectionState).toBe("pending");
      expect((await first.completion).ok).toBe(false);
    } finally { f.service.dispose!(); }
  });
  it("retains the original cleanup group when reconcile cannot confirm one frozen sibling", async () => {
    const f = await fixture(); enableFixtureSourceVerification(f); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "activate" && call.path === notePath && phase === "after") { hit = true; return createDomainError("failed"); }
    };
    const first = admit(f.service, f.intent(0)), second = admit(f.service, f.intent(1));
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); f.vault.hook = undefined;
    const changed = readBook(f.vault); changed.annotations[1].color = "blue";
    f.vault.files.set(bookPath, bytes(JSON.stringify(changed)));
    const retire = vi.spyOn(f.store, "retireBookWorkingCopies"), finish = vi.spyOn(f.notes, "finishMutation");
    try {
      expect((await f.service.reconcile(bookId, { ...context(), operationId: "recover-foreign-sibling" })).ok).toBe(true);
      expect(f.service.pendingWrites!()).toMatchObject([{ sequence: second.sequence, phase: "failed" }]);
      expect(retire).not.toHaveBeenCalled(); expect(finish).not.toHaveBeenCalled();
      expect(readBook(f.vault).annotations[1].color).toBe("blue");
      expect((await first.completion).ok).toBe(false); expect((await second.completion).ok).toBe(false);
    } finally { f.service.dispose!(); }
  });
  it.each(["none", "state", "color"] as const)("reconciles exact owned failed creations without retiring unrelated %s responsibilities", async sibling => {
    const f = await fixture(); enableFixtureSourceVerification(f); let hit = false;
    const state = await f.service.loadReadingState(bookId, context()); if (!state.ok) throw state.error;
    f.vault.hook = (call, phase) => { if (!hit && call.method === "activate" && call.path === notePath && phase === "after") { hit = true; return createDomainError("failed"); } };
    const first = admit(f.service, f.intent(0)), second = admit(f.service, f.intent(1));
    const unrelated = sibling === "none" ? undefined : sibling === "color"
      ? f.service.bufferMutation!(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: ids[0], expectedRevision: 0, color: "green" }), context())
      : f.service.bufferReadingState!(bookId, { payload: { expectedRevision: 0, expectedSnapshot: state.value, expectedSource: f.source, reason: "toc",
        resume: { locator: f.intent(0).locator } } }, context());
    if (unrelated && !unrelated.ok) throw unrelated.error;
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); expect(hit).toBe(true); f.vault.hook = undefined;
    expect(readBook(f.vault).annotations.every((annotation: { projectionState: string }) => annotation.projectionState === "pending")).toBe(true);
    const independentState = sibling === "state" ? Uint8Array.from(f.vault.files.get(statePath)!) : undefined;
    if (sibling === "state" && unrelated?.ok) expect(await unrelated.value.completion).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
    const recovered = await f.service.reconcile(bookId, context());
    expect(recovered).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "recovered-pending", annotationId: ids[0] }, { kind: "recovered-pending", annotationId: ids[1] }] } });
    expect((await first.completion).ok).toBe(false); expect((await second.completion).ok).toBe(false);
    expect(readBook(f.vault).annotations.every((annotation: { projectionState: string }) => annotation.projectionState === "consistent")).toBe(true);
    expect(f.service.pendingWrites!()).toEqual(sibling === "color" && unrelated?.ok
      ? [expect.objectContaining({ sequence: unrelated.value.sequence, phase: "failed", kind: "set-color" })] : []);
    if (independentState) expect(f.vault.files.get(statePath)).toEqual(independentState); // Reconcile cannot restore an older position.
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(sibling !== "color");
    if (sibling === "none") expect((await f.service.createBackup!({ profile: "workspace" }, { ...context(), bookId: undefined })).ok).toBe(true);
    f.service.dispose!();
  });
  it("settles reconciliation working copies only after its final canonical projection is verified", async () => {
    const f = await fixture(); enableFixtureSourceVerification(f); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "activate" && call.path === notePath && phase === "after") {
        hit = true; return createDomainError("failed");
      }
    };
    const ticket = admit(f.service, f.intent(0));
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(false);
    expect(hit).toBe(true); f.vault.hook = undefined;
    const retire = vi.spyOn(f.store, "retireBookWorkingCopies"), finish = vi.spyOn(f.notes, "finishMutation");
    try {
      expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: true,
        value: { diagnostics: [{ kind: "recovered-pending", annotationId: ids[0] }] } });
      const committed = readBook(f.vault);
      expect(committed.annotations[0].projectionState).toBe("consistent");
      expect(retire).toHaveBeenCalled();
      expect(retire.mock.calls.at(-1)?.slice(0, 2)).toEqual([bookId, committed]);
      expect(finish).toHaveBeenCalled();
      expect((await ticket.completion).ok).toBe(false);
      expect(f.service.pendingWrites!()).toEqual([]);
    } finally { f.service.dispose!(); }
  });
  it.each(["before", "no-markdown-unit", "missing-note"] as const)("keeps owned reconciliation fail-closed for %s without creating Markdown", async boundary => {
    const f = await fixture(); enableFixtureSourceVerification(f); let hit = false;
    f.vault.hook = (call, phase) => {
      const selected = boundary === "before" ? call.method === "create" && call.path.endsWith(`/books/${bookId}.json`) && phase === "before"
        : call.method === "activate" && call.path === notePath && phase === (boundary === "missing-note" ? "after" : "before");
      if (!hit && selected) { hit = true; return createDomainError("failed"); }
    };
    const ticket = admit(f.service, f.intent(0)); expect((await f.service.flushPendingWrites!(context())).ok).toBe(false);
    expect(hit).toBe(true); f.vault.hook = undefined; if (boundary === "missing-note") f.vault.files.delete(notePath);
    const original = f.vault.files.get(bookPath)!.slice(), note = f.vault.files.get(notePath)?.slice(); f.vault.calls.splice(0);
    expect(await f.service.reconcile(bookId, context())).toMatchObject({ ok: true, value: { diagnostics: expect.arrayContaining([{ kind: "pending-missing-projection", annotationId: ids[0] }]) } });
    expect(f.vault.files.get(bookPath)).toEqual(original); expect(f.vault.files.get(notePath)).toEqual(note);
    expect(f.vault.calls.some(call => ["create", "write", "rename", "activate"].includes(call.method))).toBe(false);
    expect(f.service.pendingWrites!()).toMatchObject([{ sequence: ticket.sequence, phase: "failed" }]);
    expect((await ticket.completion).ok).toBe(false); expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); f.service.dispose!();
  });
  it("explicitly retries a frozen failed state and releases only its old watermark obligation after real commit", async () => {
    const f = await failedStateFixture();
    expect(await f.service.retryPendingReadingState!(bookId, f.ticket.sequence, context())).toMatchObject({ ok: true, value: { state: { revision: 1, resume: { locator: { range: { start: 8 } } } } } });
    expect((await f.ticket.completion).ok).toBe(false); expect(f.service.pendingWrites!()).toEqual([]);
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(true);
    expect((await f.service.createBackup!({ profile: "workspace" }, { ...context(), bookId: undefined })).ok).toBe(true); f.service.dispose!();
  });
  it("keeps an ambiguous same-value state write unsaved while allowing same-book knowledge and an explicitly abandoned valid backup", async () => {
    const f = await fixture(), original = await f.service.loadReadingState(bookId, context());
    if (!original.ok) throw original.error;
    const patch: ReadingStatePatch = { payload: { expectedRevision: original.value.revision, expectedSnapshot: original.value,
      expectedSource: f.source, reason: "toc", resume: { locator: { kind: "epub-text", payload: {
        href: "chapter.xhtml", range: { unit: "utf16", start: 8, end: 8 },
        quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" },
      } } } } };
    const write = f.store.writeState.bind(f.store);
    vi.spyOn(f.store, "writeState").mockImplementation(async (command, ctx) => {
      const committed = await write(command, ctx);
      if (committed.ok) throw new Error("state write returned late after activation");
      return committed;
    });
    const stateTicket = f.service.bufferReadingState!(bookId, patch, context()); if (!stateTicket.ok) throw stateTicket.error;
    expect(await f.service.flushPendingWrites!(context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await stateTicket.value.completion).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.service.pendingWrites!(bookId)).toMatchObject([{ sequence: stateTicket.value.sequence, kind: "reading-state", phase: "failed" }]);
    const stateBytes = f.vault.files.get(statePath)!.slice();
    expect(JSON.parse(decode(stateBytes))).toMatchObject({ revision: 1, resume: { locator: { range: { start: 8 } } } });

    const created = admit(f.service, f.intent(0));
    expect(await f.service.flushPendingWrites!(context())).toMatchObject({ ok: false });
    expect(await created.completion).toMatchObject({ ok: true, value: { kind: "annotation-created", revision: 2 } });
    expect(await f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: ids[0],
      expectedRevision: 2, color: "blue" }), context())).toMatchObject({ ok: true, value: { kind: "color-updated", revision: 3 } });
    expect(readBook(f.vault).annotations[0].color).toBe("blue");
    expect(f.vault.files.get(statePath)).toEqual(stateBytes);
    expect(f.service.pendingWrites!(bookId)).toMatchObject([{ sequence: stateTicket.value.sequence, kind: "reading-state", phase: "failed" }]);

    expect(f.service.discardPendingWrite!(bookId, stateTicket.value.sequence, context()).ok).toBe(true);
    expect((await f.service.createBackup!({ profile: "workspace" }, { ...context(), bookId: undefined })).ok).toBe(true);
    expect(f.vault.files.get(statePath)).toEqual(stateBytes); f.service.dispose!();
  });
  it("does not package corrupt canonical state after its failed local ticket is explicitly abandoned", async () => {
    const f = await failedStateFixture(), corrupt = bytes("{not-json");
    f.vault.files.set(statePath, corrupt);
    expect(f.service.discardPendingWrite!(bookId, f.ticket.sequence, context()).ok).toBe(true);
    const beforeCalls = f.vault.calls.length;
    expect(await f.service.createBackup!({ profile: "workspace" }, { ...context(), bookId: undefined })).toMatchObject({ ok: false });
    expect(f.vault.files.get(statePath)).toEqual(corrupt);
    expect(f.vault.calls.slice(beforeCalls).some(call => ["create", "write", "rename", "activate"].includes(call.method))).toBe(false);
    f.service.dispose!();
  });
  it.each(["reserved", "running"] as const)("includes a %s owned state retry's new settlement in backup drain", async window => {
    const f = await failedStateFixture(), write = f.store.writeState.bind(f.store);
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(done => { started = done; }), gate = new Promise<void>(done => { release = done; });
    vi.spyOn(f.store, "writeState").mockImplementation(async (command, ctx) => { started(); await gate; return write(command, ctx); });
    const original = await f.ticket.completion;
    const retry = f.service.retryPendingReadingState!(bookId, f.ticket.sequence, context());
    if (window === "running") await entered;
    const backup = f.service.createBackup!({ profile: "workspace" }, { ...context(), bookId: undefined });
    release(); expect((await retry).ok).toBe(true); expect((await backup).ok).toBe(true);
    expect(f.service.pendingWrites!()).toEqual([]); expect(await f.ticket.completion).toBe(original);
    expect(JSON.parse(decode(f.vault.files.get(statePath)!)).revision).toBe(1); f.service.dispose!();
  });
  it.each(["state-snapshot", "source"] as const)("retains the failed state original preconditions after an independent %s change", async change => {
    const f = await failedStateFixture();
    if (change === "state-snapshot") f.vault.files.set(statePath, bytes(JSON.stringify({ ...f.originalState, portableView: { readingMode: "paged" } })));
    else { const document = readBook(f.vault); document.source.sha256 = "0".repeat(64); f.vault.files.set(bookPath, bytes(JSON.stringify(document))); }
    const state = f.vault.files.get(statePath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.retryPendingReadingState!(bookId, f.ticket.sequence, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.vault.files.get(statePath)).toEqual(state);
    expect(f.vault.calls.some(call => ["create", "write", "rename", "activate"].includes(call.method))).toBe(false);
    expect(f.service.pendingWrites!()).toMatchObject([{ sequence: f.ticket.sequence, phase: "failed" }]);
    expect((await f.ticket.completion).ok).toBe(false); expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); f.service.dispose!();
  });
  it("does not recreate a missing owned note while explicitly resuming a retained failed highlight", async () => {
    const f = await fixture(); let hit = false;
    f.vault.hook = (call, phase) => { if (!hit && call.method === "activate" && phase === "before") { hit = true; return createDomainError("failed"); } };
    const ticket = admit(f.service, f.intent(0)); await f.service.flushPendingWrites!(context()); f.vault.hook = undefined;
    f.vault.files.delete(notePath); const before = f.vault.files.get(bookPath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.retryPendingHighlight!(bookId, ticket.sequence, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.files.has(notePath)).toBe(false); expect(f.vault.files.get(bookPath)).toEqual(before);
    expect(f.vault.calls.some(call => ["create", "rename", "activate"].includes(call.method))).toBe(false); f.service.dispose!();
  });
  it.each(["pending-before", "pending-after", "note-before", "note-after", "final-before", "final-after"])("keeps a fresh cohort recoverable at %s without blind replay", async boundary => {
    const f = await fixture(); let books = 0, hit = false;
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && call.next === bookPath && phase === "after") books++;
      const selected = boundary === "pending-before" ? call.method === "create" && call.path.endsWith(`/books/${bookId}.json`) && phase === "before" && books === 0
        : boundary === "pending-after" ? call.method === "rename" && call.next === bookPath && phase === "after" && books === 1
          : boundary === "note-before" || boundary === "note-after" ? call.method === "activate" && call.path === notePath && phase === (boundary === "note-before" ? "before" : "after")
            : boundary === "final-before" ? call.method === "create" && call.path.endsWith(`/books/${bookId}.json`) && phase === "before" && books === 1
              : call.method === "rename" && call.next === bookPath && phase === "after" && books === 2;
      if (!hit && selected) { hit = true; return createDomainError("failed"); }
    };
    const first = admit(f.service, f.intent(0)), next = admit(f.service, f.intent(1));
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); expect(hit).toBe(true);
    expect((await first.completion).ok).toBe(false); expect((await next.completion).ok).toBe(false);
    expect(f.service.pendingWrites!()).toMatchObject([{ phase: "failed" }, { phase: "failed" }]);
    const calls = f.vault.calls.length; expect((await f.service.flushPendingWrites!(context())).ok).toBe(false); expect(f.vault.calls).toHaveLength(calls);
    expect(decode(f.vault.files.get(notePath)!)).toContain(f.free);
    f.vault.hook = undefined;
    // Resume each retained frozen intent directly, with neither discard nor a fresh
    // external revision/source used as replacement authority for the failed request.
    for (const ticket of [first, next]) expect((await f.service.retryPendingHighlight!(bookId, ticket.sequence, context())).ok).toBe(true);
    expect((await first.completion).ok).toBe(false); expect((await next.completion).ok).toBe(false);
    expect((await f.service.flushPendingWrites!(context())).ok).toBe(true);
    const document = readBook(f.vault); expect(document.annotations).toHaveLength(2);
    expect(document.annotations.every((item: { projectionState: string }) => item.projectionState === "consistent")).toBe(true);
    const loaded = await f.notes.load(bookId, context()); expect(loaded.ok && loaded.value.units).toHaveLength(2); f.service.dispose!();
  });
  it.each(["query-book", "load-state"] as const)("does not let a post-maintenance %s tail overtake a timer-held state drain", async read => {
    const f = await fixture(); const state = await f.service.loadReadingState(bookId, context()); if (!state.ok) throw state.error;
    const admitted = f.service.bufferReadingState!(bookId, { payload: { expectedRevision: 0, expectedSnapshot: state.value, expectedSource: f.source,
      reason: "toc", resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 8, end: 8 },
        quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } } } }, context());
    if (!admitted.ok) throw admitted.error;
    // No await between maintenance admission and the read: its new barrier must not
    // occupy the service tail before the old timer-held write reserves that tail.
    const backup = f.service.createBackup!({ profile: "workspace" }, { ...context(), bookId: undefined });
    const observed = read === "query-book" ? f.service.queryBook!(bookId, context()) : f.service.loadReadingState(bookId, context());
    const [saved, captured, loaded] = await Promise.all([admitted.value.completion, backup, observed]);
    expect(saved).toMatchObject({ ok: true, value: { state: { revision: 1 } } });
    expect(captured.ok).toBe(true); expect(loaded.ok).toBe(true);
    expect(JSON.parse(decode(f.vault.files.get(statePath)!)).resume.locator.range.start).toBe(8);
    expect(f.service.pendingWrites!()).toEqual([]); f.service.dispose!();
  }, 2000);
  it("coalesces full state payloads and drains timer-held state before a Vault backup without waiting on its own barrier", async () => {
    const f = await fixture();
    const state = await f.service.loadReadingState(bookId, context()); if (!state.ok) throw state.error;
    const patch = (start: number): ReadingStatePatch => ({ payload: { expectedRevision: 0, expectedSnapshot: state.value, expectedSource: f.source,
      reason: "toc", resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start, end: start },
        quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } } }, portableView: { readingMode: "paged" } } });
    const first = f.service.bufferReadingState!(bookId, patch(0), context()), next = f.service.bufferReadingState!(bookId, patch(8), context());
    if (!first.ok || !next.ok) throw new Error("state admission failed");
    expect(await first.value.completion).toMatchObject({ ok: true, value: { kind: "superseded" } });
    const backup = await f.service.createBackup!({ profile: "workspace" }, { ...context(), bookId: undefined });
    expect(backup.ok, JSON.stringify(backup)).toBe(true);
    expect(await next.value.completion).toMatchObject({ ok: true, value: { kind: "committed", state: { revision: 1, portableView: { readingMode: "paged" } } } });
    const actual = JSON.parse(decode(f.vault.files.get(statePath)!)); expect(actual.resume.locator.range.start).toBe(8);
    f.service.dispose!();
  });
});
