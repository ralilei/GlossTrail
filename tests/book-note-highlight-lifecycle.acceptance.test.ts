import { describe, expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import type { BookDocumentV3 } from "../src/data/v3-models";
import type { G3ReaderIntent } from "../src/data/reader-data-contracts";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { parseSemanticBookNoteV3, patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import type { WorkingCopyRetirement, VaultAdapter } from "../src/data/adapter-contracts";
import { G3MemoryVault, type G3VaultCall } from "./helpers/g3-memory-vault";

const bookId = "12345678-1234-4234-8234-123456789abc";
const annotationId = "11111111-1234-4234-8234-123456789abc";
const otherAnnotationId = "22222222-1234-4234-8234-123456789abc";
const createdAnnotationId = "33333333-1234-4234-8234-123456789abc";
const otherBookId = "44444444-1234-4234-8234-123456789abc";
const otherBookPath = `${V3_ROOT}/workspace/books/${otherBookId}.json`;
const otherNotePath = `${V3_ROOT}/notes/other-book.md`;
const otherSourcePath = `${V3_ROOT}/library/other.epub`;
const otherStatePath = `${V3_ROOT}/workspace/states/${otherBookId}.json`;
const workspaceId = "highlight-owner-test";
const timestamp = "2026-10-02T00:00:00.000Z";
const later = "2026-10-03T00:00:00.000Z";
const notePath = `${V3_ROOT}/notes/user-notes.md`;
const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
const sourcePath = `${V3_ROOT}/library/original.epub`;
const statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value: string) => encoder.encode(value);
const context = (operationId = "highlight-owner-test", scopedBookId: string | undefined = bookId): OperationContext => ({
  operationId, bookId: scopedBookId, generation: 0, signal: new AbortController().signal,
});
const workspaceContext = (operationId: string): OperationContext => ({
  operationId, generation: 0, signal: new AbortController().signal,
});
const sha256 = async (raw: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), byte => byte.toString(16).padStart(2, "0")).join("");
const failed = () => createDomainError("failed", { message: "injected isolated acceptance boundary" });

function equalBytes(actual: Uint8Array | undefined, expected: Uint8Array) {
  expect(actual && Array.from(actual)).toEqual(Array.from(expected));
}
function expectContainsBytes(actual: Uint8Array, expected: Uint8Array) {
  const start = actual.findIndex((_byte, offset) => offset + expected.length <= actual.length
    && expected.every((byte, index) => actual[offset + index] === byte));
  expect(start).toBeGreaterThanOrEqual(0);
  equalBytes(actual.subarray(start, start + expected.length), expected);
}
function readBook(vault: G3MemoryVault): BookDocumentV3 {
  return JSON.parse(decoder.decode(vault.files.get(bookPath)!)) as BookDocumentV3;
}
function readMarker(vault: G3MemoryVault): { schemaVersion: number; bookNoteOwnership?: string } {
  return JSON.parse(decoder.decode(vault.files.get(V3_MARKER)!));
}
function isBookActivation(call: G3VaultCall) {
  return call.method === "rename" && call.next === bookPath || call.method === "book-activate" && call.path === bookPath;
}

/** The fixture's retirement capability only removes an exact, isolated in-memory request. */
function installSafeRetirement(vault: G3MemoryVault) {
  const host: VaultAdapter = vault;
  host.retireWorkingCopy = async (request: WorkingCopyRetirement, operation) => {
    const call: G3VaultCall = { method: "cleanup", path: request.root, context: operation };
    vault.calls.push(call);
    const before = await vault.hook?.(call, "before");
    if (before) return errorResult(operation.operationId, before);
    const actualFiles = [...vault.files.keys()].filter(path => path.startsWith(`${request.root}/`));
    const actualDirs = [...vault.dirs].filter(path => path === request.root || path.startsWith(`${request.root}/`));
    const samePaths = (actual: readonly string[], expected: readonly string[]) => actual.length === expected.length
      && expected.every(path => actual.includes(path));
    if (!samePaths(actualFiles, request.files.map(file => file.path)) || !samePaths(actualDirs, request.directories)
      || [...request.files, ...(request.guards ?? [])].some(file => {
        const current = vault.files.get(file.path);
        return !current || current.length !== file.expectedRaw.length || current.some((byte, index) => byte !== file.expectedRaw[index]);
      })) return errorResult(operation.operationId, createDomainError("conflict"));
    for (const file of request.files) vault.files.delete(file.path);
    for (const directory of request.directories) vault.dirs.delete(directory);
    const after = await vault.hook?.(call, "after");
    return after ? errorResult(operation.operationId, after) : okResult(operation.operationId, {});
  };
  host.removeEmptyTemporaryDirectory = async (path, operation) => {
    if ([...vault.files.keys(), ...vault.dirs].some(member => member.startsWith(`${path}/`))) {
      return errorResult(operation.operationId, createDomainError("conflict"));
    }
    vault.dirs.delete(path);
    return okResult(operation.operationId, {});
  };
}

