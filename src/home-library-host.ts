import { workspacePaths } from "./data/v3-paths";
import { createDomainError, errorResult, isResult, isStableId, okResult, operationContextError, sameJsonValue, type OperationContext } from "./data/contracts";
import { isProjectionCoverageV1, sameProjectionCoverage, validateReaderBookProjection,
  type BookSnapshot, type ProjectionCoverageV1, type ReaderBookProjection, type ReaderDataService } from "./data/reader-data-contracts";
import { isUtcTimestamp, validateBookDocumentV3, validateReadingStateV3, type BookDocumentV3 } from "./data/v3-models";

import type { LibraryReadingMark } from "./data/library-reading-marks";
import type { HomeLibraryAction } from "./home-library-ui";
import { HOME_LIBRARY_DEFAULT_PREFERENCES, type HomeLibraryBook, type HomeLibraryIntent,
  type HomeLibraryPreferences, type HomeLibrarySnapshot, type HomeLibraryStatsSummary, type HomeLibraryValue } from "./home-library-model";

export interface HomeLibraryLocalStorage {
  loadLocalStorage?(key: string): unknown;
  saveLocalStorage?(key: string, data: unknown): void;
}
const librarySessionPreferences = new WeakMap<HomeLibraryLocalStorage, Map<string, HomeLibraryPreferences>>();

function libraryPreferenceStore(storage: HomeLibraryLocalStorage): storage is Required<HomeLibraryLocalStorage> {
  return typeof storage.loadLocalStorage === "function" && typeof storage.saveLocalStorage === "function";
}

export function homeLibraryPreferencesKey(workspaceKey: string): string {
  return `ob-ebook:home-library:v1:${encodeURIComponent(workspaceKey)}`;
}
export function loadHomeLibraryPreferences(storage: HomeLibraryLocalStorage, workspaceKey: string): HomeLibraryPreferences {
  const key = homeLibraryPreferencesKey(workspaceKey);
  const value = libraryPreferenceStore(storage) ? storage.loadLocalStorage(key) : librarySessionPreferences.get(storage)?.get(key);
  const candidate = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return { mode: candidate.mode === "grid" ? "grid" : "list",
    sort: candidate.sort === "added" || candidate.sort === "title" ? candidate.sort : HOME_LIBRARY_DEFAULT_PREFERENCES.sort };
}
export function saveHomeLibraryPreferences(storage: HomeLibraryLocalStorage, workspaceKey: string, value: HomeLibraryPreferences): void {
  const key = homeLibraryPreferencesKey(workspaceKey), preferences = { mode: value.mode, sort: value.sort };
  if (libraryPreferenceStore(storage)) {
    storage.saveLocalStorage(key, preferences);
    return;
  }
  let session = librarySessionPreferences.get(storage);
  if (!session) {
    session = new Map();
    librarySessionPreferences.set(storage, session);
  }
  session.set(key, preferences);
}

