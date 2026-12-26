import { describe, expect, it } from "vitest";
import { createV3CompositionInput } from "../src/data/v3-composition-input";
import { createV3Runtime } from "../src/data/v3-runtime";
import { V3ReaderSession } from "../src/data/reader-session";
import { readerDataCommandForIntent, workspaceIssueDetail, type ReadingStatePatch } from "../src/data/reader-data-contracts";
import { createDomainError, EPUB_TEXT_NORMALIZATION, validateEpubTextLocator, type OperationContext, type Result, type ValidationResult } from "../src/data/contracts";
import { validateBookDocumentV3, validateReadingStateV3 } from "../src/data/v3-models";
import { renderG2Content } from "../src/data/g2-content-renderer";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { decodeBundledSample } from "../src/initialization-sample";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const must = <T>(result: Result<T>): T => {
  expect(result.ok, result.ok ? undefined : JSON.stringify(result.error)).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const valid = <T>(result: ValidationResult<T>): T => {
  expect(result.ok, result.ok ? undefined : JSON.stringify(result.issues)).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value;
};
const context = (operationId: string): OperationContext => ({ operationId, generation: 0, signal: new AbortController().signal });
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

async function fixture() {
  const vault = new G3MemoryVault();
  const runtime = must(createV3Runtime("state-dependency", { v3DataEnabled: true }, createV3CompositionInput(vault, {
    kind: "desktop", subscribeLifecycle: () => () => undefined,
  })));
  if (!runtime.enabled) throw new Error("V3 required");
  const app = runtime.application, service = app.readerDataService;
  must(await service.initializeEmptyWorkspace!(context("initialize")));
  const bytes = decodeBundledSample();
  async function open(copy = false) {
    const imported = must(await service.importBook!({ fileName: "ordinary.epub", bytes, ...(copy ? { duplicateDecision: "separate-copy" as const } : {}) }, context("ordinary-import")));
    if (imported.kind !== "imported") throw new Error("fixture import was not published");
    const bookId = imported.bookId;
    const session = new V3ReaderSession({ readerDataService: service, publicationService: app.publicationService });
    const opened = must(await session.load(bookId, context("open")));
    const ctx = (operationId: string) => ({ ...context(operationId), generation: session.currentGeneration, bookId });
    const sections = opened.publication.content!(), container = document.createElement("div"); renderG2Content(container, sections);
    const index = sections.findIndex(section => section.text.length > 80);
    expect(index).toBeGreaterThanOrEqual(0);
    const map = buildSectionTextMap(container.children[index], sections[index].sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const locator = async (start: number, end: number, purpose: "highlight" | "resume") => {
      const captured = captureEpubTextLocatorAt(map, start, end, purpose); expect(captured).not.toBeNull();
      return valid(validateEpubTextLocator(must(await session.captureLocator({ format: "epub", payload: { ...captured!.payload,
        purpose, sourceId: bookId, generation: session.currentGeneration } }, ctx("capture-original-intent")))));
    };
    let book = valid(validateBookDocumentV3(must(await service.loadBook(bookId, ctx("book")))));
    const firstId = crypto.randomUUID();
    must(await session.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId: firstId,
      expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["QA"], locator: await locator(10, 16, "highlight") }), ctx("first-highlight")));
    book = valid(validateBookDocumentV3(must(await service.loadBook(bookId, ctx("book")))));
    must(await session.queryBook(ctx("admission-observation")));
    const state = must(await service.loadReadingState(bookId, ctx("state")));
    const statePath = `ob-ebook/workspace/states/${bookId}.json`, bookPath = `ob-ebook/workspace/books/${bookId}.json`, notePath = `ob-ebook/${book.note.path}`;
    const originalNote = Uint8Array.from(vault.files.get(notePath)!);
    const patch = async (at: number): Promise<ReadingStatePatch> => ({ payload: { expectedRevision: state.revision, expectedSnapshot: state,
      expectedSource: book.source, reason: "toc", resume: { locator: await locator(at, at, "resume") } } });
    const nextId = crypto.randomUUID();
    const command = readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId: nextId,
      expectedRevision: book.revision, expectedSource: book.source, sectionPath: ["QA"], locator: await locator(30, 36, "highlight") });
    return { session, publication: opened.publication, bookId, book, firstId, nextId, ctx, state, statePath, bookPath, notePath, originalNote, patch, command };
  }
  const book = await open();
  return { ...book, vault, service, another: () => open(true), close: () => service.dispose!() };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function failKnowledge(f: Fixture, stage: "missing" | "note-partial" | "book-uncertain", command = f.command) {
  const beforeBook = Array.from(f.vault.files.get(f.bookPath)!);
  if (stage === "missing") { f.vault.files.delete(f.notePath); f.vault.replaceFileIdentity(f.notePath); }
  let hits = 0;
  if (stage !== "missing") f.vault.hook = (call, phase) => {
    if (!hits && phase === "after" && (stage === "note-partial" ? call.method === "activate" && call.path === f.notePath
      : call.method === "rename" && call.next === f.bookPath)) {
      hits++; return createDomainError("failed", { message: `controlled ${stage} after real activation` });
    }
  };
  const ticket = must(f.session.bufferMutation(command, f.ctx("knowledge-intent")));
  expect((await f.session.flushPendingWrites(f.ctx("knowledge-dispatch"))).ok).toBe(false);
  expect(await ticket.completion).toMatchObject({ ok: false, error: { code: stage === "missing" ? "missing" : "partial" } });
  if (stage === "missing") expect(Array.from(f.vault.files.get(f.bookPath)!)).toEqual(beforeBook);
  else expect(hits).toBe(1);
  f.vault.hook = undefined;
  return ticket;
}

