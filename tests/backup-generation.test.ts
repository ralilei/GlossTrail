import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { createDomainError, okResult, type JsonObject, type OperationContext, type Result } from "../src/data/contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import type { PublicationService } from "../src/data/publication-contracts";
import type { ReadingStatePatch } from "../src/data/reader-data-contracts";
import { decodeEpubLocatorV3, validateBookDocumentV3 } from "../src/data/v3-models";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { backupRootName, isBackupRoot, isV3ManagedPath, V3_DIRECTORIES, V3_MARKER, V3_ROOT, validateV3PhysicalPath } from "../src/data/v3-paths";
import { captureBackupPackage, publishBackupPackage } from "../src/data/backup-generation";
import { stageRestoreNew } from "../src/data/backup-restore";
import type { BackupProgress } from "../src/data/backup-progress";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const ids = ["12345678-1234-4234-8234-123456789abc", "87654321-1234-4234-8234-123456789abc"];
const backupId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", timestamp = "2026-10-26T00:00:00.000Z";
const root = backupRootName(backupId, timestamp)!;
const input = () => ({ bytes: encoder.encode("synthetic publication bytes for backup, not locator or EPUB-format verification"), fileName: "backup.epub" });
const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result)); return result.value; }
function deferred() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }
function bytes(vault: G3MemoryVault, prefix = `${V3_ROOT}/`) { return [...vault.files].filter(([path]) => path.startsWith(prefix)).map(([path, raw]) => [path, Array.from(raw)]); }
async function fixture() {
  const vault = new G3MemoryVault();
  for (const path of [V3_ROOT, ...V3_DIRECTORIES.map((directory) => `${V3_ROOT}/${directory}`)]) vault.dirs.add(path);
  vault.files.set(V3_MARKER, encoder.encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1,
    workspaceId: "backup-workspace", createdAt: "2026-10-26T00:00:00.000Z" })));
  const store = new V3WorkspaceStore(vault);
  let next = 0;
  const publication = { inspectBytes: async () => okResult("metadata", { title: "Backup", authors: [], format: "epub" }) } as unknown as PublicationService;
  const service = createV3ReaderDataService({ workspaceStore: store, vaultAdapter: vault, publicationService: publication,
    newBookId: () => ids[next++], newBackupId: () => backupId, now: () => "2026-10-26T00:00:00.000Z" });
  value(await service.initialize(context()));
  const imported = value(await service.importBook(input(), context()));
  if (imported.kind !== "imported") throw new Error("expected imported fixture");
  const checkedBook = validateBookDocumentV3(imported.book);
  if (!checkedBook.ok) throw new Error("invalid fixture book");
  const book = checkedBook.value;
  const state = value(await store.readState(ids[0], context()));
  const statePatch: ReadingStatePatch = { payload: { expectedRevision: state.revision, expectedSnapshot: state, expectedSource: book.source,
    reason: "page", resume: { locator: { kind: "epub-text", payload: { href: "chapter.xhtml", range: { unit: "utf16", start: 0, end: 0 },
      quote: { normalization: "safe-content-utf16-v1", exact: "", prefix: "", suffix: "" } } }, progress: 0.25 } } };
  vault.calls.length = 0;
  return { vault, store, service, book, statePatch, publication };
}

function expectNoReplacement(vault: G3MemoryVault) {
  expect(vault.calls.some((call) => ["write", "rename", "delete", "cleanup", "activate"].includes(call.method) && call.path.startsWith(root))).toBe(false);
}

