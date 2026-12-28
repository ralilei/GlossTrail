// @ts-ignore Vitest runs on Node; this project does not include Node ambient types.
import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { createDomainError, errorResult, okResult, type JsonObject, type OperationContext } from "../src/data/contracts";
import type { PublicationContentNode, PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import type { BookDocumentWrite, CreateHighlightIntent, G3ReaderIntent, ReadingStatePatch } from "../src/data/reader-data-contracts";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { parseSemanticBookNoteV3, patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createPublicationService } from "../src/data/publication-service";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { V3ReaderSession } from "../src/data/reader-session";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION } from "../src/data/contracts";
import { artifactRootForPath, isJsonStagingRoot, V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { validateBookDocumentV3, type BookDocumentV3 } from "../src/data/v3-models";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { G3MemoryVault, type G3VaultCall } from "./helpers/g3-memory-vault";
import type { WorkingCopyRetirement, VaultAdapter } from "../src/data/adapter-contracts";

const bookId = "12345678-1234-4234-8234-123456789abc";
const annotationId = "11111111-1234-4234-8234-123456789abc";
const otherAnnotationId = "22222222-1234-4234-8234-123456789abc";
const workspaceId = "batch4-workspace";
const timestamp = "2026-10-02T00:00:00.000Z";
const later = "2026-10-03T00:00:00.000Z";
const bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
const notePath = `${V3_ROOT}/notes/user-notes.md`;
const statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
const sourcePath = `${V3_ROOT}/library/original.epub`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value: string) => encoder.encode(value);
const ctx = (controller = new AbortController()): OperationContext => ({ operationId: "batch4", bookId, generation: 0, signal: controller.signal });
const failed = () => createDomainError("failed", { message: "injected Batch 4 boundary" });
const sha = async (value: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", value)), (byte) => byte.toString(16).padStart(2, "0")).join("");
const readDocument = (vault: G3MemoryVault): BookDocumentV3 => JSON.parse(decoder.decode(vault.files.get(bookPath)!));
const putDocument = (vault: G3MemoryVault, value: BookDocumentV3) => vault.files.set(bookPath, bytes(JSON.stringify(value)));
const equalBytes = (actual: Uint8Array | undefined, expected: Uint8Array) => expect(actual && Array.from(actual)).toEqual(Array.from(expected));
function expectContainsBytes(actual: Uint8Array, expected: Uint8Array) {
  const start = actual.findIndex((_byte, offset) => offset + expected.length <= actual.length && expected.every((byte, index) => actual[offset + index] === byte));
  expect(start).toBeGreaterThanOrEqual(0);
  equalBytes(actual.subarray(start, start + expected.length), expected);
}
const artifactStageRoot = (path: string) => artifactRootForPath(path);
const isJsonStagePath = (path: string) => {
  const root = artifactStageRoot(path);
  return !!root && isJsonStagingRoot(root);
};
const stages = (vault: G3MemoryVault) => [...vault.files.keys()].filter(isJsonStagePath);
const mutations = (vault: G3MemoryVault) => vault.calls.filter((call) => ["create", "write", "activate", "state-activate", "rename", "delete", "cleanup"].includes(call.method));
// Existing notes activate conditionally in place; only an explicitly absent first note uses vacancy rename.
const isNoteActivation = (call: G3VaultCall) => call.method === "activate" && call.path === notePath
  || call.method === "rename" && call.path.endsWith("/notes/proposed.md") && call.next === notePath;
const annotation = (id: string) => ({ annotationId: id, type: "highlight" as const, color: "yellow" as const,
  locator: { kind: "epub-text" as const, href: "chapter.xhtml", range: {}, quote: {} }, sectionPath: ["Chapter"],
  excerpt: "Technical excerpt", projectionState: "consistent" as const, createdAt: timestamp, updatedAt: timestamp });

/** Explicit contract fake for non-source protocol cases; integrity is still checked against actual shared source bytes. */
function publicationFake(vault: G3MemoryVault) {
  const close = vi.fn<PublicationHandle["close"]>(async (context) => okResult(context.operationId, undefined));
  const handle: PublicationHandle = { metadata: () => ({ title: "Synthetic", authors: [], format: "epub" }), navigation: () => ({ entries: [] }),
    search: async (_query, context) => errorResult(context.operationId, createDomainError("unsupported")),
    captureLocator: async (_selection, context) => errorResult(context.operationId, createDomainError("unsupported")),
    resolveLocator: async (_locator, context) => errorResult(context.operationId, createDomainError("unsupported")), close };
  const open = vi.fn<PublicationService["open"]>(async (source, context, options) => {
    const raw = vault.files.get(`${V3_ROOT}/${source.relativePath}`);
    if (!raw) return errorResult(context.operationId, createDomainError("missing"));
    if (options?.expectedSha256 !== await sha(Uint8Array.from(raw))) return errorResult(context.operationId, createDomainError("source-changed"));
    return okResult(context.operationId, handle);
  });
  const publication: PublicationService = { open, inspect: async (_source, context) => okResult(context.operationId, handle.metadata()) };
  return { publication, open, close, handle };
}

async function instances(vault: G3MemoryVault, publication: PublicationService) {
  const store = new V3WorkspaceStore(vault);
  const initialized = await store.validateOrInitialize({ ...ctx(), bookId: undefined });
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const notes = createV3BookNotes({ vaultAdapter: vault, workspaceStore: store });
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication, now: () => later });
  return { store, notes, service };
}
/** Explicit exclusive-memory host capability. This does not assert SDK compare-and-delete support. */
function installRetirement(vault: G3MemoryVault) {
  const host: VaultAdapter = vault;
  host.retireWorkingCopy = async (request: WorkingCopyRetirement, operation) => {
    const call: G3VaultCall = { method: "cleanup", path: request.root, context: operation };
    vault.calls.push(call);
    const before = await vault.hook?.(call, "before"); if (before) return errorResult(operation.operationId, before);
    const actualFiles = [...vault.files.keys()].filter(path => path.startsWith(`${request.root}/`));
    const actualDirs = [...vault.dirs].filter(path => path === request.root || path.startsWith(`${request.root}/`));
    const equalPaths = (actual: readonly string[], expected: readonly string[]) => actual.length === expected.length && expected.every(path => actual.includes(path));
    if (!equalPaths(actualFiles, request.files.map(file => file.path)) || !equalPaths(actualDirs, request.directories)
      || [...request.files, ...(request.guards ?? [])].some(file => {
        const actual = vault.files.get(file.path);
        return !actual || actual.length !== file.expectedRaw.length || actual.some((byte, index) => byte !== file.expectedRaw[index]);
      })) return errorResult(operation.operationId, createDomainError("conflict"));
    for (const file of request.files) vault.files.delete(file.path);
    for (const path of request.directories) vault.dirs.delete(path);
    const after = await vault.hook?.(call, "after");
    return after ? errorResult(operation.operationId, after) : okResult(operation.operationId, {});
  };
  host.removeEmptyTemporaryDirectory = async (path, operation) => {
    if ([...vault.files.keys(), ...vault.dirs].some(member => member.startsWith(`${path}/`))) return errorResult(operation.operationId, createDomainError("conflict"));
    vault.dirs.delete(path); return okResult(operation.operationId, {});
  };
}
async function fixture(note: string | undefined = undefined, source = bytes("Synthetic source"), ownership: "legacy" | "embedded" = "legacy") {
  const vault = new G3MemoryVault(); installRetirement(vault);
  vault.dirs.add(V3_ROOT);
  for (const directory of V3_DIRECTORIES) vault.dirs.add(`${V3_ROOT}/${directory}`);
  vault.files.set(V3_MARKER, bytes(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
    ...(ownership === "embedded" ? { schemaVersion: 3, bookNoteOwnership: "markdown-id-v1" } : { schemaVersion: 1 }), workspaceId, createdAt: timestamp })));
  const document: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
    metadata: { title: "Synthetic", authors: [], format: "epub" }, source: { path: "library/original.epub", sha256: await sha(source), byteSize: source.length },
    note: { path: "notes/user-notes.md", format: "reading-notes-v3" }, annotations: [annotation(annotationId), annotation(otherAnnotationId)],
    libraryMetadata: { tags: ["preserve"] }, createdAt: timestamp, updatedAt: timestamp };
  putDocument(vault, document);
  vault.files.set(sourcePath, Uint8Array.from(source));
  vault.files.set(statePath, bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));
  let raw = bytes(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${bookId}\r\n---\r\n`);
  for (const id of [annotationId, otherAnnotationId]) {
    const created = await patchSemanticBookNoteV3(raw, bookId, workspaceId, { bookId, annotationId: id, precondition: { kind: "create" },
      payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: id === annotationId ? "Independently edited quote" : "Other quotation", eol: "\r\n",
        ...(id === annotationId ? (note === undefined ? {} : { noteMarkdown: note }) : { noteMarkdown: "Other user note" }) } });
    if (!created.ok) throw new Error(created.reason);
    raw = created.value.bytes;
  }
  const free = bytes("\r\n# Free 用户 content\r\n```text\r\nLeave these bytes alone.\r\n```\r\n");
  const original = new Uint8Array(raw.length + free.length); original.set(raw); original.set(free, raw.length);
  vault.files.set(notePath, original);
  const pub = publicationFake(vault);
  const ports = await instances(vault, pub.publication);
  const aggregate = await ports.notes.load(bookId, ctx());
  if (!aggregate.ok) throw new Error(JSON.stringify(aggregate));
  const hash = aggregate.value.units.find((unit) => unit.annotationId === annotationId)!.entryHash;
  const other = aggregate.value.units.find((unit) => unit.annotationId === otherAnnotationId)!;
  vault.calls.splice(0);
  return { vault, ...ports, pub, hash, other, original, free, document };
}
function removeBookActivationCapability<T extends { vault: G3MemoryVault }>(f: T): T {
  const marker = JSON.parse(decoder.decode(f.vault.files.get(V3_MARKER)!)) as { schemaVersion?: number; bookNoteOwnership?: string };
  if (marker.schemaVersion !== 2 || marker.bookNoteOwnership !== "paired-v1") throw new Error("fallback fixture must be a schema1-to-paired workspace");
  if (typeof f.vault.activateExistingHighlightBookIfUnchanged !== "function") throw new Error("test host is missing its normal Book activation capability");
  Object.defineProperty(f.vault, "activateExistingHighlightBookIfUnchanged", { configurable: true, value: undefined });
  if (f.vault.activateExistingHighlightBookIfUnchanged !== undefined) throw new Error("fallback fixture still exposes Book activation");
  return f;
}
async function schema1PairedFallbackFixture(note?: string, source = bytes("Synthetic source")) {
  return removeBookActivationCapability(await fixture(note, source, "legacy"));
}
const deleteIntent = (hash: string, combined = false): G3ReaderIntent => combined
  ? { kind: "remove-highlight-and-note", bookId, annotationId, expectedEntryHash: hash, confirmed: true }
  : { kind: "remove-highlight", bookId, annotationId, expectedEntryHash: hash };
const remove = (f: Awaited<ReturnType<typeof fixture>>, combined = false, context = ctx()) => f.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, combined)), context);
async function expectProtected(f: Awaited<ReturnType<typeof fixture>>) {
  equalBytes(f.vault.files.get(sourcePath), bytes("Synthetic source"));
  equalBytes(f.vault.files.get(statePath), bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));
  const aggregate = await f.notes.load(bookId, ctx()); expect(aggregate.ok).toBe(true);
  if (aggregate.ok) expect(aggregate.value.units.find((unit) => unit.annotationId === otherAnnotationId)).toEqual(f.other);
  const beforeParsed = await parseSemanticBookNoteV3(f.original, bookId, workspaceId);
  const afterRaw = f.vault.files.get(notePath)!;
  const afterParsed = await parseSemanticBookNoteV3(afterRaw, bookId, workspaceId);
  expect(beforeParsed.ok && afterParsed.ok).toBe(true);
  if (beforeParsed.ok && afterParsed.ok) {
    const before = beforeParsed.value.units.find((unit) => unit.annotationId === otherAnnotationId)!;
    const after = afterParsed.value.units.find((unit) => unit.annotationId === otherAnnotationId)!;
    equalBytes(afterRaw.subarray(after.start, after.end), f.original.subarray(before.start, before.end));
  }
  expectContainsBytes(afterRaw, f.free);
}
function pending(vault: G3MemoryVault, hash: string) {
  const doc = readDocument(vault);
  putDocument(vault, { ...doc, tombstones: [{ annotationId, status: "pending", expectedEntryHash: hash, createdAt: timestamp }] });
}
const isBookStage = (call: G3VaultCall) => isJsonStagePath(call.path) && call.path.endsWith(`/books/${bookId}.json`);

const resumeLocator = () => ({ kind: "epub-text" as const, payload: {
  href: "chapter.xhtml", range: { unit: "utf16" as const, start: 0, end: 0 },
  quote: { normalization: "safe-content-utf16-v1" as const, exact: "", prefix: "", suffix: "" },
} });
const statePatch = (document: BookDocumentV3, expectedRevision = 0) => ({ payload: {
  expectedRevision, expectedSource: { ...document.source }, reason: "toc", resume: { locator: resumeLocator() },
} });

describe("numeric reading-state copy production orchestration", () => {
  it("validates and saves two canonical books without ever operating on invalid-byte copies", async () => {
    const f = await fixture(); const otherId = "33333333-1234-4234-8234-123456789abc";
    const second: BookDocumentV3 = { ...structuredClone(f.document), bookId: otherId, annotations: [], note: { path: "notes/second.md", format: "reading-notes-v3" } };
    f.vault.files.set(`${V3_ROOT}/workspace/books/${otherId}.json`, bytes(JSON.stringify(second)));
    f.vault.files.set(`${V3_ROOT}/workspace/states/${otherId}.json`, bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: otherId, revision: 0 })));
    const copies = new Map([bookId, otherId, "orphan"].map((id) => [`${V3_ROOT}/workspace/states/${id} 3.json`, new Uint8Array([255, 254, 0])]));
    for (const [path, raw] of copies) f.vault.files.set(path, raw.slice());
    const runtime = await instances(f.vault, f.pub.publication);
    for (const [id, document] of [[bookId, f.document], [otherId, second]] as const) {
      const context = { ...ctx(), bookId: id };
      expect(await runtime.service.loadReadingState(id, context)).toMatchObject({ ok: true, value: { revision: 0 } });
      expect(await runtime.service.saveReadingState(id, statePatch(document), context)).toMatchObject({ ok: true, value: { revision: 1 } });
    }
    const scopedAt = f.vault.calls.length;
    expect(await runtime.store.queryReadingStateCopies(ctx())).toMatchObject({ ok: true, value: { total: 1, copies: [expect.objectContaining({ bookId })] } });
    const listed = f.vault.calls.slice(scopedAt).filter(call => call.method === "list").map(call => call.path);
    expect(listed).toContain(`${V3_ROOT}/workspace/states`); expect(listed).not.toContain(`${V3_ROOT}/workspace/books`);
    expect(await runtime.service.queryReadingStateCopies!({ ...ctx(), bookId: undefined })).toMatchObject({ ok: true, value: { total: 3, copies: expect.arrayContaining([expect.objectContaining({ bookId: "orphan" })]) } });
    for (const [path, raw] of copies) equalBytes(f.vault.files.get(path), raw);
    expect(f.vault.calls.filter((call) => copies.has(call.path) || call.next && copies.has(call.next))).toEqual([]);
  });
  it.each(["missing", "invalid"])("does not create over %s canonical with copies through real G3 save", async (mode) => {
    const f = await fixture(); f.vault.files.set(`${statePath.slice(0, -5)} 3.json`, bytes("not a state"));
    if (mode === "missing") f.vault.files.delete(statePath); else f.vault.files.set(statePath, bytes("{"));
    const before = f.vault.files.get(statePath)?.slice();
    const { expectedRevision: _revision, ...payload } = statePatch(f.document).payload;
    const patch = { payload: { ...payload, existingRevisionPrecondition: { kind: "create" } } };
    const result = await f.service.saveReadingState(bookId, patch, ctx());
    expect(result).toMatchObject({ ok: false, error: { code: mode === "missing" ? "conflict" : "security-rejected", cause: { kind: "reading-state-copy-protection" } } });
    expect(f.vault.files.get(statePath)).toEqual(before);
    expect(f.vault.calls.some((call) => call.method === "rename" && call.next === statePath)).toBe(false);
  });
});

describe("U5 BookDocument construction prestate", () => {
  it.each(["other-annotation", "unknown-technical"])("U5 rejects same-revision %s edits after construction before the real Store initial read", async (field) => {
    const f = await fixture();
    const protectedBytes = new Map([notePath, sourcePath, statePath].map((path) => [path, f.vault.files.get(path)!.slice()]));
    const originalWrite = f.store.writeBook.bind(f.store);
    let entered!: () => void; let release!: () => void;
    const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const releaseGate = new Promise<void>((resolve) => { release = resolve; });
    const intercept = vi.spyOn(f.store, "writeBook").mockImplementation(async (command, context) => {
      expect(command.payload.revision).toBe(1);
      expect((command.payload.annotations as JsonObject[]).find((item) => item.annotationId === annotationId)?.color).toBe("green");
      entered(); await releaseGate;
      return originalWrite(command, context);
    });
    const operation = f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId, expectedRevision: 0, color: "green" }), ctx());
    await enteredGate;
    const external = readDocument(f.vault);
    if (field === "other-annotation") external.annotations[1].color = "blue";
    else Reflect.set(external, "externalTechnical", { owner: "external-editor", retained: [1, 2] });
    const externalBytes = bytes(JSON.stringify(external, null, 2));
    f.vault.files.set(bookPath, externalBytes);
    release(); const result = await operation; intercept.mockRestore();
    expect.soft(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    if (field === "other-annotation") expect.soft(readDocument(f.vault).annotations[1].color).toBe("blue");
    else expect.soft(Reflect.get(readDocument(f.vault), "externalTechnical")).toEqual({ owner: "external-editor", retained: [1, 2] });
    expect.soft(readDocument(f.vault)).toEqual(external);
    expect.soft(Array.from(f.vault.files.get(bookPath)!)).toEqual(Array.from(externalBytes));
    expect(stages(f.vault)).toEqual([]); expect(mutations(f.vault)).toEqual([]);
    for (const [path, value] of protectedBytes) equalBytes(f.vault.files.get(path), value);
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: external });
    equalBytes(f.vault.files.get(bookPath), externalBytes);
  });

  it.each(["unchanged", "reformatted"])("U5 accepts %s construction prestate without persisting runtime evidence", async (mode) => {
    const f = await fixture(); const originalWrite = f.store.writeBook.bind(f.store);
    const intercept = vi.spyOn(f.store, "writeBook").mockImplementation(async (command, context) => {
      if (mode === "reformatted") {
        const document = readDocument(f.vault);
        f.vault.files.set(bookPath, bytes(JSON.stringify(Object.fromEntries(Object.entries(document).reverse()), null, 2)));
      }
      return originalWrite(command, context);
    });
    const result = await f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId, expectedRevision: 0, color: "green" }), ctx());
    intercept.mockRestore();
    expect(result).toMatchObject({ ok: true, value: { kind: "color-updated", revision: 1, color: "green" } });
    const persisted = readDocument(f.vault);
    expect(persisted).not.toHaveProperty("expectedDocument");
    expect(persisted.annotations[1]).toEqual(f.document.annotations[1]);
    equalBytes(f.vault.files.get(notePath), f.original); await expectProtected(f);
  });
});

describe("U5 BookDocument original JSON-root compatibility", () => {
  it.each(["leaf31", "leaf32", "leaf33", "width5000"])("U5 preserves independent document JSON bounds for %s", async (shape) => {
    const f = await fixture(); const expectedDocument = structuredClone(f.document);
    let preserved: unknown = shape === "width5000" ? Array.from({ length: 5000 }, (_value, index) => index) : "leaf";
    if (shape !== "width5000") for (let depth = 1; depth < Number(shape.slice(4)); depth += 1) preserved = [preserved];
    Reflect.set(expectedDocument, "externalTechnical", preserved);
    const payload = structuredClone({ ...expectedDocument, revision: 1 });
    const valid = shape !== "leaf33";
    expect(validateBookDocumentV3(expectedDocument).ok).toBe(valid);
    expect(validateBookDocumentV3(payload).ok).toBe(valid);
    putDocument(f.vault, expectedDocument);
    const before = new Map(f.vault.files);
    const command: BookDocumentWrite = { bookId, precondition: { kind: "update", expectedRevision: 0 }, payload, expectedDocument };
    if (shape === "leaf31") Object.setPrototypeOf(command, null);
    const result = await f.store.writeBook(command, ctx());
    expect(result).toMatchObject(valid ? { ok: true, value: { revision: 1 } } : { ok: false, error: { code: "invalid-input" } });
    if (valid) {
      expect(readDocument(f.vault)).toEqual(payload); equalBytes(f.vault.files.get(notePath), f.original); await expectProtected(f);
    } else {
      expect(f.vault.calls).toEqual([]);
      for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
    }
  });
});

describe("U5 BookDocument strict descriptor shell", () => {
  it.each(["symbol", "nonenumerable", "accessor", "undefined", "prototype", "unknown", "cyclic-snapshot", "cyclic-payload"])("U5 rejects %s shell or field before I/O without reading getters", async (problem) => {
    const f = await fixture(); const before = new Map(f.vault.files); let getters = 0;
    const command: BookDocumentWrite = { bookId, precondition: { kind: "update", expectedRevision: 0 },
      payload: structuredClone({ ...f.document, revision: 1 }), expectedDocument: structuredClone(f.document) };
    if (problem === "symbol") Reflect.set(command, Symbol("unsupported"), true);
    if (problem === "nonenumerable") Object.defineProperty(command, "bookId", { enumerable: false });
    if (problem === "accessor") Object.defineProperty(command, "expectedDocument", { enumerable: true, get: () => { getters += 1; throw new Error("shell getter must not execute"); } });
    if (problem === "undefined") Reflect.set(command, "expectedDocument", undefined);
    if (problem === "prototype") Object.setPrototypeOf(command, { inherited: true });
    if (problem === "unknown") Reflect.set(command, "unknown", true);
    if (problem === "cyclic-snapshot") Reflect.set(command.expectedDocument!, "cycle", command.expectedDocument);
    if (problem === "cyclic-payload") Reflect.set(command.payload, "cycle", command.payload);
    expect(await f.store.writeBook(command, ctx())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(getters).toBe(0); expect(f.vault.calls).toEqual([]);
    for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
  });
});

describe("U5 BookDocument captured semantic validation", () => {
  it.each(["every", "entries", "kind", "metadata"].flatMap((field) =>
    ["throwing", "forwarding"].map((behavior) => ({ field, behavior }))))("U5 rejects standard-prototype $behavior $field proxies before semantic property access", async ({ field, behavior }) => {
    const f = await fixture(); const snapshot = structuredClone(f.document);
    const payload = structuredClone({ ...snapshot, revision: 1 }); let semanticGets = 0;
    const proxy = <T extends object>(target: T): T => new Proxy(target, { get: (target, key, receiver) => {
      if (key === field) {
        semanticGets += 1;
        if (behavior === "throwing") throw new Error("caller semantic property must not execute");
      }
      return Reflect.get(target, key, receiver);
    } });
    if (field === "every") snapshot.metadata.authors = proxy(snapshot.metadata.authors);
    if (field === "entries") snapshot.annotations = proxy(snapshot.annotations);
    const expectedDocument = field === "kind" || field === "metadata" ? proxy(snapshot) : snapshot;
    const before = new Map(f.vault.files);
    const outcome = await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, payload, expectedDocument }, ctx())
      .then((result) => ({ result }), (rejection: unknown) => ({ rejection }));
    expect.soft(outcome).toMatchObject({ result: { ok: false, error: { code: "invalid-input", message: "BookDocument command could not be captured" } } });
    if ("result" in outcome && !outcome.result.ok) expect.soft(outcome.result.error.cause).toMatchObject({ name: "DataCloneError" });
    expect.soft(semanticGets).toBe(0); expect.soft(f.vault.calls).toEqual([]);
    for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
  });
});

describe("U5 BookDocument reflection failures", () => {
  it.each(["prototype", "keys", "descriptor"])("U5 returns typed invalid-input for a throwing array %s reflection trap", async (trap) => {
    const f = await fixture(); const expectedDocument = structuredClone(f.document);
    const payload = structuredClone({ ...expectedDocument, revision: 1 });
    const cause = new Error("array reflection trap executed"); let walkEntered = false; let trapCalls = 0; let getterCalls = 0;
    const fail = (): never => { trapCalls += 1; throw cause; };
    expectedDocument.metadata.authors = new Proxy([], {
      getPrototypeOf: () => { walkEntered = true; return trap === "prototype" ? fail() : Array.prototype; },
      ownKeys: (target) => walkEntered && trap === "keys" ? fail() : Reflect.ownKeys(target),
      getOwnPropertyDescriptor: (target, key) => walkEntered && trap === "descriptor" ? fail() : Reflect.getOwnPropertyDescriptor(target, key),
      get: (target, key, receiver) => {
        if (key === "every" || key === "entries") { getterCalls += 1; throw new Error("caller array method must not be read"); }
        return Reflect.get(target, key, receiver);
      },
    });
    const before = new Map(f.vault.files);
    const outcome = await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, payload, expectedDocument }, ctx())
      .then((result) => ({ result }), (rejection: unknown) => ({ rejection }));
    expect.soft(outcome).toMatchObject({ result: { ok: false, error: { code: "invalid-input", message: "book document write reflection failed" } } });
    if ("result" in outcome && !outcome.result.ok) expect.soft(outcome.result.error.cause).toBe(cause);
    expect.soft(trapCalls).toBe(1); expect.soft(getterCalls).toBe(0); expect.soft(f.vault.calls).toEqual([]);
    for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
  });
});

describe("U5 BookDocument nested array prototypes", () => {
  it.each(["authors", "annotations", "unknown-snapshot", "unknown-payload"].flatMap((field) =>
    ["throwing", "nonthrowing"].map((behavior) => ({ field, behavior }))))("U5 rejects $field inherited $behavior array getters without evaluating them", async ({ field, behavior }) => {
    const f = await fixture(); const expectedDocument = structuredClone(f.document);
    const preserved = [{ values: ["retained"] }];
    if (field === "unknown-snapshot") { Reflect.set(expectedDocument, "externalTechnical", preserved); putDocument(f.vault, expectedDocument); }
    const payload = structuredClone({ ...expectedDocument, revision: 1 });
    if (field === "unknown-payload") Reflect.set(payload, "externalTechnical", preserved);
    const array = field === "authors" ? expectedDocument.metadata.authors : field === "annotations" ? expectedDocument.annotations : preserved[0].values;
    const method = field === "annotations" ? "entries" : "every";
    let getterCalls = 0;
    const prototype = Object.create(Array.prototype);
    Object.defineProperty(prototype, method, { get: () => {
      getterCalls += 1;
      if (behavior === "throwing") throw new Error("inherited array getter must not execute");
      return Array.prototype[method];
    } });
    Object.setPrototypeOf(array, prototype);
    const before = new Map(f.vault.files);
    const command: BookDocumentWrite = { bookId, precondition: { kind: "update", expectedRevision: 0 }, payload, expectedDocument };
    // Promise settlement is checked separately so a rejection cannot hide whether a getter ran.
    const outcome = await f.store.writeBook(command, ctx()).then((result) => ({ result }), (rejection: unknown) => ({ rejection }));
    expect.soft(outcome).toMatchObject({ result: { ok: false, error: { code: "invalid-input" } } });
    expect.soft(getterCalls).toBe(0); expect.soft(f.vault.calls).toEqual([]);
    for (const [path, value] of before) expect.soft(Array.from(f.vault.files.get(path)!)).toEqual(Array.from(value));
  });

  it("U5 accepts ordinary nested JSON arrays in both construction snapshot and payload", async () => {
    const f = await fixture(); const expectedDocument = structuredClone(f.document);
    expectedDocument.metadata.authors = ["Author"];
    Reflect.set(expectedDocument, "externalTechnical", [{ values: ["retained", { nested: [1, 2] }] }]);
    putDocument(f.vault, expectedDocument);
    const payload = structuredClone({ ...expectedDocument, revision: 1 });
    expect(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, payload, expectedDocument }, ctx()))
      .toMatchObject({ ok: true, value: { revision: 1 } });
    expect(readDocument(f.vault)).toEqual(payload); equalBytes(f.vault.files.get(notePath), f.original); await expectProtected(f);
  });
});

describe("U5 BookDocument runtime snapshot contract", () => {
  it.each(["omitted", "undefined", "null", "empty", "array", "wrong-book", "wrong-revision", "higher-schema", "getter", "prototype", "command-getter", "command-prototype", "unknown-command", "unknown-precondition"])("U5 rejects %s construction evidence before all I/O", async (problem) => {
    const f = await fixture(); const before = new Map(f.vault.files);
    const command: BookDocumentWrite = { bookId, precondition: { kind: "update", expectedRevision: 0 },
      payload: structuredClone({ ...f.document, revision: 1 }), expectedDocument: structuredClone(f.document) };
    if (problem === "omitted") delete command.expectedDocument;
    if (problem === "undefined") Reflect.set(command, "expectedDocument", undefined);
    if (problem === "null") Reflect.set(command, "expectedDocument", null);
    if (problem === "empty") command.expectedDocument = {};
    if (problem === "array") Reflect.set(command, "expectedDocument", []);
    if (problem === "wrong-book") Reflect.set(command.expectedDocument!, "bookId", "foreign-book");
    if (problem === "wrong-revision") Reflect.set(command.expectedDocument!, "revision", 1);
    if (problem === "higher-schema") Reflect.set(command.expectedDocument!, "schemaVersion", 99);
    const getter = () => { throw new Error("construction getter must not run"); };
    if (problem === "getter") Object.defineProperty(command.expectedDocument!, "revision", { enumerable: true, get: getter });
    if (problem === "prototype") Object.setPrototypeOf(command.expectedDocument!, { inherited: true });
    if (problem === "command-getter") Object.defineProperty(command, "expectedDocument", { enumerable: true, get: getter });
    if (problem === "command-prototype") Object.setPrototypeOf(command, { inherited: true });
    if (problem === "unknown-command") Reflect.set(command, "unknown", true);
    if (problem === "unknown-precondition") Reflect.set(command.precondition, "unknown", true);
    expect(await f.store.writeBook(command, ctx())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.vault.calls).toEqual([]);
    for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
  });

  it.each(["null", "snapshot", "revision-on-create"])("U5 rejects create with %s update evidence before all I/O", async (problem) => {
    const f = await fixture();
    const command: BookDocumentWrite = { bookId, precondition: { kind: "create" }, payload: f.document };
    if (problem === "null") Reflect.set(command, "expectedDocument", null);
    if (problem === "snapshot") command.expectedDocument = f.document;
    if (problem === "revision-on-create") Reflect.set(command.precondition, "expectedRevision", 0);
    expect(await f.store.writeBook(command, ctx())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(f.vault.calls).toEqual([]); equalBytes(f.vault.files.get(notePath), f.original);
  });

  it("U5 accepts a snapshot-free create and semantic no-op update without changing independent authorities", async () => {
    const f = await fixture(); f.vault.files.delete(bookPath);
    expect(await f.store.writeBook({ bookId, precondition: { kind: "create" }, payload: f.document }, ctx()))
      .toMatchObject({ ok: true, value: { revision: 0 } });
    const expectedDocument = readDocument(f.vault);
    Reflect.set(expectedDocument, "externalTechnical", { nested: ["retained", { value: 1 }] }); putDocument(f.vault, expectedDocument);
    expect(await f.store.writeBook({ bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument,
      payload: { ...expectedDocument, revision: 1 } }, ctx())).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(readDocument(f.vault)).toEqual({ ...expectedDocument, revision: 1 });
    expect(readDocument(f.vault)).not.toHaveProperty("expectedDocument");
    equalBytes(f.vault.files.get(notePath), f.original); await expectProtected(f);
  });

  it.each(["caller-only", "caller-and-external"])("U5 captures mutable construction evidence before its first await for %s mutation", async (mode) => {
    const f = await fixture(); const expectedDocument = structuredClone(f.document);
    const command: BookDocumentWrite = { bookId, precondition: { kind: "update", expectedRevision: 0 }, expectedDocument,
      payload: structuredClone({ ...f.document, revision: 1 }) };
    let entered!: () => void; let release!: () => void; let held = false;
    const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const releaseGate = new Promise<void>((resolve) => { release = resolve; });
    f.vault.hook = async (_call, phase) => { if (!held && phase === "before") { held = true; entered(); await releaseGate; } };
    const context = ctx(); const operation = f.store.writeBook(command, context); await enteredGate;
    const external = { ...f.document, metadata: { ...f.document.metadata, title: "External title" } };
    expectedDocument.metadata.title = "External title";
    Reflect.set(command.payload, "metadata", { ...f.document.metadata, title: "Caller payload mutation" });
    Reflect.set(command.precondition, "expectedRevision", 999); context.bookId = "foreign"; context.generation = 999;
    const externalBytes = bytes(JSON.stringify(external));
    if (mode === "caller-and-external") f.vault.files.set(bookPath, externalBytes);
    release(); const result = await operation; f.vault.hook = undefined;
    expect(result).toMatchObject(mode === "caller-only" ? { ok: true, value: { revision: 1 } } : { ok: false, error: { code: "conflict" } });
    if (mode === "caller-only") expect(readDocument(f.vault)).toEqual({ ...f.document, revision: 1 });
    else { equalBytes(f.vault.files.get(bookPath), externalBytes); expect(mutations(f.vault)).toEqual([]); }
    expect(f.vault.calls.every((call) => call.context.bookId === bookId && call.context.generation === 0)).toBe(true);
    equalBytes(f.vault.files.get(notePath), f.original); await expectProtected(f);
  });
});

describe("U5 central BookDocument producer boundaries", () => {
  it.each(["create-pending", "create-finalize", "delete-pending", "delete-finalize", "reconcile"])("U5 preserves same-revision non-target edits at %s construction dispatch", async (boundary) => {
    const f = boundary.startsWith("create") ? await schema1PairedFallbackCreationFixture()
      : boundary.startsWith("delete") ? await schema1PairedFallbackFixture() : await fixture();
    if (boundary === "reconcile") {
      const doc = readDocument(f.vault); const locator = realCreateIntent(f).locator;
      locator.payload.range = { unit: "utf16", start: 0, end: "Technical excerpt".length };
      locator.payload.quote = { normalization: "safe-content-utf16-v1", exact: "Technical excerpt", prefix: "", suffix: "" };
      doc.annotations = doc.annotations.map((annotation, index) => index === 0
        ? { ...annotation, projectionState: "pending", locator: { kind: "epub-text", ...locator.payload } } : annotation);
      putDocument(f.vault, doc);
      await patchRaw(f.vault, annotationId, f.hash);
      const canonical = await patchSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, workspaceId, { bookId, annotationId,
        precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: "Technical excerpt", chapterTitle: "Chapter" } });
      if (!canonical.ok) throw Error(canonical.reason);
      f.vault.files.set(notePath, canonical.value.bytes);
    }
    const originalWrite = f.store.writeBook.bind(f.store); let writes = 0;
    let entered!: () => void; let release!: () => void; let observed!: BookDocumentWrite;
    const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const releaseGate = new Promise<void>((resolve) => { release = resolve; });
    const nth = boundary.endsWith("finalize") ? 2 : 1;
    const intercept = vi.spyOn(f.store, "writeBook").mockImplementation(async (command, context) => {
      writes += 1;
      if (writes === nth) { observed = command; entered(); await releaseGate; }
      return originalWrite(command, context);
    });
    const operation = boundary.startsWith("create") ? create(f) : boundary === "reconcile" ? f.service.reconcile(bookId, ctx()) : remove(f);
    await enteredGate;
    const external = readDocument(f.vault);
    expect(observed.expectedDocument).toEqual(external);
    expect(observed.expectedDocument).not.toBe(observed.payload);
    expect(observed.payload.revision).toBe(external.revision + 1);
    external.annotations.find((item) => item.annotationId === otherAnnotationId)!.color = "blue";
    Reflect.set(external, "externalTechnical", { retained: boundary });
    const externalBytes = bytes(JSON.stringify(external, null, 2));
    const protectedBytes = new Map([notePath, sourcePath, statePath].map((path) => [path, f.vault.files.get(path)!.slice()]));
    const mutationCount = mutations(f.vault).length;
    f.vault.files.set(bookPath, externalBytes); release(); const result = await operation; intercept.mockRestore();
    expect(result).toMatchObject({ ok: false, error: { code: boundary.startsWith("create") || boundary === "delete-finalize" ? "partial" : "conflict" } });
    equalBytes(f.vault.files.get(bookPath), externalBytes); expect(mutations(f.vault)).toHaveLength(mutationCount);
    for (const [path, value] of protectedBytes) equalBytes(f.vault.files.get(path), value);
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: external });
    equalBytes(f.vault.files.get(bookPath), externalBytes);
  });
});

describe("G3 read-only book projection", () => {
  it("reads current Markdown quote, note and hash without using the technical JSON excerpt or writing", async () => {
    const f = await fixture("Current **user** note");
    const before = new Map(f.vault.files);
    const result = await f.service.queryBook!(bookId, ctx());
    expect(result).toMatchObject({ ok: true, value: { markdownStatus: "available", book: { revision: 0 }, entries: [
      { annotationId, state: "consistent", excerpt: "Independently edited quote", noteMarkdown: "Current **user** note", entryHash: f.hash },
      { annotationId: otherAnnotationId, state: "consistent", excerpt: "Other quotation", noteMarkdown: "Other user note" },
    ] } });
    if (!result.ok) throw new Error(JSON.stringify(result));
    Reflect.set(result.value.book, "revision", 100);
    Reflect.set(result.value.entries[0], "excerpt", "Caller mutation");
    expect((await f.service.queryBook!(bookId, ctx()))).toMatchObject({ ok: true, value: { book: { revision: 0 },
      entries: [expect.objectContaining({ excerpt: "Independently edited quote" }), expect.anything()] } });
    expect(mutations(f.vault)).toEqual([]);
    for (const [path, raw] of before) equalBytes(f.vault.files.get(path), raw);
    expect(f.pub.open).not.toHaveBeenCalled();
    expect(f.vault.calls.some((call) => call.path === sourcePath || call.path === statePath)).toBe(false);
  });

  it("reports whole-file missing and detached entries without manufacturing readable content or hashes", async () => {
    const f = await fixture(); f.vault.files.delete(notePath);
    const result = await f.service.queryBook!(bookId, ctx());
    expect(result).toMatchObject({ ok: true, value: { markdownStatus: "missing", entries: [
      { annotationId, state: "detached" }, { annotationId: otherAnnotationId, state: "detached" },
    ], diagnostics: [expect.objectContaining({ kind: "note-missing" }), expect.anything(), expect.anything()] } });
    if (!result.ok) throw new Error(JSON.stringify(result));
    for (const entry of result.value.entries) {
      expect(entry).not.toHaveProperty("entryHash"); expect(entry).not.toHaveProperty("excerpt"); expect(entry).not.toHaveProperty("noteMarkdown");
    }
    expect(f.vault.files.has(notePath)).toBe(false); expect(mutations(f.vault)).toEqual([]);
  });

  it("returns orphan readable notes without inventing locators or recreating annotations", async () => {
    const f = await fixture("Keep this orphan note");
    putDocument(f.vault, { ...f.document, annotations: [] });
    const result = await f.service.queryBook!(bookId, ctx());
    expect(result).toMatchObject({ ok: true, value: { entries: [
      { annotationId, state: "orphan", excerpt: "Independently edited quote", noteMarkdown: "Keep this orphan note", entryHash: f.hash },
      { annotationId: otherAnnotationId, state: "orphan" },
    ] } });
    if (!result.ok) throw new Error(JSON.stringify(result));
    for (const entry of result.value.entries) expect(entry).not.toHaveProperty("locator");
    expect(readDocument(f.vault).annotations).toEqual([]); expect(mutations(f.vault)).toEqual([]);
  });

  it("does not pick the first duplicate Markdown unit as authoritative", async () => {
    const f = await fixture("Ambiguous note");
    const parsed = await parseSemanticBookNoteV3(f.original, bookId, workspaceId);
    if (!parsed.ok) throw new Error(parsed.reason);
    const unit = parsed.value.units.find((item) => item.annotationId === annotationId)!;
    const duplicate = f.original.slice(unit.start, unit.end);
    const raw = new Uint8Array(f.original.length + duplicate.length);
    raw.set(f.original); raw.set(duplicate, f.original.length); f.vault.files.set(notePath, raw);
    const result = await f.service.queryBook!(bookId, ctx());
    // The real parser rejects duplicate identities before any aggregate can be authoritative.
    expect(result).toMatchObject({ ok: false, error: { code: "security-rejected", message: "nested or duplicate annotation marker" } });
    equalBytes(f.vault.files.get(notePath), raw); expect(mutations(f.vault)).toEqual([]);
  });

  it("rejects an externally changed BookDocument during projection query without repair", async () => {
    const f = await fixture(); const external = { ...f.document, metadata: { ...f.document.metadata, title: "External title" } };
    let changed = false;
    f.vault.hook = (call, phase) => {
      if (!changed && call.method === "read" && call.path === bookPath && phase === "after") {
        changed = true; putDocument(f.vault, external);
      }
    };
    expect(await f.service.queryBook!(bookId, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(changed).toBe(true); expect(readDocument(f.vault)).toEqual(external); expect(mutations(f.vault)).toEqual([]);
  });

  it("rejects foreign scope and already aborted projection requests with zero I/O", async () => {
    const f = await fixture(); const controller = new AbortController(); controller.abort();
    expect(await f.service.queryBook!(bookId, { ...ctx(), bookId: "87654321-1234-4234-8234-123456789abc" }))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.queryBook!(bookId, ctx(controller))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.vault.calls).toEqual([]);
  });
});

describe("ReadingState protected SDK activation", () => {
  it.each(["before-conditional", "after-commit"] as const)("preserves external bytes at the %s boundary without rollback artifacts", async (window) => {
    const f = await fixture();
    const external = bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0, lastOpenedAt: later }));
    let edited = false;
    f.vault.hook = (call, phase) => {
      const trigger = window === "before-conditional"
        ? call.method === "state-activate" && phase === "before"
        : call.method === "state-activate" && phase === "after";
      if (!edited && trigger) { edited = true; f.vault.files.set(statePath, external); }
    };
    const result = await f.store.writeState(stateUpdate(), ctx());
    expect(edited).toBe(true);
    expect(result).toMatchObject(window === "before-conditional"
      ? { ok: false, error: { code: "conflict" } } : { ok: false, error: { code: "partial" } });
    equalBytes(f.vault.files.get(statePath), external);
    expect(stages(f.vault)).toEqual([]);
    expect(f.vault.calls.filter(call => call.method === "state-activate")).toHaveLength(1);
    expect(f.vault.calls.filter(call => ["mkdir", "create", "rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
    f.vault.hook = undefined;
    expect(await f.store.readState(bookId, ctx())).toMatchObject({ ok: true, value: { lastOpenedAt: later } });
    expect(stages(f.vault)).toEqual([]);
  });

  it("saves only state for legal navigation through the SDK port without opening or reading note/source", async () => {
    const f = await fixture(); const before = new Map([bookPath, notePath, sourcePath].map((path) => [path, f.vault.files.get(path)!.slice()]));
    const result = await f.service.saveReadingState(bookId, statePatch(f.document), ctx());
    expect(result).toMatchObject({ ok: true, value: { revision: 1, resume: { locator: { kind: "epub-text", href: "chapter.xhtml" }, updatedAt: later } } });
    for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
    expect(f.pub.open).not.toHaveBeenCalled();
    expect(f.vault.calls.filter((call) => call.method === "state-activate" && call.path === statePath)).toHaveLength(1);
    expect(f.vault.calls.filter((call) => call.method === "read" && [notePath, sourcePath].includes(call.path))).toEqual([]);
    expect(stages(f.vault)).toEqual([]);
  });
});

const isStateCandidate = (call: G3VaultCall) => isJsonStagePath(call.path) && call.path.endsWith(`/states/${bookId}.json`);
const stateUpdate = () => ({ bookId, precondition: { kind: "update" as const, expectedRevision: 0 },
  payload: { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1 } });

describe("ReadingState SDK conditional-update fault boundaries", () => {
  it.each(["before-error", "before-throw"] as const)("does not claim a state mutation on SDK %s", async boundary => {
    const f = await fixture(); const original = Uint8Array.from(f.vault.files.get(statePath)!); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "state-activate" && phase === "before") {
        hit = true;
        if (boundary === "before-throw") throw new Error("SDK state activation threw before mutation");
        return failed();
      }
    };
    const result = await f.store.writeState(stateUpdate(), ctx());
    expect(hit).toBe(true);
    expect(result).toMatchObject(boundary === "before-error"
      ? { ok: false, error: { code: "failed" } } : { ok: false, error: { code: "partial" } });
    equalBytes(f.vault.files.get(statePath), original);
    expect(stages(f.vault)).toEqual([]);
    expect(f.vault.calls.filter(call => ["mkdir", "create", "rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
  });

  it.each(["after-error", "after-throw"] as const)("returns partial for SDK %s even when disk has the exact requested bytes", async boundary => {
    const f = await fixture(); const original = Uint8Array.from(f.vault.files.get(statePath)!); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "state-activate" && phase === "after") {
        hit = true;
        if (boundary === "after-throw") throw new Error("SDK state activation response was lost");
        return failed();
      }
    };
    const result = await f.store.writeState(stateUpdate(), ctx());
    expect(hit).toBe(true);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    const expected = bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1 }));
    equalBytes(f.vault.files.get(statePath), expected);
    expect(f.vault.files.get(statePath)).not.toEqual(original);
    expect(stages(f.vault)).toEqual([]);
    expect(f.vault.calls.filter(call => ["mkdir", "create", "rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
  });

  it.each(["readback-error", "changed-readback"] as const)("keeps the SDK update partial when committed readback is %s", async problem => {
    const f = await fixture(); let activated = false, hit = false;
    const external = bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1, lastOpenedAt: later }));
    f.vault.hook = (call, phase) => {
      if (call.method === "state-activate" && phase === "after") activated = true;
      if (!hit && activated && call.method === "read" && call.path === statePath && phase === "before") {
        hit = true;
        if (problem === "readback-error") return failed();
        f.vault.files.set(statePath, external);
      }
    };
    const result = await f.store.writeState(stateUpdate(), ctx());
    expect(activated).toBe(true); expect(hit).toBe(true);
    expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
    if (problem === "changed-readback") equalBytes(f.vault.files.get(statePath), external);
    expect(stages(f.vault)).toEqual([]);
    expect(f.vault.calls.filter(call => ["mkdir", "create", "rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
  });

  it.each(["same-byte-replacement", "changed-active-bytes"] as const)("refuses SDK CAS on %s without overwriting active state", async problem => {
    const f = await fixture(); const original = Uint8Array.from(f.vault.files.get(statePath)!); let hit = false;
    const external = bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0, lastOpenedAt: later }));
    f.vault.hook = (call, phase) => {
      if (hit || call.method !== "state-activate" || phase !== "before") return;
      hit = true;
      if (problem === "same-byte-replacement") f.vault.identities.set(statePath, { path: statePath, deleted: false });
      else f.vault.files.set(statePath, external);
    };
    expect(await f.store.writeState(stateUpdate(), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(hit).toBe(true);
    equalBytes(f.vault.files.get(statePath), problem === "same-byte-replacement" ? original : external);
    expect(f.vault.calls.filter(call => ["mkdir", "create", "rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
    expect(stages(f.vault)).toEqual([]);
  });
  it("rejects aliased active bytes changed after the caller captured its state snapshot", async () => {
    const f = await fixture(); f.vault.aliasReads = true;
    const expectedState = JSON.parse(decoder.decode(f.vault.files.get(statePath)!));
    const external = bytes(JSON.stringify({ ...expectedState, lastOpenedAt: later })); let edited = false;
    f.vault.hook = (call, phase) => {
      if (!edited && call.method === "read" && call.path === statePath && phase === "after") {
        edited = true; f.vault.files.set(statePath, external);
      }
    };
    expect(await f.store.writeState({ ...stateUpdate(), expectedState }, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(edited).toBe(true); equalBytes(f.vault.files.get(statePath), external);
    expect(f.vault.calls.filter(call => call.method === "state-activate")).toHaveLength(1);
    expect(stages(f.vault)).toEqual([]);
  });
  it("does not update an orphan state while preserving G2's empty-state-before-book creation", async () => {
    const f = await fixture(); f.vault.files.delete(bookPath); const original = f.vault.files.get(statePath)!.slice();
    expect(await f.store.writeState(stateUpdate(), ctx())).toMatchObject({ ok: false, error: { code: "missing" } });
    equalBytes(f.vault.files.get(statePath), original); expect(mutations(f.vault)).toEqual([]);
    f.vault.files.delete(statePath); f.vault.calls.splice(0);
    expect(await f.store.writeState({ bookId, precondition: { kind: "create" }, payload: { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 } }, ctx())).toMatchObject({ ok: true, value: { revision: 0 } });
    const candidate = f.vault.calls.find(call => call.method === "create" && isStateCandidate(call));
    expect(candidate).toBeDefined();
    expect(artifactRootForPath(candidate!.path)?.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`)).toBe(true);
    expect(f.vault.calls.some(call => call.method === "state-activate")).toBe(false);
  });
  it("snapshots state payload/source/precondition/context before the first await", async () => {
    const f = await fixture(); const command = { ...stateUpdate(), expectedSource: { ...f.document.source },
      expectedState: JSON.parse(decoder.decode(f.vault.files.get(statePath)!)),
    };
    const inputContext = { ...ctx(), operationId: "captured-store-state", generation: 4 };
    const result = f.store.writeState(command, inputContext);
    command.payload.revision = 999; command.precondition.expectedRevision = 999; command.expectedSource.path = "library/mutated.epub";
    command.expectedState.revision = 999; command.expectedState.portableView = { readingMode: "scroll" };
    inputContext.operationId = "mutated-store-state"; inputContext.bookId = "foreign-book"; inputContext.generation = 99;
    expect(await result).toMatchObject({ ok: true, operationId: "captured-store-state", value: { revision: 1 } });
    expect(await f.store.readState(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(f.vault.calls.some((call) => call.context.operationId === "mutated-store-state")).toBe(false);
  });
  it.each(["getter", "prototype", "unknown", "bad-resume", "missing-source", "scope"])("refuses direct store %s input without I/O", async (problem) => {
    const f = await fixture(); const command = stateUpdate();
    if (problem === "getter") Object.defineProperty(command, "payload", { enumerable: true, get: () => { throw new Error("must not evaluate"); } });
    if (problem === "prototype") Object.setPrototypeOf(command, { inherited: true });
    if (problem === "unknown") Object.assign(command, { unknown: true });
    if (problem === "bad-resume") Object.assign(command.payload, { resume: {} });
    if (problem === "missing-source") Object.assign(command.payload, { resume: { locator: { kind: "epub-text", ...resumeLocator().payload }, updatedAt: later } });
    const result = await f.store.writeState(command, problem === "scope" ? { ...ctx(), bookId: "foreign-book" } : ctx());
    expect(result.ok).toBe(false); expect(f.vault.calls).toEqual([]);
  });
  it("rechecks latest source JSON identity before SDK update without depending on notes", async () => {
    const f = await fixture(); f.vault.files.delete(notePath); const original = f.vault.files.get(statePath)!.slice(); let edited = false;
    f.vault.hook = (call, phase) => {
      if (!edited && call.method === "read" && call.path === statePath && phase === "after") {
        edited = true; const modified = structuredClone(f.document); modified.source.sha256 = "a".repeat(64); putDocument(f.vault, modified);
      }
    };
    expect(await f.store.writeState({ ...stateUpdate(), expectedSource: { ...f.document.source } }, ctx()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(edited).toBe(true);
    equalBytes(f.vault.files.get(statePath), original); expect(f.vault.files.has(notePath)).toBe(false);
    expect(f.vault.calls.some((call) => call.method === "state-activate")).toBe(false);
    expect(f.vault.calls.some((call) => call.path === notePath || call.path === sourcePath)).toBe(false);
  });
  it.each(["before-activation", "after-activation"] as const)("handles cancellation at SDK %s with independent verification", async window => {
    const f = await fixture(); const controller = new AbortController(); const original = f.vault.files.get(statePath)!.slice(); let hit = false;
    f.vault.hook = (call, phase) => {
      const trigger = call.method === "state-activate" && phase === (window === "before-activation" ? "before" : "after");
      if (!hit && trigger) { hit = true; controller.abort(); }
    };
    const result = await f.store.writeState(stateUpdate(), ctx(controller)); expect(hit).toBe(true);
    if (window === "after-activation") {
      expect(result).toMatchObject({ ok: true, value: { revision: 1 } });
      expect(f.vault.calls.some((call) => call.method === "read" && call.path === statePath && !call.context.signal.aborted)).toBe(true);
      expect(JSON.parse(decoder.decode(f.vault.files.get(statePath)!)).revision).toBe(1);
    } else {
      expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
      equalBytes(f.vault.files.get(statePath), original);
    }
    expect(stages(f.vault)).toEqual([]);
  });
});

describe("G3 ReadingState save semantics", () => {
  it.each(["text", "image"] as const)("blocks a legacy chapter marker from overwriting a committed %s point", async kind => {
    const f = await fixture();
    const stored = JSON.parse(decoder.decode(f.vault.files.get(statePath)!));
    const { payload: marker } = resumeLocator();
    stored.resume = { locator: { kind: "epub-text", ...marker,
      ...(kind === "image" ? { cfi: "epubcfi(/6/2!/4/2/2@50:25)", sectionFingerprint: `ob-epub-image-v1:sha256:${f.document.source.sha256}` }
        : { quote: { ...marker.quote, suffix: "Readable text" } }),
    }, updatedAt: timestamp, progress: 0.75 };
    const original = bytes(JSON.stringify(stored));
    f.vault.files.set(statePath, original);
    expect(await f.service.saveReadingState(bookId, statePatch(f.document), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(statePath), original);
    expect(mutations(f.vault)).toEqual([]);
  });

  it("rejects a chapter marker at admission while an exact position is pending", async () => {
    const f = await fixture(), patch = statePatch(f.document);
    patch.payload.resume.locator.payload.quote.suffix = "A readable line";
    const exact = f.service.bufferReadingState!(bookId, patch, ctx());
    if (!exact.ok) throw new Error("fixture did not admit the exact position");
    const approximate = f.service.bufferReadingState!(bookId, statePatch(f.document), ctx());
    expect(approximate).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.flushPendingWrites!(ctx(), bookId)).toMatchObject({ ok: true });
    expect(await exact.value.completion).toMatchObject({ ok: true, value: { kind: "committed" } });
    expect(JSON.parse(decoder.decode(f.vault.files.get(statePath)!))).toMatchObject({ revision: 1, resume: {
      locator: { quote: { suffix: "A readable line" } } } });
  });

  it.each(["portable-view", "last-opened", "both"])("rejects same-revision %s edits between the service snapshot and the store's initial read", async (fields) => {
    const f = await fixture(); const original = JSON.parse(decoder.decode(f.vault.files.get(statePath)!));
    const external = bytes(JSON.stringify({ ...original,
      ...(fields === "last-opened" ? {} : { portableView: { readingMode: "scroll" } }),
      ...(fields === "portable-view" ? {} : { lastOpenedAt: later }),
    }));
    const protectedBytes = new Map([bookPath, sourcePath, notePath].map((path) => [path, f.vault.files.get(path)!.slice()]));
    let edited = false;
    f.vault.hook = (call, phase) => {
      // The read Result already owns the old bytes; only the next Store read can observe this edit.
      if (!edited && call.method === "read" && call.path === statePath && phase === "after") {
        edited = true; f.vault.files.set(statePath, external);
      }
    };
    const result = await f.service.saveReadingState(bookId, statePatch(f.document), ctx());
    expect(edited).toBe(true); expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(statePath), external); expect(stages(f.vault)).toEqual([]); expect(mutations(f.vault)).toEqual([]);
    for (const [path, value] of protectedBytes) equalBytes(f.vault.files.get(path), value);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readState(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 0,
      ...(fields === "last-opened" ? {} : { portableView: { readingMode: "scroll" } }),
      ...(fields === "portable-view" ? {} : { lastOpenedAt: later }),
    } });
    equalBytes(f.vault.files.get(statePath), external);
  });
  it("accepts unchanged service snapshot identity despite external JSON formatting and key order", async () => {
    const f = await fixture(); let reformatted = false;
    f.vault.hook = (call, phase) => {
      if (!reformatted && call.method === "read" && call.path === statePath && phase === "after") {
        reformatted = true; f.vault.files.set(statePath, bytes(JSON.stringify({ revision: 0, bookId, schemaVersion: 1, kind: "ob-ebook-reading-state" }, null, 2)));
      }
    };
    expect(await f.service.saveReadingState(bookId, statePatch(f.document), ctx())).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(reformatted).toBe(true);
    const persisted = JSON.parse(decoder.decode(f.vault.files.get(statePath)!));
    expect(persisted).not.toHaveProperty("expectedState"); expect(persisted).not.toHaveProperty("expectedSource");
  });
  it.each(["page", "scroll-stable", "toc", "search", "highlight", "backlink", "return"])("saves allowed %s with portable view in the same semantic intent", async (reason) => {
    const f = await fixture(); f.vault.files.delete(notePath);
    const patch = statePatch(f.document); Object.assign(patch.payload, { reason, portableView: { readingMode: "scroll" }, lastOpenedAt: later });
    expect(await f.service.saveReadingState(bookId, patch, ctx())).toMatchObject({ ok: true, value: { revision: 1, portableView: { readingMode: "scroll" }, lastOpenedAt: later } });
    expect(f.vault.files.has(notePath)).toBe(false); expect(f.pub.open).not.toHaveBeenCalled();
    expect(f.vault.calls.some((call) => call.path === notePath || call.path === sourcePath)).toBe(false);
    expect(mutations(f.vault).filter((call) => !isJsonStagePath(call.path) && call.path !== statePath)).toEqual([]);
  });
  it("creates only on an explicit missing-state precondition, then advances independent state revisions", async () => {
    const f = await fixture(); f.vault.files.delete(statePath); const patch = statePatch(f.document);
    expect(await f.service.saveReadingState(bookId, patch, ctx())).toMatchObject({ ok: false, error: { code: "missing" } });
    const { expectedRevision: _revision, ...payload } = patch.payload;
    expect(await f.service.saveReadingState(bookId, { payload: { ...payload, existingRevisionPrecondition: { kind: "create" } } }, ctx())).toMatchObject({ ok: true, value: { revision: 0 } });
    expect(await f.service.saveReadingState(bookId, statePatch(f.document), ctx())).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(await f.service.saveReadingState(bookId, statePatch(f.document, 1), ctx())).toMatchObject({ ok: true, value: { revision: 2 } });
    expect(readDocument(f.vault).revision).toBe(0);
    expect(await f.service.saveReadingState(bookId, patch, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
  });
  it.each(["initialization", "reflow", "rotation", "layout", "settings", "close-derived", "unknown", "getter", "prototype", "empty", "no-position"])("rejects %s before all I/O", async (problem) => {
    const f = await fixture(); const patch = statePatch(f.document);
    if (["initialization", "reflow", "rotation", "layout", "settings", "close-derived"].includes(problem)) patch.payload.reason = problem;
    if (problem === "unknown") Object.assign(patch.payload, { page: 3 });
    if (problem === "getter") Object.defineProperty(patch, "payload", { enumerable: true, get: () => { throw new Error("must not run"); } });
    if (problem === "prototype") Object.setPrototypeOf(patch.payload, { other: true });
    const input: ReadingStatePatch = problem === "empty" ? { payload: {} } : problem === "no-position" ? { payload: { portableView: { readingMode: "scroll" } } } : patch;
    expect(await f.service.saveReadingState(bookId, input, ctx())).toMatchObject({ ok: false, error: { code: "invalid-input" } }); expect(f.vault.calls).toEqual([]);
  });
  it.each(["path", "sha256", "byteSize", "higher-book", "wrong-book"])("rejects latest book/source identity %s without source raw reads", async (field) => {
    const f = await fixture(); const modified = structuredClone(f.document);
    if (field === "path") modified.source.path = "library/other.epub";
    if (field === "sha256") modified.source.sha256 = "a".repeat(64);
    if (field === "byteSize") modified.source.byteSize++;
    if (field === "wrong-book") modified.bookId = "foreign-book";
    putDocument(f.vault, modified);
    if (field === "higher-book") f.vault.files.set(bookPath, bytes(JSON.stringify({ ...modified, schemaVersion: 99 })));
    const before = f.vault.files.get(statePath)!.slice();
    expect((await f.service.saveReadingState(bookId, statePatch(f.document), ctx())).ok).toBe(false);
    equalBytes(f.vault.files.get(statePath), before); expect(mutations(f.vault)).toEqual([]); expect(f.pub.open).not.toHaveBeenCalled();
  });
  it.each(["before-error", "after-throw", "readback-error", "changed-readback", "cancel-after-commit"] as const)("reports conservative SDK outcome for %s and keeps other roots unchanged", async problem => {
    const f = await fixture(); const controller = new AbortController(); let activated = false, hit = false;
    const before = new Map([bookPath, notePath, sourcePath].map(path => [path, Uint8Array.from(f.vault.files.get(path)!)]));
    const external = bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 1, lastOpenedAt: later }));
    f.vault.hook = (call, phase) => {
      if (!hit && problem === "before-error" && call.method === "state-activate" && phase === "before") { hit = true; return failed(); }
      if (call.method === "state-activate" && phase === "after") {
        activated = true;
        if (!hit && problem === "after-throw") { hit = true; throw new Error("SDK mutation returned after commit"); }
        if (!hit && problem === "cancel-after-commit") { hit = true; controller.abort(); }
      }
      if (!hit && activated && call.method === "read" && call.path === statePath && phase === "before"
        && ["readback-error", "changed-readback"].includes(problem)) {
        hit = true; if (problem === "readback-error") return failed();
        f.vault.files.set(statePath, external);
      }
    };
    const result = await f.service.saveReadingState(bookId, statePatch(f.document), ctx(controller));
    expect(hit).toBe(true);
    expect(result).toMatchObject(problem === "before-error" ? { ok: false, error: { code: "failed" } }
      : problem === "cancel-after-commit" ? { ok: true, value: { revision: 1 } } : { ok: false, error: { code: "partial" } });
    for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
    expect(f.vault.calls.filter(call => call.method === "state-activate")).toHaveLength(1);
    expect(f.vault.calls.filter(call => ["mkdir", "create", "rename", "delete", "cleanup"].includes(call.method))).toEqual([]);
    expect(f.pub.open).not.toHaveBeenCalled(); expect(stages(f.vault)).toEqual([]);
  });
  it("captures nested patch/context before the queue and continues after a failed save", async () => {
    const f = await fixture(); const gate = barrier(); let blocked = false;
    f.vault.hook = async (call, phase) => { if (!blocked && call.method === "state-activate" && phase === "before") { blocked = true; await gate.promise; } };
    const first = f.service.saveReadingState(bookId, statePatch(f.document), ctx()); await vi.waitFor(() => expect(blocked).toBe(true));
    const queued = statePatch(f.document, 1); const queuedContext = { ...ctx(), operationId: "captured-state", generation: 7 };
    const second = f.service.saveReadingState(bookId, queued, queuedContext);
    queued.payload.resume.locator.payload.href = "mutated.xhtml"; queued.payload.expectedSource.path = "library/mutated.epub"; queued.payload.expectedRevision = 99;
    queuedContext.operationId = "mutated-context"; queuedContext.bookId = "foreign-book";
    const failedSave = f.service.saveReadingState(bookId, statePatch(f.document, 99), ctx());
    const controller = new AbortController(); const cancelled = f.service.saveReadingState(bookId, statePatch(f.document, 2), ctx(controller)); controller.abort();
    const final = f.service.saveReadingState(bookId, statePatch(f.document, 2), ctx());
    gate.release(); expect((await first).ok).toBe(true);
    expect(await second).toMatchObject({ ok: true, operationId: "captured-state", value: { revision: 2, resume: { locator: { href: "chapter.xhtml" } } } });
    expect(await failedSave).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(await cancelled).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await final).toMatchObject({ ok: true, value: { revision: 3 } });
    expect(f.vault.calls.some((call) => call.context.operationId === "mutated-context")).toBe(false);
  });
});

