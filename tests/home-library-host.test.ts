import { createEl } from "../src/document-elements";
/// <reference types="vite/client" />
import { bindBookDrop } from "../src/reader-interaction";
import { combinedRuntimeSource as mainSource, extractRuntimeFunction, parseRuntimeSourceFile, v3LibraryViewSource, v3LibrarySource } from "./helpers/runtime-sources";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHomeLibraryHost, homeLibraryPreferencesKey, loadHomeLibraryPreferences, saveHomeLibraryPreferences, type HomeLibraryHost, type HomeLibraryHostOptions } from "../src/home-library-host";
import { createDomainError, errorResult, okResult, type JsonObject } from "../src/data/contracts";
import { createHomeLibraryUi } from "../src/home-library-ui";
import { setHomeLibraryIcon } from "../src/home-library-icons";
import { addSdkIcon, setSdkIcon } from "./helpers/obsidian-icons";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";
import { mountInitializationUi } from "../src/initialization-ui";
import type { ReaderBookProjection, ReaderDataService } from "../src/data/reader-data-contracts";
import type { BookDocumentV3, ReadingStateV3 } from "../src/data/v3-models";
import { createWorkspacePaths } from "../src/data/v3-paths";

const id = "123e4567-e89b-42d3-a456-426614174000", timestamp = "2026-11-09T00:00:00.000Z", workspaceKey = "workspace-test";
function book(bookId = id): BookDocumentV3 {
  return { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 1, metadata: { title: `Book ${bookId}`, authors: ["Author"], format: "epub" },
    source: { path: `library/${bookId}.epub`, sha256: "a".repeat(64), byteSize: 100 }, note: { path: `notes/${bookId}.md`, format: "reading-notes-v3" },
    annotations: [], createdAt: timestamp, updatedAt: timestamp };
}
function state(bookId = id): ReadingStateV3 { return { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 }; }
function resume(progress?: number) {
  return { locator: { kind: "epub-text" as const, href: "OPS/chapter.xhtml", range: { unit: "utf16" as const, start: 0, end: 0 },
    quote: { normalization: "safe-content-utf16-v1" as const, exact: "", prefix: "", suffix: "" } },
    ...(progress === undefined ? {} : { progress }), updatedAt: timestamp };
}
function projection(document = book()): ReaderBookProjection {
  return { book: document, entries: [], markdownStatus: "available", diagnostics: [], coverage: {
    kind: "book-notes-v1", bookId: document.bookId, workspaceId: workspaceKey, notePath: `ob-ebook/${document.note.path}`,
    bookHash: `sha256:${"a".repeat(64)}`, noteHash: `sha256:${"b".repeat(64)}` } };
}
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); vi.useRealTimers(); vi.restoreAllMocks(); });
async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
function fixture(extra: Partial<HomeLibraryHostOptions> = {}, documents = [book()]) {
  vi.useFakeTimers();
  const sourceExists = vi.fn(async () => true), onSnapshot = vi.fn(), unsub = vi.fn();
  const service: HomeLibraryHostOptions["service"] = {
    listBooks: vi.fn(async context => okResult(context.operationId, documents.map(document => ({ bookId: document.bookId, metadata: document.metadata,
      ...(document.libraryMetadata?.removedFromLibraryAt === undefined ? {} : { removedFromLibraryAt: document.libraryMetadata.removedFromLibraryAt }) })))),
    loadBook: vi.fn(async (bookId, context) => okResult(context.operationId, documents.find(document => document.bookId === bookId)!)),
    loadReadingState: vi.fn(async (bookId, context) => okResult(context.operationId, state(bookId))),
    queryBook: vi.fn(async (bookId, context) => okResult(context.operationId, projection(documents.find(document => document.bookId === bookId)!))),
    subscribeBook: vi.fn((_bookId, _listener, context) => okResult(context.operationId, unsub)),
    setLibraryMark: vi.fn(async (request, context) => okResult(context.operationId, { kind: "library-mark-updated" as const,
      book: { ...documents.find(document => document.bookId === request.bookId)!, revision: request.expectedRevision + 1,
        libraryMetadata: { [request.mark === "want-to-read" ? "wantToReadAt" : "completedAt"]: timestamp } }, reused: false })),
  };
  const controller = new AbortController(); let current = true;
  const host = createHomeLibraryHost({ service, workspaceKey, signal: controller.signal, isCurrent: () => current, sourceExists, onSnapshot, ...extra });
  cleanups.push(() => host.dispose());
  return { host, service, sourceExists, onSnapshot, controller, unsub, documents, stale: () => { current = false; } };
}
const text = (key: string) => key;
function enableRemoval(f: ReturnType<typeof fixture>) {
  const set = vi.fn<NonNullable<HomeLibraryHostOptions["service"]["setLibraryRemoval"]>>(async (request, context) => {
    const index = f.documents.findIndex(document => document.bookId === request.bookId);
    const current = f.documents[index];
    if (request.workspaceId !== workspaceKey || request.bookId !== context.bookId || JSON.stringify(current) !== JSON.stringify(request.expectedDocument)) {
      return errorResult(context.operationId, createDomainError("conflict"));
    }
    const libraryMetadata = { ...current.libraryMetadata };
    if (request.removed) libraryMetadata.removedFromLibraryAt = timestamp;
    else delete libraryMetadata.removedFromLibraryAt;
    const book = { ...current, revision: current.revision + 1, libraryMetadata };
    f.documents[index] = book;
    return okResult(context.operationId, { kind: "library-removal-updated", book });
  });
  f.service.setLibraryRemoval = set;
  return set;
}