function publication(vault: G3MemoryVault): PublicationService {
  const handle: PublicationHandle = {
    metadata: () => ({ title: "Synthetic", authors: [], format: "epub" }),
    navigation: () => ({ entries: [] }),
    search: async (_query, operation) => errorResult(operation.operationId, createDomainError("unsupported")),
    captureLocator: async (_selection, operation) => errorResult(operation.operationId, createDomainError("unsupported")),
    resolveLocator: async (_locator, operation) => errorResult(operation.operationId, createDomainError("unsupported")),
    close: async operation => okResult(operation.operationId, undefined),
  };
  return {
    open: async (source, operation, options) => {
      const sourceBytes = vault.files.get(`${V3_ROOT}/${source.relativePath}`);
      if (!sourceBytes) return errorResult(operation.operationId, createDomainError("missing"));
      if (options?.expectedSha256 !== await sha256(sourceBytes)) return errorResult(operation.operationId, createDomainError("source-changed"));
      return okResult(operation.operationId, handle);
    },
    inspect: async (_source, operation) => okResult(operation.operationId, handle.metadata()),
  };
}

const annotation = (id: string, href: string) => ({
  annotationId: id, type: "highlight" as const, color: "yellow" as const,
  locator: { kind: "epub-text" as const, href, range: {}, quote: {} }, sectionPath: ["Chapter"],
  excerpt: id === annotationId ? "Original target quotation" : "Other quotation",
  projectionState: "consistent" as const, createdAt: timestamp, updatedAt: timestamp,
});