// These hook tests are the pre-fix reproducers: the old putJson loses edits at these observable windows.
describe("BookDocument-only native activation guard", () => {
  it.each(["after-stage", "between-guard-and-backup", "post-activation", "cleanup-guard"])('preserves observed external bytes at %s', async (window) => {
    const f = await fixture(); const original = f.vault.files.get(bookPath)!;
    const external = bytes(JSON.stringify({ ...f.document, metadata: { ...f.document.metadata, title: "External edit" }, libraryMetadata: { tags: ["external"] } }));
    let edited = false; let activated = false;
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") activated = true;
      const trigger = window === "after-stage" ? call.method === "create" && isBookStage(call) && phase === "after"
        : window === "between-guard-and-backup" ? call.method === "rename" && call.path === bookPath && phase === "before"
          : window === "post-activation" ? call.method === "read" && call.path === bookPath && activated && phase === "before"
            : call.method === "list" && isJsonStagePath(call.path) && activated && phase === "before";
      if (!edited && trigger) { edited = true; f.vault.files.set(bookPath, external); }
    };
    const operation = ctx();
    const result = await f.store.writeBook({ bookId, expectedDocument: f.document, precondition: { kind: "update", expectedRevision: 0 }, payload: { ...f.document, revision: 1, updatedAt: later } }, operation);
    if (window === "cleanup-guard") {
      expect(result).toMatchObject({ ok: true, value: { revision: 1 } });
      expect(await f.store.retireBookWorkingCopies(bookId, { ...f.document, revision: 1, updatedAt: later }, operation))
        .toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    } else expect(result.ok).toBe(false);
    expect(edited).toBe(true); equalBytes(f.vault.files.get(bookPath), external);
    expect(stages(f.vault).length).toBeGreaterThan(0);
    if (activated) {
      const backup = stages(f.vault).find((path) => path.endsWith(".old")); expect(backup).toBeDefined();
      equalBytes(f.vault.files.get(backup!), original);
    }
    if (window === "between-guard-and-backup") {
      expect(activated).toBe(false);
      const candidate = stages(f.vault).find((path) => isBookStage({ method: "read", path, context: ctx() })); expect(candidate).toBeDefined();
      equalBytes(f.vault.files.get(candidate!), bytes(JSON.stringify({ ...f.document, revision: 1, updatedAt: later })));
      expect(stages(f.vault).some((path) => path.endsWith(".old"))).toBe(false);
    }
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { metadata: { title: "External edit" } } });
    equalBytes(f.vault.files.get(bookPath), external);
  });

  it("does not undo a foreign occupied active destination after backup", async () => {
    const f = await fixture(); const external = bytes(JSON.stringify({ ...f.document, revision: 2, metadata: { ...f.document.metadata, title: "Occupied" } }));
    let injected = false;
    f.vault.hook = (call, phase) => { if (!injected && call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "before") {
      injected = true; f.vault.files.set(bookPath, external);
    } };
    expect((await f.store.writeBook({ bookId, expectedDocument: f.document, precondition: { kind: "update", expectedRevision: 0 }, payload: { ...f.document, revision: 1 } }, ctx())).ok).toBe(false);
    equalBytes(f.vault.files.get(bookPath), external);
    expect(f.vault.calls.filter((call) => call.method === "rename" && call.path === bookPath)).toHaveLength(1);
    expect(stages(f.vault).some((path) => path.endsWith(".old"))).toBe(true);
  });

  it("retains unowned artifact members rather than trashing a whole stage", async () => {
    const f = await fixture(); const user = bytes("User artifact"); let injected = false; let stage = "";
    f.vault.hook = (call, phase) => { if (!injected && call.method === "rename" && call.next === bookPath && phase === "after") {
      injected = true; stage = artifactRootForPath(call.path)!; f.vault.files.set(`${stage}/user.txt`, user);
    } };
    const operation = ctx();
    expect(await f.store.writeBook({ bookId, expectedDocument: f.document, precondition: { kind: "update", expectedRevision: 0 }, payload: { ...f.document, revision: 1 } }, operation))
      .toMatchObject({ ok: true, value: { revision: 1, cleanup: { status: "retained" } } });
    expect(await f.store.retireBookWorkingCopies(bookId, { ...f.document, revision: 1 }, operation))
      .toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    equalBytes(f.vault.files.get(`${stage}/user.txt`), user); expect(readDocument(f.vault).revision).toBe(1);
    expect(f.vault.calls.some((call) => call.method === "cleanup")).toBe(false);
  });

  it.each(["activation-error", "active-read-error", "cleanup-before", "cleanup-after"])("keeps verified-commit evidence distinct from uncertainty at %s", async (boundary) => {
    const f = await fixture(); let activated = false; let hit = false;
    f.vault.hook = (call, phase) => {
      const activation = call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after";
      if (activation) activated = true;
      const trigger = boundary === "activation-error" ? activation
        : boundary === "active-read-error" ? activated && call.method === "read" && call.path === bookPath && phase === "before"
          : call.method === "cleanup" && phase === (boundary === "cleanup-before" ? "before" : "after");
      if (!hit && trigger) { hit = true; return failed(); }
    };
    const operation = ctx();
    const result = await f.store.writeBook({ bookId, expectedDocument: f.document, precondition: { kind: "update", expectedRevision: 0 }, payload: { ...f.document, revision: 1 } }, operation);
    if (boundary.startsWith("cleanup")) {
      expect(result).toMatchObject({ ok: true, value: { revision: 1, cleanup: { status: "retained" } } });
      expect(hit).toBe(false); // A low-level JSON phase may not retire business recovery evidence.
      expect(await f.store.retireBookWorkingCopies(bookId, { ...f.document, revision: 1 }, operation))
        .toMatchObject({ ok: true, value: { cleanup: { status: "retained" } } });
    } else expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { verifiedCommitted: false } } });
    expect(hit).toBe(true);
    expect(readDocument(f.vault).revision).toBe(1); equalBytes(f.vault.files.get(notePath), f.original);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 1 } }); await expectProtected({ ...f, notes: restarted.notes });
  });

  it("copies an aliased native Buffer before staging rather than trusting Buffer.slice ownership", async () => {
    const f = await fixture(); const borrowed = (Buffer as { from(value: Uint8Array): Uint8Array }).from(f.vault.files.get(bookPath)!);
    const external = bytes(JSON.stringify({ ...f.document, metadata: { ...f.document.metadata, title: "Externale" } }));
    expect(external.length).toBe(borrowed.length); f.vault.files.set(bookPath, borrowed); f.vault.aliasReads = true; let mutated = false;
    f.vault.hook = (call, phase) => { if (!mutated && call.method === "create" && isBookStage(call) && phase === "after") { mutated = true; borrowed.set(external); } };
    expect(await f.store.writeBook({ bookId, expectedDocument: f.document, precondition: { kind: "update", expectedRevision: 0 }, payload: { ...f.document, revision: 1 } }, ctx()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutated).toBe(true); equalBytes(f.vault.files.get(bookPath), external); equalBytes(f.vault.files.get(notePath), f.original);
    expect(f.vault.calls.some((call) => call.method === "rename" && call.path === bookPath)).toBe(false);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { metadata: { title: "Externale" } } });
  });

  it("snapshots payload, precondition and context before the first await", async () => {
    const f = await fixture(); const payload = structuredClone({ ...f.document, revision: 1 }); const context = ctx();
    const precondition = { kind: "update" as const, expectedRevision: 0 };
    let changed = false;
    f.vault.hook = (_call, phase) => { if (!changed && phase === "before") { changed = true; payload.metadata.title = "Caller mutation"; precondition.expectedRevision = 999; context.bookId = "foreign"; context.generation = 999; } };
    expect((await f.store.writeBook({ bookId, payload, precondition, expectedDocument: f.document }, context)).ok).toBe(true);
    expect(readDocument(f.vault).metadata.title).toBe("Synthetic");
    expect(f.vault.calls.every((call) => call.context.bookId === bookId && call.context.generation === 0)).toBe(true);
  });
});

