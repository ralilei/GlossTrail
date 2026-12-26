import type { Vault } from "obsidian";
import { expect, it, vi } from "vitest";
import { exportBackupArchive } from "../src/data/backup-transfer";
import { holdBackupSource, openBackupArchiveSource, releaseBackupSource } from "../src/data/backup-source";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { observeBookRecordImport, recordImportPaths, recordImportTerminal } from "../src/data/book-record-import-evidence";
import { createEmptyBookNoteV3, parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { createDomainError, errorResult, okResult, type Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { ordinaryHighlightArtifact } from "../src/data/highlight-transaction";
import type { BookRecordImportSelection } from "../src/data/library-record-import";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { decodeEpubLocatorV3, encodeEpubLocatorV3 } from "../src/data/v3-models";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { openBookRecordImportArtifacts } from "../src/data/workspace-artifacts-record-import";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const take = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = (value: Uint8Array) => JSON.parse(new TextDecoder().decode(value));
const tempDirectory = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.TMPDIR;
const time = "2026-11-18T00:00:00.000Z";
const state = (bookId: string) => ({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 });
const pointLocator = (wire: unknown) => {
  const decoded = decodeEpubLocatorV3(wire);
  if (!decoded.ok) throw new Error("Invalid fixture locator");
  const { payload } = decoded.value;
  const point = encodeEpubLocatorV3({ ...decoded.value, payload: { ...payload, range: { ...payload.range, end: payload.range.start },
    quote: { ...payload.quote, exact: "" } } });
  if (!point.ok) throw new Error("Invalid fixture bookmark point: " + JSON.stringify(point.issues));
  return point.value;
};

async function fixture(crossId = true, preserveHistorical = false, foreignWorkspace = crossId, alternate = false,
  contents?: "empty" | "with-bookmark" | "omitted-note", profile: "workspace" | "full" = "full", desktopRestore = false) {
  const from = await createG4RuntimeFixture("normal", 2, 2, "embedded");
  const targetMarker = decode(from.vault.files.get(V3_MARKER)!);
  const historicalWorkspaceId = targetMarker.workspaceId;
  const bookId = crossId ? crypto.randomUUID() : from.bookId;
  const workspaceId = foreignWorkspace ? crypto.randomUUID() : historicalWorkspaceId;
  const target = { workspaceId, bookId, expectedSource: { ...from.book.source, path: "library/existing.epub" } };
  const locator = from.book.annotations[0].locator;
  const savedState = contents === "empty" ? state(from.bookId) : { ...state(from.bookId), revision: 2, lastOpenedAt: time,
    portableView: { readingMode: "paged" }, resume: { locator, updatedAt: time, progress: contents === "with-bookmark" ? 0 : 0.61 } };
  from.vault.files.set(`${V3_ROOT}/workspace/states/${from.bookId}.json`, encode(savedState));
  if (contents === "empty" || contents === "omitted-note") {
    from.vault.files.set(`${V3_ROOT}/workspace/books/${from.bookId}.json`, encode({ ...from.book, annotations: [], bookmarks: [] }));
    if (contents === "omitted-note") {
      const { bookNoteOwnership: _ownership, ...legacy } = targetMarker;
      from.vault.files.set(V3_MARKER, encode({ ...legacy, schemaVersion: 1 }));
      from.vault.files.delete(from.notePath);
      // Model an independent legacy archive source, not a marker modified under the
      // fixture's completed modern import journals, which correctly forbid backup.
      const artifacts = `${V3_ROOT}/workspace/artifacts/`;
      for (const path of from.vault.files.keys()) if (path.startsWith(artifacts)) from.vault.files.delete(path);
      for (const path of from.vault.dirs) if (path.startsWith(artifacts)) from.vault.dirs.delete(path);
    } else from.vault.files.set(from.notePath, createEmptyBookNoteV3(from.bookId, from.book.metadata.title));
  } else if (contents === "with-bookmark") {
    const bookmark = { bookmarkId: crypto.randomUUID(), locator: pointLocator(locator), createdAt: time };
    from.vault.files.set(`${V3_ROOT}/workspace/books/${from.bookId}.json`, encode({ ...from.book, bookmarks: [bookmark] }));
  }
  const epub = from.vault.files.get(`${V3_ROOT}/${from.book.source.path}`)!;
  if (alternate) {
    const path = `${V3_ROOT}/workspace/books/${from.otherBookId}.json`, original = decode(from.vault.files.get(path)!);
    from.vault.files.set(path, encode({ ...original, source: { ...from.book.source, path: original.source.path } }));
    from.vault.files.set(`${V3_ROOT}/${original.source.path}`, epub);
    from.vault.files.set(`${V3_ROOT}/workspace/states/${from.otherBookId}.json`, encode({ ...savedState, bookId: from.otherBookId, resume: { locator, updatedAt: time, progress: 0.24 } }));
  }
  const sourceStore = contents === "omitted-note" ? new V3WorkspaceStore(from.vault) : from.store;
  if (contents === "omitted-note") take(await sourceStore.validateExistingWorkspace(g4FixtureContext(), historicalWorkspaceId));
  const sourceService = createV3ReaderDataService({ workspaceStore: sourceStore, bookNotes: from.notes, publicationService: from.publication, vaultAdapter: from.vault });
  const backup = take(await sourceService.createBackup!(alternate ? { profile } : { profile, bookId: from.bookId }, g4FixtureContext(alternate ? undefined : from.bookId)));
  const archive = take(await exportBackupArchive(from.vault, backup.root, g4FixtureContext()));
  const selection: BookRecordImportSelection = { kind: "archive", name: archive.fileName, archive: { size: archive.bytes.length,
    read: async (start, length, context) => okResult(context.operationId, archive.bytes.slice(start, start + length)) } };
  const disk = retirementDiskVault({ desktopApp: false, desktopRestore, tempDirectory });
  const ctx = g4FixtureContext(bookId), all = g4FixtureContext();
  const epubPath = `${V3_ROOT}/${target.expectedSource.path}`, bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`;
  const notePath = `${V3_ROOT}/notes/existing.md`, statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
  const note = createEmptyBookNoteV3(bookId, from.book.metadata.title);
  const book = { ...from.book, bookId, revision: 2, source: target.expectedSource, note: { ...from.book.note, path: "notes/existing.md" },
    annotations: [], bookmarks: [], libraryMetadata: { tags: ["keep"], removedFromLibraryAt: time, completedAt: time } };
  for (const dir of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${dir}`);
  disk.write(V3_MARKER, encode({ ...targetMarker, workspaceId }));
  disk.write(epubPath, epub); disk.write(bookPath, encode(book)); disk.write(notePath, note); disk.write(statePath, encode(state(bookId)));
  for (const [path, bytes] of from.vault.files) {
    if (!path.startsWith(`${backup.root}/`)) continue;
    disk.mkdir(path.slice(0, path.lastIndexOf("/"))); disk.write(path, bytes);
  }
  if (preserveHistorical) {
    disk.write(`${V3_ROOT}/workspace/books/${from.bookId}.json`, encode(from.book));
    disk.write(`${V3_ROOT}/workspace/states/${from.bookId}.json`, encode(savedState));
    disk.write(from.notePath, from.vault.files.get(from.notePath)!);
    disk.write(`${V3_ROOT}/${from.book.source.path}`, epub);
  }
  async function start(adapter = disk.adapter) {
    const store = new V3WorkspaceStore(adapter);
    take(await store.validateExistingWorkspace(all, workspaceId));
    const service = createV3ReaderDataService({ workspaceStore: store, publicationService: from.publication, vaultAdapter: adapter });
    return { store, service };
  }
  return { ...(await start()), start, disk, ctx, all, from, sourceService, target, selection, backup, bookId, workspaceId,
    epubPath, bookPath, notePath, statePath, book, note, epub,
    close: () => { sourceService.dispose?.(); from.service.dispose?.(); disk.dispose(); } };
}

it.each(["workspace", "full"] as const)("lists only same-edition %s backups, without opening EPUBs or issuing writes", async profile => {
  const f = await fixture(true, false, true, false, undefined, profile);
  try {
    // A real unrelated single-book package coexists in the Vault, not merely another option in the UI.
    const other = take(await f.sourceService.createBackup!({ profile, bookId:f.from.otherBookId }, g4FixtureContext(f.from.otherBookId)));
    for (const [path, bytes] of f.from.vault.files) {
      if (!path.startsWith(`${other.root}/`)) continue;
      f.disk.mkdir(path.slice(0, path.lastIndexOf("/"))); f.disk.write(path, bytes);
    }
    const list = f.service.listBookRecordImportBackups!;
    const start = f.disk.calls.length;
    expect(take(await list(f.target, f.ctx)).map(item => item.root)).toEqual([f.backup.root]);
    const otherEdition = { ...f.target, expectedSource:{...f.target.expectedSource, sha256:"0".repeat(64)} };
    expect(take(await list(otherEdition, f.ctx))).toEqual([]);
    const observed = f.disk.calls.slice(start);
    expect(observed.filter(call => call.method === "read" && /\.(epub|md)$/i.test(call.path))).toEqual([]);
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

async function retainFirstHighlight(f: Awaited<ReturnType<typeof fixture>>, settled = false) {
  const { disk, store } = f, book = decode(disk.read(f.bookPath));
  const locator = decodeEpubLocatorV3(f.from.book.annotations[0].locator);
  if (!locator.ok) throw new Error("Invalid fixture locator");
  const annotationId = crypto.randomUUID();
  const paths = await ordinaryHighlightArtifact(V3_ROOT, f.workspaceId, book.bookId, "create", annotationId);
  const notes = createV3BookNotes({ vaultAdapter: disk.adapter, workspaceStore: store });
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: f.from.publication, vaultAdapter: disk.adapter });
  const before = [f.bookPath, f.notePath, f.statePath].map(path => disk.read(path));
  const fault = settled
    ? vi.spyOn(disk.adapter, "removeSettledWorkingCopy").mockResolvedValueOnce(errorResult(f.ctx.operationId, createDomainError("unsupported")))
    : vi.spyOn(disk.adapter, "activateExistingHighlightBookIfUnchanged").mockResolvedValueOnce(errorResult(f.ctx.operationId, createDomainError("failed")));
  try {
    expect(await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId: book.bookId, annotationId,
      expectedRevision: book.revision, expectedSource: book.source, locator: locator.value, sectionPath: ["G4 Chapter"] }), f.ctx))
      .toMatchObject(settled ? { ok: true } : { ok: false, error: { code: "partial" } });
    const [{ path: evidence }, { path: terminal }] = paths.slots;
    expect(disk.exists(evidence)).toBe(true);
    expect(disk.exists(terminal)).toBe(settled);
    if (!settled) expect([f.bookPath, f.notePath, f.statePath].map(path => disk.read(path))).toEqual(before);
    return { evidence, terminal };
  } finally { fault.mockRestore(); service.dispose?.(); }
}

function publicationWrites(f: Awaited<ReturnType<typeof fixture>>, after: number) {
  return f.disk.calls.slice(after).filter(item => ["create", "mkdir", "process", "rename", "write", "copy", "delete", "retire-file", "rmdir",
    "native-rmdir", "trash", "trash-local"].includes(item.method));
}