describe("G5 create-only backup packages", () => {
  it("uses the product name and exact UTC time and recognizes both historical directory names", () => {
    expect(root).toBe("GlossTrail-backup-2026-10-26_00-00-00-000Z--aaaaaaaa");
    expect(backupRootName(backupId, "2026-10-26T00:00:00Z")).toBe(root);
    expect(backupRootName(backupId.toUpperCase(), "2024-02-29T23:59:59.123Z"))
      .toBe("GlossTrail-backup-2024-02-29_23-59-59-123Z--aaaaaaaa");
    expect(isBackupRoot(`ob-ebook-backup-${backupId}`)).toBe(true);
    expect(isBackupRoot(`OB-EBOOK-BACKUP-${backupId.toUpperCase()}`)).toBe(true);
    expect(isBackupRoot(root)).toBe(true);
    expect(isBackupRoot("ob-ebook-backup-2026-10-26_00-00-00-000Z--aaaaaaaa")).toBe(true);
    expect(isBackupRoot(`GlossTrail-backup-${backupId}`)).toBe(false);
    for (const date of ["2025-02-29T00:00:00.000Z", "2026-04-31T00:00:00.000Z", "2026-10-26T24:00:00.000Z",
      "2026-10-26T00:60:00.000Z", "2026-10-26T00:00:60.000Z", "2026-10-26T00:00:00.000+00:00", "not-a-date"]) {
      expect(backupRootName(backupId, date)).toBeUndefined();
    }
    for (const id of ["bad", `${backupId}/x`, `../${backupId}`, `${backupId}\n`]) expect(backupRootName(id, timestamp)).toBeUndefined();
    for (const path of [root.replace("10-26", "02-30"), root.replace("_00-00", "_24-00"), root.replace("Z--", "z--"),
      root.replace("aaaaaaaa", "AAAAAAAa"), `${root}/notes`, `${root}/..`, `${root}.old`, `${root}\n`]) {
      expect(isBackupRoot(path)).toBe(false);
      expect(validateV3PhysicalPath(`${path}/backup-manifest.json`)).not.toBeNull();
    }
  });

  it("reports real copy/readback counters and isolates thrown progress observers through manifest settlement", async () => {
    const f = await fixture(), progress: BackupProgress[] = [], frozen: boolean[] = [], observedCopies: number[][] = [], ctx = context();
    const onProgress = (item: BackupProgress) => {
      frozen.push(Object.isFrozen(item)); progress.push({ ...item });
      if (item.phase === "copying") observedCopies.push([item.completed!, f.vault.calls.filter(call => call.method === "create" && call.path.startsWith(`${root}/`)).length]);
      throw new Error("optional UI failed");
    };
    const captured = value(await captureBackupPackage({ vault: f.vault,
      inspect: (request, context) => f.service.inspectBackup!(request, context), newBackupId: () => backupId, now: () => timestamp, onProgress }, { profile: "full" }, ctx));
    const copies = progress.filter(item => item.phase === "copying"), total = captured.manifest.files.length;
    expect(copies.map(item => item.completed)).toEqual(Array.from({ length: total + 1 }, (_, i) => i));
    expect(frozen.every(Boolean)).toBe(true);
    expect(observedCopies).toEqual(Array.from({ length: total + 1 }, (_, i) => [i, i]));
    expect(copies.at(-1)).toMatchObject({ completed: total, total, bytes: captured.manifest.files.reduce((sum, file) => sum + file.bytes, 0) });
    expect(progress.at(-1)?.phase).toBe("checking-source");
    expect(f.vault.files.has(`${root}/backup-manifest.json`)).toBe(false);
    const publicationStart = f.vault.calls.length;
    expect(await publishBackupPackage(f.vault, captured, ctx, onProgress)).toMatchObject({ ok: true, value: { kind: "backup-created", root } });
    expect(Array.from(f.vault.files.get(`${root}/backup-manifest.json`)!)).toEqual(Array.from(encoder.encode(JSON.stringify(captured.manifest, null, 2))));
    expect(f.vault.calls.slice(publicationStart).every(call => call.path === root || call.path.startsWith(`${root}/`))).toBe(true);
    expect(progress.filter(item => ["checking", "checking-source", "settling"].includes(item.phase)).map(item => item.phase))
      .toEqual(["checking", "checking-source", "checking", "settling", "checking"]);
    expect(progress.every(item => Object.keys(item).every(key => ["phase", "completed", "total", "bytes", "totalBytes"].includes(key)))).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path.endsWith("/backup-manifest.json"))).toHaveLength(1);
  });

  it("refuses a short-suffix naming collision even when the full manifest UUID differs", async () => {
    const f = await fixture(); value(await f.service.createBackup!({ profile: "full" }, context()));
    const before = bytes(f.vault, root), offset = f.vault.calls.length;
    const otherId = "aaaaaaaa-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    expect(backupRootName(otherId, timestamp)).toBe(root);
    expect(await captureBackupPackage({ vault: f.vault, inspect: (request, ctx) => f.service.inspectBackup!(request, ctx),
      newBackupId: () => otherId, now: () => timestamp }, { profile: "full" }, context()))
      .toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(bytes(f.vault, root)).toEqual(before);
    expect(f.vault.calls.slice(offset).some(call => ["create", "mkdir", "write", "rename"].includes(call.method))).toBe(false);
  });

  it.each(["knowledge", "workspace", "full"] as const)("creates and independently verifies a new %s package", async (profile) => {
    const f = await fixture(), before = bytes(f.vault);
    const created = value(await f.service.createBackup!({ profile }, context()));
    expect(created).toMatchObject({ kind: "backup-created", root, manifest: { profile, backupId, sourceIncluded: profile === "full" } });
    expect(created.manifest.files.some((file) => file.kind === "source")).toBe(profile === "full");
    expect(created.manifest.files.some((file) => file.kind === "marker")).toBe(profile !== "knowledge");
    expect(created.manifest.files.some((file) => file.path === "backup-manifest.json")).toBe(false);
    expect(bytes(f.vault)).toEqual(before); expectNoReplacement(f.vault);
    const creates = f.vault.calls.filter((call) => call.method === "create" && call.path.startsWith(`${root}/`));
    expect(creates.at(-1)?.path).toBe(`${root}/backup-manifest.json`);
    for (const file of created.manifest.files) expect(Array.from(f.vault.files.get(`${root}/${file.path}`)!)).toEqual(Array.from(f.vault.files.get(`${V3_ROOT}/${file.path}`)!));
    const fresh = createV3ReaderDataService({ workspaceStore: new V3WorkspaceStore(f.vault), vaultAdapter: f.vault, publicationService: f.publication });
    for (const path of [...f.vault.files.keys()]) if (path.startsWith(`${V3_ROOT}/`)) f.vault.files.delete(path);
    for (const path of [...f.vault.dirs]) if (path === V3_ROOT || path.startsWith(`${V3_ROOT}/`)) f.vault.dirs.delete(path);
    f.vault.calls.length = 0;
    expect(await fresh.verifyBackup!(root, context())).toMatchObject({ ok: true, value: { kind: "backup-verified", root, manifestSha256: created.manifestSha256 } });
    expect(f.vault.calls.some((call) => call.path === V3_ROOT || call.path.startsWith(`${V3_ROOT}/`))).toBe(false);
    expect(f.vault.calls.every((call) => ["list", "read", "exists"].includes(call.method))).toBe(true);
  });

  it.each(["paired", "embedded"] as const)("keeps removed %s books in whole and scoped backups without touching live assets", async ownership => {
    const f = await createG4RuntimeFixture("normal", 2, 2, ownership);
    const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: f.publication, vaultAdapter: f.vault });
    const ctx = g4FixtureContext(f.bookId), all = g4FixtureContext();
    const bookPath = `workspace/books/${f.bookId}.json`, statePath = `workspace/states/${f.bookId}.json`;
    try {
      const checked = decodeEpubLocatorV3(f.book.annotations[0].locator);
      if (!checked.ok) throw new Error("No fixture text locator");
      const { href, range, quote } = checked.value.payload;
      const point = { href, range: { ...range, end: range.start }, quote: { ...quote, exact: "", suffix: (quote.exact + quote.suffix).slice(0, 16) } };
      const bookmark = { bookmarkId: "shelf-bookmark", locator: { kind: "epub-text", ...point }, createdAt: f.book.updatedAt };
      value(await service.apply({ kind: "add-bookmark", bookId: f.bookId, payload: { expectedDocument: f.book, bookmark } }, ctx));
      const observed = validateBookDocumentV3(value(await f.store.readBook(f.bookId, ctx)));
      if (!observed.ok) throw new Error("Invalid bookmarked Book");
      const state = value(await f.store.readState(f.bookId, ctx));
      value(await service.saveReadingState(f.bookId, { payload: { expectedRevision: state.revision, expectedSnapshot: state,
        expectedSource: f.book.source, reason: "page", resume: { locator: { kind: "epub-text", payload: point }, progress: 0.42 } } }, ctx));
      const originals = new Map(f.vault.files);
      const { workspaceId } = value(await service.validateWorkspace!(ctx));
      if (typeof workspaceId !== "string") throw new Error("Missing fixture workspace identity");
      const removed = value(await service.setLibraryRemoval!({ workspaceId, bookId: f.bookId, removed: true, expectedDocument: observed.value }, ctx));
      expect(removed.book.libraryMetadata?.removedFromLibraryAt).toBeTruthy();
      for (const profile of ["full", "workspace"] as const) for (const scoped of [false, true]) {
        const pack = value(await service.createBackup!({ profile, ...(scoped ? { bookId: f.bookId } : {}) }, scoped ? ctx : all));
        const paths = pack.manifest.files.map(member => member.path);
        expect(paths).toContain(bookPath); expect(paths).toContain(statePath); expect(paths).toContain(f.book.note.path);
        expect(paths.includes(f.book.source.path)).toBe(profile === "full");
        expect(paths.includes(`workspace/books/${f.otherBookId}.json`)).toBe(!scoped);
        for (const path of paths) expect(Array.from(f.vault.files.get(`${pack.root}/${path}`)!)).toEqual(Array.from(f.vault.files.get(`${V3_ROOT}/${path}`)!));
        expect(value(await service.verifyBackup!(pack.root, all)).manifestSha256).toBe(pack.manifestSha256);
        if (!scoped && profile === "full") {
          // Restore only into a second disposable Vault, without live Book or state to fall back to.
          const isolated = new G3MemoryVault();
          for (const dir of f.vault.dirs) if (dir === pack.root || dir.startsWith(`${pack.root}/`)) isolated.dirs.add(dir);
          for (const [path, raw] of f.vault.files) if (path.startsWith(`${pack.root}/`)) isolated.files.set(path, raw.slice());
          const stage = value(await stageRestoreNew({ vault: isolated, publicationService: f.publication },
            { root: pack.root, manifestSha256: pack.manifestSha256 }, all));
          expect(stage.activated).toBe(false);
          expect(JSON.parse(decoder.decode(isolated.files.get(`${stage.root}/${bookPath}`)))).toEqual(removed.book);
          expect(Array.from(isolated.files.get(`${stage.root}/${f.book.note.path}`)!)).toEqual(Array.from(originals.get(f.notePath)!));
        }
      }
      const restored = value(await service.setLibraryRemoval!({ workspaceId, bookId: f.bookId, removed: false, expectedDocument: removed.book }, ctx));
      expect(restored.book.libraryMetadata?.removedFromLibraryAt).toBeUndefined();
      expect(restored.book.annotations).toEqual(f.book.annotations); expect(restored.book.bookmarks).toEqual([bookmark]);
      expect(value(await f.store.readState(f.bookId, ctx))).toMatchObject({ resume: { progress: 0.42 } });
      expect(restored.book.source).toEqual(f.book.source); expect(restored.book.note).toEqual(f.book.note);
      for (const [path, raw] of originals) if (path !== `${V3_ROOT}/${bookPath}`) expect(f.vault.files.get(path)).toEqual(raw);
    } finally { service.dispose?.(); f.service.dispose?.(); }
  });

  it("refuses occupied destinations and leaves an earlier good backup byte-for-byte unchanged", async () => {
    const f = await fixture(); value(await f.service.createBackup!({ profile: "full" }, context()));
    const before = bytes(f.vault, root), offset = f.vault.calls.length;
    expect(await f.service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(bytes(f.vault, root)).toEqual(before);
    expect(f.vault.calls.slice(offset).some((call) => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });

  it("refuses an older good backup that arrives between vacancy check and native folder creation", async () => {
    const f = await fixture(); value(await f.service.createBackup!({ profile: "full" }, context()));
    const oldFiles = [...f.vault.files].filter(([path]) => path.startsWith(`${root}/`)).map(([path, raw]) => [path, raw.slice()] as const);
    const oldDirs = [...f.vault.dirs].filter((path) => path === root || path.startsWith(`${root}/`));
    for (const [path] of oldFiles) f.vault.files.delete(path);
    for (const path of oldDirs) f.vault.dirs.delete(path);
    let arrived = false;
    f.vault.hook = (call, phase) => {
      if (!arrived && call.method === "mkdir" && call.path === root && phase === "before") {
        arrived = true; for (const path of oldDirs) f.vault.dirs.add(path); for (const [path, raw] of oldFiles) f.vault.files.set(path, raw.slice());
      }
    };
    const offset = f.vault.calls.length;
    expect(await f.service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(arrived).toBe(true);
    for (const [path, raw] of oldFiles) expect(Array.from(f.vault.files.get(path)!)).toEqual(Array.from(raw));
    expect(f.vault.calls.slice(offset).some((call) => call.method === "create")).toBe(false);
    expect((await f.service.verifyBackup!(root, context())).ok).toBe(true);
  });

  it("does not start a package when selected live assets are invalid", async () => {
    const f = await fixture(); f.vault.files.set(`${V3_ROOT}/workspace/books/${ids[0]}.json`, encoder.encode("broken JSON"));
    expect(await f.service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.vault.dirs.has(root)).toBe(false); expectNoReplacement(f.vault);
  });

  it.each(["member-error", "member-throw", "readback", "live-change", "extra-member", "manifest-error", "manifest-throw"])("preserves originals and retains an unconfirmed package after %s", async (mode) => {
    const f = await fixture(), before = bytes(f.vault); let hit = false;
    f.vault.hook = (call, phase) => {
      const member = call.path.startsWith(`${root}/`) && call.path !== `${root}/backup-manifest.json`;
      if (hit) return;
      if ((mode === "member-error" || mode === "member-throw") && call.method === "create" && member && phase === "before") {
        hit = true; if (mode === "member-throw") throw new Error("host copy threw"); return createDomainError("failed");
      }
      if (mode === "readback" && call.method === "create" && member && phase === "after") { hit = true; f.vault.files.set(call.path, encoder.encode("foreign changed copied bytes")); }
      if (mode === "live-change" && call.method === "mkdir" && call.path === root && phase === "after") {
        hit = true; f.vault.files.set(`${V3_ROOT}/workspace/states/${ids[0]}.json`, encoder.encode(JSON.stringify({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId: ids[0], revision: 1 })));
      }
      if (mode === "extra-member" && call.method === "mkdir" && call.path === root && phase === "after") { hit = true; f.vault.files.set(`${root}/foreign.txt`, encoder.encode("foreign bytes retained")); }
      if ((mode === "manifest-error" || mode === "manifest-throw") && call.method === "create" && call.path === `${root}/backup-manifest.json` && phase === "before") {
        hit = true; if (mode === "manifest-throw") throw new Error("host publication threw"); return createDomainError("failed");
      }
    };
    expect(await f.service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false, error: { code: "partial", cause: { root } } });
    expect(hit).toBe(true); expect(f.vault.dirs.has(root)).toBe(true);
    if (mode !== "live-change") expect(bytes(f.vault)).toEqual(before);
    expect(f.vault.files.has(`${root}/backup-manifest.json`)).toBe(false); expectNoReplacement(f.vault);
    if (mode === "extra-member") expect(decoder.decode(f.vault.files.get(`${root}/foreign.txt`))).toBe("foreign bytes retained");
  });

  it.each(["error", "throw", "abort"])("settles a completed manifest after late host %s without replaying generation", async (mode) => {
    const f = await fixture(), controller = new AbortController(); let hit = false;
    f.vault.hook = (call, phase) => {
      if (!hit && call.method === "create" && call.path === `${root}/backup-manifest.json` && phase === "after") {
        hit = true;
        if (mode === "abort") controller.abort();
        else if (mode === "throw") throw new Error("committed create threw");
        else return createDomainError("failed");
      }
    };
    expect(await f.service.createBackup!({ profile: "full" }, { ...context(), signal: controller.signal })).toMatchObject({ ok: true, value: { kind: "backup-created", root } });
    expect(hit).toBe(true); expect(f.vault.calls.filter((call) => call.method === "create" && call.path === `${root}/backup-manifest.json`)).toHaveLength(1);
  });

  it.each(["before", "after"] as const)("captures the correct shelf state when removal starts %s the backup gate", async timing => {
    const f = await fixture(), entered = deferred(), release = deferred(), removalContext = context(); let held = false;
    const remove = () => f.service.setLibraryRemoval!({ bookId: f.book.bookId, workspaceId: "backup-workspace", removed: true, expectedDocument: f.book }, removalContext);
    const backup = () => f.service.createBackup!({ profile: "full" }, context());
    f.vault.hook = async (call, phase) => {
      const gate = timing === "before" ? call.method === "read" && call.context.operationId === removalContext.operationId
        : call.method === "mkdir" && call.path === root;
      if (!held && gate && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const first = timing === "before" ? remove() : backup(); await entered.promise;
    const second = timing === "before" ? backup() : remove(); release.resolve();
    expect((await first).ok).toBe(true); expect((await second).ok).toBe(true);
    const read = (root: string) => JSON.parse(decoder.decode(f.vault.files.get(`${root}/workspace/books/${f.book.bookId}.json`)));
    expect(read(V3_ROOT).libraryMetadata.removedFromLibraryAt).toBeTruthy();
    expect(Boolean(read(root).libraryMetadata?.removedFromLibraryAt)).toBe(timing === "before"); f.service.dispose?.();
  });

  it("queues saves and frozen imports behind capture, then publishes only the captured bytes", async () => {
    const f = await fixture(), entered = deferred(), release = deferred(); let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "mkdir" && call.path === root && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const generated = f.service.createBackup!({ profile: "full" }, context()); await entered.promise;
    const saveContext = context(), importContext = context(), originalImportOperation = importContext.operationId;
    const saving = f.service.saveReadingState(ids[0], f.statePatch, saveContext);
    const mutable = { ...input(), duplicateDecision: "separate-copy" as const }, originalBytes = Array.from(mutable.bytes);
    const importing = f.service.importBook(mutable, importContext);
    mutable.bytes.fill(0); mutable.fileName = "changed.pdf"; importContext.operationId = "changed"; importContext.signal = AbortSignal.abort();
    await Promise.resolve();
    expect(f.vault.calls.some((call) => [saveContext.operationId, originalImportOperation].includes(call.context.operationId))).toBe(false);
    expect(await f.service.createBackup!({ profile: "full" }, context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    release.resolve();
    const backup = value(await generated);
    expect((await saving).ok).toBe(true);
    const imported = value(await importing); expect(imported.kind).toBe("imported");
    expect(JSON.parse(decoder.decode(f.vault.files.get(`${root}/workspace/states/${ids[0]}.json`))).revision).toBe(0);
    expect(value(await f.store.readState(ids[0], context())).revision).toBe(1);
    expect(backup.manifest.files.some((file) => file.path.includes(ids[1]))).toBe(false);
    if (imported.kind === "imported") expect(Array.from(f.vault.files.get(`${V3_ROOT}/${(imported.book.source as { path: string }).path}`)!)).toEqual(originalBytes);
  });

  it.each(["book", "import", "inspection"])("drains a pre-gate %s operation without waiting for post-gate saves", async (kind) => {
    const f = await fixture(), entered = deferred(), release = deferred(); let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "read" && call.path === V3_MARKER && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const accepted = kind === "book" ? f.service.saveReadingState(ids[0], f.statePatch, context())
      : kind === "import" ? f.service.importBook({ ...input(), duplicateDecision: "separate-copy" }, context())
        : f.service.inspectBackup!({ profile: "full" }, context());
    await entered.promise;
    const generating = f.service.createBackup!({ profile: "full" }, context());
    const laterContext = context();
    const later = f.service.saveReadingState(ids[0], { payload: { expectedRevision: kind === "book" ? 1 : 0,
      expectedSource: f.book.source, reason: "page", resume: { ...(f.statePatch.payload.resume as JsonObject), progress: 0.5 } } }, laterContext);
    await Promise.resolve();
    expect(f.vault.calls.some((call) => call.path === root && call.method === "mkdir")).toBe(false);
    expect(f.vault.calls.some((call) => call.context.operationId === laterContext.operationId)).toBe(false);
    release.resolve();
    const old = await accepted;
    if (kind === "inspection") expect(old).toMatchObject({ ok: false, error: { code: "conflict" } });
    else expect(old.ok).toBe(true);
    const generated = value(await generating);
    expect((await later).ok).toBe(true);
    const capturedState = JSON.parse(decoder.decode(f.vault.files.get(`${root}/workspace/states/${ids[0]}.json`)));
    expect(capturedState.revision).toBe(kind === "book" ? 1 : 0);
    expect(value(await f.store.readState(ids[0], context())).revision).toBe(kind === "book" ? 2 : 1);
    expect(generated.manifest.files.some((file) => file.path === `workspace/books/${ids[1]}.json`)).toBe(kind === "import");
  });

  it("rejects a capture interrupted by an external rename but retains the queued reference rebind", async () => {
    const f = await createG4RuntimeFixture("normal", 2);
    const createdAt = f.book.updatedAt, root = backupRootName(backupId, createdAt)!;
    const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: f.publication,
      vaultAdapter: f.vault, newBackupId: () => backupId, now: () => createdAt });
    value(service.startExternalFileEvents!(g4FixtureContext()));
    const subscribed = value(service.subscribeBook!(f.bookId, () => {}, g4FixtureContext(f.bookId)));
    const entered = deferred(), release = deferred(); let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "mkdir" && call.path === root && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const originalPath = `${V3_ROOT}/${f.book.source.path}`, moved = `${V3_ROOT}/library/externally-moved.epub`;
    const originalBytes = Array.from(f.vault.files.get(originalPath)!);
    const generating = service.createBackup!({ profile: "full" }, context()); await entered.promise;
    value(await f.vault.rename(originalPath, moved, context()));
    release.resolve();
    expect(await generating).toMatchObject({ ok: false, error: { code: "partial" } });
    await vi.waitFor(async () => expect(value(await f.store.readBook(f.bookId, g4FixtureContext(f.bookId))))
      .toMatchObject({ bookId: f.bookId, source: { path: "library/externally-moved.epub" } }));
    expect(Array.from(f.vault.files.get(moved)!)).toEqual(originalBytes);
    expect(f.vault.files.has(`${root}/backup-manifest.json`)).toBe(false);
    subscribed(); service.dispose!();
  });

  it.each(["abort", "dispose"])("reopens admission and drains accepted saves after capture %s", async (mode) => {
    const f = await fixture(), entered = deferred(), release = deferred(), controller = new AbortController(); let held = false;
    f.vault.hook = async (call, phase) => {
      if (!held && call.method === "mkdir" && call.path === root && phase === "before") { held = true; entered.resolve(); await release.promise; }
    };
    const generating = f.service.createBackup!({ profile: "full" }, { ...context(), signal: controller.signal }); await entered.promise;
    const saving = f.service.saveReadingState(ids[0], f.statePatch, context());
    if (mode === "abort") controller.abort(); else f.service.dispose!();
    release.resolve(); expect(await generating).toMatchObject({ ok: false, error: { code: "partial" } });
    expect((await saving).ok).toBe(true);
  });

  it.each([root, `ob-ebook-backup-${backupId}`, "ob-ebook-backup-2026-10-26_00-00-00-000Z--aaaaaaaa"])("keeps backup write/rename/delete/cleanup out of native host mutation methods: %s", async (root) => {
    const host = { modifyBinary: vi.fn(), rename: vi.fn(), trash: vi.fn(), getAbstractFileByPath: vi.fn() };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault), ctx = context();
    expect(await adapter.write(`${root}/workspace/workspace.json`, new Uint8Array([1]), ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.rename(`${root}/workspace/workspace.json`, V3_MARKER, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.rename(V3_MARKER, `${root}/workspace/workspace.json`, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.delete(root, ctx)).toMatchObject({ ok: false });
    expect(await adapter.removeEmptyTemporaryDirectory(root, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    for (const method of Object.values(host)) expect(method).not.toHaveBeenCalled();
  });

  it("uses only the narrow backup namespace and rejects old/copy/import members", () => {
    expect(isBackupRoot(root)).toBe(true); expect(isV3ManagedPath(`${root}/library/book.epub`)).toBe(true);
    expect(validateV3PhysicalPath(`${root}/backup-manifest.json`)).toBeNull();
    for (const path of [`${root}/workspace/books/${ids[0]}.json.old`, `${root}/workspace/states/${ids[0]} 1.json`,
      `${root}/workspace/import.json`, `${root}/backup-manifest.json/x`, `${root}/../ob-ebook/workspace/workspace.json`,
      "ob-ebook-backup-not-a-uuid/notes/a.md"]) expect(validateV3PhysicalPath(path)).not.toBeNull();
  });
});
