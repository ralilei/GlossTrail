import { describe, expect, it } from "vitest";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION, type OperationContext, type Result, type TypedEpubTextLocator } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { readerDataCommandForIntent, type DirectNotification, type ReadingStateWrite } from "../src/data/reader-data-contracts";
import { decodeEpubLocatorV3, validateBookDocumentV3, validateReadingStateV3, type BookDocumentV3 } from "../src/data/v3-models";
import { V3_ROOT } from "../src/data/v3-paths";
import type { PublicationContentNode } from "../src/data/publication-contracts";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { createG4RuntimeFixture, g4FixtureContext, g4FixturePorts } from "./helpers/g4-runtime-fixtures";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const mutationMethods = new Set(["mkdir", "create", "write", "activate", "rename", "delete", "cleanup"]);

type Runtime = ReturnType<typeof runtime>;

function context(bookId?: string): OperationContext {
  return { ...g4FixtureContext(bookId), operationId: "g5-file-sync-boundaries" };
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw Object.assign(new Error(JSON.stringify(result)), { cause: result.error.cause });
  return result.value;
}

function runtime(vault: G3MemoryVault) {
  const { store, notes, publication } = g4FixturePorts(vault);
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication, vaultAdapter: vault });
  return { vault, store, notes, publication, service };
}

async function initialize(instance: Runtime): Promise<void> {
  value(await instance.service.initialize(context()));
}

function copyWorkspace(source: G3MemoryVault, target: G3MemoryVault): void {
  target.dirs.clear();
  for (const directory of source.dirs) target.dirs.add(directory);
  target.files.clear();
  for (const [path, bytes] of source.files) target.files.set(path, Uint8Array.from(bytes));
  expect(target).not.toBe(source);
  expect(target.files).not.toBe(source.files);
  for (const [path, bytes] of source.files) expect(target.files.get(path)).not.toBe(bytes);
}

/** Models one externally delivered file; the byte array is copied and neither Vault map is aliased. */
function copyFile(source: G3MemoryVault, target: G3MemoryVault, path: string): void {
  const bytes = source.files.get(path);
  if (!bytes) {
    target.files.delete(path);
    return;
  }
  const copied = Uint8Array.from(bytes);
  target.files.set(path, copied);
  expect(copied).not.toBe(bytes);
}

function bytesAt(vault: G3MemoryVault, path: string): Uint8Array {
  const bytes = vault.files.get(path);
  if (!bytes) throw new Error(`missing fixture file: ${path}`);
  return Uint8Array.from(bytes);
}

function fileSnapshot(vault: G3MemoryVault): Map<string, Uint8Array> {
  return new Map([...vault.files].map(([path, bytes]) => [path, Uint8Array.from(bytes)]));
}

function expectBytes(actual: Uint8Array | undefined, expected: Uint8Array): void {
  expect(actual && Array.from(actual)).toEqual(Array.from(expected));
}

