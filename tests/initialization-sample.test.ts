// @ts-ignore Node-only acceptance tool; product runtime has no fs dependency.
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { adoptExistingBundledSample, addBundledSample, BUNDLED_SAMPLE, BUNDLED_SAMPLE_THUMBNAIL,
  decodeBundledSample, verifySampleBook, type SampleTarget } from "../src/initialization-sample";
import { bundledSampleEdition } from "../src/initialization-sample-identity";
import { createV3CompositionInput } from "../src/data/v3-composition-input";
import { createV3Runtime } from "../src/data/v3-runtime";
import { V3_DIRECTORIES, V3_MARKER } from "../src/data/v3-paths";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BookSourceRestorePlacement, BookSourceRestorePlacementReceipt } from "../src/data/adapter-contracts";

const context = (): OperationContext => ({ operationId: "initialization-formal-sample", generation: 0, signal: new AbortController().signal });
const hash = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
async function fixture() {
  const vault = new G3MemoryVault(); vault.dirs.add("ob-ebook");
  for (const relative of V3_DIRECTORIES) vault.dirs.add(`ob-ebook/${relative}`);
  vault.files.set(V3_MARKER, new TextEncoder().encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "sample-workspace", createdAt: "2026-11-11T00:00:00.000Z" })));
  const runtime = createV3Runtime("formal-sample-test", { v3DataEnabled: true }, createV3CompositionInput(vault, { kind: "desktop", subscribeLifecycle: () => () => undefined }));
  if (!runtime.ok || !runtime.value.enabled) throw new Error(JSON.stringify(runtime));
  const app = runtime.value.application, initialized = await app.readerDataService.initialize(context());
  if (!initialized.ok || typeof initialized.value.workspaceId !== "string") throw new Error(JSON.stringify(initialized));
  const onLibraryChanged = vi.fn();
  const target: SampleTarget = { root: "ob-ebook", workspaceId: initialized.value.workspaceId, service: app.readerDataService,
    publication: app.publicationService, isCurrent: () => true, onLibraryChanged };
  return { vault, app, target, onLibraryChanged };
}
const snapshot = (vault: G3MemoryVault) => [...vault.files].map(([path, bytes]) => [path, Array.from(bytes)]);
async function removeSampleFromShelf(target: SampleTarget, bookId: string) {
  const operation = { ...context(), bookId };
  const loaded = await target.service.loadBook(bookId, operation);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded));
  const checked = validateBookDocumentV3(loaded.value);
  if (!checked.ok) throw new Error(JSON.stringify(checked));
  const removed = await target.service.setLibraryRemoval?.({ workspaceId: target.workspaceId, bookId, expectedDocument: checked.value, removed: true }, operation);
  if (!removed?.ok || removed.value.kind !== "library-removal-updated" || !removed.value.book.libraryMetadata?.removedFromLibraryAt) {
    throw new Error(JSON.stringify(removed));
  }
  return checked.value;
}
function installSourceRestoreFixture(vault: G3MemoryVault) {
  const adapter = vault as G3MemoryVault & { restoreBookSourceIfAbsent?:
    (request: BookSourceRestorePlacement, context: OperationContext) => Promise<Result<BookSourceRestorePlacementReceipt>> };
  adapter.restoreBookSourceIfAbsent = async (request, operation) => {
    if (operation.signal.aborted || !request.isCurrent()) return errorResult(operation.operationId, createDomainError("cancelled"));
    const scope = await request.verifyScope(operation);
    if (!scope.ok) return scope;
    if (vault.files.has(request.path)) return errorResult(operation.operationId, createDomainError("conflict"));
    vault.files.set(request.path, request.bytes.slice());
    return okResult(operation.operationId, { path: request.path, staging: "cleared" });
  };
}

