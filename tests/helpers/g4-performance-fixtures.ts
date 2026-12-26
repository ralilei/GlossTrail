import { buildSectionTextMap, captureEpubTextLocatorAt } from "../../src/anchor";
import { EPUB_TEXT_NORMALIZATION, type Result } from "../../src/data/contracts";
import { readerDataCommandForIntent } from "../../src/data/reader-data-contracts";
import type { PublicationContentNode } from "../../src/data/publication-contracts";
import { validateBookDocumentV3, type BookDocumentV3 } from "../../src/data/v3-models";
import { V3_ROOT, v3BookPath } from "../../src/data/v3-paths";
import { createG4RuntimeFixture, g4FixtureContext } from "./g4-runtime-fixtures";

const encoder = new TextEncoder();
const NOTE_PREFIX = "G4 性能札记 🚀\n\n```text\n";
const NOTE_SUFFIX = "\n```";
const FREE_AREA_PREFIX = "\n# G4 performance free area 用户区 📚\n";
const MAX_SYNTHETIC_BYTES = 2 * 1024 * 1024;
const NOTE_FRAME_BYTES = encoder.encode(NOTE_PREFIX).byteLength + encoder.encode(NOTE_SUFFIX).byteLength;
const FREE_AREA_FRAME_BYTES = encoder.encode(FREE_AREA_PREFIX).byteLength;

export const G4_PERFORMANCE_PROFILES = Object.freeze({
  ordinary: Object.freeze({ paragraphs: 24, annotations: 8, noteBytes: 4096, freeAreaBytes: 4096 }),
  large: Object.freeze({ paragraphs: 5000, annotations: 64, noteBytes: 262144, freeAreaBytes: 131072 }),
});

export interface G4PerformanceFixtureSpec {
  paragraphs: number;
  annotations: number;
  /** Exact UTF-8 size of the first managed user-Markdown note body. */
  noteBytes: number;
  /** Exact UTF-8 size of the newly appended user-owned free-area suffix. */
  freeAreaBytes: number;
}

export interface G4PerformanceFixture {
  bookId: string;
  otherBookId: string;
  annotationId: string;
  notePath: string;
  book: BookDocumentV3;
  files: Array<{ path: string; bytes: Uint8Array }>;
  stats: {
    bookCount: number;
    fileCount: number;
    paragraphs: number;
    annotations: number;
    sourceBytes: number;
    /** Sum of every active ob-ebook/ file included in the exported snapshot. */
    totalBytes: number;
    /** Full active target Markdown file size, including managed and free-area bytes. */
    noteBytes: number;
    userMarkdownBytes: number;
    freeAreaBytes: number;
  };
}

function invalidSpec(): never {
  throw new Error("invalid G4 performance fixture spec");
}

/** Validate and copy all caller input before creating a Vault or publication fixture. */
function checkedSpec(input: unknown): G4PerformanceFixtureSpec {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return invalidSpec();
  let keys: PropertyKey[];
  let descriptors: PropertyDescriptorMap;
  try {
    if (Object.getPrototypeOf(input) !== Object.prototype) return invalidSpec();
    keys = Reflect.ownKeys(input);
    descriptors = Object.getOwnPropertyDescriptors(input);
  } catch {
    return invalidSpec();
  }
  const expectedKeys = ["paragraphs", "annotations", "noteBytes", "freeAreaBytes"];
  if (keys.length !== expectedKeys.length || keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))) return invalidSpec();
  for (const key of expectedKeys) {
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "number") return invalidSpec();
  }
  const spec = input as G4PerformanceFixtureSpec;
  if (!Number.isSafeInteger(spec.paragraphs) || spec.paragraphs < 2 || spec.paragraphs > 10000
    || !Number.isSafeInteger(spec.annotations) || spec.annotations < 1 || spec.annotations > Math.min(spec.paragraphs, 256)
    || !Number.isSafeInteger(spec.noteBytes) || spec.noteBytes < NOTE_FRAME_BYTES || spec.noteBytes > MAX_SYNTHETIC_BYTES
    || !Number.isSafeInteger(spec.freeAreaBytes) || spec.freeAreaBytes < FREE_AREA_FRAME_BYTES
    || spec.freeAreaBytes > MAX_SYNTHETIC_BYTES) return invalidSpec();
  return { paragraphs: spec.paragraphs, annotations: spec.annotations, noteBytes: spec.noteBytes, freeAreaBytes: spec.freeAreaBytes };
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw Object.assign(new Error(JSON.stringify(result)), { cause: result.error.cause });
  return result.value;
}

