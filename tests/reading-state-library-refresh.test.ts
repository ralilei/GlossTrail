/// <reference types="vite/client" />
// @ts-ignore Disposable SDK-model fixture only; production has no Node ambient types.
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import evidenceText from "./fixtures/reading-state-english.json?raw";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createPublicationService } from "../src/data/publication-service";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { decodeEpubLocatorV3, type BookDocumentV3, type ReadingStateV3 } from "../src/data/v3-models";
import { okResult, type OperationContext } from "../src/data/contracts";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { createHomeLibraryHost } from "../src/home-library-host";
import { createHomeLibraryUi } from "../src/home-library-ui";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";
import type { HomeLibrarySnapshot } from "../src/home-library-model";

// Unmodified English EPUB and English/Mixed formal records from manual-feedback-r2 D01/D02/D05/D20.
// These are SDK-model engineering checks, not a Native Reader navigation/recovery claim.
const evidence = JSON.parse(evidenceText) as Record<string, Record<string, BookDocumentV3 | ReadingStateV3>>;
const id = "a0c41e73-3313-4f83-8b6f-7fd42ca1c92b", mixedId = "347c111b-c8d7-413a-8759-a76248b354f5";
const statePath = `${V3_ROOT}/workspace/states/${id}.json`, bookPath = `${V3_ROOT}/workspace/books/${id}.json`;
const before = evidence["D01-A-after-import.json"], after = evidence["D02-A-paged-after-close.json"];
const document = before[`workspace/books/${id}.json`] as BookDocumentV3;
const savedState = after[`workspace/states/${id}.json`] as ReadingStateV3;
const workspaceKey = "mf-r2-02-sdk", timestamp = savedState.resume!.updatedAt;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const ctx = (controller = new AbortController()): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: controller.signal });
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); vi.restoreAllMocks(); });
async function eventually(check: () => void) { await vi.waitFor(check, { timeout: 2500, interval: 10 }); }