// These are source/model tests. No Native, real Vault or hand-written canonical business terminal state.
describe("actual settled knowledge responsibility versus independent ReadingState", () => {
  it.each(["missing", "note-partial"] as const)("lets independent state settle after %s, preserving failed knowledge and the original receipt", async stage => {
    const f = await fixture(); try {
      const failed = await failKnowledge(f, stage), patch = await f.patch(45);
      const bookBeforeState = Uint8Array.from(f.vault.files.get(f.bookPath)!);
      const noteBeforeState = f.vault.files.get(f.notePath) && Uint8Array.from(f.vault.files.get(f.notePath)!);
      expect(f.session.bufferMutation(f.command, f.ctx("later-dependent-knowledge")).ok).toBe(false);
      const state = must(f.session.bufferReadingState(patch, f.ctx("independent-state")));
      must(await f.session.flushReadingState(f.ctx("state-only-flush")));
      expect(await state.completion).toMatchObject({ ok: true, value: { state: { revision: f.state.revision + 1 } } });
      const saved = Array.from(f.vault.files.get(f.statePath)!);
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).resume.locator.range.start).toBe(45);
      expect(f.session.readingStateDraft).toBeUndefined();
      expect(f.vault.files.get(f.bookPath)).toEqual(bookBeforeState);
      expect(f.vault.files.get(f.notePath)).toEqual(noteBeforeState);
      const scoped = must(await f.service.flushPendingWrites!(f.ctx("scoped-report"), f.bookId, "reading-state"));
      expect(scoped.scope).toBe("reading-state"); expect(scoped.remainingWrites).toEqual([expect.objectContaining({ sequence: failed.sequence, phase: "failed" })]);
      expect((await f.session.flushPendingWrites(f.ctx("whole-flush"))).ok).toBe(false);
      expect(await f.service.flushPendingWrites!(f.ctx("unknown-scope"), f.bookId, "unknown" as "all"))
        .toMatchObject({ ok: false, error: { code: "invalid-input" } });
      if (stage === "missing") { f.vault.files.set(f.notePath, Uint8Array.from(f.originalNote)); f.vault.emit({ kind: "create", path: f.notePath }); }
      must(await f.session.retryPendingHighlight(failed.sequence, f.ctx("original-knowledge-retry")));
      expect(Array.from(f.vault.files.get(f.statePath)!)).toEqual(saved);
      expect(await failed.completion).toMatchObject({ ok: false });
      const book = valid(validateBookDocumentV3(must(await f.service.loadBook(f.bookId, f.ctx("readback")))));
      expect(book.annotations.filter(annotation => annotation.annotationId === f.nextId)).toHaveLength(1);
      must(await f.session.flushPendingWrites(f.ctx("all-settled")));
    } finally { f.close(); }
  });
  it("uses the same rule for direct submit and keeps Close/full flush unsuccessful until knowledge is settled", async () => {
    const f = await fixture(); try {
      const other = await f.another();
      const failed = await failKnowledge(f, "missing"), patch = await f.patch(45);
      must(f.session.markReadingStateDirty(patch, f.ctx("dirty-position")));
      must(await f.session.flushReadingState(f.ctx("flush-dirty-position")));
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).revision).toBe(1);
      expect(f.session.readingStateDraft).toBeUndefined();
      expect((await f.session.flushPendingWrites(f.ctx("whole-close-barrier"))).ok).toBe(false);
      expect((await f.session.load(other.bookId, f.ctx("switch-book"))).ok).toBe(false);
      expect(f.session.currentBookId).toBe(f.bookId);
      expect((await f.session.dispose(f.ctx("direct-dispose"))).ok).toBe(false);
      expect(f.service.pendingWrites!(f.bookId)).toEqual([expect.objectContaining({ sequence: failed.sequence, phase: "failed" })]);
      expect(await failed.completion).toMatchObject({ ok: false, error: { code: "missing" } });
    } finally { f.close(); }
  });
  it("dispatches a pre-admitted state cohort after zero-effect missing knowledge without reporting whole-flush success", async () => {
    const f = await fixture(); try {
      const patch = await f.patch(45);
      f.vault.files.delete(f.notePath); f.vault.replaceFileIdentity(f.notePath);
      const knowledge = must(f.session.bufferMutation(f.command, f.ctx("first-cohort")));
      const state = must(f.session.bufferReadingState(patch, f.ctx("second-cohort")));
      expect((await f.session.flushPendingWrites(f.ctx("same-frozen-batch"))).ok).toBe(false);
      expect(await knowledge.completion).toMatchObject({ ok: false, error: { code: "missing" } });
      expect(await state.completion).toMatchObject({ ok: true });
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).resume.locator.range.start).toBe(45);
      expect(f.service.pendingWrites!(f.bookId)).toHaveLength(1);
    } finally { f.close(); }
  });
  it("lets an owned failed state retry pass only an independently settled knowledge failure", async () => {
    const f = await fixture(); try {
      await failKnowledge(f, "missing");
      let hits = 0;
      f.vault.hook = (call, phase) => {
        if (!hits && call.method === "state-activate" && phase === "before") { hits++; return createDomainError("failed"); }
      };
      const ticket = must(f.session.bufferReadingState(await f.patch(45), f.ctx("failed-state")));
      expect((await f.session.flushPendingWrites(f.ctx("failed-state-dispatch"))).ok).toBe(false);
      expect(hits).toBe(1); expect(await ticket.completion).toMatchObject({ ok: false });
      f.vault.hook = undefined;
      must(await f.session.retryReadingState(f.ctx("retry-only-state")));
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).revision).toBe(1);
      expect(await ticket.completion).toMatchObject({ ok: false });
      expect(f.service.pendingWrites!(f.bookId)).toHaveLength(1);
    } finally { f.close(); }
  });
  it("keeps unknown Book activation/possible future compensation blocking state despite a healthy current read", async () => {
    const f = await fixture(); try {
      await failKnowledge(f, "book-uncertain");
      must(await f.service.loadBook(f.bookId, f.ctx("healthy-looking-current-book")));
      must(await f.service.loadReadingState(f.bookId, f.ctx("healthy-looking-current-state")));
      const before = Array.from(f.vault.files.get(f.statePath)!);
      expect(f.session.bufferReadingState(await f.patch(45), f.ctx("blocked-state-admission")).ok).toBe(false);
      const result = await f.service.saveReadingStateWithOutcome!(f.bookId, await f.patch(45), f.ctx("blocked-immediate-state"));
      expect(result.ok).toBe(false);
      expect((await f.service.flushPendingWrites!(f.ctx("blocked-scoped-flush"), f.bookId, "reading-state")).ok).toBe(false);
      // Explicit future-compensation fault: an unknown original port could still restore State.
      // No new position was admitted, so releasing this possible writer cannot overwrite a claimed new save.
      f.vault.files.set(f.statePath, encode(f.state));
      expect(Array.from(f.vault.files.get(f.statePath)!)).toEqual(before);
    } finally { f.close(); }
  });
  it("discarding a color ticket cannot erase unknown Book I/O behind a currently consistent canonical document", async () => {
    const f = await fixture(); try {
      const command = readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId, annotationId: f.firstId,
        expectedRevision: f.book.revision, color: "green" });
      const failed = await failKnowledge(f, "book-uncertain", command);
      const current = valid(validateBookDocumentV3(must(await f.service.loadBook(f.bookId, f.ctx("read-consistent-color")))));
      expect(current.annotations.every(annotation => annotation.projectionState === "consistent")).toBe(true);
      must(f.session.discardPendingWrite(failed.sequence, f.ctx("explicitly-discard-input")));
      expect(f.service.pendingWrites!(f.bookId)).toEqual([]);
      expect(f.session.bufferReadingState(await f.patch(45), f.ctx("do-not-readmit-unknown-io")).ok).toBe(false);
      expect((await f.service.saveReadingStateWithOutcome!(f.bookId, await f.patch(45), f.ctx("do-not-erase-io-responsibility"))).ok).toBe(false);
      expect((await f.service.flushPendingWrites!(f.ctx("do-not-claim-close"), f.bookId)).ok).toBe(false);
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).revision).toBe(0);
    } finally { f.close(); }
  });
  it.each([
    ["non-buffered unknown", "load"], ["non-buffered unknown", "dispose"],
    ["buffered unknown after explicit discard", "load"], ["buffered unknown after explicit discard", "dispose"],
  ] as const)("P2 settled unowned Book responsibility: %s then %s", async (mode, transition) => {
    const f = await fixture(); try {
      // Establish a real schema1 target through the normal import path before creating unknown responsibility.
      const other = await f.another(); expect(other.bookId).not.toBe(f.bookId);
      const originalPublication = f.publication, originalGeneration = f.session.currentGeneration;
      expect((f.session as unknown as { publication?: unknown }).publication).toBe(originalPublication);
      const colorCommand = readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId, annotationId: f.firstId,
        expectedRevision: f.book.revision, color: "green" });

      if (mode === "non-buffered unknown") {
        let hit = false;
        f.vault.hook = (call, phase) => {
          if (!hit && call.method === "rename" && call.next === f.bookPath && phase === "after") {
            hit = true; return createDomainError("failed", { message: "controlled unknown immediate Book activation" });
          }
        };
        let applied: Result<unknown>;
        try { applied = await f.session.apply(colorCommand, f.ctx("unknown-nonbuffered-activation")); }
        finally { f.vault.hook = undefined; }
        expect(applied!.ok).toBe(false); expect(hit).toBe(true);
      } else {
        const failed = await failKnowledge(f, "book-uncertain", colorCommand);
        must(f.session.discardPendingWrite(failed.sequence, f.ctx("discard-unknown-buffered-input")));
      }

      expect(f.session.pendingWrites).toEqual([]);
      expect(f.service.pendingWrites!(f.bookId)).toEqual([]);
      expect(f.session.readingStateDraft).toBeUndefined();
      const sourcePath = `ob-ebook/${f.book.source.path}`;
      const protectedPaths = [f.bookPath, f.statePath, sourcePath];
      const snapshot = () => protectedPaths.map(path => [path,
        f.vault.files.has(path) ? Array.from(f.vault.files.get(path)!) : undefined] as const);
      const beforeFullFlush = snapshot();
      expect((await f.service.flushPendingWrites!(f.ctx("confirm-unowned-full-flush-fails"), f.bookId)).ok).toBe(false);
      expect(snapshot()).toEqual(beforeFullFlush);

      const beforeTransition = snapshot();
      const switched = transition === "load"
        ? await f.session.load(other.bookId, f.ctx("reject-switch-with-unowned-responsibility"))
        : await f.session.dispose(f.ctx("dispose-with-unowned-responsibility"));
      const postTransition = snapshot();
      const postTransitionFlush = await f.service.flushPendingWrites!(f.ctx("responsibility-survives-transition"), f.bookId);
      const afterPostTransitionFlush = snapshot();
      const observation = {
        transitionSucceeded: switched.ok,
        fullFlushSucceededAfterTransition: postTransitionFlush.ok,
        sessionPending: f.session.pendingWrites,
        servicePending: f.service.pendingWrites!(f.bookId),
        dirtyDraft: f.session.readingStateDraft,
        bytesStableThroughTransition: JSON.stringify(postTransition) === JSON.stringify(beforeTransition),
        bytesStableThroughFullFlush: JSON.stringify(afterPostTransitionFlush) === JSON.stringify(beforeTransition),
        ...(transition === "load" ? {
          activeBookId: f.session.currentBookId,
          generationPreserved: f.session.currentGeneration === originalGeneration,
          publicationPreserved: (f.session as unknown as { publication?: unknown }).publication === originalPublication,
        } : {}),
      };
      expect(observation).toEqual({
        transitionSucceeded: false,
        fullFlushSucceededAfterTransition: false,
        sessionPending: [], servicePending: [], dirtyDraft: undefined,
        bytesStableThroughTransition: true, bytesStableThroughFullFlush: true,
        ...(transition === "load" ? {
          activeBookId: f.bookId, generationPreserved: true, publicationPreserved: true,
        } : {}),
      });
    } finally { f.close(); }
  });
  it("a non-buffered ambiguous Book activation cannot be washed away by an unrelated healthy write", async () => {
    const f = await fixture(); try {
      let hit = false;
      f.vault.hook = (call, phase) => {
        if (!hit && call.method === "rename" && call.next === f.bookPath && phase === "after") {
          hit = true; return createDomainError("failed", { message: "unknown immediate Book activation" });
        }
      };
      const command = (revision: number, color: "green" | "blue") => readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
        annotationId: f.firstId, expectedRevision: revision, color });
      expect((await f.session.apply(command(f.book.revision, "green"), f.ctx("unknown-immediate-write"))).ok).toBe(false);
      expect(hit).toBe(true); f.vault.hook = undefined;
      const current = valid(validateBookDocumentV3(must(await f.service.loadBook(f.bookId, f.ctx("current-book")))));
      must(await f.session.apply(command(current.revision, "blue"), f.ctx("different-healthy-write")));
      expect(f.session.bufferReadingState(await f.patch(45), f.ctx("no-unknown-responsibility-admission")).ok).toBe(false);
      expect((await f.service.saveReadingStateWithOutcome!(f.bookId, await f.patch(45), f.ctx("old-original-still-unsettled"))).ok).toBe(false);
      expect((await f.service.flushPendingWrites!(f.ctx("no-pseudo-close"), f.bookId, "reading-state")).ok).toBe(false);
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).revision).toBe(0);
    } finally { f.close(); }
  });
  it.each(["revision", "same-revision-snapshot"])("retains genuine %s guards while knowledge is independently failed", async mode => {
    const f = await fixture(); try {
      await failKnowledge(f, "missing");
      const stale = await f.patch(45);
      if (mode === "revision") must(await f.service.saveReadingStateWithOutcome!(f.bookId, await f.patch(50), f.ctx("other-owner-valid-state")));
      else {
        const changed = { ...f.state, lastOpenedAt: "2026-11-12T00:00:00.000Z" };
        valid(validateReadingStateV3(changed)); f.vault.files.set(f.statePath, encode(changed));
      }
      const external = Array.from(f.vault.files.get(f.statePath)!);
      expect(await f.service.saveReadingStateWithOutcome!(f.bookId, stale, f.ctx("stale-confirmation"))).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(Array.from(f.vault.files.get(f.statePath)!)).toEqual(external);
    } finally { f.close(); }
  });
  it("does not call a marker read failure a changed state snapshot on the independent route", async () => {
    const f = await fixture(); try {
      await failKnowledge(f, "missing");
      const patch = await f.patch(45), markerPath = "ob-ebook/workspace/workspace.json";
      const marker = JSON.parse(decode(f.vault.files.get(markerPath)!)); f.vault.files.set(markerPath, encode({ ...marker, schemaVersion: 2 }));
      const result = await f.service.saveReadingStateWithOutcome!(f.bookId, patch, f.ctx("future-marker"));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(workspaceIssueDetail(result.error)).toContainEqual(expect.objectContaining({ rule: "unknown-schema" }));
    } finally { f.close(); }
  });
  it("keeps another book independent of this book's unknown compensation", async () => {
    const f = await fixture(); try {
      const other = await f.another(); await failKnowledge(f, "book-uncertain");
      const state = must(other.session.bufferReadingState(await other.patch(45), other.ctx("other-book-position")));
      must(await other.session.flushReadingState(other.ctx("other-book-flush")));
      expect(await state.completion).toMatchObject({ ok: true });
      expect(JSON.parse(decode(f.vault.files.get(other.statePath)!)).revision).toBe(1);
      expect(f.service.pendingWrites!(f.bookId)).toHaveLength(1);
    } finally { f.close(); }
  });
  it("a later accepted navigation remains the latest intent across an in-flight independent state save", async () => {
    const f = await fixture(); try {
      await failKnowledge(f, "missing");
      const firstPatch = await f.patch(45), latestPatch = await f.patch(50);
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(done => { release = done; }), started = new Promise<void>(done => { entered = done; });
      let held = false;
      f.vault.hook = async (call, phase) => {
        if (!held && call.method === "state-activate" && phase === "before") { held = true; entered(); await gate; }
      };
      const first = must(f.session.bufferReadingState(firstPatch, f.ctx("position-A")));
      const flushing = f.session.flushReadingState(f.ctx("flush-A"));
      await started;
      const latest = must(f.session.bufferReadingState(latestPatch, f.ctx("position-B")));
      const latestDraft = f.session.readingStateDraft!.draftId;
      const later = f.service.flushPendingWrites!(f.ctx("drain-B"), f.bookId, "reading-state");
      release();
      must(await first.completion); must(await later); must(await latest.completion);
      // A newer draft may require its own acknowledgement; no old receipt may silently clear it.
      await flushing;
      if (f.session.readingStateDraft) { expect(f.session.readingStateDraft.draftId).toBe(latestDraft); must(await f.session.flushReadingState(f.ctx("settle-B"))); }
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).resume.locator.range.start).toBe(50);
      expect(JSON.parse(decode(f.vault.files.get(f.statePath)!)).revision).toBe(2);
      expect(f.service.pendingWrites!(f.bookId)).toHaveLength(1);
    } finally { f.close(); }
  });
});
