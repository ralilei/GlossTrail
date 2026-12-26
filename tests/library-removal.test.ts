// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { sha256Hex } from "../src/data/source-bytes";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { validateSetLibraryRemovalRequest, type SetLibraryRemovalRequest } from "../src/data/library-removal";
import type { PublicationService } from "../src/data/publication-contracts";
import { validateBookDocumentV3, type BookDocumentV3, type WorkspaceMarkerV3 } from "../src/data/v3-models";
import { v3BookPath, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const bookId = "123e4567-e89b-42d3-a456-426614174000", workspaceId = "library-removal-fixture";
const stamp = "2026-11-19T00:00:00.000Z", now = "2026-11-21T00:00:00.000Z";
const marker: WorkspaceMarkerV3 = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
  schemaVersion: 3, bookNoteOwnership: "markdown-id-v1", workspaceId, createdAt: stamp };
const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 7,
  metadata: { title: "Sample", authors: ["Author"], format: "epub" }, source: { path: "library/sample.epub", byteSize: 1, sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb" },
  note: { path: "notes/Independent title.md", format: "reading-notes-v3" },
  annotations: [{ annotationId: "highlight-1", type: "highlight", color: "yellow", locator: { kind: "epub-text", href: "chapter.xhtml", range: {}, quote: {} },
    sectionPath: [], excerpt: "Text", projectionState: "consistent", createdAt: stamp, updatedAt: stamp }],
  libraryMetadata: { tags: ["keep"], category: "Test", wantToReadAt: stamp, completedAt: stamp, custom: { nested: [1, "keep"] } },
  foreign: { keep: true }, createdAt: stamp, updatedAt: stamp };
const bookPath = v3BookPath(bookId, "books") as string;
const statePath = v3BookPath(bookId, "states") as string;
const notePath = `${V3_ROOT}/${book.note.path}`, sourcePath = `${V3_ROOT}/${book.source.path}`;
const raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const context = (): OperationContext => ({ operationId: "library-removal-test", generation: 0, signal: new AbortController().signal });
const request = (expectedDocument: BookDocumentV3, removed: boolean): SetLibraryRemovalRequest => ({ workspaceId, bookId, removed, expectedDocument });
function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}
async function fixture() {
  const vault = new G3MemoryVault();
  vault.dirs.add(V3_ROOT);
  for (const dir of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${dir}`);
  vault.files.set(V3_MARKER, raw(marker));
  vault.files.set(bookPath, raw(book));
  vault.files.set(statePath, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 4 }));
  vault.files.set(notePath, new TextEncoder().encode(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n\nKeep.\n`));
  vault.files.set(sourcePath, new TextEncoder().encode("a"));
  const store = new V3WorkspaceStore(vault);
  const makeService = (withVault = true) => createV3ReaderDataService({ workspaceStore: store,
    ...(withVault ? { vaultAdapter: vault } : {}), publicationService: {} as PublicationService, now: () => now });
  const service = makeService();
  value(await store.validateExistingWorkspace(context(), workspaceId));
  vault.calls.length = 0;
  return { service, store, vault, makeService };
}