function expectFileSnapshot(vault: G3MemoryVault, expected: Map<string, Uint8Array>): void {
  expect([...vault.files.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [path, bytes] of expected) expectBytes(vault.files.get(path), bytes);
}

function mutationsSince(vault: G3MemoryVault, offset: number) {
  return vault.calls.slice(offset).filter((call) => mutationMethods.has(call.method));
}

async function waitFor(check: () => boolean): Promise<void> {
  await expect.poll(check, { timeout: 3000 }).toBe(true);
}

/** The coordinator is fire-and-forget; wait until its observable adapter call stream is quiet. */
async function waitUntilQuiet(vault: G3MemoryVault): Promise<void> {
  let previous = -1;
  let quietTurns = 0;
  await expect.poll(() => {
    const count = vault.calls.length;
    quietTurns = count === previous ? quietTurns + 1 : 0;
    previous = count;
    return quietTurns >= 2;
  }, { interval: 10, timeout: 3000 }).toBe(true);
}

async function bookOf(instance: Runtime, bookId: string): Promise<BookDocumentV3> {
  const checked = validateBookDocumentV3(value(await instance.store.readBook(bookId, context(bookId))));
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  return checked.value;
}

function sourceIdentity(book: BookDocumentV3) {
  return { path: book.source.path, sha256: book.source.sha256, byteSize: book.source.byteSize };
}

function sourcePath(book: BookDocumentV3): string { return `${V3_ROOT}/${book.source.path}`; }
function bookPath(bookId: string): string { return `${V3_ROOT}/workspace/books/${bookId}.json`; }
function statePath(bookId: string): string { return `${V3_ROOT}/workspace/states/${bookId}.json`; }

function typedLocator(book: BookDocumentV3) {
  const annotation = book.annotations[0];
  if (!annotation) throw new Error("fixture has no annotation");
  const decoded = decodeEpubLocatorV3(annotation.locator);
  if (!decoded.ok) throw new Error(JSON.stringify(decoded.issues));
  return decoded.value;
}

function bookmark(locator: TypedEpubTextLocator, bookmarkId: string) {
  return { bookmarkId, locator: { kind: "epub-text" as const, ...locator.payload }, createdAt: new Date().toISOString() };
}

function readingPatch(book: BookDocumentV3, expectedRevision: number, progress: number) {
  return { payload: {
    expectedRevision,
    expectedSource: sourceIdentity(book),
    reason: "toc" as const,
    resume: { locator: typedLocator(book), progress },
    portableView: { readingMode: "paged" as const },
  } };
}

async function saveProgress(instance: Runtime, book: BookDocumentV3, progress: number) {
  const current = value(await instance.service.loadReadingState(book.bookId, context(book.bookId)));
  return value(await instance.service.saveReadingState(book.bookId, readingPatch(book, current.revision, progress), context(book.bookId)));
}

function render(node: PublicationContentNode): Node {
  if (node.kind === "text") return document.createTextNode(node.text);
  const element = document.createElement(node.kind === "image" ? "img" : node.tag);
  if (node.kind === "element") for (const child of node.children) element.appendChild(render(child));
  return element;
}

async function realEpubLocator(instance: Runtime, book: BookDocumentV3, exact: string, purpose: "highlight" | "resume") {
  const opened = value(await instance.publication.open({ sourceId: book.bookId, format: "epub", relativePath: book.source.path }, context(book.bookId), {
    expectedSha256: book.source.sha256,
  }));
  try {
    const sections = opened.content?.();
    if (!sections?.length) throw new Error("fixture EPUB has no readable section");
    const section = sections[0];
    const root = document.createElement("div");
    for (const node of section.nodes) root.appendChild(render(node));
    const map = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const match = map.text.indexOf(exact);
    const start = match < 0 ? -1 : purpose === "resume" ? match + exact.length : match;
    const end = purpose === "resume" ? start : match < 0 ? -1 : start + exact.length;
    const locator = start < 0 ? undefined : captureEpubTextLocatorAt(map, start, end, purpose);
    if (!locator) throw new Error(`fixture did not yield a valid EPUB ${purpose} locator`);
    return locator;
  } finally {
    value(await opened.close(context(book.bookId)));
  }
}

function secondRealEpubLocator(instance: Runtime, book: BookDocumentV3) {
  return realEpubLocator(instance, book, "G4 passage 1-1.", "highlight");
}

function bookmarkPoint(instance: Runtime, book: BookDocumentV3) {
  return realEpubLocator(instance, book, "G4 passage 1-0.", "resume");
}

describe("G5 file-sync handoff and conflict boundaries", () => {
  it("round-trips a copied workspace A→B→A through real commands without changing identity or source bytes", async () => {
    const fixture = await createG4RuntimeFixture("normal", 2);
    const vaultA = fixture.vault;
    const a = runtime(vaultA);
    await initialize(a);
    const initialBook = await bookOf(a, fixture.bookId);
    const initialSource = bytesAt(vaultA, sourcePath(initialBook));
    const initialMarker = bytesAt(vaultA, `${V3_ROOT}/workspace/workspace.json`);
    const originalAnnotationId = initialBook.annotations[0].annotationId;

    const firstPosition = await saveProgress(a, initialBook, 0.21);
    expect(firstPosition.revision).toBe(1);
    a.service.dispose?.();

    const vaultB = new G3MemoryVault();
    copyWorkspace(vaultA, vaultB);
    expect(vaultB.files).not.toBe(vaultA.files);
    const b = runtime(vaultB);
    await initialize(b);
    const bookAtB = await bookOf(b, fixture.bookId);
    expect(bookAtB.bookId).toBe(initialBook.bookId);
    expect(await b.service.loadReadingState(fixture.bookId, context(fixture.bookId))).toMatchObject({
      ok: true, value: { revision: 1, resume: { progress: 0.21 } },
    });
    expectBytes(bytesAt(vaultB, sourcePath(bookAtB)), initialSource);
    expect(vaultB.files.get(sourcePath(bookAtB))).not.toBe(vaultA.files.get(sourcePath(initialBook)));

    const initialUnit = value(await b.notes.load(fixture.bookId, context(fixture.bookId))).units
      .find((unit) => unit.annotationId === originalAnnotationId);
    if (!initialUnit) throw new Error("fixture annotation note unit is missing");
    const editedMarkdown = "B handoff note: 同一份内容；保留代码与换行。\n\n```text\nlocal body\n```";
    value(await b.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId: fixture.bookId,
      annotationId: originalAnnotationId, expectedEntryHash: initialUnit.entryHash, userMarkdown: editedMarkdown }), context(fixture.bookId)));

    const bookmarkId = crypto.randomUUID();
    const afterNote = await bookOf(b, fixture.bookId);
    const point = await bookmarkPoint(b, afterNote);
    const addedBookmark = value(await b.service.apply(readerDataCommandForIntent({ kind: "add-bookmark", bookId: fixture.bookId,
      bookmark: bookmark(point, bookmarkId), expectedDocument: afterNote }), context(fixture.bookId)));
    expect(addedBookmark.kind).toBe("bookmark-added");

    const afterBookmark = await bookOf(b, fixture.bookId);
    const secondLocator = await secondRealEpubLocator(b, afterBookmark);
    const deletedAnnotationId = crypto.randomUUID();
    const created = value(await b.service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId: fixture.bookId,
      annotationId: deletedAnnotationId, expectedRevision: afterBookmark.revision, expectedSource: sourceIdentity(afterBookmark),
      locator: secondLocator, sectionPath: ["G4 Chapter"] }), context(fixture.bookId)));
    expect(created.kind).toBe("annotation-created");
    const createdUnit = value(await b.notes.load(fixture.bookId, context(fixture.bookId))).units
      .find((unit) => unit.annotationId === deletedAnnotationId);
    if (!createdUnit) throw new Error("second highlight did not materialize a semantic note unit");
    value(await b.service.apply(readerDataCommandForIntent({ kind: "remove-highlight-and-note", bookId: fixture.bookId,
      annotationId: deletedAnnotationId, expectedEntryHash: createdUnit.entryHash, confirmed: true }), context(fixture.bookId)));

    const currentBookB = await bookOf(b, fixture.bookId);
    const secondPosition = await saveProgress(b, currentBookB, 0.46);
    expect(secondPosition.revision).toBe(2);
    expect(secondPosition.resume?.progress).toBe(0.46);
    b.service.dispose?.();

    copyWorkspace(vaultB, vaultA);
    const restartedA = runtime(vaultA);
    await initialize(restartedA);
    const finalBook = await bookOf(restartedA, fixture.bookId);
    const finalState = value(await restartedA.service.loadReadingState(fixture.bookId, context(fixture.bookId)));
    const finalProjection = value(await restartedA.service.queryBook!(fixture.bookId, context(fixture.bookId)));
    const finalNote = bytesAt(vaultA, finalBook.note.path.startsWith("ob-ebook/") ? finalBook.note.path : `${V3_ROOT}/${finalBook.note.path}`);
    const semanticNote = value(await restartedA.notes.load(fixture.bookId, context(fixture.bookId)));
    const finalTombstone = finalBook.tombstones?.find((item) => item.annotationId === deletedAnnotationId);

    expect(finalBook.bookId).toBe(initialBook.bookId);
    expect(finalBook.annotations.map((item) => item.annotationId)).toEqual([originalAnnotationId]);
    expect(finalBook.bookmarks?.map((item) => item.bookmarkId)).toEqual([bookmarkId]);
    expect(finalTombstone).toMatchObject({ annotationId: deletedAnnotationId, status: "finalized", expectedEntryHash: createdUnit.entryHash });
    expect(finalTombstone?.finalizedAt).toBeDefined();
    expect(finalBook.source).toEqual(initialBook.source);
    expectBytes(bytesAt(vaultA, sourcePath(finalBook)), initialSource);
    expectBytes(bytesAt(vaultA, `${V3_ROOT}/workspace/workspace.json`), initialMarker);
    expect(finalState).toMatchObject({ revision: 2, resume: { progress: 0.46 }, portableView: { readingMode: "paged" } });
    expect(finalProjection.entries).toContainEqual(expect.objectContaining({ annotationId: originalAnnotationId, state: "consistent", noteMarkdown: editedMarkdown }));
    expect(semanticNote.units.find((unit) => unit.annotationId === originalAnnotationId)?.noteMarkdown).toBe(editedMarkdown);
    expect(semanticNote.units.some((unit) => unit.annotationId === deletedAnnotationId)).toBe(false);
    expect(decoder.decode(finalNote)).toContain(fixture.freeArea);
    expect(decoder.decode(finalNote)).toContain(editedMarkdown);
    expect(vaultA.files.get(`${V3_ROOT}/${finalBook.note.path}`)).not.toBe(vaultB.files.get(`${V3_ROOT}/${finalBook.note.path}`));
    restartedA.service.dispose?.();
  });

  it("rejects a stale local note draft after a copied remote edit, preserving the complete arrived Markdown", async () => {
    const fixture = await createG4RuntimeFixture("normal", 2);
    const vaultA = fixture.vault;
    const a = runtime(vaultA);
    await initialize(a);
    const initialBook = await bookOf(a, fixture.bookId);
    const unrelatedId = crypto.randomUUID();
    const secondLocator = await secondRealEpubLocator(a, initialBook);
    value(await a.service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId: fixture.bookId,
      annotationId: unrelatedId, expectedRevision: initialBook.revision, expectedSource: sourceIdentity(initialBook),
      locator: secondLocator, sectionPath: ["G4 Chapter"] }), context(fixture.bookId)));
    const vaultB = new G3MemoryVault();
    copyWorkspace(vaultA, vaultB);
    const b = runtime(vaultB);
    await initialize(b);
    const documentA = await bookOf(a, fixture.bookId);
    const sourceBefore = bytesAt(vaultA, sourcePath(documentA));
    const stateBefore = bytesAt(vaultA, statePath(fixture.bookId));
    const bookBefore = bytesAt(vaultA, bookPath(fixture.bookId));
    const notePath = `${V3_ROOT}/${documentA.note.path}`;
    const localUnits = value(await a.notes.load(fixture.bookId, context(fixture.bookId))).units;
    const staleUnit = localUnits.find((unit) => unit.annotationId === fixture.annotationId);
    const unrelatedBefore = localUnits.find((unit) => unit.annotationId !== fixture.annotationId);
    if (!staleUnit || !unrelatedBefore) throw new Error("fixture does not contain both managed units");

    const remoteUnits = value(await b.notes.load(fixture.bookId, context(fixture.bookId))).units;
    const remoteUnit = remoteUnits.find((unit) => unit.annotationId === fixture.annotationId)!;
    const remoteBody = "Remote端独立编辑：不要覆盖。\n保留 Unicode ✓。";
    value(await b.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId: fixture.bookId,
      annotationId: fixture.annotationId, expectedEntryHash: remoteUnit.entryHash, userMarkdown: remoteBody }), context(fixture.bookId)));
    const noteAfterCommand = bytesAt(vaultB, notePath);
    const freeAddition = encoder.encode("\n# Externally synced free-area addition\nThis paragraph belongs to the user.\n");
    const arrivedNote = new Uint8Array(noteAfterCommand.length + freeAddition.length);
    arrivedNote.set(noteAfterCommand); arrivedNote.set(freeAddition, noteAfterCommand.length);
    vaultB.files.set(notePath, arrivedNote);
    copyFile(vaultB, vaultA, notePath);
    const arrivedBytes = bytesAt(vaultA, notePath);
    const arrivedSnapshot = fileSnapshot(vaultA);
    expect(unrelatedBefore.annotationId).toBe(unrelatedId);
    const offset = vaultA.calls.length;

    const staleResult = await a.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId: fixture.bookId,
      annotationId: fixture.annotationId, expectedEntryHash: staleUnit.entryHash, userMarkdown: "stale local draft" }), context(fixture.bookId));
    expect(staleResult).toMatchObject({ ok: false, error: { code: "conflict" } });
    expectFileSnapshot(vaultA, arrivedSnapshot);
    expectBytes(bytesAt(vaultA, notePath), arrivedBytes);
    expect(decoder.decode(arrivedBytes)).toContain(fixture.freeArea);
    expect(decoder.decode(arrivedBytes)).toContain("Externally synced free-area addition");
    const currentProjection = value(await a.service.queryBook!(fixture.bookId, context(fixture.bookId)));
    expect(currentProjection.entries).toContainEqual(expect.objectContaining({ annotationId: fixture.annotationId, noteMarkdown: remoteBody }));
    expect(currentProjection.entries).toContainEqual(expect.objectContaining({ annotationId: unrelatedBefore.annotationId,
      entryHash: unrelatedBefore.entryHash, noteMarkdown: unrelatedBefore.noteMarkdown }));
    expectBytes(bytesAt(vaultA, bookPath(fixture.bookId)), bookBefore);
    expectBytes(bytesAt(vaultA, statePath(fixture.bookId)), stateBefore);
    expect(bytesAt(vaultA, sourcePath(documentA))).toEqual(sourceBefore);
    expect(mutationsSince(vaultA, offset)).toEqual([]);
    expect(vaultA.files.get(notePath)).not.toBe(vaultB.files.get(notePath));
    a.service.dispose?.(); b.service.dispose?.();
  });

  it("rejects same-revision state and BookDocument forks after both independent endpoints commit", async () => {
    const fixture = await createG4RuntimeFixture("normal", 2);
    const vaultA = fixture.vault;
    const vaultB = new G3MemoryVault();
    copyWorkspace(vaultA, vaultB);
    const a = runtime(vaultA), b = runtime(vaultB);
    await initialize(a); await initialize(b);
    const bookA0 = await bookOf(a, fixture.bookId);
    const bookB0 = await bookOf(b, fixture.bookId);
    const stateA0 = value(await a.service.loadReadingState(fixture.bookId, context(fixture.bookId)));
    const stateB0 = value(await b.service.loadReadingState(fixture.bookId, context(fixture.bookId)));
    expect(bookA0).toEqual(bookB0);
    expect(stateA0).toEqual(stateB0);

    const stateA1 = await saveProgress(a, bookA0, 0.28);
    const stateB1 = await saveProgress(b, bookB0, 0.71);
    expect(stateA1.revision).toBe(stateB1.revision);
    expect(stateA1.revision).toBe(stateA0.revision + 1);
    expect(stateA1).not.toEqual(stateB1);
    expect(validateReadingStateV3(stateA1).ok).toBe(true);
    expect(validateReadingStateV3(stateB1).ok).toBe(true);

    const statePathForBook = statePath(fixture.bookId);
    copyFile(vaultB, vaultA, statePathForBook);
    const foreignStateBytes = bytesAt(vaultA, statePathForBook);
    const foreignState = value(await a.service.loadReadingState(fixture.bookId, context(fixture.bookId)));
    expect(foreignState.revision).toBe(stateA1.revision);
    expect(foreignState).toEqual(stateB1);
    const staleState = structuredClone(stateA1);
    const rejectedStatePayload = { ...staleState, revision: staleState.revision + 1,
      resume: { ...staleState.resume!, progress: 0.93 } };
    const beforeStaleState = fileSnapshot(vaultA);
    const stateOffset = vaultA.calls.length;
    const staleStateResult = await a.store.writeState({ bookId: fixture.bookId,
      precondition: { kind: "update", expectedRevision: staleState.revision },
      payload: rejectedStatePayload, expectedSource: sourceIdentity(bookA0), expectedState: staleState,
    } satisfies ReadingStateWrite, context(fixture.bookId));
    expect(staleStateResult).toMatchObject({ ok: false, error: { code: "conflict" } });
    expectBytes(bytesAt(vaultA, statePathForBook), foreignStateBytes);
    expectFileSnapshot(vaultA, beforeStaleState);
    expect(mutationsSince(vaultA, stateOffset)).toEqual([]);

    const bookmarkAId = crypto.randomUUID(), bookmarkBId = crypto.randomUUID();
    const point = await bookmarkPoint(a, bookA0);
    const addA = await a.service.apply(readerDataCommandForIntent({ kind: "add-bookmark", bookId: fixture.bookId,
      bookmark: bookmark(point, bookmarkAId), expectedDocument: bookA0 }), context(fixture.bookId));
    const addB = await b.service.apply(readerDataCommandForIntent({ kind: "add-bookmark", bookId: fixture.bookId,
      bookmark: bookmark(point, bookmarkBId), expectedDocument: bookB0 }), context(fixture.bookId));
    expect(addA).toMatchObject({ ok: true, value: { revision: bookA0.revision + 1 } });
    expect(addB).toMatchObject({ ok: true, value: { revision: bookB0.revision + 1 } });
    const bookA1 = await bookOf(a, fixture.bookId), bookB1 = await bookOf(b, fixture.bookId);
    expect(bookA1.revision).toBe(bookB1.revision);
    expect(bookA1).not.toEqual(bookB1);
    expect(bookA1.bookmarks?.map((item) => item.bookmarkId)).toEqual([bookmarkAId]);
    expect(bookB1.bookmarks?.map((item) => item.bookmarkId)).toEqual([bookmarkBId]);

    const bookPathForBook = bookPath(fixture.bookId);
    copyFile(vaultB, vaultA, bookPathForBook);
    const foreignBookBytes = bytesAt(vaultA, bookPathForBook);
    expect((await bookOf(a, fixture.bookId)).revision).toBe(bookA1.revision);
    const beforeStaleBookmark = fileSnapshot(vaultA);
    const bookmarkOffset = vaultA.calls.length;
    const staleBookmarkResult = await a.service.apply(readerDataCommandForIntent({ kind: "add-bookmark", bookId: fixture.bookId,
      bookmark: bookmark(point, crypto.randomUUID()), expectedDocument: bookA1 }), context(fixture.bookId));
    expect(staleBookmarkResult).toMatchObject({ ok: false, error: { code: "conflict" } });
    expectBytes(bytesAt(vaultA, bookPathForBook), foreignBookBytes);
    expectFileSnapshot(vaultA, beforeStaleBookmark);
    expect(mutationsSince(vaultA, bookmarkOffset)).toEqual([]);
    a.service.dispose?.(); b.service.dispose?.();
  });

  it("keeps numeric state copies name-only while valid canonical progress remains writable", async () => {
    const fixture = await createG4RuntimeFixture("normal", 2);
    const instance = runtime(fixture.vault);
    await initialize(instance);
    const book = await bookOf(instance, fixture.bookId);
    const copyPath = `${V3_ROOT}/workspace/states/${fixture.bookId} 7.json`;
    const copyBytes = new Uint8Array([0xff, 0x00, 0x7f, 0xc3]);
    fixture.vault.files.set(copyPath, Uint8Array.from(copyBytes));
    const offset = fixture.vault.calls.length;
    const listed = value(await instance.service.queryReadingStateCopies!(context()));
    expect(listed.copies).toContainEqual(expect.objectContaining({ bookId: fixture.bookId,
      canonicalPath: `workspace/states/${fixture.bookId}.json`, copyPaths: [`workspace/states/${fixture.bookId} 7.json`] }));
    const saved = await saveProgress(instance, book, 0.37);
    expect(saved.revision).toBe(1);
    expect(saved.resume?.progress).toBe(0.37);
    expectBytes(fixture.vault.files.get(copyPath), copyBytes);
    expect(fixture.vault.calls.slice(offset).some((call) => call.method === "read" && call.path === copyPath)).toBe(false);
    expect(fixture.vault.calls.slice(offset).some((call) => mutationMethods.has(call.method) && (call.path === copyPath || call.next === copyPath))).toBe(false);
    instance.service.dispose?.();
  });

  it.each(["missing", "invalid"] as const)("does not create progress over a %s canonical state with a numeric copy after restart", async (mode) => {
    const fixture = await createG4RuntimeFixture("normal", 2);
    const vault = fixture.vault;
    const first = runtime(vault);
    await initialize(first);
    const book = await bookOf(first, fixture.bookId);
    const canonical = statePath(fixture.bookId);
    const copyPath = `${V3_ROOT}/workspace/states/${fixture.bookId} 3.json`;
    const copyBytes = new Uint8Array([0xfe, 0x00, 0x81, 0x7b]);
    vault.files.set(copyPath, Uint8Array.from(copyBytes));
    const malformedCanonical = new Uint8Array([0x7b, 0xff, 0x00]);
    if (mode === "missing") vault.files.delete(canonical);
    else vault.files.set(canonical, Uint8Array.from(malformedCanonical));
    first.service.dispose?.();

    const restarted = runtime(vault);
    const offset = vault.calls.length;
    await initialize(restarted);
    const copies = value(await restarted.service.queryReadingStateCopies!(context(fixture.bookId)));
    expect(copies.copies).toEqual([expect.objectContaining({ bookId: fixture.bookId, copyPaths: [`workspace/states/${fixture.bookId} 3.json`] })]);
    const loaded = await restarted.service.loadReadingState(fixture.bookId, context(fixture.bookId));
    expect(loaded).toMatchObject({ ok: false, error: { code: mode === "missing" ? "conflict" : "security-rejected",
      cause: { kind: "reading-state-copy-protection", reason: mode === "missing" ? "canonical-missing" : "canonical-invalid" } } });
    const decoded = decodeEpubLocatorV3(book.annotations[0].locator);
    if (!decoded.ok) throw new Error(JSON.stringify(decoded.issues));
    const attemptedWrite = await restarted.service.saveReadingState(fixture.bookId, { payload: {
      existingRevisionPrecondition: { kind: "create" }, expectedSource: sourceIdentity(book), reason: "toc",
      resume: { locator: decoded.value, progress: 0.82 },
    } }, context(fixture.bookId));
    expect(attemptedWrite).toMatchObject({ ok: false, error: { code: mode === "missing" ? "conflict" : "security-rejected",
      cause: { kind: "reading-state-copy-protection" } } });
    if (mode === "missing") expect(vault.files.has(canonical)).toBe(false);
    else expectBytes(vault.files.get(canonical), malformedCanonical);
    expectBytes(vault.files.get(copyPath), copyBytes);
    expect(vault.calls.slice(offset).some((call) => call.method === "read" && call.path === copyPath)).toBe(false);
    expect(mutationsSince(vault, offset)).toEqual([]);
    const protectedBookPath = bookPath(fixture.bookId);
    expect(await restarted.service.loadBook(fixture.bookId, context(fixture.bookId))).toMatchObject({ ok: true, value: { bookId: fixture.bookId } });
    expect(vault.files.get(protectedBookPath)).toBeDefined();
    restarted.service.dispose?.();
  });

  it("rebinds only a byte-proven source rename; changed, missing and duplicate/delayed arrivals retain book, note and state", async () => {
    const fixture = await createG4RuntimeFixture("normal", 2);
    const vaultA = fixture.vault;
    const vaultB = new G3MemoryVault();
    copyWorkspace(vaultA, vaultB);
    const a = runtime(vaultA), b = runtime(vaultB);
    await initialize(a); await initialize(b);
    const initial = await bookOf(a, fixture.bookId);
    const oldAbsolute = sourcePath(initial);
    const targetAbsolute = `${V3_ROOT}/library/g5-proved-source.epub`;
    const originalSource = bytesAt(vaultB, oldAbsolute);
    const notePath = `${V3_ROOT}/${initial.note.path}`;
    const stateBefore = bytesAt(vaultA, statePath(fixture.bookId));
    const noteBefore = bytesAt(vaultA, notePath);
    const notifications: DirectNotification[] = [];
    const stop = value(a.service.startExternalFileEvents!(context()));
    const unsubscribe = value(a.service.subscribeBook!(fixture.bookId, (event) => notifications.push(event), context(fixture.bookId)));

    // A user-selected sync tool has moved the exact canonical bytes; the application may bind only after proving them.
    vaultB.files.delete(oldAbsolute);
    vaultB.files.set(targetAbsolute, Uint8Array.from(originalSource));
    vaultA.files.delete(oldAbsolute);
    vaultA.files.set(targetAbsolute, Uint8Array.from(originalSource));
    expect(vaultA.files.get(targetAbsolute)).not.toBe(vaultB.files.get(targetAbsolute));
    vaultA.emit({ kind: "rename", previousPath: oldAbsolute, path: targetAbsolute });
    await waitFor(() => notifications.some((event) => event.payload.kind === "external-source-renamed"));
    await waitUntilQuiet(vaultA);
    const rebound = await bookOf(a, fixture.bookId);
    expect(rebound.source).toEqual({ ...initial.source, path: "library/g5-proved-source.epub" });
    expect(rebound).toMatchObject({ bookId: initial.bookId, revision: initial.revision + 1, annotations: initial.annotations });
    expectBytes(bytesAt(vaultA, targetAbsolute), originalSource);
    expect(vaultA.files.has(oldAbsolute)).toBe(false);
    expectBytes(bytesAt(vaultA, notePath), noteBefore);
    expectBytes(bytesAt(vaultA, statePath(fixture.bookId)), stateBefore);

    const reboundBookBytes = bytesAt(vaultA, bookPath(fixture.bookId));
    const duplicateOffset = vaultA.calls.length;
    vaultA.emit({ kind: "rename", previousPath: oldAbsolute, path: targetAbsolute });
    vaultA.emit({ kind: "modify", path: oldAbsolute });
    await waitUntilQuiet(vaultA);
    expectBytes(bytesAt(vaultA, bookPath(fixture.bookId)), reboundBookBytes);
    expect(mutationsSince(vaultA, duplicateOffset)).toEqual([]);

    const changedBytes = bytesAt(vaultB, targetAbsolute);
    changedBytes[changedBytes.length - 1] ^= 1;
    vaultB.files.set(targetAbsolute, changedBytes);
    copyFile(vaultB, vaultA, targetAbsolute);
    const changedOffset = vaultA.calls.length;
    vaultA.emit({ kind: "modify", path: targetAbsolute });
    vaultA.emit({ kind: "modify", path: targetAbsolute });
    await waitFor(() => notifications.some((event) => event.payload.kind === "source-changed"));
    await waitUntilQuiet(vaultA);
    expect(value(await a.service.queryBook!(fixture.bookId, context(fixture.bookId))).diagnostics).toContainEqual({ kind: "source-changed" });
    expectBytes(bytesAt(vaultA, bookPath(fixture.bookId)), reboundBookBytes);
    expectBytes(bytesAt(vaultA, notePath), noteBefore);
    expectBytes(bytesAt(vaultA, statePath(fixture.bookId)), stateBefore);
    expect(mutationsSince(vaultA, changedOffset)).toEqual([]);

    vaultB.files.delete(targetAbsolute);
    vaultA.files.delete(targetAbsolute);
    const missingOffset = vaultA.calls.length;
    vaultA.emit({ kind: "delete", path: targetAbsolute });
    vaultA.emit({ kind: "modify", path: targetAbsolute }); // delayed duplicate after the delete is already visible.
    await waitFor(() => notifications.some((event) => event.payload.kind === "source-missing"));
    await waitUntilQuiet(vaultA);
    const missingProjection = value(await a.service.queryBook!(fixture.bookId, context(fixture.bookId)));
    expect(missingProjection.diagnostics).toContainEqual({ kind: "source-missing" });
    expectBytes(bytesAt(vaultA, bookPath(fixture.bookId)), reboundBookBytes);
    expectBytes(bytesAt(vaultA, notePath), noteBefore);
    expectBytes(bytesAt(vaultA, statePath(fixture.bookId)), stateBefore);
    expect(vaultA.files.has(targetAbsolute)).toBe(false);
    expect(value(await a.service.loadBook(fixture.bookId, context(fixture.bookId)))).toEqual(rebound);
    expect(value(await a.service.listBooks(context()))).toContainEqual(expect.objectContaining({ bookId: fixture.bookId }));
    expect(mutationsSince(vaultA, missingOffset)).toEqual([]);

    unsubscribe(); stop(); a.service.dispose?.(); b.service.dispose?.();
    expectBytes(bytesAt(vaultA, bookPath(fixture.bookId)), reboundBookBytes);
  });
});
