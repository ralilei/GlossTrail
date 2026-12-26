import JSZip from "jszip";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../../src/anchor";
import { createV3BookNotes } from "../../src/data/book-notes-adapter-v3";
import { createDomainError, EPUB_TEXT_NORMALIZATION, type OperationContext, type Result } from "../../src/data/contracts";
import { createV3ReaderDataService } from "../../src/data/v3-reader-data-service";
import { createPublicationService } from "../../src/data/publication-service";
import { readerDataCommandForIntent } from "../../src/data/reader-data-contracts";
import type { PublicationContentNode } from "../../src/data/publication-contracts";
import { validateBookDocumentV3 } from "../../src/data/v3-models";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT, v3BookPath } from "../../src/data/v3-paths";
import { V3WorkspaceStore } from "../../src/data/workspace-store";
import { EpubPublicationAdapter } from "../../src/publication/epub-publication-adapter";
import { G3MemoryVault } from "./g3-memory-vault";

export const G4_FIXTURE_VARIANTS = ["normal", "pending-create-missing", "pending-create-present", "pending-delete-present", "pending-delete-absent"] as const;
export type G4FixtureVariant = typeof G4_FIXTURE_VARIANTS[number];

function value<T>(result: Result<T>): T {
  if (!result.ok) throw Object.assign(new Error(JSON.stringify(result)), { cause: result.error.cause });
  return result.value;
}

function checkedBook(document: unknown) {
  const checked = validateBookDocumentV3(document);
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  return checked.value;
}

export function g4FixtureContext(bookId?: string): OperationContext {
  return { operationId: "g4-isolated-fixture", ...(bookId ? { bookId } : {}), generation: 0, signal: new AbortController().signal };
}

export function g4FixturePorts(vault: G3MemoryVault) {
  const store = new V3WorkspaceStore(vault);
  const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store });
  const publication = value(createPublicationService("g4-fixture-publication", { adapters: [new EpubPublicationAdapter(vault)] }));
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication });
  return { store, notes, publication, service };
}