describe("reversible Library-only removal", () => {
  it("keeps schema 1 and explicitly validates only a UTC removal timestamp", () => {
    expect(validateBookDocumentV3(book).ok).toBe(true);
    expect(validateBookDocumentV3({ ...book, libraryMetadata: { removedFromLibraryAt: now } }).ok).toBe(true);
    for (const invalid of [true, null, 4, "", "2026-02-31T00:00:00.000Z", "2026-11-21T01:00:00+01:00"]) {
      expect(validateBookDocumentV3({ ...book, libraryMetadata: { removedFromLibraryAt: invalid } })).toMatchObject({
        ok: false, issues: expect.arrayContaining([expect.objectContaining({ path: "libraryMetadata.removedFromLibraryAt" })]),
      });
    }
    expect(validateSetLibraryRemovalRequest({ workspaceId, bookId, removed: true, expectedRevision: book.revision })).not.toBeNull();
    expect(validateSetLibraryRemovalRequest(request(book, false))).not.toBeNull();
  });

  it("changes only the marker and Book revision/time; a new service reads the same registered assets and projection", async () => {
    const f = await fixture();
    const untouched = new Map([...f.vault.files].filter(([path]) => path !== bookPath)), originalDirs = new Set(f.vault.dirs);
    const removed = value(await f.service.setLibraryRemoval!(request(book, true), context())).book;
    expect(removed).toEqual({ ...book, revision: 8, updatedAt: now, libraryMetadata: { ...book.libraryMetadata, removedFromLibraryAt: now } });
    expect(new Map([...f.vault.files].filter(([path]) => path !== bookPath))).toEqual(untouched);
    expect(f.vault.dirs).toEqual(originalDirs);
    expect(f.vault.calls.map(call => call.method).filter(method => method !== "read" && method !== "exists")).toEqual(["json-roots", "library-activate"]);
    expect(f.vault.calls.some(call => call.path === sourcePath || call.path === statePath)).toBe(false);
    expect(f.vault.calls.filter(call => call.path === notePath).every(call => call.method === "read")).toBe(true);
    const reopened = f.makeService();
    expect(value(await reopened.loadBook(bookId, context()))).toEqual(removed);
    expect(value(await reopened.listBooks(context()))).toEqual([{ bookId, metadata: book.metadata, removedFromLibraryAt: now }]);
    // Missing source prevents the transition; placing the exact original back enables it.
    f.vault.files.delete(sourcePath);
    const writer = vi.spyOn(f.store, "writeLibraryRemoval"), missingOffset = f.vault.calls.length;
    expect(await reopened.setLibraryRemoval!(request(removed, false), context())).toMatchObject({ ok: false, error: { code: "missing" } });
    expect(writer).not.toHaveBeenCalled();
    expect(value(await reopened.loadBook(bookId, context()))).toEqual(removed);
    f.vault.files.set(sourcePath, new TextEncoder().encode("a"));
    const offset = f.vault.calls.length;
    expect(value(await reopened.setLibraryRemoval!(request(removed, false), context())).book).toEqual({ ...book, revision: 9, updatedAt: now });
    const restorationCalls = f.vault.calls.slice(offset), sourceReadIndices = restorationCalls
      .map((call, index) => call.path === sourcePath && call.method === "read" ? index : -1).filter(index => index >= 0);
    const activationAt = restorationCalls.findIndex(call => call.method === "library-activate");
    expect(sourceReadIndices).toHaveLength(2);
    expect(activationAt).toBeGreaterThan(sourceReadIndices[0]!);
    expect(sourceReadIndices[1]).toBeGreaterThan(activationAt);
    expect(value(await reopened.listBooks(context()))).toEqual([{ bookId, metadata: book.metadata }]);
    expect(f.vault.calls.slice(missingOffset).some(call => call.path === sourcePath && call.method === "read")).toBe(true);
  });

  it.each([
    ["different bytes at the original path", new TextEncoder().encode("x")],
    ["wrong byte size at the original path", new TextEncoder().encode("ab")],
  ])("does not put a removed book back with %s", async (_caseName, sourceBytes) => {
    const f = await fixture(), removed = value(await f.service.setLibraryRemoval!(request(book, true), context())).book;
    f.vault.files.set(sourcePath, sourceBytes);
    const writer = vi.spyOn(f.store, "writeLibraryRemoval");
    expect(await f.service.setLibraryRemoval!(request(removed, false), context())).toMatchObject({ ok: false, error: { code: "source-changed" } });
    expect(writer).not.toHaveBeenCalled();
    expect(value(await f.service.loadBook(bookId, context()))).toEqual(removed);
  });

  it("fails closed when source verification is unavailable", async () => {
    const f = await fixture(), removed = value(await f.service.setLibraryRemoval!(request(book, true), context())).book;
    const withoutVault = f.makeService(false), writer = vi.spyOn(f.store, "writeLibraryRemoval");
    expect(await withoutVault.setLibraryRemoval!(request(removed, false), context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(writer).not.toHaveBeenCalled();
    expect(value(await f.service.loadBook(bookId, context()))).toEqual(removed);
  });

  it("reports partial if the original disappears during the Book activation and post-write check", async () => {
    const f = await fixture(), removed = value(await f.service.setLibraryRemoval!(request(book, true), context())).book;
    const originalWrite = f.store.writeLibraryRemoval.bind(f.store), writer = vi.spyOn(f.store, "writeLibraryRemoval");
    writer.mockImplementationOnce(async (...args) => {
      const result = await originalWrite(...args);
      f.vault.files.delete(sourcePath);
      return result;
    });
    expect(await f.service.setLibraryRemoval!(request(removed, false), context())).toMatchObject({
      ok: false, error: { code: "partial", message: expect.stringContaining("could not be verified afterward"), cause: { code: "missing" } },
    });
    expect(value(await f.service.loadBook(bookId, context()))).toEqual({ ...book, revision: 9, updatedAt: now });
  });

  it("serializes concurrent removals and rejects an Undo from a prior removal at the same timestamp", async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([f.service.setLibraryRemoval!(request(book, true), context()), f.service.setLibraryRemoval!(request(book, true), context())]);
    const first = value(a).book;
    expect(b).toMatchObject({ ok: false, error: { code: "conflict" } });
    const undo = request(first, false), restored = value(await f.service.setLibraryRemoval!(undo, context())).book;
    const later = value(await f.service.setLibraryRemoval!(request(restored, true), context())).book;
    expect(later.libraryMetadata?.removedFromLibraryAt).toBe(first.libraryMetadata?.removedFromLibraryAt);
    expect(await f.service.setLibraryRemoval!(undo, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(value(await f.service.loadBook(bookId, context()))).toEqual(later);
  });

  it("rejects both same-revision prestate changes and changes at the store CAS boundary", async () => {
    const f = await fixture();
    const external = { ...book, foreign: { external: true } };
    f.vault.files.set(bookPath, raw(external));
    const originalWrite = f.store.writeLibraryRemoval.bind(f.store), write = vi.spyOn(f.store, "writeLibraryRemoval");
    expect(await f.service.setLibraryRemoval!(request(book, true), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(write).not.toHaveBeenCalled();
    f.vault.files.set(bookPath, raw(book));
    write.mockImplementationOnce(async (...args) => {
      f.vault.files.set(bookPath, raw(external));
      return originalWrite(...args);
    });
    expect(await f.service.setLibraryRemoval!(request(book, true), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(value(await f.service.loadBook(bookId, context()))).toEqual(external);
    expect(await f.service.setLibraryRemoval!(request(external, true), context())).toMatchObject({ ok: true });
  });

  it("checks the exact Book and current workspace at admission and activation", async () => {
    const f = await fixture(), write = vi.spyOn(f.store, "writeLibraryRemoval");
    expect(await f.service.setLibraryRemoval!({ ...request(book, true), workspaceId: "another-workspace" }, context()))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await f.service.setLibraryRemoval!(request(book, true), { ...context(), bookId: "another-book" }))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.setLibraryRemoval!(request({ ...book, bookId: "another-book" }, true), context()))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(write).not.toHaveBeenCalled();
    f.vault.hook = (call, phase) => {
      if (call.method === "library-activate" && phase === "before") f.vault.files.set(V3_MARKER, raw({ ...marker, workspaceId: "replacement-workspace" }));
    };
    expect(await f.service.setLibraryRemoval!(request(book, true), context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.vault.files.get(bookPath)).toEqual(raw(book));
  });

  it("does not fall back to a replacement when the host has no capability", async () => {
    const f = await fixture();
    Object.defineProperty(f.vault, "captureLibraryRemovalActivation", { value: undefined });
    expect(await f.service.setLibraryRemoval!(request(book, true), context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.vault.files.get(bookPath)).toEqual(raw(book));
    expect(f.vault.calls.map(call => call.method).filter(method => method !== "read" && method !== "exists"))
      .toEqual(["json-roots"]);
  });

  it("rejects a malformed return marker before cancellation can reach host capture", async () => {
    const f = await fixture();
    const removed = value(await f.service.setLibraryRemoval!(request(book, true), context())).book;
    const capture = vi.spyOn(f.vault, "captureLibraryRemovalActivation");
    const offset = f.vault.calls.length;
    const controller = new AbortController();
    controller.abort("fixture cancellation");
    const ctx = { ...context(), bookId, signal: controller.signal };
    const next = { ...book, revision: removed.revision + 1, updatedAt: now };
    const write = (markerSha256: string) => f.store.writeLibraryRemoval({ bookId,
      precondition: { kind: "update", expectedRevision: removed.revision },
      expectedDocument: removed, payload: next }, workspaceId, () => true, ctx,
    { markerSha256, source: book.source });
    expect(await write("not-a-marker-hash")).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await write("a".repeat(64))).toEqual({ ok: false, operationId: ctx.operationId, error: createDomainError("cancelled") });
    expect(capture).not.toHaveBeenCalled();
    expect(f.vault.calls.slice(offset)).toEqual([]);
    expect(f.vault.files.get(bookPath)).toEqual(raw(removed));
  });

  it("rejects even a valid JSON payload that changes anything beyond the Library marker", async () => {
    const f = await fixture();
    const payload = { ...book, foreign: "not authorized", revision: book.revision + 1, updatedAt: now,
      libraryMetadata: { ...book.libraryMetadata, removedFromLibraryAt: now } };
    expect(await f.store.writeLibraryRemoval({ bookId, payload, expectedDocument: book,
      precondition: { kind: "update", expectedRevision: book.revision } }, workspaceId, () => true, { ...context(), bookId }))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.vault.calls).toEqual([]);
    expect(f.vault.files.get(bookPath)).toEqual(raw(book));
  });

  it("keeps the applied change but reports partial after a dispatched host error", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => call.method === "library-activate" && phase === "after" ? createDomainError("failed") : undefined;
    expect(await f.service.setLibraryRemoval!(request(book, true), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(value(await f.service.loadBook(bookId, context()))).toMatchObject({ revision: 8, libraryMetadata: { removedFromLibraryAt: now } });
    expect(f.vault.calls.map(call => call.method).filter(method => method !== "read" && method !== "exists"))
      .toEqual(["json-roots", "library-activate"]);
  });

  it("does not mint an Undo receipt for a different operation, even when canonical readback would match", async () => {
    const f = await fixture(), write = f.store.writeLibraryRemoval.bind(f.store);
    vi.spyOn(f.store, "writeLibraryRemoval").mockImplementationOnce(async (...args) => ({ ...await write(...args), operationId: "unrelated" }));
    expect(await f.service.setLibraryRemoval!(request(book, true), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.calls.filter(call => call.method === "library-activate")).toHaveLength(1);
  });

  it("does not report a verified commit when the readback has drifted", async () => {
    const f = await fixture(), originalWrite = f.store.writeLibraryRemoval.bind(f.store), write = vi.spyOn(f.store, "writeLibraryRemoval");
    write.mockImplementationOnce(async (...args) => {
      const result = await originalWrite(...args);
      if (result.ok) f.vault.files.set(bookPath, raw({ ...args[0].payload, foreign: "external post-commit change" }));
      return result;
    });
    expect(await f.service.setLibraryRemoval!(request(book, true), context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(value(await f.service.loadBook(bookId, context()))).toMatchObject({ foreign: "external post-commit change", libraryMetadata: { removedFromLibraryAt: now } });
  });
});

/** Model the public SDK without a desktop loader, physical filesystem, or watcher arriving early. */
function sdkFixture() {
  const folders = [V3_ROOT, `${V3_ROOT}/workspace`, `${V3_ROOT}/workspace/books`];
  const file = (path: string) => ({ path, extension: "json", stat: { size: 0, mtime: 1, ctime: 1 } });
  type File = ReturnType<typeof file>;
  const nodes = new Map<string, File | { path: string; children: File[] }>();
  for (const path of folders) nodes.set(path, { path, children: [] });
  nodes.set(V3_MARKER, file(V3_MARKER)); nodes.set(bookPath, file(bookPath));
  const bytes = new Map([[V3_MARKER, raw(marker)], [bookPath, raw(book)]]);
  const listeners = new Set<{ event: string; listener: (node: File) => void }>();
  const hooks: { before?: () => void; after?: () => void } = {};
  let writes = 0;
  const host = {
    adapter: {}, getAbstractFileByPath: (path: string) => nodes.get(path) ?? null,
    readBinary: async (node: File) => Uint8Array.from(bytes.get(node.path)!).buffer,
    on(event: string, listener: (node: File) => void) { const ref = { event, listener }; listeners.add(ref); return ref; },
    offref(ref: { event: string; listener: (node: File) => void }) { listeners.delete(ref); },
    process: vi.fn(async (node: File, transform: (text: string) => string) => {
      hooks.before?.();
      const saved = transform(new TextDecoder().decode(bytes.get(node.path)!));
      bytes.set(node.path, new TextEncoder().encode(saved)); writes++;
      hooks.after?.();
      return saved;
    }),
  };
  const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
  const capture = async () => value(await adapter.captureLibraryRemovalActivation!({ ...context(), bookId }));
  const proposed = raw({ ...book, revision: 8, updatedAt: now, libraryMetadata: { ...book.libraryMetadata, removedFromLibraryAt: now } });
  const replaceMarker = raw({ ...marker, workspaceId: "another-workspace" });
  const emit = (event: string, path: string) => {
    for (const ref of listeners) if (ref.event === event) ref.listener(nodes.get(path) as File);
  };
  return { adapter, host, bytes, nodes, file, hooks, listeners, capture, proposed, replaceMarker, emit, writes: () => writes };
}

describe("Library activation at the public Vault.process boundary", () => {
  it.each([false, true])("binds the real original EPUB without an index-wide scan (source changes=%s)", async drift => {
    const f = sdkFixture();
    const parent = { path: `${V3_ROOT}/library`, children: [] as ReturnType<typeof f.file>[] };
    const source = { ...f.file(sourcePath), extension: "epub", stat: { size: 1, mtime: 1, ctime: 1 }, parent };
    parent.children.push(source);
    f.nodes.set(parent.path, parent);
    f.nodes.set(sourcePath, source);
    f.bytes.set(sourcePath, new TextEncoder().encode("a"));
    f.bytes.set(bookPath, f.proposed);
    const returning = { markerSha256: await sha256Hex(f.bytes.get(V3_MARKER)!), source: book.source };
    const witness = value(await f.adapter.captureLibraryRemovalActivation!({ ...context(), bookId }, returning));
    expect(witness.returning).toEqual(returning);
    if (drift) f.hooks.after = () => { f.bytes.set(sourcePath, new TextEncoder().encode("x")); };
    const restored = raw({ ...book, revision: 9, updatedAt: now });
    const result = await witness.activate(restored, () => true);
    expect(result).toMatchObject(drift ? { ok: false, error: { code: "partial", cause: { observedExpectedBytes: false } } }
      : { ok: true, value: { path: bookPath, activation: "applied" } });
    expect(f.bytes.get(bookPath)).toEqual(restored);
    expect(f.bytes.get(sourcePath)).toEqual(new TextEncoder().encode(drift ? "x" : "a"));
    expect(f.host.process).toHaveBeenCalledOnce();
    expect(f.listeners.size).toBe(0);
  });
  it("uses the same capability without a desktop host, writes only the pinned Book, and consumes its witness", async () => {
    const f = sdkFixture(), witness = await f.capture();
    expect(await witness.activate(f.proposed, () => true)).toMatchObject({ ok: true, value: { path: bookPath, activation: "applied" } });
    expect(f.host.process).toHaveBeenCalledOnce(); expect(f.writes()).toBe(1);
    expect(f.bytes).toEqual(new Map([[V3_MARKER, raw(marker)], [bookPath, f.proposed]]));
    expect(f.listeners.size).toBe(0);
    expect(await witness.activate(f.proposed, () => true)).toMatchObject({ ok: false, error: { code: "stale" } });
  });

  it("compares marker bytes again before dispatch even with the same SDK node and stat", async () => {
    const f = sdkFixture(), witness = await f.capture();
    f.bytes.set(V3_MARKER, f.replaceMarker);
    expect(await witness.activate(f.proposed, () => true)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.host.process).not.toHaveBeenCalled(); expect(f.bytes.get(bookPath)).toEqual(raw(book));
  });

  it.each(["marker-object", "marker-event", "marker-stat", "book-bytes", "retired-runtime"] as const)
  ("rejects %s at the actual callback, before returning a Book proposal", async change => {
    const f = sdkFixture(), witness = await f.capture(); let live = true;
    const external = raw({ ...book, foreign: "external same-revision edit" });
    f.hooks.before = () => {
      if (change === "marker-object") f.nodes.set(V3_MARKER, f.file(V3_MARKER));
      if (change === "marker-event") { f.bytes.set(V3_MARKER, f.replaceMarker); f.emit("modify", V3_MARKER); }
      if (change === "marker-stat") (f.nodes.get(V3_MARKER) as ReturnType<typeof f.file>).stat.mtime++;
      if (change === "book-bytes") f.bytes.set(bookPath, external);
      if (change === "retired-runtime") live = false;
    };
    expect(await witness.activate(f.proposed, () => live)).toMatchObject({ ok: false, error: { code: change === "retired-runtime" ? "cancelled" : "conflict" } });
    expect(f.host.process).toHaveBeenCalledOnce(); expect(f.writes()).toBe(0);
    expect(f.bytes.get(bookPath)).toEqual(change === "book-bytes" ? external : raw(book));
    expect(f.listeners.size).toBe(0);
  });

  it("reports the explicit cross-file limit: an unobserved marker in-place edit can pass the callback but not readback", async () => {
    const f = sdkFixture(), witness = await f.capture();
    f.hooks.before = () => { f.bytes.set(V3_MARKER, f.replaceMarker); };
    expect(await witness.activate(f.proposed, () => true)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.host.process).toHaveBeenCalledOnce(); expect(f.writes()).toBe(1);
    expect(f.bytes.get(bookPath)).toEqual(f.proposed); expect(f.bytes.get(V3_MARKER)).toEqual(f.replaceMarker);
    expect(f.listeners.size).toBe(0);
  });

  it.each(["marker", "book"] as const)("reports partial after post-save %s drift without rolling back external bytes", async target => {
    const f = sdkFixture(), witness = await f.capture(), externalBook = raw({ ...book, foreign: "later external Book" });
    f.hooks.after = () => {
      if (target === "marker") f.nodes.set(V3_MARKER, f.file(V3_MARKER));
      else f.bytes.set(bookPath, externalBook);
    };
    expect(await witness.activate(f.proposed, () => true)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.writes()).toBe(1); expect(f.bytes.get(bookPath)).toEqual(target === "book" ? externalBook : f.proposed);
    expect(f.listeners.size).toBe(0);
  });

  it("never rolls back a dispatched Book save that the host reports as failed", async () => {
    const f = sdkFixture(), witness = await f.capture();
    f.hooks.after = () => { throw new Error("dispatched failure"); };
    expect(await witness.activate(f.proposed, () => true)).toMatchObject({ ok: false, error: { code: "partial", cause: { observedExpectedBytes: true } } });
    expect(f.host.process).toHaveBeenCalledOnce(); expect(f.bytes.get(bookPath)).toEqual(f.proposed);
    expect(f.listeners.size).toBe(0);
  });
});