describe("home/library real-service host", () => {
  it("publishes only changed statistics and preserves scheduled book updates", async () => {
    const f = fixture();
    await f.host.refresh(); await settle();
    const value = { enabled: true, scope: "local" as const, hasRecords: true, todaySeconds: 5, weekSeconds: 42, weekDays: 3 };
    f.host.setStats({ status: "ready", value });
    f.onSnapshot.mockClear();
    f.documents[0] = { ...book(), revision: 2, metadata: { ...book().metadata, title: "Updated title" } };
    await f.host.refreshBook(id);
    f.host.setStats({ status: "ready", value: { ...value } });
    expect(f.onSnapshot).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(f.onSnapshot).toHaveBeenCalledTimes(1);
    expect(f.onSnapshot.mock.calls[0][0].books[0]).toMatchObject({ bookId: id, title: "Updated title" });
    value.todaySeconds++;
    expect(f.host.getSnapshot().stats).toMatchObject({ value: { todaySeconds: 5 } });
    f.onSnapshot.mockClear();
    f.host.setStats({ status: "ready", value });
    f.host.setStats({ status: "ready", value: { ...value, unsaved: true } });
    f.host.setStats({ status: "ready", value: { ...value, unsaved: true, scope: "shared" } });
    f.host.setStats({ status: "ready", value: { ...value, enabled: false } });
    f.host.setStats({ status: "error" });
    f.host.setStats({ status: "error" });
    f.host.setStats({ status: "error", message: "offline" });
    f.host.setStats(undefined);
    f.host.setStats(undefined);
    f.stale();
    f.host.setStats({ status: "loading" });
    expect(f.onSnapshot).toHaveBeenCalledTimes(7);
    expect(f.onSnapshot.mock.calls.at(-1)![0].stats).toBeUndefined();
  });

  it("publishes the real registry before hydration and reads no EPUB for grouping or state", async () => {
    const f = fixture(); expect(await f.host.refresh()).toBe(true);
    expect(f.host.getSnapshot().books).toHaveLength(1); expect(f.host.getSnapshot().books[0].notes.status).toBe("unknown");
    await settle(); const row = f.host.getSnapshot().books[0];
    expect(row.intent).toEqual({ status: "ready", value: { wanted: false, completed: false } });
    expect(row.reading).toEqual({ status: "ready", value: { hasResume: false, hasHistory: false } });
    expect(row.addedAt).toBe(timestamp); expect(f.sourceExists).toHaveBeenCalledWith(`ob-ebook/library/${id}.epub`);
    expect(f.service.queryBook).not.toHaveBeenCalled();
  });
  it.each(["shared", "changed-file", "obsolete-list", "failed-read", "invalid-receipt", "cancelled"] as const)(
    "reuses only valid overlapping cover metadata reads (%s)", async mode => {
      let version = 0;
      const f = fixture({ captureCoverBookWitness: () => {
        const captured = version;
        return () => version === captured;
      } });
      const original = f.service.loadBook, originalBook = book(), movedBook = book();
      movedBook.source.path = "library/replacement.epub";
      let resolve!: (value: Awaited<ReturnType<ReaderDataService["loadBook"]>>) => void;
      let firstOperation = "";
      vi.mocked(original).mockImplementationOnce((_id, request) => {
        firstOperation = request.operationId;
        return new Promise(value => { resolve = value; });
      });
      vi.mocked(original).mockImplementation(async (_id, request) => okResult(request.operationId, movedBook));
      await f.host.refresh(); await settle();
      const cancel = new AbortController();
      const request = { bookId: id, operationId: "cover-waiter", generation: 1, signal: cancel.signal };
      const reading = f.host.loadBookForCover(id, request);
      expect(original).toHaveBeenCalledTimes(1);
      if (mode === "changed-file") version++;
      if (mode === "obsolete-list") await f.host.refresh({ changedBookIds: new Set(), isCurrent: () => true });
      if (mode === "cancelled") {
        cancel.abort();
        await expect(reading).resolves.toMatchObject({ ok: false, operationId: "cover-waiter", error: { code: "cancelled" } });
      }
      resolve(mode === "failed-read" ? errorResult(firstOperation, createDomainError("missing"))
        : okResult(mode === "invalid-receipt" ? "wrong-operation" : firstOperation, originalBook));
      await settle();
      if (mode === "shared") {
        expect(await reading).toEqual(okResult(request.operationId, originalBook));
        expect(original).toHaveBeenCalledTimes(1);
      } else if (mode === "cancelled") {
        expect(original).toHaveBeenCalledTimes(1);
        expect(f.host.getBookDocument(id)?.source.path).toBe(originalBook.source.path);
      } else {
        expect(await reading).toEqual(okResult(request.operationId, movedBook));
        expect(original).toHaveBeenCalledTimes(2);
      }
      // Completed work cannot be reused even if the file version is the same.
      await expect(f.host.loadBookForCover(id, { ...request, signal: new AbortController().signal }))
        .resolves.toEqual(okResult(request.operationId, movedBook));
      expect(vi.mocked(original).mock.lastCall).toEqual([id, expect.objectContaining({ operationId: "cover-waiter" })]);
    },
  );
  it("reads exactly the approved wantToReadAt/completedAt fields without changing formal resume", async () => {
    const document = { ...book(), libraryMetadata: { wantToReadAt: timestamp, completedAt: timestamp } };
    const f = fixture({}, [document]); await f.host.refresh(); await settle();
    expect(f.host.getSnapshot().books[0].intent).toEqual({ status: "ready", value: { wanted: true, completed: true, wantedAt: timestamp, completedAt: timestamp } });
    const actions = f.host.getMarkActions(id, text); expect(actions.map(action => action.checked)).toEqual([true, true]);
    expect(actions.map(action => action.label)).toEqual(["Remove from want to read", "Unmark completed"]);
  });
  it("uses resume.updatedAt rather than lastOpenedAt as formal recency", async () => {
    const f = fixture();
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_id, context) => okResult(context.operationId, { ...state(), lastOpenedAt: "2026-11-10T00:00:00.000Z" }));
    await f.host.refresh(); await settle();
    expect(f.host.getSnapshot().books[0].reading).toEqual({ status: "ready", value: { hasResume: false, hasHistory: false } });
  });
  it.each([0, 0.425, 1])("projects the exact validated resume progress %s without reading the EPUB", async progress => {
    const f = fixture();
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_id, context) => okResult(context.operationId, { ...state(), resume: resume(progress) }));
    await f.host.refresh(); await settle();
    expect(f.host.getSnapshot().books[0].reading).toEqual({ status: "ready", value: {
      hasResume: true, hasHistory: true, lastReadAt: timestamp, progress,
    } });
    expect(f.service.loadReadingState).toHaveBeenCalledOnce(); expect(f.sourceExists).toHaveBeenCalledOnce();
    expect(f.service.queryBook).not.toHaveBeenCalled();
  });
  it("keeps a validated resume with no stored progress distinct from numeric zero", async () => {
    const f = fixture();
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_id, context) => okResult(context.operationId, { ...state(), resume: resume() }));
    await f.host.refresh(); await settle();
    expect(f.host.getSnapshot().books[0].reading).toEqual({ status: "ready", value: {
      hasResume: true, hasHistory: true, lastReadAt: timestamp,
    } });
  });
  it("does not project an invalid progress value from an otherwise resumable state", async () => {
    const f = fixture();
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_id, context) => okResult(context.operationId, {
      ...state(), resume: { ...resume(), progress: 1.01 },
    }));
    await f.host.refresh(); await settle();
    expect(f.host.getSnapshot().books[0].reading.status).toBe("error");
  });
  it("preserves registered books when listing fails and keeps per-book read failures unknown instead of zero", async () => {
    const f = fixture(); await f.host.refresh(); await settle();
    vi.mocked(f.service.listBooks).mockImplementation(async context => errorResult(context.operationId, createDomainError("failed", { message: "controlled listing failure" })));
    expect(await f.host.refresh()).toBe(false); expect(f.host.getSnapshot()).toMatchObject({ status: "error", message: "controlled listing failure" });
    expect(f.host.getSnapshot().books).toHaveLength(1);
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_id, context) => errorResult(context.operationId, createDomainError("missing")));
    await f.host.refreshBook(id); expect(f.host.getSnapshot().books[0].reading.status).toBe("error");
  });
  it("publishes verified reading state before a slow source check settles", async () => {
    let release!: (exists: boolean) => void;
    const f = fixture({ sourceExists: () => new Promise<boolean>(r => { release = r; }) });
    await f.host.refresh(); await settle(); vi.advanceTimersByTime(20);
    expect(f.onSnapshot.mock.lastCall?.[0].books[0]).toMatchObject({ reading: { status: "ready" }, source: { status: "unknown" } });
    release(false); await settle(); vi.advanceTimersByTime(20);
    expect(f.onSnapshot.mock.lastCall?.[0].books[0].source).toEqual({ status: "ready", value: "missing" });
  });
  it("does not treat a failing exists check as source missing and rejects escaped source references", async () => {
    const f = fixture({ sourceExists: async () => { throw new Error("controlled exists failure"); } }); await f.host.refresh(); await settle();
    expect(f.host.getSnapshot().books[0].source).toEqual({ status: "error", message: "controlled exists failure" });
    vi.mocked(f.service.loadBook).mockImplementation(async (_id, context) => okResult(context.operationId, { ...book(), source: { path: "../../private.epub", sha256: "a".repeat(64), byteSize: 100 } }));
    await f.host.refreshBook(id); expect(f.host.getSnapshot().books[0].intent.status).toBe("error");
  });
  it("counts only parsed nonempty attached Markdown, caches it, and separates it from highlighter count", async () => {
    const f = fixture(); await f.host.refresh(); await settle();
    vi.mocked(f.service.queryBook!).mockImplementation(async (_id, context) => okResult(context.operationId, { ...projection(), entries: [
      { annotationId: "highlight-1", state: "consistent", entryHash: `sha256:${"c".repeat(64)}`, noteMarkdown: "Actual note" },
      { annotationId: "highlight-2", state: "consistent", entryHash: `sha256:${"d".repeat(64)}`, noteMarkdown: "  \n " },
      { annotationId: "deleted", state: "tombstoned" },
    ] }));
    f.host.ensureNotes([id, id]); await settle();
    expect(f.service.queryBook).toHaveBeenCalledWith(id, expect.objectContaining({ bookId: id }), "summary");
    expect(f.host.getSnapshot().books[0].notes).toEqual({ status: "ready", value: { highlights: 2, withNotes: 1 } });
    f.host.ensureNotes([id]); await settle(); expect(f.service.queryBook).toHaveBeenCalledTimes(1);
    f.host.ensureNotes([id], true); await settle(); expect(f.service.queryBook).toHaveBeenCalledTimes(2);
  });
  it("reuses a freshly loaded reader summary for the same exact BookNotes notification", async () => {
    const f = fixture(); await f.host.refresh(); await settle();
    f.host.ensureNotes([id]); await settle();
    const receive = vi.mocked(f.service.subscribeBook!).mock.calls[0]![1];
    f.documents[0] = { ...book(), revision: 2 };
    const offered = projection(f.documents[0]);
    offered.entries = [{ annotationId: "highlight-1", state: "consistent", entryHash: `sha256:${"c".repeat(64)}`, noteMarkdown: "New note" }];
    receive({ bookId: id, payload: { kind: "refreshed", coverage: offered.coverage! } });
    f.host.acceptReaderNoteSummary(offered);
    f.host.ensureNotes([id]); await settle();
    expect(f.service.queryBook).toHaveBeenCalledOnce();
    expect(f.host.getSnapshot().books[0].notes).toEqual({ status: "ready", value: { highlights: 1, withNotes: 1 } });
    expect(f.host.getBookDocument(id)).toEqual(f.documents[0]);
    receive({ bookId: id, payload: { kind: "refreshed" } });
    f.host.acceptReaderNoteSummary(offered);
    f.host.ensureNotes([id]); await settle();
    expect(f.service.queryBook).toHaveBeenCalledTimes(2);
    expect(f.host.getSnapshot().books[0].notes).toEqual({ status: "ready", value: { highlights: 0, withNotes: 0 } });
  });
  it.each(["unknown", "different-note", "different-workspace", "explicit-refresh", "later-book", "other-book", "changed-source", "in-flight"] as const)(
    "queries canonical notes when the reader coverage cannot settle %s", async variant => {
      const f = fixture(); await f.host.refresh(); await settle();
      f.host.ensureNotes([id]); await settle();
      const receive = vi.mocked(f.service.subscribeBook!).mock.calls[0]![1];
      f.documents[0] = { ...book(), revision: 2 };
      const offered = projection(f.documents[0]);
      receive({ bookId: id, payload: { kind: "refreshed", coverage: offered.coverage! } });
      if (variant === "unknown") receive({ bookId: id, payload: { kind: "diagnostic", code: "failed" } });
      if (variant === "different-note") receive({ bookId: id, payload: {
        kind: "refreshed", coverage: { ...offered.coverage!, noteHash: `sha256:${"f".repeat(64)}` },
      } });
      if (variant === "different-workspace") offered.coverage!.workspaceId = "other-workspace";
      if (variant === "other-book") offered.book = book("other-book");
      if (variant === "changed-source") offered.book = { ...offered.book, source: { path: book().source.path, byteSize: 100, sha256: "b".repeat(64) } };
      if (variant === "explicit-refresh") await f.host.refreshBook(id);
      if (variant === "later-book") {
        f.documents[0] = { ...book(), revision: 2, metadata: { ...book().metadata, title: "External edit" } };
        await settle();
      }
      if (variant === "in-flight") f.host.ensureNotes([id]);
      f.host.acceptReaderNoteSummary(offered);
      f.host.ensureNotes([id]); await settle();
      expect(f.service.queryBook).toHaveBeenCalledTimes(2);
      expect(f.host.getSnapshot().books[0].notes).toEqual({ status: "ready", value: { highlights: 0, withNotes: 0 } });
    },
  );
  it("publishes a verified empty Markdown projection as a known zero-note state", async () => {
    const f = fixture(); await f.host.refresh(); await settle();
    f.host.ensureNotes([id]); await settle();
    expect(f.host.getSnapshot().books[0].notes).toEqual({ status: "ready", value: { highlights: 0, withNotes: 0 } });
    expect(f.service.queryBook).toHaveBeenCalledOnce();
  });
  it("does not report a missing/ambiguous Markdown projection as zero notes", async () => {
    const f = fixture(); await f.host.refresh(); await settle();
    vi.mocked(f.service.queryBook!).mockImplementation(async (_id, context) => okResult(context.operationId, { ...projection(), entries: [{ annotationId: "ambiguous", state: "duplicate" }] }));
    f.host.ensureNotes([id]); await settle(); expect(f.host.getSnapshot().books[0].notes.status).toBe("error");
    f.host.ensureNotes([id]); await settle(); expect(f.service.queryBook).toHaveBeenCalledTimes(1); // no hot retry loop
  });
  it("does not optimistically change marks, and pins retries to the displayed document and desired value", async () => {
    const f = fixture(); await f.host.refresh(); await settle();
    const wanted = f.host.getMarkActions(id, text)[0];
    vi.mocked(f.service.setLibraryMark!).mockImplementationOnce(async (_request, context) => errorResult(context.operationId, createDomainError("conflict")));
    await expect(wanted.run!()).rejects.toThrow("conflict");
    expect(f.host.getSnapshot().books[0].intent).toEqual({ status: "ready", value: { wanted: false, completed: false } });
    await wanted.run!();
    expect(f.service.setLibraryMark).toHaveBeenLastCalledWith(expect.objectContaining({ bookId: id, mark: "want-to-read", value: true, expectedRevision: 1, expectedDocument: book() }), expect.anything());
    expect(f.host.getSnapshot().books[0].intent).toMatchObject({ status: "ready", value: { wanted: true, completed: false } });
    expect(f.service.loadReadingState).toHaveBeenCalledTimes(1);
  });
  it("never exposes a retained action's private book to returned values or service calls", async () => {
    const f = fixture();
    enableRemoval(f);
    await f.host.refresh(); await settle();
    const mark = f.host.getMarkActions(id, text)[0];
    const removal = f.host.getRemovalAction(id)!;
    const returned = f.host.getBookDocument(id)!;
    returned.metadata.title = "Changed outside";
    vi.mocked(f.service.setLibraryMark!).mockImplementationOnce(async (request, context) => {
      expect(request.expectedDocument).toEqual(book());
      (request.expectedDocument as BookDocumentV3).metadata.title = "Changed in service";
      return errorResult(context.operationId, createDomainError("conflict"));
    });
    await expect(mark.run!()).rejects.toThrow("conflict");
    expect(f.host.getBookDocument(id)).toEqual(book());
    await removal.run();
    expect(f.service.setLibraryRemoval).toHaveBeenCalledWith(expect.objectContaining({ expectedDocument: book() }), expect.anything());
  });
  it.each(["missing", "unknown"] as const)("does not offer put-back when the original source is %s, while normal removal stays available", async sourceState => {
    const removed = { ...book(), libraryMetadata: { removedFromLibraryAt: timestamp } };
    const f = fixture({}, [removed]); enableRemoval(f);
    if (sourceState === "missing") f.sourceExists.mockResolvedValue(false);
    await f.host.refresh(); await settle();
    if (sourceState === "unknown") {
      vi.mocked(f.service.loadBook).mockImplementationOnce(async (_id, context) => errorResult<JsonObject>(context.operationId, createDomainError("failed")));
      await f.host.refreshBook(id); await settle();
    }
    expect(f.host.getSnapshot().books[0].source.status).toBe(sourceState === "missing" ? "ready" : "unknown");
    if (sourceState === "missing") expect(f.host.getSnapshot().books[0].source).toEqual({ status: "ready", value: "missing" });
    expect(f.host.getRemovalAction(id)).toBeUndefined();

    const active = fixture({ sourceExists: async () => false }); enableRemoval(active);
    await active.host.refresh(); await settle();
    expect(active.host.getSnapshot().books[0].source).toEqual({ status: "ready", value: "missing" });
    expect(active.host.getRemovalAction(id)?.removed).toBe(false);
    await active.host.getRemovalAction(id)!.run();
    expect(active.service.setLibraryRemoval).toHaveBeenCalledWith(expect.objectContaining({ removed: true }), expect.anything());
  });

  it("projects a removed summary on the very first publish, then restores only from the verified hydrated Book", async () => {
    const removed = { ...book(), libraryMetadata: { removedFromLibraryAt: timestamp, completedAt: timestamp } };
    const f = fixture({}, [removed]), set = enableRemoval(f);
    let hydrate!: () => void;
    vi.mocked(f.service.loadBook).mockImplementationOnce((_id, context) => new Promise(resolve => {
      hydrate = () => resolve(okResult(context.operationId, removed));
    }));
    await f.host.refresh(); await settle();
    expect(f.onSnapshot.mock.lastCall?.[0].books[0].libraryMembership).toEqual({ status: "ready", value: "removed" });
    expect(f.host.getRemovalAction(id)).toBeUndefined();
    hydrate(); await settle();
    const action = f.host.getRemovalAction(id)!;
    expect(action.removed).toBe(true);
    expect(await action.run()).toEqual({});
    expect(set).toHaveBeenCalledWith({ workspaceId: workspaceKey, bookId: id, removed: false, expectedDocument: removed }, expect.objectContaining({ bookId: id }));
    expect(f.host.getSnapshot().books[0]).toMatchObject({ libraryMembership: { status: "ready", value: "active" }, intent: { value: { completed: true } } });
    expect(f.host.getBookDocument(id)?.libraryMetadata).toEqual({ completedAt: timestamp });
  });
  it("waits for verified removal, fences stale hydration, and pins Undo to that exact removal", async () => {
    const f = fixture(), set = enableRemoval(f); await f.host.refresh(); await settle();
    let hydrate!: () => void, commit!: () => void;
    vi.mocked(f.service.loadBook).mockImplementationOnce((_id, context) => new Promise(resolve => {
      hydrate = () => resolve(okResult(context.operationId, book()));
    }));
    const pendingHydration = f.host.refreshBook(id);
    const actualSet = set.getMockImplementation()!;
    set.mockImplementationOnce((request, context) => new Promise(resolve => {
      commit = () => { void actualSet(request, context).then(resolve); };
    }));
    const pendingRemoval = f.host.getRemovalAction(id)!.run();
    expect(f.host.getSnapshot().books[0].libraryMembership).toEqual({ status: "ready", value: "active" });
    commit(); const { undo } = await pendingRemoval;
    const committed = f.host.getBookDocument(id)!;
    hydrate(); await pendingHydration; await settle();
    expect(f.host.getSnapshot().books[0].libraryMembership).toEqual({ status: "ready", value: "removed" });
    await f.host.getRemovalAction(id)!.run();
    await f.host.getRemovalAction(id)!.run();
    await expect(undo!()).rejects.toThrow("conflict");
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ removed: false, expectedDocument: committed }), expect.anything());
    expect(f.host.getSnapshot().books[0].libraryMembership).toEqual({ status: "ready", value: "removed" });
  });
  it("revokes membership and every old write closure after an unknown write until a formal reread", async () => {
    const f = fixture(), set = enableRemoval(f); await f.host.refresh(); await settle();
    const { undo } = await f.host.getRemovalAction(id)!.run();
    const staleRestore = f.host.getRemovalAction(id)!, staleMark = f.host.getMarkActions(id, text)[0];
    const committed = f.host.getBookDocument(id)!;
    let failRead!: () => void;
    vi.mocked(f.service.loadBook).mockImplementationOnce((_id, context) => new Promise(resolve => {
      failRead = () => resolve(errorResult(context.operationId, createDomainError("failed", { message: "controlled reread failure" })));
    }));
    set.mockImplementationOnce(async (_request, context) => errorResult(context.operationId, createDomainError("partial")));
    await expect(undo!()).rejects.toThrow("partial"); await settle();
    expect(f.onSnapshot.mock.lastCall?.[0].books[0].libraryMembership).toEqual({ status: "unknown" });
    expect(f.host.getBookDocument(id)).toBeUndefined(); expect(f.host.getRemovalAction(id)).toBeUndefined();
    expect(f.host.getMarkActions(id, text)).toEqual([]);
    // Even a successful notes projection is not a canonical Book reread.
    f.host.ensureNotes([id]); await settle();
    expect(f.host.getSnapshot().books[0].libraryMembership).toEqual({ status: "unknown" });
    expect(f.host.getBookDocument(id)).toBeUndefined();
    failRead(); await settle();
    expect(f.host.getSnapshot().books[0].libraryMembership).toEqual({ status: "error", message: "controlled reread failure" });
    await expect(staleRestore.run()).rejects.toThrow("unavailable");
    expect(set).toHaveBeenCalledTimes(2);
    await f.host.refreshBook(id);
    expect(f.host.getBookDocument(id)).toEqual(committed);
    expect(f.host.getSnapshot().books[0].libraryMembership).toEqual({ status: "ready", value: "removed" });
    await expect(undo!()).rejects.toThrow("unavailable");
    await expect(staleRestore.run()).rejects.toThrow("unavailable");
    await expect(staleMark.run!()).rejects.toThrow("unavailable");
    expect(set).toHaveBeenCalledTimes(2); expect(f.service.setLibraryMark).not.toHaveBeenCalled();
    expect(await f.host.getRemovalAction(id)!.run()).toEqual({});
    expect(f.host.getSnapshot().books[0].libraryMembership).toEqual({ status: "ready", value: "active" });
  });
  it("rejects an Undo held by a retired workspace owner without calling the service", async () => {
    const f = fixture(), set = enableRemoval(f); await f.host.refresh(); await settle();
    const { undo } = await f.host.getRemovalAction(id)!.run();
    f.stale();
    expect(f.host.getRemovalAction(id)).toBeUndefined();
    await expect(undo!()).rejects.toThrow("unavailable");
    expect(set).toHaveBeenCalledOnce();
  });
  it("only opens a fresh verified note binding in this workspace", async () => {
    const f = fixture(); await f.host.refresh(); await settle(); expect(await f.host.getNotePath(id)).toBe(`ob-ebook/notes/${id}.md`);
    vi.mocked(f.service.queryBook!).mockImplementation(async (_id, context) => okResult(context.operationId, { ...projection(), coverage: { ...projection().coverage!, workspaceId: "other-workspace" } }));
    await expect(f.host.getNotePath(id)).rejects.toThrow("verified Markdown");
  });
  it("only dispatches the current reads in a burst of refreshes for the same Book", async () => {
    const f = fixture();
    await f.host.refresh(); await settle();
    vi.mocked(f.service.loadBook).mockClear(); vi.mocked(f.service.loadReadingState).mockClear();
    await Promise.all(Array.from({ length: 8 }, () => f.host.refreshBook(id)));
    expect(f.service.loadBook).toHaveBeenCalledTimes(1);
    expect(f.service.loadReadingState).toHaveBeenCalledTimes(1);
    await f.host.refreshBook(id);
    expect(f.service.loadBook).toHaveBeenCalledTimes(2);
    expect(f.service.loadReadingState).toHaveBeenCalledTimes(2);
    expect(f.host.getSnapshot().books[0].reading.status).toBe("ready");
  });
  it("bounds metadata and Markdown queues independently and does not scan all notes by default", async () => {
    const documents = Array.from({ length: 12 }, (_, index) => book(index ? `opaque-${index}` : id)), f = fixture({}, documents);
    const release: Array<() => void> = [];
    vi.mocked(f.service.loadBook).mockImplementation((bookId, context) => new Promise(resolve => { release.push(() => resolve(okResult(context.operationId, documents.find(document => document.bookId === bookId)!))); }));
    await f.host.refresh(); await settle(); expect(f.service.loadBook).toHaveBeenCalledTimes(4); expect(f.service.queryBook).not.toHaveBeenCalled();
    release.splice(0).forEach(done => done()); await settle(); expect(f.service.loadBook).toHaveBeenCalledTimes(8);
    release.splice(0).forEach(done => done()); await settle(); release.splice(0).forEach(done => done()); await settle();
    const finish: Array<() => void> = [];
    vi.mocked(f.service.queryBook!).mockImplementation((bookId, context) => new Promise(resolve => { finish.push(() => resolve(okResult(context.operationId, projection(documents.find(document => document.bookId === bookId)!)))); }));
    f.host.ensureNotes(documents.map(document => document.bookId)); await settle(); expect(f.service.queryBook).toHaveBeenCalledTimes(3);
    finish.splice(0).forEach(done => done()); await settle(); expect(f.service.queryBook).toHaveBeenCalledTimes(6);
  });
  it("disposes subscriptions and refuses stale list, notes and mark callbacks", async () => {
    const f = fixture(); await f.host.refresh(); await settle(); expect(f.service.subscribeBook).not.toHaveBeenCalled();
    f.host.ensureNotes([id]); await settle(); expect(f.service.subscribeBook).toHaveBeenCalledOnce();
    const before = f.onSnapshot.mock.calls.length; f.controller.abort(); vi.advanceTimersByTime(50);
    expect(f.unsub).toHaveBeenCalledOnce(); expect(f.onSnapshot).toHaveBeenCalledTimes(before);
    expect(await f.host.refresh()).toBe(false); expect(f.host.getMarkActions(id, text)).toEqual([]);
  });
  it("keeps the ready shelf visible and discards an in-flight passive result after its owner changes", async () => {
    const f = fixture(); await f.host.refresh(); await settle(); vi.advanceTimersByTime(20);
    f.onSnapshot.mockClear();
    const registry = f.service.listBooks;
    let complete!: () => void, current = true;
    const held = new Promise<void>(resolve => { complete = resolve; });
    vi.mocked(registry).mockImplementationOnce(async context => {
      await held;
      return okResult(context.operationId, [{ bookId: "new-book", metadata: book("new-book").metadata }]);
    });
    try {
      const pending = f.host.refresh({ changedBookIds: new Set(["new-book"]), isCurrent: () => current });
      expect(f.host.getSnapshot()).toMatchObject({ status: "ready", books: [{ bookId: id }] });
      current = false; complete(); await expect(pending).resolves.toBe(false);
      expect(f.onSnapshot).not.toHaveBeenCalled(); expect(f.host.getSnapshot().books.map(row => row.bookId)).toEqual([id]);
    } finally { complete(); }
  });
  it("merges affected existing IDs if a newer passive read supersedes an older one", async () => {
    const second = "second-book", third = "third-book", f = fixture({}, [book(), book(second), book(third)]);
    await f.host.refresh(); await settle(); vi.mocked(f.service.loadBook).mockClear();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.service.listBooks).mockImplementationOnce(async context => { await held; return okResult(context.operationId, []); });
    try {
      const older = f.host.refresh({ changedBookIds: new Set([id]), isCurrent: () => true });
      await expect(f.host.refresh({ changedBookIds: new Set([second]), isCurrent: () => true })).resolves.toBe(true);
      await settle(); expect(vi.mocked(f.service.loadBook).mock.calls.map(([bookId]) => bookId)).toEqual([id, second]);
      release(); await expect(older).resolves.toBe(false);
      expect(f.host.getSnapshot().books.map(row => row.bookId)).toEqual([id, second, third]);
    } finally { release(); }
  });
  it("stores view/sort in real host local KV, isolated by workspace, not shared settings", () => {
    const values = new Map<string, unknown>(), storage = { loadLocalStorage: (key: string) => values.get(key), saveLocalStorage: (key: string, value: unknown) => { values.set(key, value); } };
    expect(loadHomeLibraryPreferences(storage, workspaceKey)).toEqual({ mode: "list", sort: "recent" });
    saveHomeLibraryPreferences(storage, workspaceKey, { mode: "grid", sort: "title" });
    expect(loadHomeLibraryPreferences(storage, workspaceKey)).toEqual({ mode: "grid", sort: "title" });
    expect(loadHomeLibraryPreferences(storage, "another-workspace")).toEqual({ mode: "list", sort: "recent" });
    expect(values.has(homeLibraryPreferencesKey(workspaceKey))).toBe(true);
  });

  it("does not mask failures of available local KV or migrate a session preference into it", () => {
    const app = {};
    saveHomeLibraryPreferences(app, workspaceKey, { mode: "grid", sort: "title" });
    const save = vi.fn(() => { throw new Error("write failed"); });
    Object.assign(app, { loadLocalStorage: () => { throw new Error("read failed"); }, saveLocalStorage: save });
    expect(() => loadHomeLibraryPreferences(app, workspaceKey)).toThrow("read failed");
    expect(save).not.toHaveBeenCalled();
    expect(() => saveHomeLibraryPreferences(app, workspaceKey, { mode: "list", sort: "added" })).toThrow("write failed");
    Object.assign(app, { loadLocalStorage: () => ({ mode: "list", sort: "added" }) });
    expect(loadHomeLibraryPreferences(app, workspaceKey)).toEqual({ mode: "list", sort: "added" });
    expect(save).toHaveBeenCalledOnce();
  });

  it("keeps view/sort session-only per App and workspace when the local KV pair is incomplete", () => {
    const load = vi.fn(), save = vi.fn();
    for (const app of [{}, { loadLocalStorage: load }, { saveLocalStorage: save }]) {
      expect(loadHomeLibraryPreferences(app, workspaceKey)).toEqual({ mode: "list", sort: "recent" });
      const prefs = { mode: "grid", sort: "title" } as const;
      saveHomeLibraryPreferences(app, workspaceKey, prefs);
      const first = loadHomeLibraryPreferences(app, workspaceKey);
      expect(first).toEqual(prefs);
      expect(loadHomeLibraryPreferences(app, workspaceKey)).not.toBe(first);
      expect(loadHomeLibraryPreferences(app, "other")).toEqual({ mode: "list", sort: "recent" });
      expect(loadHomeLibraryPreferences({}, workspaceKey)).toEqual({ mode: "list", sort: "recent" });
    }
    expect(load).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
  });

  it("publishes a verified late membership receipt without reviving the retired shelf", async () => {
    const onMembershipCommitted = vi.fn();
    const f = fixture({ onMembershipCommitted }), set = enableRemoval(f);
    await f.host.refresh(); await settle();
    const write = set.getMockImplementation()!;
    let finish!: () => void;
    set.mockImplementationOnce(async (request, context) => {
      const receipt = await write(request, context);
      await new Promise<void>(resolve => { finish = resolve; });
      return receipt;
    });

    const action = f.host.getRemovalAction(id)!;
    const pending = action.run();
    await settle();
    expect(set).toHaveBeenCalledOnce();
    expect(f.documents[0].libraryMetadata?.removedFromLibraryAt).toBe(timestamp);
    expect(onMembershipCommitted).not.toHaveBeenCalled();
    f.controller.abort();
    expect(onMembershipCommitted).not.toHaveBeenCalled();
    const published = f.onSnapshot.mock.calls.length;
    const rejection = expect(pending).rejects.toThrow("Library view is no longer current");
    finish(); await rejection;

    expect(onMembershipCommitted).toHaveBeenCalledExactlyOnceWith(id);
    await vi.advanceTimersByTimeAsync(50);
    expect(f.onSnapshot).toHaveBeenCalledTimes(published);
    expect(f.host.getSnapshot().books).toEqual([]);
    expect(set).toHaveBeenCalledOnce();
  });
});