it("does not preview a pristine-looking target with retained first highlight evidence after restart", async () => {
  const f = await fixture();
  try {
    const { evidence } = await retainFirstHighlight(f);
    const retained = f.disk.read(evidence);
    f.service.dispose?.();
    const rebuilt = await f.start();
    try {
      const start = f.disk.calls.length;
      expect(await rebuilt.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(publicationWrites(f, start)).toEqual([]);
      expect(f.disk.read(evidence)).toEqual(retained);
    } finally { rebuilt.service.dispose?.(); }
  } finally { f.close(); }
});

it("rechecks for retained first highlight evidence before using an issued complete import token", async () => {
  const f = await fixture();
  try {
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    await retainFirstHighlight(f);
    const start = f.disk.calls.length;
    expect(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(f.note));
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toBeNull();
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not treat historical BookId vacancy as established while its own first highlight is pending", async () => {
  const f = await fixture(true, false, false);
  try {
    const bookId = f.from.bookId, bookPath = `${V3_ROOT}/workspace/books/${bookId}.json`, statePath = `${V3_ROOT}/workspace/states/${bookId}.json`;
    const notePath = f.from.notePath, epubPath = `${V3_ROOT}/${f.from.book.source.path}`;
    f.disk.write(epubPath, f.epub);
    f.disk.write(bookPath, encode({ ...f.from.book, annotations: [] }));
    f.disk.write(notePath, createEmptyBookNoteV3(bookId, f.from.book.metadata.title));
    f.disk.write(statePath, encode(state(bookId)));
    const { evidence } = await retainFirstHighlight({ ...f, bookId, bookPath, notePath, statePath, ctx: g4FixtureContext(bookId) });
    const retained = f.disk.read(evidence);
    for (const path of [bookPath, notePath, statePath, epubPath]) f.disk.removeFile(path);
    const start = f.disk.calls.length;
    expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(f.disk.read(evidence)).toEqual(retained);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(f.note));
  } finally { f.service.dispose?.(); f.close(); }
});

it("stops before the first canonical import write if highlight evidence arrives after the import journal", async () => {
  const f = await fixture();
  try {
    const { evidence } = await retainFirstHighlight(f), retained = f.disk.read(evidence);
    // Emulate the arrival of the other instance's already-authored evidence during commit.
    f.disk.removeFile(evidence);
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const journal = recordImportPaths(f.disk.adapter, f.bookId).journal;
    const own = f.disk.host.createBinary.bind(f.disk.host);
    const create = vi.spyOn(f.disk.host, "createBinary").mockImplementation(async (path, bytes) => {
      const receipt = await own(path, bytes);
      if (path === journal) f.disk.write(evidence, retained);
      return receipt;
    });
    const canonicals = [f.notePath, f.statePath, f.bookPath], before = canonicals.map(path => f.disk.read(path));
    const start = f.disk.calls.length;
    try {
      expect(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(f.disk.read(evidence)).toEqual(retained);
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))?.settled).toBe(false);
      expect(canonicals.map(path => f.disk.read(path))).toEqual(before);
      expect(publicationWrites(f, start).filter(item => canonicals.includes(item.path))).toEqual([]);
    } finally { create.mockRestore(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it.each([{ cross: false, foreignWorkspace: false }, { cross: true, foreignWorkspace: false }, { cross: true, foreignWorkspace: true }])
("preserves current shelf, EPUB and identity (cross-BookId=$cross cross-workspace=$foreignWorkspace)", async ({ cross, foreignWorkspace }) => {
  const f = await fixture(cross, false, foreignWorkspace);
  try {
    const { service, target, ctx } = f;
    const source: BookRecordImportSelection = cross ? f.selection : { kind: "vault", root: f.backup.root };
    expect(take(await service.listBookRecordImportBackups!(target, ctx)).map(item => item.root)).toContain(f.backup.root);
    const before = f.disk.calls.length;
    const result = take(await service.previewBookRecordImport!(target, source, ctx));
    expect(result).toMatchObject([{ bookId: f.from.bookId, annotations: 1, savedPosition: true, token: expect.any(String) }]);
    expect(f.disk.calls.slice(before).filter(item => ["create", "process", "rename", "write"].includes(item.method))).toEqual([]);
    expect(take(await service.commitBookRecordImport!(target, result[0].token!, ctx))).toEqual({
      kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId,
    });
    expect(f.disk.read(f.epubPath)).toEqual(f.epub);
    expect(decode(f.disk.read(f.bookPath))).toMatchObject({ ...f.book, annotations: f.from.book.annotations, revision: 3, updatedAt: expect.any(String) });
    expect(decode(f.disk.read(f.statePath))).toMatchObject({ bookId: f.bookId, revision: 1, portableView: { readingMode: "paged" }, lastOpenedAt: time,
      resume: { locator: f.from.book.annotations[0].locator, updatedAt: time, progress: 0.61 } });
    const noteRaw = f.disk.read(f.notePath), noteText = new TextDecoder().decode(noteRaw);
    expect(noteText).toContain(f.from.freeArea);
    const note = await parseSemanticBookNoteV3(noteRaw, target.bookId, target.workspaceId);
    expect(note.ok && note.value.units.map(unit => [unit.annotationId, unit.noteMarkdown])).toEqual([
      [f.from.annotationId, expect.stringContaining("G4 用户原始笔记")],
    ]);
    const { root, journal, terminal } = recordImportPaths(f.disk.adapter, f.bookId);
    const orderedWrites = publicationWrites(f, before).filter(item => item.method !== "mkdir");
    expect(orderedWrites.map(item => [item.method, item.path])).toEqual([
      ["create", journal], ["process", f.notePath], ["process", f.statePath], ["process", f.bookPath], ["create", terminal],
    ]);
    expect(Array.from(f.disk.read(terminal))).toEqual(Array.from(await recordImportTerminal(f.disk.read(journal))));
    expect(take(await f.disk.adapter.list(root, ctx)).map(item => item.path).sort()).toEqual([journal, terminal].sort());
    expect(f.disk.measure().trashBytes).toBe(0);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, ctx))?.settled).toBe(true);
    expect(await inspectBootstrapResponsibilities(f.disk.adapter, f.all)).toMatchObject({ ok: true });
    expect(await f.store.inspectBackup!({ profile: "workspace", bookId: f.bookId }, ctx)).toMatchObject({ ok: true });
    expect(await service.commitBookRecordImport!(target, result[0].token!, ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    const recheck = f.disk.calls.length;
    const [identical] = take(await service.previewBookRecordImport!(target, source, ctx));
    expect(identical).toMatchObject({ bookId: f.from.bookId, alreadyCurrent: true, annotations: 1, savedPosition: true });
    expect(identical.token).toBeUndefined();
    expect(identical.replacement).toBeUndefined();
    expect(publicationWrites(f, recheck)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("exposes separate byte-matching BookIds and imports only the explicitly selected history", async () => {
  const f = await fixture(true, false, false, true);
  try {
    const options = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(options.map(item => item.bookId).sort()).toEqual([f.from.bookId, f.from.otherBookId].sort());
    expect(options.every(item => item.token)).toBe(true);
    expect(decode(f.disk.read(f.statePath))).toEqual(state(f.bookId));
    const chosen = options.find(item => item.bookId === f.from.otherBookId)!;
    take(await f.service.commitBookRecordImport!(f.target, chosen.token!, f.ctx));
    expect(decode(f.disk.read(f.bookPath)).annotations).toEqual([]);
    expect(decode(f.disk.read(f.statePath)).resume.progress).toEqual(0.24);
    const start = f.disk.calls.length;
    const mixed = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(mixed.find(item => item.bookId === f.from.otherBookId)).toMatchObject({ alreadyCurrent: true });
    expect(mixed.find(item => item.bookId === f.from.bookId)?.alreadyCurrent).toBeUndefined();
    expect(mixed.find(item => item.bookId === f.from.bookId)?.replacement?.token).toEqual(expect.any(String));
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not adopt a historical BookId while its independent records remain", async () => {
  const f = await fixture(true, true);
  try {
    const before = f.disk.calls.length;
    expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.disk.calls.slice(before).filter(item => ["create", "process", "rename", "write"].includes(item.method))).toEqual([]);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(f.note));
  } finally { f.service.dispose?.(); f.close(); }
});

it("refuses wrong EPUB bytes and an independently edited Note before any publication", async () => {
  const f = await fixture();
  try {
    const { service, target, selection, ctx } = f;
    const changedEpub = f.epub.slice(); changedEpub[0] ^= 0xff;
    f.disk.write(f.epubPath, changedEpub);
    expect(await service.previewBookRecordImport!(target, selection, ctx)).toMatchObject({ ok: false, error: { code: "source-changed" } });
    f.disk.write(f.epubPath, f.epub);
    const [candidate] = take(await service.previewBookRecordImport!(target, selection, ctx));
    const independent = new TextEncoder().encode(`${new TextDecoder().decode(f.note)}My note which arrived after preview`);
    f.disk.write(f.notePath, independent);
    const start = f.disk.calls.length;
    expect(await service.commitBookRecordImport!(target, candidate.token!, ctx)).toMatchObject({ ok: false,
      error: { code: "stale", cause: { kind: "book-record-target-changed" } } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(independent));
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, ctx))).toBeNull();
  } finally { f.service.dispose?.(); f.close(); }
});

async function gapFixture(pristine = false, profile: "workspace" | "full" = "full", desktopRestore = false) {
  const f = await fixture(false, false, false, false, undefined, profile, desktopRestore);
  const target = { ...f.target, expectedSource: f.from.book.source }, notePath = f.from.notePath;
  f.disk.removeFile(f.notePath); f.disk.removeFile(f.epubPath);
  f.disk.write(`${V3_ROOT}/${target.expectedSource.path}`, f.epub);
  f.disk.write(f.bookPath, encode(pristine ? { ...f.from.book, annotations: [] } : f.from.book));
  f.disk.write(notePath, pristine ? f.note : f.from.vault.files.get(notePath)!);
  return { ...f, target, notePath };
}

it.each(["note", "state", "duplicate", "another-object", "wrong-event", "changed"] as const)(
  "recognizes only its own late SDK record creation during gap recovery: %s", async delay => {
  const f = await gapFixture();
  try {
    const { disk, target, notePath, statePath } = f;
    disk.removeFile(notePath);
    disk.removeFile(statePath);
    const [choice] = take(await f.service.previewBookRecordImport!(target, f.selection, f.ctx));
    expect(choice.missingOnly).toEqual(["note", "state"]);
    const delayed = delay === "state" ? statePath : notePath;
    let pending: { path: string } | undefined, notified = 0;
    const start = disk.calls.length, listeners = disk.listenerCount();
    disk.state.delayCreate = node => {
      if (node.path !== delayed) return false;
      pending = node;
      return true;
    };
    disk.state.beforeSourceRead = path => {
      if (!pending || path !== delayed) return;
      const file = pending;
      pending = undefined;
      notified++;
      if (delay === "another-object") disk.replaceIdentity(path, disk.read(path));
      if (delay === "changed") disk.write(path, Uint8Array.of(7));
      disk.emit("create", delay === "wrong-event" ? { ...file } : file);
      if (delay === "duplicate") disk.emit("create", file);
    };
    const result = await f.service.commitBookRecordImport!(target, choice.token!, f.ctx);
    expect(notified).toBe(1);
    expect(disk.listenerCount()).toBe(listeners);
    const writes = disk.calls.slice(start).filter(call => call.method === "create").map(call => call.path);
    if (delay === "note" || delay === "state") {
      expect(result.ok).toBe(true);
      expect(writes).toEqual([notePath, statePath]);
    } else {
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(writes).toEqual([notePath]);
      expect(disk.exists(statePath)).toBe(false);
    }
  } finally { f.close(); }
});

for (const desktop of [true, false]) {
  it("does not revoke State recovery for another book's Note edit on " + (desktop ? "desktop" : "SDK"), async () => {
    const f = await gapFixture(false, "full", desktop);
    try {
      const { disk, target, statePath } = f;
      const other = V3_ROOT + "/notes/other.md";
      disk.write(other, createEmptyBookNoteV3(f.from.otherBookId, "Other"));
      disk.removeFile(statePath);
      const [choice] = take(await f.service.previewBookRecordImport!(target, f.selection, f.ctx));
      expect(choice.missingOnly).toEqual(["state"]);
      const edit = () => {
        disk.write(other, Uint8Array.from([...disk.read(other), 10, 10]));
        disk.emit("modify", disk.lookup(other));
      };
      const original = disk.read(other);
      if (desktop) {
        let probes = 0;
        disk.state.beforeExists = path => { if (path === statePath && ++probes === 2) edit(); };
      } else {
        const exists = disk.adapter.exists.bind(disk.adapter);
        let probes = 0;
        disk.adapter.exists = async (path, op) => {
          const answer = await exists(path, op);
          if (path === statePath && ++probes === 3) edit();
          return answer;
        };
      }
      const result = await f.service.commitBookRecordImport!(target, choice.token!, f.ctx);
      expect([...disk.read(other)]).toEqual([...original, 10, 10]);
      expect(result.ok).toBe(true);
      expect(disk.exists(statePath)).toBe(true);
    } finally { f.close(); }
  });

  it("does not sign off changed first-member bytes without a delivered event on " + (desktop ? "desktop" : "SDK"), async () => {
    const f = await gapFixture(false, "full", desktop);
    try {
      const { disk, notePath, statePath } = f;
      disk.removeFile(notePath);
      disk.removeFile(statePath);
      const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(choice.missingOnly).toEqual(["note", "state"]);
      const read = disk.adapter.read.bind(disk.adapter), start = disk.calls.length;
      let seen = 0;
      // Model synchronization that has silently changed only the bytes visible to the SDK.
      // The first placement has finished before the later operation sees the change.
      const exists = disk.adapter.exists.bind(disk.adapter);
      let switched = false;
      disk.adapter.exists = async (path, op) => {
        if (path === statePath && disk.exists(notePath)) switched = true;
        return exists(path, op);
      };
      disk.adapter.read = async (path, op) => {
        const result = await read(path, op);
        if (result.ok && path === notePath && switched) {
          const newer = result.value.slice();
          newer[newer.length - 1] ^= 1;
          seen++;
          return okResult(op.operationId, newer);
        }
        return result;
      };
      const result = await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx);
      expect(switched).toBe(true);
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(seen).toBeGreaterThan(0);
      expect(disk.calls.slice(start).filter(call => [statePath, notePath].includes(call.path)
        && ["create", "copy"].includes(call.method)).map(call => call.path)).toEqual([notePath]);
      expect(disk.exists(statePath)).toBe(false);
    } finally { f.close(); }
  });

  it.each(["delete", "modify", "stable"] as const)(
    "protects a restored Note until the State is complete on " + (desktop ? "desktop" : "SDK") + ": %s", async change => {
    const f = await gapFixture(false, "full", desktop);
    try {
      const { disk, notePath, statePath } = f;
      disk.removeFile(notePath);
      disk.removeFile(statePath);
      const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(choice.missingOnly).toEqual(["note", "state"]);
      const exists = disk.adapter.exists.bind(disk.adapter);
      const start = disk.calls.length, listeners = disk.listenerCount();
      let triggered = false;
      disk.adapter.exists = async (path, context) => {
        if (!triggered && path === statePath && disk.exists(notePath)) {
          triggered = true;
          const note = disk.lookup(notePath);
          if (change === "delete") disk.removeFile(notePath);
          if (change === "modify") disk.write(notePath, encode({ external: true }));
          if (change !== "stable") disk.emit(change, note);
        }
        return exists(path, context);
      };
      const result = await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx);
      expect(triggered).toBe(true);
      expect(disk.listenerCount()).toBe(listeners);
      const writes = disk.calls.slice(start).filter(call => [statePath, notePath].includes(call.path)
        && ["create", "copy"].includes(call.method)).map(call => call.path);
      if (change === "stable") {
        expect(result.ok).toBe(true);
        expect(writes).toEqual([notePath, statePath]);
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(writes).toEqual([notePath]);
        expect(disk.exists(statePath)).toBe(false);
        if (change === "delete") expect(disk.exists(notePath)).toBe(false);
        else expect([...disk.read(notePath)]).toEqual([...encode({ external: true })]);
      }
    } finally { f.close(); }
  });

  it.each(["marker", "book", "source", "second-owner", "moved-note", "unrelated"] as const)(
    "invalidates gap restoration on a late %s event before " + (desktop ? "desktop copy" : "SDK create"), async change => {
    const f = await gapFixture(false, "full", desktop);
    try {
      const { disk, target, notePath } = f;
      disk.removeFile(notePath);
      const [choice] = take(await f.service.previewBookRecordImport!(target, f.selection, f.ctx));
      expect(choice.missingOnly).toEqual(["note"]);
      const changed = change === "source" ? V3_ROOT + "/" + target.expectedSource.path
        : change === "book" ? f.bookPath : change === "marker" ? V3_MARKER : f.statePath;
      const node = disk.lookup(changed), stat = { ...node.stat }, held = disk.read(changed);
      const start = disk.calls.length, listeners = disk.listenerCount();
      let events = 0;
      const inject = () => {
        events++;
        if (change === "second-owner") {
          const claim = V3_ROOT + "/workspace/books/" + f.from.otherBookId + ".json";
          disk.write(claim, encode({ ...f.from.book, bookId: f.from.otherBookId, source: { ...f.from.book.source, path: "library/other.epub" } }));
          disk.emit("create", disk.lookup(claim));
        } else if (change === "moved-note") {
          const moved = V3_ROOT + "/notes/moved.md";
          disk.write(moved, f.from.vault.files.get(notePath)!);
          disk.emit("create", disk.lookup(moved));
        } else disk.emit("modify", node);
      };
      if (desktop) {
        let probes = 0;
        disk.state.beforeExists = path => { if (path === notePath && ++probes === 2) inject(); };
      } else {
        const create = disk.adapter.create.bind(disk.adapter);
        disk.adapter.create = async (...args) => {
          if (args[0] === notePath) inject();
          return create(...args);
        };
      }
      const result = await f.service.commitBookRecordImport!(target, choice.token!, f.ctx);
      expect(events).toBe(1);
      expect(disk.lookup(changed)).toBe(node);
      expect(node.stat).toEqual(stat);
      expect(disk.read(changed)).toEqual(held);
      expect(disk.listenerCount()).toBe(listeners);
      const writes = disk.calls.slice(start).filter(call => call.path === notePath && ["create", "copy"].includes(call.method));
      if (change === "unrelated") {
        expect(result.ok).toBe(true);
        expect(writes).toEqual([{ method: desktop ? "copy" : "create", path: notePath }]);
      } else {
        expect(writes).toEqual([]);
        expect(disk.exists(notePath)).toBe(false);
        expect(result.ok).toBe(false);
      }
    } finally { f.close(); }
  });
}

it("blocks preview and a prior same-book gap authorization when retained highlight evidence is present", async () => {
  const f = await gapFixture(true);
  try {
    const { evidence } = await retainFirstHighlight(f), retained = f.disk.read(evidence);
    f.disk.removeFile(f.statePath);
    let start = f.disk.calls.length;
    expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    f.disk.removeFile(evidence);
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(candidate.missingOnly).toEqual(["state"]);
    f.disk.write(evidence, retained);
    start = f.disk.calls.length;
    expect(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(f.disk.exists(f.statePath)).toBe(false);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(f.note));
    expect(f.disk.read(evidence)).toEqual(retained);
  } finally { f.service.dispose?.(); f.close(); }
});

it("preserves valid retained settlement history while filling only a missing State", async () => {
  const f = await gapFixture(true);
  try {
    const { evidence, terminal } = await retainFirstHighlight(f, true);
    const unchanged = [f.notePath, f.bookPath, evidence, terminal], before = unchanged.map(path => f.disk.read(path));
    f.disk.removeFile(f.statePath);
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(candidate.missingOnly).toEqual(["state"]);
    take(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx));
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.61);
    expect(unchanged.map(path => f.disk.read(path))).toEqual(before);
  } finally { f.service.dispose?.(); f.close(); }
});