async function creationFixture(virgin = false, ownership: "legacy" | "embedded" = "legacy") {
  const f = await fixture(undefined, undefined, ownership);
  const removed = await patchSemanticBookNoteV3(f.original, bookId, workspaceId, {
    bookId, annotationId, precondition: { kind: "update", expectedEntryHash: f.hash }, payload: { operation: "remove-unit" },
  });
  if (!removed.ok) throw new Error(removed.reason);
  const document = { ...f.document, annotations: virgin ? [] : [{ ...f.document.annotations[1],
    locator: { ...f.document.annotations[1].locator, href: "other.xhtml" } }] };
  putDocument(f.vault, document);
  if (virgin) f.vault.files.delete(notePath);
  else f.vault.files.set(notePath, removed.value.bytes);
  f.vault.calls.splice(0);
  return { ...f, document, original: removed.value.bytes };
}
async function schema1PairedFallbackCreationFixture(virgin = false) {
  return removeBookActivationCapability(await creationFixture(virgin));
}
const realCreateIntent = (f: Pick<Awaited<ReturnType<typeof fixture>>, "document">): CreateHighlightIntent => ({
  kind: "create-highlight", bookId, annotationId, expectedRevision: 0, expectedSource: { ...f.document.source }, sectionPath: ["Chapter"],
  locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 10, end: 25 },
    quote: { normalization: "safe-content-utf16-v1", exact: "New *quotation*", prefix: "prior ", suffix: " after" } } },
});
const create = (f: Pick<Awaited<ReturnType<typeof fixture>>, "document" | "service">, intent = realCreateIntent(f), context = ctx()) =>
  f.service.apply(readerDataCommandForIntent(intent), context);

describe("ordinary highlight lost-reply recovery through a fresh G3 service", () => {
  it("allows maintenance after a settled cleanup refusal, a later ordinary color edit and restart", async () => {
    const f = await creationFixture(false, "embedded"); let refused = false;
    f.vault.hook = (call, phase) => {
      if (!refused && phase === "before" && call.method === "cleanup") {
        refused = true; return createDomainError("failed", { message: "cannot retire this working copy" });
      }
    };
    expect(await create(f)).toMatchObject({ ok: true, value: { kind: "annotation-created" } });
    expect(refused).toBe(true);
    f.vault.hook = undefined;
    expect(await f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId, expectedRevision: 2, color: "green" }), ctx())).toMatchObject({ ok: true });
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 3 } });
    const inventory = [...f.vault.files.keys()].sort();
    expect(inventory.some(p => p.includes("/workspace/artifacts/"))).toBe(true);
    expect(await inspectBootstrapResponsibilities(f.vault, { ...ctx(), bookId: undefined })).toMatchObject({ ok: true });
    expect([...f.vault.files.keys()].sort()).toEqual(inventory);
  });
  for (const action of ["create", "remove"] as const) it.each(["evidence", "pending", "markdown", "final"] as const)(`${action}: stop after %s without replaying Markdown`, async boundary => {
    const f = action === "create" ? await creationFixture(false, "embedded") : await fixture(undefined, undefined, "embedded");
    const original = [bookPath, notePath].map(p => f.vault.files.get(p)!.slice());
    let injected = false;
    f.vault.hook = (call, phase) => {
      if (injected || phase !== "after") return;
      const stage = call.method === "create" && call.path.includes("/workspace/artifacts/") ? "evidence"
        : call.method === "book-activate" && call.path === bookPath ? readDocument(f.vault).revision === 1 ? "pending" : "final"
        : call.method === "activate" && call.path === notePath ? "markdown" : null;
      if (stage === boundary) { injected = true; return createDomainError("failed", { message: "fixture lost reply after write" }); }
    };
    expect(await (action === "create" ? create(f) : remove(f))).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(injected).toBe(true);
    const files = [...f.vault.files].filter(([p]) => p.includes("/workspace/artifacts/"));
    expect(files).toHaveLength(1);
    const record = JSON.parse(new TextDecoder().decode(files[0][1]));
    equalBytes(bytes(record.beforeBook), original[0]); equalBytes(bytes(record.beforeNote), original[1]);
    const bookAtStop = readDocument(f.vault), noteAtStop = f.vault.files.get(notePath)!.slice();
    expect(bookAtStop.revision).toBe(boundary === "evidence" ? 0 : boundary === "final" ? 2 : 1);
    if (boundary === "evidence" || boundary === "pending") equalBytes(noteAtStop, original[1]);
    else expect(noteAtStop).not.toEqual(original[1]);
    f.vault.hook = undefined;
    const restarted = await instances(f.vault, f.pub.publication), start = f.vault.calls.length;
    const resumed = await restarted.service.reconcile(bookId, ctx());
    if (boundary === "markdown" || boundary === "final") {
      expect(resumed).toMatchObject({ ok: true }); expect(readDocument(f.vault).revision).toBe(2);
      expect(readDocument(f.vault).annotations.some(a => a.annotationId === annotationId)).toBe(action === "create");
    }
    equalBytes(f.vault.files.get(notePath), noteAtStop);
    expect(f.vault.calls.slice(start).filter(c => c.path === notePath && ["activate", "write", "rename"].includes(c.method))).toEqual([]);
    await expectProtected(f);
  });
});

describe("real Store + BookNotes + G3 joint mutation stages", () => {
  const firstNoteFixture = async (absent = true) => {
    const f = await schema1PairedFallbackCreationFixture(absent);
    const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes,
      vaultAdapter: f.vault, publicationService: f.pub.publication, now: () => later });
    return { ...f, service };
  };

  it.each([true, false])("preserves both files with the first note probe (absent=%s)", async absent => {
    const run = async (probe: boolean) => {
      const f = probe ? await firstNoteFixture(absent) : await schema1PairedFallbackCreationFixture(absent);
      const result = await create(f);
      expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", revision: 2 } });
      expect(stages(f.vault)).toEqual([]);
      return { result, book: readDocument(f.vault), markdown: f.vault.files.get(notePath)!,
        reads: f.vault.calls.filter(c => c.method === "read").length };
    };
    const full = await run(false), probed = await run(true);
    expect(probed.result).toEqual(full.result);
    expect(probed.book).toEqual(full.book);
    equalBytes(probed.markdown, full.markdown);
    if (absent) expect(probed.reads).toBeLessThan(full.reads);
    else expect(probed.reads).toBe(full.reads);
  });

  it.each(["missing-error", "disappeared", "arrived"] as const)(
    "refuses to initialize a first note on an ambiguous existence check (%s)", async fault => {
      const f = await firstNoteFixture();
      const external = bytes("Unowned external note");
      if (fault === "disappeared") f.vault.files.set(notePath, external);
      let injected = false;
      f.vault.hook = (call, phase) => {
        if (injected || call.method !== "exists" || call.path !== notePath || phase !== "after") return;
        injected = true;
        if (fault === "missing-error") return createDomainError("missing");
        if (fault === "arrived") f.vault.files.set(notePath, external);
        else f.vault.files.delete(notePath);
      };
      expect(await create(f)).toMatchObject({ ok: false });
      expect(injected).toBe(true);
      if (fault === "arrived") equalBytes(f.vault.files.get(notePath)!, external);
      else {
        expect(f.vault.files.has(notePath)).toBe(false);
        expect(readDocument(f.vault).revision).toBe(0);
      }
    });

  it.each([true, false])("reduces paired creation reads while preserving the exact result and files (first note=%s)", async first => {
    const run = async (joint: boolean) => {
      const f = await schema1PairedFallbackCreationFixture(first);
      const service = joint ? f.service : createV3ReaderDataService({ workspaceStore: f.store,
        bookNotes: { ...f.notes, loadPairedReadback: undefined }, publicationService: f.pub.publication, now: () => later });
      const result = await create({ ...f, service });
      expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", revision: 2 } });
      const reads = f.vault.calls.filter(c => c.method === "read").length;
      expect(stages(f.vault)).toEqual([]);
      if (!first) await expectProtected(f);
      return { result, reads, book: readDocument(f.vault), markdown: f.vault.files.get(notePath)! };
    };
    const separate = await run(false), joint = await run(true);
    expect(joint.result).toEqual(separate.result);
    expect(joint.book).toEqual(separate.book);
    equalBytes(joint.markdown, separate.markdown);
    expect(joint.reads).toBeLessThan(separate.reads);
  });

  it.each(["unrelated-book-edit", "markdown-edit"] as const)(
    "honors a late %s before paired highlight finalization", async fault => {
      const f = await schema1PairedFallbackCreationFixture(true);
      const patch = f.notes.patch.bind(f.notes);
      let reads = 0;
      vi.spyOn(f.notes, "patch").mockImplementation(async (...args) => {
        const result = await patch(...args);
        f.vault.hook = (call, phase) => {
          if (phase !== "after" || call.method !== "read" || call.path !== notePath) return;
          reads++;
          if (reads === 2 && fault === "unrelated-book-edit") {
            const doc = readDocument(f.vault);
            putDocument(f.vault, { ...doc, metadata: { ...doc.metadata, title: "External title" } });
          }
          if (reads === 3 && fault === "markdown-edit") {
            const text = decoder.decode(f.vault.files.get(notePath));
            f.vault.files.set(notePath, bytes(text.replace("quotation", "QUOTATION")));
          }
        };
        return result;
      });
      const result = await create(f);
      expect(reads).toBeGreaterThanOrEqual(3);
      if (fault === "unrelated-book-edit") {
        expect(result).toMatchObject({ ok: true, value: { revision: 2 } });
        expect(readDocument(f.vault).metadata.title).toBe("External title");
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(readDocument(f.vault).annotations[0].projectionState).toBe("pending");
        expect(decoder.decode(f.vault.files.get(notePath))).toContain("QUOTATION");
      }
    },
  );

  it.each(["note-owner", "note-book", "markdown", "book", "lost-capability"] as const)(
    "keeps recovery data when paired creation readback changes (%s)", async fault => {
      const f = await schema1PairedFallbackCreationFixture(true);
      const read = f.store.readPairedNoteOwner.bind(f.store);
      let observations = 0;
      vi.spyOn(f.store, "readPairedNoteOwner").mockImplementation(async (id, operation) => {
        if (++observations === 3 && fault === "lost-capability") return okResult(operation.operationId, null);
        const result = await read(id, operation);
        if (observations === 1) {
          if (fault === "markdown") {
            const text = decoder.decode(f.vault.files.get(notePath));
            const edited = text.replace("quotation", "QUOTATION");
            expect(edited).not.toBe(text);
            f.vault.files.set(notePath, bytes(edited));
          } else if (fault === "book") {
            const doc = readDocument(f.vault);
            putDocument(f.vault, { ...doc, annotations: doc.annotations.map(a => ({ ...a, color: "pink" })) });
          } else if (fault !== "lost-capability") {
            const path = [...f.vault.files.keys()].find(p => p.endsWith("." + fault))!;
            expect(f.vault.files.delete(path)).toBe(true);
          }
        }
        return result;
      });
      expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(observations).toBeGreaterThanOrEqual(2);
      expect(readDocument(f.vault).revision).toBe(fault === "lost-capability" ? 2 : 1);
      expect(f.vault.files.has(notePath)).toBe(true);
      if (fault === "markdown") expect(decoder.decode(f.vault.files.get(notePath))).toContain("QUOTATION");
      if (fault === "book") expect(readDocument(f.vault).annotations[0].color).toBe("pink");
      expect(stages(f.vault).length).toBeGreaterThan(0);
    },
  );

  it.each(["create", "delete"] as const)("reduces live Vault reads for embedded %s without changing bytes outside the target", async (mode) => {
    const run = async (joint: boolean) => {
      const f = mode === "create" ? await creationFixture(false, "embedded") : await fixture(undefined, undefined, "embedded");
      // Isolate the two observation modes on hosts without conditional Book activation.
      Object.defineProperty(f.vault, "activateExistingHighlightBookIfUnchanged", { value: undefined });
      const observe = vi.spyOn(f.notes, "loadMutationObservation");
      const service = joint ? f.service : createV3ReaderDataService({ workspaceStore: f.store,
        bookNotes: { ...f.notes, loadMutationObservation: undefined }, publicationService: f.pub.publication, now: () => later });
      const result = mode === "create" ? await create({ ...f, service })
        : await service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx());
      const reads = f.vault.calls.filter(call => call.method === "read");
      expect(result).toMatchObject({ ok: true, value: { kind: mode === "create" ? "annotation-created" : "annotation-removed", revision: 2 } });
      expect(observe).toHaveBeenCalledTimes(joint ? 4 : 0);
      await expectProtected(f);
      return { result, reads: reads.length, book: readDocument(f.vault), markdown: f.vault.files.get(notePath)! };
    };
    const previous = await run(false);
    const joint = await run(true);
    expect(joint.result).toEqual(previous.result);
    expect(joint.book).toEqual(previous.book);
    equalBytes(joint.markdown, previous.markdown);
    expect(joint.reads, `${mode} Vault read calls with/without G3 joint observation`).toBeLessThan(previous.reads);
  });

  it("refuses transaction success and preserves evidence when the Book changes during final Markdown verification", async () => {
    const f = await creationFixture(false, "embedded");
    let final = false, edited = false;
    f.vault.hook = (call, phase) => {
      if (phase !== "after") return;
      if (call.method === "book-activate" && call.path === bookPath && readDocument(f.vault).revision === 2) final = true;
      if (final && !edited && call.method === "read" && call.path === notePath) {
        edited = true;
        const doc = readDocument(f.vault);
        putDocument(f.vault, { ...doc, revision: doc.revision + 1, annotations: doc.annotations.map(a =>
          a.annotationId === annotationId ? { ...a, projectionState: "detached" } : a) });
      }
    };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(edited).toBe(true);
    expect(readDocument(f.vault).annotations.find(a => a.annotationId === annotationId)?.projectionState).toBe("detached");
    expect([...f.vault.files.keys()].filter(p => p.includes("/workspace/artifacts/"))).toHaveLength(1);
  });

  it("rechecks the created Book after its final Markdown verification before retiring fallback recovery bytes", async () => {
    const f = await creationFixture(false, "embedded");
    Object.defineProperty(f.vault, "activateExistingHighlightBookIfUnchanged", { value: undefined });
    const observe = vi.spyOn(f.notes, "loadMutationObservation");
    const retire = vi.spyOn(f.store, "retireBookWorkingCopies");
    const snapshot = f.store.readEmbeddedNoteSnapshot.bind(f.store);
    let afterFinalBookProof = false;
    let edited = false;
    vi.spyOn(f.store, "readEmbeddedNoteSnapshot").mockImplementation(async (id, operation, phase) => {
      const result = await snapshot(id, operation, phase);
      if (phase === "verify" && observe.mock.calls.length === 4) afterFinalBookProof = true;
      return result;
    });
    f.vault.hook = (call, phase) => {
      if (edited || !afterFinalBookProof || phase !== "after" || call.method !== "read" || call.path !== notePath) return;
      edited = true;
      const book = readDocument(f.vault);
      putDocument(f.vault, { ...book, revision: book.revision + 1, annotations: book.annotations.map(annotation =>
        annotation.annotationId === annotationId ? { ...annotation, projectionState: "detached" } : annotation) });
    };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { committedRevision: 2 } } });
    expect(edited).toBe(true);
    expect(retire).not.toHaveBeenCalled();
    expect(readDocument(f.vault).annotations.find(annotation => annotation.annotationId === annotationId)?.projectionState).toBe("detached");
  });
});