async function source(copy: number, paragraphs: number): Promise<Uint8Array> {
  const zip = new JSZip();
  const date = new Date("2026-10-14T00:00:00.000Z");
  const put = (path: string, text: string) => zip.file(path, text, { date });
  zip.file("mimetype", "application/epub+zip", { compression: "STORE", date });
  put("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  put("OEBPS/content.opf", `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">g4-${copy}</dc:identifier><dc:title>G4 Same Title</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-10-14T00:00:00Z</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`);
  put("OEBPS/chapter.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>G4 Same Title</title></head><body><h1>G4 Chapter</h1>${Array.from({ length: paragraphs }, (_, index) => `<p>G4 passage ${copy}-${index}. Unicode 中文 🚀 and a repeatable paragraph for navigation.</p>`).join("")}</body></html>`);
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

export function renderFixtureNode(node: PublicationContentNode): Node {
  if (node.kind === "text") return document.createTextNode(node.text);
  const element = document.createElement(node.kind === "image" ? "img" : node.tag);
  if (node.kind === "element") for (const child of node.children) element.appendChild(renderFixtureNode(child));
  return element;
}

/** Generate legal pending bytes through real commands; faults never reach production or a user Vault. */
export async function createG4RuntimeFixture(variant: G4FixtureVariant, paragraphs = 24, bookCount = 2, ownership: "paired" | "embedded" = "paired") {
  if (!G4_FIXTURE_VARIANTS.includes(variant) || !Number.isInteger(paragraphs) || paragraphs < 2 || paragraphs > 10000) {
    throw new Error("invalid G4 fixture variant or paragraph count");
  }
  // Synthetic tool bound, not a supported-library capacity or product limit.
  if (!Number.isSafeInteger(bookCount) || bookCount < 2 || bookCount > 100) throw new Error("invalid G4 fixture book count");
  const vault = new G3MemoryVault();
  // This shared protocol fixture models file activation, not whole-directory rename.
  vault.dirs.add(V3_ROOT);
  for (const relative of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${relative}`);
  vault.files.set(V3_MARKER, new TextEncoder().encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    ...(ownership === "embedded" ? { schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" } : { schemaVersion: 1 }), workspaceId: crypto.randomUUID(), createdAt: new Date().toISOString() })));
  const ports = g4FixturePorts(vault);
  value(await ports.service.initialize(g4FixtureContext()));
  const books = [];
  for (let copy = 1; copy <= bookCount; copy++) {
    const imported = value(await ports.service.importBook({ bytes: await source(copy, paragraphs), fileName: `g4-${copy}.epub` }, g4FixtureContext()));
    if (imported.kind !== "imported") throw new Error("synthetic sources unexpectedly collided");
    books.push(imported.bookId);
  }
  const bookId = books[0];
  const context = g4FixtureContext(bookId);
  const book = checkedBook(value(await ports.store.readBook(bookId, context)));
  const handle = value(await ports.publication.open({ sourceId: bookId, format: "epub", relativePath: book.source.path }, context, { expectedSha256: book.source.sha256 }));
  let locator;
  let pendingLocator;
  try {
    if (!handle.content) throw new Error("fixture requires EPUB content");
    const section = handle.content()[0];
    const root = document.createElement("div");
    for (const node of section.nodes) root.appendChild(renderFixtureNode(node));
    const map = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const start = map.text.indexOf("G4 passage");
    locator = captureEpubTextLocatorAt(map, start, start + "G4 passage 1-0.".length, "highlight");
    const secondStart = map.text.indexOf("G4 passage 1-1.");
    pendingLocator = captureEpubTextLocatorAt(map, secondStart, secondStart + "G4 passage 1-1.".length, "highlight");
    if (start < 0 || secondStart < 0 || !locator || !pendingLocator) throw new Error("fixture passage was not captured");
  } finally { value(await handle.close(context)); }
  const annotationId = crypto.randomUUID();
  value(await ports.service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId,
    expectedRevision: book.revision, expectedSource: { ...book.source }, locator, sectionPath: ["G4 Chapter"] }), context));
  const unit = value(await ports.notes.load(bookId, context)).units.find((item) => item.annotationId === annotationId)!;
  value(await ports.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId, annotationId,
    expectedEntryHash: unit.entryHash, userMarkdown: "G4 用户原始笔记 🚀\n\n```text\nKeep this code and EOL.\n```" }), context));
  const notePath = `${V3_ROOT}/${book.note.path}`;
  const freeArea = "\n# G4 user free area\nDo not rewrite 用户自由区.\n";
  const original = vault.files.get(notePath)!;
  const suffix = new TextEncoder().encode(freeArea);
  const withFree = new Uint8Array(original.length + suffix.length);
  withFree.set(original); withFree.set(suffix, original.length); vault.files.set(notePath, withFree);
  let targetId = annotationId;
  let failureCode: string | undefined;
  let injected = false;
  if (variant !== "normal") {
    const creation = variant.startsWith("pending-create");
    if (creation) targetId = crypto.randomUUID();
    vault.hook = (call, phase) => {
      if (injected || phase !== "before") return;
      const noteActivation = call.method === "activate" && call.path === notePath;
      const finalBookActivation = call.method === "rename" && call.next === v3BookPath(bookId, "books") && (() => {
        const proposed = checkedBook(JSON.parse(new TextDecoder().decode(vault.files.get(call.path)!)));
        return creation ? proposed.annotations.some((item) => item.annotationId === targetId && item.projectionState === "consistent")
          : proposed.tombstones?.some((item) => item.annotationId === targetId && item.status === "finalized");
      })();
      if ((variant === "pending-create-missing" || variant === "pending-delete-present") ? noteActivation : finalBookActivation) {
        injected = true;
        return createDomainError("failed", { message: `controlled G4 fixture boundary: ${variant}` });
      }
    };
    try {
      const current = checkedBook(value(await ports.store.readBook(bookId, context)));
      const result = creation
        ? await ports.service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId: targetId,
          expectedRevision: current.revision, expectedSource: { ...current.source }, locator: pendingLocator, sectionPath: ["G4 Chapter"] }), context)
        : await ports.service.apply(readerDataCommandForIntent({ kind: "remove-highlight-and-note", bookId, annotationId,
          expectedEntryHash: value(await ports.notes.load(bookId, context)).units.find((item) => item.annotationId === annotationId)!.entryHash,
          confirmed: true }), context);
      if (result.ok || result.error.code !== "partial" || !injected) throw new Error("fixture did not reach the intended partial boundary");
      failureCode = result.error.code;
    } finally { vault.hook = undefined; }
  }
  const finalBook = value(await ports.store.readBook(bookId, context));
  const checked = validateBookDocumentV3(finalBook);
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  return { variant, vault, ...ports, bookId, otherBookId: books[1], annotationId: targetId, notePath,
    freeArea, failureCode, book: checked.value,
    // This transfer is canonical fixture data, not a copy of incidental protocol working copies.
    files: [...vault.files].filter(([path]) => path.startsWith(`${V3_ROOT}/`) && !path.startsWith(`${V3_ARTIFACTS}/`))
      .map(([path, raw]) => ({ path, bytes: Uint8Array.from(raw) })) };
}