function checkedBook(document: unknown): BookDocumentV3 {
  const checked = validateBookDocumentV3(document);
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  return checked.value;
}

function render(node: PublicationContentNode): Node {
  if (node.kind === "text") return document.createTextNode(node.text);
  const element = document.createElement(node.kind === "image" ? "img" : node.tag);
  if (node.kind === "element") for (const child of node.children) element.appendChild(render(child));
  return element;
}

function longNote(byteLength: number): string {
  const fillBytes = byteLength - NOTE_FRAME_BYTES;
  if (fillBytes < 0) throw new Error("note body is smaller than its Markdown framing");
  return `${NOTE_PREFIX}${"x".repeat(fillBytes)}${NOTE_SUFFIX}`;
}

function freeArea(byteLength: number): Uint8Array {
  const fillBytes = byteLength - FREE_AREA_FRAME_BYTES;
  if (fillBytes < 0) throw new Error("free area is smaller than its Markdown framing");
  return encoder.encode(`${FREE_AREA_PREFIX}${"x".repeat(fillBytes)}`);
}

function appendBytes(base: Uint8Array, suffix: Uint8Array): Uint8Array {
  const joined = new Uint8Array(base.byteLength + suffix.byteLength);
  joined.set(base);
  joined.set(suffix, base.byteLength);
  return joined;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

/**
 * Build a detached, raw-byte benchmark input using only the normal G4 fixture and real data commands.
 * noteBytes on the spec sizes the managed note body; stats.noteBytes measures its full Markdown file.
 */
export async function createG4PerformanceFixture(input: G4PerformanceFixtureSpec, bookCount = 2): Promise<G4PerformanceFixture> {
  const spec = checkedSpec(input);
  const fixture = await createG4RuntimeFixture("normal", spec.paragraphs, bookCount);
  const context = g4FixtureContext(fixture.bookId);

  try {
    if (spec.annotations > 1) {
      const initialBook = checkedBook(value(await fixture.store.readBook(fixture.bookId, context)));
      const opened = value(await fixture.publication.open({ sourceId: fixture.bookId, format: "epub", relativePath: initialBook.source.path }, context,
        { expectedSha256: initialBook.source.sha256 }));
      try {
        const sections = opened.content?.();
        if (!sections?.length) throw new Error("performance fixture requires parsed EPUB publication content");
        let map: ReturnType<typeof buildSectionTextMap> | undefined;
        for (const section of sections) {
          const root = document.createElement("div");
          for (const node of section.nodes) root.appendChild(render(node));
          const candidate = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
          if (candidate.text.includes("G4 passage 1-1.")) { map = candidate; break; }
        }
        if (!map) throw new Error("performance source passages were not found in publication content");

        for (let index = 1; index < spec.annotations; index++) {
          const passage = `G4 passage 1-${index}.`;
          const start = map.text.indexOf(passage);
          if (start < 0 || map.text.indexOf(passage, start + passage.length) >= 0) {
            throw new Error(`performance source passage ${index} is missing or ambiguous`);
          }
          const locator = captureEpubTextLocatorAt(map, start, start + passage.length, "highlight");
          if (!locator) throw new Error(`performance source locator ${index} could not be captured`);
          const book = checkedBook(value(await fixture.store.readBook(fixture.bookId, context)));
          value(await fixture.service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId: fixture.bookId,
            annotationId: crypto.randomUUID(), expectedRevision: book.revision, expectedSource: { ...book.source }, locator,
            sectionPath: ["G4 Chapter"] }), context));
        }
      } finally {
        value(await opened.close(context));
      }
    }

    const initialNote = value(await fixture.notes.load(fixture.bookId, context));
    const initialUnit = initialNote.units.find((unit) => unit.annotationId === fixture.annotationId);
    if (!initialUnit) throw new Error("original performance annotation unit is missing");
    const noteMarkdown = longNote(spec.noteBytes);
    value(await fixture.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId: fixture.bookId,
      annotationId: fixture.annotationId, expectedEntryHash: initialUnit.entryHash, userMarkdown: noteMarkdown }), context));

    // Only the isolated in-memory fixture receives this unmanaged suffix; the user area already in the fixture is retained.
    const suffix = freeArea(spec.freeAreaBytes);
    const activeNote = fixture.vault.files.get(fixture.notePath);
    if (!activeNote) throw new Error("active performance Markdown file is missing");
    fixture.vault.files.set(fixture.notePath, appendBytes(activeNote, suffix));

    const finalBook = checkedBook(value(await fixture.store.readBook(fixture.bookId, context)));
    if (finalBook.annotations.length !== spec.annotations) throw new Error("performance annotation count does not match the requested fixture");
    const activeNoteBytes = fixture.vault.files.get(fixture.notePath);
    if (!activeNoteBytes || !equalBytes(activeNoteBytes.subarray(activeNoteBytes.byteLength - suffix.byteLength), suffix)) {
      throw new Error("performance free area was not retained at the end of the active Markdown file");
    }
    const finalNote = value(await fixture.notes.load(fixture.bookId, context));
    const finalUnit = finalNote.units.find((unit) => unit.annotationId === fixture.annotationId);
    if (finalUnit?.noteMarkdown === null || finalUnit?.noteMarkdown === undefined) throw new Error("performance note was not readable after serialization");
    const userMarkdownBytes = encoder.encode(finalUnit.noteMarkdown).byteLength;
    if (userMarkdownBytes !== spec.noteBytes || finalUnit.noteMarkdown !== noteMarkdown) {
      throw new Error("performance note bytes do not match the requested input size");
    }

    const sourcePath = `${V3_ROOT}/${finalBook.source.path}`;
    const sourceBytes = fixture.vault.files.get(sourcePath);
    if (!sourceBytes || sourceBytes.byteLength !== finalBook.source.byteSize) throw new Error("active EPUB bytes do not match the target book source size");
    const files = [...fixture.vault.files]
      .filter(([path]) => path.startsWith(`${V3_ROOT}/`))
      .map(([path, bytes]) => ({ path, bytes: Uint8Array.from(bytes) }));
    const targetNote = files.find((file) => file.path === fixture.notePath);
    if (!targetNote || !equalBytes(targetNote.bytes, activeNoteBytes)) throw new Error("active Markdown snapshot changed while exporting fixture bytes");
    const totalBytes = files.reduce((total, file) => total + file.bytes.byteLength, 0);

    return {
      bookId: fixture.bookId,
      otherBookId: fixture.otherBookId,
      annotationId: fixture.annotationId,
      notePath: fixture.notePath,
      book: structuredClone(finalBook),
      files,
      stats: {
        bookCount,
        fileCount: files.length,
        paragraphs: spec.paragraphs,
        annotations: finalBook.annotations.length,
        sourceBytes: sourceBytes.byteLength,
        totalBytes,
        noteBytes: activeNoteBytes.byteLength,
        userMarkdownBytes,
        freeAreaBytes: suffix.byteLength,
      },
    };
  } finally {
    const dispose = fixture.service.dispose;
    if (typeof dispose !== "function") throw new Error("fixture service disposal is unavailable");
    dispose.call(fixture.service);
  }
}