async function makeFixture(markerVersion: 1 | 2 | 3, targetNote?: string,
  options: { includeOtherBook?: boolean; finalizedRemoval?: boolean; missingNote?: boolean } = {}) {
  const vault = new G3MemoryVault();
  installSafeRetirement(vault);
  vault.dirs.add(V3_ROOT);
  for (const directory of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${directory}`);
  vault.files.set(V3_MARKER, bytes(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    schemaVersion: markerVersion, ...(markerVersion === 2 ? { bookNoteOwnership: "paired-v1" }
      : markerVersion === 3 ? { bookNoteOwnership: "markdown-id-v1" } : {}), workspaceId, createdAt: timestamp })));
  const sourceBytes = bytes("Synthetic source bytes");
  const document: BookDocumentV3 = {
    kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
    metadata: { title: "Synthetic", authors: [], format: "epub" },
    source: { path: "library/original.epub", sha256: await sha256(sourceBytes), byteSize: sourceBytes.length },
    note: { path: "notes/user-notes.md", format: "reading-notes-v3" },
    annotations: options.finalizedRemoval ? [] : [annotation(annotationId, "other.xhtml"), annotation(otherAnnotationId, "second.xhtml")],
    ...(options.finalizedRemoval ? { tombstones: [{ annotationId, status: "finalized" as const,
      expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp, finalizedAt: later }] } : {}),
    libraryMetadata: { tags: ["keep"] }, createdAt: timestamp, updatedAt: timestamp,
  };
  vault.files.set(bookPath, bytes(JSON.stringify(document)));
  vault.files.set(sourcePath, Uint8Array.from(sourceBytes));
  vault.files.set(statePath, bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));

  let otherDocument: BookDocumentV3 | undefined;
  let otherSourceBytes: Uint8Array | undefined;
  if (options.includeOtherBook) {
    otherSourceBytes = bytes("Other synthetic source bytes");
    otherDocument = { kind: "ob-ebook-book", schemaVersion: 1, bookId: otherBookId, revision: 0,
      metadata: { title: "Other synthetic", authors: [], format: "epub" },
      source: { path: "library/other.epub", sha256: await sha256(otherSourceBytes), byteSize: otherSourceBytes.length },
      note: { path: "notes/other-book.md", format: "reading-notes-v3" }, annotations: [],
      createdAt: timestamp, updatedAt: timestamp };
    vault.files.set(otherBookPath, bytes(JSON.stringify(otherDocument)));
    vault.files.set(otherSourcePath, Uint8Array.from(otherSourceBytes));
    vault.files.set(otherStatePath, bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: otherBookId, revision: 0 })));
    vault.files.set(otherNotePath, bytes(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${otherBookId}\n---\nOther book's independently owned Markdown.\n`));
  }

  let markdown = bytes(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n`);
  if (!options.finalizedRemoval) for (const id of [annotationId, otherAnnotationId]) {
    const created = await patchSemanticBookNoteV3(markdown, bookId, workspaceId, {
      bookId, annotationId: id, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: timestamp,
        excerpt: id === annotationId ? "Independently edited target quote" : "Other user-owned quote",
        chapterTitle: id === annotationId ? "Target chapter" : "Other chapter", eol: "\n",
        ...(id === annotationId ? targetNote === undefined ? {} : { noteMarkdown: targetNote } : { noteMarkdown: "Keep the other note" }) },
    });
    if (!created.ok) throw new Error(`Could not seed Markdown unit: ${created.reason}`);
    markdown = created.value.bytes;
  }
  const free = bytes("\n# Free 用户 content\n\nKeep these bytes outside managed units.\n");
  const withFree = new Uint8Array(markdown.length + free.length);
  withFree.set(markdown); withFree.set(free, markdown.length);
  if (!options.missingNote && !options.finalizedRemoval) vault.files.set(notePath, withFree);

  let claims: readonly { path: string; bytes: Uint8Array }[] = [];
  let otherClaims: readonly { path: string; bytes: Uint8Array }[] = [];
  if (markerVersion === 2) {
    claims = await bookNoteOwnershipFiles(workspaceId, bookId, document.note.path);
    for (const claim of claims) vault.files.set(`${V3_ROOT}/${claim.path}`, Uint8Array.from(claim.bytes));
    if (otherDocument) {
      otherClaims = await bookNoteOwnershipFiles(workspaceId, otherBookId, otherDocument.note.path);
      for (const claim of otherClaims) vault.files.set(`${V3_ROOT}/${claim.path}`, Uint8Array.from(claim.bytes));
    }
  }

  const store = new V3WorkspaceStore(vault);
  const initialized = await store.validateOrInitialize(workspaceContext("fixture-initialize"));
  if (!initialized.ok) throw new Error(`Isolated WorkspaceStore initialization failed: ${JSON.stringify(initialized)}`);
  const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store });
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication(vault), now: () => later });
  const hasTargetNote = !options.missingNote && !options.finalizedRemoval;
  const loaded = hasTargetNote ? await notes.load(bookId, context("fixture-load")) : undefined;
  if (loaded && !loaded.ok) throw new Error(`Isolated BookNotes load failed: ${JSON.stringify(loaded)}`);
  const hash = loaded?.ok ? loaded.value.units.find(unit => unit.annotationId === annotationId)?.entryHash : undefined;
  const other = loaded?.ok ? loaded.value.units.find(unit => unit.annotationId === otherAnnotationId) : undefined;
  if (hasTargetNote && (!hash || !other)) throw new Error("Fixture did not produce both unique Markdown units");
  const original = Uint8Array.from(vault.files.get(notePath) ?? new Uint8Array());
  vault.calls.splice(0);
  return { vault, store, notes, service, hash: hash ?? "", other, document, original, free, claims, otherClaims,
    sourceBytes, otherDocument, otherSourceBytes };
}

function createIntent(f: Awaited<ReturnType<typeof makeFixture>>): G3ReaderIntent {
  return {
    kind: "create-highlight", bookId, annotationId: createdAnnotationId, expectedRevision: 0,
    expectedSource: { ...f.document.source }, sectionPath: ["Chapter"],
    locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 10, end: 25 },
      quote: { normalization: "safe-content-utf16-v1", exact: "New *quotation*", prefix: "prior ", suffix: " after" } } },
  } as G3ReaderIntent;
}
function deleteIntent(hash: string, combined = false): G3ReaderIntent {
  return combined
    ? { kind: "remove-highlight-and-note", bookId, annotationId, expectedEntryHash: hash, confirmed: true } as G3ReaderIntent
    : { kind: "remove-highlight", bookId, annotationId, expectedEntryHash: hash } as G3ReaderIntent;
}
function noteFiles(vault: G3MemoryVault) {
  return [...vault.files.keys()].filter(path => path.startsWith(`${V3_ROOT}/notes/`) && path.endsWith(".md")).sort();
}
function noteDirectories(vault: G3MemoryVault) {
  return [...vault.dirs].filter(path => path === `${V3_ROOT}/notes` || path.startsWith(`${V3_ROOT}/notes/`)).sort();
}
function expectOneStableMarkdown(vault: G3MemoryVault) {
  expect(noteDirectories(vault)).toEqual([`${V3_ROOT}/notes`]);
  expect(noteFiles(vault)).toEqual([notePath]);
  expect(vault.calls.filter(call => call.method === "rename" && (call.path.startsWith(`${V3_ROOT}/notes/`)
    || call.next?.startsWith(`${V3_ROOT}/notes/`)))).toEqual([]);
}
async function expectOtherAndFreePreserved(before: Uint8Array, after: Uint8Array, free: Uint8Array) {
  const [beforeParsed, afterParsed] = await Promise.all([
    parseSemanticBookNoteV3(before, bookId, workspaceId), parseSemanticBookNoteV3(after, bookId, workspaceId),
  ]);
  expect(beforeParsed.ok && afterParsed.ok).toBe(true);
  if (beforeParsed.ok && afterParsed.ok) {
    const beforeOther = beforeParsed.value.units.find(unit => unit.annotationId === otherAnnotationId)!;
    const afterOther = afterParsed.value.units.find(unit => unit.annotationId === otherAnnotationId)!;
    equalBytes(after.subarray(afterOther.start, afterOther.end), before.subarray(beforeOther.start, beforeOther.end));
  }
  expectContainsBytes(after, free);
}
function mutations(vault: G3MemoryVault) {
  return vault.calls.filter(call => ["create", "write", "activate", "book-activate", "rename", "delete", "cleanup"].includes(call.method));
}

const formats = [
  { label: "schema1 upgraded by normal startup", markerVersion: 1 as const, activeVersion: 2, ownership: "paired-v1" },
  { label: "paired2", markerVersion: 2 as const, activeVersion: 2, ownership: "paired-v1" },
  { label: "embedded3", markerVersion: 3 as const, activeVersion: 3, ownership: "markdown-id-v1" },
] as const;

describe.each(formats)("existing Markdown highlight lifecycle: $label", ({ markerVersion, activeVersion, ownership }) => {
  async function ready(targetNote?: string) {
    const f = await makeFixture(markerVersion, targetNote);
    expect(readMarker(f.vault)).toMatchObject({ schemaVersion: activeVersion, bookNoteOwnership: ownership });
    if (markerVersion === 1) {
      expect(f.claims).toEqual([]);
      expect(f.vault.files.has(`${V3_ROOT}/workspace/books/${bookId}.note-book`)).toBe(true);
      expect([...f.vault.files.keys()].some(path => path.endsWith(".note-owner"))).toBe(true);
    }
    if (markerVersion === 2) {
      for (const claim of f.claims) equalBytes(f.vault.files.get(`${V3_ROOT}/${claim.path}`), claim.bytes);
    }
    if (markerVersion === 3) expect([...f.vault.files.keys()].some(path => path.endsWith(".note-owner") || path.endsWith(".note-book"))).toBe(false);
    expectOneStableMarkdown(f.vault);
    return f;
  }

  it("creates a new highlight in place without adding or renaming the existing Markdown", async () => {
    const f = await ready();
    const otherAnnotation = f.document.annotations.find(item => item.annotationId === otherAnnotationId)!;
    const result = await f.service.apply(readerDataCommandForIntent(createIntent(f)), context("create-existing-markdown"));
    expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", annotationId: createdAnnotationId } });
    expect(readBook(f.vault).annotations.find(item => item.annotationId === otherAnnotationId)).toEqual(otherAnnotation);
    expect(readBook(f.vault).annotations.some(item => item.annotationId === createdAnnotationId)).toBe(true);
    await expectOtherAndFreePreserved(f.original, f.vault.files.get(notePath)!, f.free);
    expectOneStableMarkdown(f.vault);
    expect(f.vault.calls.some(call => call.path === notePath && call.method === "create")).toBe(false);
    expect(f.vault.calls.some(call => call.next === notePath)).toBe(false);
  });

  it("removes a no-body highlight while preserving the other unit and free Markdown", async () => {
    const f = await ready();
    const result = await f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), context("single-remove"));
    expect(result).toMatchObject({ ok: true, value: { kind: "annotation-removed", mode: "without-note" } });
    const persisted = readBook(f.vault);
    expect(persisted.annotations.map(item => item.annotationId)).toEqual([otherAnnotationId]);
    expect(persisted.tombstones?.find(item => item.annotationId === annotationId)).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
    await expectOtherAndFreePreserved(f.original, f.vault.files.get(notePath)!, f.free);
    expectOneStableMarkdown(f.vault);
    equalBytes(f.vault.files.get(sourcePath), f.sourceBytes);
    expect(f.vault.files.has(statePath)).toBe(true);
  });

  it("jointly removes a confirmed note body and highlight in place", async () => {
    const f = await ready("Attached user note");
    const otherAnnotation = f.document.annotations.find(item => item.annotationId === otherAnnotationId)!;
    const result = await f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, true)), context("confirmed-joint-remove"));
    expect(result).toMatchObject({ ok: true, value: { kind: "annotation-removed", mode: "with-note" } });
    const persisted = readBook(f.vault);
    expect(persisted.annotations).toEqual([otherAnnotation]);
    expect(persisted.tombstones?.find(item => item.annotationId === annotationId)).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
    await expectOtherAndFreePreserved(f.original, f.vault.files.get(notePath)!, f.free);
    expect(f.vault.files.get(notePath)).not.toEqual(f.original);
    expectOneStableMarkdown(f.vault);
    equalBytes(f.vault.files.get(sourcePath), f.sourceBytes);
    expect(f.vault.files.has(statePath)).toBe(true);
  });

  it("requires explicit confirmation and rejects a changed note hash before combined removal", async () => {
    const f = await ready("Attached user note");
    const originalBook = Uint8Array.from(f.vault.files.get(bookPath)!);
    const originalNote = Uint8Array.from(f.vault.files.get(notePath)!);
    const unconfirmed = await f.service.apply({ kind: "remove-highlight-and-note", bookId, annotationId,
      payload: { expectedEntryHash: f.hash, confirmed: false } }, context("combined-without-confirmation"));
    expect(unconfirmed).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    equalBytes(f.vault.files.get(bookPath), originalBook); equalBytes(f.vault.files.get(notePath), originalNote);
    expect(mutations(f.vault)).toEqual([]);

    const edited = await f.service.apply(readerDataCommandForIntent({ kind: "edit-note", bookId, annotationId,
      expectedEntryHash: f.hash, userMarkdown: "User edited this note after the prompt.\n" } as G3ReaderIntent), context("edit-before-confirm"));
    expect(edited).toMatchObject({ ok: true, value: { kind: "note-updated" } });
    equalBytes(f.vault.files.get(bookPath), originalBook);
    const afterEdit = Uint8Array.from(f.vault.files.get(notePath)!);
    expect(afterEdit).not.toEqual(originalNote);
    f.vault.calls.splice(0);
    const stale = await f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, true)), context("stale-confirmed-delete"));
    expect(stale).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(bookPath), originalBook); equalBytes(f.vault.files.get(notePath), afterEdit);
    expect(mutations(f.vault)).toEqual([]);
    await expectOtherAndFreePreserved(originalNote, afterEdit, f.free);
    expectOneStableMarkdown(f.vault);
  });

  it("settles a note-first combined deletion after restart by finalizing Book only", async () => {
    const f = await ready("Write once, then restart");
    let committedBookActivations = 0;
    f.vault.hook = (call, phase) => {
      if (isBookActivation(call) && phase === "before" && committedBookActivations === 1) return failed();
      if (isBookActivation(call) && phase === "after") committedBookActivations++;
    };
    const first = await f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, true)), context("combined-interrupted-after-note"));
    expect(first).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(committedBookActivations).toBe(1);
    expect(readBook(f.vault)).toMatchObject({ revision: 1, annotations: expect.arrayContaining([expect.objectContaining({ annotationId })]),
      tombstones: [expect.objectContaining({ annotationId, status: "pending", expectedEntryHash: f.hash })] });
    const noteAfterWrite = Uint8Array.from(f.vault.files.get(notePath)!);
    await expectOtherAndFreePreserved(f.original, noteAfterWrite, f.free);
    expectOneStableMarkdown(f.vault);

    f.vault.hook = undefined;
    const restartedStore = new V3WorkspaceStore(f.vault);
    const initialized = await restartedStore.validateOrInitialize(workspaceContext("restart-initialize"));
    expect(initialized.ok).toBe(true);
    const restartedNotes = createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: restartedStore });
    const patch = vi.spyOn(restartedNotes, "patch");
    const restarted = createV3ReaderDataService({ workspaceStore: restartedStore, bookNotes: restartedNotes,
      publicationService: publication(f.vault), now: () => later });
    f.vault.calls.splice(0);
    const recovery = await restarted.reconcile(bookId, context("restart-reconcile"));
    expect(recovery, JSON.stringify(recovery, (_key, value) => value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack } : value)).toMatchObject({ ok: true,
      value: { diagnostics: [expect.objectContaining({ kind: "recovered-delete", annotationId })] } });
    expect(patch).not.toHaveBeenCalled();
    equalBytes(f.vault.files.get(notePath), noteAfterWrite);
    expect(readBook(f.vault)).toMatchObject({ revision: 2, annotations: [expect.objectContaining({ annotationId: otherAnnotationId })],
      tombstones: [expect.objectContaining({ annotationId, status: "finalized", expectedEntryHash: f.hash })] });
    expect(f.vault.calls.some(call => call.method === "activate" && call.path === notePath)).toBe(false);
    expect(f.vault.calls.some(call => call.method === "rename" && call.next === notePath)).toBe(false);
    expectOneStableMarkdown(f.vault);
  });
});

describe("paired2 target-only action I/O", () => {
  it.each(["create", "single-delete", "confirmed-delete"] as const)("does not scan other Books during %s after admission", async action => {
    const f = await makeFixture(2, action === "confirmed-delete" ? "Attached user note" : undefined, { includeOtherBook: true });
    if (!f.otherDocument || !f.otherSourceBytes) throw new Error("Second Book fixture was not installed");
    const otherBookBefore = Uint8Array.from(f.vault.files.get(otherBookPath)!);
    const otherNoteBefore = Uint8Array.from(f.vault.files.get(otherNotePath)!);
    const otherSourceBefore = Uint8Array.from(f.vault.files.get(otherSourcePath)!);
    const otherStateBefore = Uint8Array.from(f.vault.files.get(otherStatePath)!);
    const otherClaimsBefore = f.otherClaims.map(claim => [
      `${V3_ROOT}/${claim.path}`, Uint8Array.from(f.vault.files.get(`${V3_ROOT}/${claim.path}`)!),
    ] as const);

    const result = action === "create"
      ? await f.service.apply(readerDataCommandForIntent(createIntent(f)), context("paired2-scoped-create"))
      : await f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, action === "confirmed-delete")),
        context(`paired2-scoped-${action}`));
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    const bookDirectory = `${V3_ROOT}/workspace/books`;
    const bookListPaths = f.vault.calls.filter(call => call.method === "list"
      && (call.path === bookDirectory || call.path.startsWith(`${bookDirectory}/`))).map(call => `${call.method} ${call.path}`);
    expect.soft(bookListPaths, `Books directory scans: ${bookListPaths.join(", ")}`).toEqual([]);
    const otherBookAssetPaths = new Set([otherBookPath, otherNotePath, otherSourcePath, otherStatePath,
      ...otherClaimsBefore.map(([path]) => path)]);
    const otherReads = f.vault.calls.filter(call => call.method === "read" && otherBookAssetPaths.has(call.path))
      .map(call => `${call.method} ${call.path}`);
    expect.soft(otherReads, `Other-book reads: ${otherReads.join(", ")}`).toEqual([]);
    equalBytes(f.vault.files.get(otherBookPath), otherBookBefore);
    equalBytes(f.vault.files.get(otherNotePath), otherNoteBefore);
    equalBytes(f.vault.files.get(otherSourcePath), otherSourceBefore);
    equalBytes(f.vault.files.get(otherStatePath), otherStateBefore);
    for (const [path, raw] of otherClaimsBefore) equalBytes(f.vault.files.get(path), raw);
  });

  it("does not fall back to an ordinary note patch when a paired ownership slot is damaged", async () => {
    const f = await makeFixture(2, "Attached user note");
    const brokenClaimPath = `${V3_ROOT}/${f.claims[0]!.path}`;
    const survivingClaimPath = `${V3_ROOT}/${f.claims[1]!.path}`;
    const survivingClaim = Uint8Array.from(f.vault.files.get(survivingClaimPath)!);
    f.vault.files.delete(brokenClaimPath);
    f.vault.calls.splice(0);
    const originalBook = Uint8Array.from(f.vault.files.get(bookPath)!);
    const originalNote = Uint8Array.from(f.vault.files.get(notePath)!);
    const patch = vi.spyOn(f.notes, "patch");

    const result = await f.service.apply(readerDataCommandForIntent(createIntent(f)), context("damaged-paired-slot-create"));
    expect(result).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(patch).not.toHaveBeenCalled();
    equalBytes(f.vault.files.get(bookPath), originalBook);
    equalBytes(f.vault.files.get(notePath), originalNote);
    equalBytes(f.vault.files.get(survivingClaimPath), survivingClaim);
    expect(f.vault.files.has(brokenClaimPath)).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
    expect(f.vault.calls.some(call => call.path === notePath && ["activate", "create", "write"].includes(call.method))).toBe(false);
    expect(f.vault.calls.some(call => call.next === notePath)).toBe(false);
  });
});

describe("schema1 missing Markdown with finalized history", () => {
  it("does not treat an annotation-free Book with a finalized tombstone as a first-note creation", async () => {
    const f = await makeFixture(1, undefined, { finalizedRemoval: true });
    expect(readMarker(f.vault)).toMatchObject({ schemaVersion: 2, bookNoteOwnership: "paired-v1" });
    expect(readBook(f.vault)).toMatchObject({ annotations: [], tombstones: [
      expect.objectContaining({ annotationId, status: "finalized" }),
    ] });
    expect(f.vault.files.has(notePath)).toBe(false);
    const before = Uint8Array.from(f.vault.files.get(bookPath)!);

    const result = await f.service.apply(readerDataCommandForIntent(createIntent(f)), context("missing-md-after-finalized-history"));
    expect(result.ok).toBe(false);
    equalBytes(f.vault.files.get(bookPath), before);
    expect(f.vault.files.has(notePath)).toBe(false);
    expect(readBook(f.vault)).toMatchObject({ annotations: [], tombstones: [
      expect.objectContaining({ annotationId, status: "finalized" }),
    ] });
    expect(mutations(f.vault)).toEqual([]);
  });
});

describe("paired2 interrupted ownership loss during confirmed joint removal", () => {
  it("admits the actual final pair without a terminal, but not after a reciprocal claim changes", async () => {
    const f = await makeFixture(2, "User-confirmed body");
    let written = 0;
    f.vault.hook = (call, phase) => {
      if (isBookActivation(call) && phase === "after" && ++written === 2) return failed();
    };
    const saved = await f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, true)), context("lost-final-ack"));
    expect(saved).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(written).toBe(2);
    f.vault.hook = undefined;
    const evidence = [...f.vault.files.keys()].filter(p => p.endsWith(".highlight.json"));
    expect(evidence).toHaveLength(1);
    expect([...f.vault.files.keys()].some(p => p.endsWith(".highlight-settled.json"))).toBe(false);
    const retained = Uint8Array.from(f.vault.files.get(evidence[0])!);
    const book = Uint8Array.from(f.vault.files.get(bookPath)!);
    const markdown = Uint8Array.from(f.vault.files.get(notePath)!);
    const slot = `${V3_ROOT}/${f.claims[1].path}`;
    f.vault.calls.splice(0);
    expect(await inspectBootstrapResponsibilities(f.vault, workspaceContext("maintenance-final"))).toMatchObject({ ok: true });
    f.vault.files.set(slot, bytes("externally changed ownership"));
    expect(await inspectBootstrapResponsibilities(f.vault, workspaceContext("maintenance-changed-claim")))
      .toMatchObject({ ok: false, error: { code: "partial" } });
    expect(mutations(f.vault)).toEqual([]);
    equalBytes(f.vault.files.get(evidence[0]), retained);
    equalBytes(f.vault.files.get(bookPath), book);
    equalBytes(f.vault.files.get(notePath), markdown);
    equalBytes(f.vault.files.get(slot), bytes("externally changed ownership"));
  });

  it("retains pending Book, original Markdown and surviving claim instead of guessing or replaying", async () => {
    const f = await makeFixture(2, "Do not erase while ownership is broken");
    const brokenClaimPath = `${V3_ROOT}/${f.claims[0]!.path}`;
    const survivingClaimPath = `${V3_ROOT}/${f.claims[1]!.path}`;
    const survivingClaim = Uint8Array.from(f.vault.files.get(survivingClaimPath)!);
    let pendingCommitted = false;
    f.vault.hook = (call, phase) => {
      if (isBookActivation(call) && phase === "after" && !pendingCommitted) {
        pendingCommitted = true;
        f.vault.files.delete(brokenClaimPath);
      }
    };
    const result = await f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, true)), context("paired-ownership-loss"));
    expect(result.ok).toBe(false);
    expect(pendingCommitted).toBe(true);
    expect(f.vault.files.has(brokenClaimPath)).toBe(false);
    equalBytes(f.vault.files.get(survivingClaimPath), survivingClaim);
    expect(readBook(f.vault)).toMatchObject({ revision: 1, annotations: expect.arrayContaining([expect.objectContaining({ annotationId })]),
      tombstones: [expect.objectContaining({ annotationId, status: "pending", expectedEntryHash: f.hash })] });
    equalBytes(f.vault.files.get(notePath), f.original);
    equalBytes(f.vault.files.get(sourcePath), f.sourceBytes);
    expectOneStableMarkdown(f.vault);

    f.vault.hook = undefined;
    const restartedStore = new V3WorkspaceStore(f.vault);
    const initialized = await restartedStore.validateOrInitialize(workspaceContext("paired-restart-initialize"));
    expect(initialized.ok).toBe(true);
    const restartedNotes = createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: restartedStore });
    const patch = vi.spyOn(restartedNotes, "patch");
    const restarted = createV3ReaderDataService({ workspaceStore: restartedStore, bookNotes: restartedNotes,
      publicationService: publication(f.vault), now: () => later });
    f.vault.calls.splice(0);
    expect(await restarted.reconcile(bookId, context("paired-reconcile"))).toMatchObject({ ok: false,
      error: { code: "security-rejected" } });
    expect(patch).not.toHaveBeenCalled();
    equalBytes(f.vault.files.get(notePath), f.original);
    equalBytes(f.vault.files.get(survivingClaimPath), survivingClaim);
    expect(f.vault.files.has(brokenClaimPath)).toBe(false);
    expect(readBook(f.vault)).toMatchObject({ revision: 1, tombstones: [expect.objectContaining({ annotationId, status: "pending" })] });
    expect(mutations(f.vault)).toEqual([]);
  });
});