it("fills only the missing same-book State from an external archive and does not touch independent Note text", async () => {
  const f = await gapFixture();
  try {
    const updated = new TextEncoder().encode(`${new TextDecoder().decode(f.disk.read(f.notePath))}\nIndependent new local note text\n`);
    f.disk.write(f.notePath, updated); f.disk.removeFile(f.statePath);
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(candidate.missingOnly).toEqual(["state"]);
    take(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx));
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.61);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(updated));
    expect(decode(f.disk.read(f.bookPath))).toEqual(f.from.book);
  } finally { f.service.dispose?.(); f.close(); }
});

it("rejects an expanded gap set without restoring either unconfirmed file", async () => {
  const f = await gapFixture();
  try {
    f.disk.removeFile(f.statePath);
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(candidate.missingOnly).toEqual(["state"]);
    f.disk.removeFile(f.notePath);
    const start = f.disk.calls.length;
    expect(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx)).toMatchObject({ ok: false,
      error: { code: "stale", cause: { kind: "book-record-target-changed" } } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(take(await f.disk.adapter.exists(f.notePath, f.ctx))).toBe(false);
    expect(take(await f.disk.adapter.exists(f.statePath, f.ctx))).toBe(false);
  } finally { f.service.dispose?.(); f.close(); }
});

it("SDK proof rejects a file occupying the Note path during create dispatch, without writing other roles", async () => {
  const f = await gapFixture();
  try {
    f.disk.removeFile(f.notePath);
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, { kind: "vault", root: f.backup.root }, f.ctx));
    expect(candidate.missingOnly).toEqual(["note"]);
    const own = f.disk.adapter.create.bind(f.disk.adapter), occupant = new TextEncoder().encode("A newly arrived independent Note");
    const create = vi.spyOn(f.disk.adapter, "create").mockImplementation((path, bytes, context) => {
      if (path === f.notePath) f.disk.write(path, occupant);
      return own(path, bytes, context);
    });
    expect(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(create.mock.calls.map(([path]) => path)).toEqual([f.notePath]);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(occupant));
    expect(decode(f.disk.read(f.statePath))).toEqual(state(f.bookId));
    expect(decode(f.disk.read(f.bookPath))).toEqual(f.from.book);
  } finally { f.service.dispose?.(); f.close(); }
});