export interface HomeLibraryHostOptions {
  service: Pick<ReaderDataService, "workspaceRoot" | "listBooks" | "loadBook" | "loadReadingState" | "queryBook" | "setLibraryMark" | "setLibraryRemoval" | "subscribeBook" | "subscribeReadingStateCommits">;
  workspaceKey: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
  /** Exact validated registered path only. This port must not hash/read/parse the publication. */
  sourceExists: (path: string) => Promise<boolean>;
  /** Optional evidence for sharing a concurrent canonical read with a cover. */
  captureCoverBookWitness?: (bookId: string) => (() => boolean) | undefined;
  onSnapshot: (snapshot: HomeLibrarySnapshot) => void;
  /** A verified menu/Undo write is a data receipt even if the initiating leaf retired. */
  onMembershipCommitted?: (bookId: string) => void;
}
export interface HomeLibraryRemovalAction {
  /** Whether the observed row is already removed. run() performs the opposite transition. */
  removed: boolean;
  /** Only a successful removal creates a book/workspace/commit-bound Undo. */
  run(): Promise<{ undo?: () => Promise<void> }>;
}
export interface HomeLibraryHost {
  /** Commit invalidation preserves the existing shelf while reading the new registry. */
  refresh(change?: { changedBookIds: ReadonlySet<string>; isCurrent: () => boolean }): Promise<boolean>;
  refreshBook(bookId: string, isCurrent?: () => boolean): Promise<void>;
  ensureNotes(bookIds: readonly string[], force?: boolean): void;
  acceptReaderNoteSummary(projection: ReaderBookProjection): void;
  getSnapshot(): HomeLibrarySnapshot;
  getBookDocument(bookId: string): BookDocumentV3 | undefined;
  getCoverSource(bookId: string): Pick<BookDocumentV3["source"], "byteSize" | "sha256"> | undefined;
  loadBookForCover: ReaderDataService["loadBook"];
  getMarkActions(bookId: string, text: (key: string, ...args: unknown[]) => string): HomeLibraryAction[];
  getRemovalAction(bookId: string): HomeLibraryRemovalAction | undefined;
  /** Fresh verified Markdown binding, never a UI-provided path or a synthetic KA page. */
  getNotePath(bookId: string): Promise<string>;
  setStats(value: HomeLibraryValue<HomeLibraryStatsSummary> | undefined): void;
  dispose(): void;
}
const ready = <T>(value: T): HomeLibraryValue<T> => ({ status: "ready", value });
const failed = (error: unknown): HomeLibraryValue<never> => ({ status: "error", message: error instanceof Error ? error.message : String(error) });
function errorMessage(error: { code: string; message?: string }): string { return error.message || error.code; }
function intentOf(document: BookDocumentV3): HomeLibraryIntent {
  const wantedAt = document.libraryMetadata?.wantToReadAt, completedAt = document.libraryMetadata?.completedAt;
  return { wanted: typeof wantedAt === "string", completed: typeof completedAt === "string",
    ...(typeof wantedAt === "string" ? { wantedAt } : {}), ...(typeof completedAt === "string" ? { completedAt } : {}) };
}