describe("formal bundled sample through ordinary assets", () => {
  it("matches the durable EPUB hash/size and stores mimetype first without compression", async () => {
    const bytes = decodeBundledSample(), durable = new Uint8Array(await readFile(`assets/initialization-sample/${BUNDLED_SAMPLE.fileName}`));
    expect(Array.from(bytes)).toEqual(Array.from(durable)); expect(bytes.byteLength).toBe(BUNDLED_SAMPLE.byteSize);
    expect(await hash(bytes)).toBe(BUNDLED_SAMPLE.sha256); expect(bytes.byteLength).toBeLessThan(1024 * 1024);
    const view = new DataView(bytes.buffer); expect(view.getUint32(0, true)).toBe(0x04034b50); expect(view.getUint16(8, true)).toBe(0);
    expect(new TextDecoder().decode(bytes.slice(30, 30 + view.getUint16(26, true)))).toBe("mimetype");
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    expect(await zip.file("mimetype")!.async("string")).toBe("application/epub+zip");
    const body = await zip.file("OEBPS/Text/body.xhtml")!.async("string");
    const parsed = new DOMParser().parseFromString(body, "application/xhtml+xml");
    const text: string = (await readFile("assets/initialization-sample/river-bend-notes.txt", "utf8")).trim();
    const headings = Array.from(parsed.querySelectorAll("h2"), node => node.textContent);
    const paragraphs = Array.from(parsed.querySelectorAll("p"), node => node.textContent);
    expect(headings).toEqual(["薄雾里的木桥", "窗台上的河图", "黄昏回程"]);
    expect(paragraphs.slice(1)).toEqual(text.split(/\n\n+/).filter(paragraph => !headings.includes(paragraph)));
    expect(parsed.querySelector("figure img")?.getAttribute("src")).toBe("../illustration.png");
    expect(parsed.querySelector("figcaption")?.textContent).toBe("河湾示意图");
    const nav = await zip.file("OEBPS/nav.xhtml")!.async("string");
    for (const [index, heading] of headings.entries()) {
      expect(nav).toContain(`href="Text/body.xhtml#section-${index + 1}">${heading}</a>`);
    }
    expect(Object.keys(zip.files).some(path => /(?:license\.xhtml|\.(?:woff2?|ttf|otf|js))$/i.test(path))).toBe(false);
    for (const file of Object.values(zip.files).filter(entry => /\.(?:xhtml|opf|ncx|css)$/.test(entry.name))) {
      const localContent = await file.async("string");
      expect(localContent).not.toMatch(/Gutenberg|public domain|沈复|(?:href|src)="https?:/i);
    }
  });
  it("binds all three locally drawn image assets and the sample provenance", async () => {
    const bytes = decodeBundledSample();
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const catalog = JSON.parse(await readFile("assets/initialization-sample/catalog-v4.json", "utf8"));
    expect(Object.keys(zip.files)).toEqual(catalog.resources.map((entry: { path: string }) => entry.path));
    for (const entry of catalog.resources) {
      const data = await zip.file(entry.path)!.async("uint8array");
      expect(await hash(data), entry.path).toBe(entry.sha256);
      expect(data.length, entry.path).toBe(entry.bytes);
    }
    const picture = new Uint8Array(await readFile("assets/initialization-sample/cover-v4.png"));
    const thumbnail = new Uint8Array(await readFile("assets/initialization-sample/thumbnail-v4.png"));
    const illustration = new Uint8Array(await readFile("assets/initialization-sample/illustration-v4.png"));
    expect(await zip.file("OEBPS/cover.png")!.async("uint8array")).toEqual(picture);
    expect(await zip.file("OEBPS/illustration.png")!.async("uint8array")).toEqual(illustration);
    expect(BUNDLED_SAMPLE_THUMBNAIL).toBe(`data:image/png;base64,${btoa(String.fromCharCode(...thumbnail))}`);
    const sources = await zip.file("OEBPS/Text/sources.xhtml")!.async("string");
    expect(sources).toContain("为 GlossTrail 编写的原创中文短篇，创作过程使用 AI 辅助");
    expect(sources).toContain("项目的几何绘图程序离线绘制");
    const packageOpf = await zip.file("OEBPS/package.opf")!.async("string");
    expect(packageOpf).toContain("urn:ob-ebook:sample:river-bend-notes:v4");
    expect(packageOpf).toContain("<dc:language>zh-Hans</dc:language>");
    expect(packageOpf).toContain('href="cover.png" media-type="image/png" properties="cover-image"');
    expect(packageOpf).toContain('href="illustration.png" media-type="image/png"');
    expect(Object.keys(zip.files).filter(path => /\.(?:png|jpe?g|gif|webp|svg)$/i.test(path)))
      .toEqual(["OEBPS/cover.png", "OEBPS/illustration.png"]);
    expect(BUNDLED_SAMPLE.contentVersion).toBe(4);
  });
  it("recognizes every known edition by the exact hash and size", () => {
    const history = [
      { contentVersion: 1, byteSize: 36898, sha256: "38646eb371a0b291b0a5bd871d51f94305f3892d6cca79e4ad1896e343a974a7" },
      { contentVersion: 2, byteSize: 37177, sha256: "a31f14b6de5ed537c55d8569bf2a3b133fe9e4335d579d1bfd946396ba63fa59" },
      { contentVersion: 3, byteSize: 17487, sha256: "1e97b27e2a4218634e820bbb841a7da3e23461577cd83acdf854123db47bac40" },
    ];
    for (const sample of [...history, BUNDLED_SAMPLE]) {
      expect(bundledSampleEdition(sample)).toBe(sample.contentVersion);
      expect(bundledSampleEdition({ ...sample, byteSize: sample.byteSize + 1 })).toBeNull();
      expect(bundledSampleEdition({ ...sample, sha256: "0".repeat(64) })).toBeNull();
    }
  });
  it("does not decode the EPUB merely by importing its module", async () => {
    vi.resetModules(); const decode = vi.spyOn(globalThis, "atob");
    try { await import("../src/initialization-sample"); expect(decode).not.toHaveBeenCalled(); }
    finally { decode.mockRestore(); }
  });
  it("ordinarily imports a real opaque bookId and exposes real text, navigation and source cover", async () => {
    const f = await fixture();
    try {
      const result = await addBundledSample(f.target, context()); expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok || result.value.kind !== "ready") throw new Error(JSON.stringify(result));
      expect(result.value.bookId).toMatch(/^[0-9a-f-]{36}$/i); expect(result.value.bookId).not.toBe(BUNDLED_SAMPLE.sampleId); expect(result.value.existing).toBe(false);
      expect(f.onLibraryChanged.mock.calls).toEqual([[result.value.bookId]]);
      const book = await f.target.service.loadBook(result.value.bookId, context()); expect(book.ok).toBe(true);
      if (!book.ok) throw new Error(JSON.stringify(book));
      expect(book.value).toMatchObject({ bookId: result.value.bookId, metadata: { title: BUNDLED_SAMPLE.title, authors: [BUNDLED_SAMPLE.author] }, annotations: [], source: { sha256: BUNDLED_SAMPLE.sha256, byteSize: BUNDLED_SAMPLE.byteSize } });
      const path = (book.value.source as { path: string }).path;
      expect(await hash(f.vault.files.get(`ob-ebook/${path}`)!)).toBe(BUNDLED_SAMPLE.sha256);
      expect([...f.vault.files.keys()].some(path => /^ob-ebook\/notes\/.+\.md$/.test(path))).toBe(false);
      const cover = await f.app.publicationService.readCover!({ sourceId: result.value.bookId, format: "epub", relativePath: path }, context());
      expect(cover).toMatchObject({ ok: true, value: expect.stringMatching(/^data:image\/png;base64,/) });
      const opened = await f.app.publicationService.open({ sourceId: result.value.bookId, format: "epub", relativePath: path }, context(), { expectedSha256: BUNDLED_SAMPLE.sha256 });
      if (!opened.ok) throw new Error(JSON.stringify(opened));
      try {
        expect(opened.value.navigation().entries.length).toBeGreaterThanOrEqual(3);
        const serialized = JSON.stringify(opened.value.content!()); expect(serialized).toContain("河水在这里拐弯"); expect(serialized).toContain("河水仍在拐弯。");
      } finally { expect((await opened.value.close(context())).ok).toBe(true); }
    } finally { f.target.service.dispose?.(); }
  });
  it("reuses a normal import without rewriting any existing asset or inventing sample records", async () => {
    const f = await fixture();
    try {
      const first = await f.target.service.importBook({ fileName: "ordinary-user-file.epub", bytes: decodeBundledSample() }, context());
      if (!first.ok || first.value.kind !== "imported") throw new Error(JSON.stringify(first));
      const before = snapshot(f.vault), repeated = await addBundledSample(f.target, context());
      expect(repeated).toMatchObject({ ok: true, value: { kind: "ready", existing: true, bookId: first.value.bookId } }); expect(snapshot(f.vault)).toEqual(before);
      expect(f.onLibraryChanged).not.toHaveBeenCalled();
    } finally { f.target.service.dispose?.(); }
  });
  it("does not adopt a same-title book with different content", async () => {
    const f = await fixture();
    try {
      const zip = await JSZip.loadAsync(decodeBundledSample()), body = await zip.file("OEBPS/Text/body.xhtml")!.async("string");
      zip.file("OEBPS/Text/body.xhtml", body.replace("河水在这里拐弯", "另一个版本的正文"));
      const other = await f.target.service.importBook({ fileName: "same-title.epub", bytes: await zip.generateAsync({ type: "uint8array" }) }, context());
      if (!other.ok || other.value.kind !== "imported") throw new Error(JSON.stringify(other));
      const before = snapshot(f.vault), result = await addBundledSample(f.target, context());
      if (!result.ok || result.value.kind !== "ready") throw new Error(JSON.stringify(result));
      expect(result.value.existing).toBe(false); expect(result.value.bookId).not.toBe(other.value.bookId);
      for (const [path, bytes] of before) expect(Array.from(f.vault.files.get(path as string)!)).toEqual(bytes);
    } finally { f.target.service.dispose?.(); }
  });
  it("requires an explicit book choice when ordinary duplicate rules find multiple existing identities", async () => {
    const f = await fixture();
    try {
      const first = await f.target.service.importBook({ fileName: "first.epub", bytes: decodeBundledSample() }, context());
      const second = await f.target.service.importBook({ fileName: "second.epub", bytes: decodeBundledSample(), duplicateDecision: "separate-copy" }, context());
      if (!first.ok || first.value.kind !== "imported" || !second.ok || second.value.kind !== "imported") throw new Error(JSON.stringify({ first, second }));
      const before = snapshot(f.vault), result = await addBundledSample(f.target, context());
      expect(result).toMatchObject({ ok: true, value: { kind: "choose-existing", bookIds: expect.arrayContaining([first.value.bookId, second.value.bookId]) } });
      expect(snapshot(f.vault)).toEqual(before);
    } finally { f.target.service.dispose?.(); }
  });
  it("explicitly restores the registered source and re-shelves an off-shelf same-version sample", async () => {
    const f = await fixture(); installSourceRestoreFixture(f.vault);
    try {
      const first = await addBundledSample(f.target, context());
      if (!first.ok || first.value.kind !== "ready") throw new Error(JSON.stringify(first));
      const beforeRemovalResult = await f.target.service.loadBook(first.value.bookId, context());
      if (!beforeRemovalResult.ok) throw new Error(JSON.stringify(beforeRemovalResult));
      const beforeRemoval = validateBookDocumentV3(beforeRemovalResult.value);
      if (!beforeRemoval.ok) throw new Error(JSON.stringify(beforeRemoval));
      const sourcePath = `ob-ebook/${beforeRemoval.value.source.path}`;
      await removeSampleFromShelf(f.target, first.value.bookId);
      f.vault.files.delete(sourcePath);
      f.onLibraryChanged.mockClear();

      const result = await addBundledSample(f.target, context());
      expect(result).toMatchObject({ ok: true, value: { kind: "ready", existing: true, bookId: first.value.bookId } });
      expect(f.onLibraryChanged.mock.calls).toEqual([[first.value.bookId]]);
      const restoredResult = await f.target.service.loadBook(first.value.bookId, context());
      if (!restoredResult.ok) throw new Error(JSON.stringify(restoredResult));
      const restored = validateBookDocumentV3(restoredResult.value);
      expect(restored).toMatchObject({ ok: true, value: { bookId: first.value.bookId, source: beforeRemoval.value.source,
        metadata: beforeRemoval.value.metadata, annotations: beforeRemoval.value.annotations } });
      if (!restored.ok) throw new Error(JSON.stringify(restored));
      expect(restored.value.libraryMetadata?.removedFromLibraryAt).toBeUndefined();
      expect(await hash(f.vault.files.get(sourcePath)!)).toBe(BUNDLED_SAMPLE.sha256);
      expect([...f.vault.files.keys()].filter(path => path === sourcePath)).toHaveLength(1);
    } finally { f.target.service.dispose?.(); }
  });
  it("does not re-shelf an ambiguous same-version duplicate until an identity is explicitly chosen", async () => {
    const f = await fixture(); installSourceRestoreFixture(f.vault);
    try {
      const first = await f.target.service.importBook({ fileName: "first-sample.epub", bytes: decodeBundledSample() }, context());
      const second = await f.target.service.importBook({ fileName: "second-sample.epub", bytes: decodeBundledSample(), duplicateDecision: "separate-copy" }, context());
      if (!first.ok || first.value.kind !== "imported" || !second.ok || second.value.kind !== "imported") throw new Error(JSON.stringify({ first, second }));
      const book = await removeSampleFromShelf(f.target, first.value.bookId);
      const sourcePath = `ob-ebook/${book.source.path}`;
      f.vault.files.delete(sourcePath);
      const beforeChoice = snapshot(f.vault), pendingChoice = await addBundledSample(f.target, context());
      expect(pendingChoice).toMatchObject({ ok: true, value: { kind: "choose-existing", bookIds: expect.arrayContaining([first.value.bookId, second.value.bookId]) } });
      expect(snapshot(f.vault)).toEqual(beforeChoice); expect(f.onLibraryChanged).not.toHaveBeenCalled();

      const chosen = await adoptExistingBundledSample(f.target, first.value.bookId, context());
      expect(chosen).toMatchObject({ ok: true, value: { kind: "ready", existing: true, bookId: first.value.bookId } });
      expect(f.onLibraryChanged.mock.calls).toEqual([[first.value.bookId]]);
      const restoredResult = await f.target.service.loadBook(first.value.bookId, context());
      if (!restoredResult.ok) throw new Error(JSON.stringify(restoredResult));
      const restored = validateBookDocumentV3(restoredResult.value);
      expect(restored).toMatchObject({ ok: true, value: { bookId: first.value.bookId, source: book.source } });
      if (!restored.ok) throw new Error(JSON.stringify(restored));
      expect(restored.value.libraryMetadata?.removedFromLibraryAt).toBeUndefined();
      expect(await hash(f.vault.files.get(sourcePath)!)).toBe(BUNDLED_SAMPLE.sha256);
    } finally { f.target.service.dispose?.(); }
  });
  it("does not create a new identity or restore a missing original based on a matching SHA", async () => {
    const f = await fixture();
    try {
      const first = await addBundledSample(f.target, context()); if (!first.ok || first.value.kind !== "ready") throw new Error(JSON.stringify(first));
      const book = await f.target.service.loadBook(first.value.bookId, context()); if (!book.ok) throw new Error(JSON.stringify(book));
      const sourcePath = `ob-ebook/${(book.value.source as { path: string }).path}`; f.vault.files.delete(sourcePath);
      const before = snapshot(f.vault), repeated = await addBundledSample(f.target, context());
      expect(repeated).toMatchObject({ ok: true, value: { kind: "source-unavailable", bookId: first.value.bookId } });
      expect(snapshot(f.vault)).toEqual(before); expect(f.vault.files.has(sourcePath)).toBe(false);
    } finally { f.target.service.dispose?.(); }
  });
  it("does not decode or import after the captured target becomes stale", async () => {
    const f = await fixture(), decode = vi.spyOn(globalThis, "atob"), importing = vi.spyOn(f.target.service, "importBook");
    try {
      const before = snapshot(f.vault), result = await addBundledSample({ ...f.target, isCurrent: () => false }, context());
      expect(result).toMatchObject({ ok: false, error: { code: "stale" } }); expect(decode).not.toHaveBeenCalled(); expect(importing).not.toHaveBeenCalled(); expect(snapshot(f.vault)).toEqual(before);
    } finally { decode.mockRestore(); f.target.service.dispose?.(); }
  });

  it("closes the real verification publication independently after the requesting operation is cancelled", async () => {
    const f = await fixture(), controller = new AbortController();
    try {
      const added = await addBundledSample(f.target, context());
      if (!added.ok || added.value.kind !== "ready") throw new Error(JSON.stringify(added));
      const { bookId } = added.value, before = snapshot(f.vault);
      f.onLibraryChanged.mockClear();
      const owner = f.target.publication;
      const closed = vi.fn((operation: OperationContext) => {
        expect(operation).toMatchObject({ bookId, operationId: "verify-sample" });
        expect(operation.signal).not.toBe(controller.signal);
        expect(operation.signal.aborted).toBe(false);
      });
      const open = vi.fn<typeof owner.open>(async (...args) => {
        const result = await owner.open(...args);
        if (!result.ok) throw new Error(JSON.stringify(result));
        const handle = result.value;
        controller.abort();
        return okResult(result.operationId, { ...handle, async close(operation: OperationContext) {
          const receipt = await handle.close(operation);
          expect(receipt.ok).toBe(true);
          closed(operation);
          return receipt;
        } });
      });
      const result = await verifySampleBook({ ...f.target, publication: { ...owner, open } }, bookId,
        { ...context(), operationId: "verify-sample", signal: controller.signal });
      expect(result).toMatchObject({ ok: false, operationId: "verify-sample", error: { code: "cancelled" } });
      expect(open).toHaveBeenCalledOnce();
      expect(closed).toHaveBeenCalledOnce();
      expect(f.onLibraryChanged).not.toHaveBeenCalled();
      expect(snapshot(f.vault)).toEqual(before);
    } finally { f.target.service.dispose?.(); }
  });

  it("reports only the committed source when the workspace retires before re-shelving", async () => {
    const f = await fixture(); installSourceRestoreFixture(f.vault);
    try {
      const first = await addBundledSample(f.target, context());
      if (!first.ok || first.value.kind !== "ready") throw new Error(JSON.stringify(first));
      const { bookId } = first.value, book = await removeSampleFromShelf(f.target, bookId);
      const sourcePath = `ob-ebook/${book.source.path}`;
      f.vault.files.delete(sourcePath);
      f.onLibraryChanged.mockClear();
      let active = true;
      const service = f.target.service;
      const restore = service.restoreBookSource?.bind(service);
      if (!restore) throw new Error("Missing ordinary source restore fixture");
      const membership = vi.fn();
      const capturedService = { ...service, loadBook: service.loadBook.bind(service), setLibraryRemoval: membership,
        restoreBookSource: async (...args: Parameters<typeof restore>) => {
          const receipt = await restore(...args);
          expect(receipt).toMatchObject({ ok: true, value: { kind: "book-source-restored", status: "restored", bookId } });
          active = false;
          return receipt;
        } };
      const result = await adoptExistingBundledSample({ ...f.target, service: capturedService, isCurrent: () => active }, bookId, context());
      expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(membership).not.toHaveBeenCalled();
      expect(f.onLibraryChanged.mock.calls).toEqual([[bookId]]);
      expect(await hash(f.vault.files.get(sourcePath)!)).toBe(BUNDLED_SAMPLE.sha256);
      const retained = await service.loadBook(bookId, context());
      expect(retained).toMatchObject({ ok: true, value: { bookId, libraryMetadata: { removedFromLibraryAt: expect.any(String) } } });
    } finally { f.target.service.dispose?.(); }
  });
});