it("fences the incomplete tuple across services and continues only the original backup without rewriting its published Note", async () => {
  const f = await fixture();
  try {
    const { service, target, selection, ctx } = f;
    const [candidate] = take(await service.previewBookRecordImport!(target, selection, ctx));
    const activate = vi.spyOn(f.disk.adapter, "activateExistingReadingStateIfUnchanged");
    activate.mockResolvedValueOnce(errorResult(ctx.operationId, createDomainError("partial")));
    expect(await service.commitBookRecordImport!(target, candidate.token!, ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.disk.read(f.notePath)).not.toEqual(f.note);
    expect(decode(f.disk.read(f.bookPath))).toEqual(f.book);
    expect(decode(f.disk.read(f.statePath))).toEqual(state(f.bookId));
    service.dispose?.();
    const rebuilt = await f.start();
    expect(await rebuilt.service.loadReadingState(f.bookId, ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await rebuilt.store.inspectBackup!({ profile: "workspace", bookId: f.bookId }, ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(await inspectBootstrapResponsibilities(f.disk.adapter, f.all)).toMatchObject({ ok: false });
    const otherId = crypto.randomUUID(), other = { ...f.book, bookId: otherId, source: { ...f.book.source, path: 'library/other.epub' }, note: { ...f.book.note, path: 'notes/other.md' } };
    f.disk.write(`${V3_ROOT}/workspace/books/${otherId}.json`, encode(other)); f.disk.write(`${V3_ROOT}/workspace/states/${otherId}.json`, encode(state(otherId)));
    f.disk.write(`${V3_ROOT}/${other.source.path}`, f.epub); f.disk.write(`${V3_ROOT}/${other.note.path}`, createEmptyBookNoteV3(otherId, other.metadata.title));
    for (const profile of ['workspace', 'full'] as const) {
      const before = f.disk.calls.length;
      expect(await rebuilt.service.createBackup!({ profile }, f.all)).toMatchObject({ ok: false, error: { code: 'partial' } });
      expect(await rebuilt.service.createBackup!({ profile, bookId: f.bookId }, f.all)).toMatchObject({ ok: false, error: { code: 'partial' } });
      expect(f.disk.calls.slice(before).some(item => item.method === 'create' && item.path.endsWith('/backup-manifest.json'))).toBe(false);
    }
    // Request scope is authoritative even when the operation context has no bookId.
    expect(await rebuilt.service.createBackup!({ profile: 'full', bookId: otherId }, f.all)).toMatchObject({ ok: true });
    const noteWrites = f.disk.calls.filter(item => item.method === "process" && item.path === f.notePath).length;
    const [continuation] = take(await rebuilt.service.previewBookRecordImport!(target, selection, ctx));
    expect(continuation).toMatchObject({ continuing: true, bookId: f.from.bookId });
    take(await rebuilt.service.commitBookRecordImport!(target, continuation.token!, ctx));
    expect(f.disk.calls.filter(item => item.method === "process" && item.path === f.notePath)).toHaveLength(noteWrites);
    expect(await rebuilt.service.loadReadingState(f.bookId, ctx)).toMatchObject({ ok: true });
    expect(await inspectBootstrapResponsibilities(f.disk.adapter, f.all)).toMatchObject({ ok: true });
    expect(await rebuilt.service.createBackup!({ profile: 'full' }, f.all)).toMatchObject({ ok: true });
    rebuilt.service.dispose?.();
  } finally { f.service.dispose?.(); f.close(); }
});

const laterTime = "2026-11-24T10:00:00.000Z";
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const appendNote = (bytes: Uint8Array, line: string) => new TextEncoder().encode(`${text(bytes)}\n${line}\n`);
function setCurrentProgress(f: Awaited<ReturnType<typeof fixture>>, progress = 0.94) {
  f.disk.write(f.statePath, encode({ ...state(f.bookId), revision: 8, portableView: { readingMode: "scroll" }, lastOpenedAt: laterTime,
    resume: { locator: f.from.book.annotations[0].locator, progress, updatedAt: laterTime } }));
}

it("previews and explicitly replaces the whole cross-ID record, including position zero and both kinds of Markdown", async () => {
  const f = await fixture(true, false, true, false, "with-bookmark");
  try {
    const { evidence, terminal } = await retainFirstHighlight(f, true);
    const current = decode(f.disk.read(f.bookPath));
    const point = pointLocator(f.from.book.annotations[0].locator);
    current.bookmarks = [0, 1].map(() => ({ bookmarkId: crypto.randomUUID(), locator: point, createdAt: time }));
    f.disk.write(f.bookPath, encode(current));
    f.disk.write(f.notePath, appendNote(f.disk.read(f.notePath), "Current free text, not part of the backup"));
    setCurrentProgress(f);
    const untouched = [f.epubPath, V3_MARKER, evidence, terminal], contents = untouched.map(path => f.disk.read(path));
    const before = f.disk.calls.length;
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(candidate.token).toBeUndefined();
    expect(candidate.replacement).toMatchObject({ current: { annotations: 1, bookmarks: 2, note: "present", position: { progress: 0.94, updatedAt: laterTime } },
      backup: { annotations: 1, bookmarks: 1, note: "present", position: { progress: 0, updatedAt: time } } });
    expect(await f.service.commitBookRecordImport!(f.target, candidate.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(publicationWrites(f, before)).toEqual([]);
    take(await f.service.commitBookRecordReplacement!(f.target, candidate.replacement!.token, f.ctx));
    const nextBook = decode(f.disk.read(f.bookPath));
    const backedUp = decode(f.from.vault.files.get(`${V3_ROOT}/workspace/books/${f.from.bookId}.json`)!);
    expect(nextBook).toMatchObject({ ...current, revision: current.revision + 1, updatedAt: expect.any(String),
      annotations: f.from.book.annotations, bookmarks: backedUp.bookmarks });
    expect(decode(f.disk.read(f.statePath))).toMatchObject({ bookId: f.bookId, revision: 9, lastOpenedAt: time,
      portableView: { readingMode: "paged" }, resume: { progress: 0, updatedAt: time } });
    const md = f.disk.read(f.notePath), parsed = await parseSemanticBookNoteV3(md, f.bookId, f.workspaceId);
    expect(text(md)).toContain(f.from.freeArea);
    expect(text(md)).not.toContain("Current free text");
    expect(parsed.ok && parsed.value.units[0].noteMarkdown).toContain("G4 用户原始笔记");
    expect(untouched.map(path => f.disk.read(path))).toEqual(contents);
    const journal = take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx));
    expect(journal).toMatchObject({ settled: true, evidence: { version: 2, sequence: 1 } });
    expect(text(journal!.raw)).not.toContain("Current free text");
    expect(decode(journal!.raw).summary).toEqual({ annotations: 1, bookmarks: 2, note: "present",
      position: { updatedAt: laterTime, progress: 0.94 } });
    // Re-selecting the now-identical backup must not offer another destructive action.
    const start = f.disk.calls.length;
    const [identical] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(identical).toMatchObject({ alreadyCurrent: true, comparison: { current: { position: { progress: 0 } }, backup: { position: { progress: 0 } } } });
    expect(identical.token).toBeUndefined();
    expect(identical.replacement).toBeUndefined();
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("compares retained business timestamps by instant and leaves unrecorded dates unknown", async () => {
  const f = await fixture(false, false, false, false, "empty", "workspace");
  try {
    const bookmarkAt = "2023-01-01T00:00:00Z", resumedAt = "2023-01-01T00:00:00.123Z", finalizedAt = "2023-01-01T00:00:01.000Z";
    const bookmark = { bookmarkId: crypto.randomUUID(), locator: pointLocator(f.from.book.annotations[0].locator), createdAt: bookmarkAt };
    const baseState = { ...state(f.bookId), revision: 3, lastOpenedAt: laterTime, portableView: { readingMode: "scroll" } };
    f.disk.write(f.notePath, appendNote(f.note, "Markdown alone has no recorded edit date"));
    const view = async () => {
      const paths = [f.bookPath, f.statePath, f.notePath], before = paths.map(path => f.disk.read(path)), start = f.disk.calls.length;
      const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(choice.replacement?.backup).not.toHaveProperty("lastRecordedChange");
      expect(choice.replacement?.backup.note).toBe("empty");
      expect(publicationWrites(f, start)).toEqual([]);
      expect(paths.map(path => f.disk.read(path))).toEqual(before);
      return choice.replacement!.current;
    };
    f.disk.write(f.statePath, encode(baseState));
    expect(await view()).not.toHaveProperty("lastRecordedChange");
    f.disk.write(f.bookPath, encode({ ...f.book, bookmarks: [bookmark] }));
    expect((await view()).lastRecordedChange).toEqual({ at: "2023-01-01T00:00:00.000Z", source: "bookmark" });
    f.disk.write(f.statePath, encode({ ...baseState, resume: { locator: f.from.book.annotations[0].locator, updatedAt: resumedAt } }));
    expect((await view()).lastRecordedChange).toEqual({ at: resumedAt, source: "reading-position" });
    const tombstones = [{ annotationId: crypto.randomUUID(), status: "finalized", expectedEntryHash: `sha256:${"a".repeat(64)}`,
      createdAt: bookmarkAt, finalizedAt }];
    f.disk.write(f.bookPath, encode({ ...f.book, bookmarks: [bookmark], tombstones }));
    expect((await view()).lastRecordedChange).toEqual({ at: finalizedAt, source: "annotation-deletion" });
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not infer equality from a no-op replacement that preserves different tombstones", async () => {
  const f = await fixture();
  try {
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    take(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx));
    const current = decode(f.disk.read(f.bookPath));
    f.disk.write(f.bookPath, encode({ ...current, revision: current.revision + 1,
      tombstones: [{ annotationId: crypto.randomUUID(), status: "finalized", expectedEntryHash: "a".repeat(64), createdAt: time, finalizedAt: time }] }));
    const start = f.disk.calls.length;
    expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["portableView", "lastOpenedAt"] as const)("does not use a missing replacement writer as an equality proof when %s differs", async field => {
  const f = await fixture();
  try {
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    take(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx));
    Object.defineProperty(f.disk.adapter, "captureBookRecordImportArtifacts", { value: undefined });
    const [identical] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(identical).toMatchObject({ alreadyCurrent: true });
    const current = decode(f.disk.read(f.statePath));
    // These state fields are not shown in the compact preview summary.
    f.disk.write(f.statePath, encode({ ...current, ...(field === "portableView" ? { portableView: { readingMode: "scroll" } }
      : { lastOpenedAt: new Date(Date.parse(time) + 86_400_000).toISOString() }) }));
    const start = f.disk.calls.length;
    expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not allow replacement from a pristine import token", async () => {
  const f = await fixture();
  try {
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(candidate.replacement).toBeUndefined();
    expect(candidate.comparison).toMatchObject({ current: { annotations: 0, bookmarks: 0, note: "empty" },
      backup: { annotations: 1, bookmarks: 0, note: "present", position: { progress: 0.61, updatedAt: time } } });
    const start = f.disk.calls.length;
    expect(await f.service.commitBookRecordReplacement!(f.target, candidate.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(await f.service.commitBookRecordImport!(f.target, candidate.token!, f.ctx)).toMatchObject({ ok: true });
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["workspace", "full"] as const)("offers missing-only and explicit replacement from the selected same-book %s backup with no preceding write", async profile => {
  const f = await gapFixture(false, profile);
  try {
    f.disk.removeFile(f.notePath); setCurrentProgress(f);
    const selection = { kind: "selected-backup", root: f.backup.root, manifestSha256: f.backup.manifestSha256, bookId: f.bookId } as const;
    const retained = [f.statePath, f.bookPath, `${V3_ROOT}/${f.target.expectedSource.path}`];
    const original = retained.map(path => f.disk.read(path));
    const start = f.disk.calls.length;
    expect(take(await f.service.inspectBookAssets!({ root: selection.root, bookId: f.bookId }, f.ctx)))
      .toMatchObject({ status: "candidate", canReviewReadingRecords: true });
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    expect(choice).toMatchObject({ bookId: f.bookId, missingOnly: ["note"], token: expect.any(String), replacement: { token: expect.any(String) } });
    expect(publicationWrites(f, start)).toEqual([]);
    take(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx));
    expect(f.disk.read(f.notePath)).toEqual(f.from.vault.files.get(f.notePath));
    expect(retained.map(path => f.disk.read(path))).toEqual(original);
  } finally { f.service.dispose?.(); f.close(); }
});

it("reviews a real Note-body-only edit without an EPUB, without inferring a Note timestamp", async () => {
  const f = await gapFixture(false, "workspace");
  const notes = createV3BookNotes({ vaultAdapter: f.disk.adapter, workspaceStore: f.store });
  const editor = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: notes, publicationService: f.from.publication, vaultAdapter: f.disk.adapter });
  try {
    const source = `${V3_ROOT}/${f.target.expectedSource.path}`;
    f.disk.write(f.statePath, f.from.vault.files.get(f.statePath)!);
    const original = f.disk.read(f.notePath), before = [f.bookPath, f.statePath].map(path => f.disk.read(path));
    const [unit] = take(await notes.load(f.bookId, f.ctx)).units;
    const edited = take(await editor.apply(readerDataCommandForIntent({ kind: "edit-note", bookId: f.bookId, annotationId: unit.annotationId,
      expectedEntryHash: unit.entryHash, userMarkdown: "本地编辑的札记正文" }), f.ctx));
    expect(edited).toMatchObject({ kind: "note-updated", entryHash: expect.not.stringContaining(unit.entryHash) });
    expect(f.disk.read(f.notePath)).not.toEqual(original);
    expect([f.bookPath, f.statePath].map(path => f.disk.read(path))).toEqual(before);
    const annotation = f.from.book.annotations[0];
    const annotationTime = Math.max(Date.parse(annotation.createdAt), Date.parse(annotation.updatedAt));
    const retained = annotationTime >= Date.parse(time) ? { at: new Date(annotationTime).toISOString(), source: "annotation" }
      : { at: time, source: "reading-position" };
    f.disk.removeFile(source);
    const selection = { kind: "selected-backup", root: f.backup.root, manifestSha256: f.backup.manifestSha256, bookId: f.bookId } as const;
    const start = f.disk.calls.length, abort = new AbortController();
    const tuple = [f.bookPath, f.statePath, f.notePath].map(path => f.disk.read(path));
    for (const readingStatePolicy of ["reset", "from-backup"] as const) {
      expect(take(await f.service.inspectBookAssets!({ root: selection.root, bookId: f.bookId, readingStatePolicy }, f.ctx)))
        .toMatchObject({ status: "candidate", existingOriginalMissing: true, sourceMissing: true,
          canReviewReadingRecords: true, reasons: ["reading-records-differ"] });
    }
    expect(take(await f.service.listBookRecordImportBackups!(f.target, f.ctx)).map(item => item.root)).toContain(f.backup.root);
    const [fixed] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, { ...f.ctx, signal: abort.signal }));
    for (const candidate of [fixed, choice]) {
      expect(candidate).toMatchObject({ existingOriginalMissing: true,
        comparison: { current: { note: "present", lastRecordedChange: retained }, backup: { note: "present", lastRecordedChange: retained }, differences: ["note-body"] },
        replacement: { token: expect.any(String), differences: ["note-body"] } });
      expect(candidate.token).toBeUndefined();
    }
    const excerpts = fixed.replacement!.noteExcerpts!;
    expect(excerpts.current).toContain("本地编辑的札记正文");
    expect(excerpts.backup).not.toBe(excerpts.current);
    expect(excerpts.current.length).toBeLessThanOrEqual(240);
    expect(excerpts.backup.length).toBeLessThanOrEqual(240);
    expect(choice.replacement?.noteExcerpts).toBeUndefined();
    abort.abort();
    expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(f.disk.calls.slice(start).filter(call => call.method === "read" && /\.epub$/i.test(call.path))).toEqual([]);
    expect(publicationWrites(f, start)).toEqual([]);
    expect([f.bookPath, f.statePath, f.notePath].map(path => f.disk.read(path))).toEqual(tuple);
    expect(f.disk.exists(source)).toBe(false);
  } finally { editor.dispose?.(); f.service.dispose?.(); f.close(); }
});

it("explicitly replaces a removed Book's whole tuple without creating an EPUB or returning the book to the shelf", async () => {
  const f = await gapFixture(false, "workspace");
  try {
    const source = `${V3_ROOT}/${f.target.expectedSource.path}`;
    const savedBook = f.from.book;
    const current = { ...savedBook, revision: savedBook.revision + 1, annotations: savedBook.annotations.map(item => ({ ...item, color: "pink" })),
      bookmarks: [{ bookmarkId: crypto.randomUUID(), locator: pointLocator(savedBook.annotations[0].locator), createdAt: time }],
      libraryMetadata: { tags: ["keep"], removedFromLibraryAt: time, completedAt: time } };
    f.disk.write(f.bookPath, encode(current));
    f.disk.write(f.notePath, new TextEncoder().encode(new TextDecoder().decode(f.disk.read(f.notePath)) + "\nLocally edited free text\n"));
    setCurrentProgress(f);
    f.disk.removeFile(source);
    const otherBook = `${V3_ROOT}/workspace/books/${f.from.otherBookId}.json`;
    f.disk.write(otherBook, f.from.vault.files.get(otherBook)!);
    const untouched = [V3_MARKER, otherBook, `${f.backup.root}/backup-manifest.json`], intact = untouched.map(path => f.disk.read(path));
    const start = f.disk.calls.length;
    const [openReader] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(await f.service.commitBookRecordReplacement!(f.target, openReader.replacement!.token, f.ctx, () => false))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(choice.replacement?.differences).toEqual(expect.arrayContaining(["note-body", "reading-position", "reading-state", "annotations", "bookmarks"]));
    expect(await f.service.commitBookRecordImport!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(publicationWrites(f, start)).toEqual([]);
    take(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx));
    expect(decode(f.disk.read(f.bookPath))).toMatchObject({ bookId: savedBook.bookId, revision: current.revision + 1,
      source: current.source, libraryMetadata: current.libraryMetadata, annotations: savedBook.annotations, bookmarks: [] });
    expect(decode(f.disk.read(f.statePath))).toMatchObject({ revision: 9, resume: { progress: 0.61 } });
    expect(f.disk.read(f.notePath)).toEqual(f.from.vault.files.get(f.notePath));
    expect(untouched.map(path => f.disk.read(path))).toEqual(intact);
    expect(publicationWrites(f, start).some(item => item.path.includes("/library/") || item.path.includes("asset-import"))).toBe(false);
    expect(f.disk.exists(source)).toBe(false);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: true, evidence: { version: 2 } });
    const [same] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(same).toMatchObject({ alreadyCurrent: true, existingOriginalMissing: true, comparison: { differences: [] } });
    expect(same.replacement).toBeUndefined();
    expect(take(await f.service.inspectBookAssets!({ root: f.backup.root, bookId: f.bookId }, f.ctx)))
      .toMatchObject({ status: "existing", existingOriginalMissing: true, sourceMissing: true });
  } finally { f.service.dispose?.(); f.close(); }
});

it("classifies Note formatting separately when free and managed prose are identical", async () => {
  const f = await gapFixture(false, "workspace");
  try {
    f.disk.removeFile(`${V3_ROOT}/${f.target.expectedSource.path}`);
    f.disk.write(f.statePath, f.from.vault.files.get(f.statePath)!);
    const note = new TextDecoder().decode(f.disk.read(f.notePath));
    f.disk.write(f.notePath, new TextEncoder().encode(note.replace(/\r\n?|\n/g, "\r\n").replace("[返回原文]", "[查看原文]")));
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(choice.replacement?.differences).toEqual(["note-document"]);
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["matching EPUB", "wrong EPUB", "portable occupant", "folder"] as const)(
  "rejects an earlier missing-original authorization when a %s appears", async mode => {
    const f = await gapFixture(false, "workspace");
    try {
      const source = `${V3_ROOT}/${f.target.expectedSource.path}`;
      f.disk.removeFile(source); setCurrentProgress(f);
      const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      if (mode === "matching EPUB" || mode === "wrong EPUB") f.disk.write(source, mode === "matching EPUB" ? f.epub : new Uint8Array([1, 2, 3]));
      else if (mode === "folder") f.disk.mkdir(source);
      else f.disk.write(source.replace(/\.epub$/, ".EPUB"), f.epub);
      const start = f.disk.calls.length;
      expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false,
        error: { code: mode === "matching EPUB" ? "stale" : mode === "wrong EPUB" ? "source-changed" : "conflict" } });
      if (mode === "wrong EPUB" || mode === "portable occupant") {
        const plan = take(await f.service.inspectBookAssets!({ root: f.backup.root, bookId: f.bookId }, f.ctx));
        expect(plan).toMatchObject({ status: "candidate" });
        expect(plan.existingOriginalMissing).toBeUndefined();
        expect(plan.canReviewReadingRecords).toBeUndefined();
      }
      if (mode !== "matching EPUB") expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false });
      expect(publicationWrites(f, start)).toEqual([]);
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toBeNull();
    } finally { f.service.dispose?.(); f.close(); }
  });

it("does not offer or write same-edition historical records of a different BookId without the local EPUB", async () => {
  const f = await fixture(true, false, false, false, undefined, "workspace");
  try {
    f.disk.removeFile(f.epubPath);
    const start = f.disk.calls.length;
    expect(take(await f.service.listBookRecordImportBackups!(f.target, f.ctx))).toEqual([]);
    expect(take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx))).toEqual([]);
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("rejects a portable EPUB occupant arriving inside the first record process callback", async () => {
  const f = await gapFixture(false, "workspace");
  try {
    const source = `${V3_ROOT}/${f.target.expectedSource.path}`, alias = source.replace(/\.epub$/, ".EPUB");
    f.disk.removeFile(source); setCurrentProgress(f);
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const paths = [f.notePath, f.statePath, f.bookPath], preimage = paths.map(path => f.disk.read(path));
    const own = f.disk.host.process.bind(f.disk.host);
    const process = vi.spyOn(f.disk.host, "process").mockImplementation((file, transform) => own(file, raw => {
      f.disk.write(alias, f.epub);
      return transform(raw);
    }));
    try {
      expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(paths.map(path => f.disk.read(path))).toEqual(preimage);
      expect(f.disk.read(alias)).toEqual(f.epub);
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: false });
    } finally { process.mockRestore(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["different-edition", "recreated-id"] as const)("does not replace missing-original records from %s", async mode => {
  const f = await gapFixture(false, "workspace");
  try {
    f.disk.removeFile(`${V3_ROOT}/${f.target.expectedSource.path}`); setCurrentProgress(f);
    const source = { ...f.target.expectedSource, ...(mode === "different-edition" ? { sha256: "f".repeat(64) } : {}) };
    f.disk.write(f.bookPath, encode({ ...f.from.book, source, ...(mode === "recreated-id" ? { createdAt: "2020-01-01T00:00:00.000Z" } : {}) }));
    const start = f.disk.calls.length;
    const preview = await f.service.previewBookRecordImport!({ ...f.target, expectedSource: source }, f.selection, f.ctx);
    if (mode === "different-edition") expect(take(preview)).toEqual([]);
    else expect(preview).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("keeps complete-package placement independent and resumes interrupted replacement on fresh confirmation", async () => {
  const f = await gapFixture(false, "full", true);
  try {
    const source = `${V3_ROOT}/${f.target.expectedSource.path}`;
    f.disk.removeFile(source); setCurrentProgress(f);
    const savedNote = f.disk.read(f.notePath);
    f.disk.write(f.notePath, new TextEncoder().encode(new TextDecoder().decode(savedNote) + "\nLocal prose to be replaced.\n"));
    const request = { root: f.backup.root, bookId: f.bookId, readingStatePolicy: "from-backup" as const };
    expect(take(await f.service.inspectBookAssets!(request, f.ctx))).toMatchObject({ status: "reuse", existingBookAction: "restore-source",
      existingOriginalMissing: true, sourceMissing: false, canReviewReadingRecords: true });
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const write = vi.spyOn(f.disk.adapter, "activateExistingReadingStateIfUnchanged").mockResolvedValueOnce(errorResult(f.ctx.operationId, createDomainError("failed")));
    try {
      expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    } finally { write.mockRestore(); }
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: false, evidence: { version: 2 } });
    expect(f.disk.read(f.notePath)).toEqual(savedNote);
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.94);
    const rebuilt = await f.start();
    try {
      const start = f.disk.calls.length;
      expect(await rebuilt.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
      const row = take(await rebuilt.service.inspectBookAssets!(request, f.ctx));
      expect(row).toMatchObject({ status: "candidate", existingOriginalMissing: true, canReviewReadingRecords: true });
      expect(await rebuilt.service.importBookAssets!({ ...request, token: row.token }, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      const [resume] = take(await rebuilt.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(resume).toMatchObject({ existingOriginalMissing: true, replacement: { continuing: true } });
      expect(resume.replacement?.differences).toBeUndefined();
      expect(publicationWrites(f, start)).toEqual([]);
      take(await rebuilt.service.commitBookRecordReplacement!(f.target, resume.replacement!.token, f.ctx));
      expect(f.disk.exists(source)).toBe(false);
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: true, evidence: { version: 2 } });
      expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.61);
      setCurrentProgress(f);
      const placement = take(await rebuilt.service.inspectBookAssets!(request, f.ctx));
      expect(take(await rebuilt.service.importBookAssets!({ ...request, token: placement.token }, f.ctx)))
        .toMatchObject({ status: "published", existingBookAction: "restore-source" });
      expect(f.disk.read(source)).toEqual(f.epub);
      expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.94);
    } finally { rebuilt.service.dispose?.(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not continue a previously vacant record slot journal without its original EPUB", async () => {
  const f = await gapFixture(false, "workspace");
  try {
    const source = `${V3_ROOT}/${f.target.expectedSource.path}`;
    f.disk.removeFile(f.notePath); setCurrentProgress(f);
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const fault = vi.spyOn(f.disk.adapter, "activateExistingReadingStateIfUnchanged").mockResolvedValueOnce(errorResult(f.ctx.operationId, createDomainError("failed")));
    try {
      expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    } finally { fault.mockRestore(); }
    const journal = take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx));
    expect(journal).toMatchObject({ settled: false, evidence: { version: 2, before: { note: null } } });
    expect(f.disk.read(f.notePath)).toEqual(f.from.vault.files.get(f.notePath));
    const [whilePresent] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(whilePresent.replacement?.continuing).toBe(true);
    f.disk.removeFile(source);
    const start = f.disk.calls.length, before = [f.notePath, f.statePath, f.bookPath].map(path => f.disk.read(path));
    const refused = await f.service.commitBookRecordReplacement!(f.target, whilePresent.replacement!.token, f.ctx);
    const absent = await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx);
    // Exercise a mistakenly issued token before asserting the rejection and byte invariants.
    const unexpectedToken = absent.ok && absent.value[0]?.replacement?.token;
    if (unexpectedToken) await f.service.commitBookRecordReplacement!(f.target, unexpectedToken, f.ctx);
    expect(publicationWrites(f, start)).toEqual([]);
    expect(refused).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "book-record-import-pending" } } });
    expect(absent).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "book-record-import-pending" } } });
    expect([f.notePath, f.statePath, f.bookPath].map(path => f.disk.read(path))).toEqual(before);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toEqual(journal);
    f.disk.write(source, f.epub);
    const [resume] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(resume.replacement?.continuing).toBe(true);
    expect(resume.existingOriginalMissing).toBeUndefined();
    take(await f.service.commitBookRecordReplacement!(f.target, resume.replacement!.token, f.ctx));
    expect(f.disk.read(f.notePath)).toEqual(before[0]);
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.61);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))?.settled).toBe(true);
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["deleted", "replaced"] as const)("refuses an ordinary Vault replacement when its pinned manifest alone was %s", async mode => {
  const f = await gapFixture(false, "workspace");
  try {
    const source = `${V3_ROOT}/${f.target.expectedSource.path}`;
    f.disk.removeFile(source); setCurrentProgress(f);
    const selection = { kind: "vault", root: f.backup.root } as const;
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    expect(choice).toMatchObject({ existingOriginalMissing: true, replacement: { token: expect.any(String) } });
    const path = `${f.backup.root}/backup-manifest.json`, original = f.disk.read(path);
    const before = [f.notePath, f.statePath, f.bookPath].map(path => f.disk.read(path));
    if (mode === "deleted") f.disk.removeFile(path);
    else f.disk.write(path, encode({ ...decode(original), createdAt: "2001-01-01T00:00:00.000Z" }));
    const start = f.disk.calls.length;
    expect((await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).ok).toBe(false);
    expect(publicationWrites(f, start)).toEqual([]);
    expect([f.notePath, f.statePath, f.bookPath].map(path => f.disk.read(path))).toEqual(before);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toBeNull();
    f.disk.write(path, original);
    const [retried] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    take(await f.service.commitBookRecordReplacement!(f.target, retried.replacement!.token, f.ctx));
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.61);
    expect(f.disk.exists(source)).toBe(false);
  } finally { f.service.dispose?.(); f.close(); }
});