describe("real Store + BookNotes + G3 typed creation", () => {
  // These schema1→paired cases preserve the prior candidate/rename fallback on hosts without optional Book compare activation.
  const creationFixture = schema1PairedFallbackCreationFixture;
  it("writes 0 -> pending 1 -> consistent 2 with a real quote, backlink, byte hash, and no note body", async () => {
    const f = await creationFixture(); const revisions: Array<[number, string]> = [];
    const state = Uint8Array.from(f.vault.files.get(statePath)!); const source = Uint8Array.from(f.vault.files.get(sourcePath)!);
    f.vault.hook = (call, phase) => { if (call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") {
      const doc = readDocument(f.vault); revisions.push([doc.revision, doc.annotations.find((item) => item.annotationId === annotationId)!.projectionState]);
    } };
    const result = await create(f);
    expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", bookId, annotationId, revision: 2, reused: false } });
    expect(revisions).toEqual([[1, "pending"], [2, "consistent"]]);
    const raw = f.vault.files.get(notePath)!; const parsed = await parseSemanticBookNoteV3(raw, bookId, workspaceId);
    expect(parsed.ok).toBe(true); if (!parsed.ok || !result.ok || result.value.kind !== "annotation-created") throw new Error("missing real creation proof");
    const target = parsed.value.units.find((unit) => unit.annotationId === annotationId)!;
    expect(target.excerpt).toBe("New *quotation*"); expect(target.noteMarkdown).toBeNull(); expect(target.spans.noteSlot).toBeNull();
    expect(decoder.decode(raw.subarray(target.spans.quote.start, target.spans.quote.end))).toContain("> New \\*quotation\\*");
    expect(decoder.decode(raw.subarray(target.spans.backlink.start, target.spans.backlink.end)).trimEnd())
      .toBe(`[↩︎](obsidian://ob-ebook-open?workspace=${workspaceId}&book=${bookId}&annotation=${annotationId})`);
    expect(target.spans.backlink.start).toBeGreaterThan(target.spans.quote.end);
    const separator = bytes("\n---\n<!-- ob-ebook:annotation:end");
    expectContainsBytes(raw, separator);
    expect(result.value.entryHash).toBe(`sha256:${await sha(raw.subarray(target.start, target.end))}`);
    expect(readDocument(f.vault).annotations.find((item) => item.annotationId === annotationId)!.locator).toMatchObject({ kind: "epub-text", href: "chapter.xhtml" });
    expect(readDocument(f.vault)).not.toHaveProperty("expectedSource");
    await expectProtected(f); equalBytes(f.vault.files.get(statePath), state); equalBytes(f.vault.files.get(sourcePath), source);
    expect(f.pub.open).not.toHaveBeenCalled(); expect(f.vault.calls.some((call) => call.method === "read" && call.path === sourcePath)).toBe(false);
    expect(stages(f.vault)).toEqual([]);
  });
  it.each(["same-id", "new-id"] as const)("rejects an unsupported old autolink unit without modifying either asset (%s)", async (identity) => {
    const f = await creationFixture(true);
    expect(await create(f)).toMatchObject({ ok: true, value: { reused: false } });
    const raw = f.vault.files.get(notePath)!;
    const parsed = await parseSemanticBookNoteV3(raw, bookId, workspaceId);
    if (!parsed.ok) throw new Error(parsed.reason);
    const target = parsed.value.units.find((unit) => unit.annotationId === annotationId)!;
    const start = target.start; const end = target.end;
    const legacy = decoder.decode(raw.subarray(start, end))
      .replace(/\[↩︎\]\((obsidian:\/\/[^)]+)\)/, "<$1>");
    const oldStyle = new Uint8Array(raw.length - (end - start) + bytes(legacy).length);
    oldStyle.set(raw.subarray(0, start)); oldStyle.set(bytes(legacy), start); oldStyle.set(raw.subarray(end), start + bytes(legacy).length);
    f.vault.files.set(notePath, oldStyle);
    const markdown = Uint8Array.from(oldStyle); const book = Uint8Array.from(f.vault.files.get(bookPath)!);
    expect(await f.notes.load(bookId, ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    const intent = realCreateIntent(f);
    if (identity === "new-id") intent.annotationId = "33333333-1234-4234-8234-123456789abc";
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.service.apply(readerDataCommandForIntent(intent), ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(mutations(f.vault)).toEqual([]);
    equalBytes(f.vault.files.get(notePath), markdown); equalBytes(f.vault.files.get(bookPath), book);
  });

  it("creates the first owned Markdown file, and retries/reuses exact selectors with fresh instances and zero further mutations", async () => {
    const f = await creationFixture(true); const intent = realCreateIntent(f);
    expect((await create(f, intent)).ok).toBe(true);
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.service.apply(readerDataCommandForIntent(intent), ctx())).toMatchObject({ ok: true, value: { annotationId, reused: true, revision: 2 } });
    const exact = structuredClone(intent); exact.annotationId = "33333333-1234-4234-8234-123456789abc"; exact.color = "pink"; exact.locator.payload.sectionFingerprint = "opaque";
    expect(await restarted.service.apply(readerDataCommandForIntent(exact), ctx())).toMatchObject({ ok: true, value: { annotationId, reused: true } });
    expect(readDocument(f.vault).annotations).toHaveLength(1); expect(mutations(f.vault)).toEqual([]);
    f.vault.files.delete(notePath); f.vault.calls.splice(0);
    expect((await restarted.service.apply(readerDataCommandForIntent(intent), ctx())).ok).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["committed-then-deleted", "never-born"])("review P1 pauses persisted pending when the whole first Markdown file is missing: %s", async (origin) => {
    const f = await creationFixture(true); let stopped = false;
    f.vault.hook = (call, phase) => {
      const boundary = origin === "committed-then-deleted"
        ? isNoteActivation(call) && phase === "after"
        : call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after";
      if (!stopped && boundary) { stopped = true; return failed(); }
    };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(stopped).toBe(true); expect(readDocument(f.vault).revision).toBe(1);
    expect(f.vault.files.has(notePath)).toBe(origin === "committed-then-deleted");
    f.vault.files.delete(notePath); f.vault.hook = undefined;
    const book = Uint8Array.from(f.vault.files.get(bookPath)!);
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.service.apply(readerDataCommandForIntent(realCreateIntent(f)), ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.vault.files.has(notePath)).toBe(false); equalBytes(f.vault.files.get(bookPath), book);
    expect(mutations(f.vault)).toEqual([]);
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "note-missing" }] } });
    expect(f.vault.files.has(notePath)).toBe(false); equalBytes(f.vault.files.get(bookPath), book); expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["fresh", "persisted-pending"].flatMap((origin) => ["book-read", "adapter-raw"].map((window) => [origin, window])))
  ("review P1 late deletion after owned Markdown proof stays deleted for %s in %s", async (origin, window) => {
    let f = await creationFixture(true);
    f.vault.files.set(notePath, bytes(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\nUser-owned free content\n`));
    if (origin === "persisted-pending") {
      const failedPatch = vi.spyOn(f.notes, "patch").mockResolvedValueOnce(errorResult(ctx().operationId, failed()));
      expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } }); failedPatch.mockRestore();
      expect(readDocument(f.vault).revision).toBe(1);
      f = { ...f, ...await instances(f.vault, f.pub.publication) };
    }
    const state = Uint8Array.from(f.vault.files.get(statePath)!); const source = Uint8Array.from(f.vault.files.get(sourcePath)!);
    f.vault.calls.splice(0);
    let ownedLoads = 0; let inBookRead = false; let inPatch = false; let deleted = false;
    const load = f.notes.loadForMutation!.bind(f.notes); const read = f.store.readBook.bind(f.store); const patch = f.notes.patch.bind(f.notes);
    vi.spyOn(f.notes, "loadForMutation").mockImplementation(async (id, context) => {
      const result = await load(id, context);
      if (result.ok && result.value.units.length === 0) ownedLoads++;
      return result;
    });
    vi.spyOn(f.store, "readBook").mockImplementation(async (id, context) => {
      inBookRead = ownedLoads >= 2;
      try { return await read(id, context); } finally { inBookRead = false; }
    });
    const dispatched = vi.spyOn(f.notes, "patch").mockImplementation(async (command, context) => {
      inPatch = true;
      try { return await patch(command, context); } finally { inPatch = false; }
    });
    f.vault.hook = (call, phase) => {
      const atWindow = window === "book-read" ? inBookRead && call.method === "read" && call.path === bookPath
        : inPatch && call.method === "exists" && call.path === notePath;
      if (!deleted && atWindow && phase === "before") { deleted = true; f.vault.files.delete(notePath); }
    };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(deleted).toBe(true); expect(ownedLoads).toBeGreaterThanOrEqual(2); expect(f.vault.files.has(notePath)).toBe(false);
    expect(readDocument(f.vault)).toMatchObject({ revision: 1, annotations: [{ annotationId, projectionState: "pending" }] });
    expect(f.vault.calls.some((call) => call.path.endsWith("/notes/proposed.md") && ["create", "rename"].includes(call.method))).toBe(false);
    if (window === "book-read") expect(dispatched).not.toHaveBeenCalled();
    else {
      expect(dispatched).toHaveBeenCalledTimes(1);
      expect(dispatched.mock.calls[0][0].payload.requireExistingFile).toBe(true);
    }
    if (origin === "persisted-pending") expect(mutations(f.vault)).toEqual([]);
    equalBytes(f.vault.files.get(statePath), state); equalBytes(f.vault.files.get(sourcePath), source);
  });
  it("does not reinitialize an initially owned empty Markdown file deleted during fresh pending dispatch", async () => {
    const f = await creationFixture(true);
    f.vault.files.set(notePath, bytes(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\nUser-owned free content\n`));
    let deleted = false;
    f.vault.hook = (call, phase) => { if (!deleted && call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") {
      deleted = true; f.vault.files.delete(notePath);
    } };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(deleted).toBe(true); expect(f.vault.files.has(notePath)).toBe(false); expect(readDocument(f.vault).revision).toBe(1);
    expect(f.vault.calls.some((call) => call.method === "rename" && call.path.endsWith("/notes/proposed.md"))).toBe(false);
    expect(readDocument(f.vault).annotations[0].projectionState).toBe("pending");
  });
  it.each(["note", "quote", "formatted-quote", "backlink-label", "eol"].flatMap((edit) => ["same-id", "new-id"].map((identity) => [edit, identity])))
  ("review P2 reuses current consistent Markdown after %s for %s without any mutations", async (edit, identity) => {
    const f = await creationFixture(); const created = await create(f);
    if (!created.ok || created.value.kind !== "annotation-created") throw new Error("missing creation receipt");
    if (edit === "note") {
      expect(await f.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId, annotationId,
        expectedEntryHash: created.value.entryHash, userMarkdown: "User-owned **note**\r\n" }), ctx())).toMatchObject({ ok: true, value: { kind: "note-updated" } });
    } else {
      const raw = f.vault.files.get(notePath)!; const parsed = await parseSemanticBookNoteV3(raw, bookId, workspaceId);
      if (!parsed.ok) throw new Error(parsed.reason);
      const target = parsed.value.units.find((unit) => unit.annotationId === annotationId)!;
      let unit = decoder.decode(raw.subarray(target.start, target.end));
      if (edit === "quote") unit = unit.replace("> New \\*quotation\\*", "> User-edited readable quote");
      if (edit === "formatted-quote") unit = unit.replace("> New \\*quotation\\*", "> **User-formatted readable quote**");
      if (edit === "backlink-label") unit = unit.replace("[↩︎]", "[User label]");
      if (edit === "eol") unit = unit.replace(/\n/g, "\r\n");
      f.vault.files.set(notePath, bytes(decoder.decode(raw.subarray(0, target.start)) + unit + decoder.decode(raw.subarray(target.end))));
    }
    const current = await f.notes.load(bookId, ctx());
    if (!current.ok) throw new Error(JSON.stringify(current));
    const target = current.value.units.find((unit) => unit.annotationId === annotationId)!;
    expect(target.entryHash).not.toBe(created.value.entryHash);
    if (edit === "formatted-quote") expect(target.excerpt).toBeUndefined();
    const markdown = Uint8Array.from(f.vault.files.get(notePath)!); const book = Uint8Array.from(f.vault.files.get(bookPath)!);
    const state = Uint8Array.from(f.vault.files.get(statePath)!); const source = Uint8Array.from(f.vault.files.get(sourcePath)!);
    const intent = realCreateIntent(f);
    if (identity === "new-id") { intent.annotationId = "33333333-1234-4234-8234-123456789abc"; intent.color = "pink"; }
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.service.apply(readerDataCommandForIntent(intent), ctx())).toMatchObject({ ok: true,
      value: { kind: "annotation-created", annotationId, revision: 2, entryHash: target.entryHash, reused: true } });
    expect(mutations(f.vault)).toEqual([]); equalBytes(f.vault.files.get(notePath), markdown); equalBytes(f.vault.files.get(bookPath), book);
    equalBytes(f.vault.files.get(statePath), state); equalBytes(f.vault.files.get(sourcePath), source);
    expect(readDocument(f.vault).annotations.find((item) => item.annotationId === annotationId)!.color).toBe("yellow");
    const after = await restarted.notes.load(bookId, ctx());
    expect(after).toMatchObject({ ok: true, value: { units: expect.arrayContaining([target]) } });
  });
  it.each(["pending-stage", "pending-activation-error", "markdown-stage", "markdown-activation-error", "finalize-stage", "finalize-activation-error"])("recovers real persisted boundaries after %s", async (boundary) => {
    const f = await creationFixture(boundary === "markdown-activation-error"); let books = 0; let hit = false;
    f.vault.hook = (call, phase) => {
      const bookActivation = call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after";
      if (bookActivation) books++;
      const trigger = boundary === "pending-stage" ? call.method === "create" && isBookStage(call) && phase === "before" && books === 0
        : boundary === "pending-activation-error" ? bookActivation && books === 1
          : boundary === "markdown-stage" ? call.method === "create" && call.path.endsWith("/notes/previous.md") && phase === "before"
            : boundary === "markdown-activation-error" ? isNoteActivation(call) && phase === "after"
              : boundary === "finalize-stage" ? call.method === "create" && isBookStage(call) && phase === "before" && books === 1
                : bookActivation && books === 2;
      if (!hit && trigger) { hit = true; return failed(); }
    };
    const result = await create(f); expect(hit).toBe(true); expect(result.ok).toBe(false);
    if (boundary !== "pending-stage") expect(result).toMatchObject({ error: { code: "partial" } });
    if (boundary === "markdown-activation-error") expect(result).toMatchObject({ error: { cause: { observedCommitted: true } } });
    expect(readDocument(f.vault).revision).toBe(boundary === "pending-stage" ? 0 : boundary === "finalize-activation-error" ? 2 : 1);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.service.apply(readerDataCommandForIntent(realCreateIntent(f)), ctx())).toMatchObject({ ok: true, value: { revision: 2 } });
    const aggregate = await restarted.notes.load(bookId, ctx()); expect(aggregate.ok).toBe(true);
    if (aggregate.ok) expect(aggregate.value.units.filter((unit) => unit.annotationId === annotationId)).toHaveLength(1);
    if (boundary !== "markdown-activation-error") await expectProtected({ ...f, notes: restarted.notes });
  });
  it.each(["retry", "reconcile"])("recovers retained-createdAt canonical Markdown after a real partial commit and advanced writer clock using %s", async (mode) => {
    const f = await creationFixture(); let hit = false;
    f.vault.hook = (call, phase) => { if (!hit && isNoteActivation(call) && phase === "after") { hit = true; return failed(); } };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { observedCommitted: true } } });
    const markdown = Uint8Array.from(f.vault.files.get(notePath)!);
    const retained = readDocument(f.vault).annotations.find(item => item.annotationId === annotationId)!;
    expect(retained).toMatchObject({ createdAt: later, projectionState: "pending" });
    expect(decoder.decode(markdown)).toContain("*Chapter · 2026-10-03 00:00 UTC*");
    f.vault.hook = undefined;
    const restarted = await instances(f.vault, f.pub.publication);
    const advancedClock = vi.fn(() => "2027-01-01T03:45:56.789Z");
    const service = createV3ReaderDataService({ workspaceStore: restarted.store, bookNotes: restarted.notes,
      publicationService: f.pub.publication, now: advancedClock });
    f.vault.calls.splice(0);
    const result = mode === "retry" ? await service.apply(readerDataCommandForIntent(realCreateIntent(f)), ctx()) : await service.reconcile(bookId, ctx());
    expect(result.ok).toBe(true); expect(readDocument(f.vault).revision).toBe(2);
    expect(advancedClock).toHaveBeenCalled();
    expect(readDocument(f.vault).annotations.find(item => item.annotationId === annotationId)!.createdAt).toBe(retained.createdAt);
    equalBytes(f.vault.files.get(notePath), markdown);
    expect(mutations(f.vault).every((call) => !call.path.includes("/notes/"))).toBe(true);
    await expectProtected({ ...f, notes: restarted.notes });
  });
  it.each([["retry", "↩︎"], ["retry", "返回原文"], ["reconcile", "↩︎"], ["reconcile", "返回原文"]] as const)(
    "recovers an existing footer backlink on %s with label %s", async (action, label) => {
    const f = await creationFixture(true);
    const patch = vi.spyOn(f.notes, "patch").mockResolvedValueOnce(errorResult(ctx().operationId, failed()));
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } });
    patch.mockRestore();
    expect(readDocument(f.vault)).toMatchObject({ revision: 1, annotations: [{ annotationId, projectionState: "pending" }] });
    const legacy = await patchSemanticBookNoteV3(null, bookId, workspaceId, { bookId, annotationId,
      precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: readDocument(f.vault).annotations.find(item => item.annotationId === annotationId)!.createdAt, excerpt: "New *quotation*", chapterTitle: "Chapter", bookTitle: f.document.metadata.title } });
    if (!legacy.ok) throw new Error(legacy.reason);
    const uri = `obsidian://ob-ebook-open?workspace=${workspaceId}&book=${bookId}&annotation=${annotationId}`;
    const markdownFromPreviousVersion = bytes(decoder.decode(legacy.value.bytes)
      .replace(` [↩︎](${uri})`, "")
      .replace("\n\n---\n<!-- ob-ebook:annotation:end", `\n\n[${label}](${uri})\n\n---\n<!-- ob-ebook:annotation:end`));
    const parsedLegacy = await parseSemanticBookNoteV3(markdownFromPreviousVersion, bookId, workspaceId);
    if (!parsedLegacy.ok) throw new Error(parsedLegacy.reason);
    const legacyHash = parsedLegacy.value.units[0].entryHash;
    expect(legacyHash).not.toBe(legacy.value.receipt.entryHash);
    f.vault.files.set(notePath, markdownFromPreviousVersion);
    const markdown = Uint8Array.from(f.vault.files.get(notePath)!);
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    const result = action === "retry"
      ? await restarted.service.apply(readerDataCommandForIntent(realCreateIntent(f)), ctx())
      : await restarted.service.reconcile(bookId, ctx());
    if (action === "retry") expect(result).toMatchObject({ ok: true, value: { annotationId, revision: 2, entryHash: legacyHash, reused: true } });
    else expect(result).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "recovered-pending", annotationId }] } });
    expect(readDocument(f.vault)).toMatchObject({ revision: 2, annotations: [{ annotationId, projectionState: "consistent" }] });
    equalBytes(f.vault.files.get(notePath), markdown);
    expect(mutations(f.vault).every((call) => !call.path.includes("/notes/"))).toBe(true);
  });
  it.each(["retry", "reconcile"] as const)("rejects old pending canonical/autolink layouts on %s with both assets retained", async action => {
    for (const oldForm of ["old-inline-layout", "autolink"]) {
      const f = await creationFixture(true);
      const patch = vi.spyOn(f.notes, "patch").mockResolvedValueOnce(errorResult(ctx().operationId, failed()));
      expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } }); patch.mockRestore();
      const built = await patchSemanticBookNoteV3(null, bookId, workspaceId, { bookId, annotationId,
        precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: readDocument(f.vault).annotations.find(item => item.annotationId === annotationId)!.createdAt, excerpt: "New *quotation*", chapterTitle: "Chapter" } });
      if (!built.ok) throw Error(built.reason);
      let old = decoder.decode(built.value.bytes);
      if (oldForm === "autolink") old = old.replace(/\[↩︎\]\((obsidian:\/\/[^)]+)\)/, "<$1>");
      else old = old.replace(/\*Chapter · [^\r\n]+ UTC\*\n\n/, "").replace(`\n---\n<!-- ob-ebook:annotation:end`, `<!-- ob-ebook:annotation:end`);
      f.vault.files.set(notePath, bytes(old));
      const beforeBook = f.vault.files.get(bookPath)!; const beforeNote = f.vault.files.get(notePath)!;
      const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
      const result = action === "retry" ? await restarted.service.apply(readerDataCommandForIntent(realCreateIntent(f)), ctx()) : await restarted.service.reconcile(bookId, ctx());
      expect(result.ok).toBe(false);
      expect(readDocument(f.vault)).toMatchObject({ revision: 1, annotations: [{ projectionState: "pending" }] });
      equalBytes(f.vault.files.get(bookPath), beforeBook); equalBytes(f.vault.files.get(notePath), beforeNote);
      expect(mutations(f.vault)).toEqual([]);
    }
  });
  it.each(["backlink-label", "quote", "footer", "attached-note", "duplicate", "malformed"])("protects real pending user edits and their hashes on retry/reconcile: %s", async (edit) => {
    const f = await creationFixture(); let stopped = false;
    f.vault.hook = (call, phase) => { if (!stopped && isNoteActivation(call) && phase === "after") { stopped = true; return failed(); } };
    expect((await create(f)).ok).toBe(false); f.vault.hook = undefined;
    const raw = f.vault.files.get(notePath)!; const parsed = await parseSemanticBookNoteV3(raw, bookId, workspaceId);
    if (!parsed.ok) throw new Error(parsed.reason); const target = parsed.value.units.find((unit) => unit.annotationId === annotationId)!;
    let edited = decoder.decode(raw);
    if (edit === "backlink-label") {
      const originalLink = decoder.decode(raw.subarray(target.spans.backlink.start, target.spans.backlink.end));
      edited = edited.replace(originalLink, originalLink.replace("[↩︎]", "[User label]"));
    }
    if (edit === "quote") edited = edited.replace("> New \\*quotation\\*", "> User quote");
    if (edit === "footer") edited = edited.replace("*Chapter · 2026-10-03 00:00 UTC*", "*User chapter · 2026-10-04 01:23 UTC*");
    if (edit === "duplicate") edited += decoder.decode(raw.subarray(target.start, target.end));
    if (edit === "malformed") edited = edited.replace(`annotation:end annotationId="${annotationId}"`, `annotation:end annotationId="${otherAnnotationId}"`);
    if (edit === "attached-note") {
      const changed = await patchSemanticBookNoteV3(raw, bookId, workspaceId, { bookId, annotationId,
        precondition: { kind: "update", expectedEntryHash: target.entryHash }, payload: { operation: "set-note", noteMarkdown: "User-added body" } });
      if (!changed.ok) throw new Error(changed.reason); edited = decoder.decode(changed.value.bytes);
    }
    f.vault.files.set(notePath, bytes(edited)); const book = Uint8Array.from(f.vault.files.get(bookPath)!);
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect((await restarted.service.apply(readerDataCommandForIntent(realCreateIntent(f)), ctx())).ok).toBe(false);
    await restarted.service.reconcile(bookId, ctx());
    equalBytes(f.vault.files.get(bookPath), book); equalBytes(f.vault.files.get(notePath), bytes(edited)); expect(mutations(f.vault)).toEqual([]);
  });
  it("merges unrelated real JSON edits captured after Markdown activation", async () => {
    const f = await creationFixture(); let edited = false;
    f.vault.hook = (call, phase) => { if (!edited && isNoteActivation(call) && phase === "after") {
      edited = true; const doc = readDocument(f.vault);
      putDocument(f.vault, { ...doc, revision: doc.revision + 1, libraryMetadata: { tags: ["external"] }, metadata: { ...doc.metadata, title: "User title" },
        annotations: doc.annotations.map((item) => item.annotationId === otherAnnotationId ? { ...item, color: "pink" } : item) });
    } };
    expect(await create(f)).toMatchObject({ ok: true, value: { revision: 3 } });
    expect(readDocument(f.vault)).toMatchObject({ metadata: { title: "User title" }, libraryMetadata: { tags: ["external"] } });
    expect(readDocument(f.vault).annotations[0].color).toBe("pink"); await expectProtected(f);
  });
  it.each(["source", "note", "target", "workspace"])("halts after a real %s identity edit during Markdown activation", async (field) => {
    const f = await creationFixture(); let edited = false;
    f.vault.hook = (call, phase) => { if (!edited && isNoteActivation(call) && phase === "after") {
      edited = true; const doc = readDocument(f.vault);
      if (field === "source") doc.source.sha256 = "b".repeat(64);
      if (field === "note") doc.note.path = "notes/foreign.md";
      if (field === "target") doc.annotations = doc.annotations.map((item) => item.annotationId === annotationId ? { ...item, color: "blue" } : item);
      if (field === "workspace") f.vault.files.set(V3_MARKER, bytes(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "foreign-workspace", createdAt: timestamp })));
      else putDocument(f.vault, doc);
    } };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(readDocument(f.vault).revision).toBe(1); expect(readDocument(f.vault).annotations.find((item) => item.annotationId === annotationId)!.projectionState).toBe("pending");
  });
  it.each(["pending", "markdown", "finalized"])("keeps real committed %s distinct from cancellation", async (boundary) => {
    const f = await creationFixture(); const controller = new AbortController(); let books = 0;
    f.vault.hook = (call, phase) => {
      const book = call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after";
      if (book) books++;
      if (boundary === "pending" && book && books === 1 || boundary === "finalized" && book && books === 2
        || boundary === "markdown" && isNoteActivation(call) && phase === "after") controller.abort();
    };
    expect(await create(f, realCreateIntent(f), ctx(controller))).toMatchObject(boundary === "pending"
      ? { ok: false, error: { code: "partial" } } : { ok: true, value: { revision: 2 } });
    expect(readDocument(f.vault).revision).toBe(boundary === "pending" ? 1 : 2);
  });
  it("rechecks source JSON identity after asynchronous creation hashing before any pending write", async () => {
    const f = await creationFixture(); const nativeDigest = crypto.subtle.digest.bind(crypto.subtle); let changed = false;
    const digest = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
      if (!changed) { changed = true; const doc = readDocument(f.vault); doc.source.byteSize++; putDocument(f.vault, doc); }
      return nativeDigest(algorithm, data);
    });
    try {
      expect(await create(f)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(changed).toBe(true); expect(readDocument(f.vault).revision).toBe(0); expect(mutations(f.vault)).toEqual([]);
      equalBytes(f.vault.files.get(notePath), f.original);
    } finally { digest.mockRestore(); }
  });
  it("does not claim raw source integrity or overwrite unobserved external source bytes", async () => {
    const f = await creationFixture(); const external = bytes("Unobserved user source edit"); f.vault.files.set(sourcePath, external);
    expect((await create(f)).ok).toBe(true); equalBytes(f.vault.files.get(sourcePath), external);
    expect(f.pub.open).not.toHaveBeenCalled(); expect(f.vault.calls.some((call) => call.method === "read" && call.path === sourcePath)).toBe(false);
  });
  it("reports a real consistent commit as partial if Markdown disappears during final JSON activation", async () => {
    const f = await creationFixture(); let books = 0;
    f.vault.hook = (call, phase) => { if (call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after" && ++books === 2) f.vault.files.delete(notePath); };
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "partial", cause: { committedRevision: 2, annotationId } } });
    expect(readDocument(f.vault).annotations.find((item) => item.annotationId === annotationId)!.projectionState).toBe("consistent");
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect((await restarted.service.apply(readerDataCommandForIntent(realCreateIntent(f)), ctx())).ok).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
  });
  it("rejects stale source/revision, tombstones and partial overlap without real Vault mutations", async () => {
    const f = await creationFixture(); const source = realCreateIntent(f); source.expectedSource.byteSize++;
    expect((await create(f, source)).ok).toBe(false);
    const revision = realCreateIntent(f); revision.expectedRevision++;
    expect((await create(f, revision)).ok).toBe(false); expect(mutations(f.vault)).toEqual([]);
    expect((await create(f)).ok).toBe(true); f.vault.calls.splice(0);
    const overlap = realCreateIntent(f); overlap.annotationId = "33333333-1234-4234-8234-123456789abc"; overlap.locator.payload.range.start++;
    overlap.locator.payload.quote.exact = overlap.locator.payload.quote.exact.slice(1);
    expect(await create(f, overlap)).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(mutations(f.vault)).toEqual([]);
    const doc = readDocument(f.vault); doc.tombstones = [{ annotationId, status: "pending", expectedEntryHash: f.hash, createdAt: later }]; putDocument(f.vault, doc);
    expect(await create(f)).toMatchObject({ ok: false, error: { code: "conflict" } }); expect(mutations(f.vault)).toEqual([]);
  });
});

