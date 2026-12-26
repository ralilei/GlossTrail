import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { createV3CompositionInput } from "../src/data/v3-composition-input";
import { createV3Runtime } from "../src/data/v3-runtime";
import { V3ReaderSession } from "../src/data/reader-session";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import { validateEpubTextLocator, type OperationContext } from "../src/data/contracts";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT, v3BookPath } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const annotationId = "11111111-1234-4234-8234-123456789abc";
const context = (bookId?: string): OperationContext => ({
  operationId: "g3-runtime-test", generation: 0, signal: new AbortController().signal,
  ...(bookId === undefined ? {} : { bookId }),
});
const platform = { kind: "desktop" as const, subscribeLifecycle: () => () => undefined };

async function syntheticEpub(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("OPS/content.opf", '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">g3-runtime</dc:identifier><dc:title>Runtime fixture</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-10-04T00:00:00Z</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>');
  zip.file("OPS/chapter.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Runtime fixture</title></head><body><p>Alpha <strong>Beta</strong> after.</p><p>Another paragraph.</p></body></html>');
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

function application(vault: G3MemoryVault) {
  const result = createV3Runtime("g3-runtime", { v3DataEnabled: true }, createV3CompositionInput(vault, platform));
  if (!result.ok || !result.value.enabled) throw new Error(JSON.stringify(result));
  return result.value.application;
}

async function importedFixture() {
  const vault = new G3MemoryVault();
  // This file-only rename fake resumes an existing workspace; root bootstrap is tested with the Store's folder-capable fake.
  vault.dirs.add(V3_ROOT);
  for (const directory of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${directory}`);
  vault.files.set(V3_MARKER, new TextEncoder().encode(JSON.stringify({
    kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
    workspaceId: "runtime-workspace", createdAt: "2026-10-04T00:00:00.000Z",
  })));
  const app = application(vault);
  const initialized = await app.readerDataService.initialize(context());
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const source = await syntheticEpub();
  const imported = await app.readerDataService.importBook({ fileName: "fixture.epub", bytes: source }, context());
  if (!imported.ok || imported.value.kind !== "imported") throw new Error(JSON.stringify(imported));
  return { vault, app, bookId: imported.value.bookId, source };
}

function loadedBook(value: unknown) {
  const checked = validateBookDocumentV3(value);
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  return checked.value;
}

const originalWin = Object.getOwnPropertyDescriptor(document, "win");
beforeEach(() => {
  Object.defineProperty(document, "win", { configurable: true, value: {
    createEl: (tag: string) => document.createElement(tag),
    createFragment: () => document.createDocumentFragment(),
  } });
});
afterEach(() => {
  if (originalWin) Object.defineProperty(document, "win", originalWin);
  else Reflect.deleteProperty(document, "win");
});

describe("G3 runtime composition", () => {
  it("performs no Vault I/O or service activation when the runtime flag is off", () => {
    const vault = new G3MemoryVault();
    const input = createV3CompositionInput(vault, platform);
    const factories = Object.values(input.factories).map((factory) => vi.fn(factory));
    for (const [index, key] of Object.keys(input.factories).entries()) {
      Reflect.set(input.factories, key, factories[index]);
    }
    expect(createV3Runtime("disabled", { v3DataEnabled: false }, input))
      .toEqual({ ok: true, operationId: "disabled", value: { enabled: false, reason: "flag-off" } });
    for (const factory of factories) expect(factory).not.toHaveBeenCalled();
    expect(vault.calls).toEqual([]);
    expect(vault.files.size).toBe(0);
  });

  it("wires real notes and one G3 service to the same Store with only the public EPUB adapter", () => {
    const vault = new G3MemoryVault();
    const input = createV3CompositionInput(vault, platform);
    const notesFactory = vi.spyOn(input.factories, "createBookNotes");
    const dataFactory = vi.spyOn(input.factories, "createReaderDataService");
    const result = createV3Runtime("enabled", { v3DataEnabled: true }, input);
    if (!result.ok || !result.value.enabled) throw new Error(JSON.stringify(result));
    const app = result.value.application;
    expect(input.publicationAdapters.map((adapter) => adapter.format)).toEqual(["epub"]);
    expect(notesFactory).toHaveBeenCalledExactlyOnceWith({
      vaultAdapter: vault, workspaceStore: app.workspaceStore, publicationService: app.publicationService,
    });
    expect(dataFactory).toHaveBeenCalledExactlyOnceWith({
      workspaceStore: app.workspaceStore, bookNotes: app.bookNotes, publicationService: app.publicationService,
    });
    expect(app.platformAdapter).toBe(platform);
    expect(app.vaultAdapter).toBe(vault);
    expect(vault.calls).toEqual([]);
  });

  it("runs rendered selection through the real factory, Session, EPUB capture and G3 Markdown mutations", async () => {
    const { vault, app, bookId } = await importedFixture();
    const session = new V3ReaderSession(app);
    const opened = await session.load(bookId, context(bookId));
    if (!opened.ok) throw new Error(JSON.stringify(opened));
    const book = loadedBook(opened.value.data);
    const sections = opened.value.publication.content!();
    const flow = document.createElement("div");
    renderG2Content(flow, sections);
    const range = document.createRange();
    range.selectNodeContents(flow.querySelector("strong")!);
    const selection = captureV3Selection(flow, sections, range, {
      sourceId: bookId, generation: opened.value.generation, purpose: "highlight",
    });
    expect(selection).not.toBeNull();
    const captured = await session.captureLocator(selection!, context(bookId));
    if (!captured.ok) throw new Error(JSON.stringify(captured));
    const locator = validateEpubTextLocator(captured.value);
    if (!locator.ok) throw new Error(JSON.stringify(locator.issues));
    const created = await session.apply(readerDataCommandForIntent({
      kind: "create-highlight", bookId, annotationId, expectedRevision: book.revision,
      expectedSource: book.source, locator: locator.value, sectionPath: ["Chapter"],
    }), context(bookId));
    expect(created).toMatchObject({ ok: true, value: { kind: "annotation-created", annotationId, revision: 2, reused: false } });
    const aggregate = await app.bookNotes.load(bookId, context(bookId));
    if (!aggregate.ok) throw new Error(JSON.stringify(aggregate));
    const unit = aggregate.value.units[0];
    expect(unit).toMatchObject({ annotationId, excerpt: "Beta" });
    expect(await session.apply(readerDataCommandForIntent({
      kind: "set-note", bookId, annotationId, expectedEntryHash: unit.entryHash, userMarkdown: "User **Markdown** note.",
    }), context(bookId))).toMatchObject({ ok: true, value: { kind: "note-updated", annotationId } });
    const latest = await app.readerDataService.loadBook(bookId, context(bookId));
    if (!latest.ok) throw new Error(JSON.stringify(latest));
    const nextBook = loadedBook(latest.value);
    expect(await session.apply(readerDataCommandForIntent({
      kind: "set-color", bookId, annotationId, expectedRevision: nextBook.revision, color: "blue",
    }), context(bookId))).toMatchObject({ ok: true, value: { kind: "color-updated", color: "blue" } });
    const current = await app.bookNotes.load(bookId, context(bookId));
    expect(current).toMatchObject({ ok: true, value: { units: [expect.objectContaining({ excerpt: "Beta", noteMarkdown: "User **Markdown** note." })] } });
    expect(await session.queryBook(context(bookId))).toMatchObject({ ok: true, value: { markdownStatus: "available", entries: [
      { annotationId, state: "consistent", color: "blue", locator: locator.value, excerpt: "Beta", noteMarkdown: "User **Markdown** note.",
        entryHash: expect.stringMatching(/^sha256:/) },
    ] } });
    const bookPath = v3BookPath(bookId, "books");
    if (typeof bookPath !== "string") throw new Error(JSON.stringify(bookPath));
    const stored = JSON.parse(new TextDecoder().decode(vault.files.get(bookPath)!));
    expect(stored.annotations[0]).toMatchObject({ projectionState: "consistent", color: "blue", locator: { kind: "epub-text", href: "OPS/chapter.xhtml" } });
    expect(stored.annotations[0].locator).not.toHaveProperty("payload");
    expect(JSON.stringify(stored)).not.toContain("User **Markdown** note.");
    expect(vault.calls.every((call) => call.path.startsWith(`${V3_ROOT}/`) || call.path === V3_ROOT || call.path.startsWith("ob-ebook-staging-"))).toBe(true);
    expect(await session.dispose(context(bookId))).toMatchObject({ ok: true });
  });

  it("queries an unmaterialized Markdown projection without initializing it", async () => {
    const { vault, app, bookId } = await importedFixture();
    const session = new V3ReaderSession(app);
    expect(await session.load(bookId, context(bookId))).toMatchObject({ ok: true });
    const before = vault.calls.length;
    expect(await session.queryBook(context(bookId))).toMatchObject({ ok: true, value: {
      book: { bookId, revision: 0 }, entries: [], markdownStatus: "missing", diagnostics: [{ kind: "note-missing" }],
    } });
    expect(vault.calls.slice(before).some((call) => ["create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
    expect(await session.dispose(context(bookId))).toMatchObject({ ok: true });
  });

  it("forwards direct BookNotes notifications to active Sessions and releases the final watcher on cancel/close", async () => {
    const { vault, app, bookId } = await importedFixture();
    const first = new V3ReaderSession(app);
    const second = new V3ReaderSession(app);
    expect(await first.load(bookId, context(bookId))).toMatchObject({ ok: true });
    expect(await second.load(bookId, context(bookId))).toMatchObject({ ok: true });
    const firstListener = vi.fn((notification) => { Reflect.set(notification.payload, "kind", "caller-mutation"); });
    const secondListener = vi.fn();
    const one = first.subscribeBook(firstListener, context(bookId));
    const two = second.subscribeBook(secondListener, context(bookId));
    expect(one.ok && two.ok).toBe(true);
    expect(vault.listeners.size).toBe(1);
    const bookPath = v3BookPath(bookId, "books");
    if (typeof bookPath !== "string") throw new Error(JSON.stringify(bookPath));
    vault.emit({ kind: "modify", path: bookPath });
    await vi.waitFor(() => expect(secondListener).toHaveBeenCalledWith(expect.objectContaining({ bookId, payload: expect.objectContaining({ kind: "missing" }) })));
    expect(firstListener).toHaveBeenCalled();
    first.cancel();
    expect(vault.listeners.size).toBe(1);
    firstListener.mockClear(); secondListener.mockClear();
    vault.emit({ kind: "modify", path: bookPath });
    await vi.waitFor(() => expect(secondListener).toHaveBeenCalled());
    expect(firstListener).not.toHaveBeenCalled();
    expect(await second.dispose(context(bookId))).toMatchObject({ ok: true });
    expect(vault.listeners.size).toBe(0);
    if (one.ok) one.value();
    if (two.ok) two.value();
    expect(await first.dispose(context(bookId))).toMatchObject({ ok: true });
  });

  it.each(["caller-abort", "session-cancel"])("rejects a late read projection after %s", async (mode) => {
    const { app, bookId } = await importedFixture();
    const session = new V3ReaderSession(app);
    expect(await session.load(bookId, context(bookId))).toMatchObject({ ok: true });
    const query = app.readerDataService.queryBook!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let obtained = false;
    app.readerDataService.queryBook = async (id, ctx) => {
      const result = await query(id, ctx); obtained = true; await gate; return result;
    };
    const controller = new AbortController();
    const pending = session.queryBook({ ...context(bookId), signal: controller.signal });
    await vi.waitFor(() => expect(obtained).toBe(true));
    if (mode === "caller-abort") controller.abort();
    else session.cancel();
    release();
    expect(await pending).toMatchObject({ ok: false, error: { code: mode === "caller-abort" ? "cancelled" : "stale" } });
    expect(await session.dispose(context(bookId))).toMatchObject({ ok: true });
  });

  it("reports subscription cleanup failures instead of claiming a successful close", async () => {
    const { app, bookId } = await importedFixture();
    const session = new V3ReaderSession(app);
    expect(await session.load(bookId, context(bookId))).toMatchObject({ ok: true });
    const detach = vi.fn(() => { throw new Error("injected unsubscribe failure"); });
    app.readerDataService.subscribeBook = (_id, _listener, ctx) => ({ ok: true, operationId: ctx.operationId, value: detach });
    expect(session.subscribeBook(vi.fn(), context(bookId))).toMatchObject({ ok: true });
    expect(await session.dispose(context(bookId))).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(detach).toHaveBeenCalledOnce();
  });

  it("restores a captured legal navigation after replacing the factory and Session without rehashing the opened source", async () => {
    const { vault, app, bookId } = await importedFixture();
    const session = new V3ReaderSession(app);
    const opened = await session.load(bookId, context(bookId));
    if (!opened.ok) throw new Error(JSON.stringify(opened));
    const book = loadedBook(opened.value.data);
    const sections = opened.value.publication.content!();
    const flow = document.createElement("div");
    renderG2Content(flow, sections);
    const range = document.createRange();
    range.setStart(flow.querySelector("strong")!.firstChild!, 2);
    range.collapse(true);
    const selected = captureV3Selection(flow, sections, range, {
      sourceId: bookId, generation: session.currentGeneration, purpose: "resume",
    });
    if (!selected) throw new Error("missing resume selector");
    const captured = await session.captureLocator(selected, context(bookId));
    if (!captured.ok) throw new Error(JSON.stringify(captured));
    const locator = validateEpubTextLocator(captured.value);
    if (!locator.ok) throw new Error(JSON.stringify(locator.issues));
    session.recordNavigation("explicit");
    expect(session.markReadingStateDirty({ payload: {
      expectedRevision: 0, expectedSource: book.source, reason: "page", resume: { locator: locator.value },
      portableView: { readingMode: "paged" },
    } }, context(bookId))).toMatchObject({ ok: true });
    expect(await session.dispose(context(bookId))).toMatchObject({ ok: true });
    const restarted = application(vault);
    expect(await restarted.readerDataService.initialize(context())).toMatchObject({ ok: true });
    const next = new V3ReaderSession(restarted);
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      expect(await next.load(bookId, context(bookId))).toMatchObject({ ok: true });
      expect(digest).toHaveBeenCalledOnce();
      expect(digest.mock.calls[0][0]).toBe("SHA-256");
      expect(digest.mock.calls[0][1].byteLength).toBe(book.source.byteSize);
      const actualSha = Array.from(new Uint8Array(await digest.mock.results[0].value), byte => byte.toString(16).padStart(2, "0")).join("");
      expect(actualSha).toBe(book.source.sha256);
      digest.mockClear();
      const before = vault.calls.length;
      expect(await next.restoreReadingState(context(bookId), { layoutReady: true }))
        .toMatchObject({ ok: true, value: { kind: "resolved-resume", state: { revision: 1 }, resolution: { status: "exact", payload: { start: 8, end: 8 } } } });
      expect(digest).not.toHaveBeenCalled();
      expect(vault.calls.slice(before).some((call) => ["create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
      expect(await next.dispose(context(bookId))).toMatchObject({ ok: true });
    } finally { digest.mockRestore(); }
  });
});