it("stops at the existing journal when an ordinary Vault manifest disappears during confirmation and resumes only from the restored manifest", async () => {
  const f = await gapFixture(false, "workspace");
  try {
    f.disk.removeFile(`${V3_ROOT}/${f.target.expectedSource.path}`); setCurrentProgress(f);
    const selection = { kind: "vault", root: f.backup.root } as const;
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    const manifestPath = `${f.backup.root}/backup-manifest.json`, manifest = f.disk.read(manifestPath);
    const journalPath = recordImportPaths(f.disk.adapter, f.bookId, 1).journal;
    const paths = [f.notePath, f.statePath, f.bookPath], before = paths.map(path => f.disk.read(path));
    const own = f.disk.host.createBinary.bind(f.disk.host);
    const fault = vi.spyOn(f.disk.host, "createBinary").mockImplementation(async (path, bytes) => {
      const receipt = await own(path, bytes);
      if (path === journalPath) f.disk.removeFile(manifestPath);
      return receipt;
    });
    try {
      expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    } finally { fault.mockRestore(); }
    expect(paths.map(path => f.disk.read(path))).toEqual(before);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: false, evidence: { version: 2 } });
    f.disk.write(manifestPath, manifest);
    const [resumed] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    expect(resumed).toMatchObject({ existingOriginalMissing: true, replacement: { continuing: true } });
    take(await f.service.commitBookRecordReplacement!(f.target, resumed.replacement!.token, f.ctx));
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.61);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))?.settled).toBe(true);
  } finally { f.service.dispose?.(); f.close(); }
});