function productLibrary(service: HomeLibraryHostOptions["service"], enabled = true, shared?: { app: any; plugin: any }) {
  function decorate<T extends HTMLElement>(element: T): T {
    element.addClass = (...values: string[]) => element.classList.add(...values);
    element.removeClass = (...values: string[]) => element.classList.remove(...values);
    element.empty = () => element.replaceChildren(); element.setText = (value: string) => { element.textContent = value; };
    element.createEl = <K extends keyof HTMLElementTagNameMap>(tag: K, options?: string | DomElementInfo, callback?: (node: HTMLElementTagNameMap[K]) => void): HTMLElementTagNameMap[K] => {
      const settings = typeof options === "string" ? { cls: options } : options || {};
      const child = decorate(document.createElement(tag)); if (settings.cls) child.className = Array.isArray(settings.cls) ? settings.cls.join(" ") : settings.cls;
      if (typeof settings.text === "string") child.textContent = settings.text;
      else if (settings.text) child.append(settings.text);
      for (const [key, value] of Object.entries(settings.attr || {})) child.setAttribute(key, String(value));
      element.append(child); callback?.(child); return child;
    };
    element.createDiv = (options, callback) => element.createEl("div", options, callback);
    element.createSpan = (options, callback) => element.createEl("span", options, callback);
    return element;
  }
  const container = decorate(document.createElement("div")), content = decorate(document.createElement("div")); container.append(content); document.body.append(container);
  const app: any = shared?.app ?? { vault: { adapter: { exists: vi.fn(async () => true) } }, plugins: { plugins: {} }, workspace: { layoutReady: true },
    loadLocalStorage: vi.fn(() => null), saveLocalStorage: vi.fn() };
  const plugin: any = shared?.plugin ?? { app, settings: { v3DataEnabled: true }, _v3WorkspaceId: workspaceKey, _v3ExpectedWorkspaceId: workspaceKey,
    _v3RuntimeState: { enabled, reason: enabled ? undefined : "workspace-uninitialized", application: { readerDataService: service, publicationService: { readCover: vi.fn() } } },
    openReaderForBook: vi.fn(), _openV3BackupRestoreDialog: vi.fn(), _retryV3WorkspaceInitialization: vi.fn() };
  if (!shared) plugin._mountV3InitializationUi = (parent: HTMLElement, current: () => boolean,
    options: { openBackupRestore?: (returnFocus?: HTMLElement) => void } = {}) => mountInitializationUi(parent, {
    isCurrent: current, vaultName: "Disposable Vault", inspect: async root => ({ kind: "empty", root }),
    create: vi.fn(async () => ({ associationCommitted: true, runtimeReady: true })), associate: vi.fn(async () => ({ associationCommitted: false, runtimeReady: false })), chooseFolder: vi.fn(async () => null),
    openBackup: returnFocus => options.openBackupRestore?.(returnFocus), inspectOriginal: vi.fn(), ready: vi.fn(async () => undefined), showRemaining: vi.fn(async () => undefined),
  });
  app.plugins.plugins["glosstrail"] = plugin;
  const leaf = { app, containerEl: container, contentEl: content };
  class ItemView { app = app; containerEl = container; contentEl = content; constructor(public leaf: any) {} }
  const libraryAst = parseRuntimeSourceFile(mainSource);
  const libraryMethodsStart = v3LibrarySource.indexOf("const v3LibraryMethods =");
  const libraryViewStart = v3LibraryViewSource.indexOf("function makeEl(");
  const libraryCode = [
    ...["configurationBlocksData", "initializationUiAvailable", "readablePluginConfiguration", "configuredV3DataEnabled", "captureG2LibraryRefresh", "createG2LibraryImportChanges"]
      .map(name => extractRuntimeFunction(libraryAst, name)),
    v3LibrarySource.slice(libraryMethodsStart),
    v3LibraryViewSource.slice(libraryViewStart),
  ].join("\n");
  const surfaces = createLibrarySurfaceHostFixture(content);
  cleanups.push(() => surfaces.dispose());
  const create = new Function("createEl", "bindBookDrop", "Platform", "createLibrarySurfaceHost", "setHomeLibraryIcon", "addIcon", "ItemView", "LIBRARY_VIEW_TYPE", "createHomeLibraryUi", "createHomeLibraryHost", "loadHomeLibraryPreferences", "saveHomeLibraryPreferences",
    "uiText", "getIntlLocale", "setIcon", "renderSvgIcon", "subscribeUiLocale", "g2Context", "appendV3WorkspaceRecoveryActions", "isMobileHost", "createWorkspacePaths",
    `${libraryCode};return V3LibraryView;`);
  const View = create(createEl, bindBookDrop, { isIosApp:false }, () => surfaces.surfaceHost, setHomeLibraryIcon, addSdkIcon, ItemView, "ob-ebook-library", createHomeLibraryUi, createHomeLibraryHost, loadHomeLibraryPreferences, saveHomeLibraryPreferences,
    (value: string, ...args: unknown[]) => args.reduce<string>((out, arg, index) => out.replace(`{${index}}`, String(arg)), value), () => "en",
    setSdkIcon, () => undefined, () => () => undefined,
    (operationId: string, signal: AbortSignal) => ({ operationId, signal, generation: 0 }), () => undefined, () => false, createWorkspacePaths);
  const view = new View(leaf, plugin); cleanups.push(() => { view.onClose(); container.remove(); });
  return { view, plugin, app, container, content, surfaces };
}