/** Bounded transient projections over the existing application service, never a second persisted library. */
export function createHomeLibraryHost(options: HomeLibraryHostOptions): HomeLibraryHost {
  const timers = typeof window === "undefined" ? { setTimeout, clearTimeout } : window;
  const locationPaths = workspacePaths(options.service);
  const controller = new AbortController(), rows = new Map<string, HomeLibraryBook>(), documents = new Map<string, BookDocumentV3>();
  const noteVersions = new Map<string, number>(), subscriptions = new Map<string, () => void>();
  const summaryCoverage = new Map<string, ProjectionCoverageV1 | null>();
  const sharedSummaries = new Set<string>();
  const writeAuthorities = new WeakMap<HomeLibraryBook, object>(), uncertainRemovals = new Set<string>();
  const invalidatedBooks = new Set<string>();
  let disposed = false, listRevision = 0, sequence = 0, metadataActive = 0, notesActive = 0;
  let snapshot: HomeLibrarySnapshot = { workspaceKey: options.workspaceKey, status: "loading", books: [] };
  let emitTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeStateCommits: (() => void) | undefined;
  interface MetadataTask { id: string; token: object; done: () => void; isCurrent?: () => boolean }
  const metadataQueue: MetadataTask[] = [], metadataTokens = new Map<string, object>();
  interface PendingCoverBook {
    operationId: string;
    current: () => boolean;
    result: Promise<Awaited<ReturnType<ReaderDataService["loadBook"]>>>;
  }
  const pendingCoverBooks = new Map<string, PendingCoverBook>();
  const notesQueue: Array<{ id: string; token: object }> = [], notesTokens = new Map<string, object>();
  const current = () => !disposed && !controller.signal.aborted && !options.signal.aborted && options.isCurrent();
  const context = (operation: string, bookId?: string): OperationContext => ({ operationId: `home-library-${operation}-${++sequence}`,
    generation: listRevision, signal: controller.signal, ...(bookId ? { bookId } : {}) });
  function publish(immediate = false) {
    if (!current()) return;
    const emit = () => { emitTimer = undefined; if (current()) options.onSnapshot(structuredClone({ ...snapshot, books: Array.from(rows.values()) })); };
    if (immediate) { if (emitTimer !== undefined) timers.clearTimeout(emitTimer); emit(); }
    else if (emitTimer === undefined) emitTimer = timers.setTimeout(emit, 16);
  }
  function applyDocument(document: BookDocumentV3, canonicalRead = false) {
    const row = rows.get(document.bookId); if (!row || !canonicalRead && uncertainRemovals.has(document.bookId)) return;
    if (canonicalRead) uncertainRemovals.delete(document.bookId);
    if (!writeAuthorities.has(row)) writeAuthorities.set(row, {});
    const prior = documents.get(document.bookId);
    // Replace private snapshots as a whole. Action closures can retain the
    // version they observed; only copies ever cross the public/service boundary.
    documents.set(document.bookId, structuredClone(document));
    row.title = document.metadata.title; row.authors = [...document.metadata.authors]; row.addedAt = document.createdAt; row.intent = ready(intentOf(document));
    row.libraryMembership = ready(document.libraryMetadata?.removedFromLibraryAt === undefined ? "active" : "removed");
    const checkShared = sharedSummaries.delete(document.bookId);
    if (prior && (prior.revision !== document.revision || checkShared && !sameJsonValue(prior, document))) {
      noteVersions.delete(document.bookId);
      row.notes = { status: "unknown" };
    }
  }
  function observe(id: string) {
    if (subscriptions.has(id) || !options.service.subscribeBook) return;
    const result = options.service.subscribeBook(id, notification => {
      if (!current() || !rows.has(id)) return;
      const { coverage } = notification.payload;
      const exact = notification.bookId === id && notification.payload.kind === "refreshed"
        && isProjectionCoverageV1(coverage) && coverage.bookId === id && coverage.workspaceId === options.workspaceKey
        ? coverage : null;
      const queued = summaryCoverage.get(id);
      summaryCoverage.set(id, exact && (queued === undefined || sameProjectionCoverage(queued, exact)) ? { ...exact } : null);
      sharedSummaries.delete(id);
      noteVersions.delete(id); rows.get(id)!.notes = { status: "unknown" };
      void enqueueMetadata(id);
      if (notesTokens.has(id)) ensureNotes([id], true);
      publish();
    }, context("subscribe", id));
    if (result.ok) subscriptions.set(id, result.value);
  }
  async function hydrate(task: MetadataTask) {
    const owns = () => current() && rows.has(task.id) && metadataTokens.get(task.id) === task.token && (task.isCurrent?.() ?? true);
    if (!owns()) return;
    const row = rows.get(task.id)!;
    const readBook = Promise.resolve().then(() => {
      // A newer refresh can supersede this task before either read starts.
      if (!owns()) return;
      const request = context("book", task.id);
      const witness = options.captureCoverBookWitness?.(task.id);
      const result = options.service.loadBook(task.id, request);
      if (!witness) return result;
      const pending: PendingCoverBook = {
        operationId: request.operationId,
        current: () => owns() && request.generation === listRevision && witness(),
        result,
      };
      pendingCoverBooks.set(task.id, pending);
      return result.finally(() => {
        if (pendingCoverBooks.get(task.id) === pending) pendingCoverBooks.delete(task.id);
      });
    });
    const [book, state] = await Promise.all([
      readBook.catch(error => error as unknown),
      Promise.resolve().then(() => owns() ? options.service.loadReadingState(task.id, context("state", task.id)) : undefined)
        .catch(error => error as unknown),
    ]);
    if (!owns()) return;
    const bookFailed = (error: unknown) => {
      row.intent = failed(error); row.source = { status: "unknown" };
      if (uncertainRemovals.has(task.id)) row.libraryMembership = failed(error);
    };
    let sourcePath: string | undefined;
    if (book && typeof book === "object" && "ok" in book) {
      const result = book as Awaited<ReturnType<HomeLibraryHostOptions["service"]["loadBook"]>>;
      const checked = result.ok ? validateBookDocumentV3(result.value) : null;
      if (result.ok && checked?.ok && checked.value.bookId === task.id) {
        const previous = documents.get(task.id)?.source, next = checked.value.source;
        if (previous?.path !== next.path || previous.sha256 !== next.sha256) row.source = { status: "unknown" };
        applyDocument(checked.value, true);
        const path = locationPaths.v3VaultPath(next.path);
        if (typeof path === "string" && locationPaths.pattern(/^library\/[^/]+\.epub$/).test(path)) sourcePath = path;
        else row.source = failed("Registered source path is invalid");
      } else bookFailed(result.ok ? "Book metadata is invalid" : errorMessage(result.error));
    } else bookFailed(book);
    if (!owns()) return;
    if (state && typeof state === "object" && "ok" in state) {
      const result = state as Awaited<ReturnType<HomeLibraryHostOptions["service"]["loadReadingState"]>>;
      const checked = result.ok ? validateReadingStateV3(result.value) : null;
      if (result.ok && checked?.ok && checked.value.bookId === task.id) {
        const resume = checked.value.resume;
        row.reading = ready({ hasResume: Boolean(resume), hasHistory: Boolean(resume),
          ...(resume ? { lastReadAt: resume.updatedAt, ...(resume.progress === undefined ? {} : { progress: resume.progress }) } : {}) });
      } else row.reading = failed(result.ok ? "Reading state is invalid" : errorMessage(result.error));
    } else row.reading = failed(state);
    publish(); // Shelf classification does not depend on whether the registered EPUB is online.
    if (sourcePath) {
      try { const exists = await options.sourceExists(sourcePath); if (owns()) row.source = ready(exists ? "available" : "missing"); }
      catch (error) { if (owns()) row.source = failed(error); }
      if (owns()) publish();
    }
  }
  function drainMetadata() {
    while (current() && metadataActive < 4 && metadataQueue.length) {
      const task = metadataQueue.shift()!; metadataActive++;
      void hydrate(task).catch(error => {
        if (current() && metadataTokens.get(task.id) === task.token && rows.has(task.id) && (task.isCurrent?.() ?? true)) rows.get(task.id)!.intent = failed(error);
      }).finally(() => {
        metadataActive--; task.done();
        if (metadataTokens.get(task.id) === task.token) metadataTokens.delete(task.id);
        drainMetadata();
      });
    }
  }
  function enqueueMetadata(id: string, isCurrent?: () => boolean): Promise<void> {
    if (!current() || !rows.has(id) || isCurrent && !isCurrent()) return Promise.resolve();
    const token = {}; metadataTokens.set(id, token);
    return new Promise<void>(done => { metadataQueue.push({ id, token, done, isCurrent }); drainMetadata(); });
  }
  async function queryNotes(id: string, token: object) {
    const owns = () => current() && rows.has(id) && notesTokens.get(id) === token;
    if (!owns() || !options.service.queryBook) return;
    const result = await options.service.queryBook(id, context("notes", id), "summary");
    if (!owns()) return;
    const row = rows.get(id)!;
    summaryCoverage.delete(id);
    sharedSummaries.delete(id);
    if (!result.ok || validateReaderBookProjection(result.value) || result.value.book.bookId !== id) {
      row.notes = failed(result.ok ? "Notes projection is invalid" : errorMessage(result.error)); return;
    }
    const projection = result.value, checkedBook = validateBookDocumentV3(projection.book);
    if (!checkedBook.ok || checkedBook.value.bookId !== id) { row.notes = failed("Notes book identity is invalid"); return; }
    // subscribeBook initializes a Markdown watch in the real adapter. Subscribe only
    // to requested note summaries, never to every metadata row during registry hydration.
    observe(id);
    applyDocument(checkedBook.value);
    row.notes = noteSummary(projection);
    if (row.notes.status === "ready") noteVersions.set(id, checkedBook.value.revision);
  }
  function noteSummary(projection: ReaderBookProjection) {
    if (projection.markdownStatus !== "available") return failed("Book note is unavailable");
    let highlights = 0, withNotes = 0;
    for (const entry of projection.entries) {
      if (entry.state === "tombstoned") continue;
      if (entry.state !== "consistent" || !entry.entryHash) return failed("Some reading assets require inspection");
      highlights++;
      if (entry.noteMarkdown?.trim()) withNotes++;
    }
    return ready({ highlights, withNotes });
  }
  function drainNotes() {
    while (current() && notesActive < 3 && notesQueue.length) {
      const task = notesQueue.shift()!; notesActive++;
      void queryNotes(task.id, task.token).catch(error => {
        if (current() && notesTokens.get(task.id) === task.token && rows.has(task.id)) rows.get(task.id)!.notes = failed(error);
      }).finally(() => {
        notesActive--; if (notesTokens.get(task.id) === task.token) notesTokens.delete(task.id);
        publish(); drainNotes();
      });
    }
  }
  function ensureNotes(ids: readonly string[], force = false) {
    if (!current() || !options.service.queryBook) return;
    for (const id of new Set(ids)) {
      const row = rows.get(id); if (!row) continue;
      const revision = documents.get(id)?.revision;
      if (!force && (notesTokens.has(id) || row.notes.status === "error" || revision !== undefined && noteVersions.get(id) === revision)) continue;
      summaryCoverage.delete(id);
      const token = {}; notesTokens.set(id, token); row.notes = { status: "loading" }; notesQueue.push({ id, token });
    }
    drainNotes();
  }
  const ownsWrite = (row: HomeLibraryBook, authority: object) => current() && rows.get(row.bookId) === row && writeAuthorities.get(row) === authority;
  async function setMark(row: HomeLibraryBook, authority: object, document: BookDocumentV3, mark: LibraryReadingMark, value: boolean) {
    if (!ownsWrite(row, authority) || !options.service.setLibraryMark) throw new Error("Library mark action is unavailable");
    const result = await options.service.setLibraryMark({ bookId: document.bookId, mark, value, expectedRevision: document.revision,
      expectedDocument: structuredClone(document) }, context("mark", document.bookId));
    if (!ownsWrite(row, authority)) return;
    if (!result.ok) throw new Error(errorMessage(result.error));
    const checked = validateBookDocumentV3(result.value.book);
    if (!checked.ok || checked.value.bookId !== document.bookId) throw new Error("Library mark result is invalid");
    summaryCoverage.delete(document.bookId);
    applyDocument(checked.value); publish(true);
  }
  async function setRemoval(row: HomeLibraryBook, authority: object, observed: BookDocumentV3, removed: boolean): Promise<BookDocumentV3> {
    const id = observed.bookId, owns = () => ownsWrite(row, authority);
    if (!owns() || !options.service.setLibraryRemoval) throw new Error("Library removal action is unavailable");
    const invalidate = () => {
      if (!owns()) return;
      // Unproved writes revoke both the row's membership and every closure from its
      // previous writable snapshot. Only a new canonical loadBook may renew them.
      uncertainRemovals.add(id); writeAuthorities.delete(row); documents.delete(id);
      metadataTokens.delete(id); invalidateNotes(id);
      row.libraryMembership = { status: "unknown" }; row.intent = { status: "unknown" };
      publish(true); void enqueueMetadata(id);
    };
    const operation = context("removal", id);
    let result;
    try {
      result = await options.service.setLibraryRemoval({ workspaceId: options.workspaceKey, bookId: id, removed,
        expectedDocument: structuredClone(observed) }, operation);
    } catch (error) { invalidate(); throw error; }
    if (!isResult(result) || result.operationId !== operation.operationId) { invalidate(); throw new Error("Library removal result is invalid"); }
    if (!result.ok) {
      if (result.error.code === "partial") invalidate();
      else if (owns()) void enqueueMetadata(id);
      throw new Error(errorMessage(result.error));
    }
    const checked = validateBookDocumentV3(result.value?.book);
    if (result.value?.kind !== "library-removal-updated" || !checked.ok || checked.value.bookId !== id
      || checked.value.revision !== observed.revision + 1 || (checked.value.libraryMetadata?.removedFromLibraryAt !== undefined) !== removed) {
      invalidate(); throw new Error("Library removal result is invalid");
    }
    options.onMembershipCommitted?.(id);
    if (!owns()) throw new Error("Library view is no longer current");
    // Older reads must not resurrect a row after applying the verified commit.
    const metadataPending = metadataTokens.delete(id), notesPending = notesTokens.delete(id);
    summaryCoverage.delete(id);
    sharedSummaries.delete(id);
    applyDocument(checked.value); publish(true);
    // Replace any fenced reading/source and notes hydration with fresh work.
    if (metadataPending) void enqueueMetadata(id);
    if (notesPending) ensureNotes([id], true);
    return structuredClone(checked.value);
  }
  function invalidateNotes(id: string) {
    summaryCoverage.delete(id); sharedSummaries.delete(id);
    noteVersions.delete(id); notesTokens.delete(id);
    const row = rows.get(id); if (row) row.notes = { status: "unknown" };
  }
  const abort = () => host.dispose();
  const host: HomeLibraryHost = {
    async refresh(change) {
      const owns = () => current() && (!change || change.isCurrent());
      if (!owns()) return false;
      const request = ++listRevision;
      if (change) for (const id of change.changedBookIds) {
        invalidatedBooks.add(id);
        summaryCoverage.delete(id);
      }
      else { summaryCoverage.clear(); snapshot = { ...snapshot, status: "loading", message: undefined }; publish(true); }
      try {
        const result = await options.service.listBooks(context("list"));
        if (!owns() || request !== listRevision) return false;
        if (!result.ok) { snapshot = { ...snapshot, status: "error", message: errorMessage(result.error) }; publish(true); return false; }
        const known = new Set<string>(), hydrateIds = new Set<string>();
        for (const entry of result.value) {
          if (!isStableId(entry.bookId) || known.has(entry.bookId)) continue;
          const id = entry.bookId, metadata = entry.metadata as { title?: unknown; authors?: unknown } | undefined;
          if (typeof metadata?.title !== "string" || !Array.isArray(metadata.authors) || metadata.authors.some(value => typeof value !== "string")) continue;
          known.add(id);
          if (!change || !rows.has(id) || invalidatedBooks.has(id)) hydrateIds.add(id);
          if (invalidatedBooks.has(id)) invalidateNotes(id);
          if (!rows.has(id)) rows.set(id, { bookId: id, title: metadata.title, authors: metadata.authors as string[],
            libraryMembership: entry.removedFromLibraryAt === undefined ? ready("active")
              : isUtcTimestamp(entry.removedFromLibraryAt) ? ready("removed") : failed("Library removal marker is invalid"),
            reading: { status: "loading" }, intent: { status: "loading" }, source: { status: "unknown" }, notes: { status: "unknown" } });
        }
        for (const id of rows.keys()) if (!known.has(id)) {
          invalidateNotes(id);
          rows.delete(id); documents.delete(id); subscriptions.get(id)?.(); subscriptions.delete(id); metadataTokens.delete(id); uncertainRemovals.delete(id);
        }
        invalidatedBooks.clear();
        if (!change) for (const old of metadataQueue.splice(0)) old.done();
        snapshot = { ...snapshot, status: "ready", message: undefined }; publish(true);
        for (const id of hydrateIds) void enqueueMetadata(id, change?.isCurrent);
        return true;
      } catch (error) {
        if (owns() && request === listRevision) { snapshot = { ...snapshot, status: "error", message: error instanceof Error ? error.message : String(error) }; publish(true); }
        return false;
      }
    },
    async refreshBook(id, isCurrent) {
      if (isCurrent && !isCurrent()) return;
      invalidateNotes(id); await enqueueMetadata(id, isCurrent);
    },
    ensureNotes,
    acceptReaderNoteSummary(projection) {
      if (!current() || emitTimer === undefined || !isProjectionCoverageV1(projection.coverage) || projection.coverage.workspaceId !== options.workspaceKey) return;
      const { bookId: id } = projection.coverage;
      const row = rows.get(id);
      if (!row || notesTokens.has(id) || uncertainRemovals.has(id) || invalidatedBooks.has(id)
        || !sameProjectionCoverage(summaryCoverage.get(id), projection.coverage)
        || validateReaderBookProjection(projection)) return;
      const checked = validateBookDocumentV3(projection.book);
      if (!checked.ok || checked.value.bookId !== id
        || projection.coverage.notePath !== locationPaths.v3VaultPath(checked.value.note.path)) return;
      const latest = documents.get(id);
      if (!latest || latest.source.path !== checked.value.source.path || latest.source.sha256 !== checked.value.source.sha256
        || latest.note.path !== checked.value.note.path
        || (checked.value.revision <= latest.revision && !sameJsonValue(checked.value, latest))) return;
      const summary = noteSummary(projection);
      if (summary.status !== "ready") return;
      // The reader has just loaded the exact Book and Markdown announced by our
      // own subscription. Use the already scheduled publication of that refresh.
      summaryCoverage.delete(id);
      if (latest.revision !== checked.value.revision) applyDocument(checked.value);
      row.notes = summary;
      noteVersions.set(id, checked.value.revision);
      if (metadataTokens.has(id)) sharedSummaries.add(id);
    },
    getSnapshot: () => structuredClone({ ...snapshot, books: Array.from(rows.values()) }),
    getBookDocument: id => { const document = documents.get(id); return document ? structuredClone(document) : undefined; },
    getCoverSource(id) {
      const source = documents.get(id)?.source;
      return source && { byteSize: source.byteSize, sha256: source.sha256 };
    },
    async loadBookForCover(id, request) {
      const stopped = () => errorResult<BookSnapshot>(request.operationId, createDomainError("cancelled"));
      if (request.bookId !== id || operationContextError(request)) return options.service.loadBook(id, request);
      if (request.signal.aborted) return stopped();
      const pending = pendingCoverBooks.get(id);
      if (!pending?.current()) return options.service.loadBook(id, request);

      // Covers have a bounded first-screen lifetime. Their cancellation must
      // release the cover lane while the metadata read finishes independently.
      let cancel!: () => void;
      const cancelled = new Promise<null>(resolve => { cancel = () => resolve(null); });
      request.signal.addEventListener("abort", cancel, { once: true });
      if (request.signal.aborted) cancel();
      try {
        const read = await Promise.race([pending.result.catch(() => null), cancelled]);
        if (request.signal.aborted) return stopped();
        const value = read?.ok === true ? read.value : undefined;
        if (value !== undefined && pending.current() && isResult(read) && read.operationId === pending.operationId) {
          return okResult(request.operationId, value);
        }
        return options.service.loadBook(id, request);
      } finally {
        request.signal.removeEventListener("abort", cancel);
      }
    },
    getMarkActions(id, text) {
      const row = rows.get(id), document = documents.get(id), authority = row && writeAuthorities.get(row);
      if (!row || !authority || !document || !options.service.setLibraryMark) return [];
      const observed = document, intent = intentOf(observed);
      return [{ id: "want-to-read", label: text(intent.wanted ? "Remove from want to read" : "Add to want to read"), icon: "bookmark", checked: intent.wanted,
        run: () => setMark(row, authority, observed, "want-to-read", !intent.wanted) },
      { id: "completed", label: text(intent.completed ? "Unmark completed" : "Mark completed"), icon: "circle-check", checked: intent.completed,
        run: () => setMark(row, authority, observed, "completed", !intent.completed) }];
    },
    getRemovalAction(id) {
      const row = rows.get(id), document = documents.get(id), authority = row && writeAuthorities.get(row);
      if (!current() || !row || !authority || !document || !options.service.setLibraryRemoval) return undefined;
      const observed = document, removed = observed.libraryMetadata?.removedFromLibraryAt !== undefined;
      // Moving onto the active shelf implies the original publication is present. Only
      // existence is projected here; the service independently verifies its exact bytes.
      if (removed && (row.source.status !== "ready" || row.source.value !== "available")) return undefined;
      return { removed, run: async () => {
        const committed = await setRemoval(row, authority, observed, !removed);
        return removed ? {} : { undo: async () => { await setRemoval(row, authority, committed, false); } };
      } };
    },
    async getNotePath(id) {
      if (!current() || !options.service.queryBook) throw new Error("Book note is unavailable");
      const result = await options.service.queryBook(id, context("open-note", id));
      if (!current()) throw new Error("Library view is no longer current");
      if (!result.ok) throw new Error(errorMessage(result.error));
      if (validateReaderBookProjection(result.value) || result.value.book.bookId !== id) throw new Error("Book note projection is invalid");
      const projection = result.value, checkedBook = validateBookDocumentV3(projection.book);
      if (!checkedBook.ok || checkedBook.value.bookId !== id) throw new Error("Book note identity is invalid");
      const path = locationPaths.v3VaultPath(checkedBook.value.note.path);
      if (projection.markdownStatus !== "available" || typeof path !== "string" || !locationPaths.pattern(/^notes\/[^/]+\.md$/).test(path)
        || projection.coverage?.workspaceId !== options.workspaceKey || projection.coverage.bookId !== id || projection.coverage.notePath !== path) {
        throw new Error("No verified Markdown note is available for this book");
      }
      return path;
    },
    setStats(value) {
      // Reader activity often repeats the same small summary. Do not flush
      // pending book updates or rebuild the entire shelf for a duplicate.
      if (!current() || JSON.stringify(snapshot.stats) === JSON.stringify(value)) return;
      snapshot = { ...snapshot, stats: structuredClone(value) };
      publish(true);
    },
    dispose() {
      if (disposed) return;
      disposed = true; controller.abort(); options.signal.removeEventListener("abort", abort);
      unsubscribeStateCommits?.(); unsubscribeStateCommits = undefined;
      if (emitTimer !== undefined) timers.clearTimeout(emitTimer);
      for (const unsubscribe of subscriptions.values()) unsubscribe(); subscriptions.clear();
      for (const task of metadataQueue.splice(0)) task.done(); notesQueue.length = 0;
      metadataTokens.clear(); pendingCoverBooks.clear(); notesTokens.clear(); summaryCoverage.clear(); sharedSummaries.clear(); rows.clear(); documents.clear(); noteVersions.clear(); uncertainRemovals.clear(); invalidatedBooks.clear();
    },
  };
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) host.dispose();
  if (current() && options.service.subscribeReadingStateCommits) {
    // Observe before hydration, without opening one Markdown watch per registry row.
    // Events only invalidate: canonical reads and the existing owner/token fences
    // decide what can appear in either the already-open Home or Library route.
    const subscribed = options.service.subscribeReadingStateCommits(({ bookId }) => {
      if (current() && rows.has(bookId)) void enqueueMetadata(bookId);
    }, context("state-commits"));
    if (subscribed.ok) unsubscribeStateCommits = subscribed.value;
  }
  return host;
}