async function fixture() {
  const disk = retirementDiskVault(); cleanups.push(disk.dispose);
  disk.mkdir(V3_ROOT); for (const path of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${path}`);
  disk.write(V3_MARKER, bytes({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: workspaceKey, createdAt: document.createdAt }));
  for (const [path, value] of Object.entries(before)) disk.write(`${V3_ROOT}/${path}`, bytes(value));
  const epub = new Uint8Array(await readFile("tests/fixtures/reading-state-english.epub"));
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", epub)), value => value.toString(16).padStart(2, "0")).join("");
  expect({ sha256: digest, byteSize: epub.length }).toEqual({ sha256: document.source.sha256, byteSize: document.source.byteSize });
  disk.write(`${V3_ROOT}/${document.source.path}`, epub);
  const store = new V3WorkspaceStore(disk.adapter);
  expect(await store.validateExistingWorkspace(ctx())).toMatchObject({ ok: true });
  const publication = createPublicationService("mf-r2-02", { adapters: [new EpubPublicationAdapter(disk.adapter)] });
  if (!publication.ok) throw new Error("publication composition failed");
  const notes = createV3BookNotes({ vaultAdapter: disk.adapter, workspaceStore: store });
  const clock = { value: timestamp };
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication.value, vaultAdapter: disk.adapter, now: () => clock.value });
  cleanups.push(() => service.dispose!());
  const locator = decodeEpubLocatorV3(savedState.resume!.locator);
  if (!locator.ok) throw new Error("invalid evidence locator");
  const patch = { payload: { expectedRevision: 0, reason: "page", expectedSource: structuredClone(document.source), resume: { locator: locator.value, progress: 1 }, portableView: { readingMode: "paged" as const } } };
  function view(route: "home" | "library") {
    let current = true;
    const root = window.document.createElement("div"); window.document.body.append(root);
    const initial: HomeLibrarySnapshot = { workspaceKey, status: "loading", books: [] };
    const surfaces = createLibrarySurfaceHostFixture(root);
    const ui = createHomeLibraryUi({ root, snapshot: initial, surfaceHost: surfaces.surfaceHost, locale: "en", isCurrent: () => current, uiText: key => key, onOpenBook: () => {}, onImport: () => {} });
    if (route === "library") ui.showLibrary();
    const controller = new AbortController();
    const host = createHomeLibraryHost({ service, workspaceKey, signal: controller.signal, isCurrent: () => current,
      sourceExists: async path => disk.exists(path), onSnapshot: snapshot => ui.update(snapshot) });
    cleanups.push(() => { host.dispose(); ui.dispose(); surfaces.dispose(); root.remove(); });
    return { host, ui, root, controller, stale: () => { current = false; } };
  }
  disk.calls.length = 0;
  return { disk, store, notes, service, patch, view, clock, publication: publication.value, epub };
}
function progress(root: HTMLElement) { return Array.from(root.querySelectorAll(`[data-book-id="${id}"] .obe-home-library-book-progress`)).map(node => node.textContent); }

describe("MF-R2-02 independent ReadingState -> open Home/Library invalidation", () => {
  it("refreshes both existing routes after the SDK canonical save without BookDocument/annotation writes, and reads back on reopen", async () => {
    const f = await fixture(), home = f.view("home"), library = f.view("library");
    expect(await f.publication.resolveSourceLocators!({ source: { sourceId: id, format: "epub", relativePath: document.source.path },
      bytes: f.epub, expectedSha256: document.source.sha256, expectedByteSize: document.source.byteSize, locators: [f.patch.payload.resume.locator] }, ctx()))
      .toMatchObject({ ok: true, value: [{ status: "exact", payload: { href: "OEBPS/chapter2.xhtml", start: 0 } }] });
    await Promise.all([home.host.refresh(), library.host.refresh()]);
    await eventually(() => {
      expect(home.host.getSnapshot().books.find(book => book.bookId === id)?.reading).toEqual({ status: "ready", value: { hasResume: false, hasHistory: false } });
      expect(home.root.querySelector(`[data-cover-book="${id}"]`)).not.toBeNull();
      expect(progress(library.root)).toContain("New");
    });
    expect(f.disk.listenerCount()).toBe(0); // Metadata/state observation must not install Markdown/Vault watches.
    const originalBook = f.disk.read(bookPath), originalEpub = f.disk.read(`${V3_ROOT}/${document.source.path}`);
    f.disk.calls.length = 0;
    expect(await f.service.saveReadingState(id, f.patch, ctx())).toMatchObject({ ok: true, value: savedState });
    expect(JSON.parse(new TextDecoder().decode(f.disk.read(statePath)))).toEqual(savedState);
    await eventually(() => {
      expect(home.host.getSnapshot().books.find(book => book.bookId === id)?.reading).toMatchObject({ status: "ready", value: { progress: 1 } });
      expect(progress(home.root)).toContain("100%"); expect(progress(library.root)).toContain("100%");
    });
    expect(home.host.getSnapshot().books.find(book => book.bookId === id)?.intent).toMatchObject({ value: { completed: false } });
    const oldHistory = home.host.getSnapshot().books.find(book => book.bookId === mixedId)!;
    expect(oldHistory.reading).toMatchObject({ status: "ready", value: { hasHistory: true } });
    if (oldHistory.reading.status !== "ready") throw new Error("old history unavailable");
    expect(oldHistory.reading.value).not.toHaveProperty("progress");
    expect(f.disk.read(bookPath)).toEqual(originalBook); expect(f.disk.read(`${V3_ROOT}/${document.source.path}`)).toEqual(originalEpub);
    expect(f.disk.calls.filter(call => !["read"].includes(call.method))).toEqual([{ method: "process", path: statePath }]);
    home.host.dispose(); library.host.dispose();
    const reopened = f.view("library"); await reopened.host.refresh();
    await eventually(() => expect(progress(reopened.root)).toContain("100%"));
    expect(f.disk.calls.filter(call => call.method !== "read")).toEqual([{ method: "process", path: statePath }]);
    expect(f.disk.listenerCount()).toBe(0);
  });

  it("projects the stored Mixed scroll progress without promoting old unknown history to a made-up percentage", async () => {
    const f = await fixture(), library = f.view("library"); await library.host.refresh();
    const row = () => library.host.getSnapshot().books.find(book => book.bookId === mixedId)!;
    await eventually(() => expect(row().reading).toMatchObject({ status: "ready", value: { hasHistory: true } }));
    if (row().reading.status !== "ready") throw new Error("old history unavailable");
    expect(row().reading).not.toHaveProperty("value.progress");
    const next = evidence["D05-B-smooth-arrow-after.json"][`workspace/states/${mixedId}.json`] as ReadingStateV3;
    const old = before[`workspace/states/${mixedId}.json`] as ReadingStateV3, book = before[`workspace/books/${mixedId}.json`] as BookDocumentV3;
    const locator = decodeEpubLocatorV3(next.resume!.locator); if (!locator.ok) throw new Error("invalid Mixed locator");
    f.clock.value = next.resume!.updatedAt;
    expect(await f.service.saveReadingState(mixedId, { payload: { reason: "scroll-stable", expectedRevision: old.revision,
      expectedSource: book.source, resume: { locator: locator.value, progress: next.resume!.progress! }, portableView: { readingMode: "scroll" } } }, ctx())).toMatchObject({ ok: true });
    await eventually(() => expect(row().reading).toMatchObject({ status: "ready", value: { progress: next.resume!.progress } }));
    expect(row().intent).toMatchObject({ value: { completed: false } });
    // D20 did not change either book's progress after the unrelated highlight: temporal context, not causation.
    expect(evidence["D20-B-highlight-only-settled.json"][`workspace/states/${mixedId}.json`]).toEqual(next);
    expect(evidence["D20-B-highlight-only-settled.json"][`workspace/states/${id}.json`]).toEqual(savedState);
  });

  it("emits a verified commit for buffered saves, isolates listener exceptions, and detaches aborted/disposed observers", async () => {
    const f = await fixture(), observed = vi.fn(), aborted = vi.fn(), removed = vi.fn(), controller = new AbortController();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(f.service.subscribeReadingStateCommits!(() => { throw new Error("observer error"); }, ctx()).ok).toBe(true);
    expect(f.service.subscribeReadingStateCommits!(observed, ctx()).ok).toBe(true);
    expect(f.service.subscribeReadingStateCommits!(aborted, ctx(controller)).ok).toBe(true);
    const detached = f.service.subscribeReadingStateCommits!(removed, ctx()); if (!detached.ok) throw new Error("subscription failed");
    detached.value(); detached.value(); controller.abort();
    expect(f.disk.calls).toEqual([]); expect(f.disk.listenerCount()).toBe(0);
    const buffered = f.service.bufferReadingState!(id, f.patch, ctx()); if (!buffered.ok) throw new Error("admission failed");
    expect(observed).not.toHaveBeenCalled();
    expect(await buffered.value.completion).toMatchObject({ ok: true, value: { kind: "committed", state: savedState } });
    expect(observed).toHaveBeenCalledExactlyOnceWith({ bookId: id, revision: 1 });
    expect(aborted).not.toHaveBeenCalled(); expect(removed).not.toHaveBeenCalled(); expect(errors).toHaveBeenCalledOnce();
    f.service.dispose!();
    expect(f.service.subscribeReadingStateCommits!(vi.fn(), ctx())).toMatchObject({ ok: false, error: { code: "cancelled" } });
  });

  it("invalidates after independently verified saved-with-cleanup-warning, without requiring BookNotes", async () => {
    const f = await fixture(), observed = vi.fn(), original = f.store.writeState.bind(f.store);
    const service = createV3ReaderDataService({ workspaceStore: f.store, publicationService: f.publication, now: () => timestamp });
    cleanups.push(() => service.dispose!());
    service.subscribeReadingStateCommits!(observed, ctx());
    vi.spyOn(f.store, "writeState").mockImplementation(async (command, context) => {
      const written = await original(command, context);
      return written.ok ? okResult(context.operationId, { ...written.value, cleanup: { status: "retained", reason: "injected-cleanup-warning" } }) : written;
    });
    expect(await service.saveReadingStateWithOutcome!(id, f.patch, ctx())).toMatchObject({ ok: true, value: {
      kind: "committed-cleanup-pending", state: savedState, cleanupWarning: { code: "partial" },
    } });
    expect(observed).toHaveBeenCalledExactlyOnceWith({ bookId: id, revision: 1 });
    expect(f.disk.calls.filter(call => call.method !== "read")).toEqual([{ method: "process", path: statePath }]);
    expect(f.disk.listenerCount()).toBe(0);
  });

  it.each(["refused", "ambiguous"])("does not emit a commit for a %s SDK result", async kind => {
    const f = await fixture(), observed = vi.fn(); f.service.subscribeReadingStateCommits!(observed, ctx());
    const original = f.disk.host.process;
    vi.spyOn(f.disk.host, "process").mockImplementation(async (file, transform) => {
      if (kind === "ambiguous") await original(file, transform);
      throw new Error("SDK write outcome unavailable");
    });
    expect(await f.service.saveReadingState(id, f.patch, ctx())).toMatchObject({ ok: false });
    expect(observed).not.toHaveBeenCalled();
    expect(JSON.parse(new TextDecoder().decode(f.disk.read(statePath))).revision).toBe(kind === "ambiguous" ? 1 : 0);
  });

  it("does not let hydration started before a commit overwrite the refreshed row", async () => {
    const f = await fixture(), library = f.view("library"), original = f.service.loadReadingState.bind(f.service);
    let release!: () => void, captured!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { captured = resolve; });
    let held = false;
    vi.spyOn(f.service, "loadReadingState").mockImplementation(async (bookId, context) => {
      const result = await original(bookId, context);
      if (bookId === id && !held) { held = true; captured(); await gate; }
      return result;
    });
    await library.host.refresh(); await started;
    expect(await f.service.saveReadingState(id, f.patch, ctx())).toMatchObject({ ok: true });
    await eventually(() => expect(progress(library.root)).toContain("100%"));
    release();
    await eventually(() => expect(library.host.getSnapshot().books.find(book => book.bookId === id)?.reading).toMatchObject({ value: { progress: 1 } }));
  });

  it.each(["source", "root"])("does not upgrade an open list after a rejected stale %s save", async kind => {
    const f = await fixture(), library = f.view("library"); await library.host.refresh();
    await eventually(() => expect(progress(library.root)).toContain("New"));
    if (kind === "source") f.patch.payload.expectedSource.sha256 = "0".repeat(64);
    else f.disk.replaceIdentity(V3_MARKER, bytes({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "foreign-workspace", createdAt: document.createdAt }));
    f.disk.calls.length = 0;
    expect(await f.service.saveReadingState(id, f.patch, ctx())).toMatchObject({ ok: false });
    expect(JSON.parse(new TextDecoder().decode(f.disk.read(statePath))).revision).toBe(0);
    expect(progress(library.root)).toContain("New");
    expect(f.disk.calls.filter(call => call.method === "process")).toEqual([]);
  });

  it("ignores callbacks for a retired host and observes the committed state when a fresh view opens", async () => {
    const f = await fixture(), old = f.view("library"); await old.host.refresh();
    await eventually(() => expect(progress(old.root)).toContain("New"));
    old.stale();
    expect(await f.service.saveReadingState(id, f.patch, ctx())).toMatchObject({ ok: true });
    expect(progress(old.root)).toContain("New");
    const fresh = f.view("home"); await fresh.host.refresh();
    await eventually(() => expect(progress(fresh.root)).toContain("100%"));
  });
});