describe("LibraryView production connection contract", () => {
  it("executes the real production class against disposable service/DOM ports", async () => {
    const f = fixture(), product = productLibrary(f.service); await product.view.onOpen(); await settle(); vi.advanceTimersByTime(20); await settle();
    expect(product.content.querySelector(".obe-home-library-home-page")).not.toBeNull();
    expect(product.view._g2HomeHost.getSnapshot().books).toHaveLength(1);
    expect(product.view._g2CoverState.cards.size).toBeGreaterThanOrEqual(2); // stack + real home shelf, same bookId
    product.view._g2HomeUi.showLibrary(); expect(product.content.querySelector(".obe-home-library-library-page")).not.toBeNull();
    expect(product.view._g2HomeUi.element.querySelector("input")).not.toBe(document.activeElement);
    const importClick = vi.spyOn(product.view._g2FileInput, "click");
    product.content.querySelector<HTMLButtonElement>('[data-focus="library-actions"]')!.click();
    const deviceImport = Array.from(product.surfaces.scope.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(item => item.textContent === "Import books");
    expect(deviceImport).toBeDefined(); deviceImport!.click(); await settle(); expect(importClick).toHaveBeenCalledOnce();
    (product.content.querySelector('[data-action="read"]') as HTMLButtonElement).click(); await settle();
    expect(product.plugin.openReaderForBook).toHaveBeenCalledWith(id, null, expect.objectContaining({ view: product.view, focus: product.view._g2ReturnFocus }));
    expect(product.view._g2ReturnFocus.isConnected).toBe(true); product.view._g2ReturnFocus.focus();
    expect(product.view._g2HomeUi.captureSession().route).toBe("library");
  });
  it("shows the validated ReadingState percentage through the production host-to-list projection", async () => {
    const f = fixture();
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_id, context) => okResult(context.operationId, { ...state(), resume: resume(0.425) }));
    const product = productLibrary(f.service); await product.view.onOpen(); await settle(); vi.advanceTimersByTime(20); await settle();
    product.view._g2HomeUi.showLibrary();
    expect(product.content.querySelector(".obe-home-library-list-row .obe-home-library-book-progress")?.textContent).toBe("42%");
    expect(product.content.textContent).not.toContain("Position saved");
  });
  it("withholds the cold Home category until reading state settles and keeps the warm grouping and scroll", async () => {
    const f = fixture();
    let finishReading!: () => void;
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_bookId, context) => okResult(context.operationId, { ...state(), resume: resume(0.03) }));
    vi.mocked(f.service.loadReadingState).mockImplementationOnce((_bookId, context) => new Promise(resolve => {
      finishReading = () => resolve(okResult(context.operationId, { ...state(), resume: resume(0.03) }));
    }));
    const product = productLibrary(f.service); await product.view.onOpen(); await settle(); vi.advanceTimersByTime(20); await settle();
    const ui = product.view._g2HomeUi;
    expect(product.content.querySelector<HTMLButtonElement>('[data-focus="library-entry"]')?.disabled).toBe(false);
    expect(product.content.querySelector('[role="status"].obe-home-library-visually-hidden')?.textContent).toBe("Library is still being checked");
    expect(product.content.querySelector(".obe-home-library-section")).toBeNull();
    expect(product.content.textContent).not.toContain("Recently added");
    expect(product.content.textContent).not.toContain("3%");

    finishReading(); await settle(); vi.advanceTimersByTime(20); await settle();
    expect(product.content.textContent).toContain("Continue reading");
    expect(product.content.querySelector('.obe-home-library-continue-card[data-book-id="123e4567-e89b-42d3-a456-426614174000"] .obe-home-library-book-progress')?.textContent).toBe("3%");
    ui.scrollElement.scrollTop = 37;
    product.content.querySelector<HTMLButtonElement>('.obe-home-library-continue-card[data-book-id="123e4567-e89b-42d3-a456-426614174000"] [data-action="read"]')!.click();
    await settle();
    expect(product.plugin.openReaderForBook).toHaveBeenCalledOnce();
    product.view._g2ReturnFocus.focus(); await settle(); vi.advanceTimersByTime(20); await settle();
    expect(ui.captureSession().route).toBe("home");
    expect(ui.scrollElement.scrollTop).toBe(37);
    expect(product.content.querySelector('.obe-home-library-continue-card[data-book-id="123e4567-e89b-42d3-a456-426614174000"] .obe-home-library-book-progress')?.textContent).toBe("3%");
    expect(product.content.textContent).not.toContain("Recently added");
  });
  it("keeps the same production LibraryView live across a ReadingState commit on Home and return to Library", async () => {
    const f = fixture();
    let notify: ((event: { bookId: string; revision: number }) => void) | undefined;
    const unsubscribe = vi.fn();
    f.service.subscribeReadingStateCommits = vi.fn((listener, context) => { notify = listener; return okResult(context.operationId, unsubscribe); });
    const product = productLibrary(f.service); await product.view.onOpen(); await settle(); vi.advanceTimersByTime(20); await settle();
    product.view._g2HomeUi.showLibrary();
    expect(product.content.querySelector(".obe-home-library-list-row .obe-home-library-book-progress")?.textContent).toBe("New");
    const host = product.view._g2HomeHost;
    product.view._g2HomeUi.showHome();
    // Visible cards request an initial note summary; state invalidation must not invalidate that cache.
    const noteQueries = vi.mocked(f.service.queryBook!).mock.calls.length;
    vi.mocked(f.service.loadReadingState).mockImplementation(async (_id, context) => okResult(context.operationId, { ...state(), revision: 1, resume: resume(1) }));
    notify!({ bookId: id, revision: 1 }); await settle(); vi.advanceTimersByTime(20); await settle();
    expect(product.content.querySelector(".obe-home-library-continue-card .obe-home-library-book-progress")?.textContent).toBe("100%");
    product.view._g2HomeUi.showLibrary();
    expect(product.view._g2HomeHost).toBe(host);
    expect(product.content.querySelector(".obe-home-library-list-row .obe-home-library-book-progress")?.textContent).toBe("100%");
    expect(f.service.queryBook).toHaveBeenCalledTimes(noteQueries); expect(f.service.setLibraryMark).not.toHaveBeenCalled();
    product.view.onClose(); expect(unsubscribe).toHaveBeenCalledOnce();
  });
  it("updates only a matching mounted leaf after verified put-back, removal and Undo without waiting for it", async () => {
    const anchorId = "wanted-anchor", f = fixture({}, [{ ...book(), libraryMetadata: { removedFromLibraryAt: timestamp } },
      { ...book(anchorId), libraryMetadata: { wantToReadAt: timestamp } }]), set = enableRemoval(f);
    const origin = productLibrary(f.service), peer = productLibrary(f.service, true, origin), other = productLibrary(f.service);
    origin.app.workspace.getLeavesOfType = () => [origin, peer, other].map(({ view }) => ({ view }));
    await Promise.all([origin.view.onOpen(), peer.view.onOpen(), other.view.onOpen()]); await settle(); vi.advanceTimersByTime(20);
    const host: HomeLibraryHost = origin.view._g2HomeHost, peerHost: HomeLibraryHost = peer.view._g2HomeHost;
    const ui = peer.view._g2HomeUi;
    ui.showLibrary({ status: "wanted" }); ui.restoreSession({ ...ui.captureSession(), query: "Book" }, false);
    const scroll: HTMLElement = ui.scrollElement; scroll.scrollTop = 43;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === scroll) return new DOMRect(0, 0, 300, 300);
      if (this.dataset.bookId === anchorId && scroll.contains(this)) return new DOMRect(0, 120 - scroll.scrollTop, 300, 35);
      return originalRect.call(this);
    });
    scroll.querySelector<HTMLButtonElement>(`[data-focus="read:${anchorId}"]`)!.focus();
    expect(ui.captureSession().library.anchor?.bookId).toBe(anchorId);
    const focus = document.createElement("input"); origin.content.append(focus); focus.focus();
    let releasePeer!: () => void;
    const held = new Promise<void>(resolve => { releasePeer = resolve; });
    const realPeerRefresh = peerHost.refreshBook.bind(peerHost);
    const refreshPeer = vi.spyOn(peerHost, "refreshBook").mockImplementationOnce(async bookId => { await held; await realPeerRefresh(bookId); });
    const refreshOther = vi.spyOn(other.view._g2HomeHost, "refreshBook");
    const membership = () => peerHost.getSnapshot().books[0].libraryMembership;
    const expectMembership = (value: string) => expect(membership()).toEqual({ status: "ready", value });
    try {
      await host.getRemovalAction(id)!.run();
      expectMembership("removed"); expect(refreshPeer).toHaveBeenCalledOnce();
      releasePeer(); await settle(); vi.advanceTimersByTime(20);
      expectMembership("active");
      const { undo } = await host.getRemovalAction(id)!.run(); await settle(); expectMembership("removed");
      await undo!(); await settle(); expectMembership("active");
      set.mockImplementationOnce(async (_request, context) => errorResult(context.operationId, createDomainError("conflict")));
      await expect(host.getRemovalAction(id)!.run()).rejects.toThrow("conflict"); await settle();
      expect(refreshPeer).toHaveBeenCalledTimes(3); expect(refreshOther).not.toHaveBeenCalled();
      vi.advanceTimersByTime(20);
      expect(peer.view._g2HomeUi).toBe(ui); expect(peer.view._g2HomeHost).toBe(peerHost);
      expect(ui.captureSession()).toMatchObject({ route: "library", query: "Book", status: "wanted",
        library: { top: 43, anchor: { bookId: anchorId, offset: 77 }, focus: `read:${anchorId}` } });
      expect(document.activeElement).toBe(focus);
    } finally { releasePeer(); }
  });
  it("keeps the real uninitialized-workspace create and restore actions reachable without claiming an empty library", async () => {
    const f = fixture(), product = productLibrary(f.service, false); await product.view.onOpen();
    const form = product.content.querySelector<HTMLElement>(".obe-initialization")!;
    expect(form).not.toBeNull(); expect(product.view._g2HomeUi.element.hidden).toBe(false);
    const home = form.closest<HTMLElement>(".obe-home-library-home-page")!;
    expect(home).not.toBeNull();
    const entry = home.querySelector<HTMLButtonElement>('[data-focus="library-entry"]')!;
    expect(entry.disabled).toBe(true); expect(entry.querySelector(".obe-home-library-count")).toBeNull();
    expect(entry.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(product.content.textContent).not.toContain("Start with your first book"); expect(product.view._g2HomeSnapshot.status).not.toBe("ready");
    await settle();
    form.querySelector<HTMLButtonElement>(".obe-initialization-prior-link")!.click();
    const restore = Array.from(form.querySelectorAll("button")).find(button => button.textContent === "Restore from backup")!;
    restore.click(); expect(product.plugin._openV3BackupRestoreDialog).toHaveBeenCalledOnce();
    expect(product.plugin._openV3BackupRestoreDialog).toHaveBeenCalledWith({ kind: "plugin-page", owner: product.view, ownerKind: "library", returnFocus: restore, initialWorkflow: "restore" });
  });
  it("mounts home in the existing leaf, keeps real import/recovery hooks, and never auto-focuses normal entry", () => {
    const library = `${v3LibraryViewSource}\n${v3LibrarySource}`;
    expect(library).toContain("createHomeLibraryUi({ root: this.contentEl"); expect(library).toContain("createHomeLibraryHost({ service, workspaceKey");
    expect(library).toContain("this._pickG2LibraryFiles()"); expect(library).toContain("this._importG2LibraryFiles(files)");
    expect(library).toContain("appendV3WorkspaceRecoveryActions(plugin, state, isCurrent,");
    expect(library).toContain('this.plugin._openV3BackupRestoreDialog({ kind: "plugin-page", owner: this, ownerKind: "library" })');
    expect(library).toContain("focus: this._g2ReturnFocus"); expect(library).toContain("this._g2HomeUi?.restoreSession(this._g2ReturnSession, true)");
    expect(library).not.toContain("autoFocus("); expect(library).not.toContain("erChoice(");
    expect(library).toContain('const card = { bookId, cover: element, placeholder, home: !!element.closest(".obe-home-library-home-page") }');
    expect(library).toContain('this._registerG2LibraryCover(card, state)');
    expect(library).toContain('state.cards.set(cover, card)');
    expect(library).toContain("onHomeCoverSurface: surface => this._setG2HomeCoverSurface(surface)");
    expect(library).toContain("state.cache.size > 32"); expect(library).toContain("state.active");
    expect(library).toContain("saveHomeLibraryPreferences(this.app, workspaceKey, value)");
  });
});