/** Select only whole books from a generated corpus; common files keep identical UUIDs, timestamps and bytes. */
export function selectG4PerformanceBooks(corpus: G4PerformanceFixture, bookCount: number): G4PerformanceFixture {
  if (!Number.isSafeInteger(bookCount) || bookCount < 2 || bookCount > corpus.stats.bookCount) throw new Error("invalid G4 subset book count");
  const books = corpus.files.filter(({ path }) => /^ob-ebook\/workspace\/books\/[^/]+\.json$/.test(path))
    .map(({ bytes }) => checkedBook(JSON.parse(new TextDecoder().decode(bytes))));
  const ids = [corpus.bookId, corpus.otherBookId, ...books.map((book) => book.bookId)
    .filter((id) => id !== corpus.bookId && id !== corpus.otherBookId)];
  if (new Set(ids).size !== corpus.stats.bookCount || books.length !== corpus.stats.bookCount) throw new Error("invalid G4 corpus identities");
  const kept = new Set(ids.slice(0, bookCount)), excluded = new Set<string>();
  for (const book of books) if (!kept.has(book.bookId)) {
    for (const kind of ["books", "states"] as const) {
      const file = v3BookPath(book.bookId, kind);
      if (typeof file !== "string") throw new Error("invalid G4 corpus book path");
      excluded.add(file);
    }
    excluded.add(`${V3_ROOT}/${book.source.path}`); excluded.add(`${V3_ROOT}/${book.note.path}`);
  }
  const files = corpus.files.filter(({ path }) => !excluded.has(path)).map(({ path, bytes }) => ({ path, bytes: Uint8Array.from(bytes) }));
  return { ...corpus, book: structuredClone(corpus.book), files, stats: { ...corpus.stats, bookCount,
    fileCount: files.length, totalBytes: files.reduce((total, file) => total + file.bytes.byteLength, 0) } };
}