describe("real Store + BookNotes + G3 lifecycle", () => {
  // Keep legacy rename-hook faults on a migrated paired workspace whose host lacks optional Book compare activation.
  const fixture = schema1PairedFallbackFixture;
  it.each([false, true])("removes a highlight with combined=%s, preserves user/non-target bytes and is restart-idempotent", async (combined) => {
    const f = await fixture(combined ? "Target note" : undefined);
    expect(await remove(f, combined)).toMatchObject({ ok: true, value: { kind: "annotation-removed", mode: combined ? "with-note" : "without-note", revision: 2 } });
    const persisted = readDocument(f.vault);
    expect(persisted.annotations.map((item) => item.annotationId)).toEqual([otherAnnotationId]);
    expect(persisted.tombstones).toEqual([{ annotationId, status: "finalized", expectedEntryHash: f.hash, createdAt: later, finalizedAt: later }]);
    await expectProtected(f);
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash, combined)), ctx())).toMatchObject({ ok: true });
    expect(mutations(f.vault)).toEqual([]);
    expect(await restarted.service.apply(readerDataCommandForIntent(deleteIntent(`sha256:${"0".repeat(64)}`, combined)), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutations(f.vault)).toEqual([]);
  });

  it("requires explicit removal/confirmation for a real attached note before any pending JSON write", async () => {
    const f = await fixture("Attached user note"); const originalBook = f.vault.files.get(bookPath)!;
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await f.service.apply({ kind: "remove-highlight-and-note", bookId, annotationId, payload: { expectedEntryHash: f.hash, confirmed: false } }, ctx()))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    equalBytes(f.vault.files.get(bookPath), originalBook); equalBytes(f.vault.files.get(notePath), f.original); expect(mutations(f.vault)).toEqual([]);
    const removed = await f.service.apply(readerDataCommandForIntent({ kind: "remove-note", bookId, annotationId, expectedEntryHash: f.hash }), ctx());
    expect(removed).toMatchObject({ ok: true, value: { kind: "note-removed" } });
    if (!removed.ok || removed.value.kind !== "note-removed") throw new Error("missing note removal receipt");
    equalBytes(f.vault.files.get(bookPath), originalBook);
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "conflict" } }); equalBytes(f.vault.files.get(bookPath), originalBook);
    expect(await f.service.apply(readerDataCommandForIntent(deleteIntent(removed.value.entryHash)), ctx())).toMatchObject({ ok: true, value: { kind: "annotation-removed", revision: 2 } });
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: removed.value.entryHash }); await expectProtected(f);
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect((await restarted.service.apply(readerDataCommandForIntent(deleteIntent(removed.value.entryHash)), ctx())).ok).toBe(true); expect(mutations(f.vault)).toEqual([]);
  });

  it("edits/removes attached notes while retaining independently editable quote and byte-identical JSON", async () => {
    const f = await fixture("Original note"); const before = f.vault.files.get(bookPath)!;
    const edited = await f.service.apply(readerDataCommandForIntent({ kind: "edit-note", bookId, annotationId, expectedEntryHash: f.hash, userMarkdown: "**用户 draft**\r\n" }), ctx());
    expect(edited).toMatchObject({ ok: true, value: { kind: "note-updated" } });
    if (!edited.ok || edited.value.kind !== "note-updated") throw new Error("missing edit outcome");
    expect(await f.service.apply(readerDataCommandForIntent({ kind: "remove-note", bookId, annotationId, expectedEntryHash: edited.value.entryHash }), ctx()))
      .toMatchObject({ ok: true, value: { kind: "note-removed" } });
    const loaded = await f.notes.load(bookId, ctx());
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.value.units.find((unit) => unit.annotationId === annotationId)).toMatchObject({ annotationId, excerpt: "Independently edited quote", noteMarkdown: null });
    equalBytes(f.vault.files.get(bookPath), before); await expectProtected(f);
  });

  it.each(["wrong-hash", "missing-unit", "duplicate-unit", "missing-file", "unknown-frontmatter"])("rejects initial %s without a pending JSON write", async (problem) => {
    const f = await fixture(); const before = f.vault.files.get(bookPath)!;
    if (problem === "missing-file") f.vault.files.delete(notePath);
    if (problem === "missing-unit") {
      const patched = await patchSemanticBookNoteV3(f.original, bookId, workspaceId, { bookId, annotationId, precondition: { kind: "update", expectedEntryHash: f.hash }, payload: { operation: "remove-unit" } });
      if (!patched.ok) throw new Error(patched.reason); f.vault.files.set(notePath, patched.value.bytes);
    }
    if (problem === "duplicate-unit") f.vault.files.set(notePath, bytes(decoder.decode(f.original) + decoder.decode(f.original).slice(decoder.decode(f.original).indexOf("<!--"))));
    if (problem === "unknown-frontmatter") f.vault.files.set(notePath, bytes(decoder.decode(f.original).replace("schemaVersion: 1", "schemaVersion: 99")));
    const result = await f.service.apply(readerDataCommandForIntent(deleteIntent(problem === "wrong-hash" ? `sha256:${"0".repeat(64)}` : f.hash)), ctx());
    expect(result.ok).toBe(false); equalBytes(f.vault.files.get(bookPath), before); expect(mutations(f.vault)).toEqual([]);
  });

  it("restarts pending removal using only the frozen hash and leaves finalized restored units as orphans", async () => {
    const f = await fixture(); let blocked = false;
    f.vault.hook = (call, phase) => { if (!blocked && call.method === "create" && call.path.endsWith(".md") && phase === "before") { blocked = true; return failed(); } };
    expect((await remove(f)).ok).toBe(false);
    const captured = readDocument(f.vault);
    expect(captured.tombstones?.[0]).toMatchObject({ status: "pending", expectedEntryHash: f.hash });
    expect(captured.annotations).toEqual(f.document.annotations); equalBytes(f.vault.files.get(notePath), f.original);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.service.apply(readerDataCommandForIntent(deleteIntent(`sha256:${"0".repeat(64)}`)), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "recovered-delete", annotationId }] } });
    f.vault.files.set(notePath, f.original); const restored = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restored.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "orphan", annotationId }] } });
    expect(readDocument(f.vault).annotations.some((item) => item.annotationId === annotationId)).toBe(false);
    const sourceQueries = f.pub.open.mock.calls.length;
    expect((await restored.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).ok).toBe(true);
    expect(f.pub.open).toHaveBeenCalledTimes(sourceQueries);
    expect(mutations(f.vault)).toEqual([]); equalBytes(f.vault.files.get(notePath), f.original);
  });

  it("keeps fenced fake annotation/note markers outside the deletion target through a fault and new-instance recovery", async () => {
    const f = await fixture();
    const fenced = bytes(`\r\n~~~ markdown\r\n<!-- ob-ebook:annotation:start annotationId="${annotationId}" -->\r\n<!-- ob-ebook:note:start annotationId="${annotationId}" -->\r\n自由区示例 📚\r\n<!-- ob-ebook:note:end annotationId="${annotationId}" -->\r\n<!-- ob-ebook:annotation:end annotationId="${annotationId}" -->\r\n~~~\r\n`);
    const extended = new Uint8Array(f.original.length + fenced.length);
    extended.set(f.original); extended.set(fenced, f.original.length); f.vault.files.set(notePath, extended);
    let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "create" && call.path.endsWith("/notes/previous.md") && phase === "before") {
        hit = true; return failed();
      }
    };
    expect((await remove(f)).ok).toBe(false); expect(hit).toBe(true);
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "pending", expectedEntryHash: f.hash });
    equalBytes(f.vault.files.get(notePath), extended);
    f.vault.hook = undefined;
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true,
      value: { diagnostics: [{ kind: "recovered-delete", annotationId }] } });
    const document = readDocument(f.vault);
    expect(document.annotations.map((entry) => entry.annotationId)).toEqual([otherAnnotationId]);
    expect(document.tombstones?.[0]).toMatchObject({ annotationId, status: "finalized" });
    const raw = f.vault.files.get(notePath)!;
    expectContainsBytes(raw, fenced); expectContainsBytes(raw, f.free);
    expect(await restarted.notes.load(bookId, ctx())).toMatchObject({ ok: true, value: { units: [f.other] } });
    equalBytes(f.vault.files.get(sourcePath), bytes("Synthetic source"));
    equalBytes(f.vault.files.get(statePath), bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));
  });

  it("finalizes a pending deletion from an owned zero-unit file, never from a missing whole note", async () => {
    const f = await fixture(); pending(f.vault, f.hash);
    const empty = bytes(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${bookId}\n---\n`);
    f.vault.files.set(notePath, empty);
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).toMatchObject({ ok: true });
    expect(readDocument(f.vault).tombstones?.[0].status).toBe("finalized"); equalBytes(f.vault.files.get(notePath), empty);
    expect(mutations(f.vault).some((call) => call.path === notePath || call.next === notePath)).toBe(false);
    f.vault.calls.splice(0);
    expect((await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).ok).toBe(true); expect(mutations(f.vault)).toEqual([]);
    const missing = await fixture(); pending(missing.vault, missing.hash); const before = missing.vault.files.get(bookPath)!; missing.vault.files.delete(notePath);
    expect(await missing.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "note-missing" }] } });
    equalBytes(missing.vault.files.get(bookPath), before); expect(mutations(missing.vault)).toEqual([]);
  });
});

const boundaries = ["stage-mkdir", "stage-create", "stage-read", "backup", "backup-read", "activation", "active-read"] as const;
describe("whole-business retirement after verified deletion", () => {
  const fixture = schema1PairedFallbackFixture;
  it.each(["json-pending", "json-final", "note"].flatMap(scope => ["inspection", "cleanup"].flatMap(boundary =>
    (["before", "after"] as const).map(phase => ({ scope, boundary, phase })))))
  ("retains a verified commit with a warning on $scope $boundary $phase", async ({ scope, boundary, phase }) => {
    const f = await fixture(); const roots: string[] = []; let noteRoot = "", hit = false;
    f.vault.hook = (call, when) => {
      if (call.method === "mkdir" && call.path.endsWith("/workspace/books") && when === "before") roots.push(artifactRootForPath(call.path) ?? call.path.split("/")[0]);
      if (call.method === "mkdir" && call.path.endsWith("/notes") && isJsonStagePath(call.path) && when === "before") noteRoot = artifactRootForPath(call.path) ?? call.path.split("/")[0];
      const root = scope === "note" ? noteRoot : roots[scope === "json-pending" ? 0 : 1];
      if (!hit && root && call.path === root && when === phase && call.method === (boundary === "inspection" ? "list" : "cleanup")) {
        hit = true; expect(readDocument(f.vault).tombstones?.[0].status).toBe("finalized"); return failed();
      }
    };
    expect(await remove(f)).toMatchObject({ ok: true, value: { kind: "annotation-removed", revision: 2, cleanupWarning: { code: "partial" } } });
    expect(hit).toBe(true); expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
    await expectProtected(f); f.vault.hook = undefined;
    const retained = new Map(stages(f.vault).map(path => [path, Uint8Array.from(f.vault.files.get(path)!)]));
    const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).toMatchObject({ ok: true, value: { revision: 2 } });
    expect(mutations(f.vault)).toEqual([]); for (const [path, raw] of retained) equalBytes(f.vault.files.get(path), raw);
  });
  it.each(["before", "after"] as const)("keeps post-retirement read %s failure partial without replay", async phase => {
    const f = await fixture(); let retiredNote = false, hit = false;
    f.vault.hook = (call, when) => {
      if (call.method === "cleanup" && when === "after" && !stages(f.vault).some(path => path.endsWith("/previous.md"))) retiredNote = true;
      if (!hit && retiredNote && call.method === "read" && call.path === bookPath && when === phase) { hit = true; return failed(); }
    };
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "partial" } }); expect(hit).toBe(true);
    expect(readDocument(f.vault).tombstones?.[0].status).toBe("finalized"); await expectProtected(f);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect((await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).ok).toBe(true); expect(mutations(f.vault)).toEqual([]);
  });
});

describe("real pending/finalization JSON fault boundaries", () => {
  const fixture = schema1PairedFallbackFixture;
  for (const step of ["pending", "finalization"] as const) {
    it.each(boundaries.flatMap((boundary) => (["before", "after"] as const).map((phase) => ({ boundary, phase }))))(`${step} $boundary $phase error preserves observable records and recovers with new instances`, async ({ boundary, phase }) => {
      const f = await fixture(); let activationCount = 0; let stageCount = 0; let hit = false; let cleanupCount = 0;
      f.vault.hook = (call, currentPhase) => {
        if (call.method === "mkdir" && call.path.endsWith("/workspace/books") && isJsonStagePath(call.path) && currentPhase === "before") stageCount++;
        if (call.method === "rename" && isBookStage(call) && call.next === bookPath && currentPhase === "after") activationCount++;
        if (call.method === "cleanup" && currentPhase === "after" && activationCount === stageCount) cleanupCount = stageCount;
        const selected = stageCount === (step === "pending" ? 1 : 2);
        const match = boundary === "stage-mkdir" ? call.method === "mkdir" && call.path.endsWith("/workspace/books")
          : boundary === "stage-create" ? call.method === "create" && isBookStage(call)
            : boundary === "stage-read" ? call.method === "read" && isBookStage(call)
              : boundary === "backup" ? call.method === "rename" && call.path === bookPath
                : boundary === "backup-read" ? call.method === "read" && call.path.endsWith(`/books/${bookId}.json.old`)
                  : boundary === "activation" ? call.method === "rename" && isBookStage(call) && call.next === bookPath
                    : call.method === "read" && call.path === bookPath && activationCount === (step === "pending" ? 1 : 2);
        if (!hit && selected && match && currentPhase === phase) { hit = true; return failed(); }
      };
      const result = await remove(f); expect(hit).toBe(true); expect(result.ok).toBe(false);
      const observed = readDocument(f.vault);
      if (!observed.tombstones?.length) { expect(observed.annotations).toEqual(f.document.annotations); equalBytes(f.vault.files.get(notePath), f.original); }
      else {
        expect(observed.tombstones[0].expectedEntryHash).toBe(f.hash);
        if (observed.tombstones[0].status === "pending") expect(observed.annotations).toEqual(f.document.annotations);
        else expect(observed.annotations.map((item) => item.annotationId)).toEqual([otherAnnotationId]);
      }
      await expectProtected(f);
      f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
      expect((await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).ok).toBe(true);
      expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
      await expectProtected({ ...f, notes: restarted.notes });
    });
  }

  it.each(["before", "after"] as const)("notes activation %s error leaves frozen pending identity recoverable", async (phase) => {
    const f = await fixture(); let hit = false;
    f.vault.hook = (call, currentPhase) => { if (!hit && isNoteActivation(call) && currentPhase === phase) { hit = true; return failed(); } };
    expect((await remove(f)).ok).toBe(false); expect(hit).toBe(true);
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "pending", expectedEntryHash: f.hash });
    expect(readDocument(f.vault).annotations).toEqual(f.document.annotations);
    await expectProtected(f); f.vault.hook = undefined;
    const restarted = await instances(f.vault, f.pub.publication);
    expect((await restarted.service.reconcile(bookId, ctx())).ok).toBe(true);
    expect(readDocument(f.vault).tombstones?.[0].status).toBe("finalized");
  });

  it("does not finalize through a fresh external annotation/note/tombstone identity change after notes removal", async () => {
    for (const identity of ["annotation", "note", "source", "tombstone"] as const) {
      const f = await fixture(); let changed = false;
      f.vault.hook = (call, phase) => { if (!changed && isNoteActivation(call) && phase === "after") {
        changed = true; const doc = readDocument(f.vault);
        putDocument(f.vault, identity === "annotation" ? { ...doc, annotations: doc.annotations.map((item) => item.annotationId === annotationId ? { ...item, color: "blue" } : item) }
          : identity === "note" ? { ...doc, note: { ...doc.note, path: "notes/other.md" } }
            : identity === "source" ? { ...doc, source: { path: "library/other.epub", sha256: doc.source.sha256, byteSize: doc.source.byteSize } }
              : { ...doc, tombstones: doc.tombstones!.map((item) => ({ ...item, expectedEntryHash: `sha256:${"0".repeat(64)}` })) });
      } };
      expect((await remove(f)).ok).toBe(false); expect(changed).toBe(true);
      expect(readDocument(f.vault).tombstones?.[0].status).toBe("pending");
      const observed = f.vault.files.get(bookPath)!; f.vault.hook = undefined;
      const restarted = await instances(f.vault, f.pub.publication); expect((await restarted.store.readBook(bookId, ctx())).ok).toBe(true);
      equalBytes(f.vault.files.get(bookPath), observed);
    }
  });
});

describe("actual notes-remove/readback fault boundaries within frozen deletion", () => {
  const fixture = schema1PairedFallbackFixture;
  const boundaries = ["mkdir", "backup", "backup-read", "activation", "active-read", "cleanup", "settled-read"] as const;
  it.each(boundaries.flatMap((boundary) => (["before", "after"] as const).map((phase) => ({ boundary, phase }))))("notes $boundary $phase retains actual pending JSON and observes restart state", async ({ boundary, phase }) => {
    const f = await fixture(); const identity = f.vault.fileIdentity(notePath);
    let root = ""; let activated = false; let cleaned = false; let hit = false;
    f.vault.hook = (call, currentPhase) => {
      if (call.method === "mkdir" && isJsonStagePath(call.path) && call.path.endsWith("/notes") && currentPhase === "before") root = call.path.slice(0, -6);
      if (isNoteActivation(call) && currentPhase === "after") activated = true;
      if (call.method === "cleanup" && call.path === root && currentPhase === "after") cleaned = true;
      const match = boundary === "mkdir" ? call.method === "mkdir" && call.path === `${root}/notes`
            : boundary === "backup" ? call.method === "create" && call.path === `${root}/notes/previous.md`
              : boundary === "backup-read" ? call.method === "read" && call.path === `${root}/notes/previous.md`
                : boundary === "activation" ? isNoteActivation(call)
                  : boundary === "active-read" ? activated && call.method === "read" && call.path === notePath
                    : boundary === "cleanup" ? call.method === "cleanup" && call.path === root
                      : cleaned && call.method === "read" && call.path === notePath;
      if (!hit && root && match && currentPhase === phase) { hit = true; return failed(); }
    };
    const outcome = await remove(f);
    expect(outcome).toMatchObject(boundary === "cleanup" ? { ok: true, value: { cleanupWarning: { code: "partial" } } } : { ok: false });
    expect(hit).toBe(true);
    const settled = boundary === "cleanup" || boundary === "settled-read";
    const observed = readDocument(f.vault); expect(observed.revision).toBe(settled ? 2 : 1);
    expect(observed.annotations).toEqual(settled ? f.document.annotations.filter(item => item.annotationId !== annotationId) : f.document.annotations);
    expect(observed.tombstones?.[0]).toMatchObject({ status: settled ? "finalized" : "pending", expectedEntryHash: f.hash });
    const bookBeforeRestart = f.vault.files.get(bookPath)!; const active = f.vault.files.get(notePath)!;
    expect(active).toBeDefined();
    expect(f.vault.fileIdentity(notePath)).toBe(identity);
    expect(identity).toEqual({ path: notePath, deleted: false });
    expect(f.vault.calls.some((call) => call.method === "rename" && (call.path === notePath || call.next === notePath))).toBe(false);
    expectContainsBytes(active, f.free);
    const view = await f.notes.load(bookId, ctx()); expect(view.ok).toBe(true);
    if (view.ok) expect(view.value.units.find((unit) => unit.annotationId === otherAnnotationId)).toEqual(f.other);
    equalBytes(f.vault.files.get(sourcePath), bytes("Synthetic source"));
    equalBytes(f.vault.files.get(statePath), bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));
    const artifacts = new Map(stages(f.vault).map((path) => [path, Uint8Array.from(f.vault.files.get(path)!)]));
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    equalBytes(f.vault.files.get(bookPath), bookBeforeRestart);
    for (const [path, value] of artifacts) equalBytes(f.vault.files.get(path), value);
    equalBytes(f.vault.files.get(notePath), active);
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true,
      value: { diagnostics: settled ? [] : [{ kind: "recovered-delete", annotationId }] } });
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
    expect(f.vault.fileIdentity(notePath)).toBe(identity);
    for (const [path, value] of artifacts) equalBytes(f.vault.files.get(path), value);
    await expectProtected({ ...f, notes: restarted.notes });
  });
});

async function patchRaw(vault: G3MemoryVault, id: string, hash: string, operation = "remove-unit") {
  const patched = await patchSemanticBookNoteV3(vault.files.get(notePath)!, bookId, workspaceId,
    { bookId, annotationId: id, precondition: { kind: "update", expectedEntryHash: hash }, payload: { operation } });
  if (!patched.ok) throw new Error(patched.reason);
  vault.files.set(notePath, patched.value.bytes);
}
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

// These tests distinguish actual parser rejection from structurally duplicated fake aggregates.
describe("real reconciliation projection/state/authority", () => {
  it.each(["matching", "mismatching", "unproved-formatted-quote", "missing-unit"])("recovers pending creation only with %s quotation proof", async (proof) => {
    const f = await fixture();
    const locator = realCreateIntent(f).locator;
    locator.payload.range = { unit: "utf16", start: 0, end: "Technical excerpt".length };
    locator.payload.quote = { normalization: "safe-content-utf16-v1", exact: "Technical excerpt", prefix: "", suffix: "" };
    putDocument(f.vault, { ...f.document, annotations: [{ ...f.document.annotations[0], projectionState: "pending", locator: { kind: "epub-text", ...locator.payload } }, f.document.annotations[1]] });
    await patchRaw(f.vault, annotationId, f.hash);
    if (proof !== "missing-unit") {
      const canonical = await patchSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, workspaceId, { bookId, annotationId,
        precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: proof === "mismatching" ? "Wrong quotation" : "Technical excerpt", chapterTitle: "Chapter" } });
      if (!canonical.ok) throw Error(canonical.reason);
      f.vault.files.set(notePath, proof === "unproved-formatted-quote" ? bytes(decoder.decode(canonical.value.bytes).replace("> Technical excerpt", "> **Technical excerpt**")) : canonical.value.bytes);
    }
    const beforeNote = f.vault.files.get(notePath)!; const beforeState = f.vault.files.get(statePath)!;
    const expected = proof === "matching" ? "recovered-pending" : proof === "missing-unit" ? "pending-missing-projection" : "projection-conflict";
    expect(await f.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: expected, annotationId }] } });
    const observed = readDocument(f.vault);
    expect(observed.annotations[0].projectionState).toBe(proof === "matching" ? "consistent" : "pending");
    equalBytes(f.vault.files.get(notePath), beforeNote); equalBytes(f.vault.files.get(statePath), beforeState);
    equalBytes(f.vault.files.get(sourcePath), bytes("Synthetic source"));
    const restarted = await instances(f.vault, f.pub.publication); const beforeBook = f.vault.files.get(bookPath)!; f.vault.calls.splice(0);
    expect((await restarted.service.reconcile(bookId, ctx())).ok).toBe(true);
    equalBytes(f.vault.files.get(bookPath), beforeBook); equalBytes(f.vault.files.get(notePath), beforeNote);
    expect(mutations(f.vault)).toEqual([]);
  });

  it("detaches a missing consistent unit, retains an orphan, and never recreates either projection on restart", async () => {
    const f = await fixture(); await patchRaw(f.vault, annotationId, f.hash);
    const orphanId = "33333333-1234-4234-8234-123456789abc";
    const built = await patchSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, workspaceId,
      { bookId, annotationId: orphanId, precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: "User-preserved orphan" } });
    if (!built.ok) throw new Error(built.reason); f.vault.files.set(notePath, built.value.bytes);
    const noteBefore = f.vault.files.get(notePath)!;
    expect(await f.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "detached", annotationId }, { kind: "orphan", annotationId: orphanId }] } });
    expect(readDocument(f.vault).annotations[0].projectionState).toBe("detached");
    equalBytes(f.vault.files.get(notePath), noteBefore); await expectProtected(f);
    const restarted = await instances(f.vault, f.pub.publication); const bookBefore = f.vault.files.get(bookPath)!; f.vault.calls.splice(0);
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "orphan", annotationId: orphanId }] } });
    equalBytes(f.vault.files.get(bookPath), bookBefore); equalBytes(f.vault.files.get(notePath), noteBefore); expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["missing", "schema", "resume", "unknown-field", "wrong-book", "corrupt-json"])("treats actual ReadingState %s as read-only, without manufacturing repair/conflict", async (problem) => {
    const f = await fixture(); const beforeBook = f.vault.files.get(bookPath)!;
    const state: JsonObject = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 };
    if (problem === "missing") f.vault.files.delete(statePath);
    else f.vault.files.set(statePath, problem === "corrupt-json" ? bytes("{broken") : bytes(JSON.stringify(problem === "schema" ? { ...state, schemaVersion: 99 }
      : problem === "resume" ? { ...state, resume: {} } : problem === "unknown-field" ? { ...state, unknownState: true }
        : problem === "wrong-book" ? { ...state, bookId: "foreign-book" } : state)));
    const beforeState = f.vault.files.get(statePath); f.vault.calls.splice(0);
    const result = await f.service.reconcile(bookId, ctx());
    expect(result).toMatchObject(problem === "missing" ? { ok: true, value: { diagnostics: [{ kind: "state-missing" }] } }
      : { ok: false, error: { code: "security-rejected" } });
    if (problem !== "missing") expect(f.pub.open).not.toHaveBeenCalled();
    equalBytes(f.vault.files.get(bookPath), beforeBook); equalBytes(f.vault.files.get(notePath), f.original);
    if (beforeState) equalBytes(f.vault.files.get(statePath), beforeState); else expect(f.vault.files.has(statePath)).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.service.loadReadingState(bookId, ctx())).toMatchObject({ ok: false, error: { code: problem === "missing" ? "missing" : "security-rejected" } });
    expect(await restarted.service.saveReadingState(bookId, statePatch(f.document), ctx())).toMatchObject({ ok: false, error: { code: problem === "missing" ? "missing" : "security-rejected" } });
    equalBytes(f.vault.files.get(bookPath), beforeBook); expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["higher-schema", "missing-to-valid", "valid-revision-change"])("revalidates a read-only State %s edit made during Publication awaits without invented conflicts", async (problem) => {
    const f = await fixture(); if (problem === "missing-to-valid") f.vault.files.delete(statePath);
    const beforeBook = f.vault.files.get(bookPath)!;
    const state = bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: problem === "higher-schema" ? 99 : 1,
      bookId, revision: 100, portableView: { readingMode: "paged" }, lastOpenedAt: later }));
    const open = f.pub.open.getMockImplementation()!;
    f.pub.open.mockImplementationOnce(async (source, context, options) => { const result = await open(source, context, options); f.vault.files.set(statePath, state); return result; });
    expect(await f.service.reconcile(bookId, ctx())).toMatchObject(problem === "higher-schema" ? { ok: false, error: { code: "security-rejected" } } : { ok: true, value: { diagnostics: [] } });
    expect(f.pub.close).toHaveBeenCalledTimes(1); equalBytes(f.vault.files.get(statePath), state); equalBytes(f.vault.files.get(bookPath), beforeBook);
    equalBytes(f.vault.files.get(notePath), f.original); expect(mutations(f.vault)).toEqual([]);
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.service.loadReadingState(bookId, ctx())).toMatchObject(problem === "higher-schema" ? { ok: false, error: { code: "security-rejected" } }
      : { ok: true, value: { revision: 100, portableView: { readingMode: "paged" }, lastOpenedAt: later } });
    equalBytes(f.vault.files.get(statePath), state); expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["duplicate", "ambiguous-boundary", "unknown-frontmatter"])("keeps actual %s Markdown as parser-paused errors, not guessed duplicate reports", async (problem) => {
    const f = await fixture(); pending(f.vault, f.hash);
    const originalText = decoder.decode(f.original);
    const raw = bytes(problem === "duplicate" ? originalText + originalText.slice(originalText.indexOf("<!--"))
      : problem === "ambiguous-boundary" ? originalText.replace(`annotation:end annotationId="${annotationId}"`, `annotation:end annotationId="${otherAnnotationId}"`)
        : originalText.replace("schemaVersion: 1", "schemaVersion: 99"));
    f.vault.files.set(notePath, raw); const bookBefore = f.vault.files.get(bookPath)!;
    const parsed = await parseSemanticBookNoteV3(raw, bookId, workspaceId); expect(parsed.ok).toBe(false);
    const result = await f.service.reconcile(bookId, ctx()); expect(result.ok).toBe(false);
    if (!parsed.ok && !result.ok) expect(result.error.code).toBe(parsed.code === "conflict" ? "conflict" : "security-rejected");
    equalBytes(f.vault.files.get(bookPath), bookBefore); equalBytes(f.vault.files.get(notePath), raw); expect(mutations(f.vault)).toEqual([]);
    const restarted = await instances(f.vault, f.pub.publication);
    expect((await restarted.service.reconcile(bookId, ctx())).ok).toBe(false);
    equalBytes(f.vault.files.get(bookPath), bookBefore); equalBytes(f.vault.files.get(notePath), raw); expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["corrupt-book", "higher-book-schema", "duplicate-owner", "foreign-marker", "higher-marker-schema"])("preserves actual authority bytes and pauses %s", async (problem) => {
    const f = await fixture();
    if (problem === "corrupt-book") f.vault.files.set(bookPath, bytes("{corrupt"));
    if (problem === "higher-book-schema") f.vault.files.set(bookPath, bytes(JSON.stringify({ ...f.document, schemaVersion: 99 })));
    if (problem === "duplicate-owner") {
      const owner = structuredClone(f.document); owner.bookId = "22345678-1234-4234-8234-123456789abc";
      const [wrongOwner] = await bookNoteOwnershipFiles(workspaceId, owner.bookId, owner.note.path);
      f.vault.files.set(`${V3_ROOT}/${wrongOwner.path}`, wrongOwner.bytes);
    }
    if (problem === "foreign-marker" || problem === "higher-marker-schema") {
      const marker: JsonObject = JSON.parse(decoder.decode(f.vault.files.get(V3_MARKER)!));
      f.vault.files.set(V3_MARKER, bytes(JSON.stringify(problem === "foreign-marker" ? { ...marker, workspaceId: "foreign-workspace" } : { ...marker, schemaVersion: 99 })));
    }
    const snapshot = new Map([...f.vault.files].map(([path, value]) => [path, Uint8Array.from(value)]));
    expect((await remove(f)).ok).toBe(false); expect((await f.service.reconcile(bookId, ctx())).ok).toBe(false);
    for (const [path, value] of snapshot) equalBytes(f.vault.files.get(path), value);
    expect(mutations(f.vault)).toEqual([]);
    const store = new V3WorkspaceStore(f.vault, () => undefined);
    const initialized = await store.validateOrInitialize({ ...ctx(), bookId: undefined });
    if (problem === "higher-marker-schema") expect(initialized).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    else {
      expect(initialized.ok).toBe(true);
      const notes = createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: store });
      const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: f.pub.publication, now: () => later });
      expect((await service.reconcile(bookId, ctx())).ok).toBe(false);
    }
    for (const [path, value] of snapshot) equalBytes(f.vault.files.get(path), value);
    expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["initial-load", "after-notes-remove"])("preserves fresh unrelated JSON edits at %s and retains unknown read-only fields", async (window) => {
    const f = await schema1PairedFallbackFixture(); let changed = false;
    f.vault.hook = (call, phase) => {
      const trigger = window === "initial-load" ? call.method === "read" && call.path === notePath && phase === "after"
        : isNoteActivation(call) && phase === "after";
      if (!changed && trigger) {
        changed = true; const doc = readDocument(f.vault);
        putDocument(f.vault, { ...doc, revision: doc.revision + 1, metadata: { ...doc.metadata, title: "External title" },
          annotations: doc.annotations.map((item) => item.annotationId === otherAnnotationId ? { ...item, color: "blue" } : item),
          libraryMetadata: { tags: ["external"] }, futureReadOnly: { opaque: "preserve" } });
      }
    };
    expect(await remove(f)).toMatchObject({ ok: true, value: { revision: 3 } }); expect(changed).toBe(true);
    const observed = readDocument(f.vault);
    expect(observed.metadata.title).toBe("External title"); expect(observed.libraryMetadata).toEqual({ tags: ["external"] });
    expect(observed.futureReadOnly).toEqual({ opaque: "preserve" }); expect(observed.annotations[0].color).toBe("blue");
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: observed });
    await expectProtected({ ...f, notes: restarted.notes });
  });
});

describe("moved BookDocument backup/candidate/restore observable windows", () => {
  const fixture = schema1PairedFallbackFixture;
  it.each(["target", "other-color", "source", "note", "tombstone", "unknown-readonly"])("preserves a same-revision external %s edit after pending staging", async (field) => {
    const f = await fixture(); let changed = false; let external: Uint8Array | undefined;
    f.vault.hook = (call, phase) => { if (!changed && call.method === "create" && isBookStage(call) && phase === "after") {
      changed = true; const doc = readDocument(f.vault);
      if (field === "target" || field === "other-color") doc.annotations = doc.annotations.map((item) => item.annotationId === (field === "target" ? annotationId : otherAnnotationId) ? { ...item, color: "blue" } : item);
      if (field === "source") doc.source.path = "library/external.epub";
      if (field === "note") doc.note.path = "notes/external.md";
      if (field === "tombstone") doc.tombstones = [{ annotationId, status: "pending", expectedEntryHash: `sha256:${"0".repeat(64)}`, createdAt: timestamp }];
      external = bytes(JSON.stringify(field === "unknown-readonly" ? { ...doc, futureReadOnly: { value: "external" } } : doc));
      f.vault.files.set(bookPath, external);
    } };
    expect((await remove(f)).ok).toBe(false); expect(changed).toBe(true);
    equalBytes(f.vault.files.get(bookPath), external!); equalBytes(f.vault.files.get(notePath), f.original);
    equalBytes(f.vault.files.get(sourcePath), bytes("Synthetic source"));
    expect(f.vault.calls.some((call) => call.method === "rename" && call.path === bookPath)).toBe(false);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication); const observed = await restarted.store.readBook(bookId, ctx());
    expect(observed.ok).toBe(true); equalBytes(f.vault.files.get(bookPath), external!); equalBytes(f.vault.files.get(notePath), f.original);
  });

  it.each(["target", "other-color", "source", "note", "tombstone", "unknown-readonly"])("does not finalize over an external %s edit during final JSON staging", async (field) => {
    const f = await fixture(); let stagesCreated = 0; let external: Uint8Array | undefined;
    f.vault.hook = (call, phase) => {
      if (call.method === "create" && isBookStage(call) && phase === "before") stagesCreated++;
      if (!external && stagesCreated === 2 && call.method === "create" && isBookStage(call) && phase === "after") {
        const doc = readDocument(f.vault);
        if (field === "target" || field === "other-color") doc.annotations = doc.annotations.map((item) => item.annotationId === (field === "target" ? annotationId : otherAnnotationId) ? { ...item, color: "blue" } : item);
        if (field === "source") doc.source.path = "library/external.epub";
        if (field === "note") doc.note.path = "notes/external.md";
        if (field === "tombstone") doc.tombstones = doc.tombstones!.map((item) => ({ ...item, expectedEntryHash: `sha256:${"0".repeat(64)}` }));
        external = bytes(JSON.stringify(field === "unknown-readonly" ? { ...doc, futureReadOnly: { value: "external" } } : doc));
        f.vault.files.set(bookPath, external);
      }
    };
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "partial" } }); expect(external).toBeDefined();
    equalBytes(f.vault.files.get(bookPath), external!); expect(readDocument(f.vault).tombstones?.[0].status).toBe("pending");
    expect(readDocument(f.vault).annotations.some((item) => item.annotationId === annotationId)).toBe(true);
    const noteBeforeRestart = f.vault.files.get(notePath)!;
    const parsed = await parseSemanticBookNoteV3(noteBeforeRestart, bookId, workspaceId); expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.units.some((unit) => unit.annotationId === annotationId)).toBe(false);
    expectContainsBytes(noteBeforeRestart, f.free);
    const artifacts = new Map(stages(f.vault).map((path) => [path, Uint8Array.from(f.vault.files.get(path)!)]));
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect((await restarted.store.readBook(bookId, ctx())).ok).toBe(true); equalBytes(f.vault.files.get(bookPath), external!); equalBytes(f.vault.files.get(notePath), noteBeforeRestart);
    if (field === "other-color" || field === "unknown-readonly") {
      expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "recovered-delete", annotationId }] } });
      expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
      if (field === "other-color") expect(readDocument(f.vault).annotations[0].color).toBe("blue");
      else expect(readDocument(f.vault).futureReadOnly).toEqual({ value: "external" });
      equalBytes(f.vault.files.get(notePath), noteBeforeRestart);
      expect(mutations(f.vault).some((call) => call.path === notePath || call.next === notePath)).toBe(false);
    }
    for (const [path, value] of artifacts) equalBytes(f.vault.files.get(path), value);
    equalBytes(f.vault.files.get(sourcePath), bytes("Synthetic source"));
    equalBytes(f.vault.files.get(statePath), bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 })));
  });

  it("a newly computed changed-unit hash cannot replace a persisted pending deletion hash on retry/reconcile", async () => {
    const f = await fixture(); pending(f.vault, f.hash);
    const changed = bytes(decoder.decode(f.original).replace("Independently edited quote", "Changed after pending"));
    f.vault.files.set(notePath, changed);
    const loaded = await f.notes.load(bookId, ctx()); if (!loaded.ok) throw new Error(JSON.stringify(loaded));
    const newHash = loaded.value.units.find((unit) => unit.annotationId === annotationId)!.entryHash; expect(newHash).not.toBe(f.hash);
    const beforeBook = f.vault.files.get(bookPath)!; f.vault.calls.splice(0);
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.service.apply(readerDataCommandForIntent(deleteIntent(newHash)), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: "delete-conflict", annotationId }] } });
    equalBytes(f.vault.files.get(bookPath), beforeBook); equalBytes(f.vault.files.get(notePath), changed); expect(mutations(f.vault)).toEqual([]);
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "pending", expectedEntryHash: f.hash });
  });

  it.each(["after-stage", "after-backup", "before-cleanup"])("rejects foreign workspace scope observed %s without deleting any user bytes", async (window) => {
    const f = await fixture(); const foreignMarker = bytes(JSON.stringify({ ...JSON.parse(decoder.decode(f.vault.files.get(V3_MARKER)!)), workspaceId: "foreign-workspace" }));
    let hit = false; let noteAtScopeChange: Uint8Array | undefined;
    f.vault.hook = (call, phase) => {
      const trigger = window === "after-stage" ? call.method === "create" && isBookStage(call) && phase === "after"
        : window === "after-backup" ? call.method === "rename" && call.path === bookPath && phase === "after"
          : call.method === "list" && isJsonStagePath(call.path) && phase === "before";
      if (!hit && trigger) { hit = true; noteAtScopeChange = Uint8Array.from(f.vault.files.get(notePath)!); f.vault.files.set(V3_MARKER, foreignMarker); }
    };
    expect((await remove(f)).ok).toBe(false); expect(hit).toBe(true);
    equalBytes(f.vault.files.get(V3_MARKER), foreignMarker); equalBytes(f.vault.files.get(notePath), noteAtScopeChange!);
    expect(f.vault.calls.some((call) => call.method === "cleanup")).toBe(false);
    if (window === "after-backup") {
      expect(f.vault.files.has(bookPath)).toBe(false);
      const backup = stages(f.vault).find((path) => path.endsWith(".old")); equalBytes(f.vault.files.get(backup!), bytes(JSON.stringify(f.document)));
    } else {
      expect(readDocument(f.vault).revision).toBe(window === "after-stage" ? 0 : 2);
      if (window === "before-cleanup") expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
    }
    const snapshot = new Map([...f.vault.files].map(([path, value]) => [path, Uint8Array.from(value)]));
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect((await restarted.service.reconcile(bookId, ctx())).ok).toBe(false);
    for (const [path, value] of snapshot) equalBytes(f.vault.files.get(path), value); expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["before", "after"] as const)("independently restores the previous bytes on a moved-backup read %s error", async (phase) => {
    const f = await fixture(); const beforeBook = f.vault.files.get(bookPath)!; let hit = false;
    f.vault.hook = (call, currentPhase) => { if (!hit && call.method === "read" && call.path.endsWith(`/books/${bookId}.json.old`) && phase === currentPhase) { hit = true; return failed(); } };
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "partial" } }); expect(hit).toBe(true);
    equalBytes(f.vault.files.get(bookPath), beforeBook); equalBytes(f.vault.files.get(notePath), f.original);
    expect(stages(f.vault).some((path) => isBookStage({ method: "read", path, context: ctx() }))).toBe(true);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 0 } });
    expect((await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).ok).toBe(true);
    expect(readDocument(f.vault).tombstones?.[0].status).toBe("finalized"); await expectProtected({ ...f, notes: restarted.notes });
  });

  it("refuses a candidate edited after initial staging readback and restores only proved previous bytes", async () => {
    const f = await fixture(); const beforeBook = f.vault.files.get(bookPath)!; const user = bytes("User-owned staged replacement"); let editedPath = "";
    f.vault.hook = (call, phase) => { if (!editedPath && call.method === "rename" && call.path === bookPath && phase === "after") {
      editedPath = call.next!.slice(0, -4); f.vault.files.set(editedPath, user);
    } };
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "partial" } });
    equalBytes(f.vault.files.get(bookPath), beforeBook); equalBytes(f.vault.files.get(editedPath), user); equalBytes(f.vault.files.get(notePath), f.original);
    expect(f.vault.calls.some((call) => call.method === "rename" && isBookStage(call) && call.next === bookPath)).toBe(false);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 0 } }); equalBytes(f.vault.files.get(editedPath), user);
  });

  it.each(["before", "after"] as const)("retains recovery evidence on backup restoration %s mutation-error, with no restart journal promotion", async (phase) => {
    const f = await fixture(); const beforeBook = f.vault.files.get(bookPath)!; let failedActivation = false; let failedRestore = false; let backup = "";
    f.vault.hook = (call, currentPhase) => {
      if (!failedActivation && call.method === "rename" && isBookStage(call) && call.next === bookPath && currentPhase === "before") { failedActivation = true; return failed(); }
      if (!failedRestore && failedActivation && call.method === "rename" && call.path.endsWith(".json.old") && call.next === bookPath && phase === currentPhase) { failedRestore = true; backup = call.path; return failed(); }
    };
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "partial" } }); expect(failedRestore).toBe(true);
    equalBytes(f.vault.files.get(notePath), f.original);
    if (phase === "before") { expect(f.vault.files.has(bookPath)).toBe(false); equalBytes(f.vault.files.get(backup), beforeBook); }
    else { equalBytes(f.vault.files.get(bookPath), beforeBook); expect(f.vault.files.has(backup)).toBe(false); }
    const artifactSnapshot = new Map(stages(f.vault).map((path) => [path, Uint8Array.from(f.vault.files.get(path)!)]));
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication); f.vault.calls.splice(0);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject(phase === "before"
      ? { ok: false, error: { code: "partial", cause: { kind: "json-replacement-interrupted" } } } : { ok: true, value: { revision: 0 } });
    for (const [path, value] of artifactSnapshot) equalBytes(f.vault.files.get(path), value);
    expect(mutations(f.vault)).toEqual([]);
    if (phase === "before") {
      expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: false, error: { code: "partial",
        cause: { kind: "json-replacement-interrupted" } } });
      equalBytes(f.vault.files.get(backup), beforeBook); expect(mutations(f.vault)).toEqual([]);
    } else expect((await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).ok).toBe(true);
  });

  it("does not promote unknown backup bytes after a rename that mutated then reported an error", async () => {
    const f = await fixture(); const unknown = bytes("Foreign retained artifact, not a recovery journal"); let backup = "";
    f.vault.hook = (call, phase) => { if (!backup && call.method === "rename" && call.path === bookPath && phase === "after") {
      backup = call.next!; f.vault.files.set(backup, unknown); return failed();
    } };
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: "partial" } }); expect(f.vault.files.has(bookPath)).toBe(false);
    equalBytes(f.vault.files.get(backup), unknown); equalBytes(f.vault.files.get(notePath), f.original);
    expect(f.vault.calls.some((call) => call.method === "rename" && call.path === backup)).toBe(false);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: false, error: { code: "partial",
      cause: { kind: "json-replacement-interrupted" } } });
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: false, error: { code: "partial",
      cause: { kind: "json-replacement-interrupted" } } });
    equalBytes(f.vault.files.get(backup), unknown); equalBytes(f.vault.files.get(notePath), f.original);
  });

  it("retains a changed backup observed before cleanup instead of trashing external artifact bytes", async () => {
    const f = await fixture(); const user = bytes("Externally replaced backup"); let backup = ""; let changed = false;
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && call.path === bookPath && phase === "after") backup = call.next!;
      if (!changed && call.method === "list" && isJsonStagePath(call.path) && phase === "before") { changed = true; f.vault.files.set(backup, user); }
    };
    expect(await remove(f)).toMatchObject({ ok: true, value: { kind: "annotation-removed", cleanupWarning: { code: "partial" } } }); expect(changed).toBe(true);
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: f.hash });
    equalBytes(f.vault.files.get(backup), user); await expectProtected(f);
    expect(f.vault.calls.some(call => call.method === "cleanup" && call.path === artifactRootForPath(backup))).toBe(false);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 2 } }); equalBytes(f.vault.files.get(backup), user);
  });

  it.each(["before", "after"] as const)("does not undo observed foreign active bytes after an activation %s error", async (phase) => {
    const f = await fixture(); const foreign = bytes(JSON.stringify({ ...f.document, revision: 7, metadata: { ...f.document.metadata, title: "Foreign active" } })); let hit = false;
    f.vault.hook = (call, currentPhase) => { if (!hit && call.method === "rename" && isBookStage(call) && call.next === bookPath && currentPhase === phase) {
      hit = true; f.vault.files.set(bookPath, foreign); return failed();
    } };
    expect((await remove(f)).ok).toBe(false); expect(hit).toBe(true); equalBytes(f.vault.files.get(bookPath), foreign);
    expect(stages(f.vault).some((path) => path.endsWith(".old"))).toBe(true);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 7, metadata: { title: "Foreign active" } } });
    equalBytes(f.vault.files.get(bookPath), foreign); equalBytes(f.vault.files.get(notePath), f.original);
  });
});

describe("real-port cancellation and shared service queue", () => {
  it.each(["book-stage", "book-backup", "book-activation", "notes-activation"].flatMap((boundary) => (["before", "after"] as const).map((phase) => ({ boundary, phase }))))("native $boundary $phase throw retains actual bytes and does not poison the same service tail", async ({ boundary, phase }) => {
    const f = await schema1PairedFallbackFixture(); let hit = false;
    f.vault.hook = (call, currentPhase) => {
      const trigger = boundary === "book-stage" ? call.method === "create" && isBookStage(call)
        : boundary === "book-backup" ? call.method === "rename" && call.path === bookPath
          : boundary === "book-activation" ? call.method === "rename" && isBookStage(call) && call.next === bookPath
            : isNoteActivation(call);
      if (!hit && trigger && currentPhase === phase) { hit = true; throw new Error("native mutation boundary threw"); }
    };
    expect(await remove(f)).toMatchObject({ ok: false, error: { code: boundary === "book-stage" ? "failed" : "partial" } }); expect(hit).toBe(true);
    const observed = readDocument(f.vault);
    if (observed.tombstones?.length) {
      expect(observed.tombstones[0]).toMatchObject({ status: "pending", expectedEntryHash: f.hash }); expect(observed.annotations).toEqual(f.document.annotations);
    } else expect(observed).toEqual(f.document);
    await expectProtected(f); f.vault.hook = undefined;
    expect(await remove(f)).toMatchObject({ ok: true, value: { revision: 2 } });
    const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 2, tombstones: [{ status: "finalized", expectedEntryHash: f.hash }] } });
    await expectProtected({ ...f, notes: restarted.notes });
  });

  it.each(["stage", "backup", "pending-active", "notes-active", "finalization-active"])("reports actual persisted deletion state after cancellation at %s", async (boundary) => {
    const f = await schema1PairedFallbackFixture(); const controller = new AbortController(); let hit = false; let bookActivations = 0;
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") bookActivations++;
      const trigger = boundary === "stage" ? call.method === "create" && isBookStage(call) && phase === "after"
        : boundary === "backup" ? call.method === "rename" && call.path === bookPath && phase === "after"
          : boundary === "notes-active" ? isNoteActivation(call) && phase === "after"
            : call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after" && bookActivations === (boundary === "pending-active" ? 1 : 2);
      if (!hit && trigger) { hit = true; controller.abort(); }
    };
    const result = await remove(f, false, ctx(controller)); expect(hit).toBe(true);
    if (boundary === "stage" || boundary === "backup") {
      expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } }); expect(readDocument(f.vault)).toEqual(f.document); equalBytes(f.vault.files.get(notePath), f.original);
    } else if (boundary === "pending-active") {
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } }); expect(readDocument(f.vault).tombstones?.[0].status).toBe("pending");
      expect(readDocument(f.vault).annotations).toEqual(f.document.annotations); equalBytes(f.vault.files.get(notePath), f.original);
    } else {
      expect(result).toMatchObject({ ok: true, value: { kind: "annotation-removed", revision: 2 } }); expect(readDocument(f.vault).tombstones?.[0].status).toBe("finalized");
    }
    await expectProtected(f); f.vault.hook = undefined;
    const restarted = await instances(f.vault, f.pub.publication);
    expect((await restarted.service.apply(readerDataCommandForIntent(deleteIntent(f.hash)), ctx())).ok).toBe(true);
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "finalized", expectedEntryHash: f.hash }); await expectProtected({ ...f, notes: restarted.notes });
  });

  it("verifies committed color despite cancellation/view-context reuse after active rename", async () => {
    const f = await fixture(); const controller = new AbortController(); const input = ctx(controller); let hit = false;
    f.vault.hook = (call, phase) => { if (!hit && call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") {
      hit = true; controller.abort(); input.generation = 99; input.operationId = "reused-view";
    } };
    expect(await f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId, expectedRevision: 0, color: "green" }), input))
      .toMatchObject({ ok: true, operationId: "batch4", value: { kind: "color-updated", revision: 1 } });
    expect(readDocument(f.vault).annotations[0].color).toBe("green"); equalBytes(f.vault.files.get(notePath), f.original);
    expect(f.vault.calls.some((call) => call.context.operationId === "reused-view")).toBe(false);
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 1 } }); await expectProtected({ ...f, notes: restarted.notes });
  });

  it("holds one book queue through real notes readback, captures DTO/context, and permits a different book concurrently", async () => {
    const f = await fixture(); const otherBookId = "22345678-1234-4234-8234-123456789abc";
    const otherDocument = structuredClone(f.document); otherDocument.bookId = otherBookId; otherDocument.note.path = "notes/other-book.md";
    const otherSource = bytes("Other synthetic source"); otherDocument.source.path = "library/other.epub";
    otherDocument.source.sha256 = await sha(otherSource); otherDocument.source.byteSize = otherSource.length;
    for (const file of await bookNoteOwnershipFiles(workspaceId, otherDocument.bookId, otherDocument.note.path)) f.vault.files.set(`${V3_ROOT}/${file.path}`, file.bytes);
    f.vault.files.set(`${V3_ROOT}/library/other.epub`, otherSource);
    f.vault.files.set(`${V3_ROOT}/workspace/books/${otherBookId}.json`, bytes(JSON.stringify(otherDocument)));
    f.vault.files.set(`${V3_ROOT}/workspace/states/${otherBookId}.json`, bytes(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: otherBookId, revision: 0 })));
    const otherContext = { ...ctx(), bookId: otherBookId };
    const otherNote = await patchSemanticBookNoteV3(bytes(`---\nkind: ob-ebook-markdown-book-note\nschemaVersion: 1\nbookId: ${otherBookId}\n---\n`), otherBookId, workspaceId,
      { bookId: otherBookId, annotationId, precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: "Technical excerpt" } });
    if (!otherNote.ok) throw new Error(otherNote.reason);
    f.vault.files.set(`${V3_ROOT}/notes/other-book.md`, otherNote.value.bytes);
    const gate = barrier(); let activated = false; let blocked = false;
    f.vault.hook = async (call, phase) => {
      if (isNoteActivation(call) && phase === "after") activated = true;
      if (!blocked && activated && call.method === "read" && call.path === notePath && phase === "before") { blocked = true; await gate.promise; }
    };
    const draft = readerDataCommandForIntent({ kind: "edit-note", bookId, annotationId, expectedEntryHash: f.hash, userMarkdown: "Captured draft" });
    const contextInput = { ...ctx(), operationId: "original-view", generation: 4 };
    const first = f.service.apply(draft, contextInput); Object.assign(draft.payload, { userMarkdown: "Mutated draft" });
    contextInput.operationId = "reused-view"; contextInput.generation = 99;
    await vi.waitFor(() => expect(blocked).toBe(true));
    const current = await f.notes.load(bookId, ctx()); if (!current.ok) throw new Error(JSON.stringify(current));
    const newHash = current.value.units.find((unit) => unit.annotationId === annotationId)!.entryHash;
    const color = readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: otherAnnotationId, expectedRevision: 0, color: "green" });
    const second = f.service.apply(color, ctx()); Object.assign(color.payload, { color: "pink", expectedRevision: 999 });
    const state = f.service.saveReadingState(bookId, statePatch(f.document), ctx());
    const reconcile = f.service.reconcile(bookId, ctx());
    const deletion = f.service.apply(readerDataCommandForIntent(deleteIntent(newHash, true)), ctx());
    const cancelledController = new AbortController(); const cancelled = f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: otherAnnotationId, expectedRevision: 3, color: "blue" }), ctx(cancelledController));
    cancelledController.abort();
    let settled = 0; void state.then(() => { settled++; }); void reconcile.then(() => { settled++; });
    expect(f.pub.open).not.toHaveBeenCalled(); expect(f.vault.calls.some((call) => call.method === "rename" && call.path === bookPath)).toBe(false);
    expect(await f.service.apply(readerDataCommandForIntent({ kind: "edit-note", bookId: otherBookId, annotationId,
      expectedEntryHash: otherNote.value.receipt.entryHash!, userMarkdown: "Other book progresses" }), otherContext)).toMatchObject({ ok: true, value: { kind: "note-updated" } });
    expect(settled).toBe(0);
    gate.release();
    expect(await first).toMatchObject({ ok: true, operationId: "original-view", value: { kind: "note-updated" } });
    expect(await second).toMatchObject({ ok: true, value: { kind: "color-updated", color: "green", revision: 1 } });
    expect(await state).toMatchObject({ ok: true, value: { revision: 1, resume: { updatedAt: later } } }); expect(await reconcile).toMatchObject({ ok: true, value: { diagnostics: [] } });
    expect(await deletion).toMatchObject({ ok: true, value: { revision: 3 } }); expect(await cancelled).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(readDocument(f.vault).annotations[0].color).toBe("green");
    expect(f.vault.calls.some((call) => call.context.operationId === "reused-view")).toBe(false);
    expect(await f.store.readState(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 1, resume: { updatedAt: later } } });
    equalBytes(f.vault.files.get(sourcePath), bytes("Synthetic source"));
    f.vault.hook = undefined; const restarted = await instances(f.vault, f.pub.publication);
    expect(await restarted.store.readBook(bookId, ctx())).toMatchObject({ ok: true, value: { revision: 3, tombstones: [{ status: "finalized", expectedEntryHash: newHash }] } });
    expect(await restarted.notes.load(otherBookId, otherContext)).toMatchObject({ ok: true, value: { units: [expect.objectContaining({ noteMarkdown: "Other book progresses" })] } });
    expect(await restarted.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: otherAnnotationId, expectedRevision: 3, color: "blue" }), ctx())).toMatchObject({ ok: true, value: { revision: 4 } });
  });
});

async function syntheticEpub() {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("OEBPS/content.opf", '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">batch4</dc:identifier><dc:title>Synthetic</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-10-02T00:00:00Z</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>');
  zip.file("OEBPS/chapter.xhtml", '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Synthetic</title></head><body><p>Batch four synthetic content.</p></body></html>');
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

describe("ReadingState actual EPUB save and restore", () => {
  it.each(["text-range", "text-point", "image-point", "syntactic-only-fake"])("restores %s through the real Publication router without a resume-time digest", async (mode) => {
    let source = await syntheticEpub();
    if (mode === "image-point") {
      const zip = await JSZip.loadAsync(source);
      zip.file("OEBPS/chapter.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Image</title></head><body><p><img src="images/pixel.png" alt="not locator text"/></p></body></html>');
      zip.file("OEBPS/images/pixel.png", Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9sG88AAAAASUVORK5CYII="), (character) => character.charCodeAt(0)));
      const opf = await zip.file("OEBPS/content.opf")!.async("string");
      zip.file("OEBPS/content.opf", opf.replace("</manifest>", '<item id="image" href="images/pixel.png" media-type="image/png"/></manifest>'));
      source = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
    }
    const f = await fixture(undefined, source);
    const routed = createPublicationService("publication", { adapters: [new EpubPublicationAdapter(f.vault)] });
    if (!routed.ok) throw new Error(JSON.stringify(routed));
    const ports = await instances(f.vault, routed.value);
    const session = new V3ReaderSession({ publicationService: routed.value, readerDataService: ports.service });
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const opened = await session.load(bookId, ctx()); if (!opened.ok) throw new Error(JSON.stringify(opened));
      const section = opened.value.publication.content!()[0]; const root = document.createElement("div");
      const render = (node: PublicationContentNode): Node => {
        if (node.kind === "text") return document.createTextNode(node.text);
        const element = document.createElement(node.kind === "image" ? "img" : node.tag);
        if (node.kind === "element") for (const child of node.children) element.appendChild(render(child));
        return element;
      };
      for (const node of section.nodes) root.appendChild(render(node));
      const map = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
      const locator = mode === "image-point" ? { ...resumeLocator(), payload: { ...resumeLocator().payload, href: section.sourceHref } }
        : captureEpubTextLocatorAt(map, mode === "text-point" ? map.text.length : 0, mode === "text-point" ? map.text.length : 5, "resume")!;
      expect(locator).not.toBeNull();
      if (mode === "syntactic-only-fake") locator.payload.quote.exact = "wrong";
      else expect(await session.captureLocator({ format: "epub", payload: {
        sourceId: bookId, generation: session.currentGeneration, purpose: "resume", ...locator.payload,
      } }, ctx())).toMatchObject({ ok: true, value: locator });
      const before = new Map([bookPath, notePath, sourcePath].map((path) => [path, f.vault.files.get(path)!.slice()]));
      expect(session.markReadingStateDirty({ payload: { expectedRevision: 0, expectedSource: f.document.source, reason: "return", resume: { locator, progress: 0.75 } } }, ctx())).toMatchObject({ ok: true });
      expect(await session.flushReadingState(ctx())).toMatchObject({ ok: true, value: { revision: 1 } });
      expect(await session.dispose(ctx())).toMatchObject({ ok: true });
      const restarted = await instances(f.vault, routed.value);
      const next = new V3ReaderSession({ publicationService: routed.value, readerDataService: restarted.service });
      digest.mockClear();
      expect((await next.load(bookId, ctx())).ok).toBe(true);
      expect(digest).toHaveBeenCalledWith("SHA-256", source);
      // Opening establishes source provenance; resolving the already-open handle must not rehash or reread it.
      digest.mockClear(); f.vault.calls.splice(0);
      const restored = await next.restoreReadingState(ctx(), { layoutReady: true });
      expect(restored).toMatchObject({ ok: true, value: { kind: "resolved-resume", resolution: {
        status: mode === "image-point" ? "approximate" : mode === "syntactic-only-fake" ? "missing" : "exact",
        ...(mode === "image-point" ? { reason: "image-only-chapter-resume", payload: { scope: "chapter" } } : {}),
      } } });
      expect(digest).not.toHaveBeenCalled();
      expect(f.vault.calls.some((call) => call.path === sourcePath || call.path === notePath)).toBe(false);
      expect(mutations(f.vault)).toEqual([]); for (const [path, value] of before) equalBytes(f.vault.files.get(path), value);
      await next.dispose(ctx());
    } finally { digest.mockRestore(); }
  });
});

describe("explicit reconcile Publication source integrity", () => {
  it.each(["exists-before", "exists-after", "read-before", "read-after", "deleted-between-exists-and-read"])("keeps actual Publication %s failures distinct from proved absence", async (boundary) => {
    const f = await fixture(undefined, await syntheticEpub());
    const routed = createPublicationService("publication", { adapters: [new EpubPublicationAdapter(f.vault)] });
    if (!routed.ok) throw new Error(JSON.stringify(routed));
    const ports = await instances(f.vault, routed.value); const bookBefore = f.vault.files.get(bookPath)!; const stateBefore = f.vault.files.get(statePath)!;
    const injected = failed(); let hit = false; let deleted = false;
    f.vault.hook = (call, phase) => {
      if (boundary === "deleted-between-exists-and-read" && call.method === "exists" && call.path === sourcePath && phase === "after") { deleted = true; f.vault.files.delete(sourcePath); }
      const match = boundary.startsWith("exists") ? call.method === "exists" && call.path === sourcePath && phase === (boundary.endsWith("before") ? "before" : "after")
        : call.method === "read" && call.path === sourcePath && phase === (boundary.endsWith("after") ? "after" : "before");
      if (!hit && match) { hit = true; return injected; }
    };
    expect(await ports.service.reconcile(bookId, ctx())).toMatchObject({ ok: false, error: { code: "failed" } }); expect(hit).toBe(true);
    equalBytes(f.vault.files.get(bookPath), bookBefore); equalBytes(f.vault.files.get(notePath), f.original); equalBytes(f.vault.files.get(statePath), stateBefore);
    expect(mutations(f.vault)).toEqual([]); f.vault.hook = undefined;
    const restarted = await instances(f.vault, routed.value);
    expect(await restarted.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: deleted ? [{ kind: "source-missing" }] : [] } });
    equalBytes(f.vault.files.get(bookPath), bookBefore); equalBytes(f.vault.files.get(notePath), f.original); equalBytes(f.vault.files.get(statePath), stateBefore);
    expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["missing", "changed"])("source-%s leaves pending deletion and creation records untouched, including SHA/locator", async (problem) => {
    const f = await fixture(undefined, await syntheticEpub()); pending(f.vault, f.hash);
    const document = readDocument(f.vault); document.annotations = document.annotations.map((item) => item.annotationId === otherAnnotationId ? { ...item, projectionState: "pending" } : item);
    putDocument(f.vault, document);
    f.vault.files.set(notePath, bytes(decoder.decode(f.original).replace("Other quotation", "Technical excerpt")));
    const bookBefore = f.vault.files.get(bookPath)!; const noteBefore = f.vault.files.get(notePath)!;
    if (problem === "missing") f.vault.files.delete(sourcePath); else f.vault.files.set(sourcePath, bytes("Changed EPUB bytes"));
    const routed = createPublicationService("publication", { adapters: [new EpubPublicationAdapter(f.vault)] });
    if (!routed.ok) throw new Error(JSON.stringify(routed));
    const ports = await instances(f.vault, routed.value); f.vault.calls.splice(0);
    expect(await ports.service.reconcile(bookId, ctx())).toMatchObject({ ok: true, value: { diagnostics: [{ kind: problem === "missing" ? "source-missing" : "source-changed" }] } });
    equalBytes(f.vault.files.get(bookPath), bookBefore); equalBytes(f.vault.files.get(notePath), noteBefore); expect(mutations(f.vault)).toEqual([]);
    const restarted = await instances(f.vault, routed.value);
    expect((await restarted.service.reconcile(bookId, ctx())).ok).toBe(true);
    equalBytes(f.vault.files.get(bookPath), bookBefore); equalBytes(f.vault.files.get(notePath), noteBefore); expect(mutations(f.vault)).toEqual([]);
    expect(readDocument(f.vault).source).toEqual(f.document.source); expect(readDocument(f.vault).annotations[0].locator).toEqual(f.document.annotations[0].locator);
    expect(readDocument(f.vault).tombstones?.[0]).toMatchObject({ status: "pending", expectedEntryHash: f.hash });
  });

  it.each(["source-input", "sha-options", "metadata-format", "metadata-throw", "close-result", "close-operation"])("closes owned handles and rejects unprovable %s", async (problem) => {
    const f = await fixture(); const open = f.pub.open.getMockImplementation()!;
    if (problem === "metadata-format") f.pub.handle.metadata = () => ({ title: "Wrong format", authors: [], format: "pdf" });
    if (problem === "metadata-throw") f.pub.handle.metadata = () => { throw new Error("metadata failed"); };
    if (problem === "close-result") f.pub.close.mockImplementationOnce(async (context) => ({ ok: true, operationId: context.operationId, value: "invalid" } as unknown as Awaited<ReturnType<PublicationHandle["close"]>>));
    if (problem === "close-operation") f.pub.close.mockImplementationOnce(async () => okResult("foreign-operation", undefined));
    f.pub.open.mockImplementationOnce(async (source, context, options) => {
      const result = await open(source, context, options);
      if (problem === "source-input") source.sourceId = "foreign-source";
      if (problem === "sha-options" && options) options.expectedSha256 = "0".repeat(64);
      return result;
    });
    const before = f.vault.files.get(bookPath)!;
    expect((await f.service.reconcile(bookId, ctx())).ok).toBe(false); expect(f.pub.close).toHaveBeenCalledTimes(1);
    equalBytes(f.vault.files.get(bookPath), before); equalBytes(f.vault.files.get(notePath), f.original); expect(mutations(f.vault)).toEqual([]);
    expect(f.pub.close.mock.calls[0][0].signal.aborted).toBe(false);
  });

  it.each(["valid", "missing", "changed", "invalid-zip"])("maps actual EPUB %s without changing source/state/annotations", async (mode) => {
    const raw = mode === "invalid-zip" ? bytes("Not an EPUB") : await syntheticEpub();
    const f = await fixture(undefined, raw);
    const routed = createPublicationService("publication", { adapters: [new EpubPublicationAdapter(f.vault)] });
    if (!routed.ok) throw new Error(JSON.stringify(routed));
    const open = vi.spyOn(routed.value, "open");
    const ports = await instances(f.vault, routed.value);
    const originalBook = f.vault.files.get(bookPath)!; const originalState = f.vault.files.get(statePath)!;
    if (mode === "missing") f.vault.files.delete(sourcePath);
    if (mode === "changed") f.vault.files.set(sourcePath, bytes("Changed source"));
    const sourceBefore = f.vault.files.get(sourcePath); f.vault.calls.splice(0);
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      expect((await ports.service.loadBook(bookId, ctx())).ok).toBe(true);
      expect((await ports.service.loadReadingState(bookId, ctx())).ok).toBe(true);
      expect(open).not.toHaveBeenCalled(); expect(digest).not.toHaveBeenCalled();
      expect(f.vault.calls.some((call) => call.path === sourcePath)).toBe(false);
    } finally { digest.mockRestore(); }
    const result = await ports.service.reconcile(bookId, ctx());
    if (mode === "invalid-zip") expect(result).toMatchObject({ ok: false, error: { code: "failed" } });
    else expect(result).toMatchObject({ ok: true, value: { diagnostics: mode === "valid" ? [] : [{ kind: mode === "missing" ? "source-missing" : "source-changed" }] } });
    expect(open).toHaveBeenCalledWith({ sourceId: bookId, format: "epub", relativePath: "library/original.epub" }, expect.anything(), { expectedSha256: f.document.source.sha256 });
    equalBytes(f.vault.files.get(bookPath), originalBook); equalBytes(f.vault.files.get(statePath), originalState); equalBytes(f.vault.files.get(notePath), f.original);
    if (sourceBefore) equalBytes(f.vault.files.get(sourcePath), sourceBefore); else expect(f.vault.files.has(sourcePath)).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
    const restarted = await instances(f.vault, routed.value); expect((await restarted.store.readBook(bookId, ctx())).ok).toBe(true);
    equalBytes(f.vault.files.get(bookPath), originalBook);
  });

  it.each(["close-failure", "close-throw", "cancel", "binding-change", "invalid-result"])("closes acquired handles and fails closed for %s", async (mode) => {
    const f = await fixture(); const controller = new AbortController();
    if (mode === "close-failure") f.pub.close.mockImplementationOnce(async (context) => errorResult(context.operationId, failed()));
    if (mode === "close-throw") f.pub.close.mockImplementationOnce(async () => { throw new Error("close failed"); });
    const open = f.pub.open.getMockImplementation()!;
    f.pub.open.mockImplementationOnce(async (source, context, options) => {
      const result = await open(source, context, options);
      if (mode === "cancel") controller.abort();
      if (mode === "binding-change") { const doc = readDocument(f.vault); doc.source.path = "library/other.epub"; putDocument(f.vault, doc); }
      return mode === "invalid-result" ? { ok: true, value: f.pub.handle, operationId: "" } : result;
    });
    expect((await f.service.reconcile(bookId, ctx(controller))).ok).toBe(false);
    expect(f.pub.close).toHaveBeenCalledTimes(1);
    expect(f.pub.close.mock.calls[0][0].signal.aborted).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["missing-ok", "string-ok", "false-ok"])("closes a returned handle from a %s envelope without accepting it", async (mode) => {
    const f = await fixture();
    const controller = new AbortController();
    f.pub.close.mockImplementationOnce(async function (this: PublicationHandle, context) {
      expect(this).toBe(f.pub.handle);
      expect(context.signal).not.toBe(controller.signal);
      expect(context.signal.aborted).toBe(false);
      return okResult(context.operationId, undefined);
    });
    f.pub.open.mockImplementationOnce(async (_source, context) => {
      return ({ operationId: context.operationId, value: f.pub.handle,
        ...(mode === "missing-ok" ? {} : { ok: mode === "string-ok" ? "true" : false }) }) as unknown as Awaited<ReturnType<PublicationService["open"]>>;
    });
    const bookBefore = f.vault.files.get(bookPath)!;
    expect(await f.service.reconcile(bookId, ctx(controller))).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.pub.close).toHaveBeenCalledTimes(1);
    equalBytes(f.vault.files.get(bookPath), bookBefore);
    equalBytes(f.vault.files.get(notePath), f.original);
    expect(mutations(f.vault)).toEqual([]);
  });

  it.each(["unsupported", "failed", "invalid-input", "security-rejected"] as const)("does not manufacture source-missing for %s", async (code) => {
    const f = await fixture(); f.pub.open.mockImplementationOnce(async (_source, context) => errorResult(context.operationId, createDomainError(code)));
    expect(await f.service.reconcile(bookId, ctx())).toMatchObject({ ok: false, error: { code } });
    expect(f.pub.close).not.toHaveBeenCalled(); expect(mutations(f.vault)).toEqual([]);
  });
});

describe("U6 Session.apply scope, cancellation, and real Store outcomes", () => {
  it("U6 cancels only the queued same-book Session.apply, captures its caller context, and keeps the real G3 queue usable", async () => {
    const f = await fixture();
    const otherBookId = "22345678-1234-4234-8234-123456789abc";
    const otherDocument = structuredClone(f.document);
    otherDocument.bookId = otherBookId;
    otherDocument.note.path = "notes/other-book.md";
    otherDocument.source.path = "library/other.epub";
    const otherSource = bytes("Other synthetic source");
    otherDocument.source.sha256 = await sha(otherSource);
    otherDocument.source.byteSize = otherSource.length;
    const otherBookPath = `${V3_ROOT}/workspace/books/${otherBookId}.json`;
    for (const file of await bookNoteOwnershipFiles(workspaceId, otherDocument.bookId, otherDocument.note.path)) f.vault.files.set(`${V3_ROOT}/${file.path}`, file.bytes);
    f.vault.files.set(`${V3_ROOT}/library/other.epub`, otherSource);
    f.vault.files.set(otherBookPath, bytes(JSON.stringify(otherDocument)));

    const session = new V3ReaderSession({ publicationService: f.pub.publication, readerDataService: f.service });
    const opened = await session.load(bookId, ctx(), { expectedSha256: f.document.source.sha256 });
    expect(opened).toMatchObject({ ok: true, value: { bookId, generation: 1 } });
    const otherSession = new V3ReaderSession({ publicationService: f.pub.publication, readerDataService: f.service });
    const otherContext = { ...ctx(), bookId: otherBookId };
    const otherOpened = await otherSession.load(otherBookId, otherContext, { expectedSha256: otherDocument.source.sha256 });
    expect(otherOpened).toMatchObject({ ok: true, value: { bookId: otherBookId, generation: 1 } });

    const originalBook = f.vault.files.get(bookPath)!.slice();
    const originalNote = f.vault.files.get(notePath)!.slice();
    const originalSource = f.vault.files.get(sourcePath)!.slice();
    const originalState = f.vault.files.get(statePath)!.slice();
    const entered = barrier();
    let signalEntered!: () => void;
    const storeEntered = new Promise<void>((resolve) => { signalEntered = resolve; });
    let held = false;
    const write = f.store.writeBook.bind(f.store);
    const storeWrite = vi.spyOn(f.store, "writeBook").mockImplementation(async (command, context) => {
      if (!held && command.bookId === bookId) { held = true; signalEntered(); await entered.promise; }
      return write(command, context);
    });
    const serviceApply = vi.spyOn(f.service, "apply");

    const first = session.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId,
      expectedRevision: 0, color: "green" }), { ...ctx(), operationId: "u6-real-first", generation: session.currentGeneration });
    await storeEntered;
    const queuedController = new AbortController();
    const queuedInput = { ...ctx(queuedController), operationId: "u6-queued-original", generation: session.currentGeneration };
    const queued = session.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: otherAnnotationId,
      expectedRevision: 1, color: "blue" }), queuedInput);
    const queuedServiceContext = serviceApply.mock.calls[1][1];
    expect(serviceApply).toHaveBeenCalledTimes(2);
    expect(queuedServiceContext).toMatchObject({ operationId: "u6-queued-original", bookId, generation: session.currentGeneration });
    expect(queuedServiceContext.signal).not.toBe(queuedController.signal);
    queuedController.abort();
    expect(queuedServiceContext.signal.aborted).toBe(true);
    Object.assign(queuedInput, { signal: new AbortController().signal, operationId: "u6-mutated-context",
      bookId: otherBookId, generation: 99 });
    expect(queuedServiceContext.operationId).toBe("u6-queued-original");
    expect(queuedServiceContext.bookId).toBe(bookId);
    expect(queuedServiceContext.generation).toBe(session.currentGeneration);

    const independent = await otherSession.apply(readerDataCommandForIntent({ kind: "set-color", bookId: otherBookId,
      annotationId, expectedRevision: 0, color: "pink" }), otherContext);
    expect(independent).toMatchObject({ ok: true, operationId: "batch4", value: {
      kind: "color-updated", bookId: otherBookId, annotationId, revision: 1, color: "pink",
    } });
    expect(storeWrite).toHaveBeenCalledTimes(2);
    expect(storeWrite.mock.calls.map(([command]) => command.bookId)).toEqual([bookId, otherBookId]);
    equalBytes(f.vault.files.get(bookPath), originalBook);
    equalBytes(f.vault.files.get(notePath), originalNote);
    equalBytes(f.vault.files.get(sourcePath), originalSource);
    equalBytes(f.vault.files.get(statePath), originalState);

    entered.release();
    const firstResult = await first;
    const queuedResult = await queued;
    expect(firstResult).toMatchObject({ ok: true, operationId: "u6-real-first", value: {
      kind: "color-updated", bookId, annotationId, revision: 1, color: "green",
    } });
    expect(queuedResult).toMatchObject({ ok: false, operationId: "u6-queued-original", error: { code: "cancelled" } });
    expect(storeWrite).toHaveBeenCalledTimes(2);
    expect(serviceApply.mock.calls.some(([, context]) => context.operationId === "u6-mutated-context")).toBe(false);
    const afterFirst = f.vault.files.get(bookPath)!.slice();
    expect(afterFirst).not.toEqual(originalBook);
    expect(readDocument(f.vault)).toMatchObject({ revision: 1, annotations: [
      expect.objectContaining({ annotationId, color: "green" }), expect.objectContaining({ annotationId: otherAnnotationId, color: "yellow" }),
    ] });
    equalBytes(f.vault.files.get(notePath), originalNote);
    equalBytes(f.vault.files.get(sourcePath), originalSource);
    equalBytes(f.vault.files.get(statePath), originalState);

    const retry = await session.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId: otherAnnotationId,
      expectedRevision: 1, color: "blue" }), { ...ctx(), generation: session.currentGeneration });
    expect(retry).toMatchObject({ ok: true, value: { kind: "color-updated", revision: 2, color: "blue" } });
    expect(storeWrite).toHaveBeenCalledTimes(3);
    storeWrite.mockRestore(); serviceApply.mockRestore();
    await session.dispose(ctx()); await otherSession.dispose(otherContext);
  });

  it.each(["caller-abort", "session-cancel", "dispose", "book-change"] as const)("U6 returns the actual committed receipt after %s during real Store readback", async (lifecycle) => {
    const f = await fixture();
    const session = new V3ReaderSession({ publicationService: f.pub.publication, readerDataService: f.service });
    expect(await session.load(bookId, ctx(), { expectedSha256: f.document.source.sha256 }))
      .toMatchObject({ ok: true, value: { bookId, generation: 1 } });
    const originalNote = f.vault.files.get(notePath)!.slice();
    const originalSource = f.vault.files.get(sourcePath)!.slice();
    const originalState = f.vault.files.get(statePath)!.slice();
    const caller = new AbortController();
    const entered = barrier();
    let signalEntered!: () => void;
    const readbackEntered = new Promise<void>((resolve) => { signalEntered = resolve; });
    let held = false;
    const read = f.store.readBook.bind(f.store);
    const readBook = vi.spyOn(f.store, "readBook").mockImplementation(async (id, context) => {
      const result = await read(id, context);
      if (!held && id === bookId && result.ok && result.value.revision === 1) {
        held = true; signalEntered(); await entered.promise;
      }
      return result;
    });
    const serviceApply = vi.spyOn(f.service, "apply");
    const operation = session.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId,
      expectedRevision: 0, color: "green" }), { ...ctx(caller), operationId: `u6-committed-${lifecycle}`, generation: session.currentGeneration });
    await readbackEntered;
    const serviceContext = serviceApply.mock.calls[0][1];
    expect(serviceContext.signal).not.toBe(caller.signal);
    expect(serviceContext).toMatchObject({ operationId: `u6-committed-${lifecycle}`, bookId, generation: 1 });
    const committedBeforeLifecycle = readDocument(f.vault);
    expect(committedBeforeLifecycle.revision).toBe(1);
    expect(committedBeforeLifecycle.annotations.find((annotation) => annotation.annotationId === annotationId)).toMatchObject({ color: "green" });

    if (lifecycle === "caller-abort") caller.abort();
    else if (lifecycle === "session-cancel") session.cancel();
    else if (lifecycle === "dispose") expect(await session.dispose(ctx())).toMatchObject({ ok: true });
    else {
      const otherBookId = "22345678-1234-4234-8234-123456789abc";
      const otherDocument = structuredClone(f.document);
      otherDocument.bookId = otherBookId; otherDocument.note.path = "notes/other-book.md";
      otherDocument.source.path = "library/other.epub";
      const otherSource = bytes("Other synthetic source");
      otherDocument.source.sha256 = await sha(otherSource); otherDocument.source.byteSize = otherSource.length;
      for (const file of await bookNoteOwnershipFiles(workspaceId, otherDocument.bookId, otherDocument.note.path)) f.vault.files.set(`${V3_ROOT}/${file.path}`, file.bytes);
    f.vault.files.set(`${V3_ROOT}/library/other.epub`, otherSource);
      f.vault.files.set(`${V3_ROOT}/workspace/books/${otherBookId}.json`, bytes(JSON.stringify(otherDocument)));
      expect(await session.load(otherBookId, { ...ctx(), bookId: otherBookId }, { expectedSha256: otherDocument.source.sha256 }))
        .toMatchObject({ ok: true, value: { bookId: otherBookId, generation: 2 } });
    }
    expect(serviceContext.signal.aborted).toBe(true);
    entered.release();
    const result = await operation;
    expect(result).toMatchObject({ ok: true, operationId: `u6-committed-${lifecycle}`, value: {
      kind: "color-updated", bookId, annotationId, revision: 1, color: "green",
    } });
    const committedAfterLifecycle = readDocument(f.vault);
    expect(committedAfterLifecycle.revision).toBe(1);
    expect(committedAfterLifecycle.annotations.find((annotation) => annotation.annotationId === annotationId)).toMatchObject({ color: "green" });
    equalBytes(f.vault.files.get(notePath), originalNote);
    equalBytes(f.vault.files.get(sourcePath), originalSource);
    equalBytes(f.vault.files.get(statePath), originalState);
    readBook.mockRestore(); serviceApply.mockRestore();
    if (lifecycle !== "dispose") await session.dispose(ctx());
  });

  it.each(["conflict", "failed", "partial"] as const)("U6 preserves the actual G3 %s Result and persisted bytes", async (outcome) => {
    const f = await fixture();
    const session = new V3ReaderSession({ publicationService: f.pub.publication, readerDataService: f.service });
    expect(await session.load(bookId, ctx(), { expectedSha256: f.document.source.sha256 }))
      .toMatchObject({ ok: true, value: { bookId, generation: 1 } });
    const originalBook = f.vault.files.get(bookPath)!.slice();
    const originalNote = f.vault.files.get(notePath)!.slice();
    const originalSource = f.vault.files.get(sourcePath)!.slice();
    const originalState = f.vault.files.get(statePath)!.slice();
    let hit = false;
    if (outcome === "failed") f.vault.hook = (call, phase) => {
      if (!hit && call.method === "create" && isBookStage(call) && phase === "before") { hit = true; throw new Error("U6 preactivation failure"); }
    };
    if (outcome === "partial") f.vault.hook = (call, phase) => {
      if (!hit && call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") {
        hit = true; throw new Error("U6 committed activation reported uncertain");
      }
    };
    const result = await session.apply(readerDataCommandForIntent({ kind: "set-color", bookId, annotationId,
      expectedRevision: outcome === "conflict" ? 99 : 0, color: "green" }), { ...ctx(), operationId: `u6-${outcome}`, generation: session.currentGeneration });
    expect(result).toMatchObject(outcome === "conflict"
      ? { ok: false, operationId: "u6-conflict", error: { code: "conflict" } }
      : { ok: false, operationId: `u6-${outcome}`, error: { code: outcome } });
    if (outcome !== "conflict") expect(hit).toBe(true);
    if (outcome === "partial") {
      const partialDocument = readDocument(f.vault);
      expect(partialDocument.revision).toBe(1);
      expect(partialDocument.annotations.find((annotation) => annotation.annotationId === annotationId)).toMatchObject({ color: "green" });
    }
    else {
      expect(readDocument(f.vault)).toEqual(f.document);
      equalBytes(f.vault.files.get(bookPath), originalBook);
    }
    equalBytes(f.vault.files.get(notePath), originalNote);
    equalBytes(f.vault.files.get(sourcePath), originalSource);
    equalBytes(f.vault.files.get(statePath), originalState);
    f.vault.hook = undefined;
    await session.dispose(ctx());
  });

});


describe("CORE explicit multi-device state settlement", () => {
  async function pair() {
    const f = await fixture(); const remote = await instances(f.vault, f.pub.publication);
    const publication: PublicationService = { ...f.pub.publication, open: async (_source, context) => okResult(context.operationId, f.pub.handle) };
    const a = new V3ReaderSession({ publicationService: publication, readerDataService: f.service });
    const b = new V3ReaderSession({ publicationService: publication, readerDataService: remote.service });
    await a.load(bookId, ctx()); await b.load(bookId, ctx());
    expect(a.markReadingStateDirty(statePatch(f.document), ctx()).ok).toBe(true);
    expect(b.markReadingStateDirty(statePatch(f.document), ctx()).ok).toBe(true);
    expect((await b.flushReadingState(ctx())).ok).toBe(true);
    for (let i = 0; i < 2; i++) expect(await a.flushReadingState(ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    return { f, remote, a, b };
  }
  it("discards persistent conflict without any shared read/write or claiming saved", async () => {
    const { f, a } = await pair(); const draft = a.readingStateDraft!;
    const before = new Map([...f.vault.files].map(([path, value]) => [path, value.slice()])); f.vault.calls.splice(0);
    expect(await a.resolveReadingStateDraft({ draftId: draft.draftId, choice: "discard" }, ctx()))
      .toMatchObject({ ok: true, value: { kind: "discarded", draftId: draft.draftId } });
    expect(a.readingStateDraft).toBeUndefined(); expect(await a.flushReadingState(ctx())).toMatchObject({ ok: true, value: undefined });
    expect(f.vault.calls).toEqual([]); expect(f.vault.files).toEqual(before); expect(a.readingStateCommitOutcome).toBeUndefined();
  });
  it("saves explicit local B against displayed shared snapshot", async () => {
    const { f, a } = await pair(); const draft = a.readingStateDraft!;
    const observed = await a.queryReadingState(ctx()); if (!observed.ok) throw new Error("shared read");
    const patch = statePatch(f.document); patch.payload.resume.locator.payload.href = "next.xhtml";
    expect(await a.resolveReadingStateDraft({ draftId: draft.draftId, choice: "save-local", expectedSnapshot: observed.value, patch }, ctx()))
      .toMatchObject({ ok: true, value: { kind: "saved", commit: { kind: "committed", state: { revision: 2, resume: { locator: { href: "next.xhtml" } } } } } });
    expect(a.readingStateDraft).toBeUndefined();
  });
  it.each(["revision", "same-revision"])("refuses %s change after display without refresh-overwrite", async (change) => {
    const { f, a } = await pair(); const draft = a.readingStateDraft!;
    const observed = await a.queryReadingState(ctx()); if (!observed.ok) throw new Error("shared read");
    const external = { ...observed.value, ...(change === "revision" ? { revision: 2 } : {}), portableView: { readingMode: "scroll" } };
    const raw = bytes(JSON.stringify(external)); f.vault.files.set(statePath, raw); f.vault.calls.splice(0);
    expect(await a.resolveReadingStateDraft({ draftId: draft.draftId, choice: "save-local", expectedSnapshot: observed.value }, ctx()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(a.readingStateDraft).toBeDefined(); equalBytes(f.vault.files.get(statePath), raw); expect(mutations(f.vault)).toEqual([]);
  });
  it("settles an SDK state update without invoking staging cleanup or creating a retained candidate", async () => {
    const f = await fixture();
    const publication: PublicationService = { ...f.pub.publication, open: async (_source, context) => okResult(context.operationId, f.pub.handle) };
    const session = new V3ReaderSession({ publicationService: publication, readerDataService: f.service });
    await session.load(bookId, ctx()); session.markReadingStateDirty(statePatch(f.document), ctx());
    const cleanup = vi.spyOn(f.vault as VaultAdapter, "removeEmptyTemporaryDirectory");
    expect(await session.flushReadingState(ctx())).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(session.readingStateCommitOutcome).toMatchObject({ kind: "committed", state: { revision: 1 } });
    expect(session.readingStateCommitOutcome).not.toHaveProperty("cleanupWarning");
    expect(session.readingStateDraft).toBeUndefined(); expect(await session.flushReadingState(ctx())).toMatchObject({ ok: true, value: undefined });
    expect(cleanup).not.toHaveBeenCalled(); expect(f.vault.calls.some(call => call.method === "cleanup")).toBe(false);
    expect(stages(f.vault)).toEqual([]);
  });
});


describe("CORE retained adoption and independent commit proof", () => {
  async function conflict() {
    const f = await fixture(); const remote = await instances(f.vault, f.pub.publication);
    const publication: PublicationService = { ...f.pub.publication, open: async (_source, context) => okResult(context.operationId, f.pub.handle) };
    const session = new V3ReaderSession({ publicationService: publication, readerDataService: f.service });
    await session.load(bookId, ctx()); session.markReadingStateDirty(statePatch(f.document), ctx());
    expect((await remote.service.saveReadingState(bookId, statePatch(f.document), ctx())).ok).toBe(true);
    expect((await session.flushReadingState(ctx())).ok).toBe(false);
    return { f, remote, publication, session };
  }
  it("adopts memory-retained draft after forced dispose using fresh ID/generation and current scope", async () => {
    const { f, publication, session } = await conflict(); const retained = session.readingStateDraft!;
    expect(retained.workspaceId).toBe(workspaceId);
    expect((await session.dispose(ctx())).ok).toBe(false);
    const reopened = new V3ReaderSession({ publicationService: publication, readerDataService: f.service });
    await reopened.load(bookId, ctx()); f.vault.calls.splice(0);
    const adopted = await reopened.adoptReadingStateDraft(retained, ctx());
    expect(adopted).toMatchObject({ ok: true, value: { bookId, workspaceId, generation: reopened.currentGeneration, patch: retained.patch } });
    if (!adopted.ok) throw new Error("adoption"); expect(adopted.value.draftId).not.toBe(retained.draftId);
    expect(await reopened.resolveReadingStateDraft({ draftId: retained.draftId, choice: "discard" }, ctx())).toMatchObject({ ok: false, error: { code: "stale" } });
    expect((await reopened.resolveReadingStateDraft({ draftId: adopted.value.draftId, choice: "discard" }, ctx())).ok).toBe(true);
    expect(mutations(f.vault)).toEqual([]); equalBytes(f.vault.files.get(notePath), f.original);
  });
  it.each(["workspace", "source", "book"])("refuses retained draft with changed %s", async (change) => {
    const { f, publication, session } = await conflict(); const retained = session.readingStateDraft!; await session.dispose(ctx());
    if (change === "workspace") retained.workspaceId = "other-workspace";
    if (change === "book") retained.bookId = "foreign-book";
    if (change === "source") (retained.patch.payload.expectedSource as { sha256: string }).sha256 = "0".repeat(64);
    const reopened = new V3ReaderSession({ publicationService: publication, readerDataService: f.service }); await reopened.load(bookId, ctx()); f.vault.calls.splice(0);
    expect((await reopened.adoptReadingStateDraft(retained, ctx())).ok).toBe(false);
    expect(reopened.readingStateDraft).toBeUndefined(); expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["revision", "same-revision"])("keeps confirmation snapshot pinned through dispatch on %s remote change", async (change) => {
    const { f, remote, session } = await conflict(); const observed = await session.queryReadingState(ctx()); if (!observed.ok) throw new Error("read");
    const gate = barrier(); let dispatched = false; const write = f.store.writeState.bind(f.store);
    vi.spyOn(f.store, "writeState").mockImplementation(async (command, context) => { dispatched = true; await gate.promise; return write(command, context); });
    const resolution = session.resolveReadingStateDraft({ draftId: session.readingStateDraft!.draftId, choice: "save-local", expectedSnapshot: observed.value }, ctx());
    await vi.waitFor(() => expect(dispatched).toBe(true));
    if (change === "revision") expect((await remote.service.saveReadingState(bookId, statePatch(f.document, 1), ctx())).ok).toBe(true);
    else f.vault.files.set(statePath, bytes(JSON.stringify({ ...observed.value, portableView: { readingMode: "scroll" } })));
    const foreign = f.vault.files.get(statePath)!.slice(); gate.release();
    expect(await resolution).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(statePath), foreign); expect(session.readingStateDraft).toBeDefined();
  });
  it.each(["changed-full-state", "untyped-partial"])("does not settle %s from revision or locator alone", async (fault) => {
    const f = await fixture(); const publication: PublicationService = { ...f.pub.publication, open: async (_source, context) => okResult(context.operationId, f.pub.handle) };
    const session = new V3ReaderSession({ publicationService: publication, readerDataService: f.service }); await session.load(bookId, ctx());
    session.markReadingStateDirty(statePatch(f.document), ctx());
    const write = f.store.writeState.bind(f.store);
    vi.spyOn(f.vault as VaultAdapter, "retireWorkingCopy").mockImplementation(async (_path, context) => errorResult(context.operationId, createDomainError("failed", { cause: new Error("native cleanup failure") })));
    vi.spyOn(f.store, "writeState").mockImplementation(async (command, context) => {
      const result = await write(command, context);
      if (fault === "untyped-partial") return errorResult(context.operationId, createDomainError("partial", { cause: { verifiedCommitted: true, committedRevision: 1 } }));
      const state = JSON.parse(decoder.decode(f.vault.files.get(statePath)!));
      f.vault.files.set(statePath, bytes(JSON.stringify({ ...state, portableView: { readingMode: "scroll" } })));
      return result;
    });
    expect(await session.flushReadingState(ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(session.readingStateDraft).toBeDefined(); expect(session.readingStateCommitOutcome).toBeUndefined();
  });
  it("does not promote same-value bytes after an SDK activation throw to a committed state draft", async () => {
    const f = await fixture();
    const publication: PublicationService = { ...f.pub.publication, open: async (_source, context) => okResult(context.operationId, f.pub.handle) };
    const session = new V3ReaderSession({ publicationService: publication, readerDataService: f.service });
    await session.load(bookId, ctx()); session.markReadingStateDirty(statePatch(f.document), ctx());
    f.vault.hook = (call, phase) => {
      if (call.method === "state-activate" && phase === "after") throw new Error("native SDK response lost after mutation");
    };
    expect(await session.flushReadingState(ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    const proposed = JSON.parse(decoder.decode(f.vault.files.get(statePath)!));
    expect(proposed.revision).toBe(1);
    expect(session.readingStateDraft).toBeDefined();
    expect(session.readingStateCommitOutcome).toBeUndefined();
    expect(stages(f.vault)).toEqual([]);
  });
});


describe("CORE opaque cleanup diagnostics", () => {
  it("keeps first-create cleanup warning typed when its native cause cannot be cloned", async () => {
    const f = await fixture(); f.vault.files.delete(statePath);
    vi.spyOn(f.vault as VaultAdapter, "removeEmptyTemporaryDirectory").mockImplementation(async (_path, context) => errorResult(context.operationId,
      createDomainError("failed", { cause: { hostCallback: () => undefined } })));
    const { expectedRevision: _expectedRevision, ...payload } = statePatch(f.document).payload;
    const result = await f.service.saveReadingStateWithOutcome!(bookId,
      { payload: { ...payload, existingRevisionPrecondition: { kind: "create" } } }, ctx());
    expect(result).toMatchObject({ ok: true, value: { kind: "committed-cleanup-pending", state: { revision: 0 }, cleanupWarning: { code: "partial" } } });
    expect(JSON.parse(decoder.decode(f.vault.files.get(statePath)!)).revision).toBe(0);
    expect(stages(f.vault)).toEqual([]);
    expect(result.ok && result.value.cleanupWarning?.cause).not.toHaveProperty("hostCallback");
    const candidate = f.vault.calls.find(call => call.method === "create" && isStateCandidate(call));
    expect(candidate).toBeDefined();
    const stageRoot = artifactRootForPath(candidate!.path)!;
    expect(stageRoot.startsWith(`${V3_ARTIFACTS}/ob-ebook-staging-`)).toBe(true);
    expect(f.vault.dirs.has(stageRoot)).toBe(true);
  });
});


describe("BM real bookmark persistence", () => {
  async function bookmarkFixture() {
    const f = await fixture();
    const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: f.pub.publication, vaultAdapter: f.vault, now: () => later });
    return { ...f, service };
  }
  const bookmark = (id = "bookmark-one") => ({ bookmarkId: id, locator: { kind: "epub-text" as const, ...resumeLocator().payload }, createdAt: later });
  const add = (document: BookDocumentV3, value = bookmark()) => ({ kind: "add-bookmark", bookId, payload: { expectedDocument: document, bookmark: value } });
  const removeBookmark = (document: BookDocumentV3, bookmarkId = "bookmark-one") => ({ kind: "remove-bookmark", bookId, payload: { expectedDocument: document, bookmarkId } });
  it("persists add/remove across independent services without altering non-book JSON or other fields", async () => {
    const f = await bookmarkFixture(); const peerPorts = await instances(f.vault, f.pub.publication);
    const peer = { service: createV3ReaderDataService({ workspaceStore: peerPorts.store, bookNotes: peerPorts.notes, publicationService: f.pub.publication, vaultAdapter: f.vault, now: () => later }) };
    const protectedBytes = new Map([notePath, sourcePath, statePath, V3_MARKER].map((path) => [path, f.vault.files.get(path)!.slice()]));
    const added = await f.service.apply(add(f.document), ctx());
    expect(added).toMatchObject({ ok: true, value: { kind: "bookmark-added", bookmarkId: "bookmark-one", revision: 1, reused: false } });
    const persisted = await peer.service.queryBook!(bookId, ctx()); expect(persisted).toMatchObject({ ok: true, value: { book: { bookmarks: [bookmark()] } } });
    const latest = readDocument(f.vault); const { bookmarks: _bookmarks, revision: _revision, updatedAt: _updatedAt, ...other } = latest;
    const { revision: _oldRevision, updatedAt: _oldUpdatedAt, ...before } = f.document; expect(other).toEqual(before);
    expect(await peer.service.apply(removeBookmark(latest), ctx())).toMatchObject({ ok: true, value: { kind: "bookmark-removed", bookmarkId: "bookmark-one", revision: 2 } });
    expect(readDocument(f.vault).bookmarks).toEqual([]); for (const [path, value] of protectedBytes) equalBytes(f.vault.files.get(path), value);
  });
  it("never inserts bookmarks while reading a legacy document", async () => {
    const f = await bookmarkFixture(); const before = f.vault.files.get(bookPath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.queryBook!(bookId, ctx())).toMatchObject({ ok: true });
    equalBytes(f.vault.files.get(bookPath), before); expect(readDocument(f.vault)).not.toHaveProperty("bookmarks"); expect(mutations(f.vault)).toEqual([]);
  });
  it("rejects same-revision external semantic edits rather than overwriting an observed snapshot", async () => {
    const f = await bookmarkFixture(); const external = { ...f.document, libraryMetadata: { category: "foreign" } };
    putDocument(f.vault, external); const before = f.vault.files.get(bookPath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(bookPath), before); expect(mutations(f.vault)).toEqual([]);
  });
  it("rejects stale snapshots after another independent service commits, including repeated original Retry", async () => {
    const f = await bookmarkFixture(); const ports = await instances(f.vault, f.pub.publication);
    const peer = createV3ReaderDataService({ workspaceStore: ports.store, bookNotes: ports.notes, publicationService: f.pub.publication, vaultAdapter: f.vault, now: () => later });
    expect((await peer.apply(add(f.document), ctx())).ok).toBe(true);
    const foreign = f.vault.files.get(bookPath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.apply(add(f.document, bookmark("another-ID")), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await peer.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(bookPath), foreign); expect(mutations(f.vault)).toEqual([]);
    const rebuilt = await instances(f.vault, f.pub.publication);
    expect(await rebuilt.service.loadBook(bookId, ctx())).toMatchObject({ ok: true, value: { bookmarks: [bookmark()] } });
  });
  it("reuses an identical ID only against a fresh complete prestate, and never replaces its content", async () => {
    const f = await bookmarkFixture(); expect((await f.service.apply(add(f.document), ctx())).ok).toBe(true);
    const current = readDocument(f.vault); f.vault.calls.splice(0);
    expect(await f.service.apply(add(current), ctx())).toMatchObject({ ok: true, value: { kind: "bookmark-added", reused: true, revision: 1, bookmark: bookmark(), book: current } });
    expect(mutations(f.vault)).toEqual([]);
    const different = bookmark(); different.locator.href = "other.xhtml";
    expect(await f.service.apply(add(current, different), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(readDocument(f.vault)).toEqual(current); expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["path", "sha256", "byteSize"])("rejects external source JSON %s change without overwriting", async (field) => {
    const f = await bookmarkFixture(); const changed = structuredClone(f.document);
    if (field === "path") changed.source.path = "library/foreign.epub";
    if (field === "sha256") changed.source.sha256 = "0".repeat(64);
    if (field === "byteSize") changed.source.byteSize++;
    putDocument(f.vault, changed); f.vault.calls.splice(0);
    expect(await f.service.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(readDocument(f.vault)).toEqual(changed); expect(mutations(f.vault)).toEqual([]);
  });
  it("rejects raw source changes even when BookDocument source JSON is unchanged", async () => {
    const f = await bookmarkFixture(); f.vault.files.set(sourcePath, bytes("foreign raw source")); f.vault.calls.splice(0);
    expect(await f.service.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "source-changed" } });
    expect(readDocument(f.vault)).toEqual(f.document); expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["before-store", "during-stage"])("preserves same-revision foreign bytes at %s", async (window) => {
    const f = await bookmarkFixture(); let changed = false;
    const foreign = { ...f.document, libraryMetadata: { tags: ["external editor"] } };
    if (window === "before-store") {
      const write = f.store.writeBook.bind(f.store);
      vi.spyOn(f.store, "writeBook").mockImplementation(async (command, context) => { changed = true; putDocument(f.vault, foreign); return write(command, context); });
    } else f.vault.hook = (call, phase) => {
      if (!changed && call.method === "create" && isBookStage(call) && phase === "after") { changed = true; putDocument(f.vault, foreign); }
    };
    expect(await f.service.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(changed).toBe(true); expect(readDocument(f.vault)).toEqual(foreign);
    equalBytes(f.vault.files.get(notePath), f.original);
  });
  it("removes by explicit ID and frozen prestate, retaining other bookmarks and rejecting stale removal Retry", async () => {
    const f = await bookmarkFixture(); await f.service.apply(add(f.document), ctx());
    await f.service.apply(add(readDocument(f.vault), bookmark("keep-this-ID")), ctx()); const current = readDocument(f.vault);
    const before = f.vault.files.get(bookPath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.apply({ kind: "remove-bookmark", bookId, payload: { expectedDocument: current, index: 0 } }, ctx()))
      .toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(mutations(f.vault)).toEqual([]); equalBytes(f.vault.files.get(bookPath), before);
    expect(await f.service.apply(removeBookmark(current), ctx())).toMatchObject({ ok: true, value: { kind: "bookmark-removed", revision: 3 } });
    expect(readDocument(f.vault).bookmarks).toEqual([bookmark("keep-this-ID")]);
    f.vault.calls.splice(0);
    expect(await f.service.apply(removeBookmark(current), ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["throw-after-activation", "cleanup-failed", "invalid-result", "changed-readback"])("does not report uncertain %s as success or blindly advance Retry", async (fault) => {
    const f = await bookmarkFixture(); let activated = false, hit = false;
    f.vault.hook = (call, phase) => {
      if (call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") {
        activated = true; if (fault === "throw-after-activation") { hit = true; throw new Error("SDK returned no verified result"); }
      }
      if (!hit && activated && fault === "cleanup-failed" && call.method === "cleanup" && phase === "before") { hit = true; return failed(); }
      if (!hit && activated && fault === "changed-readback" && call.method === "read" && call.path === bookPath && phase === "before") {
        hit = true; const changed = readDocument(f.vault); Reflect.set(changed, "externalTechnical", { preserve: true }); putDocument(f.vault, changed);
      }
    };
    if (fault === "invalid-result") { const write = f.store.writeBook.bind(f.store); vi.spyOn(f.store, "writeBook").mockImplementation(async (command, context) => { await write(command, context); hit = true; return undefined as never; }); }
    const command = add(f.document);
    expect(await f.service.apply(command, ctx())).toMatchObject(fault === "cleanup-failed"
      ? { ok: true, value: { kind: "bookmark-added", cleanupWarning: { code: "partial" } } } : { ok: false, error: { code: "partial" } }); expect(hit).toBe(true);
    f.vault.hook = undefined; const persisted = readDocument(f.vault); expect(persisted.bookmarks).toEqual([bookmark()]);
    const original = f.vault.files.get(bookPath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.apply(command, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(bookPath), original); expect(mutations(f.vault)).toEqual([]);
    const observed = await f.service.queryBook!(bookId, ctx());
    expect(observed).toMatchObject({ ok: true, value: { book: { bookId, source: f.document.source, bookmarks: [bookmark()] } } });
  });
  it.each(["color", "note", "remove-highlight", "create-highlight"])("existing %s mutations preserve bookmarks and unknown technical fields", async (kind) => {
    const f = await bookmarkFixture(); Reflect.set(f.document, "externalTechnical", { nested: ["untouched"] }); putDocument(f.vault, f.document);
    expect((await f.service.apply(add(f.document), ctx())).ok).toBe(true);
    const command = kind === "color" ? readerDataCommandForIntent({ kind: "set-color", bookId, annotationId, expectedRevision: 1, color: "green" })
      : kind === "note" ? readerDataCommandForIntent({ kind: "set-note", bookId, annotationId, expectedEntryHash: f.hash, userMarkdown: "Explicit user note edit" })
      : kind === "remove-highlight" ? readerDataCommandForIntent({ kind: "remove-highlight", bookId, annotationId, expectedEntryHash: f.hash })
      : readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId: "33333333-1234-4234-8234-123456789abc", expectedRevision: 1, expectedSource: f.document.source,
        sectionPath: [], locator: { kind: "epub-text", payload: { ...resumeLocator().payload, href: "new-chapter.xhtml", range: { unit: "utf16", start: 0, end: 1 }, quote: { ...resumeLocator().payload.quote, exact: "x" } } } });
    const result = await f.service.apply(command, ctx());
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(readDocument(f.vault).bookmarks).toEqual([bookmark()]); expect(Reflect.get(readDocument(f.vault), "externalTechnical")).toEqual({ nested: ["untouched"] });
  });
  it("accepts bookmark navigation as runtime-only reason without changing ReadingState wire", async () => {
    const f = await bookmarkFixture(); const patch = statePatch(f.document); patch.payload.reason = "bookmark";
    expect(await f.service.saveReadingState(bookId, patch, ctx())).toMatchObject({ ok: true, value: { revision: 1 } });
    const state = JSON.parse(decoder.decode(f.vault.files.get(statePath)!)); expect(state).not.toHaveProperty("reason"); expect(state).not.toHaveProperty("bookmarks");
    expect(readDocument(f.vault)).not.toHaveProperty("bookmarks");
  });

  it("captures bookmark, full prestate and operation context before queue waits", async () => {
    const f = await bookmarkFixture(); const gate = barrier(); let blocked = false;
    f.vault.hook = async (call, phase) => {
      if (!blocked && call.method === "read" && call.path === notePath && phase === "before") { blocked = true; await gate.promise; }
    };
    const prior = f.service.queryBook!(bookId, ctx()); await vi.waitFor(() => expect(blocked).toBe(true));
    const command = add(f.document); const context = { ...ctx(), operationId: "bookmark-frozen-operation" };
    const saved = f.service.apply(command, context);
    command.payload.bookmark.locator.href = "mutated.xhtml"; command.payload.bookmark.bookmarkId = "mutated-ID";
    command.payload.expectedDocument.metadata.title = "mutated title"; context.operationId = "mutated-op";
    gate.release(); expect((await prior).ok).toBe(true);
    expect(await saved).toMatchObject({ ok: true, operationId: "bookmark-frozen-operation", value: { bookmark: bookmark(), book: { metadata: { title: "Synthetic" } } } });
    expect(readDocument(f.vault).bookmarks).toEqual([bookmark()]);
  });
  it("fails closed without the raw-source capability rather than claiming verification", async () => {
    const f = await fixture(); f.vault.calls.splice(0);
    expect(await f.service.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(mutations(f.vault)).toEqual([]); expect(readDocument(f.vault)).not.toHaveProperty("bookmarks");
  });

  it("retains a foreign re-added bookmark when Retry follows an uncertain removal", async () => {
    const f = await bookmarkFixture(); await f.service.apply(add(f.document), ctx()); const before = readDocument(f.vault);
    let hit = false; f.vault.hook = (call, phase) => {
      if (!hit && call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") { hit = true; return failed(); }
    };
    const command = removeBookmark(before);
    expect(await f.service.apply(command, ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined; expect(readDocument(f.vault).bookmarks).toEqual([]);
    const foreign = bookmark(); foreign.locator.href = "foreign-readded.xhtml";
    const removed = readDocument(f.vault);
    expect((await f.service.apply(add(removed, foreign), ctx())).ok).toBe(true);
    const foreignBytes = f.vault.files.get(bookPath)!.slice(); f.vault.calls.splice(0);
    expect(await f.service.apply(command, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
    equalBytes(f.vault.files.get(bookPath), foreignBytes); expect(readDocument(f.vault).bookmarks).toEqual([foreign]); expect(mutations(f.vault)).toEqual([]);
  });
  it("reports source changes after activation as partial without altering the foreign source bytes", async () => {
    const f = await bookmarkFixture(); let changed = false; const foreign = bytes("foreign after activation");
    f.vault.hook = (call, phase) => {
      if (!changed && call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") { changed = true; f.vault.files.set(sourcePath, foreign); }
    };
    expect(await f.service.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(changed).toBe(true); equalBytes(f.vault.files.get(sourcePath), foreign);
    expect(readDocument(f.vault).bookmarks).toEqual([bookmark()]); equalBytes(f.vault.files.get(notePath), f.original);
  });
  it("cancels before bookmark work without any mutation", async () => {
    const f = await bookmarkFixture(); const controller = new AbortController(); controller.abort(); f.vault.calls.splice(0);
    expect(await f.service.apply(add(f.document), ctx(controller))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(f.vault.calls).toEqual([]); expect(readDocument(f.vault)).not.toHaveProperty("bookmarks");
  });

  it.each(["add", "remove"])("confirms uncertain %s by full expected transition and real source bytes without writes", async (operation) => {
    const f = await bookmarkFixture();
    if (operation === "remove") expect((await f.service.apply(add(f.document), ctx())).ok).toBe(true);
    const original = readDocument(f.vault); const command = operation === "add" ? add(original) : removeBookmark(original);
    let hit = false; f.vault.hook = (call, phase) => { if (!hit && call.method === "rename" && isBookStage(call) && call.next === bookPath && phase === "after") { hit = true; return failed(); } };
    expect(await f.service.apply(command, ctx())).toMatchObject({ ok: false, error: { code: "partial" } });
    f.vault.hook = undefined; f.vault.calls.splice(0);
    const intent = operation === "add" ? { kind: "add-bookmark" as const, bookId, bookmark: bookmark(), expectedDocument: original }
      : { kind: "remove-bookmark" as const, bookId, bookmarkId: "bookmark-one", expectedDocument: original };
    expect(await f.service.confirmBookmarkMutation!(intent, ctx())).toMatchObject({ ok: true, value: { kind: "bookmark-mutation-observed", operation: command.kind,
      bookId, bookmarkId: "bookmark-one", book: { revision: original.revision + 1, bookmarks: operation === "add" ? [bookmark()] : [] } } });
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["unchanged", "same-revision-foreign-field", "foreign-revision", "different-bookmark", "raw-source"])("does not confirm %s from only ID/revision/partial", async (fault) => {
    const f = await bookmarkFixture(); const original = structuredClone(f.document);
    const intent = { kind: "add-bookmark" as const, bookId, bookmark: bookmark(), expectedDocument: original };
    if (fault !== "unchanged") expect((await f.service.apply(add(f.document), ctx())).ok).toBe(true);
    if (fault === "same-revision-foreign-field") { const current = readDocument(f.vault); Reflect.set(current, "externalTechnical", { preserved: true }); putDocument(f.vault, current); }
    if (fault === "foreign-revision") { const current = readDocument(f.vault); current.revision++; putDocument(f.vault, current); }
    if (fault === "different-bookmark") { const current = readDocument(f.vault); current.bookmarks![0].locator.href = "foreign.xhtml"; putDocument(f.vault, current); }
    if (fault === "raw-source") f.vault.files.set(sourcePath, bytes("foreign source"));
    f.vault.calls.splice(0);
    expect(await f.service.confirmBookmarkMutation!(intent, ctx())).toMatchObject({ ok: false, error: { code: fault === "raw-source" ? "source-changed" : "conflict" } });
    expect(mutations(f.vault)).toEqual([]);
  });
  it("rejects a raw-source edit made while hashing before any BookDocument mutation", async () => {
    const f = await bookmarkFixture(); let hit = false;
    f.vault.hook = (call, phase) => { if (!hit && call.method === "read" && call.path === sourcePath && phase === "after") { hit = true; f.vault.files.set(sourcePath, bytes("external during hash")); } };
    expect(await f.service.apply(add(f.document), ctx())).toMatchObject({ ok: false, error: { code: "source-changed" } });
    expect(hit).toBe(true); expect(readDocument(f.vault)).toEqual(f.document); expect(mutations(f.vault)).toEqual([]);
  });

});


describe("V3 BookNotes new presentation integration", () => {
  it.each(["Note", "Заметка", "笔记"] as const)("passes %s through intent/command/service only for a newly attached note", async noteHeading => {
    const f = await fixture();
    const result = await f.service.apply(readerDataCommandForIntent({ kind: "set-note", bookId, annotationId,
      expectedEntryHash: f.hash, userMarkdown: "[[user knowledge]]\r\n#tag\n", noteHeading }), ctx());
    expect(result).toMatchObject({ ok: true, value: { kind: "note-updated" } });
    if (!result.ok || result.value.kind !== "note-updated") throw Error("missing note receipt");
    expect(decoder.decode(f.vault.files.get(notePath)!)).toContain(`### ${noteHeading}\r\n`);
    const edit = await f.service.apply(readerDataCommandForIntent({ kind: "edit-note", bookId, annotationId,
      expectedEntryHash: result.value.entryHash, userMarkdown: "edited body\r", noteHeading: noteHeading === "Note" ? "笔记" : "Note" }), ctx());
    expect(edit.ok).toBe(true);
    expect(decoder.decode(f.vault.files.get(notePath)!)).toContain(`### ${noteHeading}\r\n`);
    expect(await f.notes.load(bookId, ctx())).toMatchObject({ ok: true, value: { units: [expect.objectContaining({ annotationId, noteMarkdown: "edited body\r" }), expect.anything()] } });
    const parsed = await parseSemanticBookNoteV3(f.vault.files.get(notePath)!, bookId, workspaceId);
    if (!parsed.ok) throw Error(parsed.reason);
    const bad = readerDataCommandForIntent({ kind: "edit-note", bookId, annotationId, expectedEntryHash: parsed.value.units[0].entryHash, userMarkdown: "draft" });
    Reflect.set(bad.payload, "noteHeading", "Arbitrary localized heading");
    const before = f.vault.files.get(notePath)!;
    expect(await f.service.apply(bad, ctx())).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    equalBytes(f.vault.files.get(notePath), before);
  });
  it("uses real EPUB spine order for 3→1→2 creation with source-confirmed UTF16 emoji ranges", async () => {
    const zip = await JSZip.loadAsync(await syntheticEpub());
    const hrefs = ["z-last-name.xhtml", "a-first-name.xhtml", "m-middle-name.xhtml"];
    let opf = await zip.file("OEBPS/content.opf")!.async("string");
    opf = opf.replace(/<manifest>[\s\S]*?<\/manifest>/, `<manifest>${hrefs.map((href, index) => `<item id="s${index}" href="${href}" media-type="application/xhtml+xml"/>`).join("")}</manifest>`)
      .replace(/<spine>[\s\S]*?<\/spine>/, `<spine>${hrefs.map((_href, index) => `<itemref idref="s${index}"/>`).join("")}</spine>`);
    zip.file("OEBPS/content.opf", opf);
    for (const [index, href] of hrefs.entries()) zip.file(`OEBPS/${href}`, `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${index}</title></head><body><p>before 📚 excerpt ${index} after</p></body></html>`);
    const source = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
    const f = await fixture(undefined, source);
    putDocument(f.vault, { ...f.document, annotations: [] }); f.vault.files.delete(notePath);
    const routed = createPublicationService("new-notes-integration", { adapters: [new EpubPublicationAdapter(f.vault)] });
    if (!routed.ok) throw Error(JSON.stringify(routed));
    const publication = routed.value;
    const notes = createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: f.store, publicationService: publication });
    const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: notes, publicationService: publication, now: () => later });
    const opened = await publication.open({ sourceId: bookId, format: "epub", relativePath: f.document.source.path }, ctx(), { expectedSha256: f.document.source.sha256 });
    if (!opened.ok) throw Error(JSON.stringify(opened));
    const locators = [];
    try {
      for (const section of opened.value.content!()) {
        const root = document.createElement("div");
        const render = (node: PublicationContentNode): Node => {
          if (node.kind === "text") return document.createTextNode(node.text);
          const element = document.createElement(node.kind === "image" ? "img" : node.tag);
          if (node.kind === "element") for (const child of node.children) element.appendChild(render(child));
          return element;
        };
        for (const node of section.nodes) root.appendChild(render(node));
        const map = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
        const start = map.text.indexOf("📚"); const locator = captureEpubTextLocatorAt(map, start, start + 2, "highlight");
        if (!locator) throw Error("fixture could not capture emoji UTF16 range");
        locators.push(locator);
      }
    } finally { expect((await opened.value.close(ctx())).ok).toBe(true); }
    expect(locators).toHaveLength(3);
    const ids = [annotationId, otherAnnotationId, "33333333-1234-4234-8234-123456789abc"];
    const hashes = new Map<string, string>();
    for (const index of [2, 0, 1]) {
      const current = readDocument(f.vault);
      const result = await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId: ids[index],
        expectedRevision: current.revision, expectedSource: current.source, locator: locators[index], sectionPath: [`Display ${3 - index}`] }), ctx());
      expect(result).toMatchObject({ ok: true, value: { kind: "annotation-created", placement: { kind: "source-order" } } });
      if (!result.ok || result.value.kind !== "annotation-created") throw Error(JSON.stringify(result));
      hashes.set(ids[index], result.value.entryHash);
      const parsed = await notes.load(bookId, ctx()); if (!parsed.ok) throw Error(JSON.stringify(parsed));
      for (const unit of parsed.value.units) expect(unit.entryHash).toBe(hashes.get(unit.annotationId));
    }
    const result = await notes.load(bookId, ctx());
    expect(result.ok && result.value.units.map(unit => unit.annotationId)).toEqual(ids);
    const raw = f.vault.files.get(notePath)!;
    expect(decoder.decode(raw)).toContain("# Synthetic\n");
    expect(decoder.decode(raw)).toContain("*Display 3 · 2026-10-03 00:00 UTC*\n");
    expect(decoder.decode(raw)).not.toContain("## Display 3");
    expect(readDocument(f.vault).revision).toBe(6);
    equalBytes(f.vault.files.get(sourcePath), source);
    expect(stages(f.vault)).toEqual([]);
    const before = Uint8Array.from(raw);
    expect((await service.reconcile(bookId, ctx())).ok).toBe(true);
    equalBytes(f.vault.files.get(notePath), before);
  });
  it.each(["duplicate-spine", "split-surrogate", "source-mismatch"])("does not invent a source position for actual EPUB %s", async mode => {
    const zip = await JSZip.loadAsync(await syntheticEpub());
    zip.file("OEBPS/chapter.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Emoji</title></head><body><p>a📚b</p></body></html>');
    if (mode === "duplicate-spine") {
      const opf = await zip.file("OEBPS/content.opf")!.async("string");
      zip.file("OEBPS/content.opf", opf.replace('<itemref idref="chapter"/>', '<itemref idref="chapter"/><itemref idref="chapter"/>'));
    }
    const source = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
    const f = await fixture(undefined, source);
    const payload = { href: "OEBPS/chapter.xhtml", range: { unit: "utf16", start: mode === "split-surrogate" ? 2 : 1, end: mode === "split-surrogate" ? 4 : 3 },
      quote: { normalization: "safe-content-utf16-v1", exact: "📚", prefix: "a", suffix: "b" } };
    putDocument(f.vault, { ...f.document, annotations: [{ ...f.document.annotations[0], projectionState: "pending", excerpt: "📚", locator: { kind: "epub-text", ...payload } }] });
    f.vault.files.delete(notePath);
    const routed = createPublicationService("actual-unknown-order", { adapters: [new EpubPublicationAdapter(f.vault)] });
    if (!routed.ok) throw Error(JSON.stringify(routed));
    const notes = createV3BookNotes({ vaultAdapter: f.vault, workspaceStore: f.store, publicationService: routed.value });
    if (mode !== "source-mismatch") {
      const opened = await routed.value.open({ sourceId: bookId, format: "epub", relativePath: f.document.source.path }, ctx(), { expectedSha256: f.document.source.sha256 });
      if (!opened.ok) throw Error(JSON.stringify(opened));
      try {
        expect(opened.value.content!().some(section => section.sourceHref === payload.href)).toBe(true);
        const resolution = await opened.value.resolveLocator({ kind: "epub-text", payload }, ctx());
        if (mode === "duplicate-spine") expect(resolution).toMatchObject({ ok: true, value: { status: "ambiguous", reason: "duplicate-spine-href" } });
        else {
          expect(resolution.ok).toBe(true);
          expect(resolution.ok && (resolution.value.status !== "exact" || resolution.value.payload.start !== payload.range.start)).toBe(true);
        }
      } finally { expect((await opened.value.close(ctx())).ok).toBe(true); }
    }
    if (mode === "source-mismatch") f.vault.files.set(sourcePath, bytes("changed source bytes"));
    const result = await notes.patch({ bookId, annotationId, precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: timestamp, excerpt: "📚", chapterTitle: "Display" } }, ctx());
    if (mode === "source-mismatch") {
      expect(result).toMatchObject({ ok: false, error: { code: "source-changed" } });
      expect(f.vault.files.has(notePath)).toBe(false);
    } else {
      expect(result).toMatchObject({ ok: true, value: { placement: { kind: "safe-append", reason: "unproved-position" } } });
      equalBytes(f.vault.files.get(sourcePath), source);
    }
  });

});
