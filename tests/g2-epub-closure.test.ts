// @ts-ignore Vitest uses Node without Node ambient types.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { okResult, type OperationContext } from "../src/data/contracts";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { createPublicationService } from "../src/data/publication-service";
import { createReaderDataService } from "../src/data/reader-data-service";
import { formatG2LibraryImportFailure } from "../src/data/g2-library-import";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { isImportStageRoot, V3_ARTIFACTS } from "../src/data/v3-paths";

const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const bookId = "12345678-1234-4234-8234-123456789abc";
function composed(vault: G3MemoryVault) {
  const store = new V3WorkspaceStore(vault);
  const publication = createPublicationService("closure", { adapters: [new EpubPublicationAdapter(vault)] });
  if (!publication.ok) throw new Error("publication composition failed");
  return { store, publication: publication.value, data: createReaderDataService({
    workspaceStore: store, publicationService: publication.value, newBookId: () => bookId,
    now: () => "2026-09-23T00:00:00.000Z",
  }) };
}

const bytes = new Uint8Array(await readFile("tests/fixtures/epub-basic-zh-en.epub"));
const expectedSha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (byte) => byte.toString(16).padStart(2, "0")).join("");

describe("G2 EPUB composed closure", () => {
  it("imports fixture metadata, verifies source/state and reopens by SHA after restart", async () => {
    const vault = new G3MemoryVault();
    const first = composed(vault);
    expect((await first.data.initialize(context())).ok).toBe(true);
    const metadata = await first.publication.inspectBytes!(bytes, "epub", context());
    expect(metadata.ok).toBe(true);
    if (!metadata.ok) return;
    const imported = await first.data.importBook({ fileName: "24-2--872f5daf.epub  ", bytes }, context());
    expect(imported).toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    const title = metadata.value.title;
    expect(title).not.toBe("24-2--872f5daf");
    if (!imported.ok || imported.value.kind !== "imported") return;
    const validated = validateBookDocumentV3(imported.value.book);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const document = validated.value;
    expect(document.metadata.title).toBe(title);
    expect(document.source).toMatchObject({ sha256: expectedSha, byteSize: bytes.byteLength });
    expect(document.note.path).toMatch(/^notes\/[^/]+\.md$/);
    expect(vault.files.get(`ob-ebook/${document.source.path}`)).toEqual(bytes);
    expect(vault.files.has(`ob-ebook/workspace/states/${bookId}.json`)).toBe(true);
    expect(vault.files.has(`ob-ebook/workspace/books/${bookId}.json`)).toBe(true);
    expect([...vault.files.keys()].filter(path => path.endsWith(".md"))).toEqual([`ob-ebook/${document.note.path}`]);
    expect(new TextDecoder().decode(vault.files.get(`ob-ebook/${document.note.path}`))).toContain(`bookId: ${bookId}\n`);
    const retainedStage = [...vault.dirs].find(isImportStageRoot)!;
    expect(retainedStage).toBeDefined();
    expect(retainedStage.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-import-`)).toBe(true);
    expect([...vault.dirs].filter((path) => path === retainedStage || path.startsWith(`${retainedStage}/`)).sort())
      .toEqual([retainedStage, `${retainedStage}/library`, `${retainedStage}/workspace`].sort());
    expect([...vault.files.keys()].filter((path) => path.startsWith(`${retainedStage}/`)).sort())
      .toEqual([`${retainedStage}/workspace/import.json`, `${retainedStage}/workspace/import-source.json`, `${retainedStage}/workspace/import-note.json`, `${retainedStage}/workspace/import-settled.json`].sort());
    const descriptor = JSON.parse(new TextDecoder().decode(vault.files.get(`${retainedStage}/workspace/import.json`)));
    expect(descriptor.book).toEqual(document);
    const terminal = JSON.parse(new TextDecoder().decode(vault.files.get(`${retainedStage}/workspace/import-settled.json`)));
    expect(terminal).toMatchObject({ kind: "ob-ebook-import-settled", attemptId: descriptor.attemptId, bookId });
    const restarted = composed(vault);
    expect((await restarted.data.initialize(context())).ok).toBe(true);
    expect(await restarted.data.listBooks(context())).toMatchObject({ ok: true, value: [{ bookId, metadata: { title } }] });
    expect(await restarted.data.loadBook(bookId, context())).toMatchObject({ ok: true, value: { bookId, source: { sha256: expectedSha } } });
    expect(await restarted.store.readState(bookId, context())).toMatchObject({ ok: true, value: { bookId, revision: 0 } });
    const opened = await restarted.publication.open({ sourceId: bookId, format: "epub", relativePath: document.source.path }, context(), { expectedSha256: expectedSha });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.value.metadata().title).toBe(title);
      expect(opened.value.content?.().length).toBeGreaterThan(0);
      expect((await opened.value.close(context())).ok).toBe(true);
    }
  });
  it("keeps a long Chinese OPF title readable in the source path after restart", async () => {
    const title = "21世纪货币政策（2022年诺贝尔经济学奖得主本·伯南克新作，重磅解读21世纪美联储与货币政策。从大萧条到大流行，美联储走出历次危机与经济衰退的经验教训）";
    const zip = await JSZip.loadAsync(bytes);
    const packagePath = "OEBPS/content.opf";
    const packageXml = await zip.file(packagePath)!.async("string");
    expect(packageXml).toMatch(/<dc:title>[\s\S]*?<\/dc:title>/);
    zip.file(packagePath, packageXml.replace(/<dc:title>[\s\S]*?<\/dc:title>/, `<dc:title>${title}</dc:title>`));
    const chineseBytes = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
    const vault = new G3MemoryVault();
    const first = composed(vault);
    expect((await first.data.initialize(context())).ok).toBe(true);
    const imported = await first.data.importBook({ fileName: "21-2022-21.epub", bytes: chineseBytes }, context());
    expect(imported).toMatchObject({ ok: true, value: { kind: "imported", book: { metadata: { title } } } });
    if (!imported.ok || imported.value.kind !== "imported") return;
    const validated = validateBookDocumentV3(imported.value.book);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const document = validated.value;
    expect(document.source.path).toBe("library/21世纪货币政策(2022年诺贝尔经济学奖得主本·伯南克新作,重磅解读21世纪美联储与货币政策.epub");
    expect(document.note.path).toBe(`notes/${document.source.path.slice("library/".length, -".epub".length)}.md`);
    expect(vault.files.get(`ob-ebook/${document.source.path}`)).toEqual(chineseBytes);
    const restarted = composed(vault);
    expect((await restarted.data.initialize(context())).ok).toBe(true);
    expect(await restarted.data.listBooks(context())).toMatchObject({ ok: true, value: [{ bookId, metadata: { title } }] });
    const reopened = await restarted.publication.open({
      sourceId: bookId, format: "epub", relativePath: document.source.path,
    }, context(), { expectedSha256: document.source.sha256 });
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect((await reopened.value.close(context())).ok).toBe(true);
  });

  it("keeps BookDocument and ReadingState when opening a missing source", async () => {
    const vault = new G3MemoryVault();
    const first = composed(vault);
    expect((await first.data.initialize(context())).ok).toBe(true);
    const imported = await first.data.importBook({ fileName: "fixture.epub", bytes }, context());
    expect(imported).toMatchObject({ ok: true, value: { kind: "imported", bookId } });
    if (!imported.ok || imported.value.kind !== "imported") return;

    const validated = validateBookDocumentV3(imported.value.book);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const document = validated.value;
    const initialState = await first.store.readState(bookId, context());
    expect(initialState.ok).toBe(true);
    if (!initialState.ok) return;

    const activeSourcePath = `ob-ebook/${document.source.path}`;
    expect(vault.files.get(activeSourcePath)).toEqual(bytes);
    expect(vault.files.delete(activeSourcePath)).toBe(true);

    const restarted = composed(vault);
    expect((await restarted.data.initialize(context())).ok).toBe(true);
    expect(await restarted.data.listBooks(context())).toMatchObject({
      ok: true, value: [{ bookId, metadata: document.metadata }],
    });
    const loaded = await restarted.data.loadBook(bookId, context());
    expect(loaded).toMatchObject({ ok: true, value: { bookId, source: document.source } });
    if (!loaded.ok) return;
    const loadedDocumentResult = validateBookDocumentV3(loaded.value);
    expect(loadedDocumentResult.ok).toBe(true);
    if (!loadedDocumentResult.ok) return;
    const loadedDocument = loadedDocumentResult.value;
    const stateBeforeOpen = await restarted.store.readState(bookId, context());
    expect(stateBeforeOpen.ok).toBe(true);
    if (!stateBeforeOpen.ok) return;
    expect(stateBeforeOpen.value).toEqual(initialState.value);

    const bookSnapshotPath = `ob-ebook/workspace/books/${bookId}.json`;
    const stateSnapshotPath = `ob-ebook/workspace/states/${bookId}.json`;
    const bookBytesBeforeOpen = vault.files.get(bookSnapshotPath)?.slice();
    const stateBytesBeforeOpen = vault.files.get(stateSnapshotPath)?.slice();
    expect(bookBytesBeforeOpen).toBeDefined();
    expect(stateBytesBeforeOpen).toBeDefined();

    const openContext = context();
    const opened = await restarted.publication.open({
      sourceId: loadedDocument.bookId, format: "epub", relativePath: loadedDocument.source.path,
    }, openContext, { expectedSha256: loadedDocument.source.sha256 });
    expect(opened).toMatchObject({
      ok: false, operationId: openContext.operationId, error: { code: "missing", retryable: false },
    });
    expect(opened).not.toHaveProperty("value");

    expect(vault.files.has(bookSnapshotPath)).toBe(true);
    expect(vault.files.get(bookSnapshotPath)).toEqual(bookBytesBeforeOpen);
    expect(vault.files.has(stateSnapshotPath)).toBe(true);
    expect(vault.files.get(stateSnapshotPath)).toEqual(stateBytesBeforeOpen);
    expect(await restarted.data.loadBook(bookId, context())).toMatchObject({ ok: true, value: loaded.value });
    expect(await restarted.store.readState(bookId, context())).toMatchObject({ ok: true, value: initialState.value });
    expect(vault.files.has(activeSourcePath)).toBe(false);
  });

  it.each(["corrupt bytes", "missing title"])(
    "does not publish a BookDocument or source for a valid-name .epub with %s",
    async (failureKind) => {
      const vault = new G3MemoryVault(); const services = composed(vault);
      await services.data.initialize(context());
      let importBytes = new Uint8Array([1, 2, 3]);
      if (failureKind === "missing title") {
        const zip = await JSZip.loadAsync(bytes);
        const packagePath = "OEBPS/content.opf";
        const packageXml = await zip.file(packagePath)!.async("string");
        expect(packageXml).toMatch(/<dc:title>[\s\S]*?<\/dc:title>/);
        zip.file(packagePath, packageXml.replace(/<dc:title>[\s\S]*?<\/dc:title>/, ""));
        importBytes = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
      }

      const result = await services.data.importBook({ fileName: "broken.epub", bytes: importBytes }, context());

      expect(result).toMatchObject({ ok: false, error: { code: "failed", message: "EPUB parsing or cleanup failed" } });
      if (!result.ok) {
        expect(formatG2LibraryImportFailure("broken.epub", result.error))
          .toBe("Could not import EPUB: the file may be invalid, incomplete, or missing required metadata.");
      }
      expect([...vault.files.keys()].filter((path) => path.startsWith("ob-ebook/library/") && path.endsWith(".epub")))
        .toEqual([]);
      expect([...vault.files.keys()].filter((path) => path.startsWith("ob-ebook/workspace/books/")))
        .toEqual([]);
      const listingContext = context();
      expect(await services.data.listBooks(listingContext)).toEqual(okResult(listingContext.operationId, []));
    },
  );
});
