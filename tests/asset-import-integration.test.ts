import { describe, expect, it, vi } from "vitest";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { Result } from "../src/data/contracts";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { holdBackupSource, openBackupVaultSource, releaseBackupSource } from "../src/data/backup-source";
import { decodeAssetImportIntent } from "../src/data/asset-import";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { isAssetImportRoot } from "../src/data/v3-paths";
import { scanNotImportedBooks } from "../src/not-imported-scan";
import { createG4RuntimeFixture, g4FixtureContext, g4FixturePorts } from "./helpers/g4-runtime-fixtures";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}
const snapshot = (files: Map<string, Uint8Array>) => new Map([...files].map(([path, bytes]) => [path, Array.from(bytes)]));
const writes = new Set(["mkdir", "create", "write", "rename", "delete", "cleanup", "activate"]);

/** Real service/Store/Markdown/EPUB composition with disposable in-memory Vaults, not Native evidence. */
describe("P1 backup to existing-library data flow", () => {
  it.each(["workspace", "full"] as const)("recovers a whole missing %s book from a live source with saved position and restart persistence", async profile => {
    const source = await createG4RuntimeFixture("normal", 2);
    const sourceService = createV3ReaderDataService({ workspaceStore: source.store, bookNotes: source.notes,
      publicationService: source.publication, vaultAdapter: source.vault });
    const saved = { kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: source.bookId, revision: 23,
      resume: { locator: source.book.annotations[0].locator, progress: 0.61, updatedAt: "2026-11-08T00:00:00.000Z" },
      portableView: { readingMode: "scroll" }, lastOpenedAt: "2026-11-08T00:00:00.000Z" };
    source.vault.files.set(`ob-ebook/workspace/states/${source.bookId}.json`, new TextEncoder().encode(JSON.stringify(saved)));
    const backup = value(await sourceService.createBackup!({ profile }, g4FixtureContext()));
    const liveSource = value(await openBackupVaultSource(source.vault, backup.root, g4FixtureContext()));
    const owner = {}; holdBackupSource(owner, liveSource);
    const original = snapshot(source.vault.files);
    const target = await createG4RuntimeFixture("normal", 2);
    const unrelated = snapshot(target.vault.files);
    const service = createV3ReaderDataService({ workspaceStore: target.store, bookNotes: target.notes,
      publicationService: target.publication, vaultAdapter: target.vault });
    const open = vi.spyOn(target.publication, "open");
    try {
      const request = { root: liveSource.id, bookId: source.bookId, readingStatePolicy: "from-backup" as const };
      const plan = value(await service.inspectBookAssets!(request, g4FixtureContext()));
      expect(plan).toMatchObject({ status: "new", savedPosition: "available", sourceMissing: profile === "workspace" });
      expect(value(await service.importBookAssets!({ ...request, token: plan.token }, g4FixtureContext())))
        .toMatchObject({ status: "published", savedPosition: "available", readingStatePolicy: "from-backup" });
      expect(value(await service.loadReadingState(source.bookId, g4FixtureContext(source.bookId)))).toEqual({ ...saved, revision: 0 });
      expect(value(await service.queryBook!(source.bookId, g4FixtureContext(source.bookId))).entries)
        .toEqual(expect.arrayContaining([expect.objectContaining({ annotationId: source.annotationId, state: "consistent" })]));
      const marker = JSON.parse(new TextDecoder().decode(target.vault.files.get("ob-ebook/workspace/workspace.json")));
      for (const file of await bookNoteOwnershipFiles(marker.workspaceId, source.bookId, source.book.note.path)) {
        expect(Array.from(target.vault.files.get(`ob-ebook/${file.path}`)!)).toEqual(Array.from(file.bytes));
      }
      expect(open).not.toHaveBeenCalled();
      expect(target.vault.files.has(`ob-ebook/${source.book.source.path}`)).toBe(profile === "full");
      expect(new TextDecoder().decode(target.vault.files.get(`ob-ebook/${source.book.note.path}`))).toContain(source.freeArea);
      expect(snapshot(source.vault.files)).toEqual(original);
      for (const [path, bytes] of unrelated) expect(Array.from(target.vault.files.get(path)!)).toEqual(bytes);
      const operationRoot = [...target.vault.dirs].find(isAssetImportRoot)!;
      expect(decodeAssetImportIntent(target.vault.files.get(`${operationRoot}/intent.json`)!))
        .toMatchObject({ schemaVersion: 3, readingStatePolicy: "from-backup", source: { location: liveSource.location } });
      service.dispose?.();
      const restarted = g4FixturePorts(target.vault);
      value(await restarted.service.initialize(g4FixtureContext()));
      expect(value(await restarted.service.loadReadingState(source.bookId, g4FixtureContext(source.bookId)))).toEqual({ ...saved, revision: 0 });
      restarted.service.dispose?.();
    } finally { sourceService.dispose?.(); service.dispose?.(); releaseBackupSource(owner); }
  });

  it.each(["workspace", "full"] as const)("imports selected %s assets across scope, preserves the target and skips a repeat", async profile => {
    const source = await createG4RuntimeFixture("normal", 2);
    const sourceService = createV3ReaderDataService({ workspaceStore: source.store, bookNotes: source.notes,
      publicationService: source.publication, vaultAdapter: source.vault });
    const backup = value(await sourceService.createBackup!({ profile }, g4FixtureContext()));
    const target = await createG4RuntimeFixture("normal", 2);
    const before = snapshot(target.vault.files);
    for (const path of source.vault.dirs) if (path === backup.root || path.startsWith(`${backup.root}/`)) target.vault.dirs.add(path);
    for (const [path, bytes] of source.vault.files) if (path.startsWith(`${backup.root}/`)) target.vault.files.set(path, bytes.slice());
    const packageBefore = new Map([...target.vault.files].filter(([path]) => path.startsWith(`${backup.root}/`)).map(([path, bytes]) => [path, Array.from(bytes)]));
    const service = createV3ReaderDataService({ workspaceStore: target.store, bookNotes: target.notes,
      publicationService: target.publication, vaultAdapter: target.vault });
    const request = { root: backup.root, bookId: source.bookId };
    const plan = value(await service.inspectBookAssets!(request, g4FixtureContext()));
    expect(plan).toMatchObject({ status: "new", sourceMissing: profile === "workspace" });
    const imported = value(await service.importBookAssets!({ ...request, token: plan.token }, g4FixtureContext()));
    expect(imported).toMatchObject({ status: "published", association: "proven", sourceMissing: profile === "workspace" });
    expect(imported.receiptPending).toBeUndefined();

    const projection = value(await service.queryBook!(source.bookId, g4FixtureContext(source.bookId)));
    expect(projection.book).toMatchObject({ bookId: source.bookId, revision: 0 });
    expect(projection.entries).toEqual(expect.arrayContaining([expect.objectContaining({ annotationId: source.annotationId, state: "consistent" })]));
    const note = new TextDecoder().decode(target.vault.files.get(`ob-ebook/${source.book.note.path}`));
    expect(note).toContain(source.freeArea);
    expect(note).toContain("G4 用户原始笔记 🚀");
    expect(value(await service.loadReadingState(source.bookId, g4FixtureContext(source.bookId))))
      .toEqual({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: source.bookId, revision: 0 });
    expect(target.vault.files.has(`ob-ebook/${source.book.source.path}`)).toBe(profile === "full");
    if (profile === "full") {
      const opened = value(await target.publication.open({ sourceId: source.bookId, format: "epub", relativePath: source.book.source.path },
        g4FixtureContext(source.bookId), { expectedSha256: source.book.source.sha256 }));
      expect(opened.content?.().length).toBeGreaterThan(0);
      value(await opened.close(g4FixtureContext(source.bookId)));
    } else {
      const signal = g4FixtureContext().signal;
      const books = await Promise.all(value(await service.listBooks(g4FixtureContext())).map(async ({ bookId }) => {
        if (typeof bookId !== "string") throw new Error("Invalid saved book identity");
        const parsed = validateBookDocumentV3(value(await service.loadBook(bookId, g4FixtureContext(bookId))));
        if (!parsed.ok) throw new Error("Invalid saved BookDocument");
        return parsed.value;
      }));
      const files = [...target.vault.files].filter(([path]) => path.endsWith(".epub"))
        .map(([path, bytes]) => ({ path, extension: "epub", stat: { size: bytes.length, ctime: 1, mtime: 1 } }));
      const scan = await scanNotImportedBooks({ workspaceRoot: "ob-ebook", signal, isCurrent: () => true, books, recordsComplete: true,
        vault: { getFiles: () => files, readBinary: async file => target.vault.files.get(file.path)!.slice() } });
      expect(scan).toMatchObject({ status: "complete", rows: [] });
    }
    for (const [path, bytes] of before) expect(Array.from(target.vault.files.get(path)!)).toEqual(bytes);
    for (const [path, bytes] of packageBefore) expect(Array.from(target.vault.files.get(path)!)).toEqual(bytes);
    expect(value(await service.listBooks(g4FixtureContext()))).toHaveLength(3);
    expect(target.vault.files.has(`ob-ebook/workspace/books/${source.otherBookId}.json`)).toBe(false);

    if (profile === "full") {
      const state = value(await target.store.readState(source.bookId, g4FixtureContext(source.bookId)));
      value(await target.store.writeState({ bookId: source.bookId, precondition: { kind: "update", expectedRevision: state.revision },
        expectedState: state, expectedSource: { ...source.book.source },
        payload: { ...state, revision: state.revision + 1, lastOpenedAt: new Date().toISOString() } }, g4FixtureContext(source.bookId)));
    }
    service.dispose?.();
    const restarted = g4FixturePorts(target.vault);
    value(await restarted.service.initialize(g4FixtureContext()));
    target.vault.calls.length = 0;
    const repeated = value(await restarted.service.inspectBookAssets!(request, g4FixtureContext()));
    expect(repeated).toMatchObject({ status: "existing", association: "unproven", reasons: [] });
    expect(value(await restarted.service.importBookAssets!({ ...request, token: repeated.token }, g4FixtureContext())))
      .toMatchObject({ status: "existing", association: "unproven", reasons: [] });
    expect(target.vault.calls.filter(call => writes.has(call.method))).toEqual([]);
    if (profile === "full") {
      value(await restarted.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: source.bookId,
        annotationId: source.annotationId, expectedRevision: 0, color: "green" }), g4FixtureContext(source.bookId)));
      expect(value(await restarted.service.inspectBookAssets!(request, g4FixtureContext())))
        .toMatchObject({ status: "candidate", association: "unproven" });
    }
    const backupService = createV3ReaderDataService({ workspaceStore: restarted.store, bookNotes: restarted.notes,
      publicationService: restarted.publication, vaultAdapter: target.vault });
    const captured = value(await backupService.createBackup!({ profile }, g4FixtureContext()));
    expect(captured.manifest.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: `workspace/books/${source.bookId}.json` }),
      expect.objectContaining({ path: source.book.note.path }),
    ]));
    expect(captured.manifest.files.some(member => member.path.includes("asset-import"))).toBe(false);
    sourceService.dispose?.(); restarted.service.dispose?.(); backupService.dispose?.();
  });

  it.each(["save", "claim"] as const)("handles another book's %s between candidate moves", async change => {
    const source = await createG4RuntimeFixture("normal", 2);
    const sourceService = createV3ReaderDataService({ workspaceStore: source.store, bookNotes: source.notes,
      publicationService: source.publication, vaultAdapter: source.vault });
    const backup = value(await sourceService.createBackup!({ profile: "full" }, g4FixtureContext()));
    const target = await createG4RuntimeFixture("normal", 2);
    for (const path of source.vault.dirs) if (path === backup.root || path.startsWith(`${backup.root}/`)) target.vault.dirs.add(path);
    for (const [path, bytes] of source.vault.files) if (path.startsWith(`${backup.root}/`)) target.vault.files.set(path, bytes.slice());
    const service = createV3ReaderDataService({ workspaceStore: target.store, bookNotes: target.notes,
      publicationService: target.publication, vaultAdapter: target.vault });
    const request = { root: backup.root, bookId: source.bookId };
    const plan = value(await service.inspectBookAssets!(request, g4FixtureContext()));
    expect(plan.status).toBe("new");
    let changed = false;
    target.vault.hook = async (call, phase) => {
      if (changed || call.method !== "rename" || phase !== "after" || call.next !== `ob-ebook/${source.book.source.path}`) return;
      changed = true;
      if (change === "save") {
        value(await service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: target.bookId,
          annotationId: target.annotationId, expectedRevision: target.book.revision, color: "green" }), g4FixtureContext(target.bookId)));
      } else {
        // Model an external ownership change, not an application-authorized merge.
        target.vault.files.set(`ob-ebook/workspace/books/${target.bookId}.json`, new TextEncoder().encode(JSON.stringify({
          ...target.book, revision: target.book.revision + 1, source: { ...source.book.source },
        })));
      }
    };
    const result = await service.importBookAssets!({ ...request, token: plan.token }, g4FixtureContext());
    target.vault.hook = undefined;
    expect(changed).toBe(true);
    if (change === "save") {
      expect(result).toMatchObject({ ok: true, value: { status: "published", association: "proven" } });
      expect(value(await target.store.readBook(target.bookId, g4FixtureContext(target.bookId))))
        .toMatchObject({ revision: target.book.revision + 1, annotations: [expect.objectContaining({ color: "green" })] });
      expect(value(await service.queryBook!(source.bookId, g4FixtureContext(source.bookId))).entries)
        .toEqual(expect.arrayContaining([expect.objectContaining({ annotationId: source.annotationId, state: "consistent" })]));
    } else {
      expect(result).toMatchObject({ ok: false, error: { code: "partial" } });
      expect(target.vault.files.has(`ob-ebook/workspace/books/${source.bookId}.json`)).toBe(false);
      expect(target.vault.files.has(`ob-ebook/${source.book.source.path}`)).toBe(true);
      expect(value(await service.inspectBookAssets!(request, g4FixtureContext())).status).toBe("candidate");
    }
    sourceService.dispose?.(); service.dispose?.();
  });
});