it("requires explicit fixed-source replacement even when the existing records were pristine", async () => {
  const f = await fixture(false);
  try {
    const selection = { kind: "selected-backup", root: f.backup.root, manifestSha256: f.backup.manifestSha256, bookId: f.bookId } as const;
    const start = f.disk.calls.length;
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    expect(choice).toMatchObject({ bookId: f.bookId, replacement: { token: expect.any(String) } });
    expect(choice.token).toBeUndefined();
    expect(await f.service.commitBookRecordImport!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(publicationWrites(f, start)).toEqual([]);
    take(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx));
    expect(f.disk.read(f.epubPath)).toEqual(f.epub);
    expect(decode(f.disk.read(f.bookPath))).toMatchObject({ bookId: f.bookId, source: f.book.source, libraryMetadata: f.book.libraryMetadata });
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not accept an aborted or pre-restart fixed-source token for a still-vacant gap", async () => {
  const f = await gapFixture();
  const controller = new AbortController();
  try {
    f.disk.removeFile(f.notePath);
    const selection = { kind: "selected-backup", root: f.backup.root, manifestSha256: f.backup.manifestSha256, bookId: f.bookId } as const;
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, selection, { ...f.ctx, signal: controller.signal }));
    const start = f.disk.calls.length;
    controller.abort();
    expect(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    const [beforeRestart] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    const rebuilt = await f.start();
    try {
      expect(await rebuilt.service.commitBookRecordImport!(f.target, beforeRestart.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(publicationWrites(f, start)).toEqual([]);
      expect(f.disk.exists(f.notePath)).toBe(false);
    } finally { rebuilt.service.dispose?.(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["import", "replace"] as const)("continues a journalled %s from the original fixed backup after restart, not from its old token", async mode => {
  const f = await fixture(false);
  try {
    const fixed = { kind: "selected-backup", root: f.backup.root, manifestSha256: f.backup.manifestSha256, bookId: f.bookId } as const;
    const [before] = take(await f.service.previewBookRecordImport!(f.target, mode === "import" ? f.selection : fixed, f.ctx));
    const method = mode === "import" ? "commitBookRecordImport" : "commitBookRecordReplacement";
    const token = mode === "import" ? before.token! : before.replacement!.token;
    const fault = vi.spyOn(f.disk.adapter, "activateExistingReadingStateIfUnchanged")
      .mockResolvedValueOnce(errorResult(f.ctx.operationId, createDomainError("failed")));
    try {
      expect(await f.service[method]!(f.target, token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    } finally { fault.mockRestore(); }
    const publishedNote = f.disk.read(f.notePath);
    expect(publishedNote).not.toEqual(f.note);
    f.service.dispose?.();
    const rebuilt = await f.start();
    try {
      const start = f.disk.calls.length;
      expect(await rebuilt.service[method]!(f.target, token, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
      const [after] = take(await rebuilt.service.previewBookRecordImport!(f.target, fixed, f.ctx));
      expect(mode === "import" ? after.continuing : after.replacement?.continuing).toBe(true);
      expect(publicationWrites(f, start)).toEqual([]);
      take(await rebuilt.service[method]!(f.target, mode === "import" ? after.token! : after.replacement!.token, f.ctx));
      expect(publicationWrites(f, start).some(call => call.path === f.notePath)).toBe(false);
      expect(f.disk.read(f.notePath)).toEqual(publishedNote);
      expect(f.disk.read(f.epubPath)).toEqual(f.epub);
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: true });
    } finally { rebuilt.service.dispose?.(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not switch a fixed backup selection to a different BookId with the same EPUB bytes", async () => {
  const f = await fixture();
  try {
    const selection = { kind: "selected-backup", root: f.backup.root, manifestSha256: f.backup.manifestSha256, bookId: f.bookId } as const;
    expect(take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx))).toEqual([]);
    expect(await f.service.previewBookRecordImport!(f.target, { ...selection, bookId: f.from.bookId }, f.ctx))
      .toMatchObject({ ok: false, error: { code: "security-rejected" } });
  } finally { f.service.dispose?.(); f.close(); }
});

it("rechecks the selected package and revokes a preview when its live ZIP selection is released", async () => {
  const f = await gapFixture(), owner = {};
  try {
    f.disk.removeFile(f.notePath);
    if (f.selection.kind !== "archive") throw new Error("Missing archive fixture");
    const source = take(await openBackupArchiveSource(f.selection.archive, f.selection.name, f.ctx));
    holdBackupSource(owner, source);
    const selection = { kind: "selected-backup", root: source.id, manifestSha256: f.backup.manifestSha256, bookId: f.bookId } as const;
    expect(await f.service.previewBookRecordImport!(f.target, { ...selection, manifestSha256: "0".repeat(64) }, f.ctx))
      .toMatchObject({ ok: false, error: { code: "stale" } });
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    expect(choice.missingOnly).toEqual(["note"]);
    releaseBackupSource(owner);
    const start = f.disk.calls.length;
    expect(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(f.disk.exists(f.notePath)).toBe(false);
  } finally { releaseBackupSource(owner); f.service.dispose?.(); f.close(); }
});

it("keeps the normal missing-Note restoration available but explicitly permits restoring earlier progress with it", async () => {
  const f = await gapFixture();
  try {
    f.disk.removeFile(f.notePath); setCurrentProgress(f);
    const source = { kind: "vault", root: f.backup.root } as const;
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, source, f.ctx));
    const comparison = { current: { annotations: 1, bookmarks: 0, note: "missing", position: { progress: 0.94, updatedAt: laterTime } },
      backup: { annotations: 1, bookmarks: 0, note: "present", position: { progress: 0.61, updatedAt: time } } };
    expect(choice).toMatchObject({ missingOnly: ["note"], token: expect.any(String), comparison,
      replacement: { token: expect.any(String), ...comparison } });
    take(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx));
    expect(f.disk.read(f.notePath)).toEqual(f.from.vault.files.get(f.notePath));
    expect(decode(f.disk.read(f.statePath))).toMatchObject({ revision: 9, resume: { progress: 0.61 } });
    expect(decode(f.disk.read(f.bookPath))).toEqual(f.from.book);
  } finally { f.service.dispose?.(); f.close(); }
});

it("keeps safe gap preview and use when whole-record writers are unavailable, passing the registered Note path", async () => {
  const f = await gapFixture();
  try {
    f.disk.removeFile(f.statePath);
    // The service was composed with a normal SDK. Losing a full-record-only
    // port must not revoke an independently proven create-only gap operation.
    f.disk.adapter.activateExistingReadingStateIfUnchanged = undefined;
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(choice).toMatchObject({ missingOnly: ["state"], token: expect.any(String), comparison: {
      current: { annotations: 1, bookmarks: 0, note: "present" }, backup: { position: { progress: 0.61 } } } });
    expect(choice.replacement).toBeUndefined();
    const hostStillCurrent = vi.fn((path?: string) => path === f.notePath);
    take(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx, hostStillCurrent));
    expect(hostStillCurrent).toHaveBeenCalledWith(f.notePath);
    expect(hostStillCurrent.mock.calls.every(([path]) => path === f.notePath)).toBe(true);
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.61);
  } finally { f.service.dispose?.(); f.close(); }
});

it("offers a replacement when the backup only adds highlights and the target's nonempty position is semantically unchanged", async () => {
  const f = await fixture();
  try {
    const original = encode({ ...decode(f.from.vault.files.get(`${V3_ROOT}/workspace/states/${f.from.bookId}.json`)!), bookId: f.bookId, revision: 14 });
    f.disk.write(f.statePath, original);
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(choice.token).toBeUndefined();
    expect(choice.replacement).toMatchObject({ current: { annotations: 0, position: { progress: 0.61 } }, backup: { annotations: 1, position: { progress: 0.61 } } });
    const start = f.disk.calls.length;
    const host = vi.fn((path?: string) => path === f.notePath);
    take(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx, host));
    expect(host).toHaveBeenCalledWith(f.notePath);
    expect(host.mock.calls.every(([path]) => path === f.notePath)).toBe(true);
    expect(decode(f.disk.read(f.bookPath)).annotations).toEqual(f.from.book.annotations);
    expect(Array.from(f.disk.read(f.statePath))).toEqual(Array.from(original));
    expect(publicationWrites(f, start).some(item => item.path === f.statePath)).toBe(false);
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not treat an omitted legacy backup Note as permission to clear a handwritten target Note", async () => {
  const f = await fixture(true, false, true, false, "omitted-note");
  try {
    const [ordinary] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(ordinary).toMatchObject({ token: expect.any(String), comparison: { backup: { note: "missing",
      lastRecordedChange: { at: time, source: "reading-position" } } } });
    expect(ordinary.comparison?.current).not.toHaveProperty("lastRecordedChange");
    const prose = appendNote(f.note, "Do not erase this with a missing backup Note");
    f.disk.write(f.notePath, prose);
    const start = f.disk.calls.length;
    expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(prose));
  } finally { f.service.dispose?.(); f.close(); }
});

it("an empty backup clears highlights, bookmarks, notes and progress while retaining Book identity and shelf membership", async () => {
  const f = await fixture(false, false, false, false, "empty");
  try {
    const original = { ...f.book, annotations: f.from.book.annotations,
      bookmarks: [{ bookmarkId: crypto.randomUUID(), locator: pointLocator(f.from.book.annotations[0].locator), createdAt: time }] };
    f.disk.write(f.bookPath, encode(original));
    f.disk.write(f.notePath, appendNote(f.note, "Independent local prose"));
    setCurrentProgress(f);
    const [candidate] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(candidate.replacement?.backup).toEqual({ annotations: 0, bookmarks: 0, note: "empty" });
    take(await f.service.commitBookRecordReplacement!(f.target, candidate.replacement!.token, f.ctx));
    expect(decode(f.disk.read(f.bookPath))).toEqual({ ...original, revision: 3, updatedAt: expect.any(String), annotations: [], bookmarks: [] });
    expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(f.note));
    expect(decode(f.disk.read(f.statePath))).toEqual({ ...state(f.bookId), revision: 9 });
    expect(f.disk.read(f.epubPath)).toEqual(f.epub);
    expect(await f.service.loadReadingState(f.bookId, f.ctx)).toMatchObject({ ok: true });
  } finally { f.service.dispose?.(); f.close(); }
});

it("fences a partially replaced tuple and resumes only its original backup after rebuilding the service", async () => {
  const f = await fixture(true);
  try {
    const alternateStatePath = `${V3_ROOT}/workspace/states/${f.from.bookId}.json`;
    const sourceState = decode(f.from.vault.files.get(alternateStatePath)!);
    f.from.vault.files.set(alternateStatePath, encode({ ...sourceState, resume: { ...sourceState.resume, progress: 0.32 } }));
    const backupInSource = createV3ReaderDataService({ workspaceStore: f.from.store, bookNotes: f.from.notes, publicationService: f.from.publication, vaultAdapter: f.from.vault });
    const alternate = take(await backupInSource.createBackup!({ profile: "workspace", bookId: f.from.bookId }, g4FixtureContext(f.from.bookId)));
    const archive = take(await exportBackupArchive(f.from.vault, alternate.root, g4FixtureContext()));
    backupInSource.dispose?.();
    const wrong: BookRecordImportSelection = { kind: "archive", name: archive.fileName,
      archive: { size: archive.bytes.length, read: async (start, length, c) => okResult(c.operationId, archive.bytes.slice(start, start + length)) } };
    f.disk.removeFile(f.notePath);
    setCurrentProgress(f);
    const [first] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const fault = vi.spyOn(f.disk.adapter, "activateExistingReadingStateIfUnchanged")
      .mockResolvedValueOnce(errorResult(f.ctx.operationId, createDomainError("failed")));
    expect(await f.service.commitBookRecordReplacement!(f.target, first.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    fault.mockRestore();
    expect(f.disk.exists(f.notePath)).toBe(true);
    expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.94);
    expect(decode(f.disk.read(f.bookPath))).toEqual(f.book);
    f.service.dispose?.();
    const rebuilt = await f.start();
    try {
      const start = f.disk.calls.length;
      expect(await rebuilt.service.loadReadingState(f.bookId, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(await rebuilt.service.createBackup!({ profile: "full" }, f.all)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(await inspectBootstrapResponsibilities(f.disk.adapter, f.all)).toMatchObject({ ok: false });
      expect(await rebuilt.service.previewBookRecordImport!(f.target, wrong, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      const [resume] = take(await rebuilt.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(resume.token).toBeUndefined();
      expect(resume.replacement).toMatchObject({ continuing: true, current: { note: "missing", position: { progress: 0.94 },
        lastRecordedChange: { at: laterTime, source: "reading-position" } } });
      expect(publicationWrites(f, start)).toEqual([]);
      const note = f.disk.read(f.notePath);
      take(await rebuilt.service.commitBookRecordReplacement!(f.target, resume.replacement!.token, f.ctx));
      expect(publicationWrites(f, start).filter(item => item.path === f.notePath)).toEqual([]);
      expect(f.disk.read(f.notePath)).toEqual(note);
      expect(await inspectBootstrapResponsibilities(f.disk.adapter, f.all)).toMatchObject({ ok: true });
      expect(await rebuilt.service.createBackup!({ profile: "full" }, f.all)).toMatchObject({ ok: true });
      const [again] = take(await rebuilt.service.previewBookRecordImport!(f.target, wrong, f.ctx));
      expect(again.replacement?.continuing).toBeUndefined();
      const first = recordImportPaths(f.disk.adapter, f.bookId, 1), next = recordImportPaths(f.disk.adapter, f.bookId, 2);
      const inherited = [first.journal, first.terminal].map(path => f.disk.read(path));
      const beforeNext = f.disk.calls.length;
      take(await rebuilt.service.commitBookRecordReplacement!(f.target, again.replacement!.token, f.ctx));
      expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.32);
      expect(publicationWrites(f, beforeNext).map(item => item.path)).toEqual([next.journal, f.statePath, next.terminal]);
      expect([first.journal, first.terminal].map(path => f.disk.read(path))).toEqual(inherited);
      expect(take(await f.disk.adapter.list(first.root, f.ctx)).map(item => item.path).sort()).toEqual([first.journal, first.terminal, next.journal, next.terminal].sort());
      expect(Array.from(f.disk.read(next.terminal))).toEqual(Array.from(await recordImportTerminal(f.disk.read(next.journal))));
      expect(f.disk.measure().trashBytes).toBe(0);
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: true, evidence: { version: 2, sequence: 2 } });
      expect(await inspectBootstrapResponsibilities(f.disk.adapter, f.all)).toMatchObject({ ok: true });
    } finally { rebuilt.service.dispose?.(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it("requires continuation even when a pending replacement has already published all reading records", async () => {
  const f = await fixture();
  try {
    setCurrentProgress(f);
    const [first] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(first.replacement?.current.lastRecordedChange).toEqual({ at: laterTime, source: "reading-position" });
    const { terminal: terminalPath } = recordImportPaths(f.disk.adapter, f.bookId, 1);
    const create = f.disk.host.createBinary.bind(f.disk.host);
    const terminal = vi.spyOn(f.disk.host, "createBinary").mockImplementation(async (path, bytes) => {
      if (path === terminalPath) throw new Error("terminal create failed");
      return create(path, bytes);
    });
    try {
      expect(await f.service.commitBookRecordReplacement!(f.target, first.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    } finally { terminal.mockRestore(); }
    const tuple = [f.notePath, f.statePath, f.bookPath];
    const start = f.disk.calls.length;
    const [pending] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(pending.alreadyCurrent).toBeUndefined();
    expect(pending.replacement).toMatchObject({ token: expect.any(String), continuing: true, current: { position: { updatedAt: laterTime } } });
    expect(pending.replacement?.current).not.toHaveProperty("lastRecordedChange");
    expect(pending.replacement?.backup.lastRecordedChange).toEqual(first.replacement?.backup.lastRecordedChange);
    expect(publicationWrites(f, start)).toEqual([]);
    take(await f.service.commitBookRecordReplacement!(f.target, pending.replacement!.token, f.ctx));
    expect(publicationWrites(f, start).filter(item => tuple.includes(item.path))).toEqual([]);
    expect(take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx))).toMatchObject([{ alreadyCurrent: true }]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("retains settled ordinary evidence and does not turn an earlier new-replacement token into continuation", async () => {
  const f = await fixture();
  try {
    const [ordinary] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    take(await f.service.commitBookRecordImport!(f.target, ordinary.token!, f.ctx));
    const { journal, terminal } = recordImportPaths(f.disk.adapter, f.bookId);
    const legacy = [journal, terminal].map(path => f.disk.read(path));
    setCurrentProgress(f);
    const second = await f.start();
    // Force equal plan timestamps so only the token's earlier journal observation
    // distinguishes the new operation from the now-required explicit continuation.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(laterTime));
    try {
      const [a] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      const [b] = take(await second.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      const failState = vi.spyOn(f.disk.adapter, "activateExistingReadingStateIfUnchanged")
        .mockResolvedValueOnce(errorResult(f.ctx.operationId, createDomainError("failed")));
      try {
        expect(await f.service.commitBookRecordReplacement!(f.target, a.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      } finally { failState.mockRestore(); }
      const start = f.disk.calls.length;
      expect(await second.service.commitBookRecordReplacement!(f.target, b.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(publicationWrites(f, start)).toEqual([]);
      const [resume] = take(await second.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(resume.replacement?.continuing).toBe(true);
      take(await second.service.commitBookRecordReplacement!(f.target, resume.replacement!.token, f.ctx));
      expect([journal, terminal].map(path => f.disk.read(path))).toEqual(legacy);
      expect(await inspectBootstrapResponsibilities(f.disk.adapter, f.all)).toMatchObject({ ok: true });
    } finally { vi.useRealTimers(); second.service.dispose?.(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it("refuses to overwrite target changes after preview and refuses revocation inside the SDK callback", async () => {
  const f = await fixture();
  try {
    setCurrentProgress(f);
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    setCurrentProgress(f, 0.42);
    let start = f.disk.calls.length;
    expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false,
      error: { code: "stale", cause: { kind: "book-record-target-changed" } } });
    expect(publicationWrites(f, start)).toEqual([]);
    const [blocked] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    setCurrentProgress(f, 0.43);
    const busyStart = f.disk.calls.length;
    const busy = await f.service.commitBookRecordReplacement!(f.target, blocked.replacement!.token, f.ctx, () => false);
    expect(busy).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(busy).not.toMatchObject({ error: { cause: { kind: "book-record-target-changed" } } });
    expect(publicationWrites(f, busyStart)).toEqual([]);
    setCurrentProgress(f, 0.42);
    const [fresh] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    let authorized = true;
    const own = f.disk.host.process.bind(f.disk.host);
    const process = vi.spyOn(f.disk.host, "process").mockImplementation((file, transform) => own(file, raw => {
      authorized = false;
      return transform(raw);
    }));
    try {
      start = f.disk.calls.length;
      expect(await f.service.commitBookRecordReplacement!(f.target, fresh.replacement!.token, f.ctx, () => authorized)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(publicationWrites(f, start).filter(item => [f.notePath, f.statePath, f.bookPath].includes(item.path))).toEqual([]);
      expect(decode(f.disk.read(f.statePath)).resume.progress).toBe(0.42);
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))?.settled).toBe(false);
    } finally { process.mockRestore(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it.each([false, true])("does not blame the target for changed ZIP evidence (local edit=%s)", async editTarget => {
  const f = await fixture();
  try {
    setCurrentProgress(f);
    const { archive } = f.selection;
    let damaged = false;
    const selection: BookRecordImportSelection = { ...f.selection, archive: { size: archive.size,
      read: (start, length, context) => damaged ? Promise.resolve(okResult(context.operationId, new Uint8Array(length))) : archive.read(start, length, context) } };
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, selection, f.ctx));
    expect(choice.replacement?.token).toEqual(expect.any(String));
    if (editTarget) setCurrentProgress(f, 0.42);
    damaged = true;
    const start = f.disk.calls.length;
    const result = await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toMatchObject({ error: { cause: { kind: "book-record-target-changed" } } });
    expect(publicationWrites(f, start)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["at-create", "after-Note-read"] as const)("does not release the reader or backup fence when the Note changes during terminal preparation (%s)", async timing => {
  const f = await fixture();
  try {
    setCurrentProgress(f);
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const { terminal } = recordImportPaths(f.disk.adapter, f.bookId, 1);
    let edited: Uint8Array | undefined;
    const edit = () => {
      edited = appendNote(f.disk.read(f.notePath), "Concurrent terminal-time edit");
      f.disk.write(f.notePath, edited);
      if (timing === "after-Note-read") f.disk.emit("modify", f.disk.lookup(f.notePath));
    };
    let injected = false;
    f.disk.state.onSubscribe = event => {
      if (event !== "create" || injected) return;
      injected = true;
      if (timing === "at-create") edit();
      else {
        let noteObserved = false;
        f.disk.state.beforeSourceRead = reading => {
          if (reading === f.notePath) noteObserved = true;
          if (reading === f.statePath && noteObserved && !edited) edit();
        };
      }
    };
    try {
      expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(injected).toBe(true);
      expect(edited).toBeDefined();
      expect(f.disk.exists(terminal)).toBe(false);
      expect(Array.from(f.disk.read(f.notePath))).toEqual(Array.from(edited!));
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))?.settled).toBe(false);
      expect(await f.service.loadReadingState(f.bookId, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(await f.service.createBackup!({ profile: "full" }, f.all)).toMatchObject({ ok: false, error: { code: "partial" } });
    } finally { f.disk.state.onSubscribe = undefined; f.disk.state.beforeSourceRead = undefined; }
  } finally { f.service.dispose?.(); f.close(); }
});

it.each([false, true])("creates a missing State only with exclusive vacancy (late occupant: %s)", async lateOccupant => {
  const f = await fixture();
  try {
    f.disk.removeFile(f.statePath);
    f.disk.write(f.notePath, appendNote(f.note, "A local note to be replaced"));
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(choice.replacement?.current).toEqual({ annotations: 0, bookmarks: 0, note: "present" });
    const unique = encode({ ...state(f.bookId), lastOpenedAt: laterTime, revision: 6 });
    const create = f.disk.host.createBinary.bind(f.disk.host);
    const collision = lateOccupant ? vi.spyOn(f.disk.host, "createBinary").mockImplementation((path, buffer) => {
      if (path === f.statePath) f.disk.write(path, unique);
      return create(path, buffer);
    }) : undefined;
    try {
      const result = await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx);
      if (lateOccupant) {
        expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(Array.from(f.disk.read(f.statePath))).toEqual(Array.from(unique));
        expect(decode(f.disk.read(f.bookPath))).toEqual(f.book);
        const start = f.disk.calls.length;
        expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
        expect(publicationWrites(f, start)).toEqual([]);
      } else {
        expect(result).toMatchObject({ ok: true });
        expect(decode(f.disk.read(f.statePath))).toMatchObject({ bookId: f.bookId, revision: 1, resume: { progress: 0.61 } });
      }
    } finally { collision?.mockRestore(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it("refuses replacement with unfinished highlight operations or another Book claiming an asset", async () => {
  const f = await fixture();
  try {
    const { evidence } = await retainFirstHighlight(f);
    setCurrentProgress(f);
    let start = f.disk.calls.length;
    expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    f.disk.removeFile(evidence);
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const otherId = crypto.randomUUID();
    f.disk.write(`${V3_ROOT}/workspace/books/${otherId}.json`, encode({ ...f.book, bookId: otherId }));
    start = f.disk.calls.length;
    expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(publicationWrites(f, start)).toEqual([]);
    expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toBeNull();
  } finally { f.service.dispose?.(); f.close(); }
});

it("keeps the existing uppercase leaf names within the case-folded shared Book directory", () => {
  const id = "9ABCFED0-123A-456B-789C-D0123456789F";
  const vault = { workspaceRoot: "Shelf/Collection" } as ObsidianVaultAdapter;
  const root = `Shelf/Collection/workspace/artifacts/ob-ebook-staging-${id.toLowerCase()}`;
  expect(recordImportPaths(vault, id)).toEqual({ root, journal: `${root}/${id}.record-import.json`, terminal: `${root}/${id}.record-import-settled.json` });
  expect(recordImportPaths(vault, id, 2)).toEqual({ root, journal: `${root}/${id}.record-import-2.json`, terminal: `${root}/${id}.record-import-2-settled.json` });
  expect(() => recordImportPaths(vault, "../another-book")).toThrow();
  expect(() => recordImportPaths(vault, id, 1_000_000_000)).toThrow();
});

it.each(["gap", "orphan-terminal", "foreign-file", "foreign-book"] as const)("protects the record history from %s in the shared root", async kind => {
  const f = await fixture();
  try {
    const [initial] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    take(await f.service.commitBookRecordImport!(f.target, initial.token!, f.ctx));
    const zero = recordImportPaths(f.disk.adapter, f.bookId), one = recordImportPaths(f.disk.adapter, f.bookId, 1);
    const raw = f.disk.read(zero.journal), done = f.disk.read(zero.terminal);
    const added = kind === "gap" ? recordImportPaths(f.disk.adapter, f.bookId, 2).journal
      : kind === "orphan-terminal" ? one.terminal : kind === "foreign-file" ? `${zero.root}/foreign.txt`
      : `${zero.root}/${f.from.otherBookId}.record-import.json`;
    f.disk.write(added, raw);
    setCurrentProgress(f);
    const before = f.disk.calls.length;
    if (kind === "foreign-file") {
      expect(take(await observeBookRecordImport(f.disk.adapter, f.bookId, f.ctx))).toMatchObject({ settled: true });
      const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(await f.service.commitBookRecordReplacement!(f.target, choice.replacement!.token, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    } else {
      expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
    }
    expect(publicationWrites(f, before)).toEqual([]);
    expect(f.disk.exists(one.journal)).toBe(false);
    expect(f.disk.read(zero.journal)).toEqual(raw);
    expect(f.disk.read(zero.terminal)).toEqual(done);
    expect(f.disk.read(added)).toEqual(raw);
    expect(f.disk.measure().trashBytes).toBe(0);
  } finally { f.service.dispose?.(); f.close(); }
});

it.each(["book", "note", "state", "marker", "source", "journal", "terminal", "root"] as const)(
  "does not adopt a same-name, byte-identical replacement of the preview %s", async slot => {
    const f = await fixture();
    try {
      const [initial] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      take(await f.service.commitBookRecordImport!(f.target, initial.token!, f.ctx));
      setCurrentProgress(f);
      const [next] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      const old = recordImportPaths(f.disk.adapter, f.bookId);
      const path = { book: f.bookPath, note: f.notePath, state: f.statePath, marker: V3_MARKER, source: f.epubPath, ...old }[slot];
      const original = f.disk.lookup(path);
      if (slot === "root") f.disk.replaceDirectoryIndex(path);
      else f.disk.replaceIdentity(path, f.disk.read(path));
      expect(f.disk.lookup(path)).not.toBe(original);
      const before = f.disk.calls.length;
      expect(await f.service.commitBookRecordReplacement!(f.target, next.replacement!.token, f.ctx)).toMatchObject({ ok: false });
      expect(publicationWrites(f, before)).toEqual([]);
      expect(f.disk.exists(recordImportPaths(f.disk.adapter, f.bookId, 1).journal)).toBe(false);
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { f.service.dispose?.(); f.close(); }
  },
);

it("binds record import artifacts to the live Book and physical workspace, not a supplied note path or marker", async () => {
  const f = await fixture();
  try {
    const before = f.disk.calls.length;
    const book = f.disk.read(f.bookPath), marker = f.disk.read(V3_MARKER);
    const capture = (proof: { book: Uint8Array; marker: Uint8Array }) => f.disk.adapter.captureBookRecordImportArtifacts!(proof, f.ctx);
    const original = take(await capture({ book, marker }));
    expect(original.open(0, g4FixtureContext(f.from.otherBookId), () => true)).toMatchObject({ ok: false });
    expect(await capture({ book, marker: encode({ ...decode(marker), workspaceId: crypto.randomUUID() }) })).toMatchObject({ ok: false });
    expect(await capture({ marker, book: encode({ ...f.book, note: { ...f.book.note, path: "notes/an-independent-note.md" } }) })).toMatchObject({ ok: false });
    const elsewhere = new ObsidianVaultAdapter(f.disk.host as unknown as Vault, undefined, "Another/Vault");
    expect(await elsewhere.captureBookRecordImportArtifacts!({ marker, book }, f.ctx)).toMatchObject({ ok: false });
    const verify = () => Promise.resolve(okResult(f.ctx.operationId, undefined));
    expect(openBookRecordImportArtifacts(elsewhere, original, {
      sequence: 0, journal: new Uint8Array(), context: f.ctx, guard: () => true, verifyPrevious: verify, verifyFinal: verify,
    })).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(publicationWrites(f, before)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not spend a record witness on an invalid sequence, or recast a decoder error as an identity rejection", async () => {
  const f = await fixture();
  try {
    const before = f.disk.calls.length;
    const capture = f.disk.adapter.captureBookRecordImportArtifacts!;
    const marker = f.disk.read(V3_MARKER), book = f.disk.read(f.bookPath);
    expect(await capture({ marker, book: Uint8Array.of(0xff) }, f.ctx)).toMatchObject({ ok: false, error: {
      code: "failed", message: "Could not capture reading-record objects", cause: expect.anything(),
    } });
    const witness = take(await capture({ marker, book }, f.ctx));
    expect(witness.open(1_000_000_000, f.ctx, () => true)).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(witness.open(0, f.ctx, () => true)).toMatchObject({ ok: true });
    expect(witness.open(0, f.ctx, () => true)).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(publicationWrites(f, before)).toEqual([]);
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not register a shared root as an owned working copy after failed journal dispatch", async () => {
  const f = await fixture();
  try {
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const { root, journal, terminal } = recordImportPaths(f.disk.adapter, f.bookId);
    const create = f.disk.host.createBinary.bind(f.disk.host);
    const fault = vi.spyOn(f.disk.host, "createBinary").mockImplementation(async (path, bytes) => {
      if (path === journal) throw new Error("uncertain create before journal appears");
      return create(path, bytes);
    });
    try {
      expect(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(fault.mock.calls.map(([path]) => path)).toEqual([journal]);
    } finally { fault.mockRestore(); }
    expect(f.disk.exists(root)).toBe(true);
    expect(f.disk.exists(journal)).toBe(false);
    expect(f.disk.exists(terminal)).toBe(false);
    const originalRoot = f.disk.lookup(root);
    expect(originalRoot).toBeTruthy();
    const before = f.disk.calls.length;
    expect(await f.disk.adapter.removeSettledWorkingCopy({ kind: "book-notes", root, directories: [root], files: [] }, f.ctx)).toMatchObject({
      ok: false, error: { code: "security-rejected", message: "Working-copy root is not the original folder" },
    });
    expect(f.disk.lookup(root)).toBe(originalRoot);
    expect(f.disk.exists(root)).toBe(true);
    expect(publicationWrites(f, before)).toEqual([]);
    expect(f.disk.measure().trashBytes).toBe(0);
  } finally { f.service.dispose?.(); f.close(); }
});

it("retains a journal written before a host failure and requires explicit continuation", async () => {
  const f = await fixture();
  try {
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const { journal, terminal } = recordImportPaths(f.disk.adapter, f.bookId);
    const paths = [f.notePath, f.statePath, f.bookPath];
    const originals = paths.map(path => f.disk.read(path));
    const create = f.disk.host.createBinary.bind(f.disk.host);
    const lostReceipt = vi.spyOn(f.disk.host, "createBinary").mockImplementation(async (path, bytes) => {
      const completed = await create(path, bytes);
      if (path === journal) throw new Error("Host rejected after writing the journal");
      return completed;
    });
    const before = f.disk.calls.length;
    try {
      expect(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx)).toMatchObject({
        ok: false, error: { code: "partial", cause: { kind: "book-record-import-pending", bookId: f.bookId } },
      });
    } finally { lostReceipt.mockRestore(); }
    const saved = f.disk.read(journal);
    expect(paths.map(path => f.disk.read(path))).toEqual(originals);
    expect(f.disk.exists(terminal)).toBe(false);
    expect(publicationWrites(f, before).filter(item => item.method !== "mkdir").map(item => item.path)).toEqual([journal]);
    const retry = f.disk.calls.length;
    expect(await f.service.commitBookRecordImport!(f.target, choice.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
    const [resume] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    expect(resume.continuing).toBe(true);
    expect(publicationWrites(f, retry)).toEqual([]);
    take(await f.service.commitBookRecordImport!(f.target, resume.token!, f.ctx));
    expect(publicationWrites(f, retry).map(item => item.path)).toEqual([...paths, terminal]);
    expect(f.disk.read(journal)).toEqual(saved);
    expect(Array.from(f.disk.read(terminal))).toEqual(Array.from(await recordImportTerminal(saved)));
  } finally { f.service.dispose?.(); f.close(); }
});

it("stops on cancellation after journal dispatch and resumes with a rebuilt adapter only on explicit confirmation", async () => {
  const f = await fixture();
  try {
    const [choice] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
    const controller = new AbortController(), context = { ...f.ctx, signal: controller.signal };
    const { journal, terminal } = recordImportPaths(f.disk.adapter, f.bookId);
    const create = f.disk.host.createBinary.bind(f.disk.host);
    const fault = vi.spyOn(f.disk.host, "createBinary").mockImplementation(async (path, bytes) => {
      const result = await create(path, bytes);
      if (path === journal) controller.abort();
      return result;
    });
    const before = f.disk.calls.length;
    try {
      expect(await f.service.commitBookRecordImport!(f.target, choice.token!, context)).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(publicationWrites(f, before).filter(item => item.method !== "mkdir").map(item => item.path)).toEqual([journal]);
      expect(f.disk.exists(terminal)).toBe(false);
    } finally { fault.mockRestore(); }
    const raw = f.disk.read(journal);
    f.service.dispose?.();
    const rebuilt = await f.start(new ObsidianVaultAdapter(f.disk.host as unknown as Vault));
    try {
      const rebuiltAt = f.disk.calls.length;
      expect(await rebuilt.service.commitBookRecordImport!(f.target, choice.token!, f.ctx)).toMatchObject({ ok: false, error: { code: "stale" } });
      const [resume] = take(await rebuilt.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(resume.continuing).toBe(true);
      expect(publicationWrites(f, rebuiltAt)).toEqual([]);
      take(await rebuilt.service.commitBookRecordImport!(f.target, resume.token!, f.ctx));
      expect(publicationWrites(f, rebuiltAt).map(item => item.path)).toEqual([f.notePath, f.statePath, f.bookPath, terminal]);
      expect(f.disk.read(journal)).toEqual(raw);
      expect(Array.from(f.disk.read(terminal))).toEqual(Array.from(await recordImportTerminal(raw)));
      expect(f.disk.measure().trashBytes).toBe(0);
    } finally { rebuilt.service.dispose?.(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it("refuses a Note omitted by its directory listing but present at the exact path", async () => {
  const f = await fixture();
  try {
    const notesDir = `${V3_ROOT}/notes`;
    const list = f.disk.adapter.list.bind(f.disk.adapter);
    const listing = vi.spyOn(f.disk.adapter, "list").mockImplementation((path, ctx) =>
      path === notesDir ? Promise.resolve(okResult(ctx.operationId, [])) : list(path, ctx));
    const existence = vi.spyOn(f.disk.adapter, "exists");
    const start = f.disk.calls.length;
    try {
      expect(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx)).toMatchObject({
        ok: false, error: { code: "conflict", message: "A target reading-record slot is ambiguous" },
      });
      expect(existence.mock.calls.filter(([path]) => path === f.notePath)).toHaveLength(1);
      expect(f.disk.calls.slice(start)).not.toContainEqual({ method: "read", path: f.notePath });
      expect(publicationWrites(f, start)).toEqual([]);
    } finally { existence.mockRestore(); listing.mockRestore(); }
  } finally { f.service.dispose?.(); f.close(); }
});

it("does not let a late preview or its abort revoke the newer same-Book confirmation", async () => {
  const f = await fixture();
  try {
    if (f.selection.kind !== "archive") throw new Error("Expected a local ZIP fixture");
    const original = f.selection.archive;
    const controller = new AbortController();
    let started = false, release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const older = f.service.previewBookRecordImport!(f.target, { ...f.selection, archive: {
      size: original.size,
      read: async (start, length, ctx) => {
        started = true;
        await paused;
        return original.read(start, length, ctx);
      },
    } }, { ...f.ctx, operationId: "older-record-preview", signal: controller.signal });
    try {
      await vi.waitFor(() => expect(started).toBe(true));
      const before = f.disk.calls.length;
      const [newer] = take(await f.service.previewBookRecordImport!(f.target, f.selection, f.ctx));
      expect(newer.token).toEqual(expect.any(String));
      release();
      expect(await older).toMatchObject({ ok: false, error: { code: "stale" }, operationId: "older-record-preview" });
      controller.abort();
      expect(publicationWrites(f, before)).toEqual([]);
      expect(await f.service.commitBookRecordImport!(f.target, newer.token!, f.ctx)).toMatchObject({ ok: true,
        value: { kind: "book-reading-records-imported", bookId: f.bookId, workspaceId: f.workspaceId },
      });
    } finally { release(); await older; }
  } finally { f.service.dispose?.(); f.close(); }
});
